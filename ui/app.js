// 현황판 동작: 목록·상세 폴링(진행 중이면 2초 — 상태 상자의 경과·라이브 활동도 이 주기로), 해시 #/<id>, 펼침 유지, 상세 패널(Esc·닫기), 진행 중 출력, 우클릭 메뉴(항목 계산은 menu.js).
import { menuHtml, menuItems, place, rightClick } from './menu.js';
import * as R from './render.js';

const HDR = { 'x-todo-client': '1', 'content-type': 'application/json' };
const $ = (s) => document.querySelector(s);

const S = {
  list: [],
  id: null,
  detail: null,
  open: new Set(),
  listOpen: new Set(), // 왼쪽 목록에서 사용자가 펼친 '정리한 작업' 줄 (작업을 바꿔도 유지, 새로 고치면 잊음)
  logs: {}, // 호출 번호 → 줄 (지금 실행 중 칸)
  panel: null, // { type: 'call'|'finding'|'diff', ... } call은 cd(호출 상세), diff는 patch를 받은 뒤 더한다
  menu: null, // 열린 우클릭 메뉴 { items, back(초점을 돌려줄 요소 찾기) }
  timer: null,
  html: { list: '', main: '', aside: '' },
  parts: [], // 본문 칸별로 그려 둔 HTML
  limitEdits: null, // 계획 승인 대기 작업에서 고친 한도·목표·질문 답, 막힌 작업의 새 비용 한도 입력 { id, values } (다시 그려도 유지, 작업을 바꾸거나 승인·다시 시도하면 버림)
  drawnId: null, // 본문·오른쪽 열에 마지막으로 그린 상세의 작업 id (승인은 이것과 고른 작업이 같을 때만)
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

/**
 * 내용을 바꾸고, 키보드 초점이 이 칸 안의 접힌 칸 제목(summary)이나 동작 버튼(중단 등)에 있었으면 새로 그린 같은 것으로 돌려준다
 * (경과·활동이 2초마다 바뀌어 상태 상자를 다시 그려도 중단 버튼의 초점이 남는다). 이 칸 밖의 초점은 건드리지 않는다
 */
function replace(el, html) {
  markDrawing();
  const a = document.activeElement;
  const back = a && a !== el && el.contains(a) ? R.focusKey(a.tagName, a.dataset, a.parentElement?.dataset) : null;
  el.innerHTML = html;
  if (back) el.querySelector(back)?.focus({ preventScroll: true });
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
// 실행 중 경과(.el[data-ms])는 그린 시각부터 1초마다 다시 쓴다 (data-f="c"는 시계 모양 4:12)
let drawnAt = Date.now();
setInterval(() => {
  for (const el of document.querySelectorAll('.el[data-ms]')) el.textContent = (el.dataset.f === 'c' ? R.mss : R.since)(Number(el.dataset.ms) + Date.now() - drawnAt);
}, 1000);

function draw() {
  drawnAt = Date.now();
  setHtml($('#list'), 'list', R.taskList(S.list, S.id, S.listOpen));
  const running = S.list.filter((t) => t.status === 'RUNNING').length;
  $('#sum').textContent = `작업 ${S.list.length} · 진행 중 ${running}`;
  $('#upd').textContent = `${location.host} · 갱신 ${R.clock(new Date().toISOString())}`;
  // 변경 파일이 없으면 오른쪽 열을 접어 본문에 폭을 돌려준다
  const layout = ['layout', S.id && S.detail ? R.layoutClass(S.detail) : ''].filter(Boolean).join(' ');
  if ($('.layout').className !== layout) $('.layout').className = layout;
  if (!S.id) {
    setHtml($('#main'), 'main', `<p class="placeholder">${S.list.length ? '왼쪽에서 작업을 고른다.' : '작업이 없다. 에이전트가 lp create로 만든다.'}</p>`);
    setHtml($('#aside'), 'aside', '');
    S.drawnId = null;
    return;
  }
  if (!S.detail) return;
  setParts($('#main'), R.dashboardParts(S.detail, { open: S.open, logs: S.logs, edits: S.limitEdits }));
  setHtml($('#aside'), 'aside', R.aside(S.detail, { open: S.open, edits: S.limitEdits }));
  S.drawnId = S.detail.id;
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
      const id = S.id;
      let d = null;
      try {
        d = await req(`/api/tasks/${id}`);
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      // 응답을 기다리는 사이 다른 작업을 골랐으면 이 응답은 버린다 (늦게 온 A 응답이 지금 고른 B의 상세·입력을 덮지 않게)
      if (R.keepDetail(id, S.id)) {
        S.detail = d;
        if (!d) {
          setHtml($('#main'), 'main', `<p class="placeholder">작업 없음: ${R.esc(id)}</p>`);
          S.drawnId = null;
        }
        if (S.detail && S.open.has('running')) await pullRunningLogs(); // 상태 상자의 활동 줄은 상세에 실려 온다. 원문 줄은 펼쳤을 때만
      }
    }
    draw();
  } catch (e) {
    toast(`갱신 실패: ${e.message}`, true);
  }
  const live = S.list.some((t) => t.status === 'RUNNING') || S.detail?.status === 'RUNNING';
  S.timer = setTimeout(refresh, live ? 2000 : 10000);
}

async function pullRunningLogs() {
  const id = S.id;
  const running = S.detail.calls.filter((c) => c.status === 'running').map((c) => c.n);
  for (const k of Object.keys(S.logs)) if (!running.includes(Number(k))) delete S.logs[k];
  for (const n of running) {
    try {
      const lines = (await req(`/api/tasks/${id}/calls/${n}`)).lines;
      if (R.keepDetail(id, S.id)) S.logs[n] = lines;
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
    let cd = await req(`/api/tasks/${id}/calls/${n}`);
    if (loop !== panelLoop) return;
    S.panel.cd = cd;
    drawPanel(R.callPanel(cd, { open: S.open }));
    // 진행 중이면 1초마다 다시 읽어 출력 칸만 바꾸고, 끝나면 반환·토큰·비용까지 다시 그린다
    let shown = R.callLogLines(cd);
    while (cd.call.status === 'running') {
      await new Promise((r) => setTimeout(r, 1000));
      if (loop !== panelLoop) return;
      cd = await req(`/api/tasks/${id}/calls/${n}`);
      if (loop !== panelLoop) return;
      S.panel.cd = cd;
      const html = R.callLogLines(cd);
      if (cd.call.status !== 'running') drawPanel(R.callPanel(cd, { open: S.open }));
      else if (html !== shown) {
        const box = document.querySelector(`#panel-body [data-log-for="${n}"]`);
        const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
        markDrawing();
        box.innerHTML = shown = html;
        if (stick) box.scrollTop = box.scrollHeight;
      }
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
    if (loop !== panelLoop) return;
    // 410: 정리한 작업 (격리 사본을 지움) — 오류가 아니라 안내
    drawPanel(e.status === 410 ? `<p class="sub">${R.esc(e.message)}</p>` : `<p class="s bad">불러오지 못함: ${R.esc(e.message)}</p>`);
  }
}

// ───────────── 동작 버튼 ─────────────
/** id: 대상 작업. 버튼은 보고 있는 작업, 왼쪽 목록의 메뉴는 누른 작업 */
async function action(op, mode, id = S.detail?.id) {
  if (!id) return;
  if (op === 'cleanup') return cleanup(id);
  if (op === 'approve') return approve(id);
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

/** 계획 승인: 오른쪽 열의 한도 입력값과 본문의 목표 글로 approve (고정 항목은 입력이 없어 보내지 않는다). 다른 작업이면 그 작업을 연다 */
async function approve(id = S.detail?.id) {
  if (!id) return;
  if (S.detail?.id !== id || S.detail.status !== 'PLANNED') {
    location.hash = `#/${id}`;
    return toast('계획을 읽고 한도를 정한 뒤 승인하고 시작을 누른다');
  }
  // 화면에 그려진 상세의 작업과 지금 고른 작업이 다르면 보내지 않는다 (보이는 한도와 다른 작업에 승인이 가지 않게)
  if (!R.canApprove(S.drawnId, S.id, id)) return toast('화면의 작업과 고른 작업이 달라 승인하지 않음 — 화면이 바뀐 뒤 다시 누른다', true);
  // 보이는 값과 같은 출처(고친 값, 없으면 제안값): 오른쪽 열을 다시 그려도 고친 값이 간다
  const body = R.approveBody(S.detail, S.limitEdits);
  if (!body.ok) return toast(body.error, true);
  try {
    const r = await req(`/api/tasks/${id}/approve`, { method: 'POST', body: { limits: body.limits, goal: body.goal, answers: body.answers, teams: body.teams } });
    S.limitEdits = R.afterApprove(S.limitEdits, id);
    const start = r.teams === 'plan' && r.teamCount > 1 ? `팀 ${r.teamCount}개가 동시에 1회차 구현 시작` : '1회차 구현 시작';
    toast(`${id} 승인 — ${start} (한도 ${r.limits.maxRounds}회차 · $${r.limits.maxUsd} · ${r.limits.callTimeoutMin}분)`);
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

/** 한도 올려 다시 시도(비용 한도로 막힌 작업): 지금 칸의 새 비용 한도로 retry. 값 검사(지금보다 큰지 등)는 서버가 하고 그 사유를 그대로 보인다 */
async function raise(id = S.detail?.id) {
  if (!id || S.detail?.id !== id || S.detail.status !== 'BLOCKED') return;
  if (!R.canApprove(S.drawnId, S.id, id)) return toast('화면의 작업과 고른 작업이 달라 보내지 않음 — 화면이 바뀐 뒤 다시 누른다', true);
  const body = R.retryBody(S.detail, S.limitEdits);
  if (!body.ok) return toast(body.error, true);
  if (!confirm(`${id}의 비용 한도를 $${body.limits.maxUsd}로 올리고 막힌 단계부터 다시 시도할까?`)) return;
  try {
    const r = await req(`/api/tasks/${id}/retry`, { method: 'POST', body: { limits: body.limits } });
    S.limitEdits = R.afterApprove(S.limitEdits, id);
    toast(`${id} 다시 시도 — 비용 한도 $${r.limits?.maxUsd ?? body.limits.maxUsd}`);
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

/** 정리: 미리 보기로 지울 것(격리 사본 경로·크기, 브랜치)을 확인 창에 보이고, 확인 뒤 실행해 결과를 알림으로 */
async function cleanup(id) {
  try {
    const pv = await req(`/api/tasks/${id}/cleanup`);
    if (!confirm(R.cleanupAsk(id, pv))) return;
    const r = await req(`/api/tasks/${id}/cleanup`, { method: 'POST', body: {} });
    toast(`${id} 정리함 — ${R.cleanedText(r.cleaned)}`, !!r.cleaned?.kept?.length);
  } catch (e) {
    toast(e.message, true);
  }
  refresh();
}

/** 저장소 묶음의 끝난 작업 모두 정리: 대상 n개를 확인 창에 보이고 하나씩 */
async function cleanupRepo(repo) {
  const ts = S.list.filter((t) => t.repo === repo && R.cleanable(t));
  if (!ts.length) return toast('정리할 끝난 작업이 없음');
  const ask = [`${repo}의 끝난 작업 ${ts.length}개를 정리할까?`, ...ts.map((t) => `- ${t.id} ${t.statusText} · ${t.title}`), '', '각 작업의 격리 사본을 지우고, 원본의 현재 HEAD에 합쳐진 가져오기 브랜치를 지운다. 작업 기록은 남는다.'];
  if (!confirm(ask.join('\n'))) return;
  let ok = 0;
  const kept = [];
  const failed = [];
  for (const t of ts) {
    try {
      const r = await req(`/api/tasks/${t.id}/cleanup`, { method: 'POST', body: {} });
      ok++;
      for (const k of r.cleaned?.kept || []) kept.push(`${t.id} ${k.what} (${k.reason})`);
    } catch (e) {
      failed.push(`${t.id}: ${e.message}`);
    }
  }
  const msg = [`정리함 ${ok}개`, kept.length && `남김: ${kept.join(', ')}`, failed.length && `실패: ${failed.join(', ')}`].filter(Boolean).join(' · ');
  toast(msg, !!(kept.length || failed.length));
  refresh();
}

// ───────────── 펼침 ─────────────
/** 접힌 칸: 펼친 것만 기억한다 */
function rememberOpen(key, open) {
  if (open) S.open.add(key);
  else S.open.delete(key); // 다음 그리기의 HTML에 open 속성이 달라져 그 칸만 다시 그린다
  if (key === 'running' && open) refresh();
}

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
  if (p && el.closest('#drawer .panel')) {
    return { area: 'panel', kind: p.type, prompt: p.cd?.prompt, result: p.cd && R.resultText(p.cd), text: p.type === 'finding' ? R.findingText(S.detail, p.id) : null, patch: p.patch };
  }
  const ws = el.closest('#list .wn');
  if (ws) return { area: 'ws', repo: ws.dataset.ws, cleanable: S.list.filter((t) => t.repo === ws.dataset.ws && R.cleanable(t)).length };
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

const menuButtons = () => [...document.querySelectorAll('#menu [role="menuitem"]')];
function runMenu(button) {
  const item = S.menu?.items[Number(button?.dataset.i)];
  if (!item) return;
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
  const how = rightClick({ shift, inMenu });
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
  const b = ev.target.closest('[role="menuitem"]');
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
    case 'log': {
      // 지금 칸의 '전체 로그': 아래 '지금 실행 중' 펼침을 열고 그 자리로
      const box = document.querySelector('#main details[data-key="running"]');
      if (!box) return;
      box.open = true;
      if (!S.open.has('running')) rememberOpen('running', true);
      box.scrollIntoView({ block: 'start', behavior: 'smooth' });
      return;
    }
    case 'action':
      return action(v.op, v.mode, v.id);
    case 'approve':
      return approve();
    case 'raise':
      return raise();
    case 'cleanup-repo':
      return cleanupRepo(v.repo);
    case 'close':
      return closePanel();
    default:
  }
}

// 펼침 상태를 기억해 다시 그려도 유지한다. 다시 그리기와 메뉴가 만든 toggle은 기억과 상태가 같아 할 일이 없다(그리기 반복 방지)
document.addEventListener(
  'toggle',
  (ev) => {
    const key = ev.target?.dataset?.key;
    const { open } = ev.target;
    // 왼쪽 목록의 정리한 작업 줄: 사용자가 눌러 펼친 것만 기억
    if (key?.startsWith('cleaned:') && ev.target.closest('#list')) {
      if (open) S.listOpen.add(key);
      else S.listOpen.delete(key);
      return;
    }
    if (key && open !== S.open.has(key)) rememberOpen(key, open);
  },
  true,
);

// 한도 입력: 고친 값을 작업 id와 함께 기억해 다시 그려도 남긴다. 그린 글도 맞춰 두어 입력 중에 같은 글로 다시 그리지 않는다
document.addEventListener('input', (ev) => {
  const el = ev.target;
  if (!el?.dataset?.limit || !el.closest('#aside') || S.detail?.status !== 'PLANNED') return;
  S.limitEdits = R.editLimit(S.limitEdits, S.detail.id, el.dataset.limit, el.value);
  S.html.aside = R.aside(S.detail, { open: S.open, edits: S.limitEdits });
});

// 팀 나누기 선택(계획 승인 대기 오른쪽 열): 고른 것을 기억하고 다시 그린다(한도 제안이 그 선택에 맞게 바뀐다)
document.addEventListener('change', (ev) => {
  const el = ev.target;
  if (!el?.dataset?.teams || !el.closest('#aside') || S.detail?.status !== 'PLANNED') return;
  S.limitEdits = R.editTeams(S.limitEdits, S.detail.id, el.dataset.teams);
  draw();
});

// 목표 입력(계획 승인 대기 본문): 고친 글을 같은 기억에 두고, 그려 둔 본문 칸도 맞춰 두어 2초 갱신이 입력 중인 칸을 다시 그리지 않는다
document.addEventListener('input', (ev) => {
  const el = ev.target;
  if (el?.dataset?.goal == null || !el.closest('#main') || S.detail?.status !== 'PLANNED') return;
  S.limitEdits = R.editGoal(S.limitEdits, S.detail.id, el.value);
  const parts = R.dashboardParts(S.detail, { open: S.open, logs: S.logs, edits: S.limitEdits });
  if (parts.length === S.parts.length) S.parts = parts;
});

// 질문의 답(계획 승인 대기 본문)·새 비용 한도(막힌 작업의 지금 칸): 목표 입력과 같은 방식으로 기억하고 그려 둔 본문 칸을 맞춰 둔다
document.addEventListener('input', (ev) => {
  const el = ev.target;
  if (!el?.closest?.('#main') || !S.detail) return;
  if (el.dataset?.answer != null && S.detail.status === 'PLANNED') S.limitEdits = R.editAnswer(S.limitEdits, S.detail.id, el.dataset.answer, el.value);
  else if (el.dataset?.retry && S.detail.status === 'BLOCKED') S.limitEdits = R.editRetry(S.limitEdits, S.detail.id, el.dataset.retry, el.value);
  else return;
  const parts = R.dashboardParts(S.detail, { open: S.open, logs: S.logs, edits: S.limitEdits });
  if (parts.length === S.parts.length) S.parts = parts;
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'ContextMenu' || (ev.key === 'F10' && ev.shiftKey)) {
    ev.preventDefault();
    if (S.menu) return;
    const el = document.activeElement ?? document.body;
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
  S.limitEdits = null;
  S.open = new Set();
  S.logs = {};
  S.parts = [];
  if (S.panel) closePanel();
  refresh();
});

S.id = /^#\/(T-\d+)/.exec(location.hash)?.[1] || null;
refresh();
