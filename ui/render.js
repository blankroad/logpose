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
export const ROLE_KO = { impl: '구현', fix: '수정', check: '검사', rev1: '검증1', rev2: '검증2', med: '중재' };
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
const openAttr = (open, key) => (open && open.has(key) ? ' open' : '');
const scroll = (inner) => `<div class="scroll">${inner}</div>`;

// ───────────── 목록 ─────────────
export function taskList(list, selected) {
  const items = (list || []).map((o) => {
    const round = o.round ? `${o.round}회차` : '시작 전';
    return `<a class="${o.id === selected ? 'on' : ''}" href="#/${esc(o.id)}"><span class="tt">${esc(o.title)}</span><span class="small">${tag(`${o.statusText} · ${round}`, STATUS_TONE[o.status] || 'none')}</span><span class="small sub">조건 충족 ${o.met} / ${o.total}</span></a>`;
  });
  return `<div class="navh small sub">작업</div>${items.length ? items.join('') : '<div class="small sub empty">작업 없음 — 오른쪽 위 "새 작업"으로 만든다</div>'}`;
}

// ───────────── 맨 위 ─────────────
export function header(d) {
  const meta = [
    esc(d.id),
    esc(d.repoName),
    `기준 <span class="m">${esc(short(d.base?.commit))}</span>`,
    `경과 ${esc(dur(d.elapsedMs))}`,
    `${esc(money(d.usd, d.usdUnknown))} / $${esc(d.task.limits.maxUsd)}`,
    `호출 ${d.callCount}`,
  ].join(' · ');
  return `<div class="head"><h1>${esc(d.title)}</h1><div class="sub">목적: ${esc(d.task.purpose)}</div><div class="sub small">${meta}</div></div>`;
}

export function nowBox(d) {
  const h = d.headline;
  const buttons = h.actions
    .map((a) => `<button type="button" class="${a.op === 'abort' ? 'danger' : a.op === 'import' ? 'primary' : ''}" data-act="action" data-op="${esc(a.op)}"${a.mode ? ` data-mode="${esc(a.mode)}"` : ''}>${esc(a.label)}</button>`)
    .join('');
  const where = d.round ? `${d.round} / ${d.maxRounds}회차` : `최대 ${d.maxRounds}회차`;
  return `<section class="now ${esc(h.tone)}" aria-label="지금 남은 것">
<div class="big">${esc(h.summary)} <span class="sub">— ${tag(d.statusText, STATUS_TONE[d.status] || 'none')} · ${esc(where)}</span></div>
<div class="kv2"><span class="k">지금 기다리는 것</span><span>${esc(h.waiting)}</span></div>
<div class="kv2"><span class="k">다음 단계</span><span>${esc(h.next)}</span></div>
${buttons ? `<div class="actions">${buttons}</div>` : ''}
</section>`;
}

// ───────────── diff ─────────────
/** 변경 목록의 동일성 키: 비교 tree(내용) + 파일 요약. +/− 수가 같아도 내용이 바뀌면 tree가 달라 키가 바뀐다 */
export const changesKey = (ch) => `${ch?.tree ?? ''}|${JSON.stringify(ch?.files ?? [])}`;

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

/** 패치의 첫 hunk부터 n줄 */
function snippet(patch, n = 40) {
  const ls = String(patch || '').split('\n');
  const at = ls.findIndex((l) => l.startsWith('@@'));
  const body = at >= 0 ? ls.slice(at) : ls;
  return body.length > n ? `${body.slice(0, n).join('\n')}\n…` : body.join('\n');
}

// ───────────── 완료 조건 표 ─────────────
function judgeCell(d, row, role) {
  if (row.verify === 'check' && role !== 'check') return tag('해당 없음', 'none');
  if (!row.cur) return tag('—', 'none');
  const v = row.cur.judges?.[role];
  if (v == null) return d.status === 'RUNNING' && d.running.includes(role) ? tag(role === 'check' ? '실행 중' : '판정 중', 'run') : tag('대기', 'none');
  return tag(...judgeLabel(role, v));
}

function story(d, row, diffs) {
  const items = row.story
    .map((x) => `<li class="${x.tone}"><div class="w">${x.at ? `${esc(clock(x.at))} · ` : ''}${x.round}회차 ${callLink(x.call, ROLE_KO[x.role] || x.role)}</div>${esc(x.text)}</li>`)
    .join('');
  const files = row.files.length
    ? row.files.map((f) => `<div class="m small">${esc(f)}</div><pre class="diff">${diffs && diffs[f] !== undefined ? diffHtml(snippet(diffs[f])) : '불러오는 중…'}</pre>`).join('')
    : '<div class="small sub">이 조건에 연결된 변경 파일 없음</div>';
  return `<div class="story"><ol class="tl">${items || '<li class="none">아직 기록 없음</li>'}</ol><div class="cdiff" data-diff-for="${esc(row.id)}" data-files="${esc(row.files.join('\n'))}">${files}</div></div>`;
}

export function conditionTable(d, { open, diffs } = {}) {
  const rows = d.conditions;
  const curRound = rows[0]?.cur?.round;
  const prevRound = rows[0]?.prev?.round;
  const tally = { met: 0, unmet: 0, checking: 0, have: 0, need: 0 };
  const body = rows
    .map((row) => {
      tally[row.now.status === 'met' ? 'met' : row.now.status === 'unmet' ? 'unmet' : 'checking']++;
      tally.have += row.now.have;
      tally.need += row.now.need;
      const key = `cond:${row.id}`;
      return `<details class="cond" data-key="${esc(key)}"${openAttr(open, key)}><summary class="row">
<div class="id">${esc(row.id)}</div><div class="title">${esc(row.text)}</div>
<div>${row.prev ? condTag(row.prev.status) : tag('—', 'none')}</div>
<div class="r2">${judgeCell(d, row, 'check')}</div><div>${judgeCell(d, row, 'rev1')}</div><div class="r2e">${judgeCell(d, row, 'rev2')}</div>
<div>${condTag(row.now.status)}<span class="why">증거 ${row.now.have}/${row.now.need}</span></div>
</summary>${story(d, row, diffs)}</details>`;
    })
    .join('');
  return `<section class="block" aria-label="완료 조건"><div class="h2row"><h2>완료 조건</h2><span class="small sub">review 조건은 검사 통과 + 검증 2명 충족, check 조건은 검사 통과로 충족. 줄을 누르면 그 조건의 과정이 열린다.</span></div>
${scroll(`<div class="ct">
<div class="row hd"><div></div><div></div><div></div><div class="grp">${curRound ? `${curRound}회차 · 지금` : '지금 회차'}</div><div></div></div>
<div class="row hd hd2"><div>#</div><div>조건</div><div>${prevRound ? `${prevRound}회차 끝` : '직전 회차'}</div><div class="r2">검사</div><div>검증1</div><div class="r2e">검증2</div><div>지금 상태</div></div>
${body}
<div class="row foot"><div></div><div class="sub">합계</div><div></div><div class="r2 r2e span3">증거 ${tally.have} / ${tally.need}</div><div>충족 ${tally.met} · 확인 중 ${tally.checking} · 미충족 ${tally.unmet}</div></div>
</div>`)}</section>`;
}

// ───────────── 회차 표 ─────────────
function countText(map) {
  const vs = Object.values(map || {});
  const n = (s) => vs.filter((v) => v === s).length;
  return [['충족', n('met')], ['확인 중', n('checking')], ['미충족', n('unmet')]]
    .filter(([, k]) => k)
    .map(([l, k]) => `${l} ${k}`)
    .join(' · ');
}
const OUTCOME = { READY: ['통합 준비됨', 'ok'], LIMIT: ['한도 도달', 'bad'], next: ['다음 회차로', 'none'] };

export function roundTable(d) {
  const rows = d.rounds
    .map((r) => {
      if (r.planned) {
        return `<tr class="dim"><th scope="row">${r.round}회차<div class="small">${r.last ? '마지막' : '남은 회차'}</div></th><td>이전 회차 중재가 차단을 남길 때만</td><td>—</td><td>${r.last ? '여기서도 차단이 남으면 한도 도달로 끝남' : ''}</td></tr>`;
      }
      const aimed =
        r.aimed.kind === 'impl'
          ? '완료 조건 전체 (첫 구현)'
          : `${r.aimed.fixes.map((f) => `<div>${esc(`${f.id}${f.condition ? ` → ${f.condition}` : ''}: ${f.instruction}`)}</div>`).join('')}<div class="small sub">이 항목 밖은 고치지 않음</div>`;
      const steps = r.steps
        .map((s) => `<span>${callLink(s.n, `${ROLE_KO[s.role] || s.role}${s.attempt > 1 ? `(재${s.attempt})` : ''}`)} ${s.status === 'running' ? tag('진행 중', 'run') : esc(s.brief)}${s.ms != null ? ` <span class="sub">${esc(dur(s.ms))}</span>` : ''}</span>`)
        .concat(r.pending.map((p) => `<span class="sub">${esc(ROLE_KO[p] || p)} 대기</span>`))
        .join('');
      const changes = (r.result.changes || []).filter((c) => c.from).map((c) => `${c.id} ${COND[c.from]?.[0] || c.from}→${COND[c.to]?.[0] || c.to}`);
      const unfinished = {
        running: ['진행 중', 'run'],
        blocked: [`막힘 · ${d.blocked?.label || '사유 미상'}`, 'bad'],
        aborted: ['중단됨', 'none'],
      }[r.state] || [d.statusText, 'none'];
      const outcome = r.result.outcome ? tag(...(OUTCOME[r.result.outcome] || [r.result.outcome, 'none'])) : tag(...unfinished);
      const result = `<div>${esc(countText(r.result.conditions))}</div>
<div class="small sub">${changes.length ? `변화: ${esc(changes.join(', '))}<br>` : ''}새 지적 ${r.result.newFindings} (차단 ${r.result.blocking})${r.result.fixes != null ? ` · 수정 ${r.result.fixes}건` : ''}</div><div class="small">${outcome}</div>`;
      const when = r.current ? tag('진행 중', 'run') : esc(dur(r.ms));
      return `<tr class="${r.current ? 'cur' : ''}"><th scope="row">${r.round}회차<div class="small">${when}</div></th><td>${aimed}</td><td><div class="steps">${steps}</div><div class="small sub">${esc(money(r.usd, r.usdUnknown))}</div></td><td>${result}</td></tr>`;
    })
    .join('');
  return `<section class="block" aria-label="회차별 과정"><div class="h2row"><h2>회차별 과정</h2><span class="small sub">각 회차가 풀려던 것과 실제로 풀린 것. 단계를 누르면 그 호출의 지시·반환·출력이 열린다.</span></div>
${scroll(`<table class="t"><thead><tr><th style="width:10%">회차</th><th style="width:26%">풀려던 것</th><th style="width:36%">거친 단계</th><th style="width:28%">결과 · 남긴 것</th></tr></thead><tbody>${rows || '<tr class="dim"><td colspan="4">아직 회차 없음</td></tr>'}</tbody></table>`)}</section>`;
}

// ───────────── 남은 것 두 목록 ─────────────
export function remainingLists(d) {
  const R = d.remaining;
  const toReady = [];
  for (const role of ['check', 'rev1', 'rev2']) {
    const ids = R.toReady.waiting.filter((w) => w.missing.includes(role)).map((w) => w.id);
    if (!ids.length) continue;
    const who = role === 'check' ? '검사가' : role === 'rev2' ? '검증2가' : '검증1이';
    const live = d.status === 'RUNNING' && d.running.includes(role) ? ' <span class="s run">진행 중</span>' : '';
    toReady.push(`${esc(`${who} ${ids.join('·')} ${role === 'check' ? '결과' : '판정'} 반환`)}${live}`);
  }
  const cur = d.rounds.filter((r) => !r.planned).at(-1);
  if (d.status === 'RUNNING' && cur && !cur.steps.some((s) => s.role === 'med' && s.status === 'ok')) {
    toReady.push(`${esc(`중재가 ${cur.round}회차 지적을 판정`)} <span class="sub">(차단 0건이면 통합 준비됨)</span>${d.running.includes('med') ? ' <span class="s run">진행 중</span>' : ''}`);
  }
  for (const l of R.toReady.openFixes) {
    const f = d.findings.find((x) => x.id === l.id);
    toReady.push(`<a href="#" data-act="finding" data-id="${esc(l.id)}">${esc(`${l.id} ${l.condition ?? '-'} ${f?.nowLabel || l.now}: ${l.text}`)}</a>`);
  }
  if (d.status === 'BLOCKED') toReady.push(esc(`막힘 해결 뒤 다시 시도 (${d.blocked?.label || ''})`));
  const outside = R.outside.map((l) => {
    const f = d.findings.find((x) => x.id === l.id);
    return `<a href="#" data-act="finding" data-id="${esc(l.id)}">${esc(`${WHY_KO[l.why] || l.why}: ${l.text} (${l.id}, ${l.condition ?? '조건 없음'}, ${f?.sourceLabel || `${l.round}회차`})`)}</a>`;
  });
  const ul = (xs, empty) => `<ul class="plain">${xs.length ? xs.map((x) => `<li>${x}</li>`).join('') : `<li class="sub">${empty}</li>`}</ul>`;
  return `<section class="two" aria-label="남은 것">
<div><h2>통합 준비됨까지 남은 것</h2>${ul(toReady, d.status === 'READY' || d.status === 'DONE' ? '없음 — 통합 준비됨' : '없음')}</div>
<div><h2>조건 밖으로 남는 것 <span class="small sub">가져올 때 참고</span></h2>${ul(outside, '없음')}</div>
</section>`;
}

// ───────────── 지적 표 ─────────────
export function findingTable(d) {
  const fs = d.findings;
  const n = (s) => fs.filter((f) => f.severity === s).length;
  const rows = fs
    .map(
      (f) => `<tr class="click" data-act="finding" data-id="${esc(f.id)}"><td class="m">${esc(f.id)}</td><td><a href="#" data-act="finding" data-id="${esc(f.id)}">${esc(f.text)}</a></td><td class="m">${esc(f.condition ?? '—')}</td><td class="m">${esc(f.location || '—')}</td><td>${esc(f.sourceLabel)}</td><td>${f.decision ? tag(f.decisionLabel, f.decision.decision === 'fix' ? 'bad' : 'none') : tag(`${f.decisionLabel} (${f.severityLabel})`, 'none')}</td><td>${tag(f.nowLabel, NOW_TONE[f.now] || 'none')}</td></tr>`,
    )
    .join('');
  return `<section class="block" aria-label="지적"><div class="h2row"><h2>지적</h2><span class="small sub">${fs.length ? `차단 ${n('blocking')} · 비차단 ${n('nonblocking')} · 범위 밖 ${n('outOfScope')}` : '지적 없음'}</span></div>
${fs.length ? scroll(`<table class="t"><thead><tr><th style="width:9%">#</th><th style="width:33%">지적</th><th style="width:7%">조건</th><th style="width:14%">위치</th><th style="width:12%">출처</th><th style="width:12%">중재 판정</th><th style="width:13%">지금</th></tr></thead><tbody>${rows}</tbody></table>`) : ''}</section>`;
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
export function aside(d) {
  const t = d.task;
  const role = (r) => [t.roles[r].kind, t.roles[r].model, t.roles[r].effort].filter(Boolean).join(' · ');
  const ch = d.changes;
  // 파일마다 한 덩어리: 경로 줄(어디서든 줄바꿈) + 조건·+/− 줄(좁으면 다음 줄로 넘김). 고정 폭 트랙을 쓰지 않아 숫자가 잘리지 않는다
  const files = ch.files
    .map(
      (f) => `<div class="frow"><a href="#" data-act="file" data-path="${esc(f.path)}">${esc(f.path)}</a><div class="fmeta small"><span class="sub fconds">${esc(f.conditions.join(' ') || '—')}</span>${f.add == null ? '<span class="sub">바이너리</span>' : `<span class="add">+${f.add}</span><span class="del">−${f.del}</span>`}</div></div>`,
    )
    .join('');
  return `<section><h2>작업 파일</h2><dl>
<dt>목적</dt><dd>${esc(t.purpose)}</dd>
<dt>완료 조건</dt><dd>${esc(t.conditions.map((c) => c.id).join(' '))} <span class="sub">(가운데 표)</span></dd>
<dt>비범위</dt><dd>${esc(t.nonScope.join(', ') || '없음')}</dd>
<dt>소유 경로</dt><dd class="m">${esc(t.owned.join(' · '))}</dd>
<dt>검사 명령</dt><dd class="m">${esc(t.check)}</dd>
</dl></section>
<section><h2>역할 · 한도</h2><dl>
${['impl', 'rev1', 'rev2', 'med'].map((r) => `<dt>${ROLE_KO[r]}</dt><dd>${esc(role(r))}</dd>`).join('\n')}
<dt>회차</dt><dd>${d.round} / 최대 ${t.limits.maxRounds}</dd>
<dt>비용</dt><dd>${esc(money(d.usd, d.usdUnknown))} / $${esc(t.limits.maxUsd)}</dd>
<dt>호출 제한</dt><dd>${esc(t.limits.callTimeoutMin)}분</dd>
</dl></section>
<section><h2>변경 파일 <span class="small sub">${ch.files.length} · +${ch.add} −${ch.del}</span></h2>${ch.files.length ? `<div class="files m">${files}</div><div class="small"><a href="#" data-act="diff-all">전체 diff 보기</a></div>` : '<div class="small sub">아직 없음</div>'}</section>
<section><h2>위치</h2><div class="m small wrap">원본 ${esc(d.origin)}<br>격리 사본 ${esc(d.workspace)}</div>${d.imported ? `<div class="small">가져옴: ${esc(d.imported.mode)}${d.imported.branch ? ` → ${esc(d.imported.branch)}` : ''}</div>` : ''}</section>`;
}

// ───────────── 본문 ─────────────
export function dashboard(d, { open, diffs, logs } = {}) {
  return [header(d), nowBox(d), conditionTable(d, { open, diffs }), roundTable(d), remainingLists(d), findingTable(d), runningFold(d, { logs, open }), historyFold(d, { open })].join('\n');
}

// ───────────── 상세 패널 ─────────────
export function callPanel(cd) {
  const c = cd.call;
  const tok = c.tokens ? `입력 ${c.tokens.input} · 출력 ${c.tokens.output}` : '—';
  const cost = c.usd != null ? `$${c.usd.toFixed(2)}` : c.kind === 'codex' ? '미상' : '—';
  const result = cd.result != null ? JSON.stringify(cd.result, null, 2) : cd.raw != null ? cd.raw : '(아직 없음)';
  return `<div class="ph"><div class="small sub">${c.round}회차 › ${esc(ROLE_KO[c.role] || c.role)}${c.attempt > 1 ? ` (재시도 ${c.attempt})` : ''}</div><h2>${esc(ROLE_KO[c.role] || c.role)} 호출 #${c.n} · ${esc(c.kind === 'shell' ? '검사 명령' : c.model)}</h2></div>
<dl class="kv">
<dt>상태</dt><dd>${tag(CALL_KO[c.status] || c.status, c.status === 'ok' ? 'ok' : c.status === 'running' ? 'run' : 'bad')}${c.error ? ` <span class="small">${esc(c.error)}</span>` : ''}</dd>
<dt>모델</dt><dd class="m">${esc([c.kind, c.model, c.effort].filter(Boolean).join(' · '))}</dd>
<dt>세션</dt><dd class="m">${esc(c.sessionId || '—')}</dd>
<dt>시간</dt><dd>${esc(clock(c.startedAt))} → ${esc(c.endedAt ? clock(c.endedAt) : '진행 중')} (${esc(dur(c.ms))})</dd>
<dt>토큰</dt><dd>${esc(tok)}</dd>
<dt>비용</dt><dd>${esc(cost)}</dd>
<dt>종료 코드</dt><dd>${esc(c.exit ?? '—')}</dd>
</dl>
<h3>보낸 지시</h3><pre class="raw">${esc(cd.prompt)}</pre>
<h3>${cd.raw != null && cd.result == null ? '반환 원문 (해석 실패)' : '구조화 반환'}</h3><pre class="raw">${esc(result)}</pre>
<h3>출력${c.status === 'running' ? ' <span class="s run small">이어 받는 중</span>' : ''}</h3><div class="log dark" data-log-for="${c.n}">${logLines(cd.lines)}</div>`;
}

const FJ = { check: { met: '통과', unmet: '실패' }, rev: { met: '충족', unmet: '미충족', unknown: '판정 없음' } };
export function findingPanel(d, id) {
  const f = d.findings.find((x) => x.id === id);
  if (!f) return `<div class="ph"><h2>지적 ${esc(id)}</h2></div><p class="sub">이 작업에 없는 지적</p>`;
  const raw = `<dl class="kv"><dt>조건</dt><dd class="m">${esc(f.condition ?? '—')}</dd><dt>심각도</dt><dd>${esc(f.severityLabel)}${f.criterion ? ` (${esc(f.criterion)})` : ''}</dd><dt>위치</dt><dd class="m">${esc(f.location || '—')}</dd><dt>내용</dt><dd>${esc(f.text)}</dd><dt>이유</dt><dd>${esc(f.reason || '—')}</dd><dt>재현</dt><dd>${esc(f.repro || '—')}</dd><dt>검증자 id</dt><dd class="m">${esc(f.agentId || '—')}</dd></dl>`;
  const steps = [
    `<li class="${f.severity === 'blocking' ? 'bad' : 'none'}"><div class="w">검증 원문 · ${esc(f.sourceLabel)}${f.reviewCall ? ` · ${callLink(f.reviewCall, `호출 #${f.reviewCall}`)}` : ''}</div>${raw}</li>`,
    `<li class="${f.decision?.decision === 'fix' ? 'bad' : 'none'}"><div class="w">중재 판정${f.medCall ? ` · ${callLink(f.medCall, `호출 #${f.medCall}`)}` : ''}</div>${f.decision ? `${esc(f.decisionLabel)} — ${esc(f.decision.reason || '')}` : esc(f.decisionLabel)}</li>`,
  ];
  if (f.fix) steps.push(`<li class="none"><div class="w">수정 지시 · ${f.fix.round}회차${f.fixCall ? ` · ${callLink(f.fixCall, `호출 #${f.fixCall}`)}` : ''}</div>${esc(`${f.fix.id}: ${f.fix.instruction}`)}</li>`);
  if (f.followUp) {
    const j = f.followUp.judges || {};
    const lab = (k) => (j[k] == null ? '대기' : (k === 'check' ? FJ.check : FJ.rev)[j[k]] || j[k]);
    const ev = f.followUp.evidence || {};
    const evs = ['rev1', 'rev2'].filter((k) => ev[k]).map((k) => `${ROLE_KO[k]}: ${ev[k]}`);
    steps.push(`<li class="${NOW_TONE[f.now] || 'none'}"><div class="w">재검증 · ${f.followUp.round}회차</div>${esc(`검사 ${lab('check')} · 검증1 ${lab('rev1')} · 검증2 ${lab('rev2')}`)} → ${tag(f.nowLabel, NOW_TONE[f.now] || 'none')}${evs.length ? `<div class="small sub">${esc(evs.join(' / '))}</div>` : ''}</li>`);
  } else steps.push(`<li class="${NOW_TONE[f.now] || 'none'}"><div class="w">지금</div>${tag(f.nowLabel, NOW_TONE[f.now] || 'none')}</li>`);
  return `<div class="ph"><div class="small sub">${esc(f.sourceLabel)} › 지적 ${esc(f.id)}</div><h2>${esc(f.text)}</h2></div><ol class="tl">${steps.join('')}</ol>`;
}

export function diffPanel(file, patch, truncated = false) {
  return `<div class="ph"><div class="small sub">변경 파일 · 시작 상태 대비</div><h2 class="m">${esc(file || '전체 diff')}</h2></div><pre class="diff">${diffHtml(patch) || '(변경 없음)'}</pre>${truncated ? '<div class="small sub">너무 길어 잘림</div>' : ''}`;
}

// ───────────── 새 작업 ─────────────
const ROLES = ['impl', 'rev1', 'rev2', 'med'];
const LIMITS = [
  ['maxRounds', '최대 회차', '3'],
  ['maxUsd', '비용 한도($)', '5'],
  ['callTimeoutMin', '호출 제한(분)', '20'],
];

export function newTaskForm({ mode = 'form', json = '', values = {}, conditions = 1, errors = [] } = {}) {
  const used = new Set();
  const errFor = (name) => {
    used.add(name);
    return errors
      .filter((e) => e.field === name)
      .map((e) => `<div class="ferr" data-err-for="${esc(name)}">${esc(e.message)}</div>`)
      .join('');
  };
  const v = (name) => esc(values[name] ?? '');
  const input = (name, attrs = '') => `<input name="${esc(name)}" value="${v(name)}"${attrs}>${errFor(name)}`;
  const area = (name, rows, attrs = '') => `<textarea name="${esc(name)}" rows="${rows}"${attrs}>${v(name)}</textarea>${errFor(name)}`;
  const select = (name, opts) => `<select name="${esc(name)}">${opts.map((o) => `<option${(values[name] ?? opts[0]) === o ? ' selected' : ''}>${o}</option>`).join('')}</select>${errFor(name)}`;
  const field = (label, html) => `<label class="f"><span>${label}</span>${html}</label>`;

  let body;
  if (mode === 'json') {
    body = `<label class="f"><span>작업 파일 JSON (DESIGN.md 2 형식)</span><textarea name="json" rows="24" spellcheck="false" class="m">${esc(json)}</textarea></label>`;
  } else {
    const conds = Array.from({ length: Math.max(1, conditions) }, (_, i) => {
      const p = `conditions[${i}]`;
      if (values[`${p}.id`] === undefined) values = { ...values, [`${p}.id`]: `C${i + 1}` };
      return `<div class="crow"><div>${input(`${p}.id`, ' class="m" size="4" aria-label="조건 id"')}</div><div>${input(`${p}.text`, ' placeholder="조건 문장" aria-label="조건 문장"')}</div><div>${select(`${p}.verify`, ['review', 'check'])}</div><button type="button" class="ghost" data-act="cond-del" data-i="${i}" aria-label="조건 ${i + 1} 빼기">×</button></div>`;
    }).join('');
    const roles = ROLES.map(
      (r) => `<div class="rrow"><span>${ROLE_KO[r === 'impl' ? 'impl' : r]}</span><div>${select(`roles.${r}.kind`, ['claude', 'codex'])}</div><div>${input(`roles.${r}.model`, ' placeholder="모델" aria-label="모델" class="m"')}</div><div>${input(`roles.${r}.effort`, ' placeholder="effort(선택)" aria-label="effort" class="m"')}</div></div>`,
    ).join('');
    const limits = LIMITS.map(([k, label, ph]) => field(label, input(`limits.${k}`, ` inputmode="decimal" placeholder="${ph}"`))).join('');
    body = `${field('제목', input('title'))}
${field('저장소 경로', input('repo', ' class="m" placeholder="/home/dev/api-server"'))}
${field('목적', area('purpose', 2))}
<fieldset><legend>완료 조건</legend>${conds}<button type="button" class="ghost" data-act="cond-add">조건 추가</button></fieldset>
${field('소유 경로 (한 줄에 하나)', area('owned', 3, ' class="m" placeholder="src/**"'))}
${field('비범위 (한 줄에 하나, 선택)', area('nonScope', 2))}
${field('검사 명령', input('check', ' class="m" placeholder="npm test"'))}
<fieldset><legend>역할 (작업마다 확인한 에이전트)</legend>${roles}</fieldset>
<fieldset class="limits"><legend>한도</legend>${limits}</fieldset>`;
  }
  const general = errors.filter((e) => !used.has(e.field));
  return `<div class="ph"><h2>새 작업</h2></div>
<div class="tabs" role="tablist"><button type="button" role="tab" aria-selected="${mode === 'form'}" class="${mode === 'form' ? 'on' : ''}" data-act="form-mode" data-mode="form">폼</button><button type="button" role="tab" aria-selected="${mode === 'json'}" class="${mode === 'json' ? 'on' : ''}" data-act="form-mode" data-mode="json">JSON 붙여 넣기</button></div>
${general.length ? `<ul class="errs">${general.map((e) => `<li>${esc(e.field)}: ${esc(e.message)}</li>`).join('')}</ul>` : ''}
<form id="newtask" data-mode="${esc(mode)}" novalidate>${body}<div class="actions"><button type="submit" class="primary">만들고 실행</button></div></form>`;
}

/** 폼 값(이름 → 문자열) → 작업 파일 객체. 숫자가 아닌 한도 값은 그대로 넘겨 서버가 오류로 알려 준다 */
export function taskFromForm(fields) {
  const lines = (s) =>
    String(s ?? '')
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean);
  const idx = [...new Set(Object.keys(fields).map((k) => /^conditions\[(\d+)\]\./.exec(k)?.[1]).filter((x) => x !== undefined))].map(Number).sort((a, b) => a - b);
  const roles = {};
  for (const r of ROLES) {
    roles[r] = { kind: fields[`roles.${r}.kind`] ?? '', model: fields[`roles.${r}.model`] ?? '' };
    const e = String(fields[`roles.${r}.effort`] ?? '').trim();
    if (e) roles[r].effort = e;
  }
  const limits = {};
  for (const [k] of LIMITS) {
    const s = String(fields[`limits.${k}`] ?? '').trim();
    if (!s) continue;
    const n = Number(s);
    limits[k] = Number.isFinite(n) ? n : s;
  }
  return {
    title: fields.title ?? '',
    repo: fields.repo ?? '',
    purpose: fields.purpose ?? '',
    check: fields.check ?? '',
    owned: lines(fields.owned),
    nonScope: lines(fields.nonScope),
    conditions: idx.map((i) => ({ id: fields[`conditions[${i}].id`] ?? '', text: fields[`conditions[${i}].text`] ?? '', verify: fields[`conditions[${i}].verify`] ?? '' })),
    roles,
    limits,
  };
}
