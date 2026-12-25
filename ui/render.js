// 현황판 렌더 함수: API 응답 → HTML 문자열. 브라우저(app.js)와 Node 시험이 함께 쓴다. DOM·전역 상태를 쓰지 않는다.
import { shownPath } from './paths.js';

// ───────────── 서식 ─────────────
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export function dur(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) {
    const s = Math.max(60, Math.floor(ms / 1000)); // 59.95초 이상은 60.0s가 아니라 1m0s
    return `${Math.floor(s / 60)}m${s % 60}s`;
  }
  return `${Math.floor(ms / 3_600_000)}h${Math.floor((ms % 3_600_000) / 60_000)}m`;
}
export const money = (usd, unknown) => `$${(usd || 0).toFixed(2)}${unknown ? ` (+미상 ${unknown}건)` : ''}`;
/** 작업 비용: 합계(진행 요약 포함)에 진행 요약에 쓴 금액을 따로 붙인다 — '$1.20 (요약 $0.01)'. 요약 비용이 없으면 money와 같다 */
export const taskMoney = (d) => `${money(d.usd, d.usdUnknown)}${d.sumUsd > 0 ? ` (요약 $${d.sumUsd.toFixed(2)})` : ''}`;
const pad = (n) => String(n).padStart(2, '0');
export function clock(iso) {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return '—';
  return `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
}
const short = (sha) => (sha ? String(sha).slice(0, 7) : '—');
/** 바이트 수 → 1.2 GB · 340 MB · 12 KB (모르면 null) */
export function bytesText(n) {
  if (n == null || !Number.isFinite(n)) return null;
  const units = [['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]];
  for (const [u, v] of units) if (n >= v) return `${(n / v).toFixed(n >= v * 10 ? 0 : 1)} ${u}`;
  return `${n} B`;
}
/** 끝난 작업(DONE·ABORTED) 중 아직 정리하지 않은 것 */
export const cleanable = (t) => (t.status === 'DONE' || t.status === 'ABORTED') && !t.cleaned;
/** 정리 확인 창 글: 미리 보기(GET …/cleanup) → 지울 것(경로·크기, 브랜치)·남길 것(이유) */
export function cleanupAsk(id, pv) {
  const rm = pv.remove.map((x) => `- ${x.what}${bytesText(x.bytes) ? ` (${bytesText(x.bytes)})` : ''}`);
  const keep = pv.keep.map((x) => `- ${x.what} — ${x.reason}`);
  return [`${id}를 정리할까?`, '', '지울 것:', ...(rm.length ? rm : ['- 없음']), ...(keep.length ? ['', '남길 것:', ...keep] : []), '', '작업 기록(상태·호출 로그)은 남는다. 원본의 다른 브랜치·작업 트리는 건드리지 않는다.'].join('\n');
}
/** 날짜와 시각: 2026-12-22 14:03 */
export function stamp(iso) {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return '—';
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}
/** 지금 늘어나는 경과(초 단위, 소수 없이): 42s · 3m05s · 1h02m */
export function since(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}m`;
}
/** 지금 늘어나는 경과(시계 모양): 4:12 · 1:02:03 */
export function mss(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const s = Math.floor(ms / 1000);
  return s < 3600 ? `${Math.floor(s / 60)}:${pad(s % 60)}` : `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}
/** 걸린 시간(한국어 단위): 42초 · 9분(분 단위로 반올림) · 1시간 5분. exact면 1분 17초처럼 초까지 */
export function koDur(ms, { exact = false } = {}) {
  if (ms == null || !Number.isFinite(ms)) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}초`;
  // 반올림한 분이 60이면(59분 30초 이상) 시간으로: '60분'을 내보이지 않는다
  if (s < 3600 && (exact || Math.round(s / 60) < 60)) {
    if (!exact) return `${Math.round(s / 60)}분`;
    return s % 60 ? `${Math.floor(s / 60)}분 ${s % 60}초` : `${s / 60}분`;
  }
  const m = Math.round(s / 60);
  return m % 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m / 60}시간`;
}
/** 실행 중 경과: 화면이 그린 뒤 1초마다 app.js가 data-ms 기준으로 다시 쓴다(갱신 주기 2초와 무관하게 1초씩). data-f="c"는 시계 모양(mss) */
const tickC = (ms) => `<span class="el" data-f="c"${Number.isFinite(ms) ? ` data-ms="${Math.floor(ms)}"` : ''}>${esc(mss(ms))}</span>`;
/** 마지막 활동 n초 전 */
const ago = (ms) => (ms == null || !Number.isFinite(ms) ? '' : ms < 60_000 ? `${Math.floor(ms / 1000)}초 전` : `${Math.floor(ms / 60_000)}분 전`);

// ───────────── 라벨 ─────────────
export const ROLE_KO = { plan: '계획', impl: '구현', fix: '수정', check: '검사', rev1: '검증1', rev2: '검증2', med: '중재', lint: '린트', lintStart: '린트(시작 상태)', sum: '진행 요약', merge: '합치기', resolve: '충돌 해결' };
/** 팀 작업의 진행 단계 글 (팀이 없는 작업은 null): 팀 단계 | 합치기 */
const PHASE_KO = { teams: '팀 단계', merge: '합치기' };
const CALL_KO = { running: '진행 중', ok: '완료', invalid: '형식 오류', failed: '실패', timeout: '시간 초과', aborted: '중단', interrupted: '끊김', blocked: '진행 불가' };
const COND = { met: ['충족', 'ok'], unmet: ['미충족', 'bad'], checking: ['확인 중', 'run'], 'n/a': ['시작 전', 'none'] };
const STATUS_TONE = { PLANNED: 'run', RUNNING: 'run', READY: 'ok', DONE: 'ok', LIMIT: 'bad', BLOCKED: 'bad', ABORTED: 'none' };
const NOW_TONE = { resolved: 'ok', unresolved: 'bad', open: 'bad', checking: 'run', pending: 'run' };
/** 화면 판정(view.shownStatus): 색은 충족(초록)·미충족(빨강)만, 판정 전·판정 갈림은 회색 */
const SHOWN = { met: ['충족', 'ok'], unmet: ['미충족', 'bad'], split: ['판정 갈림', 'none'], wait: ['대기', 'none'] };
/** 남은 것의 기준 상태: 가져온 작업(DONE)은 가져오기 전 상태(d.imported.from) */
const basisOf = (d) => (d.status === 'DONE' ? d.imported?.from : d.status);
/** 지적 상태 글자: 한도 도달(에서 가져온 작업 포함)에서 수정 대기는 '남은 수정' */
const nowLabel = (d, f) => (basisOf(d) === 'LIMIT' && f.now === 'open' ? '남은 수정' : f.nowLabel);
const sevTag = (f) => `<span class="sev${f.severity === 'blocking' ? ' b' : ''}">${esc(SEV_KO[f.severity] || f.severity)}</span>`;
const SEV_KO = { blocking: '차단', nonblocking: '비차단', outOfScope: '범위 밖' };
/** 지적의 목표 영향 (src/view.js GOAL_IMPACT_KO) */
const GOAL_IMPACT_KO = { breaks: '목표를 깨뜨림', minor: '작음', none: '목표 밖' };
const GOAL_TONE = { breaks: 'bad', minor: 'none', none: 'none' };
const goalTag = (f) => (f.goalImpact ? tag(f.goalImpactLabel || GOAL_IMPACT_KO[f.goalImpact] || f.goalImpact, GOAL_TONE[f.goalImpact] || 'none') : '');

const tag = (label, tone) => `<span class="s ${tone}">${esc(label)}</span>`;
const condTag = (status) => tag(...(COND[status] || [status, 'none']));
const judgeLabel = (role, v) => (v == null ? null : role === 'check' ? { met: ['통과', 'ok'], unmet: ['실패', 'bad'] }[v] : { met: ['충족', 'ok'], unmet: ['미충족', 'bad'], unknown: ['판정 없음', 'none'] }[v]) || [v, 'none'];
const callLink = (n, label) => `<a href="#" data-act="call" data-n="${n}">${esc(label)}</a>`;
const findingLink = (id, label = id) => `<a href="#" data-act="finding" data-id="${esc(id)}">${esc(label)}</a>`;
const openAttr = (open, key) => (open && open.has(key) ? ' open' : '');
const scroll = (inner) => `<div class="scroll">${inner}</div>`;

// ───────────── 요약과 원문 ─────────────
const CUT = 100;
export function cut(s, max = CUT) {
  const cs = [...String(s ?? '')];
  return cs.length > max ? `${cs.slice(0, max - 1).join('')}…` : cs.join('');
}

/** 짝 {brief, full} 하나: 요약을 보이고, 원문은 호버(title)와 펼친 칸에. 더 볼 것이 없으면 글자만 */
export function more(p, key, open) {
  const shown = cut(p.brief);
  const full = String(p.full ?? '').trim();
  // 화면에서 잘린 요약은 원문 앞에 전체를 붙인다(원문에 들어 있지 않을 때)
  const whole = shown !== p.brief && !full.includes(p.brief) ? [p.brief, full].filter(Boolean).join('\n\n') : full;
  if (!whole || whole === shown) return `<span>${esc(shown)}</span>`;
  return `<details class="more" data-key="${esc(key)}"${openAttr(open, key)}><summary title="${esc(whole)}">${esc(shown)}</summary><div class="full">${esc(whole)}</div></details>`;
}
/** 불릿 하나: [앞 표시] 요약(원문) [뒤 정보] */
const bullet = (say, key, open, { pre = '', meta = '' } = {}) => `<li><div class="bi">${pre ? `<span class="pre">${pre}</span>` : ''}${more(say, key, open)}${meta ? `<span class="meta small sub">${meta}</span>` : ''}</div></li>`;
/** 접힌 칸. run이면 진행 중 화면의 칸(data-run: 카드 모양은 이 칸에만) */
const fold = (key, open, summary, body, run = false) => `<details class="fold" data-key="${esc(key)}"${run ? ' data-run' : ''}${openAttr(open, key)}><summary>${summary}</summary>${body}</details>`;
const uniq = (xs) => [...new Set(xs)];

// ───────────── 목록 ─────────────
/** 저장소 경로 → 화면 이름. 끝 폴더 이름이 겹치면 상위 폴더를 붙인다 */
function repoNames(repos) {
  const base = (r) => String(r || '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const last = (r, n) => base(r).slice(-n).join('/') || '(저장소 없음)';
  const names = new Map();
  for (const r of repos) {
    let n = 1;
    while (n < base(r).length && repos.some((x) => x !== r && last(x, n) === last(r, n))) n++;
    names.set(r, last(r, n));
  }
  return names;
}

/**
 * 왼쪽 목록: 저장소(작업 파일의 repo)마다 묶음 하나, 그 밑에 작업. 묶음은 최근 작업이 있는 저장소가 위, 묶음 안은 최근 작업이 위.
 * 정리한 작업은 묶음 맨 아래 `정리한 작업 n개` 한 줄로 접힌다.
 */
export function taskList(list, selected, open) {
  const tasks = [...(list || [])].sort((x, y) => (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
  if (!tasks.length) return '<div class="navh small sub">작업</div><div class="small sub empty">작업 없음 — 에이전트가 lp create로 만든다</div>';
  const groups = new Map();
  for (const t of tasks) {
    const k = t.repo || '';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const names = repoNames([...groups.keys()]);
  const item = (o) => {
    const round = PHASE_KO[o.phase] ?? (o.round ? `${o.phase === 'all' ? '전체 검증 ' : ''}${o.round}회차` : o.phase === 'plan' ? '계획' : '시작 전');
    return `<a class="${o.id === selected ? 'on' : ''}" href="#/${esc(o.id)}"><span class="tt">${esc(o.title)}</span><span class="small">${tag(`${o.statusText} · ${round}`, STATUS_TONE[o.status] || 'none')}${o.cleaned ? ' <span class="sub">정리함</span>' : ''}</span><span class="small sub">${esc(o.id)} · 조건 충족 ${o.met} / ${o.total}</span></a>`;
  };
  // 정리한 작업은 묶음 맨 아래 한 줄로 접는다. 사용자가 요약을 눌러 펼친 것(open: 펼친 칸 키)만 펼친 채 — 고른 작업이 그 안에 있어도 접는다
  const folded = (repo, ts) => {
    if (!ts.length) return '';
    const key = `cleaned:${repo}`;
    const on = !!open?.has(key);
    return `<details class="cleaned" data-key="${esc(key)}"${on ? ' open' : ''}><summary class="small sub">정리한 작업 ${ts.length}개</summary>${ts.map(item).join('')}</details>`;
  };
  const html = [...groups].map(
    ([repo, ts]) => `<div class="ws"><div class="wn" data-ws="${esc(repo)}" title="${esc(repo)}">${esc(names.get(repo))}</div>${ts.filter((o) => !o.cleaned).map(item).join('')}${folded(repo, ts.filter((o) => o.cleaned))}</div>`,
  );
  return `<div class="navh small sub">저장소 · 작업</div>${html.join('')}`;
}

// ───────────── 맨 위 ─────────────
/** 목표·방향·하지 않을 것 전체 글 (호버·펼침) */
const goalFull = (g) =>
  [`목표: ${g.text}`, g.direction?.length ? `방향(우선할 것):\n${g.direction.map((x) => `- ${x}`).join('\n')}` : '', g.notGoals?.length ? `하지 않을 것:\n${g.notGoals.map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n');

/** 머리의 확정 목표 한 줄: 넘치면 말줄임, 전체는 호버(title)와 눌러 펼침(방향·하지 않을 것 포함). 목표가 없으면 '' */
function goalLine(d, open) {
  const g = d.goal;
  if (!g?.text) return '';
  const full = goalFull(g);
  return `<details class="goalline small" data-key="goal"${openAttr(open, 'goal')}><summary title="${esc(full)}"><span class="k">목표</span> ${esc(oneLine(g.text))}</summary><div class="full">${esc(full)}</div></details>`;
}

export function header(d, { open } = {}) {
  // 진행 중에는 상태·회차를 단계 띠가 보인다
  const where = d.status === 'RUNNING' ? [] : [tag(d.statusText, STATUS_TONE[d.status] || 'none'), d.phase === 'plan' ? '계획' : PHASE_KO[d.phase] ?? `${d.phase === 'all' ? '전체 검증 ' : ''}${d.round}/${d.maxRounds}회차`];
  const meta = [esc(d.id), ...where, `경과 ${esc(dur(d.elapsedMs))}`, esc(taskMoney(d))].join(' · ');
  const cleaned = d.cleaned ? `<div class="cleaned small"><span class="s none">정리함 · ${esc(stamp(d.cleaned.at))}</span> <span class="sub">${esc(cleanedText(d.cleaned))}</span></div>` : '';
  return `<div class="head"><h1>${esc(d.title)}</h1><div class="sub small">${meta}</div>${goalLine(d, open)}${panesLine(d)}${cleaned}</div>`;
}

/** 에이전트가 도는 곳: Herdr 워크스페이스 이름, 숨겨서 돌리면 그 이유. 기록이 없거나 닫혔으면 '' */
function panesLine(d) {
  const p = d.panes;
  if (p?.hidden) return `<div class="sub small">Herdr 패인 없이 숨겨서 돌림 — ${esc(p.hidden)}</div>`;
  return p?.workspace ? `<div class="sub small">Herdr 워크스페이스 <b>${esc(p.label)}</b>에서 돌림</div>` : '';
}

/** 줄바꿈(과 그 앞뒤 공백)을 공백 하나로: 여러 줄 오류 메시지도 한 줄에 */
const oneLine = (s) => String(s ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
/** 정리 기록 한 줄: '지움: 격리 사본 …, 브랜치 … · 남김: 브랜치 … (이유)'. 항목명·이유의 줄바꿈은 공백으로 */
export function cleanedText(c) {
  if (!c) return '';
  const removed = c.removed?.length ? `지움: ${c.removed.map(oneLine).join(', ')}` : '지운 것 없음';
  const kept = c.kept?.length ? ` · 남김: ${c.kept.map((k) => `${oneLine(k.what)} (${oneLine(k.reason)})`).join(', ')}` : '';
  return removed + kept;
}

/** 마지막 린트 결과 한 줄: "새 위반 n · 기존 위반 m · k회차". 새 위반 줄 원문은 펼치기 안에. 린트가 없는 작업이면 '' */
export function lintLine(d, { open } = {}) {
  const L = d.lint;
  if (!L) return '';
  const shown = L.ran ? `${L.text} · ${L.round}회차` : L.text;
  // 펼친 칸은 줄 원문 그대로(앞뒤 공백·탭 포함): 다듬지 않고 공백을 보존하는 칸에 넣는다
  const body = L.lines.length ? fold('lint:new', open, esc(shown), `<pre class="lintraw">${esc(L.lines.join('\n'))}</pre>`) : `<span>${esc(shown)}</span>`;
  return `<div class="kv2"><span class="k">린트</span><div class="${L.new ? 'lint bad' : 'lint'}">${body}</div></div>`;
}

/** 상단 집계: 조건 표와 같은 기준(충족 · 미충족 · 판정 갈림 · 대기). 0인 것은 뺀다 */
export function tallyLine(d) {
  const t = d.tally;
  const rest = [['미충족', t.unmet], ['판정 갈림', t.split], ['대기', t.wait]].filter(([, n]) => n).map(([l, n]) => ` · ${l} ${n}`).join('');
  return `<div class="tally">조건 충족 <b>${t.met} / ${t.total}</b><span class="sub">${esc(rest)}</span></div>`;
}

/**
 * 상태 상자(끝난 상태: READY·LIMIT·BLOCKED…): 종료 사유, 그 아래 조건 집계와(막힘이면) 다음 단계.
 * 진행 중이면 지금 칸(nowCalls): 실행 중인 호출마다 칸 하나.
 */
export function nowBox(d, { open, edits } = {}) {
  if (d.status === 'RUNNING') return nowCalls(d, { open });
  const h = d.headline;
  const buttons = h.actions
    .map((a) => `<button type="button" class="${a.op === 'abort' || a.op === 'cleanup' ? 'quiet' : a.op === 'import' ? 'primary' : ''}" data-act="action" data-op="${esc(a.op)}"${a.mode ? ` data-mode="${esc(a.mode)}"` : ''}>${esc(a.label)}</button>`)
    .join('');
  const keep = h.actions.some((a) => a.op === 'import') ? '<div class="keep small sub">가져오지 않으면 결과는 격리 사본에 남는다</div>' : '';
  const lead = `<div class="big end">${h.end ? more(h.end, 'end', open) : esc(d.statusText)}</div>`;
  const next = d.status === 'BLOCKED' && h.next ? `<div class="kv2 small"><span class="k">다음 단계</span><span>${esc(h.next)}</span></div>` : '';
  return `<section class="now ${esc(h.tone)}" aria-label="지금">
<div class="nowh"><div class="lead">${lead}</div>${buttons ? `<div class="side"><div class="actions">${buttons}</div>${keep}</div>` : ''}</div>
${tallyLine(d)}${next}${raiseBox(d, edits)}${holdLine(d)}
${lintLine(d, { open })}</section>`;
}

/** 비용 한도로 막힌 작업에 보일 새 비용 한도: 고친 값(같은 작업일 때만) 아니면 지금 쓴 비용·한도 중 큰 값 × 1.5 (쓴 비용보다 높게 잡아 곧바로 다시 막히지 않게) */
function raiseShown(d, edits) {
  const mine = edits?.id === d.id ? edits.values['retry:maxUsd'] : undefined;
  if (mine != null) return mine;
  return String(Math.ceil(Math.max(d.task.limits.maxUsd, d.usd || 0) * 1.5 * 100 - 1e-9) / 100);
}

/** 비용 한도로 막힌 작업(BLOCKED·budget): 지금 쓴 비용 / 한도, 새 비용 한도 입력칸, '한도 올려 다시 시도'. 그 밖은 '' */
function raiseBox(d, edits) {
  if (d.status !== 'BLOCKED' || d.blocked?.code !== 'budget') return '';
  return `<div class="raise kv2 small" role="group" aria-label="한도 올려 다시 시도"><span class="k">비용 한도</span><span>지금 쓴 비용 ${esc(money(d.usd, d.usdUnknown))} / 한도 $${esc(d.task.limits.maxUsd)} · <label for="raise-usd">새 한도</label> $ <input id="raise-usd" type="number" inputmode="decimal" min="0.01" step="0.01" data-retry="maxUsd" value="${esc(raiseShown(d, edits))}"> <button type="button" data-act="raise">한도 올려 다시 시도</button></span></div>`;
}

/** 다시 시도 본문(한도 올리기): 보이는 새 비용 한도와 같은 값. → { ok: true, limits: { maxUsd } } | { ok: false, error }. 값이 지금보다 큰지는 엔진이 본다 */
export function retryBody(d, edits) {
  const shown = String(raiseShown(d, edits));
  const v = Number(shown);
  if (!shown.trim() || !Number.isFinite(v)) return { ok: false, error: '새 비용 한도: 숫자를 넣는다' };
  return { ok: true, limits: { maxUsd: v } };
}

/** 사용자가 고친 다시 시도 한도 입력: 한도·목표 입력과 같은 기억(값 키 retry:<한도>) */
export const editRetry = (edits, id, key, value) => editLimit(edits, id, `retry:${key}`, value);

/**
 * 다시 그린 뒤 초점을 돌려줄 요소의 선택자: 접힌 칸 제목은 그 칸의 키로, 동작 버튼(중단·다시 시도·가져오기)은 op·mode로.
 * 그 밖의 요소면 null(초점을 건드리지 않는다). tag: 초점 요소의 tagName, data·parent: 그 요소와 부모의 dataset
 */
export function focusKey(tag, data = {}, parent = {}) {
  const q = (v) => `"${String(v).replace(/["\\]/g, '\\$&')}"`;
  if (tag === 'SUMMARY' && parent?.key != null) return `details[data-key=${q(parent.key)}] > summary`;
  if (tag === 'INPUT' && data?.limit) return `input[data-limit=${q(data.limit)}]`;
  if (tag === 'TEXTAREA' && data?.goal != null) return 'textarea[data-goal]';
  if (tag === 'TEXTAREA' && data?.answer != null) return `textarea[data-answer=${q(data.answer)}]`;
  if (tag === 'INPUT' && data?.retry) return `input[data-retry=${q(data.retry)}]`;
  if (tag === 'BUTTON' && data?.act === 'action' && data.op) return `button[data-act="action"][data-op=${q(data.op)}]${data.mode ? `[data-mode=${q(data.mode)}]` : ':not([data-mode])'}${data.n ? `[data-n=${q(data.n)}]` : ''}`;
  return null;
}

// ───────────── 진행 중 화면 ─────────────
const WORKR = (role) => role === 'impl' || role === 'fix' || role === 'resolve' || role === 'merge';
const REVR = (role) => role === 'rev1' || role === 'rev2';
const LINTR = (role) => role === 'lint' || role === 'lintStart';
/** 단계 칸 하나: 같은 단계로 묶이는 역할(검증1·2, 린트와 시작 상태 린트) */
const stageOf = (role) => (WORKR(role) ? 'work' : REVR(role) ? 'rev' : LINTR(role) ? 'lint' : role);
const STAGE_KO = { check: '검사', rev: '검증', med: '중재', lint: '린트' };
// 팀 작업의 전체 검증 1회차는 구현 대신 팀 결과 합치기(d.teams가 있을 때)
const stageKo = (k, round, d) => (k === 'work' ? (round === 1 ? (d?.teams?.length ? '합치기' : '구현') : '수정') : STAGE_KO[k] || k);
/** 지금 칸 머리의 역할 */
const DOING_KO = { plan: '계획 중', impl: '구현 중', fix: '수정 중', check: '검사 중', rev1: '검증1 중', rev2: '검증2 중', med: '중재 중', lint: '린트 중', lintStart: '시작 상태 린트 중', merge: '합치는 중', resolve: '충돌 해결 중' };
const chip = (label, cls) => `<span class="chip ${cls}">${label}</span>`;
// 팀 작업의 회차는 합친 뒤 전체 검증의 회차 (팀마다의 회차는 팀 카드에)
const roundLabel = (d, n) => `${d.teams?.length ? '전체 검증 ' : ''}${n}회차${n === d.maxRounds ? ' · 마지막' : ''}`;
const liveCalls = (d) => (d.headline?.live || []).flatMap((l) => l.calls);

/**
 * 끝난 단계 칩 [글자, 차단이 남았나] (없으면 null): 구현 9분 · 검사 통과 · 검증 · 수정 1건 · 린트 통과.
 * 린트는 시작 상태 린트(lintStart)와 결과 린트(lint)를 따로 본다: 시작 상태만 끝났으면 칩이 없고(결과 린트는 아직 남은 단계),
 * 린트 통과는 결과 린트가 끝나 회차 결과에 새 위반 0건이 실렸을 때만
 */
function doneChip(k, steps, r, d) {
  const last = steps.at(-1);
  const name = stageKo(k, r.round, d);
  if (k === 'lint') {
    const start = steps.find((x) => x.role === 'lintStart');
    const lint = steps.find((x) => x.role === 'lint');
    if (start && start.status !== 'ok' && !lint) return [`시작 상태 린트 ${CALL_KO[start.status] || start.status}`, true];
    if (!lint) return null;
    if (lint.status !== 'ok') return [`린트 ${CALL_KO[lint.status] || lint.status}`, true];
    const n = r.result?.lint?.new;
    if (n == null) return null; // 판정(회차 결과)이 아직 없다
    return n ? [`린트 새 위반 ${n}`, true] : ['린트 통과', false];
  }
  const bad = steps.find((x) => x.status !== 'ok');
  if (bad) return [`${name} ${CALL_KO[bad.status] || bad.status}`, true];
  if (k === 'work') return [`${name}${last.ms != null ? ` ${koDur(last.ms)}` : ''}`, false];
  if (k === 'check') return last.brief === '통과' ? ['검사 통과', false] : ['검사 실패', true];
  if (k === 'med') return (r.result?.fixes ?? 0) > 0 ? [`수정 ${r.result.fixes}건`, true] : ['중재', false];
  return [name, false];
}

/**
 * 회차 하나의 칩: 끝난 단계 → 지금 단계(파란 칩, 경과 1초마다) → 남은 단계(점선).
 * 남은 단계는 단계 띠의 이번 회차(isCur: 진행 중 회차, 또는 다음 회차가 열리기 전의 예정 행)에만 — 끝난 회차는 실제 실행한 단계와 결과만
 */
function roundChips(d, r, isCur) {
  // 팀 호출은 전체 검증 회차의 칩이 아니다 (팀 카드·팀 단계 칩에)
  const live = liveCalls(d).filter((c) => {
    const row = d.calls.find((x) => x.n === c.n);
    return row?.round === r.round && !row?.team;
  });
  const nowKeys = new Set(live.map((c) => stageOf(c.role)));
  const by = new Map();
  for (const s of r.steps || []) {
    const k = stageOf(s.role);
    if (s.status === 'running' || nowKeys.has(k)) continue;
    // 다시 부른 호출은 마지막 것만 (역할마다)
    const m = by.get(k) || new Map();
    m.set(s.role, s);
    by.set(k, m);
  }
  const order = ['work', 'check', 'rev', 'med', 'lint'];
  const doneChips = new Map(order.filter((k) => by.has(k)).map((k) => [k, doneChip(k, [...by.get(k).values()], r, d)]).filter(([, c]) => c));
  const done = [...doneChips.values()].map(([label, bad]) => chip(esc(label), `done${bad ? ' bad' : ''}`));
  const now = order
    .filter((k) => nowKeys.has(k))
    .map((k) => {
      const ls = live.filter((c) => stageOf(c.role) === k);
      const ms = Math.max(...ls.map((c) => c.elapsedMs ?? 0));
      // 시작 상태 린트가 도는 중이면 그것을(결과 린트는 남은 단계로)
      const name = k === 'lint' && ls.every((c) => c.role === 'lintStart') ? '시작 상태 린트' : ls.some((c) => c.role === 'resolve') ? '충돌 해결' : stageKo(k, r.round, d);
      return chip(`${esc(name)} 중 ${tickC(ms)}`, 'live');
    });
  if (!isCur) return [...done, ...now].join('');
  // 결과 린트가 끝났거나 도는 중이어야 린트 단계가 지난 것이다(시작 상태 린트만으로는 남은 단계)
  const lintGone = doneChips.has('lint') || live.some((c) => c.role === 'lint');
  const seen = new Set([...doneChips.keys(), ...[...nowKeys].filter((k) => k !== 'lint' || lintGone)]);
  const todo = [];
  for (const p of r.planned ? ['work', 'check', 'rev', 'med'] : (r.pending || []).map(stageOf)) if (!seen.has(p) && !todo.includes(p)) todo.push(p);
  if (d.task?.lint && !seen.has('lint') && !todo.includes('lint')) todo.push('lint');
  return [...done, ...now, ...todo.map((k) => chip(esc(stageKo(k, r.round, d)), 'todo'))].join('');
}

/**
 * 계획 단계 칩(계획 단계가 있는 작업만): 계획 호출(끝남·지금·남음) → 승인(끝남·대기·남음).
 * 계획 단계가 없으면 ''
 */
function planChips(d) {
  const p = d.plan;
  if (!p) return '';
  const live = liveCalls(d).filter((c) => c.role === 'plan');
  const calls = d.calls.filter((c) => c.role === 'plan');
  let first;
  if (live.length) first = chip(`계획 중 ${tickC(Math.max(...live.map((c) => c.elapsedMs ?? 0)))}`, 'live');
  else if (p.result) {
    const c = calls.find((x) => x.n === p.call);
    first = chip(esc(`계획${c?.ms != null ? ` ${koDur(c.ms)}` : ''}`), 'done');
  } else if (calls.length) first = chip(esc(`계획 ${CALL_KO[calls.at(-1).status] || calls.at(-1).status}`), 'done bad');
  else first = chip('계획', 'todo');
  const second = p.approvedAt ? chip('승인', 'done') : d.status === 'PLANNED' ? chip('승인 대기', 'live') : chip('승인', 'todo');
  return `<span class="rg"><span class="r">계획</span>${first}${second}</span>`;
}

/** 단계 띠(진행 중·계획 승인 대기): 제목 아래 한 줄. 계획 단계(있으면), 끝난 회차마다 단계 칩, 이번 회차는 끝난·지금·남은 단계. 좁으면 줄바꿈 */
export function stageStrip(d) {
  if (d.status !== 'RUNNING' && d.status !== 'PLANNED') return '';
  const real = d.rounds.filter((r) => !r.planned);
  const cur = real.find((r) => r.current) || d.rounds.find((r) => r.planned);
  const shown = [...real.filter((r) => r !== cur), ...(cur ? [cur] : [])];
  const plan = planChips(d);
  const teams = teamStageChips(d);
  const groups = [...(plan ? [plan] : []), ...(teams ? [teams] : []), ...shown.map((r) => `<span class="rg"><span class="r">${esc(roundLabel(d, r.round))}</span>${roundChips(d, r, r === cur)}</span>`)];
  return `<div class="strip" aria-label="진행 단계">${groups.join('<span class="sep"></span>')}</div>`;
}

const TEAM_TONE = { READY: 'ok', LIMIT: 'bad', BLOCKED: 'bad', RUNNING: 'run', ABORTED: 'none', WAIT: 'none' };
/** 팀 단계 칩(팀 작업만): 팀마다 '이름 지금 단계'(도는 중) 또는 '이름 통합 준비됨'(끝남). 팀이 없으면 '' */
function teamStageChips(d) {
  if (!d.teams?.length) return '';
  const chips = d.teams.map((t) => {
    if (t.status === 'RUNNING') return chip(`${esc(t.name)} ${esc(t.calls?.length ? t.stage : t.now)}${t.elapsedMs != null ? ` ${tickC(t.elapsedMs)}` : ''}`, 'live');
    return chip(esc(`${t.name} ${t.statusText}`), t.status === 'BLOCKED' || t.status === 'LIMIT' ? 'done bad' : t.status === 'READY' ? 'done' : 'todo');
  });
  return `<span class="rg"><span class="r">팀 단계</span>${chips.join('')}</span>`;
}

/**
 * 팀 카드(팀 작업만): 팀마다 이름 · 상태 · 회차와 단계 · 지금 하는 일(진행 요약이 있으면 요약) · 맡은 조건 충족 수 · 비용 · 막힌 사유를 나란히.
 * 팀이 없으면 ''
 */
export function teamCards(d) {
  if (!d.teams?.length) return '';
  const card = (t) => {
    const tone = TEAM_TONE[t.status] || 'none';
    const where = t.status === 'RUNNING' && t.calls?.length ? `${t.stage} 중` : t.round ? `${t.round}회차` : '시작 전';
    const blocked = t.blocked ? `<div class="tblock small">${tag(t.blocked.label || '막힘', 'bad')} ${esc(cut(t.blocked.reason, 200))}</div>` : '';
    return `<section class="teamcard ${tone}" data-team="${esc(t.name)}" aria-label="팀 ${esc(t.name)}"><div class="th"><b>팀 ${esc(t.name)}</b>${tag(t.statusText, tone)}<span class="push"></span><span class="small sub">${esc(money(t.usd))}</span></div>
<div class="small">${esc(where)}${t.status === 'RUNNING' && t.elapsedMs != null ? ` ${tickC(t.elapsedMs)}` : ''}</div>${t.summary ? `<div class="tnow" title="${esc(t.summary)}">${esc(t.summary)}</div>` : ''}
<div class="small sub">조건 충족 ${t.met} / ${t.total} · ${esc(t.conditions.join(' '))}</div>${blocked}</section>`;
  };
  const m = d.merge;
  const merged = m ? `<div class="small sub mergeline">합치기 ${callLink(m.call, `호출 #${m.call}`)} · ${m.conflicts.length ? `충돌 ${m.conflicts.length}파일 (${esc(m.conflicts.map((x) => x.path).join(', '))})${m.resolve ? ` → 충돌 해결 ${callLink(m.resolve, `호출 #${m.resolve}`)}` : ''}` : '충돌 없음'} → 전체 검증</div>` : '';
  return `<div class="teams" aria-label="팀 ${d.teams.length}개">${d.teams.map(card).join('')}</div>${merged}`;
}

// id 바로 뒤에 붙는 한국어 조사(F1을·F1과·F1에서·R2-3-1의): id와 함께 걷어낸다. 긴 것부터
const ID_JOSA = ['에서', '에게', '으로', '부터', '까지', '처럼', '보다', '이나', '이랑', '하고', '을', '를', '이', '가', '은', '는', '의', '과', '와', '에', '로', '도', '만', '나', '랑'];
// 단어 경계: 경로·파일 이름 안(src/F1.js)이나 다른 낱말에 붙은 것(F12key, F1이동)은 id가 아니다
const ID_WORD = (alt) => `(?<![\\p{L}\\p{N}_.-])(?:${alt})(?:${ID_JOSA.join('|')})?(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`;
/**
 * 표시용 문장에서 수정 항목 id(F1)·지적 id(R2-3-1)를 걷어낸다: 이 작업의 id와 같은 모양의 id, 바로 붙은 조사(을·과·에서·의 …),
 * 거기 붙은 구분자(: · , /)와 빈 괄호·남는 공백까지. 조건 id(C3)와 설명은 그대로. 펼친 상세는 원문을 쓴다
 */
export function dropIds(s, ids = []) {
  const known = ids.filter(Boolean).map((x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const SEP = '[:·,，/]';
  return String(s ?? '')
    .replace(new RegExp(`${ID_WORD(['F\\d+', 'R\\d+-\\d+-\\d+', ...known].join('|'))}(?:\\s*${SEP})?`, 'gu'), '')
    .replace(new RegExp(`[(\\[]\\s*(?:${SEP}\\s*)*[)\\]]`, 'g'), '') // 비어 버린 괄호
    .replace(new RegExp(`(${SEP})(?:\\s*${SEP})+`, 'g'), '$1') // 겹친 구분자
    .replace(new RegExp(`^[\\s:·,，/—–-]+|[\\s:·,，/—–-]+$`, 'g'), '') // 앞뒤에 남은 구분자
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.)\]])/g, '$1')
    .trim();
}

/** 검사 관문에 걸린 것: 중재는 고칠 것을 남기지 않았지만 지난 회차 검사가 실패 */
const CHECK_FAIL = (c) => `실패한 검사 (exit ${c.exit})`;
const checkBullet = (c) => (c ? `<li><div class="bi"><span class="pre">검사</span><span>${callLink(c.call, CHECK_FAIL(c))}</span></div></li>` : '');

/** 이번 수정 대상 한 줄: 'C3 옵션에 붙은 경로를 … · 검증2가 찾은 문제 1건'. 수정 항목 id(F1)·지적 id는 쓰지 않는다 */
export function fixTarget(d, round) {
  const r = d.rounds.find((x) => x.round === round);
  const fixes = r?.aimed?.fixes || [];
  const lint = r?.aimed?.lint || [];
  const check = r?.aimed?.check;
  if (!fixes.length && !lint.length && !check) return '';
  const parts = [];
  if (fixes.length) {
    const f = fixes[0];
    const known = [...fixes.flatMap((x) => [x.id, ...(x.findings || [])]), ...d.findings.map((x) => x.id)];
    parts.push(`${f.condition ? `<b>${esc(f.condition)}</b> ` : ''}${esc(cut(dropIds(f.say?.brief ?? f.brief ?? '', known), 80))}${fixes.length > 1 ? ` <span class="sub">외 ${fixes.length - 1}건</span>` : ''}`);
    const ids = fixes.flatMap((x) => x.findings || []);
    const who = uniq(ids.map((id) => d.findings.find((x) => x.id === id)?.source).filter(Boolean)).sort().map((k) => ROLE_KO[k]);
    if (ids.length) parts.push(`<span class="sub">${esc(who.length ? `${who.join('·')}${who.at(-1) === '검증2' ? '가' : '이'} 찾은 문제 ${ids.length}건` : `지적 ${ids.length}건`)}</span>`);
  }
  if (check) parts.push(`${esc(CHECK_FAIL(check))}`);
  if (lint.length) parts.push(`<span class="sub">린트 새 위반 ${lint.length}건</span>`);
  return `<div class="what">${parts.join(' <span class="sub">·</span> ')}</div>`;
}

const KIND_KO = { search: '검색', read: '읽기', edit: '수정', run: '실행', memo: '메모', tool: '도구', err: '오류' };
/** 어두운 칸의 활동 줄: 시각 · 종류 · 대상. 실패한 명령 아래에 ✗ 결과 한 줄. 실행 중 명령은 끝에 커서 */
function feedLines(feed) {
  return feed
    .map((x) => {
      const cur = x.kind === 'run' && x.state === 'run';
      const row = `<div class="ln k-${esc(x.kind)}${cur ? ' cur' : ''}"><span class="t">${x.t ? esc(clock(x.t)) : ''}</span><span class="k">${esc(KIND_KO[x.kind] || x.kind)}</span><span class="x" title="${esc(x.target)}">${esc(x.target)}</span></div>`;
      return x.fail ? `${row}<div class="res bad" title="${esc(x.fail)}">✗ ${esc(x.fail)}</div>` : row;
    })
    .join('');
}
const COUNT_KO = [['read', '읽기'], ['search', '검색'], ['edit', '수정'], ['run', '실행']];

/** 진행 요약의 지금까지 한 일: 최근이 위 — 받은 시간순을 뒤집는다 (날짜 없는 HH:MM으로 정렬하면 자정을 넘긴 순서가 틀린다) */
const recentFirst = (done) => [...(done || [])].reverse();

/**
 * 진행 요약 칸: 지금 하는 일(큰 글자) · 사정 · 지금까지 한 일(최근이 위). 원래 기록(메모·활동 줄)은 '원래 기록 보기'로 접는다(data-key raw:<호출 번호> — 펼친 상태는 다시 그려도 남는다)
 */
function summaryBlock(c, raw, open) {
  const s = c.summary;
  const done = recentFirst(s.done)
    .map((x) => `<li><span class="t">${esc(x.at)}</span><b>${esc(x.title)}</b> <span>${esc(x.text)}</span></li>`)
    .join('');
  const key = `raw:${c.n}`;
  return `<div class="sumbox"><div class="snow">${esc(s.now)}</div>${s.why ? `<div class="swhy">${esc(s.why)}</div>` : ''}${done ? `<ol class="sdone" aria-label="지금까지 한 일">${done}</ol>` : ''}</div><details class="raw" data-key="${esc(key)}"${openAttr(open, key)}><summary class="small sub">원래 기록 보기</summary>${raw || '<div class="wait">활동 없음</div>'}</details>`;
}

/** 지금 칸 하나: 실행 중인 호출 하나 */
function callBox(d, c, abort, open) {
  const row = d.calls.find((x) => x.n === c.n) || {};
  const a = c.activity || {};
  const shell = a.shell ?? row.kind === 'shell';
  const meta = shell ? '' : [modelName(row.model), row.effort].filter(Boolean).join(' · ');
  const stop = abort ? `<button type="button" class="quiet" data-act="action" data-op="abort" data-n="${c.n}">${esc(abort.label)}</button>` : '';
  const head = `<div class="ch"><span class="who">${row.team ? `팀 ${esc(row.team)} · ` : ''}${esc(DOING_KO[c.role] || `${ROLE_KO[c.role] || c.role} 중`)}</span>${tickC(c.elapsedMs)}${meta ? `<span class="sub">${esc(meta)}</span>` : ''}<span class="push"></span>${stop}</div>`;
  const full = `<a href="#" data-act="log">전체 로그 ▸</a>`;
  const idle = a.idleMs == null || !Number.isFinite(a.idleMs) ? '' : a.idleMs < 1000 ? '방금' : `${ago(a.idleMs)}에`;
  if (shell) {
    const cmd = c.role === 'check' ? d.task?.check : d.task?.lint;
    const prev = d.calls.filter((x) => x.role === c.role && x.round < (row.round ?? Infinity) && x.status === 'ok' && x.ms != null).at(-1);
    const what = `<div class="what cmd"><span class="m" title="${esc(cmd ?? '')}">▶ ${esc(cmd ?? '')}</span>${prev ? `<span class="sub">· 지난번 ${esc(koDur(prev.ms, { exact: true }))}</span>` : ''}</div>`;
    const out = a.started && a.steps?.length ? a.steps.map((x) => `<div class="ln out" title="${esc(x.text)}">${esc(x.text)}</div>`).join('') : '<div class="ln wait">출력 기다리는 중</div>';
    return `<section class="callbox" aria-label="지금 ${esc(ROLE_KO[c.role] || c.role)}">${head}${what}<div class="feed">${out}</div><div class="foot">${idle ? `<span>${esc(idle)} 마지막 활동</span>` : ''}<span class="push"></span>${full}</div></section>`;
  }
  const what = c.role === 'fix' ? fixTarget(d, row.round) : c.role === 'med' ? medTarget(d, row.round) : '';
  if (!a.started && !c.summary?.now) return `<section class="callbox" aria-label="지금 ${esc(ROLE_KO[c.role] || c.role)}">${head}${what}<div class="wait">첫 활동 기다리는 중</div><div class="foot"><span class="push"></span>${full}</div></section>`;
  // 마지막 메모: 원문 그대로 한 줄(줄바꿈만 공백으로, 연속 공백·경로 보존). 넘치는 너비는 화면에서 말줄임, 전체는 호버
  const memo = String(a.memo?.text ?? '');
  const say = memo.trim() ? `<div class="say" title="${esc(memo)}">${a.memo.t ? `<span class="t">${esc(clock(a.memo.t))}</span>` : ''}“${esc(memo.replace(/\r?\n/g, ' '))}”</div>` : '';
  const feed = a.feed?.length ? `<div class="feed">${feedLines(a.feed)}</div>` : '';
  const counts = a.counts ? COUNT_KO.map(([k, l]) => `${l} ${a.counts[k] ?? 0}`).join(' · ') : '';
  // 진행 요약이 있으면 요약을 보이고 원래 기록은 접는다. 요약 시각과 마지막 활동 시각을 함께 보여 요약 뒤의 새 활동을 알 수 있게
  if (c.summary?.now) {
    const at = c.summary.at ? `<span>요약 ${esc(clock(c.summary.at).slice(0, 5))}</span>` : '';
    // 요약 입력이 정해진 뒤 새 활동이 있으면 마지막 활동 시각과 함께 알린다
    const last = a.lastAt ? clock(a.lastAt) : '';
    const fresh = c.afterSummary ? `<span class="snew">요약 이후 새 활동${last ? ` · ${esc(last)}` : ''}</span>` : '';
    return `<section class="callbox" aria-label="지금 ${esc(ROLE_KO[c.role] || c.role)}">${head}${what}${summaryBlock(c, `${say}${feed}`, open)}<div class="foot">${at}${fresh}${idle ? `<span>${esc(idle)} 마지막 활동</span>` : ''}${counts ? `<span>${esc(counts)}</span>` : ''}<span class="push"></span>${full}</div></section>`;
  }
  return `<section class="callbox" aria-label="지금 ${esc(ROLE_KO[c.role] || c.role)}">${head}${what}${say}${feed}<div class="foot">${idle ? `<span>${esc(idle)} 마지막 활동</span>` : ''}${counts ? `<span>${esc(counts)}</span>` : ''}<span class="push"></span>${full}</div></section>`;
}

/** 중재 칸의 대상 한 줄: '검증 둘이 낸 지적 n건' */
function medTarget(d, round) {
  const n = d.findings.filter((f) => f.round === round).length;
  return `<div class="what">${n ? `검증이 낸 지적 ${n}건 판정` : '지적 없음'}</div>`;
}

/** 모델 이름: claude-opus-5-5 → Opus 5.5, 그 밖은 그대로 */
export function modelName(m) {
  const x = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(String(m ?? ''));
  return x ? `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}` : (m ?? '');
}

/** 지금 칸(진행 중): 실행 중인 호출마다 칸 하나. 검증1·2가 함께 돌면 칸 둘(넓으면 좌우, 좁으면 위아래) */
export function nowCalls(d, { open } = {}) {
  const calls = liveCalls(d);
  const abort = d.headline.actions.find((a) => a.op === 'abort');
  if (!calls.length) {
    const stop = abort ? `<button type="button" class="quiet" data-act="action" data-op="abort">${esc(abort.label)}</button>` : '';
    return `<section class="callbox" aria-label="지금"><div class="ch"><span class="who">다음 호출 준비 중</span><span class="push"></span>${stop}</div></section>`;
  }
  return `<div class="calls${calls.length > 1 ? ' two' : ''}" aria-label="지금">${calls.map((c) => callBox(d, c, abort, open)).join('')}</div>`;
}

/** 지적 한 줄(진행 중): '지적 3건 · 고치는 중 1 · 해결 2'. 펼치면 지적 목록 */
const FIND_ORDER = ['고치는 중', '수정 대기', '확인 대기', '중재 전', '해결 안 됨', '보류', '기록만', '해결'];
export function findingsLine(d, { open } = {}) {
  const fs = d.findings || [];
  if (!fs.length) return '<div class="fline">지적 없음</div>';
  // 이번 회차가 고치는 지적: 수정 호출이 반환하기 전까지는 고치는 중 (그 뒤는 확인 대기)
  const cur = d.rounds.find((r) => r.current);
  const fixed = !!cur?.steps.some((x) => WORKR(x.role) && x.status === 'ok');
  const label = (f) => {
    if (f.fix && f.fix.round === cur?.round && (f.now === 'open' || f.now === 'checking')) return fixed ? '확인 대기' : '고치는 중';
    return f.now === 'open' ? '수정 대기' : f.now === 'resolved' ? '해결' : f.nowLabel;
  };
  const n = new Map();
  for (const f of fs) n.set(label(f), (n.get(label(f)) || 0) + 1);
  const parts = [...n].sort(([a], [b]) => (FIND_ORDER.indexOf(a) + 99) % 99 - (FIND_ORDER.indexOf(b) + 99) % 99).map(([l, k]) => `${l} ${k}`);
  return fold('run:findings', open, `지적 ${fs.length}건 <span class="sub">· ${esc(parts.join(' · '))}</span>`, findingList(d, { open }), true);
}

/** 지난 회차 한 줄(진행 중): '지난 회차 · 1회차 9분 · 2회차 9분'. 펼치면 회차 목록 */
export function roundsLine(d, { open } = {}) {
  const past = d.rounds.filter((r) => !r.planned && !r.current);
  const sum = past.length ? `지난 회차 <span class="sub">· ${esc(past.map((r) => `${r.round}회차${r.ms != null ? ` ${koDur(r.ms)}` : ''}`).join(' · '))}</span>` : '지난 회차 <span class="sub">· 없음</span>';
  return fold('run:rounds', open, sum, roundList(d, { open }), true);
}

const NAME_MAX = 30; // 조건 짧은 이름 최대 글자 수 (src/taskfile.js NAME_MAX)
/**
 * 조건 목록 한 줄의 이름 { text, short }: 작업 파일의 name이 있으면 그것, 없으면 문장의 첫 ':'·'('·마침표(뒤가 공백·끝) 앞 부분이
 * NAME_MAX자 이내면 그것(short), 그런 기호가 없는 NAME_MAX자 이내 문장은 문장 그대로(short),
 * 아니면 문장 전체(short=false: 화면이 두 줄까지 보이고 말줄임)
 */
export function condName(c) {
  const name = String(c?.name ?? '').replace(/\s+/g, ' ').trim();
  if (name) return { text: name, short: true };
  const t = String(c?.text ?? '').replace(/\s+/g, ' ').trim();
  const m = /[:：(（。]|\.(?=\s|$)/.exec(t);
  const head = m ? t.slice(0, m.index).trim() : t;
  if (head && [...head].length <= NAME_MAX) return { text: head, short: true };
  return { text: t, short: false };
}
/**
 * 조건 목록 한 줄의 이름 칸: 짧은 이름(한 줄) 또는 두 줄 말줄임. 전체 문장은 호버(title)와 누르면 펼침.
 * 이름이 문장과 같으면(짧은 문장·명시 이름이 같음) 펼침 본문 없이 이름 줄 자체가 펼치면 줄바꿈으로 다 보인다
 */
function condCell(c, open) {
  const n = condName(c);
  const full = String(c.text ?? '');
  const key = `cname:${c.id}`;
  const same = n.text === full.replace(/\s+/g, ' ').trim();
  const body = n.short && !same ? `<div class="full">${esc(full)}</div>` : ''; // 두 줄 칸·같은 문장은 펼치면 이름 줄의 말줄임이 풀린다
  return `<details class="cx" data-key="${esc(key)}"${openAttr(open, key)}><summary class="tx${n.short ? '' : ' two'}" title="${esc(full)}">${esc(n.text)}</summary>${body}</details>`;
}

/** 조건 요약의 기준: 직전에 끝난 회차 (없으면 null) */
const basisRound = (d) => d.rounds.filter((r) => !r.planned && r.state === 'done').at(-1)?.round ?? null;
const V_KO = { met: ['충족', 'ok'], unmet: ['미충족', 'bad'] };

/** 오른쪽 열(진행 중): 조건 요약 · 조건마다 한 줄 · 하실 일 · 바뀐 파일 · 작업 정보 */
function runAside(d, { open } = {}) {
  const basis = basisRound(d);
  const cur = d.rounds.find((r) => r.current) || d.rounds.find((r) => r.planned);
  // 이번 회차가 고치는 조건: 수정 항목의 직접 조건과, 그 항목에 연결된 지적의 조건 (중복 없이)
  const fixes = cur?.aimed?.kind === 'fix' ? cur.aimed.fixes || [] : [];
  const fixing = new Set(
    cur?.aimed?.kind === 'fix'
      ? [...(cur.aimed.conditions || []), ...fixes.map((f) => f.condition), ...fixes.flatMap((f) => f.findings || []).map((id) => d.findings.find((x) => x.id === id)?.condition)].filter(Boolean)
      : [],
  );
  const rows = d.conditions.map((c) => {
    const at = basis != null ? c.rounds.find((x) => x.round === basis) : null;
    const [label, tone] = fixing.has(c.id) ? ['고치는 중', 'run'] : at ? V_KO[at.status] || ['판정 전', 'wait'] : ['판정 전', 'wait'];
    return { id: c.id, name: c.name, text: c.text, label, tone, met: at?.status === 'met', team: c.team ?? null };
  });
  const total = rows.length;
  const met = rows.filter((r) => r.met).length;
  const n = cur?.round ?? d.round;
  const head =
    basis != null
      ? `<div><span class="bignum">${met}</span><span class="sub"> / ${total} 충족 (${basis}회차 기준)</span></div><div class="note">${n}회차 검증이 끝나면 다시 판정합니다</div>`
      : `<div><span class="bignum">0</span><span class="sub"> / ${total} · 첫 판정 전</span></div><div class="note">${n}회차 검증이 끝나면 판정합니다</div>`;
  // 줄마다 번호 · 짧은 이름(전체 문장은 호버·펼침) · 상태(오른쪽). 진행 요약의 조건 한 줄이 있으면 이름 아래 흐린 글씨로 (판정 칸은 그대로 앱의 판정)
  const notes = d.condNotes?.items || {};
  const note = (id) => (notes[id] ? `<div class="cnote small" title="${esc(notes[id])}">${esc(notes[id])}</div>` : '');
  const list = rows.map((r) => `<li><span class="id"${r.team ? ` title="팀 ${esc(r.team)}"` : ''}>${esc(r.id)}</span>${condCell(r, open)}<span class="v ${r.tone}">${esc(r.label)}</span>${note(r.id)}</li>`).join('');
  const hint = Object.keys(notes).length ? '<div class="cnote-hint small sub">조건 아래 흐린 줄은 작업 기록을 정리한 요약이며 판정이 아닙니다</div>' : '';
  // 진행 중에는 보류 지적이 있어도 지금 할 일은 없다: 보류 판단은 작업이 끝난 화면(결정 안내)에서 한다
  const decide = '<div class="decide"><b>지금은 하실 일 없음</b><div class="note">작업이 끝나면 결과를 가져올지 정하시면 됩니다.</div></div>';
  const ch = d.changes;
  const files = ch.files.length
    ? `<section><h2>바뀐 파일 ${ch.files.length}개 <span class="small sub"><span class="add">+${ch.add}</span> <span class="del">−${ch.del}</span></span></h2><div class="files m">${fileRows({ files: ch.files.map((f) => ({ ...f, conditions: [] })) })}</div><div class="small"><a href="#" data-act="diff-all">전체 diff 보기</a></div></section>`
    : '<section><h2>바뀐 파일 없음</h2></section>';
  return `<section class="csum" aria-label="완료 조건"><h2>완료 조건</h2>${head}<ul class="clist">${list}</ul>${hint}</section>
${decide}
${files}
${infoFold(d, { open })}`;
}

// ───────────── diff ─────────────
export function diffHtml(patch) {
  return String(patch || '')
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => {
      if (l.startsWith('+') && !l.startsWith('+++')) return `<span class="add">${esc(l)}</span>`;
      if (l.startsWith('-') && !l.startsWith('---')) return `<span class="del">${esc(l)}</span>`;
      if (l.startsWith('@@')) return `<span class="hunk">${esc(l)}</span>`;
      return esc(l);
    })
    .join('\n');
}

// ───────────── 완료 조건 표 ─────────────
/** 펼친 줄의 역할별 판정 한 칸. 색은 충족·미충족만 */
function judgeCell(d, row, role) {
  const v = row.cur?.judges?.[role];
  if (v == null) return tag(d.status === 'RUNNING' && d.running.includes(role) ? (role === 'check' ? '실행 중' : '판정 중') : '대기', 'none');
  return tag(...judgeLabel(role, v));
}

/** 펼친 줄 맨 위: 역할별 판정과 증거 n/m (줄에서 옮겨 옴) */
function judgesLine(d, row) {
  const roles = row.verify === 'check' ? ['check'] : ['check', 'rev1', 'rev2'];
  const cells = roles.map((r) => `${esc(ROLE_KO[r])} ${judgeCell(d, row, r)}`);
  return `<div class="judges small">${cells.join(' · ')} · <span class="sub">증거 ${row.now.have}/${row.now.need}</span></div>`;
}

function story(d, row, { open }) {
  const nth = {}; // 키는 호출 안의 순번: 다른 호출의 항목이 늘어도 바뀌지 않는다
  const items = row.story
    .map((x) => {
      const i = (nth[x.call] = (nth[x.call] ?? -1) + 1);
      return `<li class="${x.tone}"><div class="w">${x.at ? `${esc(clock(x.at))} · ` : ''}${x.round}회차 · ${callLink(x.call, `호출 #${x.call}`)}</div>${more(x, `story:${row.id}:${x.call}:${i}`, open)}</li>`;
    })
    .join('');
  const files = row.files.length
    ? row.files.map((f) => `<div class="m wrap"><a href="#" data-act="file" data-path="${esc(f)}">${esc(f)}</a></div>`).join('')
    : '<div class="small sub">이 조건에 연결된 변경 파일 없음</div>';
  return `<div class="story">${judgesLine(d, row)}<div class="ctext">${esc(row.text)}</div><ol class="tl">${items || '<li class="none">아직 기록 없음</li>'}</ol><div>${files}</div></div>`;
}

/** 조건마다 한 줄: 번호 · 조건 문장 · 그 회차 지적 수(0이면 비움) · 판정. 역할별 판정과 증거는 펼친 줄에. 검사 결과는 표 머리에 한 번 */
export function conditionTable(d, { open } = {}) {
  const rows = d.conditions;
  const curRound = rows[0]?.cur?.round;
  const body = rows
    .map((row) => {
      const key = `cond:${row.id}`;
      return `<details class="cond" data-key="${esc(key)}"${openAttr(open, key)}><summary class="row">
<div class="id">${esc(row.id)}</div><div class="title" title="${esc(row.text)}">${row.team ? `<span class="small sub">팀 ${esc(row.team)}</span> ` : ''}${esc(row.text)}</div>
<div class="fc small sub">${row.findingCount ? `지적 ${row.findingCount}` : ''}</div><div class="st">${tag(...(SHOWN[row.shown] || [row.shown, 'none']))}</div>
</summary>${story(d, row, { open })}</details>`;
    })
    .join('');
  const ch = d.checkHead;
  return `<section class="block" aria-label="완료 조건"><div class="h2row"><h2>완료 조건</h2>${curRound ? `<span class="small sub">${curRound}회차 기준</span>` : ''}${ch ? `<span class="small">${tag(ch.text, ch.tone)}</span>` : ''}</div>
${scroll(`<div class="ct">
<div class="row hd"><div>#</div><div>조건</div><div>지적</div><div>판정</div></div>
${body}
</div>`)}</section>`;
}

// ───────────── 회차 ─────────────
function countText(map) {
  const vs = Object.values(map || {});
  const n = (s) => vs.filter((v) => v === s).length;
  return [['충족', n('met')], ['확인 중', n('checking')], ['미충족', n('unmet')]]
    .filter(([, k]) => k)
    .map(([l, k]) => `${l} ${k}`)
    .join(' · ');
}
const OUTCOME = { READY: ['통합 준비됨', 'ok'], LIMIT: ['한도 도달', 'bad'], next: ['다음 회차로', 'none'] };

/** 한 줄 요약의 단계: "구현 → 검사 통과 → 검증 2 → 중재: 수정 2건". 다시 부른 호출은 마지막 것만 */
function stepLine(r) {
  const last = Object.fromEntries(r.steps.map((s) => [s.role, s]));
  const say = (k, ok) => `${ROLE_KO[k]}${last[k].status === 'ok' ? ok : ` ${CALL_KO[last[k].status] || last[k].status}`}`;
  const revs = ['rev1', 'rev2'].filter((k) => last[k]);
  return [
    last.impl && say('impl', ''),
    last.fix && say('fix', ''),
    last.check && say('check', ` ${last.check.brief}`),
    revs.length && (revs.length === 2 && revs.every((k) => last[k].status === 'ok') ? '검증 2' : revs.map((k) => say(k, ' 완료')).join(', ')),
    last.med && say('med', `: 수정 ${r.result.fixes ?? 0}건`),
    last.lint && say('lint', ` ${last.lint.brief}`),
  ]
    .filter(Boolean)
    .join(' → ');
}

const stepName = (s) => `${ROLE_KO[s.role] || s.role}${s.attempt > 1 ? `(재${s.attempt})` : ''}`;
const fixName = (f) => `${f.id}${f.condition ? ` → ${f.condition}` : ''}`;
const changeText = (r) => (r.result.changes || []).filter((c) => c.from).map((c) => `${c.id} ${COND[c.from]?.[0] || c.from}→${COND[c.to]?.[0] || c.to}`).join(', ');
const newFindingText = (r) => `새 지적 ${r.result.newFindings} (차단 ${r.result.blocking})${r.result.fixes != null ? ` · 수정 ${r.result.fixes}건` : ''}`;
/** 회차의 끝 [글자, 색] */
function outcomeOf(d, r) {
  if (r.result.outcome) return OUTCOME[r.result.outcome] || [r.result.outcome, 'none'];
  return { running: ['진행 중', 'run'], blocked: [`막힘 · ${d.blocked?.label || '사유 미상'}`, 'bad'], aborted: ['중단됨', 'none'] }[r.state] || [d.statusText, 'none'];
}

/** 회차 칸을 펼치면 보이는 내용을 글로 (요약은 원문으로 바꿔): 메뉴의 "원문 복사" */
export function roundText(d, r) {
  const full = (say) => say.full.trim() || say.brief;
  const steps = r.steps
    .map((s) => [stepName(s), s.status === 'running' ? '진행 중' : s.brief, s.ms != null && dur(s.ms)].filter(Boolean).join(' '))
    .concat(r.pending.map((p) => `${ROLE_KO[p] || p} 대기`));
  const changes = changeText(r);
  return [
    ['풀려던 것', r.aimed.kind === 'impl' ? '완료 조건 전체 (첫 구현)' : [...r.aimed.fixes.map((f) => `${fixName(f)} ${full(f.say)}`), ...(r.aimed.check ? [CHECK_FAIL(r.aimed.check)] : []), ...(r.aimed.lint || []).map((l) => `린트 새 위반 ${l}`)].join('\n')],
    ['한 일', r.work && full(r.work)],
    ['중재', r.med && full(r.med)],
    ['단계', steps.join(' → ')],
    ['결과', [countText(r.result.conditions), outcomeOf(d, r)[0], changes && `변화: ${changes}`, newFindingText(r)].filter(Boolean).join(' · ')],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

/** 회차마다 한 줄. 펼치면 풀려던 것·한 일·중재·단계·결과 */
export function roundList(d, { open } = {}) {
  const rows = d.rounds
    .filter((r) => !r.planned)
    .map((r) => {
      const key = `round:${r.round}`;
      const aimed =
        r.aimed.kind === 'impl'
          ? '완료 조건 전체 (첫 구현)'
          : `<ul class="plain">${r.aimed.fixes.map((f) => bullet(f.say, `${key}:${f.id}`, open, { pre: esc(fixName(f)) })).join('')}${checkBullet(r.aimed.check)}${lintBullets(r.aimed.lint, `${key}:lint`, open)}</ul>`;
      const steps = r.steps
        .map((s) => `<span>${callLink(s.n, stepName(s))} ${s.status === 'running' ? tag('진행 중', 'run') : esc(s.brief)}${s.ms != null ? ` <span class="sub">${esc(dur(s.ms))}</span>` : ''}</span>`)
        .concat(r.pending.map((p) => `<span class="sub">${esc(ROLE_KO[p] || p)} 대기</span>`))
        .join('');
      const changes = changeText(r);
      const outcome = tag(...outcomeOf(d, r));
      const result = `${esc(countText(r.result.conditions))} · ${outcome}
<div class="small sub">${changes ? `변화: ${esc(changes)}<br>` : ''}${esc(newFindingText(r))}</div>`;
      // 한 줄: 회차 · 시간 · 단계 · 비용 (다음 회차로 이어진 것 말고는 끝도)
      const line = [`${r.round}회차`, r.current ? tag('진행 중', 'run') : esc(dur(r.ms)), esc(stepLine(r)), esc(money(r.usd, r.usdUnknown)), r.current || r.result.outcome === 'next' ? '' : outcome].filter(Boolean).join(' · ');
      const dl = [
        ['풀려던 것', aimed],
        ['한 일', r.work && more(r.work, `${key}:work`, open)],
        ['중재', r.med && more(r.med, `${key}:med`, open)],
        ['단계', `<div class="steps">${steps}</div>`],
        ['결과', result],
      ];
      return `<details class="round${r.current ? ' cur' : ''}" data-key="${key}"${openAttr(open, key)}><summary>${line}</summary><dl class="kv">${dl.filter(([, v]) => v).map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl></details>`;
    })
    .join('');
  return `<section class="block" aria-label="회차"><h2>회차</h2>${rows ? `<div class="rounds">${rows}</div>` : '<div class="small sub">아직 회차 없음</div>'}</section>`;
}

const LINT_SHOWN = 5;
/** 린트 위반 줄 하나: 원문 그대로(앞뒤 공백·탭 포함, 다듬지 않음). 길면 앞부분만 보이고 펼치면 전체 */
function lintRaw(line, key, open) {
  const l = String(line ?? '');
  const shown = cut(l);
  if (shown === l) return `<span class="lintln">${esc(l)}</span>`;
  return `<details class="more" data-key="${esc(key)}"${openAttr(open, key)}><summary class="lintln" title="${esc(l)}">${esc(shown)}</summary><div class="full lintln">${esc(l)}</div></details>`;
}
/** 린트 새 위반 줄들: 한 줄 불릿(원문 그대로, 길면 펼치기) */
const lintBullets = (lines, key, open) =>
  (lines || []).map((l, i) => `<li><div class="bi"><span class="pre">린트 새 위반</span>${lintRaw(l, `${key}:${i}`, open)}</div></li>`).join('');

// ───────────── 남은 것 ─────────────
/** 실제로 해결할 항목만: 판정 대기 조건(한 줄), 수정 대기 지적(수정 항목마다 한 줄), 린트 새 위반. 절차 설명은 상태 상자의 다음 단계에만 */
export function remainingLists(d, { open } = {}) {
  const R = d.remaining;
  const toReady = [];
  // 판정 대기: 아직 판정이 오지 않은 조건과, 두 검증이 갈렸거나 한쪽이 판정 없음이라 중재를 기다리는 조건 (표·상단 집계와 같은 기준)
  const waiting = R.toReady.waiting;
  const split = d.conditions.filter((c) => (c.awaitsMed ?? c.shown === 'split') && !waiting.some((w) => w.id === c.id));
  if (waiting.length || split.length) {
    const ids = new Set([...waiting.map((w) => w.id), ...split.map((c) => c.id)]);
    const who = [...uniq(waiting.flatMap((w) => w.missing)).map((r) => ROLE_KO[r] || r), ...(split.length ? ['중재'] : [])].join('·');
    toReady.push(`<li><div class="bi"><span class="pre">판정 대기</span><span>${esc(d.conditions.filter((c) => ids.has(c.id)).map((c) => c.id).join(' · '))}</span><span class="meta small sub">${esc(who)}</span></div></li>`);
  }
  // 수정 항목마다 한 줄(여러 지적을 묶은 항목도). 이번 회차에서 이미 풀린 지적은 남은 것이 아니다
  const fixes = new Map();
  for (const l of R.toReady.openFixes) {
    if (l.now === 'resolved') continue;
    const id = l.fix?.id ?? l.id;
    fixes.set(id, [...(fixes.get(id) || []), l]);
  }
  // 앞 표시는 '수정 대기'(한도 도달이면 '남은 수정'). 지적 상태가 그와 다를 때(확인 대기·해결 안 됨)만 뒤에 덧붙인다
  const basis = basisOf(d);
  const pre = basis === 'LIMIT' ? '남은 수정' : '수정 대기';
  for (const [id, ls] of fixes) {
    const rows = ls.map((l) => d.findings.find((f) => f.id === l.id) || l);
    const conds = uniq(ls.map((l) => l.condition).filter(Boolean)).join('·');
    const now = uniq(rows.filter((f) => f.now !== 'open').map((f) => f.nowLabel)).map((label) => tag(label, NOW_TONE[rows.find((f) => f.nowLabel === label)?.now] || 'none'));
    const links = rows.map((f) => findingLink(f.id, f.ref || f.id)).join(', ');
    toReady.push(bullet(ls[0].fix?.say ?? ls[0].say, `left:${id}`, open, { pre: esc(pre), meta: [links, esc(conds), ...now].filter(Boolean).join(' · ') }));
  }
  // 린트 새 위반: 지금 채택된 중재 회차의 린트 결과 줄마다 원문 (READY·READY에서 가져온 DONE이면 서버가 비워 보낸다). 많으면 앞 몇 줄만, 나머지는 접힌 칸
  toReady.push(checkBullet(R.toReady.check));
  const lintLeft = (R.toReady.lint || []).map((x) => x.line);
  toReady.push(lintBullets(lintLeft.slice(0, LINT_SHOWN), 'left:lint', open));
  if (lintLeft.length > LINT_SHOWN) {
    toReady.push(`<li>${fold('left:lint:all', open, `린트 새 위반 전체 ${lintLeft.length}줄`, `<ul class="plain">${lintBullets(lintLeft, 'left:lint:all', open)}</ul>`)}</li>`);
  }
  // 기록·보류·중재 전 비차단 지적은 여기 싣지 않는다: 지적 전체 목록에 남고, 사용자 판단이 필요한 보류는 상태 상자의 결정 안내에
  return `<section class="block" aria-label="남은 것"><h2>남은 것</h2>
<ul class="plain">${toReady.join('') || `<li class="sub">${basis === 'READY' ? '없음 — 통합 준비됨' : '없음'}</li>`}</ul></section>`;
}

/** 결정 안내: 중재가 보류(사용자 판단)로 넘긴 지적. 없으면 '' */
export function holdLine(d) {
  if (d.status === 'DONE' || d.status === 'ABORTED') return '';
  const held = (d.findings || []).filter((f) => f.now === 'held');
  if (!held.length) return '';
  const mixed = uniq(held.map((f) => f.round)).length > 1;
  const links = held.map((f) => findingLink(f.id, mixed ? f.refRound : f.ref)).join(', ');
  return `<div class="kv2 small hold"><span class="k">결정할 것</span><span>보류(사용자 판단) ${held.length}건 · ${links}</span></div>`;
}

// ───────────── 지적 ─────────────
/** 그 회차에 아직 판정 중인 검증: ' — 검증1 판정 중' */
function waitingRevs(d, r) {
  const run = d.calls.filter((c) => c.round === r && c.status === 'running' && (c.role === 'rev1' || c.role === 'rev2')).map((c) => ROLE_KO[c.role]);
  return run.length ? ` — ${run.join('·')} 판정 중` : '';
}

/** 마지막으로 검증이 돌아온 회차 (없으면 null) */
function reviewedRound(d) {
  const r = d.rounds.filter((x) => !x.planned && x.steps.some((s) => (s.role === 'rev1' || s.role === 'rev2') && s.status === 'ok')).at(-1);
  return r ? r.round : null;
}

/**
 * 마지막 회차 지적을 먼저 불릿으로(앞에 차단/비차단, 링크는 '검증2 · 3번'), 모두 같은 상태면 그 상태는 제목에 한 번.
 * 지난 회차 것까지 전체 표는 접힌 칸(회차가 섞이면 출처에 회차도). 원래 id는 상세 패널에.
 */
export function findingList(d, { open } = {}) {
  const fs = d.findings;
  if (!fs.length) return '<section class="block" aria-label="지적"><div class="h2row"><h2>지적</h2><span class="small sub">지적 없음</span></div></section>';
  const r = reviewedRound(d) ?? Math.max(...fs.map((f) => f.round));
  const main = fs.filter((f) => f.round === r);
  const labels = uniq(main.map((f) => nowLabel(d, f)));
  const common = labels.length === 1 ? labels[0] : null;
  const items = main.map((f) => bullet(f.say, `finding:${f.id}`, open, { pre: sevTag(f), meta: [f.team && esc(`팀 ${f.team}`), findingLink(f.id, f.ref), esc(f.condition ?? '조건 없음'), esc(f.location), goalTag(f), !common && tag(nowLabel(d, f), NOW_TONE[f.now] || 'none')].filter(Boolean).join(' · ') }));
  // 목표 영향 칸: 목표가 있는 작업이거나 목표 영향이 적힌 지적이 있을 때만
  const gi = !!d.goal || fs.some((f) => f.goalImpact);
  const mixed = fs.some((f) => f.round !== r); // 회차가 섞이면(제목의 회차와 다른 것이 있으면) 출처에 회차도
  const n = (s) => fs.filter((f) => f.severity === s).length;
  const rows = fs
    .map(
      (f) => `<tr><td>${f.team ? `<span class="small sub">팀 ${esc(f.team)}</span> ` : ''}${findingLink(f.id, mixed ? f.refRound : f.ref)}</td><td>${sevTag(f)}</td><td>${more(f.say, `findings:${f.id}`, open)}</td><td class="m">${esc(f.condition ?? '—')}</td><td class="m">${esc(f.location || '—')}</td>${gi ? `<td${f.goalWhy ? ` title="${esc(f.goalWhy)}"` : ''}>${goalTag(f) || '—'}</td>` : ''}<td>${tag(f.decisionLabel, 'none')}</td><td>${tag(nowLabel(d, f), NOW_TONE[f.now] || 'none')}</td></tr>`,
    )
    .join('');
  const head = gi
    ? '<th style="width:13%">출처</th><th style="width:7%">구분</th><th style="width:30%">지적</th><th style="width:6%">조건</th><th style="width:12%">위치</th><th style="width:10%">목표 영향</th><th style="width:11%">중재</th><th style="width:11%">지금</th>'
    : '<th style="width:15%">출처</th><th style="width:7%">구분</th><th style="width:34%">지적</th><th style="width:6%">조건</th><th style="width:14%">위치</th><th style="width:12%">중재</th><th style="width:12%">지금</th>';
  const table = scroll(`<table class="t"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`);
  return `<section class="block" aria-label="지적"><div class="h2row"><h2>지적</h2><span class="small sub">${esc([`${r}회차`, common].filter(Boolean).join(' · '))}</span></div>
<ul class="plain findings">${items.join('') || `<li class="sub">${r}회차 지적 없음${waitingRevs(d, r)}</li>`}</ul>
${fold('findings', open, `지적 전체 ${fs.length}건 <span class="small sub">차단 ${n('blocking')} · 비차단 ${n('nonblocking')} · 범위 밖 ${n('outOfScope')}</span>`, table)}</section>`;
}

// ───────────── 접힌 칸 ─────────────
/**
 * 로그 줄 → HTML. paths { root, home }를 주면(셸 호출의 출력) 줄 글자의 사본 경로를 상대 경로로, 홈 경로를 ~로 보인다 — 화면 표시만, 원문 로그는 그대로
 */
export function logLines(lines, paths = null) {
  const show = paths ? (s) => shownPath(s, paths) : (s) => s;
  return (lines || []).map((l) => `<div class="ln k-${esc(l.kind)}"><span class="t">${l.t ? esc(clock(l.t)) : ''}</span>${esc(show(l.text))}</div>`).join('');
}
/** 호출의 로그 보기 경로 다듬기: 셸 호출(검사·린트)만 { root(그 호출의 사본), home }. 에이전트 호출 로그는 원문 그대로(null) */
export const logPaths = (call, home) => (call?.kind === 'shell' ? { root: call.root ?? '', home: home ?? call.home ?? '' } : null);
/** 호출 상세(cd)의 출력 줄 HTML: 셸 호출이면 경로를 다듬어 */
export const callLogLines = (cd) => logLines(cd.lines, logPaths(cd.call));

export function runningFold(d, { logs = {}, open } = {}) {
  const calls = d.calls.filter((c) => c.status === 'running');
  const head = calls.length ? calls.map((c) => ROLE_KO[c.role] || c.role).join(' · ') : '없음';
  const sub = calls.map((c) => [c.kind === 'shell' ? '셸' : c.model, c.effort, `시작 ${clock(c.startedAt)}`].filter(Boolean).join(' · ')).join(' / ');
  const body = calls
    .map((c) => `<div class="small sub">${callLink(c.n, `#${c.n} ${c.team ? `팀 ${c.team} ` : ''}${ROLE_KO[c.role]}`)} · ${c.round}회차</div><div class="log dark" data-log-for="${c.n}">${logLines((logs[c.n] || []).slice(-300), logPaths(c, d.home)) || '<div class="ln sub">출력 기다리는 중…</div>'}</div>`)
    .join('');
  return `<details class="fold" data-key="running"${d.status === 'RUNNING' ? ' data-run' : ''}${openAttr(open, 'running')}><summary>지금 실행 중 · ${esc(head)} ${sub ? `<span class="m small sub">${esc(sub)}</span>` : ''}</summary>${body || '<div class="small sub">진행 중인 호출 없음</div>'}</details>`;
}

export function historyFold(d, { open } = {}) {
  const rows = [...d.calls]
    .sort((a, b) => b.n - a.n)
    .map(
      (c) => `<tr class="click" data-act="call" data-n="${c.n}"><td class="m">${esc(clock(c.startedAt))}</td><td>${c.round}회차</td><td>${c.team ? `팀 ${esc(c.team)} · ` : ''}${esc(ROLE_KO[c.role] || c.role)}${c.attempt > 1 ? ` (재${c.attempt})` : ''}</td><td>${c.status === 'running' ? tag('진행 중', 'run') : c.status === 'ok' ? esc(c.brief) : tag(c.brief, 'bad')}</td><td>${esc(dur(c.ms))}</td><td>${c.usd != null ? esc(`$${c.usd.toFixed(2)}`) : c.kind === 'codex' ? '미상' : '—'}</td></tr>`,
    )
    .join('');
  return `<details class="fold" data-key="history"${d.status === 'RUNNING' ? ' data-run' : ''}${openAttr(open, 'history')}><summary>기록 <span class="small sub">호출 ${d.calls.length} · 시각순(최근 먼저)</span></summary>
${scroll(`<table class="t"><thead><tr><th>시각</th><th>회차</th><th>역할</th><th>일</th><th>걸린 시간</th><th>비용</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="sub">호출 없음</td></tr>'}</tbody></table>`)}</details>`;
}

// ───────────── 오른쪽 칸 ─────────────
/** 변경 파일이 없으면 오른쪽 열을 접어 본문에 폭을 돌려준다 (app.js가 .layout에 붙이는 클래스) */
export const layoutClass = (d) => (d && d.status !== 'RUNNING' && d.status !== 'PLANNED' && !d.changes?.files?.length ? 'noside' : ''); // 진행 중에는 조건 요약, 계획 승인 대기에는 한도 입력이 오른쪽 열에 있다

/** 변경 파일만 보이고 작업 파일·역할·한도·위치는 접힌 칸 */
export function aside(d, { open, edits } = {}) {
  if (d.status === 'RUNNING') return runAside(d, { open });
  if (d.status === 'PLANNED') return planAside(d, { open, edits });
  const t = d.task;
  const role = (r) => [t.roles[r].kind, t.roles[r].model, t.roles[r].effort].filter(Boolean).join(' · ');
  const ch = d.changes;
  // 파일마다 한 줄: 경로 +n −m. 경로는 줄바꿈하지 않고, 좁으면 폴더 부분부터 말줄임(파일 이름은 끝까지 남긴다), 전체 경로는 호버(title).
  // 증감 수·바이너리 표시는 같은 행에 한 덩어리. 관련 조건은 있을 때만 다음 줄에
  const files = fileRows(ch);
  // 정리로 격리 사본을 지운 작업: 변경 파일 자리에 안내
  const none = ch.unavailable ? `<section class="gone"><h2>변경 파일</h2><div class="small sub">${esc(ch.unavailable)}</div></section>` : '<div class="small sub">변경 파일 없음</div>';
  return `${ch.files.length ? `<section><h2>변경 파일 <span class="small sub">${ch.files.length} · +${ch.add} −${ch.del}</span></h2><div class="files m">${files}</div><div class="small"><a href="#" data-act="diff-all">전체 diff 보기</a></div></section>` : none}
${infoFold(d, { open })}`;
}

const pathHtml = (p) => {
  const i = p.lastIndexOf('/') + 1;
  return `${i ? `<span class="dir">${esc(p.slice(0, i))}</span>` : ''}<span class="base">${esc(p.slice(i))}</span>`;
};
/** 파일마다 한 줄: 경로 +n −m. 경로는 줄바꿈하지 않고, 좁으면 폴더 부분부터 말줄임(파일 이름은 끝까지 남긴다), 전체 경로는 호버(title). 관련 조건은 있을 때만 다음 줄에 */
const fileRows = (ch) =>
  ch.files
    .map(
      (f) => `<div class="frow"><a href="#" data-act="file" data-path="${esc(f.path)}" title="${esc(f.path)}">${pathHtml(f.path)}</a><span class="fnum small">${f.add == null ? '<span class="sub">바이너리</span>' : `<span class="add">+${f.add}</span> <span class="del">−${f.del}</span>`}</span>${f.conditions.length ? `<span class="fconds small sub">${esc(f.conditions.join(' '))}</span>` : ''}</div>`,
    )
    .join('');

/** 작업 파일·역할·한도·위치 (접힌 칸) */
function infoFold(d, { open } = {}) {
  const t = d.task;
  const role = (r) => [t.roles[r].kind, t.roles[r].model, t.roles[r].effort].filter(Boolean).join(' · ');
  // 한 줄: 이름, 보이는 값, 메뉴가 복사할 값(data-value: 목록은 한 줄에 하나, 커밋은 전체)
  const row = (name, shown, { value = shown, cls = '' } = {}) => `<dt>${esc(name)}</dt><dd${cls && ` class="${cls}"`} data-value="${esc(value)}">${esc(shown)}</dd>`;
  const info = `<section><h2>작업 파일</h2><dl>
${row('목적', t.purpose)}
${row('비범위', t.nonScope.join(', ') || '없음', { value: t.nonScope.join('\n') })}
${row('소유 경로', t.owned.join(' · '), { value: t.owned.join('\n'), cls: 'm' })}
${row('검사 명령', t.check, { cls: 'm' })}
${t.lint ? row('린트 명령', t.lint, { cls: 'm' }) : ''}
</dl></section>
<section><h2>역할 · 한도</h2><dl>
${['plan', 'impl', 'rev1', 'rev2', 'med', 'sum'].filter((r) => t.roles[r]).map((r) => row(ROLE_KO[r], role(r))).join('\n')}
${row('회차', `${d.round} / 최대 ${t.limits.maxRounds}`)}
${row('비용', `${taskMoney(d)} / $${t.limits.maxUsd}`)}
${row('호출 제한', `${t.limits.callTimeoutMin}분`)}
</dl></section>
<section><h2>위치</h2><dl>
${row('원본', d.origin, { cls: 'm' })}
${row('기준', short(d.base?.commit), { value: d.base?.commit ?? '', cls: 'm' })}
${row('격리 사본', d.cleaned ? `${d.workspace} (정리함)` : d.workspace, { value: d.workspace, cls: 'm' })}
${d.imported ? row('가져옴', [d.imported.mode, d.imported.branch].filter(Boolean).join(' → '), { value: d.imported.branch || d.imported.mode }) : ''}
</dl></section>`;
  return fold('info', open, '작업 정보', `<div class="info">${info}</div>`);
}

// ───────────── 계획 ─────────────
const SIZE_KO = { small: '작음', medium: '보통', large: '큼' };
const LIMIT_ROWS = [
  ['maxRounds', '회차', '회차', { min: 1, step: 1 }],
  ['maxUsd', '비용', '$', { min: 0.01, step: 0.01 }],
  ['callTimeoutMin', '호출 시간', '분', { min: 1, step: 1 }],
];
const limitText = (k, v) => (k === 'maxUsd' ? `$${v}` : k === 'maxRounds' ? `${v}회차` : `${v}분`);

/**
 * 계획의 질문 칸. 승인 대기(PLANNED)는 질문마다 답 입력칸(textarea data-answer=i, 고친 답은 다시 그려도 남는다),
 * 승인 뒤에는 질문과 받은 답(빈 답은 '답 없음 — 계획의 기본안')
 */
function questionsBox(d, q, edits) {
  if (!q.length) return '';
  if (d.status === 'PLANNED') {
    const items = q.map((x, i) => `<li><div>${esc(x)}</div><textarea data-answer="${i}" rows="2" aria-label="질문 ${i + 1}의 답" placeholder="답 없음 — 계획의 기본안">${esc(answerShown(d, edits, i))}</textarea></li>`).join('');
    return `<div class="planq" role="note"><b>계획의 질문 ${q.length}건 — 승인 전에 확인하세요</b> <span class="small sub">답을 적으면 구현 지시문에 질문과 함께 들어간다 (비우면 계획의 기본안)</span><ol>${items}</ol></div>`;
  }
  const answers = d.plan?.answers || [];
  const items = q.map((x, i) => `<li><div>${esc(x)}</div><div class="small sub">답: ${esc(answers[i]?.trim() ? answers[i] : '답 없음 — 계획의 기본안')}</div></li>`).join('');
  return `<div class="planq" role="note"><b>계획의 질문 ${q.length}건</b><ol>${items}</ol></div>`;
}

/** 이 작업의 i번째 질문 답 칸에 보일 글: 고친 글(같은 작업일 때만) 아니면 '' */
const answerShown = (d, edits, i) => (edits?.id === d.id && edits.values[`answer:${i}`] != null ? edits.values[`answer:${i}`] : '');

/** 사용자가 고친 질문의 답: 한도·목표 입력과 같은 기억(값 키 answer:<질문 번호>) */
export const editAnswer = (edits, id, i, value) => editLimit(edits, id, `answer:${i}`, value);

/** 계획 반환 → 본문 칸들(질문·규모·나누기 제안·고른 설계·버린 대안·바꿀 파일·조건별 단계·위험) */
function planContent(d, p, edits) {
  const ul = (items) => `<ul class="plain">${items.join('') || '<li class="sub">없음</li>'}</ul>`;
  const questions = questionsBox(d, p.questions || [], edits);
  const split = p.split ? `<div class="kv2 plansplit"><span class="k">나누기 제안</span><span>${esc(p.split)}</span></div>` : '';
  const size = `<div class="kv2"><span class="k">규모</span><span>${esc(SIZE_KO[p.size] || p.size)} · 예상 ${esc(p.rounds)}회차</span></div>`;
  const cond = (id) => {
    const c = d.task?.conditions?.find((x) => x.id === id);
    return `<b title="${esc(c?.text ?? '')}">${esc(id)}</b>`;
  };
  const steps = (p.steps || []).map((x) => `<tr><td class="m">${x.conditions.map(cond).join(' ')}</td><td class="pre">${esc(x.change)}</td><td class="pre">${esc(x.verify)}</td></tr>`).join('');
  // 팀 나누기(둘 이상의 팀일 때만): 팀마다 맡을 조건·바꿀 파일·나눈 이유. 승인 뒤에는 고른 것(팀대로 | 한 팀으로)
  const ts = d.plan?.teams || [];
  const chosen = d.plan?.teamsChoice === 'one' ? ' · 한 팀으로 승인함' : d.plan?.teamsChoice === 'plan' ? ' · 팀대로 승인함' : '';
  const teams = ts.length
    ? `<h3>팀 나누기 · 팀 ${ts.length}개<span class="small sub">${esc(chosen)}</span></h3><div class="small sub">팀마다 자기 사본에서 구현 → 검사 → 검증 2명 → 중재 → 수정을 동시에 돌고, 앱이 합쳐 전체를 다시 검사·검증한다. 비용은 팀 수만큼 는다</div>${scroll(`<table class="t planteams"><thead><tr><th style="width:12%">팀</th><th style="width:18%">맡을 조건</th><th style="width:30%">바꿀 파일</th><th style="width:40%">이렇게 나눈 이유</th></tr></thead><tbody>${ts.map((t) => `<tr data-team="${esc(t.name)}"><td><b>${esc(t.name)}</b></td><td class="m">${t.conditions.map(cond).join(' ')}</td><td class="m">${esc(t.files.join(', ') || '—')}</td><td class="pre">${esc(t.why)}</td></tr>`).join('')}</tbody></table>`)}`
    : '';
  return `${questions}${size}${split}${teams}
<h3>고른 설계</h3><div class="approach">${esc(p.approach)}</div>
<h3>버린 대안</h3>${ul((p.alternatives || []).map((a) => `<li><div class="bi"><span class="pre">${esc(a.shape)}</span><span class="sub">— ${esc(a.whyNot)}</span></div></li>`))}
<h3>바꿀 파일 ${(p.files || []).length}개</h3>${ul((p.files || []).map((f) => `<li><span class="m">${esc(f.path)}</span>${f.why ? ` <span class="sub">— ${esc(f.why)}</span>` : ''}</li>`))}
<h3>조건별 단계</h3>${scroll(`<table class="t plansteps"><thead><tr><th style="width:12%">조건</th><th style="width:48%">바꿀 것</th><th style="width:40%">확인 방법</th></tr></thead><tbody>${steps}</tbody></table>`)}
<h3>위험</h3>${ul((p.risks || []).map((r) => `<li>${esc(r)}</li>`))}`;
}

/** 이 작업의 목표 칸에 보일 글: 고친 글(같은 작업일 때만) 아니면 계획의 goal (이전 기록은 '') */
const goalShown = (d, edits) => (edits?.id === d.id && edits.values.goal != null ? edits.values.goal : d.plan?.result?.goal ?? '');

/** 계획 승인 대기의 목표 칸(본문 맨 위): 고칠 수 있는 목표 입력칸, 방향, 하지 않을 것 */
function goalBox(d, edits) {
  const p = d.plan.result;
  const ul = (xs) => `<ul class="plain">${(xs || []).map((x) => `<li>${esc(x)}</li>`).join('') || '<li class="sub">없음</li>'}</ul>`;
  return `<div class="goalbox" role="group" aria-label="목표"><label class="k" for="plan-goal">목표</label><textarea id="plan-goal" data-goal rows="3">${esc(goalShown(d, edits))}</textarea>
<div class="small sub">고칠 수 있다 — 승인하면 이 글이 확정 목표가 되고, 구현·검증·중재가 이것을 기준으로 일한다${p.goal ? '' : ' (이 계획에는 목표가 없다: 비워 두면 목표 없이 승인)'}</div>
<div class="kv2"><span class="k">방향</span>${ul(p.direction)}</div><div class="kv2"><span class="k">하지 않을 것</span>${ul(p.notGoals)}</div></div>`;
}

/** 계획 승인 대기 본문: 목표 칸(맨 위)과 계획 전체. edits: 고친 입력값(목표 글 포함) */
export function planBody(d, { edits } = {}) {
  const p = d.plan?.result;
  if (!p) return '<section class="block plan" aria-label="계획"><h2>계획</h2><div class="small sub">계획 없음</div></section>';
  const c = d.plan.call;
  const goal = d.status === 'PLANNED' ? goalBox(d, edits) : '';
  return `<section class="block plan" aria-label="계획"><div class="h2row"><h2>계획</h2><span class="small sub">읽고 목표와 한도를 정해 승인하면 1회차 구현을 시작합니다${c ? ` · ${callLink(c, `호출 #${c}`)}` : ''}</span></div>
${goal}${planContent(d, p, edits)}</section>`;
}

/** 승인된 계획(접힌 칸). 계획 단계가 없거나 아직 승인 전이면 '' */
export function planFold(d, { open } = {}) {
  const p = d.plan;
  if (!p?.result || !p.approvedAt) return '';
  const lim = p.limits ? ` · 한도 ${LIMIT_ROWS.map(([k]) => limitText(k, p.limits[k])).join(' · ')}` : '';
  return fold('plan', open, `승인된 계획 <span class="small sub">${esc(stamp(p.approvedAt))} 승인${esc(lim)}</span>`, `<div class="plan">${planContent(d, p.result)}</div>`, d.status === 'RUNNING');
}

/**
 * 사용자가 고친 한도 입력값: { id(작업), values: { 한도 키: 입력 글 } }. 다른 작업의 값은 버리고 새로 시작한다(작업을 바꾸면 이전 입력이 따라오지 않게)
 */
export function editLimit(edits, id, key, value) {
  const base = edits?.id === id ? edits.values : {};
  return { id, values: { ...base, [key]: String(value) } };
}

/** 사용자가 고친 목표 글: 한도 입력과 같은 기억(값 키 goal)에 둔다 — 다른 작업·승인 뒤에는 따라오지 않는다 */
export const editGoal = (edits, id, value) => editLimit(edits, id, 'goal', value);

/** 승인 요청(작업 id)이 성공한 뒤의 고친 값: 그 작업의 것이면 버리고, 응답을 기다리는 사이 다른 작업에서 고친 값은 그대로 둔다 */
export function afterApprove(edits, id) {
  return edits?.id === id ? null : edits;
}

/** 팀 나누기 선택(계획이 둘 이상의 팀으로 나눴을 때): 고른 값(같은 작업일 때만) 아니면 plan(팀대로). 나누지 않은 계획은 null */
const teamsShown = (d, edits) => (d.plan?.teams?.length ? (edits?.id === d.id && edits.values.teams === 'one' ? 'one' : 'plan') : null);

/** 사용자가 고른 팀 나누기(plan | one): 한도·목표 입력과 같은 기억(값 키 teams) */
export const editTeams = (edits, id, value) => editLimit(edits, id, 'teams', value);

/** 이 작업의 한도 칸에 보일 값: 고친 값(같은 작업일 때만) 아니면 제안값(한 팀으로 고르면 한 팀 제안). 고정 항목은 null(입력 없음) */
function limitInputs(d, edits) {
  const sg = (teamsShown(d, edits) === 'one' ? d.plan?.suggestionOne : null) || d.plan?.suggestion || {};
  const mine = edits?.id === d.id ? edits.values : {};
  return LIMIT_ROWS.map(([k, label, unit, at]) => {
    const s = sg[k] || { value: d.task.limits[k], fixed: false, basis: '제안 없음 — 지금 값' };
    return { k, label, unit, at, s, shown: s.fixed ? null : (mine[k] ?? String(s.value)) };
  });
}

/** 상세 응답을 반영하나: 요청한 작업 id가 지금 고른 작업 id와 같을 때만 (다르면 늦게 온 다른 작업의 응답이라 버린다) */
export const keepDetail = (requestedId, selectedId) => requestedId != null && requestedId === selectedId;

/** 승인 요청을 보내나: 화면에 그려진 상세의 작업 id와 지금 고른 작업 id가 모두 승인할 작업 id와 같을 때만 */
export const canApprove = (drawnId, selectedId, id) => id != null && drawnId === id && selectedId === id;

/**
 * 승인 본문: 이 작업의 고친 값(없으면 제안값)으로 고정이 아닌 항목들과 목표 글. → { ok: true, limits, goal? } | { ok: false, error }
 * 화면을 다시 그려도 보이는 값과 보내는 값이 같다(둘 다 limitInputs·goalShown에서 나온다).
 * 계획에 목표가 있는데 목표 칸을 비우거나 공백만 남기면 보내지 않고 오류(목표를 입력한다). 목표가 없는 이전 계획은 빈 칸이면 goal을 빼고 보낸다(목표 없이 승인)
 */
export function approveBody(d, edits) {
  const goal = String(goalShown(d, edits)).trim();
  const planGoal = d.plan?.result?.goal;
  if (!goal && typeof planGoal === 'string' && planGoal.trim()) return { ok: false, error: '목표: 비어 있음 — 목표를 입력한다 (계획의 목표로 되돌리려면 계획의 글을 다시 넣는다)' };
  const limits = {};
  for (const x of limitInputs(d, edits)) {
    if (x.shown == null) continue;
    const v = Number(x.shown);
    if (!x.shown.trim() || !Number.isFinite(v)) return { ok: false, error: `${x.label}: 숫자를 넣는다` };
    limits[x.k] = v;
  }
  // 질문이 있으면 답(질문 순서, 빈 칸은 '' = 답 없음)을 보낸다. 질문이 없는 계획은 지금과 같은 본문
  const q = d.plan?.result?.questions || [];
  const answers = q.length ? { answers: q.map((_, i) => String(answerShown(d, edits, i)).trim()) } : {};
  // 계획이 팀을 나눴으면 고른 것(plan | one)을 보낸다. 나누지 않은 계획은 지금과 같은 본문
  const ts = teamsShown(d, edits);
  const teams = ts ? { teams: ts } : {};
  return goal ? { ok: true, limits, goal, ...answers, ...teams } : { ok: true, limits, ...answers, ...teams };
}

/** 오른쪽 열(계획 승인 대기): 한도 세 칸(제안값 또는 사용자가 고친 값을 채운 입력과 근거, 고정 항목은 값과 '작업 파일에 고정') · 승인하고 시작 · 중단 · 작업 정보 */
function planAside(d, { open, edits } = {}) {
  const rows = limitInputs(d, edits).map(({ k, label, unit, at, s, shown }) => {
    if (s.fixed) return `<div class="lim fixed" data-key="${k}"><span class="k">${esc(label)}</span><b>${esc(limitText(k, s.value))}</b><div class="basis small sub">작업 파일에 고정</div></div>`;
    const id = `lim-${k}`;
    const input = `<input id="${id}" type="number" inputmode="decimal" min="${at.min}" step="${at.step}" data-limit="${k}" data-label="${esc(label)}" value="${esc(shown)}">`;
    return `<div class="lim" data-key="${k}"><label class="k" for="${id}">${esc(label)}</label><span class="in">${k === 'maxUsd' ? `${esc(unit)} ${input}` : `${input} ${esc(unit)}`}</span><div class="basis small sub" title="${esc(s.basis)}">${esc(s.basis)}</div></div>`;
  }).join('');
  const abort = (d.headline?.actions || []).find((a) => a.op === 'abort');
  // 팀 나누기 선택: 그대로(팀대로 동시에) 또는 한 팀으로. 고르면 한도 제안이 그에 맞게 바뀐다
  const ts = teamsShown(d, edits);
  const n = d.plan?.teams?.length ?? 0;
  const pick = ts
    ? `<div class="teampick" role="radiogroup" aria-label="팀 나누기"><h2>팀 나누기</h2><label><input type="radio" name="teams" data-teams="plan"${ts === 'plan' ? ' checked' : ''}> 팀대로 — 팀 ${n}개가 동시에</label><label><input type="radio" name="teams" data-teams="one"${ts === 'one' ? ' checked' : ''}> 한 팀으로 — 나누지 않고 차례로</label><div class="small sub">팀대로 하면 기다리는 시간이 줄지만 비용은 팀 수만큼 는다 (합친 뒤 전체 검증 포함)</div></div>`
    : '';
  return `${pick}<section class="limits" aria-label="한도"><h2>한도</h2>${rows}
<div class="small sub raisenote">비용 한도에 막혀도 올려 다시 시도할 수 있음</div>
<div class="actions"><button type="button" class="primary" data-act="approve">승인하고 시작</button>${abort ? `<button type="button" class="quiet" data-act="action" data-op="abort">${esc(abort.label)}</button>` : ''}</div></section>
${infoFold(d, { open })}`;
}

// ───────────── 본문 ─────────────
/** 본문의 칸들(위에서 아래로). 화면은 바뀐 칸만 다시 그린다 */
export function dashboardParts(d, { open, logs, edits } = {}) {
  // 진행 중: 제목 · 단계 띠 · 지금(호출마다 칸) · 지적 한 줄 · 지난 회차 한 줄. 조건 표·남은 것은 빼고 조건 요약은 오른쪽 열에
  // 계획 승인 대기: 제목 · 단계 띠 · 목표 칸과 계획 전체(한도 입력과 승인은 오른쪽 열) · 기록
  if (d.status === 'PLANNED') return [header(d, { open }), stageStrip(d), planBody(d, { open, edits }), historyFold(d, { open })];
  // 승인된 계획은 접힌 칸으로 남긴다 (계획 단계가 없는 작업은 칸이 없다)
  const plan = planFold(d, { open });
  // 팀 작업: 팀 카드를 지금 칸 앞에(진행 중), 끝난 상태는 상태 상자 뒤에
  const teams = teamCards(d);
  if (d.status === 'RUNNING') return [header(d, { open }), stageStrip(d), ...(teams ? [teams] : []), nowBox(d, { open }), findingsLine(d, { open }), roundsLine(d, { open }), ...(plan ? [plan] : []), runningFold(d, { logs, open }), historyFold(d, { open })];
  return [header(d, { open }), nowBox(d, { open, edits }), ...(teams ? [teams] : []), conditionTable(d, { open }), remainingLists(d, { open }), findingList(d, { open }), roundList(d, { open }), ...(plan ? [plan] : []), runningFold(d, { logs, open }), historyFold(d, { open })];
}
export const dashboard = (d, opts) => dashboardParts(d, opts).join('\n');

// ───────────── 상세 패널 ─────────────
/** 반환 요약(digest) → 불릿 */
function digestBullets(g, k, open) {
  const sub = (title, items) => (items.length ? `<li>${title} ${items.length}<ul class="plain">${items.join('')}</ul></li>` : '');
  const out = [];
  if (g.say) out.push(bullet(g.say, k('say'), open));
  if (g.files) {
    out.push(sub('바뀐 파일', g.files.map((f) => `<li class="m">${esc(f)}</li>`)));
    out.push(sub('시험', g.tests.map((t) => `<li>${esc(t.condition)} ${esc(t.name)} <span class="small sub m">${esc(t.file)}</span></li>`)));
    out.push(sub('범위 밖 필요 변경', g.outOfScope.map((x, i) => bullet(x, k(`out:${i}`), open))));
  }
  if (g.verdict) {
    out.push(`<li>판정: ${g.verdict === 'pass' ? tag('통과', 'ok') : tag('변경 필요', 'bad')}</li>`);
    out.push(sub('조건별 판정', g.conditions.map((c) => bullet(c.say, k(`cond:${c.id}`), open, { pre: `${esc(c.id)} ${tag(...judgeLabel('rev', c.status))}` }))));
    out.push(sub('지적', g.findings.map((f) => bullet(f.say, k(`finding:${f.id}`), open, { pre: `${findingLink(f.id)} ${esc(f.condition ?? '')} ${tag(SEV_KO[f.severity] || f.severity, f.severity === 'blocking' ? 'bad' : 'none')}` }))));
  }
  if (g.decisions) {
    out.push(sub('지적 판정', g.decisions.map((x) => bullet(x.say, k(`decision:${x.finding}`), open, { pre: `${findingLink(x.finding)} ${tag(x.label, x.decision === 'fix' ? 'bad' : 'none')}` }))));
    out.push(sub('수정 항목', g.fixes.map((x) => bullet(x.say, k(`fix:${x.id}`), open, { pre: esc([x.id, x.condition].filter(Boolean).join(' ')) }))));
  }
  return out.join('');
}

/** 호출의 반환 원문(구조화 반환은 JSON, 해석 실패면 받은 글). 없으면 null */
export const resultText = (cd) => (cd.result != null ? JSON.stringify(cd.result, null, 2) : cd.raw ?? null);

/** 호출: 위에 요약 불릿, 지시·반환 원문·출력·실행 정보는 접힌 칸. 진행 중이면 출력은 펼친 채 */
export function callPanel(cd, { open } = {}) {
  const c = cd.call;
  const k = (s) => `call:${c.n}:${s}`;
  const live = c.status === 'running';
  const shell = c.kind === 'shell';
  const line = [
    tag(CALL_KO[c.status] || c.status, c.status === 'ok' ? 'ok' : live ? 'run' : 'bad'),
    esc(shell ? (c.role === 'check' ? '검사 명령' : '린트 명령') : c.model),
    esc(c.effort),
    esc(live ? `시작 ${clock(c.startedAt)}` : dur(c.ms)),
    !shell && !live && esc(c.usd != null ? `$${c.usd.toFixed(2)}` : '비용 미상'),
    c.tokens && `입력 ${esc(c.tokens.input)} / 출력 ${esc(c.tokens.output)}`,
  ].filter(Boolean);
  const result = resultText(cd) ?? '(아직 없음)';
  const bullets = [
    `<li>${line.join(' · ')}</li>`,
    c.errorSay ? bullet(c.errorSay, k('error'), open) : '',
    c.digest ? digestBullets(c.digest, k, open) : '',
    c.role === 'check' && cd.result ? `<li>검사 ${cd.result.pass ? tag('통과', 'ok') : tag('실패', 'bad')} (exit ${esc(cd.result.exit)})</li>` : '',
    c.role === 'lintStart' && cd.result ? `<li>시작 상태 위반 ${esc(cd.result.total)}줄 (exit ${esc(cd.result.exit)}, 종료 코드는 판정에 쓰지 않음)</li>` : '',
    c.role === 'lint' && cd.result ? `<li>${tag(`새 위반 ${(cd.result.new || []).length}`, (cd.result.new || []).length ? 'bad' : 'ok')} · 기존 위반 ${esc(cd.result.existing)} (exit ${esc(cd.result.exit)}, 종료 코드는 판정에 쓰지 않음)</li>${lintBullets(cd.result.new, k('lint'), open)}` : '',
  ].join('');
  return `<div class="ph"><div class="small sub">${c.round}회차 › ${esc(ROLE_KO[c.role] || c.role)}${c.attempt > 1 ? ` (재시도 ${c.attempt})` : ''}</div><h2>${esc(ROLE_KO[c.role] || c.role)} 호출 #${c.n}</h2></div>
<ul class="plain digest">${bullets}</ul>
${fold(k('prompt'), open, '보낸 지시', `<pre class="raw">${esc(cd.prompt)}</pre>`)}
${fold(k('json'), open, cd.raw != null && cd.result == null ? '반환 원문 (해석 실패)' : '구조화 반환 원문(JSON)', `<pre class="raw">${esc(result)}</pre>`)}
${fold(k('log'), live ? new Set([k('log')]) : open, `출력${live ? ' <span class="s run small">이어 받는 중</span>' : ''}`, `<div class="log dark" data-log-for="${c.n}">${callLogLines(cd)}</div>`)}
${fold(k('info'), open, '실행 정보', `<dl class="kv"><dt>종류</dt><dd class="m">${esc(c.kind)}</dd><dt>세션</dt><dd class="m">${esc(c.sessionId || '—')}</dd><dt>시각</dt><dd>${esc(clock(c.startedAt))} → ${esc(c.endedAt ? clock(c.endedAt) : '진행 중')}</dd><dt>종료 코드</dt><dd>${esc(c.exit ?? '—')}</dd></dl>`)}`;
}

const FJ = { check: { met: '통과', unmet: '실패' }, rev: { met: '충족', unmet: '미충족', unknown: '판정 없음' } };
/** 지적의 내용·이유·재현 원문을 글로. 없는 지적이면 null */
export function findingText(d, id) {
  const f = d?.findings.find((x) => x.id === id);
  if (!f) return null;
  return [f.text, f.reason && `이유: ${f.reason}`, f.repro && `재현: ${f.repro}`].filter(Boolean).join('\n\n');
}

/** 지적의 과정: 제목은 요약, 내용·이유·재현 원문은 펼치기 */
export function findingPanel(d, id, { open } = {}) {
  const f = d.findings.find((x) => x.id === id);
  if (!f) return `<div class="ph"><h2>지적 ${esc(id)}</h2></div><p class="sub">이 작업에 없는 지적</p>`;
  const k = (s) => `finding:${f.id}:${s}`;
  const line = (pre, say, key) => `<div class="bi">${pre ? `<span class="pre">${pre}</span>` : ''}${more(say, k(key), open)}</div>`;
  const impact = f.goalImpact ? `목표 영향 ${goalTag(f)}${f.goalWhy ? ` <span class="sub">${esc(f.goalWhy)}</span>` : ''}` : '';
  const head = [esc(f.condition ?? '조건 없음'), esc(`${f.severityLabel}${f.criterion ? ` (${f.criterion})` : ''}`), f.location && `<span class="m">${esc(f.location)}</span>`, impact].filter(Boolean).join(' · ');
  const raw = `<dl class="kv raw"><dt>내용</dt><dd>${esc(f.text)}</dd><dt>이유</dt><dd>${esc(f.reason || '—')}</dd><dt>재현</dt><dd>${esc(f.repro || '—')}</dd><dt>검증자 id</dt><dd class="m">${esc(f.agentId || '—')}</dd></dl>`;
  const steps = [
    `<li class="${f.severity === 'blocking' ? 'bad' : 'none'}"><div class="w">검증 · ${esc(f.sourceLabel)}${f.reviewCall ? ` · ${callLink(f.reviewCall, `호출 #${f.reviewCall}`)}` : ''}</div>${head}<details class="more" data-key="${esc(k('raw'))}"${openAttr(open, k('raw'))}><summary>내용·이유·재현 원문</summary><div class="full">${raw}</div></details></li>`,
    `<li class="${f.decision?.decision === 'fix' ? 'bad' : 'none'}"><div class="w">중재 판정${f.medCall ? ` · ${callLink(f.medCall, `호출 #${f.medCall}`)}` : ''}</div>${f.decision ? line(`${esc(f.decisionLabel)} —`, f.decision.say, 'med') : esc(f.decisionLabel)}</li>`,
  ];
  if (f.fix) steps.push(`<li class="none"><div class="w">수정 지시 · ${f.fix.round}회차${f.fixCall ? ` · ${callLink(f.fixCall, `호출 #${f.fixCall}`)}` : ''}</div>${line(esc(f.fix.id), f.fix.say, 'fix')}</li>`);
  if (f.followUp) {
    const j = f.followUp.judges || {};
    const lab = (k) => (j[k] == null ? '대기' : (k === 'check' ? FJ.check : FJ.rev)[j[k]] || j[k]);
    const ev = f.followUp.evidence || {};
    const evs = ['rev1', 'rev2'].filter((r) => ev[r]?.brief).map((r) => line(`${ROLE_KO[r]}:`, ev[r], r));
    steps.push(`<li class="${NOW_TONE[f.now] || 'none'}"><div class="w">재검증 · ${f.followUp.round}회차</div>${esc(`검사 ${lab('check')} · 검증1 ${lab('rev1')} · 검증2 ${lab('rev2')}`)} → ${tag(f.nowLabel, NOW_TONE[f.now] || 'none')}${evs.join('')}</li>`);
  } else steps.push(`<li class="${NOW_TONE[f.now] || 'none'}"><div class="w">지금</div>${tag(nowLabel(d, f), NOW_TONE[f.now] || 'none')}</li>`);
  return `<div class="ph"><div class="small sub">${esc(f.sourceLabel)} › 지적 ${esc(f.id)}</div><h2>${esc(f.say.brief)}</h2></div><ol class="tl">${steps.join('')}</ol>`;
}

export function diffPanel(file, patch, truncated = false) {
  return `<div class="ph"><div class="small sub">변경 파일 · 시작 상태 대비</div><h2 class="m">${esc(file || '전체 diff')}</h2></div><pre class="diff">${diffHtml(patch) || '(변경 없음)'}</pre>${truncated ? '<div class="small sub">너무 길어 잘림</div>' : ''}`;
}
