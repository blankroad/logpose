// 현황판 렌더 함수: API 응답 → HTML 문자열. 브라우저(app.js)와 Node 시험이 함께 쓴다. DOM·전역 상태를 쓰지 않는다.

// ───────────── 서식 ─────────────
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export function dur(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h${Math.floor((ms % 3_600_000) / 60_000)}m`;
}
export const money = (usd, unknown) => `$${(usd || 0).toFixed(2)}${unknown ? ` (+미상 ${unknown}건)` : ''}`;
const pad = (n) => String(n).padStart(2, '0');
export function clock(iso) {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return '—';
  return `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
}
const short = (sha) => (sha ? String(sha).slice(0, 7) : '—');
/** 지금 늘어나는 경과(초 단위, 소수 없이): 42s · 3m05s · 1h02m */
export function since(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}m`;
}
/** 실행 중 경과: 화면이 그린 뒤 1초마다 app.js가 data-ms 기준으로 다시 쓴다(갱신 주기 2초와 무관하게 1초씩) */
const tick = (ms) => `<span class="el"${Number.isFinite(ms) ? ` data-ms="${Math.floor(ms)}"` : ''}>${esc(since(ms))}</span>`;
/** 마지막 활동 n초 전 */
const ago = (ms) => (ms == null || !Number.isFinite(ms) ? '' : ms < 60_000 ? `${Math.floor(ms / 1000)}초 전` : `${Math.floor(ms / 60_000)}분 전`);

// ───────────── 라벨 ─────────────
export const ROLE_KO = { impl: '구현', fix: '수정', check: '검사', rev1: '검증1', rev2: '검증2', med: '중재', lint: '린트', lintStart: '린트(시작 상태)' };
const CALL_KO = { running: '진행 중', ok: '완료', invalid: '형식 오류', failed: '실패', timeout: '시간 초과', aborted: '중단', interrupted: '끊김', blocked: '진행 불가' };
const COND = { met: ['충족', 'ok'], unmet: ['미충족', 'bad'], checking: ['확인 중', 'run'], 'n/a': ['시작 전', 'none'] };
const STATUS_TONE = { RUNNING: 'run', READY: 'ok', DONE: 'ok', LIMIT: 'bad', BLOCKED: 'bad', ABORTED: 'none' };
const NOW_TONE = { resolved: 'ok', unresolved: 'bad', open: 'bad', checking: 'run', pending: 'run' };
/** 화면 판정(view.shownStatus): 색은 충족(초록)·미충족(빨강)만, 판정 전·판정 갈림은 회색 */
const SHOWN = { met: ['충족', 'ok'], unmet: ['미충족', 'bad'], split: ['판정 갈림', 'none'], wait: ['대기', 'none'] };
/** 남은 것의 기준 상태: 가져온 작업(DONE)은 가져오기 전 상태(d.imported.from) */
const basisOf = (d) => (d.status === 'DONE' ? d.imported?.from : d.status);
/** 지적 상태 글자: 한도 도달(에서 가져온 작업 포함)에서 수정 대기는 '남은 수정' */
const nowLabel = (d, f) => (basisOf(d) === 'LIMIT' && f.now === 'open' ? '남은 수정' : f.nowLabel);
const sevTag = (f) => `<span class="sev${f.severity === 'blocking' ? ' b' : ''}">${esc(SEV_KO[f.severity] || f.severity)}</span>`;
const SEV_KO = { blocking: '차단', nonblocking: '비차단', outOfScope: '범위 밖' };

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
const fold = (key, open, summary, body) => `<details class="fold" data-key="${esc(key)}"${openAttr(open, key)}><summary>${summary}</summary>${body}</details>`;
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
 */
export function taskList(list, selected) {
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
    const round = o.round ? `${o.round}회차` : '시작 전';
    return `<a class="${o.id === selected ? 'on' : ''}" href="#/${esc(o.id)}"><span class="tt">${esc(o.title)}</span><span class="small">${tag(`${o.statusText} · ${round}`, STATUS_TONE[o.status] || 'none')}</span><span class="small sub">${esc(o.id)} · 조건 충족 ${o.met} / ${o.total}</span></a>`;
  };
  const html = [...groups].map(([repo, ts]) => `<div class="ws"><div class="wn" data-ws="${esc(repo)}" title="${esc(repo)}">${esc(names.get(repo))}</div>${ts.map(item).join('')}</div>`);
  return `<div class="navh small sub">저장소 · 작업</div>${html.join('')}`;
}

// ───────────── 맨 위 ─────────────
export function header(d) {
  const meta = [esc(d.id), tag(d.statusText, STATUS_TONE[d.status] || 'none'), `${d.round}/${d.maxRounds}회차`, `경과 ${esc(dur(d.elapsedMs))}`, esc(money(d.usd, d.usdUnknown))].join(' · ');
  return `<div class="head"><h1>${esc(d.title)}</h1><div class="sub small">${meta}</div></div>`;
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

/** 실행 중 한 줄(역할·호출 경과) + 호출마다 최근 활동 2~3줄(검사·린트 명령은 출력 마지막 1~2줄)과 마지막 활동 시각 */
function liveBlock(l) {
  const acts = l.calls
    .filter((c) => c.activity)
    .flatMap((c) => {
      const who = ROLE_KO[c.role] || c.role;
      const a = c.activity;
      if (!a.started) return [`<li class="none"><span>${esc(`${who} · ${a.shell ? '출력' : '첫 활동'} 기다리는 중`)}</span></li>`];
      return a.steps.map((x, i) => `<li class="${esc(x.tone)}"><span>${esc(`${who} · ${x.text}`)}</span>${i === a.steps.length - 1 && ago(a.idleMs) ? `<span class="ago">마지막 활동 ${esc(ago(a.idleMs))}</span>` : ''}</li>`);
    });
  // 호출이 여럿(검증1·2)이면 역할마다 그 호출의 경과: '검증1 5m00s · 검증2 5s 판정 중'
  const head =
    l.calls.length > 1
      ? `${l.calls.map((c) => `${esc(ROLE_KO[c.role] || c.role)} ${tick(c.elapsedMs)}`).join(' · ')} ${esc(l.doing ?? '')}`
      : `${esc(l.text)} · ${tick(l.elapsedMs ?? l.calls[0]?.elapsedMs)}`;
  return `<div class="live"><div class="big">${head}</div>${acts.length ? `<ul class="act">${acts.join('')}</ul>` : ''}</div>`;
}

/** 상단 집계: 조건 표와 같은 기준(충족 · 미충족 · 판정 갈림 · 대기). 0인 것은 뺀다 */
export function tallyLine(d) {
  const t = d.tally;
  const rest = [['미충족', t.unmet], ['판정 갈림', t.split], ['대기', t.wait]].filter(([, n]) => n).map(([l, n]) => ` · ${l} ${n}`).join('');
  return `<div class="tally">조건 충족 <b>${t.met} / ${t.total}</b><span class="sub">${esc(rest)}</span></div>`;
}

/**
 * 상태 상자: 첫 줄은 지금 실행 중인 역할과 그 호출의 경과(검증1·2는 한 줄), 바로 아래 최근 활동.
 * 끝난 상태(READY·LIMIT·BLOCKED…)는 기다리는 것 대신 종료 사유. 그 아래 조건 집계와(진행 중·막힘이면) 다음 단계.
 */
export function nowBox(d, { open } = {}) {
  const h = d.headline;
  const buttons = h.actions
    .map((a) => `<button type="button" class="${a.op === 'abort' ? 'quiet' : a.op === 'import' ? 'primary' : ''}" data-act="action" data-op="${esc(a.op)}"${a.mode ? ` data-mode="${esc(a.mode)}"` : ''}>${esc(a.label)}</button>`)
    .join('');
  const keep = h.actions.some((a) => a.op === 'import') ? '<div class="keep small sub">가져오지 않으면 결과는 격리 사본에 남는다</div>' : '';
  let lead;
  if (d.status === 'RUNNING') lead = h.live?.length ? h.live.map(liveBlock).join('') : '<div class="big">다음 호출 준비 중</div>';
  else lead = `<div class="big end">${h.end ? more(h.end, 'end', open) : esc(d.statusText)}</div>`;
  const next = (d.status === 'RUNNING' || d.status === 'BLOCKED') && h.next ? `<div class="kv2 small"><span class="k">다음 단계</span><span>${esc(h.next)}</span></div>` : '';
  return `<section class="now ${esc(h.tone)}" aria-label="지금">
<div class="nowh"><div class="lead">${lead}</div>${buttons ? `<div class="side"><div class="actions">${buttons}</div>${keep}</div>` : ''}</div>
${tallyLine(d)}${next}${holdLine(d)}
${lintLine(d, { open })}</section>`;
}

/**
 * 다시 그린 뒤 초점을 돌려줄 요소의 선택자: 접힌 칸 제목은 그 칸의 키로, 동작 버튼(중단·다시 시도·가져오기)은 op·mode로.
 * 그 밖의 요소면 null(초점을 건드리지 않는다). tag: 초점 요소의 tagName, data·parent: 그 요소와 부모의 dataset
 */
export function focusKey(tag, data = {}, parent = {}) {
  const q = (v) => `"${String(v).replace(/["\\]/g, '\\$&')}"`;
  if (tag === 'SUMMARY' && parent?.key != null) return `details[data-key=${q(parent.key)}] > summary`;
  if (tag === 'BUTTON' && data?.act === 'action' && data.op) return `button[data-act="action"][data-op=${q(data.op)}]${data.mode ? `[data-mode=${q(data.mode)}]` : ':not([data-mode])'}`;
  return null;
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
<div class="id">${esc(row.id)}</div><div class="title" title="${esc(row.text)}">${esc(row.text)}</div>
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
    ['풀려던 것', r.aimed.kind === 'impl' ? '완료 조건 전체 (첫 구현)' : [...r.aimed.fixes.map((f) => `${fixName(f)} ${full(f.say)}`), ...(r.aimed.lint || []).map((l) => `린트 새 위반 ${l}`)].join('\n')],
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
          : `<ul class="plain">${r.aimed.fixes.map((f) => bullet(f.say, `${key}:${f.id}`, open, { pre: esc(fixName(f)) })).join('')}${lintBullets(r.aimed.lint, `${key}:lint`, open)}</ul>`;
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
  const items = main.map((f) => bullet(f.say, `finding:${f.id}`, open, { pre: sevTag(f), meta: [findingLink(f.id, f.ref), esc(f.condition ?? '조건 없음'), esc(f.location), !common && tag(nowLabel(d, f), NOW_TONE[f.now] || 'none')].filter(Boolean).join(' · ') }));
  const mixed = fs.some((f) => f.round !== r); // 회차가 섞이면(제목의 회차와 다른 것이 있으면) 출처에 회차도
  const n = (s) => fs.filter((f) => f.severity === s).length;
  const rows = fs
    .map(
      (f) => `<tr><td>${findingLink(f.id, mixed ? f.refRound : f.ref)}</td><td>${sevTag(f)}</td><td>${more(f.say, `findings:${f.id}`, open)}</td><td class="m">${esc(f.condition ?? '—')}</td><td class="m">${esc(f.location || '—')}</td><td>${tag(f.decisionLabel, 'none')}</td><td>${tag(nowLabel(d, f), NOW_TONE[f.now] || 'none')}</td></tr>`,
    )
    .join('');
  const table = scroll(`<table class="t"><thead><tr><th style="width:15%">출처</th><th style="width:7%">구분</th><th style="width:34%">지적</th><th style="width:6%">조건</th><th style="width:14%">위치</th><th style="width:12%">중재</th><th style="width:12%">지금</th></tr></thead><tbody>${rows}</tbody></table>`);
  return `<section class="block" aria-label="지적"><div class="h2row"><h2>지적</h2><span class="small sub">${esc([`${r}회차`, common].filter(Boolean).join(' · '))}</span></div>
<ul class="plain findings">${items.join('') || `<li class="sub">${r}회차 지적 없음${waitingRevs(d, r)}</li>`}</ul>
${fold('findings', open, `지적 전체 ${fs.length}건 <span class="small sub">차단 ${n('blocking')} · 비차단 ${n('nonblocking')} · 범위 밖 ${n('outOfScope')}</span>`, table)}</section>`;
}

// ───────────── 접힌 칸 ─────────────
export function logLines(lines) {
  return (lines || []).map((l) => `<div class="ln k-${esc(l.kind)}"><span class="t">${l.t ? esc(clock(l.t)) : ''}</span>${esc(l.text)}</div>`).join('');
}

export function runningFold(d, { logs = {}, open } = {}) {
  const calls = d.calls.filter((c) => c.status === 'running');
  const head = calls.length ? calls.map((c) => ROLE_KO[c.role] || c.role).join(' · ') : '없음';
  const sub = calls.map((c) => [c.kind === 'shell' ? '셸' : c.model, c.effort, `시작 ${clock(c.startedAt)}`].filter(Boolean).join(' · ')).join(' / ');
  const body = calls
    .map((c) => `<div class="small sub">${callLink(c.n, `#${c.n} ${ROLE_KO[c.role]}`)} · ${c.round}회차</div><div class="log dark" data-log-for="${c.n}">${logLines((logs[c.n] || []).slice(-300)) || '<div class="ln sub">출력 기다리는 중…</div>'}</div>`)
    .join('');
  return `<details class="fold" data-key="running"${openAttr(open, 'running')}><summary>지금 실행 중 · ${esc(head)} ${sub ? `<span class="m small sub">${esc(sub)}</span>` : ''}</summary>${body || '<div class="small sub">진행 중인 호출 없음</div>'}</details>`;
}

export function historyFold(d, { open } = {}) {
  const rows = [...d.calls]
    .sort((a, b) => b.n - a.n)
    .map(
      (c) => `<tr class="click" data-act="call" data-n="${c.n}"><td class="m">${esc(clock(c.startedAt))}</td><td>${c.round}회차</td><td>${esc(ROLE_KO[c.role] || c.role)}${c.attempt > 1 ? ` (재${c.attempt})` : ''}</td><td>${c.status === 'running' ? tag('진행 중', 'run') : c.status === 'ok' ? esc(c.brief) : tag(c.brief, 'bad')}</td><td>${esc(dur(c.ms))}</td><td>${c.usd != null ? esc(`$${c.usd.toFixed(2)}`) : c.kind === 'codex' ? '미상' : '—'}</td></tr>`,
    )
    .join('');
  return `<details class="fold" data-key="history"${openAttr(open, 'history')}><summary>기록 <span class="small sub">호출 ${d.calls.length} · 시각순(최근 먼저)</span></summary>
${scroll(`<table class="t"><thead><tr><th>시각</th><th>회차</th><th>역할</th><th>일</th><th>걸린 시간</th><th>비용</th></tr></thead><tbody>${rows || '<tr><td colspan="6" class="sub">호출 없음</td></tr>'}</tbody></table>`)}</details>`;
}

// ───────────── 오른쪽 칸 ─────────────
/** 변경 파일이 없으면 오른쪽 열을 접어 본문에 폭을 돌려준다 (app.js가 .layout에 붙이는 클래스) */
export const layoutClass = (d) => (d && !d.changes?.files?.length ? 'noside' : '');

/** 변경 파일만 보이고 작업 파일·역할·한도·위치는 접힌 칸 */
export function aside(d, { open } = {}) {
  const t = d.task;
  const role = (r) => [t.roles[r].kind, t.roles[r].model, t.roles[r].effort].filter(Boolean).join(' · ');
  const ch = d.changes;
  // 파일마다 한 줄: 경로 +n −m. 경로는 줄바꿈하지 않고, 좁으면 폴더 부분부터 말줄임(파일 이름은 끝까지 남긴다), 전체 경로는 호버(title).
  // 증감 수·바이너리 표시는 같은 행에 한 덩어리. 관련 조건은 있을 때만 다음 줄에
  const pathHtml = (p) => {
    const i = p.lastIndexOf('/') + 1;
    return `${i ? `<span class="dir">${esc(p.slice(0, i))}</span>` : ''}<span class="base">${esc(p.slice(i))}</span>`;
  };
  const files = ch.files
    .map(
      (f) => `<div class="frow"><a href="#" data-act="file" data-path="${esc(f.path)}" title="${esc(f.path)}">${pathHtml(f.path)}</a><span class="fnum small">${f.add == null ? '<span class="sub">바이너리</span>' : `<span class="add">+${f.add}</span> <span class="del">−${f.del}</span>`}</span>${f.conditions.length ? `<span class="fconds small sub">${esc(f.conditions.join(' '))}</span>` : ''}</div>`,
    )
    .join('');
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
${['impl', 'rev1', 'rev2', 'med'].map((r) => row(ROLE_KO[r], role(r))).join('\n')}
${row('회차', `${d.round} / 최대 ${t.limits.maxRounds}`)}
${row('비용', `${money(d.usd, d.usdUnknown)} / $${t.limits.maxUsd}`)}
${row('호출 제한', `${t.limits.callTimeoutMin}분`)}
</dl></section>
<section><h2>위치</h2><dl>
${row('원본', d.origin, { cls: 'm' })}
${row('기준', short(d.base?.commit), { value: d.base?.commit ?? '', cls: 'm' })}
${row('격리 사본', d.workspace, { cls: 'm' })}
${d.imported ? row('가져옴', [d.imported.mode, d.imported.branch].filter(Boolean).join(' → '), { value: d.imported.branch || d.imported.mode }) : ''}
</dl></section>`;
  return `${ch.files.length ? `<section><h2>변경 파일 <span class="small sub">${ch.files.length} · +${ch.add} −${ch.del}</span></h2><div class="files m">${files}</div><div class="small"><a href="#" data-act="diff-all">전체 diff 보기</a></div></section>` : '<div class="small sub">변경 파일 없음</div>'}
${fold('info', open, '작업 정보', `<div class="info">${info}</div>`)}`;
}

// ───────────── 본문 ─────────────
/** 본문의 칸들(위에서 아래로). 화면은 바뀐 칸만 다시 그린다 */
export function dashboardParts(d, { open, logs } = {}) {
  return [header(d), nowBox(d, { open }), conditionTable(d, { open }), remainingLists(d, { open }), findingList(d, { open }), roundList(d, { open }), runningFold(d, { logs, open }), historyFold(d, { open })];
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
${fold(k('log'), live ? new Set([k('log')]) : open, `출력${live ? ' <span class="s run small">이어 받는 중</span>' : ''}`, `<div class="log dark" data-log-for="${c.n}">${logLines(cd.lines)}</div>`)}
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
  const head = [esc(f.condition ?? '조건 없음'), esc(`${f.severityLabel}${f.criterion ? ` (${f.criterion})` : ''}`), f.location && `<span class="m">${esc(f.location)}</span>`].filter(Boolean).join(' · ');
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
