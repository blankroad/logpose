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
  review: ['교차 검토 중', 'run'],
  accept_review: ['수락 대기', 'wait'],
  done: ['완료', 'ok'],
  rejected: ['반려', 'fail'],
  blocked: ['막힘', 'fail'],
  aborting: ['중단 중 (자식 종료 대기)', 'run'],
  aborted: ['중단', ''],
};
const ENDED = ['done', 'aborted', 'rejected'];
const STAGES = [
  ['red', '실패 재현'],
  ['implement', '구현'],
  ['verify', '검증'],
  ['lint', '린트'],
  ['reverify', '재검증'],
];
const KIND_KO = { add: '추가', remove: '삭제', edit: '문장 변경', same: '그대로' };
const approvedReqs = (t) => t.reqs?.approved?.at(-1)?.items || [];
const STAGE_KO = { intent: '의도', 'intent-revise': '요구 수정안', plan: '계획', replan: '재계획', implement: '구현', verify: '검증', lint: '린트', 'lint-fix': '린트 수정', reverify: '재검증', docs: '문서', baseline: '시작 기준', red: '실패 재현', prepare: '테스트 준비', review: '교차 검토' };
const CASE_KO = { missing: '파일 없음', error: '실행 오류', none: '대상 0건', fail: '단언 실패', pass: '통과' };
const EVIDENCE_KO = { 'fail-to-pass': '실패 재현 → 통과', 'same-before-after': '변경 전후 같은 케이스 통과', 'check-command': '검사 명령', 'existing-result': '기존 검사 결과 연결', 'no-case': '케이스 확인 없음 (검증 제한)' };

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
  for (const s of ['#d-head', '#d-alert', '#d-review', '#d-progress', '#d-results', '#d-matrix', '#d-feedback', '#d-followups', '#d-runs', '#d-log', '#d-f8', '#d-constraints', '#d-handoff', '#d-diff', '#d-violations', '#d-history', '#d-reqs', '#d-events']) $(s).innerHTML = '';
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
        <div>${badge(t.phase, t.paused)}${t.unconfirmed ? ' <span class="badge wait">사용자 미확인</span>' : ''} <span class="muted">${p.itemsDone}/${p.items} 항목</span></div>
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
  docSets = Array.isArray(list) ? list : [];
  sel.innerHTML = '<option value="">문서화 안 함</option>' + docSets.map(docSetOption).join('');
  docOutHint();
});
// M4: 문서 양식 — 세트(폴더 + 매니페스트)와 예전 단일 .md 템플릿. 잘못된 세트는 사유와 함께 고를 수 없게 보인다.
let docSets = [];
function docSetOption(s) {
  const name = typeof s === 'string' ? s : s.name;
  if (typeof s === 'string') return `<option value="${esc(name)}">${esc(name)}</option>`;
  const files = (s.files || []).map((f) => f.path).join(', ');
  const label = s.error ? `${s.name} — 쓸 수 없음: ${s.error}` : `${s.title}${s.legacy ? '' : ` (${s.files?.length || 0}파일: ${files})`}`;
  return `<option value="${esc(name)}"${s.error ? ' disabled' : ''}>${esc(label)}</option>`;
}
/** 고른 양식의 문서 경로 예시를 입력 칸 안내로 (폴더형 세트는 폴더를 적는다) */
function docOutHint() {
  const f = $('#form-new');
  const name = f?.docTemplate?.value;
  const s = docSets.find((x) => x && x.name === name);
  if (f?.docOutput) f.docOutput.placeholder = s?.out?.example ? `${s.out.example}${s.out.kind === 'dir' ? ' (폴더)' : ''}` : 'docs/design/login.md';
}
$('#form-new [name=docTemplate]')?.addEventListener('change', docOutHint);
$('#form-new [name=repo]').addEventListener('change', async (e) => {
  const cfg = await api('GET', `/api/repo-config?repo=${encodeURIComponent(e.target.value.trim())}`).catch(() => ({}));
  const f = $('#form-new');
  for (const [k, v] of Object.entries(cfg)) {
    if (!f[k] || !v) continue;
    if (f[k].type === 'checkbox') f[k].checked = Boolean(v);
    else if (!f[k].value) f[k].value = v;
  }
  showProfile();
});
/** node 프로필 전용 칸은 프로필을 고를 때만 보인다 */
function showProfile() {
  const node = $('#form-new [name=profile]')?.value === 'node';
  for (const el of document.querySelectorAll?.('#form-new [data-profile]') || []) el.hidden = !node;
}
$('#form-new [name=profile]')?.addEventListener('change', showProfile);
showProfile();
/** 새 작업 폼 → 만들기 요청 본문. 프로필 승인과 빠진 검사의 사유(예외)는 설정이 아니라 승인 기록으로 간다. */
function newTaskBody(f) {
  const config = {};
  for (const k of ['profile', 'testAll', 'testDir', 'lint', 'lintFix', 'typecheck', 'maxFailures', 'maxItemUsd', 'maxTaskUsd', 'docTemplate', 'docOutput', 'model', 'effort', 'acceptMode', 'review', 'reviewModel', 'reviewTimeoutSec', 'reviewMaxUsd', 'reviewUsdPerMTok']) config[k] = f.get(k) ?? '';
  config.typecheckOn = f.get('typecheckOn') === 'on';
  // M5: 교차 검토 필수 여부 (기본 꺼짐). 검토 백엔드를 고르지 않으면 필수도 끈다
  config.reviewRequired = Boolean(config.review) && f.get('reviewRequired') === 'on';
  const body = { repo: f.get('repo'), title: f.get('title'), request: f.get('request'), config };
  if (config.profile === 'node') {
    body.approveProfile = f.get('approveProfile') === 'on';
    body.waivers = [
      ['lint', f.get('waiveLint')],
      ['typecheck', f.get('waiveTypecheck')],
    ]
      .filter(([, r]) => String(r || '').trim())
      .map(([check, reason]) => ({ check, reason: String(reason).trim() }));
  }
  return body;
}
$('#form-new').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('#new-error').hidden = true;
  try {
    const t = await api('POST', '/api/tasks', newTaskBody(f));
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
  const canAbort = !ENDED.includes(t.phase) && t.phase !== 'aborting';
  // 중단이 자식 종료를 확인하지 못해 멈춰 있으면(활성 루프 없음) 다시 확인 버튼
  const abortRetry = t.phase === 'aborting' && t.abortWait && !t.active;
  const canPause = canAbort && t.phase !== 'accept_review';
  $('#d-head').innerHTML = `<div class="head" data-task="${esc(t.id)}">
      <div>
        <h1>${esc(t.title)}</h1>
        <div class="meta">${badge(t.phase, t.paused)} · ${esc(t.repo)} · 항목 ${p.itemsDone}/${p.items} · 단계 ${p.stagesDone}/${p.stages} · 요구 v${t.reqs?.approved?.at(-1)?.version || 0} · 계획 v${t.plan.version} · 비용 ${usd(t.costUsd)} · ${esc(budgetLine(t.config))} · 판정 ${t.config?.profile === 'node' ? 'node 프로필 (케이스 단위)' : '종료 코드'}</div>
        ${cur}
        ${docLine(t)}
        ${t.reqChange ? '<div class="now muted">요구 변경 대기 — 진행 중인 단계가 끝나면 요구 확인 화면이 열립니다</div>' : ''}
      </div>
      <div class="actions">
        ${['running', 'plan_review', 'replanning', 'accept_review'].includes(t.phase) && !t.reqChange ? '<button data-act="req-change">요구 변경</button>' : ''}
        ${canPause ? (t.paused ? '<button data-act="resume">재개</button>' : '<button data-act="pause">일시정지</button>') : ''}
        ${canAbort ? '<button data-act="abort" class="danger">중단</button>' : ''}
        ${abortRetry ? '<button data-act="abort" class="danger">중단 다시 확인</button>' : ''}
      </div>
    </div>
    ${abortRetry ? `<div class="warnbox" data-abort-wait="1"><b>중단을 마치지 못함:</b> ${esc(t.abortWait.reason)}</div>` : ''}`;
  // 상한 입력 중에 1.5초 갱신이 입력을 지우지 않도록, 내용이 바뀔 때만 다시 그린다
  const c = t.config || {};
  const key = t.phase === 'blocked' ? [t.id, t.blockKind, t.blockReason, t.blockedFrom, Boolean(t.reqChange), t.costUsd, c.maxItemUsd, c.maxTaskUsd, t.reqs?.draft?.rev].join('|') : `${t.id}|-`;
  once('#d-alert', key, () => (t.phase === 'blocked' ? blockedPanel(t) : ''));
}

/** M4: 문서 양식·산출 경로(문서 단계의 쓰기 범위)와 마지막 문서 검사 결과. 양식이 없으면 문서 단계 없음 */
function docLine(t) {
  const set = t.docSet;
  if (!set) return t.config?.docTemplate ? `<div class="muted" data-doc="pending">문서 양식 ${esc(t.config.docTemplate)} — 산출 경로 ${esc(t.config.docOutput || '')}</div>` : '';
  const paths = (set.files || []).map((f) => f.path);
  const c = t.docCheck;
  const state = !c ? '' : c.ok ? ' · <span class="ok">문서 검사 통과</span>' : ` · <span class="fail">문서 검사 실패 ${(c.problems || []).length}건</span>`;
  const mm = (t.docMismatches || []).length ? ` · <span class="fail">요구·구현 불일치 보고 ${t.docMismatches.length}건</span>` : '';
  const probs = c && !c.ok ? `<ul class="plain small">${(c.problems || []).map((p) => `<li>${esc(p.file)}: ${esc(p.text)}</li>`).join('')}</ul>` : '';
  return `<div class="muted" data-doc="${esc(set.name)}">문서 양식 <b>${esc(set.title)}</b> — 산출 ${paths.map((p) => `<code>${esc(p)}</code>`).join(', ')}${state}${mm}${probs}</div>`;
}

const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const capText = (v) => (typeof v === 'number' && v > 0 ? usd(v) : '상한 없음');
/** 비용 상한 표시. 비워 두면 상한 없음. */
function budgetLine(c = {}) {
  const item = capText(c.maxItemUsd);
  const task = capText(c.maxTaskUsd);
  return item === '상한 없음' && task === '상한 없음' ? '비용 상한 없음' : `상한 항목 ${item} · 작업 ${task}`;
}

/** 수락 대기 안내: 마지막 가져오기 기록에 맞춰 원본 작업 트리 적용·전용 브랜치 인계 상태를 보인다 */
function importState(t) {
  const list = t.imports || [];
  const last = list.at(-1);
  const where = '아래 "격리 공간 · 검증본 · 가져오기"에서 가져옵니다.';
  if (!last) return `원본에는 아직 아무것도 쓰지 않았습니다 — ${where}`;
  const applied = list.filter((i) => i.mode !== 'branch').at(-1);
  const branch = list.filter((i) => i.mode === 'branch').at(-1);
  const parts = [];
  if (applied) parts.push(`원본 작업 트리에 검증본 ${esc(applied.checkpoint)}(${esc(applied.item)})까지 적용함 (${esc(String(applied.at || '').slice(0, 19).replace('T', ' '))}, index·HEAD는 그대로 — 커밋은 직접)`);
  else parts.push('원본 작업 트리는 그대로입니다');
  if (branch) parts.push(`브랜치 ${esc(branch.branch)}에 검증본 ${esc(branch.checkpoint)}(${esc(branch.item)})까지 인계함 (현재 브랜치·작업 트리는 그대로)`);
  return `${parts.join(' · ')}.`;
}

/**
 * 막힘 패널. 진행 불가(에이전트)는 요구 변경 / 재계획 요청 / 그대로 재시도, 비용 상한은 상한 변경 뒤 다시 시도.
 * 요구 변경 중 수정안 호출이 막혔으면 요구 변경을 접고 하던 단계로 돌아갈 수 있다.
 */
function blockedPanel(t) {
  const kind = t.blockKind || 'error';
  const title =
    {
      agent: '진행 불가 — 에이전트가 멈춤을 요청함 (실패로 세지 않음)',
      budget: '비용 상한에 닿음 — 다음 호출을 하지 않음',
      tamper: '쓰기 거부 위반 — 원본 저장소나 앱 상태가 바뀜 (확인 뒤 다시 시도)',
      procs: '자식 프로세스 종료를 확인하지 못함 — 기록·잠금 유지 (확인 뒤 다시 시도)',
      sandbox: '실행 경계(쓰기 차단)를 쓸 수 없음 — 보호되지 않은 실행을 하지 않음',
      prefail: '기존 실패 — 항목 시작 때 이미 실패하던 케이스가 있음 (기본 차단)',
      baseline: '시작 기준을 잴 수 없음 — 비교 기준 없이 진행하지 않음',
    }[kind] || '막힘';
  const fromRun = ['running', 'plan_review', 'replanning'].includes(t.blockedFrom);
  const btns = [`<button class="primary" data-act="resume">${kind === 'agent' ? '그대로 재시도' : ['prefail', 'baseline'].includes(kind) ? '다시 측정' : '다시 시도'}</button>`];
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
  // M1b-6: 기존 실패는 사유를 적어 예외로 승인할 수 있다 (검증 제한으로 기록·표시)
  const waive =
    kind === 'prefail'
      ? `<label>예외 승인 사유 <span class="muted">(필수 — 수락 화면과 승인 기록에 남음)</span><textarea id="pf-reason" rows="2"></textarea></label>
         <div class="btns"><button data-act="prefail-waive">사유와 함께 예외 승인 — 이 실패를 허용하고 진행</button></div>`
      : '';
  return `<div class="panel bad" data-task="${esc(t.id)}" data-rev="${esc(t.reqs?.draft?.rev ?? '')}" data-kind="${esc(kind)}"><h3>${esc(title)}</h3><div class="error">${esc(t.blockReason)}</div>${budget}${waive}<div class="btns">${btns.join(' ')}</div></div>`;
}

/**
 * 계획 승인 표의 한 줄. 케이스 판정 항목(testCases)은 검증 명령 대신 지정 케이스(파일 › 전체 이름)를 보이고,
 * 테스트 준비 호출이 쓸 수 있는 승인 경로(testFiles·케이스 파일·tests)를 함께 보인다 (M1b 수정 1차).
 */
function planRow(i) {
  const none = '<span class="muted">없음</span>';
  const cases = i.testCases || [];
  const target = cases.length
    ? `<div class="muted">케이스 판정 — 앱이 실행 인수를 만듦</div>${cases.map((c) => code(`${c.file} › ${c.name}`)).join('<br>')}`
    : i.verify
      ? code(i.verify)
      : none;
  const prep = [...new Set([...(i.testFiles || []), ...cases.map((c) => c.file), ...(i.tests || [])])];
  const edit = cases.length
    ? `<div class="muted">테스트 준비가 쓸 수 있는 파일</div>${prep.map(code).join(' ')}`
    : (i.tests || []).map(code).join(' ') || none;
  return `<tr><td>${esc(i.id)}</td><td>${esc(i.kind || '—')}</td><td>${esc(i.title)}</td><td>${esc(i.reqs.join(', '))}</td><td>${esc(i.acceptance)}</td><td>${target}</td><td>${(i.testFiles || []).map(code).join(' ') || none}</td><td>${edit}</td></tr>`;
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
  const key = `${t.id}|${t.phase}|${JSON.stringify(t.reqs?.draft || null)}|${JSON.stringify(t.pendingPlan || null)}|${t.plan.version}|${t.acceptance?.decision || ''}|${(t.acceptCheck?.exceptions || []).length}|${JSON.stringify(t.review?.current || null)}`;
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
      <table><tr><th>ID</th><th>유형</th><th>항목</th><th>요구사항</th><th>완료 조건</th><th>검증 대상</th><th>테스트 파일 (저장소에 남음)</th><th>고칠 수 있는 테스트</th></tr>
      ${p.items.map(planRow).join('')}</table>
      <h2>요구사항 연결</h2>${reqTable(t, [...frozen, ...p.items])}
      ${p.notes ? `<h2>참고</h2><p>${esc(p.notes)}</p>` : ''}
      <label>수정 요청 내용<textarea id="rv-text" rows="3"></textarea></label>
      <div class="btns">
        <button class="primary" data-review="plan-approve" ${p.errors.length ? 'disabled' : ''}>승인 — 구현 시작</button>
        <button data-review="plan-reject">계획 수정 요청</button>
        <button data-review="plan-reject-intent">의도부터 다시</button>
      </div></div>`;
    $('#rv-text').value = stash.get(t);
  } else if (t.phase === 'accept_review') {
    // 자동 검사 통과 뒤에도 사용자가 수락해야 끝난다. 판정 근거(유형별)와, 있으면 검증 제한을 함께 보인다.
    const cps = t.checkpoints || [];
    const ev = t.evidence || {};
    const tally = Object.keys(EVIDENCE_KO)
      .filter((k) => ev[k])
      .map((k) => `${EVIDENCE_KO[k]} ${ev[k]}`)
      .join(' · ');
    const rv = reviewPanel(t);
    $('#d-review').innerHTML = `<div class="panel attn" data-task="${esc(t.id)}" data-panel="accept" data-rev="">
      <h3>사용자 수락 대기 — 모든 항목이 자동 검사를 통과함</h3>
      ${acceptCheckLine(t)}
      ${tally ? `<p data-evidence="1"><b>판정 근거:</b> ${esc(tally)}</p>` : ''}
      ${t.verifyLimit ? `<div class="warnbox" data-limit="1"><b>검증 제한:</b> ${esc(t.verifyLimit)}</div>` : ''}
      ${rv.html}
      <p data-import-state="1">검증본 ${cps.length}개 · 가져오기 ${(t.imports || []).length}회. ${importState(t)}</p>
      <label>수락·반려 메모 <span class="muted">(반려는 사유 필수 — 자동 검사가 놓친 문제면 그 내용을 적습니다. 파일럿 집계에 남음${rv.hold ? '. 미검토 수락·이견 수용도 이 칸의 사유가 필수' : ''})</span><textarea id="rv-text" rows="2"></textarea></label>
      <div class="btns"><button class="primary" data-review="accept" ${rv.hold ? 'disabled' : ''}>수락 — 작업 완료</button> ${rv.btns} <button data-review="reject">반려</button></div></div>`;
    $('#rv-text').value = stash.get(t);
  } else if (t.phase === 'done' && t.acceptance?.decision === 'auto') {
    // 예외만 확인: 예외 없는 작업은 자동 완료되고 사용자 미확인으로 남는다. 나중에 확인해 수락·반려를 기록할 수 있다
    $('#d-review').innerHTML = `<div class="panel" data-task="${esc(t.id)}" data-panel="accept" data-rev="" data-unconfirmed="1">
      <h3>자동 완료 — 사용자 미확인 <span class="muted">(예외만 확인 설정, 예외 없음 · ${esc(String(t.acceptance.at || '').slice(0, 19).replace('T', ' '))})</span></h3>
      <p class="muted">확인한 뒤 수락하거나, 문제가 있으면 사유를 적어 반려합니다 (반려 사유는 "수동 확인에서만 발견한 문제"로 집계).</p>
      <label>확인 메모 <span class="muted">(반려는 사유 필수)</span><textarea id="rv-text" rows="2"></textarea></label>
      <div class="btns"><button class="primary" data-review="accept">확인 — 수락</button> <button data-review="reject">반려</button></div></div>`;
    $('#rv-text').value = stash.get(t);
  } else {
    $('#d-review').innerHTML = '';
  }
}

const PARTIAL_KO = { abort: '중단', blocked: '막힘', replan: '재계획' };
const fileList = (fs) => (fs || []).map((f) => `${f.status} ${f.path}`).join(', ');
/** 격리 공간·검증본·미완료 패치·가져오기·늦은 응답. 고른 값이 1.5초 갱신에 지워지지 않게 내용이 바뀔 때만 다시 그린다. */
function renderHandoff(t) {
  const cps = t.checkpoints || [];
  const parts = t.partials || [];
  const imps = t.imports || [];
  const late = t.late || [];
  const ws = t.workspace;
  const key = [t.id, t.phase, t.active, cps.length, parts.length, imps.length, late.length, (t.lateProblems || []).length, late.filter((l) => !l.verified).length, ws?.removedAt].join('|');
  const base = `/api/tasks/${encodeURIComponent(t.id)}`;
  once('#d-handoff', key, () => {
    const wsLine = ws ? `<p class="muted">격리 공간 ${code(ws.path)}${ws.removedAt ? ' — 정리함' : ''} · 원본 ${code(t.repo)}</p>` : '<p class="muted">격리 공간 없음 (예전 작업)</p>';
    const cpRows = cps
      .map(
        (c) => `<tr><td>${c.n}</td><td>${esc(c.item)}</td><td>${esc(new Date(c.at).toLocaleString('ko-KR'))}</td><td>${esc(fileList(c.files)) || '<span class="muted">없음</span>'}</td>
        <td><button data-view="checkpoint:${c.n}:item">항목 diff</button> <button data-view="checkpoint:${c.n}:all">누적 diff</button>
        <a href="${base}/checkpoints/${c.n}/patch" download>패치 내려받기</a></td></tr>`,
      )
      .join('');
    const ptRows = parts
      .map(
        (p) => `<tr><td>${p.n}</td><td>${esc(p.item)}</td><td>${esc(PARTIAL_KO[p.reason] || p.reason)}</td><td>${p.base ? `검증본 ${p.base}` : '작업 시작'} 대비</td><td>${esc(fileList(p.files))}</td>
        <td><button data-view="partial:${p.n}:all">diff</button> <a href="${base}/partials/${p.n}/patch" download>패치 내려받기</a></td></tr>`,
      )
      .join('');
    const canImport = cps.length && ws && !ws.removedAt && !t.active && t.phase !== 'aborting';
    const imp = canImport
      ? `<div class="row" data-task="${esc(t.id)}"><label>검증본<select id="imp-cp"><option value="last">마지막 (${cps.at(-1).n})</option>${cps
          .map((c) => `<option value="${c.n}">${c.n} · ${esc(c.item)}</option>`)
          .join('')}</select></label>
        <label>방식<select id="imp-mode"><option value="patch">패치 — 원본 작업 트리만 바꿈 (index·HEAD 그대로)</option><option value="branch">전용 브랜치 logpose/${esc(t.id)}에 커밋</option></select></label>
        ${ENDED.includes(t.phase) ? '<label><input type="checkbox" id="imp-clean"> 가져온 뒤 격리 공간 정리</label>' : ''}
        <button class="primary" data-act="import">가져오기</button></div>
        <p class="muted">가져오기 전에 원본의 HEAD·브랜치·index·작업 트리가 작업 시작 때와 같은지 확인합니다. 다르거나 패치가 깨끗이 적용되지 않으면 아무것도 쓰지 않고 멈춥니다.</p>`
      : '';
    const clean = ws && !ws.removedAt && ENDED.includes(t.phase) && !t.active ? `<div data-task="${esc(t.id)}"><button data-act="cleanup">격리 공간 정리</button></div>` : '';
    const impList = imps.length
      ? `<p><b>가져오기 기록</b></p><ul class="plain">${imps
          .map((i) => `<li>${esc(new Date(i.at).toLocaleString('ko-KR'))} · 검증본 ${i.checkpoint}(${esc(i.item)}) · ${i.mode === 'branch' ? `브랜치 ${code(i.branch)}` : `패치 ${(i.files || []).length}개 파일`}${i.warning ? ` · <span class="error">${esc(i.warning)}</span>` : ''}${
            i.cleanup ? (i.cleanup.ok ? ' · 격리 공간 정리함' : ` · <span class="error" data-import-cleanup-failed="1">가져오기는 끝남 — 함께 요청한 정리 실패: ${esc(i.cleanup.error)}</span>`) : ''
          }</li>`)
          .join('')}</ul>`
      : '';
    // 수정 2차: 서명이 확인되지 않은 기록(앱 밖 추가·변경)과 기록 파일 문제(삭제·줄어듦)를 드러낸다. 예전 형식은 따로 표시
    const lateBad = t.lateProblems || [];
    const mark = (l) => (l.verified ? '' : l.legacy ? ' · <span class="muted">예전 기록(서명 없음)</span>' : ' · <span class="error" data-late-unverified="1">서명 확인 안 됨 — 앱이 쓴 기록이 아님</span>');
    const lateList =
      late.length || lateBad.length
        ? `<details${lateBad.length ? ' open' : ''}><summary>늦은 응답 ${late.length}건 — 상태에 반영하지 않음${lateBad.length ? ` · <span class="error">기록 문제 ${lateBad.length}건</span>` : ''}</summary>${
            lateBad.length ? `<ul class="plain">${lateBad.map((p) => `<li class="error" data-late-problem="1">${esc(p.name || '')} ${esc(p.message)}</li>`).join('')}</ul>` : ''
          }<ul class="plain">${late
            .map((l) => `<li>${esc(new Date(l.at).toLocaleString('ko-KR'))} · ${esc(STAGE_KO[l.stage] || l.stage || l.type)} · ${code(l.call || '')} 시도 ${esc(l.attempt)} → 현재 ${esc(l.current)}${l.summary ? ` · ${esc(l.summary)}` : ''}${mark(l)}</li>`)
            .join('')}</ul></details>`
        : '';
    return `${wsLine}
      <p><b>검증본</b> <span class="muted">— 앱 전용 ref, 사용자 브랜치는 만들지 않음</span></p>
      ${cps.length ? `<table><tr><th>#</th><th>항목</th><th>시각</th><th>이 항목의 변경</th><th></th></tr>${cpRows}</table>` : '<p class="muted">아직 없음</p>'}
      <p><b>미완료 패치</b> <span class="muted">— 중단·막힘·재계획으로 끝난 항목의 변경 (가져오기에 들어가지 않음)</span></p>
      ${parts.length ? `<table><tr><th>#</th><th>항목</th><th>사유</th><th>기준</th><th>변경</th><th></th></tr>${ptRows}</table>` : '<p class="muted">없음</p>'}
      ${imp}${clean}${impList}${lateList}`;
  });
}

/** 검증본·미완료 패치 diff 열기 */
$('#d-handoff').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-view]');
  if (!b || !task) return;
  const [kind, n, scope] = b.dataset.view.split(':');
  const id = task.id;
  const v = view;
  try {
    const r = await api('GET', `/api/tasks/${encodeURIComponent(id)}/${kind === 'checkpoint' ? 'checkpoints' : 'partials'}/${n}${scope === 'item' ? '?scope=item' : ''}`);
    if (v !== view || selected !== id) return;
    const title = `${kind === 'checkpoint' ? '검증본' : '미완료 패치'} ${n}${kind === 'checkpoint' ? (scope === 'item' ? ' — 이 항목의 변경' : ' — 작업 시작 대비 누적') : ''}`;
    $('#d-diff').innerHTML = `<details open><summary>${esc(title)} · 파일 ${r.files.length}개</summary><pre>${esc(r.diff || '(변경 없음)')}</pre></details>`;
  } catch (err) {
    if (v === view) alert(err.message);
  }
});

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
  if (b.dataset.act === 'abort' && !confirm('이 작업을 중단할까요? 진행 중인 에이전트·명령을 종료하고, 진행 중이던 항목의 변경은 미완료 패치로 보관합니다.')) return;
  if (b.dataset.act === 'cleanup' && !confirm('격리 공간을 지울까요? 검증본·미완료 패치 파일은 남지만 이 작업에서 다시 가져올 수는 없습니다.')) return;
  // 막힘 패널의 요구 변경 취소: 패널을 그릴 때의 초안 번호를 보낸다. 상한 저장: 입력한 값 (빈 값 = 상한 없음)
  const a = b.dataset.act;
  const body =
    a === 'req-change-cancel'
      ? { rev: Number(holder.dataset.rev) }
      : a === 'budget'
        ? { maxItemUsd: $('#bg-item')?.value ?? '', maxTaskUsd: $('#bg-task')?.value ?? '' }
        : a === 'prefail-waive'
          ? { text: $('#pf-reason')?.value ?? '' }
          : a === 'import'
          ? { checkpoint: $('#imp-cp')?.value || 'last', mode: $('#imp-mode')?.value || 'patch', cleanup: Boolean($('#imp-clean')?.checked) }
          : a === 'followup-adopt' || a === 'followup-dismiss'
            ? { id: b.dataset.id }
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
  $('#d-matrix').innerHTML = `<table class="matrix"><tr><th>항목</th><th>요구사항</th>${STAGES.map(([, ko]) => `<th>${ko}</th>`).join('')}<th>실패</th><th>호출</th><th>비용 <span class="muted">/ ${esc(cap)}</span></th><th>결과</th><th>최근 내용</th></tr>
    ${t.items
      .map((i) => {
        const blocked = t.phase === 'blocked' && t.blockItem === i.id && t.blockKind === 'agent';
        const last = blocked
          ? `<span class="error">진행 불가: ${esc(i.lastBlocked?.reason || t.blockReason)}</span>`
          : i.stage !== 'done' && i.lastFailure
            ? `<span class="error">${esc(i.lastFailure.message.split('\n')[0])}</span>`
            : esc(i.lastSummary || '');
        const tf = i.stage === 'done' && i.testEvidence?.length ? `<div class="muted">테스트: ${i.testEvidence.map((e) => `${esc(e.file)} (${esc(e.how)})`).join(', ')}</div>` : '';
        const ev = i.evidence ? `<div class="muted" data-evidence="${esc(i.evidence.type)}">근거: ${esc(EVIDENCE_KO[i.evidence.type] || i.evidence.type)}${(() => {
          const cs = i.evidence.green?.length ? i.evidence.green : i.evidence.cases || [];
          return cs.length ? ` — ${esc(cs.map((c) => c.id).join(', '))}` : i.evidence.cmd ? ` — ${esc(i.evidence.cmd)}` : '';
        })()}</div>` : '';
        const diags = i.stage !== 'done' && !blocked ? diagList(i.lastFailure) : '';
        return `<tr data-item="${esc(i.id)}" class="${itemFilter === i.id ? 'sel' : ''}"><td><b>${esc(i.id)}</b> ${esc(i.title)}${i.kind ? ` <span class="muted">${esc(i.kind)}</span>` : ''}</td><td>${esc(i.reqs.join(', '))}</td>${STAGES.map(([s]) => cell(t, i, s)).join('')}<td class="c ${i.failures ? 'fail' : 'pend'}">${i.failures}/${t.config.maxFailures}</td><td class="c">${i.calls || 0}</td><td class="c">${usd(i.costUsd)}</td><td class="nw" data-outcome="${esc(outcomeOf(t, i).key)}">${esc(outcomeOf(t, i).ko)}</td><td>${last}${diags}${tf}${ev}</td></tr>`;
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
      .map((f) => `<li>${f.item ? `<span class="tag" data-fb-item="${esc(f.item)}">${esc(f.item)} 항목</span> ` : ''}${esc(f.text)} <span class="muted">— ${feedbackState(f)}</span></li>`)
      .join('') || '<li class="muted">없음</li>';
  // 항목 의견 대상: 지금 계획의 끝나지 않은 항목 (계획 확인 중이면 계획안의 항목). 고른 값은 목록이 바뀌어도 유지
  const ids = [...new Set([...t.items.filter((i) => i.stage !== 'done').map((i) => i.id), ...(t.phase === 'plan_review' ? (t.pendingPlan?.items || []).map((i) => i.id) : [])])];
  once('#fb-item', `${t.id}|${ids.join(',')}`, () => `<option value="">작업 전체</option>${ids.map((id) => `<option value="${esc(id)}">항목 ${esc(id)}</option>`).join('')}`);
}

/** 피드백 상태. 요구 승인 때 폐기된 요구를 가리켜 뺀 글은 그 사유를 보여 준다 (글은 그대로 남음). */
function feedbackState(f) {
  if (f.consumed) return `전달됨 (${esc(STAGE_KO[f.consumedBy] || f.consumedBy)}${f.consumedItem ? ` · ${esc(f.consumedItem)}` : ''})`;
  if (f.held) return `전달 보류 — ${esc(f.held.reason)} (의견을 단 항목과 같은지 확인할 수 없어 어느 호출에도 보내지 않음)`;
  if (f.item && !f.excluded) return `대기 중 — ${esc(f.item)}의 다음 호출에 전달`;
  if (f.excluded) return `에이전트에 보내지 않음 (요구 v${esc(f.excluded.version)} ${esc(f.excluded.when || '승인')} 때 — ${esc(f.excluded.reason)})`;
  return '대기 중';
}

// ───────── M3: 요구별 진척·결과 구분·후속 제안·시도 기록·F8 ─────────
const OUTCOME_KO = { pending: '대기', active: '진행', fail: '실패', pass: '통과', limited: '검증 제한', refactor: '예외 · 변경 전후', config: '예외 · 설정', satisfied: '예외 · 이미 충족' };
/** 항목 결과 (서버가 계산해 보냄 — 예전 응답이면 빈 값) */
const outcomeOf = (t, i) => i.outcome || { key: '', ko: '' };
const EXCEPTION_KO = {
  'req-change': '요구 변경',
  limit: '검증 제한',
  followup: '후속 제안 미결정',
  dissent: '에이전트 이견',
  'doc-mismatch': '요구·구현 불일치',
  'review-dissent': '교차 검토 이견',
  'review-blocked': '필수 검토 막힘',
  'review-expired': '검토 판정 만료',
  unreviewed: '미검토',
};
const FOLLOWUP_KO = { proposed: '미결정', adopted: '채택 (요구 변경 대기)', drafted: '요구 초안에 들어감', approved: '요구 승인됨 (계획 승인 대기)', active: '활성 (계획에 연결)', dismissed: '접음', dropped: '요구 승인 때 빠짐' };
const short = (h) => (h ? String(h).slice(0, 8) : '');
const when = (iso) => (iso ? new Date(iso).toLocaleString('ko-KR') : '');

/** 수락 화면: 수락 방식과 보류 예외 (예외가 있으면 설정과 무관하게 사용자가 판단) */
function acceptCheckLine(t) {
  const c = t.acceptCheck;
  if (!c) return '';
  const mode = c.mode === 'exceptions' ? '예외만 확인' : '전체 수락';
  const ex = c.exceptions || [];
  if (!ex.length) return `<p data-accept-mode="${esc(c.mode)}"><b>수락 방식:</b> ${mode} · <span class="muted">예외 없음으로 분류 (파일럿 집계에 들어감)</span></p>`;
  return `<div class="warnbox" data-exceptions="${ex.length}"><b>수락 방식: ${mode} — 예외 ${ex.length}건이라 사용자 판단까지 보류</b><ul class="plain">${ex
    .map((e) => `<li><b>${esc(EXCEPTION_KO[e.kind] || e.kind)}</b> — ${esc(e.text)}</li>`)
    .join('')}</ul></div>`;
}

// ───────── M5: 교차 검토 판정 · 제약 기록 ─────────
const VERDICT_KO = { pass: '통과', valid: '유효한 이견', invalid: '근거 무효', unavailable: '검토 불가' };

/**
 * 수락 화면의 교차 검토 판정. hold: 수락을 막는 사유(유효한 이견 미수용·필수 검토 막힘·판정 만료) — 서버도 같은 규칙으로 거부한다.
 * 버튼: 다시 검토(검토를 쓰는 작업), 미검토로 수락(필수 검토 막힘), 이견 수용(유효한 이견) — 둘 다 메모 칸의 사유가 필수.
 */
function reviewPanel(t) {
  const s = t.review;
  if (!s?.enabled && !s?.current) return { html: '', btns: '', hold: '' };
  const c = s.current;
  const who = `${esc(s.backend || c?.backend || '')}:${esc(s.model || c?.model || '')}${s.required ? ' (필수)' : ' (선택)'}`;
  if (!c) return { html: `<div class="warnbox" data-review-state="none"><b>교차 검토 ${who}:</b> 판정 없음</div>`, btns: '<button data-review="review-retry">다시 검토</button>', hold: '판정 없음' };
  // 수정 1차(차단 1): 같은 변경본의 미해결 유효한 이견은 뒤 판정과 무관하게 보류하고, 다시 검토로 우회하지 못한다
  const od = s.openDissent || null;
  let hold = '';
  if (od) hold = `유효한 이견(판정 ${od.n}, 같은 변경본) — 수정(요구 변경)하거나 사유를 적어 수용. 다시 검토로는 풀리지 않음`;
  else if (c.expired) hold = `판정 만료 — ${c.expiredWhy || '검토 뒤 변경본이 바뀜'}`;
  else if (c.blocked && !c.unreviewed) hold = '필수 검토 막힘 — 다시 검토 또는 사유를 적어 미검토로 수락';
  const maxUsd = Number(s.maxUsd ?? t.config?.reviewMaxUsd) || 0;
  const cost = maxUsd
    ? `<div class="muted small" data-review-cost="1">검토 비용 ${usd(s.costUsd || 0)} / 상한 ${usd(maxUsd)} — 비용은 codex가 응답 뒤에 알려 주는 토큰 수로 환산 — 호출 중 청구액을 미리 막지 못함. 상한을 넘은 응답은 통과로 쓰지 않고, 넘은 뒤에는 부르지 않음</div>`
    : '';
  const attempts = (c.attempts || []).map((a, i) => `<li>시도 ${i + 1}: <b>${esc(VERDICT_KO[a.kind] || a.kind)}</b> — ${esc(a.reason)}${a.log ? ` <span class="muted">(로그 ${esc(a.log)} — 아래 시도 기록에서 열기)</span>` : ''}</li>`).join('');
  const ds = (c.dissents || [])
    // 수정 2차(차단 4): 유효 인용의 근거 위치 — 지금 변경본(바뀐 파일) / 바뀌지 않은 파일 / 삭제된 근거(이 작업이 지운 파일의 지우기 전 내용)
    .map((d) => {
      const origin = d.deleted ? 'deleted' : d.changed === false ? 'unchanged' : 'current';
      const where = { deleted: ' <span class="warn">삭제된 근거 — 지우기 전 내용 (지금 변경본에는 없음)</span>', unchanged: ' <span class="muted">바뀌지 않은 파일 — 변경본에 그대로 있음</span>', current: '' }[origin];
      return { d, origin, where };
    })
    .map(({ d, origin, where }) => `<li data-dissent="${d.valid ? 'valid' : 'invalid'}" data-origin="${origin}">${code(`${d.file}:${d.line}`)} ${d.valid ? `<span class="fail">유효</span>${where}` : `<span class="muted">근거 무효 — ${esc(d.why)}</span>`} — ${esc(d.issue)}${d.req ? ` <span class="muted">(${esc(d.req)})</span>` : ''}<div class="muted">인용: ${code(d.quote)}</div></li>`)
    .join('');
  const notes = [
    c.unreviewed ? `<p data-unreviewed="${esc(c.unreviewed.by)}"><b>미검토:</b> ${c.unreviewed.by === 'user' ? `사용자가 사유를 적어 수락 — ${esc(c.unreviewed.text)}` : esc(c.unreviewed.text)}</p>` : '',
    c.dissentAccepted ? `<p><b>이견 수용 사유:</b> ${esc(c.dissentAccepted.text)}</p>` : '',
  ].join('');
  const box = c.kind === 'pass' && !c.expired ? 'okbox' : 'warnbox';
  const html = `<div class="${box}" data-review-state="${esc(c.expired ? 'expired' : c.kind)}">
    <b>교차 검토 ${who} — ${esc(VERDICT_KO[c.kind] || c.kind)}</b> <span class="muted">(판정 ${esc(c.n)} · 검증본 ${esc(c.checkpoint)} · tree ${code(short(c.tree))})</span>
    ${hold ? `<div class="fail" data-review-hold="1"><b>완료 보류:</b> ${esc(hold)}</div>` : ''}
    <div>${esc(c.reason || '')}${c.summary && c.summary !== c.reason ? ` <span class="muted">— ${esc(c.summary)}</span>` : ''}</div>
    ${ds ? `<ul class="plain small">${ds}</ul>` : ''}${notes}
    <details><summary>시도 ${esc((c.attempts || []).length)}회 (근거 무효·검토 불가는 자동 재시도 최대 1회)</summary><ul class="plain small">${attempts}</ul></details>${cost}</div>`;
  const btns = [];
  if (s.enabled && !od) btns.push('<button data-review="review-retry">다시 검토</button>');
  if (!od && !c.expired && c.blocked && !c.unreviewed) btns.push('<button data-review="review-waive">미검토로 수락 (사유 필수)</button>');
  if (od) btns.push('<button data-review="review-accept">이견 수용 — 사유와 함께 수락</button>');
  return { html, btns: btns.join(' '), hold };
}

const VIOL_KO = { 'out-of-scope': '범위 밖', protected: '보호 파일', 'test-tamper': '허용 안 된 테스트', suppression: '우회 표시', 'test-locked': '잠긴 테스트' };
const FAIL_KO = { ...STAGE_KO };
const countText = (m, ko) =>
  Object.entries(m || {})
    .filter(([, n]) => n)
    .map(([k, n]) => `${ko[k] || k} ${n}`)
    .join(' · ') || '—';

/** 제약 기록: 이 작업의 검사별 발동·검토 판정·재시도·비용·고정 회귀 사례, 저장소의 설정별 같은 표 (모델 교체·제약 완화 전후 비교) */
function renderConstraints(t) {
  const x = t.constraints;
  const rep = t.constraintReport;
  const un = t.review?.unreviewed || [];
  once('#d-constraints', `${t.id}|${JSON.stringify(x || null)}|${JSON.stringify(rep || null)}|${JSON.stringify(un)}`, () => {
    if (!x) return '<p class="muted">없음</p>';
    // 미검토 이력 (완료 뒤에도 남음): 사용자가 사유를 적어 수락했거나, 필수가 아니라 미검토로 진행한 판정
    const unLog = un.length
      ? `<div class="warnbox" data-unreviewed-log="1"><b>미검토 이력 ${esc(un.length)}건</b><ul class="plain small">${un
          .map((u) => `<li>판정 ${esc(u.n)} · 검증본 ${esc(u.checkpoint)} · ${esc(VERDICT_KO[u.kind] || u.kind)} (${esc(u.reason)}) — ${u.by === 'user' ? `사용자가 사유를 적어 미검토로 수락: ${esc(u.text)}` : esc(u.text)} <span class="muted">${esc(when(u.at))}</span></li>`)
          .join('')}</ul></div>`
      : '';
    const mine = `<table data-constraints="task"><tr><th>이 작업</th><th>변경 검사 위반</th><th>판정 실패</th><th>실패 케이스</th><th>교차 검토</th><th>재시도</th><th>누락</th><th>비용</th></tr>
      <tr><td></td><td>${esc(countText(x.violations, VIOL_KO))}</td><td>${esc(countText(x.fails, FAIL_KO))}</td><td>${esc(countText(x.cases, CASE_KO))}</td><td>${esc(countText(x.review, { ...VERDICT_KO, expired: '만료', unreviewed: '미검토', dissentAccepted: '이견 수용' }))}</td><td>${x.retries.known === false ? `<span class="muted">재시도 확인 불가 (M5 수정 1차 전 기록)</span> · 검토 ${esc(x.retries.review)}` : `${esc(x.retries.total)} <span class="muted">(항목 ${esc(x.retries.items)} · 검토 ${esc(x.retries.review)} · 문서 ${esc(x.retries.docs)})</span>`}</td><td>${esc(x.missed.length)}</td><td>${usd(x.costUsd)} <span class="muted">(검토 ${usd(x.reviewCostUsd)})</span></td></tr></table>`;
    const rows = (rep?.rows || [])
      .map(
        (r) =>
          `<tr data-setup="${esc(r.setup.constraints)}"><td>${esc(r.setup.label)}<div class="muted">${esc(when(r.from))}${r.to && r.to !== r.from ? ` ~ ${esc(when(r.to))}` : ''}</div></td><td>${esc(r.tasks)}</td><td>${esc(r.accepted)}</td><td>${esc(r.missed)}</td><td>${esc(r.open)}</td><td>${esc(countText(r.violations, VIOL_KO))}</td><td>${esc(countText(r.fails, FAIL_KO))}</td><td>${esc(countText(r.review, VERDICT_KO))}</td><td>${esc(r.retries)}${r.retriesUnknown ? ` <span class="muted">(재시도 모르는 예전 작업 ${esc(r.retriesUnknown)}건 — 검토 재시도만)</span>` : ''}</td><td>${usd(r.costUsd)}</td><td>${esc(r.regressions)}</td></tr>`,
      )
      .join('');
    const repo = rep?.rows?.length
      ? `<table data-constraints="repo"><tr><th>설정 (구현 모델 · 교차 검토 · 제약 세트)</th><th>작업</th><th>수락</th><th>누락 (반려)</th><th>대기</th><th>변경 검사 위반</th><th>판정 실패</th><th>교차 검토</th><th>재시도</th><th>비용</th><th>고정 회귀 사례</th></tr>${rows}</table>`
      : '';
    const regs = rep?.regressions?.length
      ? `<p><b>저장소 고정 회귀 사례</b> <span class="muted">(이 저장소 모든 작업 — 실패 재현 → 통과로 끝난 케이스, 모델을 바꾸거나 제약을 줄이기 전에 다시 돌린다)</span></p><ul class="plain small">${rep.regressions.map((g) => `<li data-regression="${esc(g.case)}">${code(g.case)} <span class="muted">${esc(g.task)} · ${esc(g.item)} · ${esc((g.reqs || []).join(', '))}</span></li>`).join('')}</ul>`
      : '<p class="muted">저장소 고정 회귀 사례: 없음</p>';
    // 수정 1차(차단 4): 이 작업의 고정 회귀 사례는 작업 표 바로 아래에 따로 (저장소 목록과 구별)
    const own = x.regressions || [];
    const mineRegs = `<div data-task-regressions="1"><b>이 작업의 고정 회귀 사례 ${esc(own.length)}건</b>${own.length ? `<ul class="plain small">${own.map((g) => `<li data-task-regression="${esc(g.case)}">${code(g.case)} <span class="muted">${esc(g.item)} · ${esc((g.reqs || []).join(', '))}</span></li>`).join('')}</ul>` : ' <span class="muted">없음</span>'}</div>`;
    const missed = rep?.missed?.length ? `<p><b>누락</b> <span class="muted">(사용자 반려로 드러난 문제)</span></p><ul class="plain small">${rep.missed.map((m) => `<li>${esc(when(m.at))} · ${esc(m.title || m.task)} — ${esc(m.reason)}</li>`).join('')}</ul>` : '';
    return `${unLog}${mine}${mineRegs}<p class="muted">저장소 ${esc(t.repo)} — 설정별 같은 표. 앱은 제약을 자동으로 줄이지 않습니다.</p>${repo}${regs}${missed}`;
  });
}

/** 요구별 진척: 승인 요구(현재 버전)마다 상태·연결 항목·마지막 통과 검증본·케이스 증거 */
function renderProgress(t) {
  const rows = t.reqProgress || [];
  once('#d-progress', `${t.id}|${JSON.stringify(rows)}`, () => {
    if (!rows.length) return '<p class="muted">요구가 승인되면 요구별 진척이 보입니다.</p>';
    const itemCell = (i) => {
      const cp = i.checkpoint ? `${i.checkpoint.current ? '' : '이전 '}검증본 ${esc(i.checkpoint.n)} <span class="muted">tree ${code(short(i.checkpoint.tree))} · commit ${code(short(i.checkpoint.commit))}</span>` : '<span class="muted">검증본 없음</span>';
      const cs = i.cases
        ? `<div class="muted">${i.cases.red.length ? `변경 전 ${esc(i.cases.red.join(', '))} → ` : ''}통과 ${esc(i.cases.green.join(', ') || '없음')}</div>`
        : i.evidence?.cmd
          ? `<div class="muted">검사 명령 ${code(i.evidence.cmd)} → exit ${esc(i.evidence.code)}</div>`
          : '';
      return `<div data-req-item="${esc(i.id)}"><b>${esc(i.id)}</b> ${esc(i.title)} <span class="muted">${esc(i.kind)}</span> — ${esc(i.outcome?.ko || i.stage)} · ${cp}${cs}</div>`;
    };
    return `<table data-req-progress="1"><tr><th>요구 <span class="muted">(v${esc(rows[0].version)})</span></th><th>내용</th><th>상태</th><th>연결 항목 · 마지막 통과 검증본 · 케이스 증거</th></tr>${rows
      .map(
        (r) => `<tr data-req="${esc(r.id)}"><td>${esc(r.id)}</td><td>${esc(r.text)}</td><td class="nw"><span class="st ${esc(r.status)}">${esc(r.statusKo)}</span>${r.unconfirmed ? '<div class="muted">사용자 미확인</div>' : ''}</td><td>${r.items.map(itemCell).join('') || '<span class="uncovered">연결 항목 없음</span>'}</td></tr>`,
      )
      .join('')}</table>`;
  });
}

/** 결과 구분 집계: 통과·실패·생략·검증 제한·유형별 예외와 호출 수·비용 */
function renderResults(t) {
  const r = t.results;
  once('#d-results', `${t.id}|${JSON.stringify(r || null)}`, () => {
    if (!r || !t.items.length) return '';
    const parts = [
      ['pass', `통과 ${r.pass}`],
      ['fail', `실패 중 ${r.failingNow} (누적 실패 ${r.failures})`],
      ['skip', `생략 단계 ${r.skipped}`],
      ['limited', `항목 검증 제한 ${r.limited}`],
      ['refactor', `예외 · 변경 전후 ${r.exceptions.refactor}`],
      ['config', `예외 · 설정 ${r.exceptions.config}`],
      ['satisfied', `예외 · 이미 충족 ${r.exceptions.satisfied}`],
      ['calls', `호출 ${r.calls} · ${usd(r.costUsd)}`],
    ];
    // 수정 1차: 작업 전체에 걸린 검증 제한(프로필 없음·필수 검사 예외)은 항목 집계와 따로, 범위(완료 항목 전부)와 함께 보인다
    const tl = r.taskLimit?.limited
      ? `<div class="warnbox" data-task-limit="1"><b>작업 전체 검증 제한: ${esc(r.taskLimit.text)} — 완료 항목 ${esc(r.taskLimit.items)}개 모두 해당</b> <span class="muted">(아래 통과·예외 수는 항목 판정 기준)</span></div>`
      : '';
    return `${tl}<p class="tally" data-results="1">${parts.map(([k, v]) => `<span data-k="${k}">${esc(v)}</span>`).join('')}</p>`;
  });
}

/** 에이전트 후속 제안 (범위 확대): 채택하면 요구 변경으로 가고, 요구·계획을 다시 승인해야 활성화된다 */
function renderFollowups(t) {
  const list = t.followups || [];
  once('#d-followups', `${t.id}|${t.phase}|${JSON.stringify(list)}`, () => {
    if (!list.length) return '<p class="muted">없음</p>';
    const canAdopt = ['running', 'plan_review', 'replanning', 'accept_review', 'blocked'].includes(t.phase) || (t.phase === 'intent_review' && t.reqs?.draft?.resume);
    return `<ul class="plain" data-task="${esc(t.id)}">${list
      .slice()
      .reverse()
      .map((f) => {
        const btns =
          f.status === 'proposed'
            ? `${canAdopt ? `<button data-act="followup-adopt" data-id="${esc(f.id)}">채택 — 요구 변경으로</button> ` : ''}<button data-act="followup-dismiss" data-id="${esc(f.id)}">접기</button>`
            : '';
        const link = f.reqId ? ` · ${esc(f.reqId)}${f.reqVersion ? ` (요구 v${esc(f.reqVersion)})` : ''}${f.planVersion ? ` · 계획 v${esc(f.planVersion)}` : ''}` : '';
        return `<li data-followup="${esc(f.id)}"><b>${esc(f.id)}</b> ${esc(f.text)} <span class="muted">— ${esc(f.item || '작업')} ${esc(STAGE_KO[f.stage] || f.stage)} · ${esc(FOLLOWUP_KO[f.status] || f.status)}${link}</span> ${btns}</li>`;
      })
      .join('')}</ul>`;
  });
}

/** 수정 1차: 로그 한 줄의 요구·계획 버전 (호출·검사 때 값. 계획·재계획 호출은 만들 계획안 번호). 예전 기록은 비움 */
const verCell = (l) =>
  l.reqVersion === undefined ? '<td class="muted">—</td>' : `<td class="nw" data-ver="1">요구 v${esc(l.reqVersion)} · ${l.planFor ? `계획안 v${esc(l.planFor)}` : `계획 v${esc(l.planVersion)}`}</td>`;
/** 시도 기록: 시도마다 그때의 요구·계획 버전, 검사한 코드(관문 tree·검증본 커밋), 로그(열기)와 요약 */
function renderRuns(t) {
  const runs = t.runs || [];
  once('#d-runs', `${t.id}|${runs.length}|${JSON.stringify(runs.at(-1) || null).length}|${t.phase}`, () => {
    if (!runs.length) return '<p class="muted">없음</p>';
    return runs
      .slice()
      .reverse()
      .map((r, k) => {
        const cps = r.checkpoints.length
          ? `<p><b>검증본</b> ${r.checkpoints.map((c) => `${esc(c.n)} (${esc(c.item)}) tree ${code(short(c.tree))} · commit ${code(short(c.commit))}`).join(' · ')}</p>`
          : '';
        const logs = r.logs.length
          ? `<div class="tscroll"><table><tr><th>시각</th><th>종류</th><th>항목 · 단계</th><th>요구 · 계획</th><th>결과</th><th>검사한 코드</th><th>로그</th></tr>${r.logs
              .map(
                (l) => `<tr><td class="nw">${esc(new Date(l.at).toLocaleTimeString('ko-KR', { hour12: false }))}</td><td>${l.kind === 'agent' ? '에이전트' : l.kind === 'baseline' ? '시작 기준' : l.kind === 'review' ? '교차 검토' : '관문'}</td><td>${esc([l.item, STAGE_KO[l.stage] || l.stage].filter(Boolean).join(' · '))}${l.cmd ? `<div class="cmd" title="${esc(l.cmd)}">${code(l.cmd)}</div>` : ''}</td>${verCell(l)}<td>${esc(l.status)}${l.code !== undefined && l.kind !== 'agent' ? ` (exit ${esc(l.code)})` : ''}</td><td>${l.tree ? `tree ${code(short(l.tree))}` : ''}</td><td>${l.log ? `<button data-log="${esc(l.log)}">열기</button>` : ''}</td></tr>`,
              )
              .join('')}</table></div>`
          : '<p class="muted">로그 없음</p>';
        const sums = r.summaries.length ? `<p><b>요약</b></p><ul class="plain">${r.summaries.map((x) => `<li>${esc([x.item, STAGE_KO[x.stage] || x.stage].filter(Boolean).join(' · '))}${x.reqVersion !== undefined ? ` <span class="muted">(요구 v${esc(x.reqVersion)} · 계획 v${esc(x.planVersion)})</span>` : ''}: ${esc(x.text)}</li>`).join('')}</ul>` : '';
        return `<details data-run="${esc(r.attempt)}"${k === 0 ? ' open' : ''}><summary>시도 ${esc(r.attempt)} · ${esc(r.why)} · 시작 때 요구 v${esc(r.reqVersion)} · 계획 v${esc(r.planVersion)} · 호출 ${esc(r.calls)} · ${usd(r.costUsd)} · ${esc(when(r.at))}</summary>${cps}${logs}${sums}</details>`;
      })
      .join('');
  });
}
/** 시도 기록의 로그 열기 */
$('#d-runs').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-log]');
  if (!b || !task) return;
  const id = task.id;
  const v = view;
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/logs/${encodeURIComponent(b.dataset.log)}`);
    const body = await res.text();
    if (v !== view || selected !== id) return;
    if (!res.ok) throw new Error('로그를 열 수 없음');
    $('#d-log').innerHTML = `<details open><summary>로그 ${esc(b.dataset.log)}</summary><pre>${esc(body)}</pre></details>`;
  } catch (err) {
    if (v === view) alert(err.message);
  }
});

/** F8 파일럿 집계: 예외 없음으로 분류된 작업의 수락·반려·사용자 미확인·연속 수락, 수동 확인에서만 발견한 문제. 자동 전환 없음 */
function renderF8(t) {
  const f = t.f8;
  once('#d-f8', `${t.id}|${JSON.stringify(f || null)}|${t.config?.acceptMode}`, () => {
    if (!f) return '<p class="muted">없음</p>';
    const n = f.noException;
    const w = f.withException;
    const finds = f.manualFindings.length
      ? `<p><b>수동 확인에서만 발견한 문제</b> <span class="muted">(예외 없음 작업의 반려 사유)</span></p><ul class="plain">${f.manualFindings.map((m) => `<li data-finding="${esc(m.task)}">${esc(when(m.at))} · ${esc(m.title || m.task)} — ${esc(m.reason)}</li>`).join('')}</ul>`
      : '<p class="muted">수동 확인에서만 발견한 문제: 없음</p>';
    const hint = f.suggest
      ? `<div class="warnbox">반려 없이 ${esc(n.streak)}건 연속 수락 (기준 ${esc(f.threshold)}건). 알려진 누락을 앱이 잡는지 확인한 뒤 새 작업의 수락 방식을 "예외만 확인"으로 바꿀 수 있습니다 — 앱은 자동으로 바꾸지 않습니다.</div>`
      : `<p class="muted">전환 검토 기준: 반려 없이 ${esc(f.threshold)}건 연속 수락 (지금 ${esc(n.streak)}건). 앱은 설정을 자동으로 바꾸지 않습니다.</p>`;
    return `<table data-f8="1"><tr><th></th><th>작업</th><th>수락</th><th>반려</th><th>사용자 미확인</th><th>판단 대기</th><th>연속 수락</th></tr>
      <tr><td>예외 없음</td><td>${esc(n.total)}</td><td>${esc(n.accepted)}</td><td>${esc(n.rejected)}</td><td>${esc(n.unconfirmed)}</td><td>${esc(n.pending)}</td><td>${esc(n.streak)}</td></tr>
      <tr><td class="muted">예외 있음 (보류)</td><td>${esc(w.total)}</td><td>${esc(w.accepted)}</td><td>${esc(w.rejected)}</td><td>${esc(w.unconfirmed)}</td><td>${esc(w.pending)}</td><td class="muted">—</td></tr></table>
      <p class="muted">이 작업의 수락 방식: ${t.config?.acceptMode === 'exceptions' ? '예외만 확인' : '전체 수락'}</p>${finds}${hint}`;
  });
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
  'test-locked': '잠긴 테스트 → 재현 때 내용으로 되돌림',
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

/** 실패의 위치·규칙·해결법 (M1b-7): 케이스 분류와 린트·타입 검사 진단 */
function diagText(d) {
  const at = [d.file, d.line, d.col].filter((x) => x !== undefined && x !== '').join(':');
  return [at, d.rule, d.message].filter(Boolean).join(' · ') + (d.hint ? ` — ${d.hintKind === 'values' ? '기대·실제' : '해결법'}: ${d.hint}` : '');
}
function diagList(f) {
  if (!f) return '';
  const cases = (f.cases || []).filter((c) => c.status !== 'pass');
  const rows = [
    ...cases.map((c) => `<li>${esc(`${c.file} › ${c.name}`)} — <b>${esc(CASE_KO[c.status] || c.status)}</b>${c.why ? `: ${esc(c.why)}` : ''}${c.diag ? `<br>${code(diagText(c.diag))}` : ''}</li>`),
    ...(f.diags || []).slice(0, 10).map((d) => `<li>${code(diagText(d))}</li>`),
  ];
  return rows.length ? `<ul class="plain diag">${rows.join('')}</ul>` : '';
}

function renderEvents(t) {
  $('#d-filter').textContent = itemFilter ? `— ${itemFilter}만 보는 중` : '';
  const evs = t.events.filter((e) => !itemFilter || e.item === itemFilter).slice(-300).reverse();
  once('#d-events', `${t.id}|${itemFilter}|${t.events.length}|${t.events.at(-1)?.at}`, () => evs
    .map((e) => {
      const time = new Date(e.at).toLocaleTimeString('ko-KR', { hour12: false });
      const tag = [e.item, STAGE_KO[e.stage]].filter(Boolean).join(' · ');
      const detail = e.detail ? `<details><summary>${e.type === 'gate' || e.type === 'baseline' ? '출력 보기' : '자세히'}</summary><pre>${esc(e.detail)}</pre></details>` : '';
      const where = diagList({ cases: e.cases || e.failedCases, diags: e.diags });
      return `<li><span class="time">${time}</span><span class="dot ${esc(e.status)}"></span><div>${tag ? `<span class="tag">${esc(tag)}</span>` : ''}${esc(e.summary)}${where}${detail}</div></li>`;
    })
    .join(''));
}

function render() {
  if (!task) return;
  renderHead(task);
  renderReview(task);
  renderProgress(task);
  renderResults(task);
  renderMatrix(task);
  renderFeedback(task);
  renderFollowups(task);
  renderRuns(task);
  renderF8(task);
  renderConstraints(task);
  renderHandoff(task);
  renderViolations(task);
  renderHistory(task);
  renderReqHistory(task);
  renderEvents(task);
}

$('#form-feedback').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = e.target.text.value.trim();
  if (!text) return;
  // 항목을 고르면 그 항목의 다음 호출에만 전달된다 (빈 값 = 작업 전체)
  const item = e.target.item?.value || '';
  if (await act(task?.id, 'feedback', item ? { text, item } : { text })) e.target.text.value = '';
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
