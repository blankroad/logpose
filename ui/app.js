// 현황판 동작: 목록·상세 폴링(진행 중이면 2초), 해시 #/<id>, 펼침 유지, 상세 패널(Esc·닫기), 진행 중 출력 이어 받기, 새 작업.
import * as R from './render.js';

const HDR = { 'x-todo-client': '1', 'content-type': 'application/json' };
const $ = (s) => document.querySelector(s);

const S = {
  list: [],
  id: null,
  detail: null,
  open: new Set(),
  closedWs: new Set(), // 왼쪽 목록에서 접은 저장소. 작업을 바꿔도 유지한다
  diffs: {}, // 파일 → 패치 (조건 펼침용)
  diffSig: '',
  logs: {}, // 호출 번호 → 줄 (지금 실행 중 칸)
  logNext: {},
  panel: null, // { type: 'call'|'finding'|'diff'|'new', ... }
  form: { mode: 'form', json: '', values: {}, conditions: 1, errors: [] },
  timer: null,
  html: { list: '', main: '', aside: '' },
  parts: [], // 본문 칸별로 그려 둔 HTML
};

async function req(path, { method = 'GET', body } = {}) {
  const r = await fetch(path, { method, cache: 'no-store', headers: method === 'POST' ? HDR : undefined, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try {
    json = await r.json();
  } catch {}
  if (!r.ok) {
    const e = new Error(json?.error || `${r.status}`);
    Object.assign(e, { status: r.status, body: json });
    throw e;
  }
  return json;
}

let toastTimer = null;
function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = bad ? 'bad' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), bad ? 8000 : 4000);
}

/** 내용을 바꾸고, 키보드 초점이 접힌 칸의 제목(summary)에 있었으면 같은 칸으로 돌려준다 */
function replace(el, html) {
  const a = document.activeElement;
  const key = a?.tagName === 'SUMMARY' && el.contains(a) ? a.parentElement.dataset.key : null;
  el.innerHTML = html;
  if (key) el.querySelector(`details[data-key="${CSS.escape(key)}"] > summary`)?.focus({ preventScroll: true });
}

const setHtml = (el, key, html) => {
  if (S.html[key] === html) return;
  S.html[key] = html;
  if (key === 'main') S.parts = [];
  replace(el, html);
};

/** 본문은 칸마다 비교해 바뀐 칸만 다시 그린다 (진행 중에는 경과 시간이 늘 바뀌어, 통째로 그리면 호버로 보던 원문이 2초마다 사라진다) */
function setParts(el, parts) {
  if (S.parts.length !== parts.length) {
    el.innerHTML = parts.map(() => '<div class="part"></div>').join('');
    S.parts = parts.map(() => null);
    S.html.main = null;
  }
  parts.forEach((html, i) => {
    if (S.parts[i] === html) return;
    S.parts[i] = html;
    replace(el.children[i], html);
  });
}

// ───────────── 그리기 ─────────────
function draw() {
  setHtml($('#list'), 'list', R.taskList(S.list, S.id, S.closedWs));
  const running = S.list.filter((t) => t.status === 'RUNNING').length;
  $('#sum').textContent = `작업 ${S.list.length} · 진행 중 ${running}`;
  $('#upd').textContent = `${location.host} · 갱신 ${R.clock(new Date().toISOString())}`;
  if (!S.id) {
    setHtml($('#main'), 'main', `<p class="placeholder">${S.list.length ? '왼쪽에서 작업을 고른다.' : '작업이 없다. 오른쪽 위 "새 작업"으로 만든다.'}</p>`);
    setHtml($('#aside'), 'aside', '');
    return;
  }
  if (!S.detail) return;
  setParts($('#main'), R.dashboardParts(S.detail, { open: S.open, diffs: S.diffs, logs: S.logs }));
  setHtml($('#aside'), 'aside', R.aside(S.detail, { open: S.open }));
  if (S.panel?.type === 'finding') drawPanel(R.findingPanel(S.detail, S.panel.id, { open: S.open }));
}

function drawPanel(html) {
  const body = $('#panel-body');
  if (body.dataset.html === html) return;
  body.dataset.html = html;
  replace(body, html);
}

// ───────────── 폴링 ─────────────
async function refresh() {
  clearTimeout(S.timer);
  try {
    S.list = (await req('/api/tasks')).tasks;
    if (!S.id && S.list.length && !location.hash) {
      history.replaceState(null, '', `#/${S.list[0].id}`);
      S.id = S.list[0].id;
    }
    if (S.id) {
      try {
        S.detail = await req(`/api/tasks/${S.id}`);
      } catch (e) {
        if (e.status !== 404) throw e;
        S.detail = null;
        setHtml($('#main'), 'main', `<p class="placeholder">작업 없음: ${R.esc(S.id)}</p>`);
      }
      if (S.detail) {
        const sig = R.changesKey(S.detail.changes); // 내용이 바뀌면(+/−가 같아도) 펼친 조건의 diff를 다시 받는다
        if (sig !== S.diffSig) {
          S.diffSig = sig;
          S.diffs = {};
        }
        await loadOpenDiffs();
        await pullRunningLogs();
      }
    }
    draw();
  } catch (e) {
    toast(`갱신 실패: ${e.message}`, true);
  }
  const live = S.list.some((t) => t.status === 'RUNNING') || S.detail?.status === 'RUNNING';
  S.timer = setTimeout(refresh, live ? 2000 : 10000);
}

async function loadDiff(file) {
  if (S.diffs[file] !== undefined) return;
  try {
    S.diffs[file] = (await req(`/api/tasks/${S.id}/diff?file=${encodeURIComponent(file)}`)).patch;
  } catch {
    S.diffs[file] = '';
  }
}

async function loadOpenDiffs() {
  if (!S.detail) return;
  const files = S.detail.conditions.filter((c) => S.open.has(`cond:${c.id}`)).flatMap((c) => c.files);
  await Promise.all([...new Set(files)].map(loadDiff));
}

async function pullRunningLogs() {
  const running = S.detail.calls.filter((c) => c.status === 'running').map((c) => c.n);
  for (const k of Object.keys(S.logs)) if (!running.includes(Number(k))) delete S.logs[k];
  for (const n of running) {
    try {
      const r = await req(`/api/tasks/${S.id}/calls/${n}/log?from=${S.logNext[n] ?? 0}`);
      S.logNext[n] = r.next;
      S.logs[n] = [...(S.logs[n] || []), ...r.lines].slice(-500);
    } catch {}
  }
}

// ───────────── 상세 패널 ─────────────
let panelLoop = 0;
function openPanel(p, html) {
  S.panel = p;
  panelLoop++;
  $('#drawer').hidden = false;
  drawPanel(html);
  $('#drawer .panel').scrollTop = 0;
  $('#drawer [data-act="close"]:not(.scrim)').focus();
}
function closePanel() {
  S.panel = null;
  panelLoop++;
  $('#drawer').hidden = true;
  $('#panel-body').dataset.html = '';
}

async function openCall(n) {
  const id = S.id;
  openPanel({ type: 'call', n }, '<p class="sub">불러오는 중…</p>');
  const loop = panelLoop;
  try {
    const cd = await req(`/api/tasks/${id}/calls/${n}`);
    if (loop !== panelLoop) return;
    drawPanel(R.callPanel(cd, { open: S.open }));
    // 진행 중이면 출력을 이어 붙인다
    let next = cd.logNext ?? cd.logSize; // 완성된 줄 경계부터 (상세를 연 때 끝에 있던 반쪽 줄은 완성된 뒤 한 줄로 온다)
    let running = cd.call.status === 'running';
    while (running && loop === panelLoop) {
      await new Promise((r) => setTimeout(r, 1000));
      if (loop !== panelLoop) return;
      const r = await req(`/api/tasks/${id}/calls/${n}/log?from=${next}`);
      next = r.next;
      running = r.running;
      const box = document.querySelector(`#panel-body [data-log-for="${n}"]`);
      if (box && r.lines.length) {
        const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
        box.insertAdjacentHTML('beforeend', R.logLines(r.lines));
        if (stick) box.scrollTop = box.scrollHeight;
      }
    }
    if (loop === panelLoop && cd.call.status === 'running') {
      const done = await req(`/api/tasks/${id}/calls/${n}`); // 끝난 뒤 반환·토큰·비용으로 다시
      if (loop === panelLoop) drawPanel(R.callPanel(done, { open: S.open }));
    }
  } catch (e) {
    if (loop === panelLoop) drawPanel(`<p class="s bad">불러오지 못함: ${R.esc(e.message)}</p>`);
  }
}

async function openDiff(file) {
  openPanel({ type: 'diff', file }, '<p class="sub">불러오는 중…</p>');
  const loop = panelLoop;
  try {
    const r = await req(`/api/tasks/${S.id}/diff${file ? `?file=${encodeURIComponent(file)}` : ''}`);
    if (loop === panelLoop) drawPanel(R.diffPanel(file, r.patch, r.truncated));
  } catch (e) {
    if (loop === panelLoop) drawPanel(`<p class="s bad">불러오지 못함: ${R.esc(e.message)}</p>`);
  }
}

// ───────────── 새 작업 ─────────────
function formValues() {
  const f = $('#newtask');
  if (!f) return;
  if (f.dataset.mode === 'json') S.form.json = f.elements.json.value;
  else S.form.values = Object.fromEntries(new FormData(f).entries());
}
const drawForm = () => S.panel?.type === 'new' && drawPanel(R.newTaskForm(S.form));

async function submitForm(f) {
  formValues();
  let task;
  if (S.form.mode === 'json') {
    try {
      task = JSON.parse(S.form.json);
    } catch (e) {
      S.form.errors = [{ field: '(전체)', message: `JSON이 아님: ${e.message}` }];
      return drawForm();
    }
  } else task = R.taskFromForm(S.form.values);
  try {
    const r = await req('/api/tasks', { method: 'POST', body: task });
    S.form = { mode: S.form.mode, json: '', values: {}, conditions: 1, errors: [] };
    closePanel();
    toast(`${r.id} 만들고 실행 시작`);
    location.hash = `#/${r.id}`;
  } catch (e) {
    S.form.errors = e.body?.errors || [{ field: '(전체)', message: e.message }];
    drawForm();
    f = $('#newtask');
    f?.querySelector('.ferr')?.previousElementSibling?.focus();
  }
}

// ───────────── 동작 버튼 ─────────────
async function action(op, mode) {
  const d = S.detail;
  if (!d) return;
  const ask = { abort: `${d.id}를 중단할까? 진행 중 호출의 프로세스를 정리한다.`, retry: `${d.id}를 막힌 단계부터 다시 시도할까?`, import: `${d.id}의 변경을 원본에 가져올까? (${mode})` }[op];
  if (!confirm(ask)) return;
  try {
    const r = await req(`/api/tasks/${d.id}/${op}`, { method: 'POST', body: op === 'import' ? { mode } : {} });
    toast(op === 'import' ? `가져옴 — ${r.imported?.branch ? `브랜치 ${r.imported.branch}` : '원본 작업 트리에 적용'}` : `${d.id} ${r.statusText || r.status}`);
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

// ───────────── 이벤트 ─────────────
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  ev.preventDefault();
  switch (act) {
    case 'call':
      return openCall(Number(el.dataset.n));
    case 'finding':
      return openPanel({ type: 'finding', id: el.dataset.id }, R.findingPanel(S.detail, el.dataset.id, { open: S.open }));
    case 'file':
      return openDiff(el.dataset.path);
    case 'diff-all':
      return openDiff(null);
    case 'action':
      return action(el.dataset.op, el.dataset.mode);
    case 'close':
      return closePanel();
    case 'new':
      S.form.errors = [];
      return openPanel({ type: 'new' }, R.newTaskForm(S.form));
    case 'form-mode': {
      formValues();
      const to = el.dataset.mode;
      if (to === S.form.mode) return;
      if (to === 'json' && Object.keys(S.form.values).length) S.form.json = JSON.stringify(R.taskFromForm(S.form.values), null, 2);
      S.form.mode = to;
      S.form.errors = [];
      return drawForm();
    }
    case 'cond-add':
      formValues();
      S.form.conditions += 1;
      return drawForm();
    case 'cond-del': {
      formValues();
      const i = Number(el.dataset.i);
      const v = {};
      for (const [k, val] of Object.entries(S.form.values)) {
        const m = /^conditions\[(\d+)\]\.(.+)$/.exec(k);
        if (!m) v[k] = val;
        else if (Number(m[1]) < i) v[k] = val;
        else if (Number(m[1]) > i) v[`conditions[${Number(m[1]) - 1}].${m[2]}`] = val;
      }
      S.form.values = v;
      S.form.conditions = Math.max(1, S.form.conditions - 1);
      return drawForm();
    }
    default:
  }
});

document.addEventListener('submit', (ev) => {
  if (ev.target.id !== 'newtask') return;
  ev.preventDefault();
  submitForm(ev.target);
});

// 펼침 상태를 기억해 다시 그려도 유지한다. 조건을 펼치면 연결 파일 diff를 받아 그 칸에 그린다.
document.addEventListener(
  'toggle',
  async (ev) => {
    const ws = ev.target?.dataset?.ws;
    if (ws != null) {
      // 왼쪽 목록의 저장소 묶음: 기본은 펼침, 접은 것만 기억한다. 다시 그릴 때 생긴 toggle은 상태가 같아 무시된다
      if (ev.target.open === !S.closedWs.has(ws)) return;
      if (ev.target.open) S.closedWs.delete(ws);
      else S.closedWs.add(ws);
      return;
    }
    const key = ev.target?.dataset?.key;
    // 다시 그릴 때 open 속성으로 생긴 toggle은 무시한다(상태가 같으면 할 일 없음 — 그리기 반복 방지)
    if (!key || ev.target.open === S.open.has(key)) return;
    if (ev.target.open) S.open.add(key);
    else S.open.delete(key); // 다음 그리기의 HTML에 open 속성이 달라져 그 칸만 다시 그린다
    if (key.startsWith('cond:') && ev.target.open) {
      await loadOpenDiffs();
      draw();
    } else if (key === 'running' && ev.target.open) refresh();
  },
  true,
);

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$('#drawer').hidden) closePanel();
});

window.addEventListener('hashchange', () => {
  const m = /^#\/(T-\d+)/.exec(location.hash);
  const id = m ? m[1] : null;
  if (id === S.id) return;
  S.id = id;
  S.detail = null;
  S.open = new Set();
  S.diffs = {};
  S.diffSig = '';
  S.logs = {};
  S.logNext = {};
  S.parts = [];
  if (S.panel && S.panel.type !== 'new') closePanel();
  refresh();
});

S.id = /^#\/(T-\d+)/.exec(location.hash)?.[1] || null;
refresh();
