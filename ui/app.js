// 현황판 동작: 목록·상세 폴링(진행 중이면 2초), 해시 #/<id>, 펼침 유지, 상세 패널(Esc·닫기), 진행 중 출력 이어 받기, 새 작업, 우클릭 메뉴(항목 계산은 menu.js).
import { menuHtml, menuItems, place, rightClick } from './menu.js';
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
  panel: null, // { type: 'call'|'finding'|'diff'|'new', ... } call은 cd(호출 상세), diff는 patch를 받은 뒤 더한다
  menu: null, // 열린 우클릭 메뉴 { items, back(초점을 돌려줄 요소 찾기) }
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

/** 다시 그리기가 내는 스크롤(내용이 줄어 밀림, 출력 따라가기)은 사용자의 스크롤이 아니다: 그 이벤트가 지나가는 두 프레임 동안 표시한다 */
let drawing = 0;
function markDrawing() {
  drawing++;
  requestAnimationFrame(() => requestAnimationFrame(() => drawing--));
}

/** 내용을 바꾸고, 키보드 초점이 접힌 칸의 제목(summary)에 있었으면 같은 칸으로 돌려준다 */
function replace(el, html) {
  markDrawing();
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
  closeMenu();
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
    S.panel.cd = cd;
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
        markDrawing();
        box.insertAdjacentHTML('beforeend', R.logLines(r.lines));
        if (stick) box.scrollTop = box.scrollHeight;
      }
    }
    if (loop === panelLoop && cd.call.status === 'running') {
      const done = await req(`/api/tasks/${id}/calls/${n}`); // 끝난 뒤 반환·토큰·비용으로 다시
      if (loop !== panelLoop) return;
      S.panel.cd = done;
      drawPanel(R.callPanel(done, { open: S.open }));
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
    if (loop !== panelLoop) return;
    S.panel.patch = r.patch;
    drawPanel(R.diffPanel(file, r.patch, r.truncated));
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
/** id: 대상 작업. 버튼은 보고 있는 작업, 왼쪽 목록의 메뉴는 누른 작업 */
async function action(op, mode, id = S.detail?.id) {
  if (!id) return;
  const ask = { abort: `${id}를 중단할까? 진행 중 호출의 프로세스를 정리한다.`, retry: `${id}를 막힌 단계부터 다시 시도할까?`, import: `${id}의 변경을 원본에 가져올까? (${mode})` }[op];
  if (!confirm(ask)) return;
  try {
    const r = await req(`/api/tasks/${id}/${op}`, { method: 'POST', body: op === 'import' ? { mode } : {} });
    toast(op === 'import' ? `가져옴 — ${r.imported?.branch ? `브랜치 ${r.imported.branch}` : '원본 작업 트리에 적용'}` : `${id} ${r.statusText || r.status}`);
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

// ───────────── 펼침 ─────────────
/** 왼쪽 목록의 저장소 묶음: 기본은 펼침, 접은 것만 기억한다 */
function rememberWs(ws, open) {
  if (open) S.closedWs.delete(ws);
  else S.closedWs.add(ws);
}
/** 접힌 칸: 펼친 것만 기억한다. 조건을 펼치면 연결 파일 diff를 받아 그 칸에 그린다 */
async function rememberOpen(key, open) {
  if (open) S.open.add(key);
  else S.open.delete(key); // 다음 그리기의 HTML에 open 속성이 달라져 그 칸만 다시 그린다
  if (key.startsWith('cond:') && open) {
    await loadOpenDiffs();
    draw();
  } else if (key === 'running' && open) refresh();
}
const holdsCurrent = (ws) => !!ws.querySelector('a.on'); // 보고 있는 작업이 든 묶음은 늘 펼쳐 둔다

// ───────────── 복사 ─────────────
async function copy(text) {
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const back = document.activeElement;
    const t = document.createElement('textarea');
    t.value = text;
    t.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.append(t);
    t.focus({ preventScroll: true });
    t.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    t.remove();
    back?.focus?.({ preventScroll: true });
  }
  if (ok) toast(`복사함 — ${R.cut(text.replace(/\s+/g, ' ').trim(), 60)}`);
  else toast('복사하지 못함', true);
}

// ───────────── 우클릭 메뉴 ─────────────
const ITEM = 'li, tbody tr, details.more, details.cond, details.round';
const words = (el) => el?.textContent.replace(/\s+/g, ' ').trim() ?? '';

/** 누른 요소 → 메뉴 ctx (menu.js의 영역) */
function areaAt(el) {
  const p = S.panel;
  if (p && p.type !== 'new' && el.closest('#drawer .panel')) {
    return { area: 'panel', kind: p.type, prompt: p.cd?.prompt, result: p.cd && R.resultText(p.cd), text: p.type === 'finding' ? R.findingText(S.detail, p.id) : null, patch: p.patch };
  }
  const ws = el.closest('details.ws > summary')?.parentElement;
  if (ws) return { area: 'ws', repo: ws.dataset.ws, open: ws.open, pinned: holdsCurrent(ws) };
  const link = el.closest('#list a[href^="#/"]');
  if (link) {
    const id = link.getAttribute('href').slice(2);
    return { area: 'task', id, actions: S.list.find((t) => t.id === id)?.actions };
  }
  const file = el.closest('.frow')?.querySelector('[data-path]');
  if (file) return { area: 'file', path: file.dataset.path };
  const dt = el.closest('#aside dt') ?? el.closest('#aside dd')?.previousElementSibling;
  if (dt) return { area: 'info', label: dt.textContent, value: dt.nextElementSibling.dataset.value };
  if (S.detail && el.closest('#main')) {
    if (el.closest('.head')) return { area: 'head', id: S.detail.id, actions: S.detail.headline.actions };
    const call = el.closest('tr[data-act="call"]');
    if (call) return { area: 'call', n: Number(call.dataset.n) };
    return itemAt(el) ?? { area: 'blank' };
  }
  return { area: 'blank' };
}

/** 본문 항목: 누른 자리에서 가장 안쪽의 불릿·지적 행·조건 행·회차 줄 */
function itemAt(el) {
  let box = el.closest(ITEM);
  if (box?.matches('details.more')) box = box.closest('li, tbody tr') ?? box;
  if (!box || !box.closest('#main') || box.matches('[data-key="history"] tr')) return null;
  // 상세: 누른 링크(회차의 단계 포함), 아니면 불릿·행에 든 지적 → 호출 링크
  const links = 'a[data-act="finding"], a[data-act="call"]';
  const row = box.matches('li, tr') ? box : null;
  const link = el.closest(links) ?? el.closest('.steps > span')?.querySelector(links) ?? row?.querySelector('a[data-act="finding"]') ?? row?.querySelector('a[data-act="call"]');
  const detail = { finding: link?.dataset.act === 'finding' ? link.dataset.id : null, call: link?.dataset.act === 'call' ? Number(link.dataset.n) : null };
  if (box.matches('details.cond')) {
    const c = S.detail.conditions.find((x) => `cond:${x.id}` === box.dataset.key);
    return { area: 'item', key: box.dataset.key, open: box.open, ...detail, files: c?.files, brief: [...box.querySelector('summary').children].map(words).join(' · '), full: c?.text };
  }
  if (box.matches('details.round')) {
    const r = S.detail.rounds.find((x) => `round:${x.round}` === box.dataset.key);
    return { area: 'item', key: box.dataset.key, open: box.open, ...detail, brief: words(box.querySelector('summary')), full: r && R.roundText(S.detail, r) };
  }
  const more = box.matches('details.more') ? box : box.querySelector('details.more');
  if (more) return { area: 'item', key: more.dataset.key, open: more.open, ...detail, brief: words(more.querySelector('summary')), full: more.querySelector('.full').textContent };
  // 원문이 따로 없는 불릿: 요약 글자만 (앞뒤 표시·시각 줄은 뺀다)
  const say = box.matches('tr') ? box.cells[1] : box.querySelector('.bi > span:not(.pre, .meta)') ?? (box.matches('.tl li') ? box.lastElementChild : null);
  return { area: 'item', ...detail, brief: words(say ?? box) };
}

/** 다시 그려져 요소가 바뀌어도 같은 것을 찾는다: 태그와 data-*·href·id가 같은 것 중 같은 순번 */
function finder(el) {
  const holder = el.tagName === 'SUMMARY' ? el.parentElement : el;
  const same = [...holder.attributes].filter((a) => /^(data-|href$|id$)/.test(a.name)).map((a) => `[${a.name}="${CSS.escape(a.value)}"]`);
  const sel = holder.tagName.toLowerCase() + same.join('');
  const nth = [...document.querySelectorAll(sel)].indexOf(holder);
  return () => {
    if (el.isConnected) return el;
    const now = document.querySelectorAll(sel)[nth];
    return el === holder ? now : now?.querySelector('summary');
  };
}

function openMenu(el, x, y, selection) {
  closeMenu();
  const box = $('#menu');
  const items = menuItems({ ...areaAt(el), selection });
  const active = document.activeElement;
  const from = active && active !== document.body ? active : el.closest('a[href], button, summary');
  S.menu = { items, back: from ? finder(from) : () => null };
  box.innerHTML = menuHtml(items);
  box.hidden = false;
  box.scrollTop = 0;
  const at = place(x, y, box.getBoundingClientRect(), { width: document.documentElement.clientWidth, height: window.innerHeight });
  box.style.left = `${at.left}px`;
  box.style.top = `${at.top}px`;
  menuButtons()[0]?.focus({ preventScroll: true });
}

/** 닫고, 초점이 메뉴에 있었으면 열기 전 요소로 돌려준다 */
function closeMenu() {
  if (!S.menu) return;
  const { back } = S.menu;
  const box = $('#menu');
  const had = box.contains(document.activeElement);
  S.menu = null;
  box.hidden = true;
  box.innerHTML = '';
  if (had) back()?.focus({ preventScroll: true });
}

const menuButtons = () => [...document.querySelectorAll('#menu [role="menuitem"]:not(:disabled)')];
function runMenu(button) {
  const item = S.menu?.items[Number(button?.dataset.i)];
  if (!item || item.disabled) return;
  closeMenu();
  run(item.act, item);
}

function menuKey(ev) {
  const bs = menuButtons();
  const i = bs.indexOf(document.activeElement);
  const to = { ArrowDown: (i + 1) % bs.length, ArrowUp: (i <= 0 ? bs.length : i) - 1, Home: 0, End: bs.length - 1 }[ev.key];
  if (ev.key === 'Tab') return closeMenu(); // 열기 전 요소에서 이어서 옮겨 간다
  ev.preventDefault();
  if (to !== undefined) bs[to].focus();
  else if (ev.key === 'Escape') closeMenu();
  else if ((ev.key === 'Enter' || ev.key === ' ') && !ev.repeat) runMenu(document.activeElement);
}

// macOS는 우클릭한 자리의 낱말을 저절로 선택한다. 누르기 직전의 선택을 적어 두었다가 그것만 "선택한 글자"로 본다
let pressed = null;
const selected = () => {
  const s = getSelection();
  return { text: s.toString(), range: s.rangeCount ? s.getRangeAt(0).cloneRange() : null };
};
document.addEventListener(
  'pointerdown',
  (ev) => {
    pressed = ev.button === 2 || ev.ctrlKey ? selected() : null;
    if (!$('#menu').contains(ev.target)) closeMenu();
  },
  true,
);

document.addEventListener('contextmenu', (ev) => {
  const before = pressed;
  pressed = null;
  const inMenu = $('#menu').contains(ev.target);
  // 메뉴 안에서는 마우스로 누른 Shift만 센다: Shift+F10으로 연 직후 브라우저가 덧붙이는 키보드 contextmenu가 메뉴를 닫지 않게
  const shift = ev.shiftKey && (!inMenu || ev.button === 2 || !!before);
  const how = rightClick({ shift, inMenu, inField: !!ev.target.closest('input, textarea, select') });
  if (how === 'native') return closeMenu();
  ev.preventDefault();
  if (how === 'keep') return;
  if (before) {
    const s = getSelection();
    s.removeAllRanges();
    if (before.text && before.range) s.addRange(before.range);
  }
  openMenu(ev.target, ev.clientX, ev.clientY, (before ?? selected()).text);
});

$('#menu').addEventListener('click', (ev) => runMenu(ev.target.closest('[role="menuitem"]')));
$('#menu').addEventListener('pointermove', (ev) => {
  const b = ev.target.closest('[role="menuitem"]:not(:disabled)');
  if (b && b !== document.activeElement) b.focus({ preventScroll: true });
});
document.addEventListener('scroll', (ev) => !drawing && ev.target !== $('#menu') && closeMenu(), true);
window.addEventListener('resize', closeMenu);

// ───────────── 이벤트 ─────────────
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  ev.preventDefault();
  run(el.dataset.act, el.dataset);
});

/** 버튼·링크(data-act)와 메뉴 항목이 함께 쓰는 동작. v: 요소의 data-* 또는 메뉴 항목 */
function run(act, v) {
  switch (act) {
    case 'open-task':
      location.hash = `#/${v.id}`;
      return;
    case 'ws':
    case 'ws-all':
      for (const ws of document.querySelectorAll('details.ws')) {
        if (act === 'ws' ? ws.dataset.ws !== v.repo : !v.open && holdsCurrent(ws)) continue;
        rememberWs(ws.dataset.ws, v.open);
        ws.open = v.open;
      }
      return;
    case 'toggle': {
      const box = document.querySelector(`#main details[data-key="${CSS.escape(v.key)}"]`);
      if (box) box.open = v.open;
      return rememberOpen(v.key, v.open);
    }
    case 'copy':
      return copy(v.text);
    case 'refresh':
      return refresh();
    case 'call':
      return openCall(Number(v.n));
    case 'finding':
      return openPanel({ type: 'finding', id: v.id }, R.findingPanel(S.detail, v.id, { open: S.open }));
    case 'file':
      return openDiff(v.path);
    case 'diff-all':
      return openDiff(null);
    case 'action':
      return action(v.op, v.mode, v.id);
    case 'close':
      return closePanel();
    case 'new':
      if (S.panel?.type === 'new') formValues(); // 쓰던 폼 위에서 다시 열어도 쓴 값을 지킨다
      S.form.errors = [];
      if (v.repo) {
        S.form.mode = 'form';
        S.form.values = { ...S.form.values, repo: v.repo };
      }
      return openPanel({ type: 'new' }, R.newTaskForm(S.form));
    case 'form-mode': {
      formValues();
      const to = v.mode;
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
      const i = Number(v.i);
      const left = {};
      for (const [k, val] of Object.entries(S.form.values)) {
        const m = /^conditions\[(\d+)\]\.(.+)$/.exec(k);
        if (!m) left[k] = val;
        else if (Number(m[1]) < i) left[k] = val;
        else if (Number(m[1]) > i) left[`conditions[${Number(m[1]) - 1}].${m[2]}`] = val;
      }
      S.form.values = left;
      S.form.conditions = Math.max(1, S.form.conditions - 1);
      return drawForm();
    }
    default:
  }
}

document.addEventListener('submit', (ev) => {
  if (ev.target.id !== 'newtask') return;
  ev.preventDefault();
  submitForm(ev.target);
});

// 펼침 상태를 기억해 다시 그려도 유지한다. 다시 그리기와 메뉴가 만든 toggle은 기억과 상태가 같아 할 일이 없다(그리기 반복 방지)
document.addEventListener(
  'toggle',
  (ev) => {
    const { ws, key } = ev.target?.dataset ?? {};
    const { open } = ev.target;
    if (ws != null) {
      if (open === S.closedWs.has(ws)) rememberWs(ws, open);
    } else if (key && open !== S.open.has(key)) rememberOpen(key, open);
  },
  true,
);

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) {
    const el = document.activeElement ?? document.body;
    if (!S.menu && el.matches('input, textarea, select')) return;
    ev.preventDefault();
    if (S.menu) return;
    const r = (el === document.body ? $('#main') : el).getBoundingClientRect();
    return openMenu(el, r.left + 8, el === document.body ? r.top + 8 : r.bottom, selected().text);
  }
  if (S.menu) return menuKey(ev);
  if (ev.key === 'Escape' && !$('#drawer').hidden) closePanel();
});

window.addEventListener('hashchange', () => {
  closeMenu();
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
