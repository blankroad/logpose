// 사용자 UI: 진행 상황 보기, 의도 확인, 계획 승인·반려, 피드백. 승인은 여기서만 할 수 있다.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const code = (s) => `<code>${esc(s)}</code>`;

const PHASE = {
  intent: ['의도 확인 중', 'run'],
  intent_review: ['의도 확인 대기', 'wait'],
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
const STAGE_KO = { intent: '의도', plan: '계획', replan: '재계획', implement: '구현', verify: '검증', lint: '린트', 'lint-fix': '린트 수정', reverify: '재검증', docs: '문서' };

let selected = null;
let task = null;
let itemFilter = null;
let reviewKey = '';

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
  selected = li.dataset.id;
  itemFilter = null;
  reviewKey = '';
  location.hash = selected;
  show('task');
  refresh();
});

// ───────── 새 작업 ─────────
$('#btn-new').addEventListener('click', async () => {
  selected = null;
  location.hash = '';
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
  for (const k of ['testAll', 'lint', 'lintFix', 'maxFailures', 'docTemplate', 'docOutput', 'model', 'effort']) config[k] = f.get(k);
  $('#new-error').hidden = true;
  try {
    const t = await api('POST', '/api/tasks', { repo: f.get('repo'), title: f.get('title'), request: f.get('request'), config });
    e.target.reset();
    selected = t.id;
    location.hash = t.id;
    show('task');
    refresh();
  } catch (err) {
    $('#new-error').textContent = err.message;
    $('#new-error').hidden = false;
  }
});

// ───────── 작업 상세 ─────────
async function act(action, body) {
  try {
    task = await api('POST', `/api/tasks/${selected}/${action}`, body);
    reviewKey = '';
    render();
  } catch (err) {
    alert(err.message);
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
  $('#d-head').innerHTML = `<div class="head">
      <div>
        <h1>${esc(t.title)}</h1>
        <div class="meta">${badge(t.phase, t.paused)} · ${esc(t.repo)} · 항목 ${p.itemsDone}/${p.items} · 단계 ${p.stagesDone}/${p.stages} · 계획 v${t.plan.version} · 비용 $${(t.costUsd || 0).toFixed(2)}</div>
        ${cur}
      </div>
      <div class="actions">
        ${canPause ? (t.paused ? '<button data-act="resume">재개</button>' : '<button data-act="pause">일시정지</button>') : ''}
        ${canPause ? '<button data-act="abort" class="danger">중단</button>' : ''}
      </div>
    </div>`;
  $('#d-alert').innerHTML =
    t.phase === 'blocked'
      ? `<div class="panel bad"><h3>막힘</h3><div class="error">${esc(t.blockReason)}</div><div class="btns"><button class="primary" data-act="resume">다시 시도</button></div></div>`
      : '';
}

function reqTable(t, items) {
  const covered = new Map(t.intent.reqs.map((r) => [r.id, []]));
  for (const i of items) for (const r of i.reqs) covered.get(r)?.push(i.id);
  return `<table><tr><th>요구사항</th><th>내용</th><th>다루는 항목</th></tr>${t.intent.reqs
    .map((r) => {
      const by = covered.get(r.id);
      return `<tr><td>${esc(r.id)}</td><td>${esc(r.text)}</td><td class="${by.length ? '' : 'uncovered'}">${by.length ? esc(by.join(', ')) : '없음'}</td></tr>`;
    })
    .join('')}</table>`;
}

function renderReview(t) {
  const key = `${t.phase}|${JSON.stringify(t.intent?.reqs || [])}|${JSON.stringify(t.pendingPlan || null)}`;
  if (key === reviewKey) return;
  reviewKey = key;
  if (t.phase === 'intent_review') {
    const i = t.intent;
    const list = (arr) => (arr?.length ? `<ul>${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<p class="muted">없음</p>');
    $('#d-review').innerHTML = `<div class="panel attn">
      <h3>에이전트가 이해한 내용 — 맞는지 확인해 주세요</h3>
      <div class="restate">${esc(i.restatement)}</div>
      <h2>요구사항</h2>
      <table><tr><th>ID</th><th>내용</th></tr>${i.reqs.map((r) => `<tr><td>${esc(r.id)}</td><td>${esc(r.text)}</td></tr>`).join('')}</table>
      <h2>가정</h2>${list(i.assumptions)}
      <h2>질문</h2>${list(i.questions)}
      <label>답변·수정 사항 <span class="muted">(확인할 때 함께 보내거나, 수정 요청에 씁니다)</span><textarea id="rv-text" rows="3"></textarea></label>
      <div class="btns">
        <button class="primary" data-review="intent-approve">맞음 — 계획 시작</button>
        <button data-review="intent-reject">다시 이해시키기</button>
      </div></div>`;
  } else if (t.phase === 'plan_review' && t.pendingPlan) {
    const p = t.pendingPlan;
    const errs = p.errors.length ? `<div class="error"><b>하네스 계획 검사 오류 — 승인할 수 없음</b>\n${esc(p.errors.join('\n'))}</div>` : '';
    const trig = p.kind === 'replan' ? `<p><b>재계획 사유:</b> ${esc(p.trigger?.reason || '')}<br><b>에이전트 설명:</b> ${esc(p.reason)}</p>` : '';
    const frozen = t.items.filter((i) => i.stage === 'done');
    $('#d-review').innerHTML = `<div class="panel attn">
      <h3>${p.kind === 'replan' ? '재계획' : '구현 계획'} 승인 대기</h3>
      ${trig}${errs}
      ${frozen.length ? `<p class="muted">완료되어 유지되는 항목: ${esc(frozen.map((i) => i.id).join(', '))}</p>` : ''}
      <table><tr><th>ID</th><th>항목</th><th>요구사항</th><th>완료 조건</th><th>검증 명령</th><th>고칠 수 있는 테스트</th></tr>
      ${p.items
        .map(
          (i) =>
            `<tr><td>${esc(i.id)}</td><td>${esc(i.title)}</td><td>${esc(i.reqs.join(', '))}</td><td>${esc(i.acceptance)}</td><td>${code(i.verify)}</td><td>${i.tests.map(code).join(' ') || '<span class="muted">없음</span>'}</td></tr>`,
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
  } else {
    $('#d-review').innerHTML = '';
  }
}

$('#d-review').addEventListener('click', (e) => {
  const b = e.target.closest('[data-review]');
  if (!b) return;
  const text = $('#rv-text')?.value || '';
  const a = b.dataset.review;
  if (a === 'plan-reject-intent') return act('plan-reject', { text, toIntent: true });
  act(a, { text });
});
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  if (b.dataset.act === 'abort' && !confirm('이 작업을 중단할까요? 지금까지 바뀐 코드는 그대로 남습니다.')) return;
  act(b.dataset.act);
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
  $('#d-matrix').innerHTML = `<table class="matrix"><tr><th>항목</th><th>요구사항</th>${STAGES.map(([, ko]) => `<th>${ko}</th>`).join('')}<th>실패</th><th>최근 내용</th></tr>
    ${t.items
      .map((i) => {
        const last = i.stage !== 'done' && i.lastFailure ? `<span class="error">${esc(i.lastFailure.message.split('\n')[0])}</span>` : esc(i.lastSummary || '');
        return `<tr data-item="${esc(i.id)}" class="${itemFilter === i.id ? 'sel' : ''}"><td><b>${esc(i.id)}</b> ${esc(i.title)}</td><td>${esc(i.reqs.join(', '))}</td>${STAGES.map(([s]) => cell(t, i, s)).join('')}<td class="c ${i.failures ? 'fail' : 'pend'}">${i.failures}/${t.config.maxFailures}</td><td>${last}</td></tr>`;
      })
      .join('')}</table>
    <p class="muted">✓ 통과 · ● 에이전트 작업 중 · ○ 다음 차례 · ✗ 실패 (위첨자 = 그 단계 누적 실패) · 행을 누르면 그 항목 기록만 봅니다.</p>`;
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
      .map((f) => `<li>${esc(f.text)} <span class="muted">— ${f.consumed ? `전달됨 (${esc(STAGE_KO[f.consumedBy] || f.consumedBy)})` : '대기 중'}</span></li>`)
      .join('') || '<li class="muted">없음</li>';
}

// 펼쳐 둔 <details>가 1.5초마다 닫히지 않도록, 내용이 바뀔 때만 다시 그린다.
const drawn = {};
function once(id, key, html) {
  if (drawn[id] === key) return;
  drawn[id] = key;
  $(id).innerHTML = html();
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

function renderEvents(t) {
  $('#d-filter').textContent = itemFilter ? `— ${itemFilter}만 보는 중` : '';
  const evs = t.events.filter((e) => !itemFilter || e.item === itemFilter).slice(-300).reverse();
  once('#d-events', `${t.id}|${itemFilter}|${t.events.length}|${t.events.at(-1)?.at}`, () => evs
    .map((e) => {
      const time = new Date(e.at).toLocaleTimeString('ko-KR', { hour12: false });
      const tag = [e.item, STAGE_KO[e.stage]].filter(Boolean).join(' · ');
      const detail = e.detail ? `<details><summary>${e.type === 'gate' ? '출력 보기' : '자세히'}</summary><pre>${esc(e.detail)}</pre></details>` : '';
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
  renderHistory(task);
  renderEvents(task);
}

$('#form-feedback').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = e.target.text.value.trim();
  if (!text) return;
  await act('feedback', { text });
  e.target.reset();
});

async function refresh() {
  try {
    await refreshList();
    if (selected) {
      task = await api('GET', `/api/tasks/${selected}`);
      render();
    }
  } catch (err) {
    console.error(err);
  }
}

if (location.hash.length > 1) {
  selected = location.hash.slice(1);
  show('task');
}
refresh();
setInterval(refresh, 1500);
