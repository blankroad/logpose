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

// ───────────── 라벨 ─────────────
export const ROLE_KO = { impl: '구현', fix: '수정', check: '검사', rev1: '검증1', rev2: '검증2', med: '중재', lint: '린트', lintStart: '린트(시작 상태)' };
const CALL_KO = { running: '진행 중', ok: '완료', invalid: '형식 오류', failed: '실패', timeout: '시간 초과', aborted: '중단', interrupted: '끊김', blocked: '진행 불가' };
const COND = { met: ['충족', 'ok'], unmet: ['미충족', 'bad'], checking: ['확인 중', 'run'], 'n/a': ['시작 전', 'none'] };
const STATUS_TONE = { RUNNING: 'run', READY: 'ok', DONE: 'ok', LIMIT: 'bad', BLOCKED: 'bad', ABORTED: 'none' };
const NOW_TONE = { resolved: 'ok', unresolved: 'bad', open: 'bad', checking: 'run', pending: 'run', applied: 'run' };
const SEV_KO = { blocking: '차단', nonblocking: '비차단', outOfScope: '범위 밖' };
const WHY_KO = { hold: '보류', record: '기록', nonblocking: '비차단(중재 전)', outOfScope: '범위 밖(중재 전)', blocking: '차단(중재 전)' };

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

export function nowBox(d, { open } = {}) {
  const h = d.headline;
  const buttons = h.actions
    .map((a) => `<button type="button" class="${a.op === 'abort' ? 'danger' : a.op === 'import' ? 'primary' : ''}" data-act="action" data-op="${esc(a.op)}"${a.mode ? ` data-mode="${esc(a.mode)}"` : ''}>${esc(a.label)}</button>`)
    .join('');
  return `<section class="now ${esc(h.tone)}" aria-label="지금">
<div class="nowh"><div class="big">조건 충족 ${d.met} / ${d.total} <span class="sub">확인 중 ${d.checking} · 미충족 ${d.unmet}</span></div>${buttons ? `<div class="actions">${buttons}</div>` : ''}</div>
<div class="kv2"><span class="k">지금 기다리는 것</span><ul class="plain">${h.waits.map((w, i) => `<li>${more(w, `wait:${i}`, open)}</li>`).join('')}</ul></div>
<div class="kv2"><span class="k">다음 단계</span><span>${esc(h.next)}</span></div>
${lintLine(d, { open })}</section>`;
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
function judgeCell(d, row, role) {
  if (row.verify === 'check' && role !== 'check') return tag('해당 없음', 'none');
  if (!row.cur) return tag('—', 'none');
  const v = row.cur.judges?.[role];
  if (v == null) return d.status === 'RUNNING' && d.running.includes(role) ? tag(role === 'check' ? '실행 중' : '판정 중', 'run') : tag('대기', 'none');
  return tag(...judgeLabel(role, v));
}

function story(row, { open }) {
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
  return `<div class="story"><div class="ctext">${esc(row.text)}</div><ol class="tl">${items || '<li class="none">아직 기록 없음</li>'}</ol><div>${files}</div></div>`;
}

export function conditionTable(d, { open } = {}) {
  const rows = d.conditions;
  const curRound = rows[0]?.cur?.round;
  const body = rows
    .map((row) => {
      const key = `cond:${row.id}`;
      return `<details class="cond" data-key="${esc(key)}"${openAttr(open, key)}><summary class="row">
<div class="id">${esc(row.id)}</div><div class="title" title="${esc(row.text)}">${esc(row.text)}</div>
<div>${condTag(row.now.status)}</div><div class="sub">${row.now.have}/${row.now.need}</div>
<div class="j">${judgeCell(d, row, 'check')}</div><div class="j">${judgeCell(d, row, 'rev1')}</div><div class="j">${judgeCell(d, row, 'rev2')}</div>
</summary>${story(row, { open })}</details>`;
    })
    .join('');
  return `<section class="block" aria-label="완료 조건"><div class="h2row"><h2>완료 조건</h2>${curRound ? `<span class="small sub">${curRound}회차 기준</span>` : ''}</div>
${scroll(`<div class="ct">
<div class="row hd"><div>#</div><div>조건</div><div>지금</div><div>증거</div><div>검사</div><div>검증1</div><div>검증2</div></div>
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
export function remainingLists(d, { open } = {}) {
  const R = d.remaining;
  const toReady = [];
  for (const role of ['check', 'rev1', 'rev2']) {
    const ids = R.toReady.waiting.filter((w) => w.missing.includes(role)).map((w) => w.id);
    if (!ids.length) continue;
    const who = role === 'check' ? '검사가' : role === 'rev2' ? '검증2가' : '검증1이';
    const live = d.status === 'RUNNING' && d.running.includes(role) ? ' <span class="s run">진행 중</span>' : '';
    toReady.push(`<li>${esc(`${who} ${ids.join('·')} ${role === 'check' ? '결과' : '판정'} 반환`)}${live}</li>`);
  }
  const cur = d.rounds.filter((r) => !r.planned).at(-1);
  if (d.status === 'RUNNING' && cur && !cur.steps.some((s) => s.role === 'med' && s.status === 'ok')) {
    toReady.push(`<li>${esc(`중재가 ${cur.round}회차 지적을 판정`)} <span class="sub">(차단 0건이면 통합 준비됨)</span>${d.running.includes('med') ? ' <span class="s run">진행 중</span>' : ''}</li>`);
  }
  // 수정 항목마다 한 줄(여러 지적을 묶은 항목도). 이번 회차에서 이미 풀린 지적은 남은 것이 아니다
  const fixes = new Map();
  for (const l of R.toReady.openFixes) {
    if (l.now === 'resolved' || l.now === 'applied') continue;
    const id = l.fix?.id ?? l.id;
    fixes.set(id, [...(fixes.get(id) || []), l]);
  }
  for (const [id, ls] of fixes) {
    const conds = uniq(ls.map((l) => l.condition).filter(Boolean)).join('·');
    const now = uniq(ls.map((l) => l.now)).map((s) => tag(d.findings.find((f) => f.now === s)?.nowLabel || s, NOW_TONE[s] || 'none'));
    toReady.push(bullet(ls[0].fix?.say ?? ls[0].say, `left:${id}`, open, { meta: [findingLink(ls[0].id, id), esc(conds), ...now].filter(Boolean).join(' · ') }));
  }
  // 린트 새 위반: 지금 채택된 중재 회차의 린트 결과 줄마다 원문 (READY·DONE이면 서버가 비워 보낸다). 많으면 앞 몇 줄만, 나머지는 접힌 칸
  const lintLeft = (R.toReady.lint || []).map((x) => x.line);
  toReady.push(lintBullets(lintLeft.slice(0, LINT_SHOWN), 'left:lint', open));
  if (lintLeft.length > LINT_SHOWN) {
    toReady.push(`<li>${fold('left:lint:all', open, `린트 새 위반 전체 ${lintLeft.length}줄`, `<ul class="plain">${lintBullets(lintLeft, 'left:lint:all', open)}</ul>`)}</li>`);
  }
  if (d.status === 'BLOCKED') toReady.push(`<li>${esc(`막힘 해결 뒤 다시 시도${d.blocked ? ` (${d.blocked.label})` : ''}`)}</li>`);
  const outside = R.outside.map((l) => bullet(l.say, `outside:${l.id}`, open, { meta: [findingLink(l.id), esc(l.condition ?? '조건 없음'), esc(WHY_KO[l.why] || l.why)].join(' · ') }));
  return `<section class="block" aria-label="남은 것"><h2>통합 준비됨까지 남은 것</h2>
<ul class="plain">${toReady.join('') || `<li class="sub">${d.status === 'READY' || d.status === 'DONE' ? '없음 — 통합 준비됨' : '없음'}</li>`}</ul>
${outside.length ? fold('outside', open, `조건 밖으로 남는 것 ${outside.length}건`, `<ul class="plain">${outside.join('')}</ul>`) : ''}</section>`;
}

// ───────────── 지적 ─────────────
const ACTIVE = ['open', 'checking', 'unresolved', 'pending'];

/** 지금 손이 가는 지적만 불릿, 전체 표는 접힌 칸. 어느 쪽이든 요약을 누르면 원문, 번호를 누르면 상세 패널 */
export function findingList(d, { open } = {}) {
  const fs = d.findings;
  if (!fs.length) return '<section class="block" aria-label="지적"><div class="h2row"><h2>지적</h2><span class="small sub">지적 없음</span></div></section>';
  const active = fs.filter((f) => ACTIVE.includes(f.now)).map((f) => bullet(f.say, `finding:${f.id}`, open, { meta: [findingLink(f.id), esc(f.condition ?? '조건 없음'), esc(f.location), tag(f.nowLabel, NOW_TONE[f.now] || 'none')].filter(Boolean).join(' · ') }));
  const n = (s) => fs.filter((f) => f.severity === s).length;
  const rows = fs
    .map(
      (f) => `<tr><td class="m">${findingLink(f.id)}</td><td>${more(f.say, `findings:${f.id}`, open)}</td><td class="m">${esc(f.condition ?? '—')}</td><td class="m">${esc(f.location || '—')}</td><td>${esc(f.sourceLabel)}</td><td>${f.decision ? tag(f.decisionLabel, f.decision.decision === 'fix' ? 'bad' : 'none') : tag(`${f.decisionLabel} (${f.severityLabel})`, 'none')}</td><td>${tag(f.nowLabel, NOW_TONE[f.now] || 'none')}</td></tr>`,
    )
    .join('');
  const table = scroll(`<table class="t"><thead><tr><th style="width:9%">#</th><th style="width:33%">지적</th><th style="width:7%">조건</th><th style="width:14%">위치</th><th style="width:12%">출처</th><th style="width:12%">중재 판정</th><th style="width:13%">지금</th></tr></thead><tbody>${rows}</tbody></table>`);
  return `<section class="block" aria-label="지적"><h2>지적</h2>
<ul class="plain">${active.join('') || '<li class="sub">지금 손이 갈 지적 없음</li>'}</ul>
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
/** 변경 파일만 보이고 작업 파일·역할·한도·위치는 접힌 칸 */
export function aside(d, { open } = {}) {
  const t = d.task;
  const role = (r) => [t.roles[r].kind, t.roles[r].model, t.roles[r].effort].filter(Boolean).join(' · ');
  const ch = d.changes;
  // 파일마다 한 덩어리: 경로 줄(어디서든 줄바꿈) + 조건·+/− 줄(좁으면 다음 줄로 넘김). 고정 폭 트랙을 쓰지 않아 숫자가 잘리지 않는다
  const files = ch.files
    .map(
      (f) => `<div class="frow"><a href="#" data-act="file" data-path="${esc(f.path)}">${esc(f.path)}</a><div class="fmeta small"><span class="sub fconds">${esc(f.conditions.join(' ') || '—')}</span>${f.add == null ? '<span class="sub">바이너리</span>' : `<span class="add">+${f.add}</span><span class="del">−${f.del}</span>`}</div></div>`,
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
  return `<section><h2>변경 파일 <span class="small sub">${ch.files.length} · +${ch.add} −${ch.del}</span></h2>${ch.files.length ? `<div class="files m">${files}</div><div class="small"><a href="#" data-act="diff-all">전체 diff 보기</a></div>` : '<div class="small sub">아직 없음</div>'}</section>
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
  } else steps.push(`<li class="${NOW_TONE[f.now] || 'none'}"><div class="w">지금</div>${tag(f.nowLabel, NOW_TONE[f.now] || 'none')}</li>`);
  return `<div class="ph"><div class="small sub">${esc(f.sourceLabel)} › 지적 ${esc(f.id)}</div><h2>${esc(f.say.brief)}</h2></div><ol class="tl">${steps.join('')}</ol>`;
}

export function diffPanel(file, patch, truncated = false) {
  return `<div class="ph"><div class="small sub">변경 파일 · 시작 상태 대비</div><h2 class="m">${esc(file || '전체 diff')}</h2></div><pre class="diff">${diffHtml(patch) || '(변경 없음)'}</pre>${truncated ? '<div class="small sub">너무 길어 잘림</div>' : ''}`;
}
