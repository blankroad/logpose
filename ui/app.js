// 사용자 UI: 진행 상황 보기, 의도 확인, 계획 승인·반려, 피드백. 승인은 여기서만 할 수 있다.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const code = (s) => `<code>${esc(s)}</code>`;

const PHASE = {
  intent: ['의도 확인 중', 'run'],
  intent_review: ['의도 확인 대기', 'wait'],
  intent_revise: ['요구 수정안 받는 중', 'run'],
  planning: ['계획 중', 'run'],
  plan_review: ['계획 승인 대기', 'wait'],
  running: ['진행 중', 'run'],
  replanning: ['재계획 중', 'run'],
  docs: ['문서화 중', 'run'],
  done: ['완료', 'ok'],
  blocked: ['막힘', 'fail'],
  aborted: ['중단', ''],
};
const STAGES = [
  ['implement', '구현'],
  ['verify', '검증'],
  ['lint', '린트'],
  ['reverify', '재검증'],
];
const KIND_KO = { add: '추가', remove: '삭제', edit: '문장 변경', same: '그대로' };
const approvedReqs = (t) => t.reqs?.approved?.at(-1)?.items || [];
const STAGE_KO = { intent: '의도', 'intent-revise': '요구 수정안', plan: '계획', replan: '재계획', implement: '구현', verify: '검증', lint: '린트', 'lint-fix': '린트 수정', reverify: '재검증', docs: '문서', baseline: '시작 기준' };

let selected = null; // 목록에서 고른 작업 id
let task = null; // 지금 화면에 그린 작업 (selected의 상세가 도착하기 전에는 null)
let view = 0; // 선택이 바뀔 때마다 오른다. 그 전에 보낸 GET·POST의 응답은 화면에 반영하지 않는다
let itemFilter = null;
let reviewKey = '';

/** 선택을 바꾼다. 이전 작업의 버튼(승인·수정안·일시정지·중단 …)은 새 상세가 오기 전에 바로 치운다. */
function selectTask(id) {
  selected = id;
  view += 1;
  task = null;
  itemFilter = null;
  reviewKey = '';
  for (const s of ['#d-head', '#d-alert', '#d-review', '#d-matrix', '#d-feedback', '#d-violations', '#d-history', '#d-reqs', '#d-events']) $(s).innerHTML = '';
  for (const k of Object.keys(drawn)) delete drawn[k];
  location.hash = id || '';
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-todo-client': '1' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function badge(phase, paused) {
  const [label, cls] = PHASE[phase] || [phase, ''];
  return `<span class="badge ${cls}">${esc(label)}${paused ? ' · 일시정지' : ''}</span>`;
}

function show(view) {
  for (const v of ['empty', 'new', 'task']) $(`#view-${v}`).hidden = v !== view;
}

// ───────── 작업 목록 ─────────
async function refreshList() {
  const list = await api('GET', '/api/tasks');
  $('#task-list').innerHTML = list
    .map((t) => {
      const p = t.progress;
      const pct = p.stages ? Math.round((p.stagesDone / p.stages) * 100) : 0;
      return `<li data-id="${esc(t.id)}" class="${t.id === selected ? 'sel' : ''}">
        <div class="t">${esc(t.title)}</div>
        <div>${badge(t.phase, t.paused)} <span class="muted">${p.itemsDone}/${p.items} 항목</span></div>
        <div class="bar"><i style="width:${pct}%"></i></div>
      </li>`;
    })
    .join('');
}
$('#task-list').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (!li) return;
  selectTask(li.dataset.id);
  show('task');
  refresh();
});

// ───────── 새 작업 ─────────
$('#btn-new').addEventListener('click', async () => {
  selectTask(null);
  show('new');
  const sel = $('#form-new [name=docTemplate]');
  const list = await api('GET', '/api/templates');
  sel.innerHTML = '<option value="">문서화 안 함</option>' + list.map((f) => `<option>${esc(f)}</option>`).join('');
});
$('#form-new [name=repo]').addEventListener('change', async (e) => {
  const cfg = await api('GET', `/api/repo-config?repo=${encodeURIComponent(e.target.value.trim())}`).catch(() => ({}));
  const f = $('#form-new');
  for (const [k, v] of Object.entries(cfg)) if (f[k] && !f[k].value && v) f[k].value = v;
});
$('#form-new').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const config = {};
  for (const k of ['testAll', 'lint', 'lintFix', 'maxFailures', 'testReport', 'maxItemUsd', 'maxTaskUsd', 'docTemplate', 'docOutput', 'model', 'effort']) config[k] = f.get(k);
  $('#new-error').hidden = true;
  try {
    const t = await api('POST', '/api/tasks', { repo: f.get('repo'), title: f.get('title'), request: f.get('request'), config });
    e.target.reset();
    selectTask(t.id);
    show('task');
    refresh();
  } catch (err) {
    $('#new-error').textContent = err.message;
    $('#new-error').hidden = false;
  }
});

// ───────── 작업 상세 ─────────
/** 보내지 않은 수정 요청 글: 작업·패널 단위로 보존 (ui/review.js) */
const stash = new TextStash();

/**
 * 작업 동작을 보낸다. taskId = 버튼이 속한 화면을 그린 작업. 지금 화면에 그린 작업이 아니면 보내지 않는다.
 * 응답이 오기 전에 선택이 바뀌었으면 응답을 화면에 반영하지 않는다. 서버가 받았으면 true.
 */
async function act(taskId, action, body) {
  if (!taskId || taskId !== selected || task?.id !== taskId) return false;
  const v = view;
  try {
    const t = await api('POST', `/api/tasks/${encodeURIComponent(taskId)}/${action}`, body);
    if (v === view && selected === taskId) {
      task = t;
      reviewKey = '';
      render();
    }
    return true;
  } catch (err) {
    if (v === view) alert(err.message);
    return false;
  }
}

function since(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000));
  return s < 60 ? `${s}초` : `${Math.floor(s / 60)}분 ${s % 60}초`;
}

function renderHead(t) {
  const p = t.progress;
  const cur = t.current
    ? `<div class="now">▶ ${t.current.item ? `${esc(t.current.item)} · ` : ''}${esc(STAGE_KO[t.current.stage] || t.current.stage)} — 에이전트 작업 중 (${since(t.current.startedAt)})</div>`
    : '';
  const canPause = !['done', 'aborted'].includes(t.phase);
  $('#d-head').innerHTML = `<div class="head" data-task="${esc(t.id)}">
      <div>
        <h1>${esc(t.title)}</h1>
        <div class="meta">${badge(t.phase, t.paused)} · ${esc(t.repo)} · 항목 ${p.itemsDone}/${p.items} · 단계 ${p.stagesDone}/${p.stages} · 요구 v${t.reqs?.approved?.at(-1)?.version || 0} · 계획 v${t.plan.version} · 비용 ${usd(t.costUsd)} · ${esc(budgetLine(t.config))} · 판정 ${t.config?.testReport === 'node' ? 'node --test 실행 보고' : '종료 코드'}</div>
        ${cur}
        ${t.reqChange ? '<div class="now muted">요구 변경 대기 — 진행 중인 단계가 끝나면 요구 확인 화면이 열립니다</div>' : ''}
      </div>
      <div class="actions">
        ${['running', 'plan_review', 'replanning'].includes(t.phase) && !t.reqChange ? '<button data-act="req-change">요구 변경</button>' : ''}
        ${canPause ? (t.paused ? '<button data-act="resume">재개</button>' : '<button data-act="pause">일시정지</button>') : ''}
        ${canPause ? '<button data-act="abort" class="danger">중단</button>' : ''}
      </div>
    </div>`;
  // 상한 입력 중에 1.5초 갱신이 입력을 지우지 않도록, 내용이 바뀔 때만 다시 그린다
  const c = t.config || {};
  const key = t.phase === 'blocked' ? [t.id, t.blockKind, t.blockReason, t.blockedFrom, Boolean(t.reqChange), t.costUsd, c.maxItemUsd, c.maxTaskUsd, t.reqs?.draft?.rev].join('|') : `${t.id}|-`;
  once('#d-alert', key, () => (t.phase === 'blocked' ? blockedPanel(t) : ''));
}

const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const capText = (v) => (typeof v === 'number' && v > 0 ? usd(v) : '상한 없음');
/** 비용 상한 표시. 비워 두면 상한 없음. */
function budgetLine(c = {}) {
  const item = capText(c.maxItemUsd);
  const task = capText(c.maxTaskUsd);
  return item === '상한 없음' && task === '상한 없음' ? '비용 상한 없음' : `상한 항목 ${item} · 작업 ${task}`;
}

/**
 * 막힘 패널. 진행 불가(에이전트)는 요구 변경 / 재계획 요청 / 그대로 재시도, 비용 상한은 상한 변경 뒤 다시 시도.
 * 요구 변경 중 수정안 호출이 막혔으면 요구 변경을 접고 하던 단계로 돌아갈 수 있다.
 */
function blockedPanel(t) {
  const kind = t.blockKind || 'error';
  const title = { agent: '진행 불가 — 에이전트가 멈춤을 요청함 (실패로 세지 않음)', budget: '비용 상한에 닿음 — 다음 호출을 하지 않음' }[kind] || '막힘';
  const fromRun = ['running', 'plan_review', 'replanning'].includes(t.blockedFrom);
  const btns = [`<button class="primary" data-act="resume">${kind === 'agent' ? '그대로 재시도' : '다시 시도'}</button>`];
  if (fromRun && !t.reqChange) btns.push('<button data-act="req-change">요구 변경</button>');
  if (t.blockedFrom === 'running' && kind !== 'error') btns.push('<button data-act="block-replan">재계획 요청</button>');
  if (['intent_review', 'intent_revise'].includes(t.blockedFrom) && t.reqs?.draft?.resume) btns.push('<button data-act="req-change-cancel">요구 변경 취소 — 하던 단계로</button>');
  const c = t.config || {};
  const val = (v) => (typeof v === 'number' && v > 0 ? esc(v) : '');
  const budget =
    kind === 'budget'
      ? `<div class="row"><label>항목당 상한 (USD)<input id="bg-item" type="number" min="0" step="0.01" value="${val(c.maxItemUsd)}" placeholder="상한 없음"></label>
         <label>작업당 상한 (USD)<input id="bg-task" type="number" min="0" step="0.01" value="${val(c.maxTaskUsd)}" placeholder="상한 없음"></label>
         <button data-act="budget">상한 저장</button></div><p class="muted">지금 ${esc(budgetLine(c))} · 작업 누적 ${usd(t.costUsd)}. 상한을 저장한 뒤 "다시 시도"를 누릅니다.</p>`
      : '';
  return `<div class="panel bad" data-task="${esc(t.id)}" data-rev="${esc(t.reqs?.draft?.rev ?? '')}" data-kind="${esc(kind)}"><h3>${esc(title)}</h3><div class="error">${esc(t.blockReason)}</div>${budget}<div class="btns">${btns.join(' ')}</div></div>`;
}

function reqTable(t, items) {
  const reqs = approvedReqs(t);
  const covered = new Map(reqs.map((r) => [r.id, []]));
  for (const i of items) for (const r of i.reqs) covered.get(r)?.push(i.id);
  return `<table><tr><th>요구사항</th><th>내용</th><th>다루는 항목</th></tr>${reqs
    .map((r) => {
      const by = covered.get(r.id);
      return `<tr><td>${esc(r.id)}</td><td>${esc(r.text)}</td><td class="${by.length ? '' : 'uncovered'}">${by.length ? esc(by.join(', ')) : '없음'}</td></tr>`;
    })
    .join('')}</table>`;
}

/** 의도 확인 화면: REQ 체크(해제 = 삭제), 자연어 수정안의 변경별 채택, 초안 번호를 붙인 승인. */
function intentPanel(t) {
  const i = t.intent || {};
  const d = t.reqs.draft;
  const p = d.pending;
  const revising = t.phase === 'intent_revise';
  const open = (p?.changes || []).filter((c) => c.kind !== 'same' && !c.decision);
  const blocker = approveBlocker(t, stash.get(t));
  const replan = t.plan.version > 0 || Boolean(d.resume);
  const list = (arr) => (arr?.length ? `<ul>${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="muted">없음</p>');
  const rows = d.items
    .map(
      (r) => `<tr class="${r.on ? '' : 'off'}"><td><input type="checkbox" data-req="${esc(r.id)}" ${r.on ? 'checked' : ''} ${revising ? 'disabled' : ''}></td><td>${esc(r.id)}</td><td>${esc(r.text)}</td></tr>`,
    )
    .join('');
  const decide = (c) => {
    if (c.kind === 'same') return '<span class="muted">—</span>';
    const b = (adopt, label) =>
      `<button data-adopt="${esc(c.id)}" data-val="${adopt}" ${(adopt ? c.decision === 'adopt' : c.decision === 'reject') ? 'class="primary"' : ''}>${label}</button>`;
    return `${b(true, '채택')} ${b(false, '거절')}`;
  };
  const changes = !p
    ? ''
    : p.status !== 'ready'
      ? `<h2>수정 요청</h2><p>${esc(p.request)}</p><p class="muted">에이전트가 수정안을 만드는 중…</p>`
      : `<h2>수정안 <span class="muted">— 모든 변경은 미채택으로 시작합니다. 채택한 변경만 초안에 반영됩니다</span></h2>
        <p><b>요청:</b> ${esc(p.request)}</p>${p.notes ? `<p><b>에이전트 설명:</b> ${esc(p.notes)}</p>` : ''}
        <table><tr><th>구분</th><th>ID</th><th>지금 초안</th><th>수정안</th><th>결정</th></tr>${p.changes
          .map(
            (c) =>
              `<tr><td>${KIND_KO[c.kind]}</td><td>${esc(c.id)}</td><td>${c.before === null ? '<span class="muted">없음</span>' : esc(c.before)}</td><td>${c.after === null ? '<span class="muted">없음</span>' : esc(c.after)}</td><td class="nw">${decide(c)}</td></tr>`,
          )
          .join('')}</table>`;
  return `<div class="panel attn" data-task="${esc(t.id)}" data-panel="intent" data-rev="${esc(d.rev)}" data-token="${esc(p?.token ?? '')}">
      <h3>${d.resume ? `요구 변경 — 요구 버전 ${d.base}을 고칩니다` : '에이전트가 이해한 내용 — 맞는지 확인해 주세요'}</h3>
      <div class="restate">${esc(i.restatement)}</div>
      <h2>요구사항 <span class="muted">— 체크를 해제하면 승인할 때 빠집니다 · 초안 ${d.rev}</span></h2>
      <table><tr><th></th><th>ID</th><th>내용</th></tr>${rows}</table>
      ${changes}
      <h2>가정</h2>${list(i.assumptions)}
      <h2>질문</h2>${list(i.questions)}
      <label>요구 수정 요청 <span class="muted">(글로 적으면 에이전트가 수정안을 만들고, 변경마다 채택 여부를 고릅니다)</span><textarea id="rv-text" rows="3"></textarea></label>
      <div class="btns">
        <button class="primary" id="rv-approve" data-review="intent-approve" ${blocker ? 'disabled' : ''}>이 요구로 승인 — ${replan ? '재계획' : '계획'} 시작</button>
        <button data-review="req-revise" ${revising || open.length ? 'disabled' : ''}>수정안 받기</button>
        <button data-review="intent-reject" ${revising ? 'disabled' : ''}>처음부터 다시 이해시키기</button>
        ${d.resume ? '<button data-review="req-change-cancel">요구 변경 취소 — 하던 단계로</button>' : ''}
      </div>
      <p id="rv-why" class="muted" ${blocker ? '' : 'hidden'}>${esc(blocker)}</p></div>`;
}

/** 입력할 때마다 승인 버튼 상태를 다시 맞춘다 (보내지 않은 수정 요청이 있으면 승인 불가). */
function syncApprove() {
  const b = $('#rv-approve');
  if (!b || !task) return;
  const why = approveBlocker(task, stash.get(task));
  b.disabled = Boolean(why);
  $('#rv-why').textContent = why;
  $('#rv-why').hidden = !why;
}

function renderReview(t) {
  const key = `${t.id}|${t.phase}|${JSON.stringify(t.reqs?.draft || null)}|${JSON.stringify(t.pendingPlan || null)}|${t.plan.version}`;
  if (key === reviewKey) return;
  reviewKey = key;
  if (panelOf(t) === 'intent' && t.reqs?.draft) {
    $('#d-review').innerHTML = intentPanel(t);
    $('#rv-text').value = stash.get(t);
  } else if (t.phase === 'plan_review' && t.pendingPlan) {
    const p = t.pendingPlan;
    const errs = p.errors.length ? `<div class="error"><b>하네스 계획 검사 오류 — 승인할 수 없음</b>\n${esc(p.errors.join('\n'))}</div>` : '';
    // 요구 변경 전 사유·실패 이력(prior)은 에이전트에 보내지 않지만 사용자에게는 원문 그대로 보여 준다
    const prior = p.trigger?.prior?.reason ? `<br><b>요구 변경 전 사유 (에이전트에 보내지 않음):</b> ${esc(p.trigger.prior.reason)}` : '';
    const trig = p.kind === 'replan' ? `<p><b>재계획 사유:</b> ${esc(p.trigger?.reason || '')}${prior}<br><b>에이전트 설명:</b> ${esc(p.reason)}</p>` : '';
    const frozen = t.items.filter((i) => i.stage === 'done');
    $('#d-review').innerHTML = `<div class="panel attn" data-task="${esc(t.id)}" data-panel="plan" data-rev="" data-plan="${esc(p.id)}">
      <h3>${p.kind === 'replan' ? '재계획' : '구현 계획'} 승인 대기</h3>
      ${trig}${errs}
      ${protectedBlock(p.items)}
      ${frozen.length ? `<p class="muted">완료되어 유지되는 항목: ${esc(frozen.map((i) => i.id).join(', '))}</p>` : ''}
      <table><tr><th>ID</th><th>유형</th><th>항목</th><th>요구사항</th><th>완료 조건</th><th>검증 명령</th><th>테스트 파일 (저장소에 남음)</th><th>고칠 수 있는 테스트</th></tr>
      ${p.items
        .map(
          (i) =>
            `<tr><td>${esc(i.id)}</td><td>${esc(i.kind || '—')}</td><td>${esc(i.title)}</td><td>${esc(i.reqs.join(', '))}</td><td>${esc(i.acceptance)}</td><td>${code(i.verify)}</td><td>${(i.testFiles || []).map(code).join(' ') || '<span class="muted">없음</span>'}</td><td>${i.tests.map(code).join(' ') || '<span class="muted">없음</span>'}</td></tr>`,
        )
        .join('')}</table>
      <h2>요구사항 연결</h2>${reqTable(t, [...frozen, ...p.items])}
      ${p.notes ? `<h2>참고</h2><p>${esc(p.notes)}</p>` : ''}
      <label>수정 요청 내용<textarea id="rv-text" rows="3"></textarea></label>
      <div class="btns">
        <button class="primary" data-review="plan-approve" ${p.errors.length ? 'disabled' : ''}>승인 — 구현 시작</button>
        <button data-review="plan-reject">계획 수정 요청</button>
        <button data-review="plan-reject-intent">의도부터 다시</button>
      </div></div>`;
    $('#rv-text').value = stash.get(t);
  } else {
    $('#d-review').innerHTML = '';
  }
}

/** 계획 승인 화면에서 따로 강조하는 보호 파일 수정 허용 요청. 승인하면 이 경로만 고칠 수 있고 나머지 보호 파일 변경은 되돌린다. */
function protectedBlock(items) {
  const rows = items.flatMap((i) => (i.allowProtected || []).map((a) => `<tr><td>${esc(i.id)}</td><td>${code(a.path)}</td><td>${esc(a.reason)}</td></tr>`));
  if (!rows.length) return '';
  return `<div class="warnbox" data-protected="1"><b>보호 파일 수정 허용 요청 ${rows.length}건 — 승인하면 이 경로만 고칠 수 있습니다</b>
    <table><tr><th>항목</th><th>경로</th><th>사유</th></tr>${rows.join('')}</table></div>`;
}

/** 이벤트가 난 확인 패널. 지금 화면에 그린 작업의 패널일 때만 돌려준다 (이전 작업 화면의 클릭은 무시). */
function livePanel(e) {
  const panel = e.target.closest('[data-task]');
  if (!panel || !task || panel.dataset.task !== task.id || task.id !== selected) return null;
  return panel;
}

$('#d-review').addEventListener('click', async (e) => {
  const panel = livePanel(e);
  if (!panel) return;
  const id = panel.dataset.task;
  const rev = Number(panel.dataset.rev);
  // 채택·거절: 패널이 그린 초안 번호와 수정안 표를 함께 보낸다. 다른 화면에서 새 수정안을 받았으면 서버가 거부한다.
  const ad = e.target.closest('[data-adopt]');
  if (ad) return act(id, 'req-adopt', { id: ad.dataset.adopt, adopt: ad.dataset.val === 'true', rev, token: Number(panel.dataset.token) });
  const b = e.target.closest('[data-review]');
  if (!b) return;
  const text = $('#rv-text')?.value || '';
  const a = b.dataset.review;
  const from = { id, phase: task.phase };
  // 승인: 패널을 그린 작업에, 그 패널의 초안 번호와 입력 글을 함께 보낸다. 글이 남아 있거나 초안이 바뀌었으면 서버가 거부한다.
  if (a === 'intent-approve') return act(id, 'intent-approve', { rev, text });
  // 요구 변경 취소: 이 패널의 초안 번호를 보낸다. 다른 화면이 새 변경 초안을 열었으면 서버가 거부한다.
  if (a === 'req-change-cancel') return act(id, a, { rev });
  // 계획 승인·반려: 패널이 그린 계획안 식별자를 함께 보낸다. 새 계획안이 와 있으면 서버가 거부하고 새 안은 승인 대기로 남는다.
  const plan = panel.dataset.panel === 'plan' ? { plan: panel.dataset.plan } : {};
  const ok = a === 'plan-reject-intent' ? await act(id, 'plan-reject', { text, toIntent: true, ...plan }) : await act(id, a, { text, ...plan });
  if (ok) {
    stash.clear(from); // 보낸 글은 지운다
    if (task?.id === id) {
      reviewKey = '';
      render();
    }
  }
});
$('#d-review').addEventListener('input', (e) => {
  if (e.target.id !== 'rv-text' || !livePanel(e)) return;
  stash.set(task, e.target.value);
  syncApprove();
});
$('#d-review').addEventListener('change', (e) => {
  const panel = livePanel(e);
  const c = e.target.closest('input[data-req]');
  if (panel && c) act(panel.dataset.task, 'req-toggle', { id: c.dataset.req, on: c.checked, rev: Number(panel.dataset.rev) });
});
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const holder = b.closest('[data-task]');
  if (!holder || !task || holder.dataset.task !== task.id) return;
  if (b.dataset.act === 'abort' && !confirm('이 작업을 중단할까요? 지금까지 바뀐 코드는 그대로 남습니다.')) return;
  // 막힘 패널의 요구 변경 취소: 패널을 그릴 때의 초안 번호를 보낸다. 상한 저장: 입력한 값 (빈 값 = 상한 없음)
  const a = b.dataset.act;
  const body =
    a === 'req-change-cancel'
      ? { rev: Number(holder.dataset.rev) }
      : a === 'budget'
        ? { maxItemUsd: $('#bg-item')?.value ?? '', maxTaskUsd: $('#bg-task')?.value ?? '' }
        : undefined;
  act(holder.dataset.task, a, body);
});

function cell(t, item, stage) {
  const n = item.fails[stage] || 0;
  const sup = n ? `<sup>✗${n}</sup>` : '';
  const mark = item.marks[stage];
  if (item.stage === 'done') return `<td class="c ok">${mark === 'skip' ? '–' : '✓'}${sup}</td>`;
  if (mark === 'ok') return `<td class="c ok">✓${sup}</td>`;
  if (mark === 'skip') return `<td class="c">–${sup}</td>`;
  if (item.stage === stage) {
    const working = t.current?.item === item.id;
    return `<td class="c cur" title="${working ? '에이전트 작업 중' : '다음 차례'}">${working ? '●' : '○'}${sup}</td>`;
  }
  if (mark === 'fail') return `<td class="c fail">✗${sup}</td>`;
  return `<td class="c pend">·${sup}</td>`;
}

function renderMatrix(t) {
  if (!t.items.length) {
    $('#d-matrix').innerHTML = '<p class="muted">계획이 승인되면 항목이 표시됩니다.</p>';
    return;
  }
  const cap = capText(t.config.maxItemUsd);
  $('#d-matrix').innerHTML = `<table class="matrix"><tr><th>항목</th><th>요구사항</th>${STAGES.map(([, ko]) => `<th>${ko}</th>`).join('')}<th>실패</th><th>호출</th><th>비용 <span class="muted">/ ${esc(cap)}</span></th><th>최근 내용</th></tr>
    ${t.items
      .map((i) => {
        const blocked = t.phase === 'blocked' && t.blockItem === i.id && t.blockKind === 'agent';
        const last = blocked
          ? `<span class="error">진행 불가: ${esc(i.lastBlocked?.reason || t.blockReason)}</span>`
          : i.stage !== 'done' && i.lastFailure
            ? `<span class="error">${esc(i.lastFailure.message.split('\n')[0])}</span>`
            : esc(i.lastSummary || '');
        const tf = i.stage === 'done' && i.testEvidence?.length ? `<div class="muted">테스트: ${i.testEvidence.map((e) => `${esc(e.file)} (${esc(e.how)})`).join(', ')}</div>` : '';
        return `<tr data-item="${esc(i.id)}" class="${itemFilter === i.id ? 'sel' : ''}"><td><b>${esc(i.id)}</b> ${esc(i.title)}${i.kind ? ` <span class="muted">${esc(i.kind)}</span>` : ''}</td><td>${esc(i.reqs.join(', '))}</td>${STAGES.map(([s]) => cell(t, i, s)).join('')}<td class="c ${i.failures ? 'fail' : 'pend'}">${i.failures}/${t.config.maxFailures}</td><td class="c">${i.calls || 0}</td><td class="c">${usd(i.costUsd)}</td><td>${last}${tf}</td></tr>`;
      })
      .join('')}</table>
    <p class="muted">✓ 통과 · ● 에이전트 작업 중 · ○ 다음 차례 · ✗ 실패 (위첨자 = 그 단계 누적 실패) · 호출·비용 = 그 항목의 에이전트 호출 수와 누적 비용 · 행을 누르면 그 항목 기록만 봅니다.</p>`;
}
$('#d-matrix').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-item]');
  if (!tr) return;
  itemFilter = itemFilter === tr.dataset.item ? null : tr.dataset.item;
  render();
});

function renderFeedback(t) {
  $('#d-feedback').innerHTML =
    t.feedback
      .slice()
      .reverse()
      .map((f) => `<li>${esc(f.text)} <span class="muted">— ${feedbackState(f)}</span></li>`)
      .join('') || '<li class="muted">없음</li>';
}

/** 피드백 상태. 요구 승인 때 폐기된 요구를 가리켜 뺀 글은 그 사유를 보여 준다 (글은 그대로 남음). */
function feedbackState(f) {
  if (f.consumed) return `전달됨 (${esc(STAGE_KO[f.consumedBy] || f.consumedBy)})`;
  if (f.excluded) return `에이전트에 보내지 않음 (요구 v${esc(f.excluded.version)} ${esc(f.excluded.when || '승인')} 때 — ${esc(f.excluded.reason)})`;
  return '대기 중';
}

// 펼쳐 둔 <details>가 1.5초마다 닫히지 않도록, 내용이 바뀔 때만 다시 그린다.
const drawn = {};
function once(id, key, html) {
  if (drawn[id] === key) return;
  drawn[id] = key;
  $(id).innerHTML = html();
}

const VIOLATION_KO = {
  'out-of-scope': '범위 밖 파일 → 되돌림',
  protected: '보호 파일 → 되돌림',
  'test-tamper': '허용 안 된 테스트 → 되돌림',
  suppression: '우회 표시 → 직접 지워야 함',
};

/** 변경 검사 위반 기록 (작업 단위). 재계획 승인 뒤에도 남는다. */
function renderViolations(t) {
  const vs = t.violations || [];
  once('#d-violations', `${t.id}|${vs.length}`, () =>
    vs.length
      ? `<ul class="plain">${vs
          .slice()
          .reverse()
          .map(
            (v) =>
              `<li><span class="muted">${new Date(v.at).toLocaleString('ko-KR')} · 계획 v${esc(v.plan)}${v.item ? ` · ${esc(v.item)}` : ''} · ${esc(STAGE_KO[v.stage] || v.stage)}</span><ul>${v.list
                .map((x) => `<li>${code(`${x.file}${x.line ? `:${x.line}` : ''}`)} — ${esc(VIOLATION_KO[x.kind] || x.kind)}${x.text ? ` (${code(x.text)})` : ''}</li>`)
                .join('')}</ul></li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">없음</p>',
  );
}

function renderHistory(t) {
  once('#d-history', `${t.id}|${t.plan.history.length}`, () =>
    t.plan.history
      .slice()
      .reverse()
      .map(
        (h) => `<details><summary>v${h.version} ${h.kind === 'replan' ? '재계획' : '초기 계획'} · 항목 ${h.items.length}개 · ${new Date(h.at).toLocaleString('ko-KR')}</summary>
        ${h.trigger ? `<p><b>사유:</b> ${esc(h.trigger)}</p>` : ''}${h.reason ? `<p><b>변경 설명:</b> ${esc(h.reason)}</p>` : ''}
        <ul>${h.items.map((i) => `<li>${esc(i.id)} ${esc(i.title)} — ${code(i.verify)}</li>`).join('')}</ul></details>`,
      )
      .join('') || '<p class="muted">없음</p>');
}

function renderReqHistory(t) {
  const vs = t.reqs?.approved || [];
  once('#d-reqs', `${t.id}|${vs.length}`, () =>
    vs
      .slice()
      .reverse()
      .map((v) => {
        const diff = v.diff.map((c) => `<li>${KIND_KO[c.kind]} ${esc(c.id)}${c.kind === 'edit' ? `: ${esc(c.before)} → ${esc(c.after)}` : `: ${esc(c.after ?? c.before)}`}</li>`).join('');
        const revs = (v.revisions || []).map((r) => `<li>${esc(r.request)} <span class="muted">— 채택 ${esc(r.adopted.join(', ') || '없음')} · 거절 ${esc(r.rejected.join(', ') || '없음')}</span></li>`).join('');
        return `<details><summary>v${v.version} · REQ ${v.items.length}개 · ${new Date(v.at).toLocaleString('ko-KR')}${v.migrated ? ' · 이전 형식에서 옮김' : ''}</summary>
        <ul>${v.items.map((r) => `<li>${esc(r.id)}: ${esc(r.text)}</li>`).join('')}</ul>
        <p><b>바뀐 점</b></p><ul>${diff || '<li class="muted">없음</li>'}</ul>
        ${revs ? `<p><b>수정 요청</b></p><ul>${revs}</ul>` : ''}</details>`;
      })
      .join('') || '<p class="muted">없음</p>');
}

function renderEvents(t) {
  $('#d-filter').textContent = itemFilter ? `— ${itemFilter}만 보는 중` : '';
  const evs = t.events.filter((e) => !itemFilter || e.item === itemFilter).slice(-300).reverse();
  once('#d-events', `${t.id}|${itemFilter}|${t.events.length}|${t.events.at(-1)?.at}`, () => evs
    .map((e) => {
      const time = new Date(e.at).toLocaleTimeString('ko-KR', { hour12: false });
      const tag = [e.item, STAGE_KO[e.stage]].filter(Boolean).join(' · ');
      const detail = e.detail ? `<details><summary>${e.type === 'gate' || e.type === 'baseline' ? '출력 보기' : '자세히'}</summary><pre>${esc(e.detail)}</pre></details>` : '';
      return `<li><span class="time">${time}</span><span class="dot ${esc(e.status)}"></span><div>${tag ? `<span class="tag">${esc(tag)}</span>` : ''}${esc(e.summary)}${detail}</div></li>`;
    })
    .join(''));
}

function render() {
  if (!task) return;
  renderHead(task);
  renderReview(task);
  renderMatrix(task);
  renderFeedback(task);
  renderViolations(task);
  renderHistory(task);
  renderReqHistory(task);
  renderEvents(task);
}

$('#form-feedback').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = e.target.text.value.trim();
  if (!text) return;
  if (await act(task?.id, 'feedback', { text })) e.target.reset();
});

async function refresh() {
  try {
    await refreshList();
    const id = selected;
    const v = view;
    if (!id) return;
    const t = await api('GET', `/api/tasks/${encodeURIComponent(id)}`);
    if (v !== view || id !== selected) return; // 선택이 바뀐 뒤 도착한 응답
    if (task?.id === id && t.updatedAt < task.updatedAt) return; // 이미 그린 것보다 오래된 상태 (POST 응답보다 늦게 온 GET)
    task = t;
    render();
  } catch (err) {
    console.error(err);
  }
}

if (location.hash.length > 1) {
  selectTask(location.hash.slice(1));
  show('task');
}
refresh();
setInterval(refresh, 1500);
