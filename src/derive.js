// 앱이 계산하는 상태 (DESIGN.md 5). 모두 상태 객체 하나를 입력으로 받는 순수 함수다.
// 세는 것은 채택된 호출(round의 역할 칸이 가리키는 status 'ok' 호출)의 구조화 반환과 검사 결과뿐이다.

const resultOf = (st, n) => {
  if (n == null) return null;
  const c = st.calls.find((x) => x.n === n);
  return c && c.status === 'ok' ? c.result : null;
};

/** 린트 관문 결과(그 회차의 lint 호출 result) 또는 null */
export const lintResult = (st, round) => (round ? resultOf(st, round.lint) : null);

/** 마지막 린트 결과: { round, call, result } | null (lint가 있는 작업에서 관문을 지난 마지막 회차) */
export function lastLint(st) {
  const round = [...st.rounds].reverse().find((r) => lintResult(st, r));
  return round ? { round: round.n, call: round.lint, result: lintResult(st, round) } : null;
}

/** 그 회차 중재에서 fix로 남은 차단 지적의 조건 id 집합 */
function fixedBlocking(st, round) {
  const med = resultOf(st, round.med);
  if (!med) return new Set();
  const findings = [...(resultOf(st, round.rev1)?.findings || []), ...(resultOf(st, round.rev2)?.findings || [])];
  const byId = new Map(findings.map((f) => [f.id, f]));
  const out = new Set();
  for (const d of med.decisions) {
    const f = byId.get(d.finding);
    if (d.decision === 'fix' && f?.severity === 'blocking' && f.condition) out.add(f.condition);
  }
  return out;
}

/**
 * 회차 r의 조건별 상태: [{ id, verify, status: met|unmet|checking, have, need, judges:{check, rev1, rev2} }]
 * judges 값: met | unmet | unknown | null(아직). check 조건은 검사만(need 1), review 조건은 검사·검증1·검증2(need 3).
 */
export function conditionRound(st, r) {
  const round = st.rounds.find((x) => x.n === r);
  if (!round) return st.task.conditions.map((c) => ({ id: c.id, verify: c.verify, status: 'n/a', have: 0, need: c.verify === 'check' ? 1 : 3, judges: { check: null, rev1: null, rev2: null } }));
  const chk = resultOf(st, round.check);
  const check = chk ? (chk.pass ? 'met' : 'unmet') : null;
  const revs = ['rev1', 'rev2'].map((k) => resultOf(st, round[k]));
  const fixed = fixedBlocking(st, round);
  return st.task.conditions.map((c) => {
    if (c.verify === 'check') {
      return { id: c.id, verify: c.verify, status: check || 'checking', have: check ? 1 : 0, need: 1, judges: { check, rev1: null, rev2: null } };
    }
    const [rev1, rev2] = revs.map((v) => (v ? v.conditions.find((x) => x.id === c.id)?.status || 'unknown' : null));
    const js = [check, rev1, rev2];
    const status = js.includes('unmet') || fixed.has(c.id) ? 'unmet' : js.every((j) => j === 'met') ? 'met' : 'checking';
    return { id: c.id, verify: c.verify, status, have: js.filter((j) => j !== null).length, need: 3, judges: { check, rev1, rev2 } };
  });
}

/** 조건 표: [{ id, text, verify, rounds:[{round, status, have, need, judges}], now:{status, have, need} }] */
export function conditionTable(st) {
  const per = st.rounds.map((round) => ({ round: round.n, rows: round.snapshot || conditionRound(st, round.n) }));
  return st.task.conditions.map((c) => {
    const rounds = per.map((p) => ({ round: p.round, ...strip(p.rows.find((x) => x.id === c.id)) }));
    const last = rounds.at(-1);
    return {
      id: c.id,
      text: c.text,
      verify: c.verify,
      rounds,
      now: last ? { status: last.status, have: last.have, need: last.need } : { status: 'n/a', have: 0, need: c.verify === 'check' ? 1 : 3 },
    };
  });
}
const allFindings = (st, round) =>
  ['rev1', 'rev2'].flatMap((k) => (resultOf(st, round[k])?.findings || []).map((f) => ({ ...f, source: k })));

/**
 * 지적의 일생: [{ id, round, source, condition, severity, criterion, file, line, brief, text, reason,
 *   decision:{decision, criterion, brief, reason}|null, fix:{id, brief, instruction, round}|null, followUp:{round, status, judges}|null, now }]
 * brief는 반환의 한 줄 요약을 나르기만 한다(예전 반환에는 없어 null).
 * now: pending(중재 전) | held | recorded | open(수정 대기) | applied(조건 없는 수정이 반영됨) | checking | resolved | unresolved
 *   resolved·unresolved는 다음 회차 검증 반환의 지적 단위 근거(수정 확인·같은 문제의 재지적)로 정하고, 근거가 없으면 checking (recheck)
 */
export function findingLives(st) {
  const out = [];
  for (const round of st.rounds) {
    const med = resultOf(st, round.med);
    const next = st.rounds.find((x) => x.n === round.n + 1);
    const nextRows = next ? next.snapshot || conditionRound(st, next.n) : null;
    for (const f of allFindings(st, round)) {
      const d = med?.decisions.find((x) => x.finding === f.id) || null;
      const fx = med?.fixes.find((x) => x.findings.includes(f.id)) || null;
      const row = nextRows && f.condition ? nextRows.find((x) => x.id === f.condition) : null;
      let now;
      if (!med) now = 'pending';
      else if (!d) now = 'recorded';
      else if (d.decision === 'hold') now = 'held';
      else if (d.decision === 'record') now = 'recorded';
      else if (!next) now = 'open';
      else if (!f.condition) now = resultOf(st, next.work) ? 'applied' : 'open';
      else now = recheck(st, next, f, fx?.id);
      out.push({
        id: f.id,
        round: round.n,
        source: f.source,
        condition: f.condition,
        severity: f.severity,
        criterion: f.criterion,
        file: f.file,
        line: f.line,
        brief: f.brief ?? null,
        text: f.text,
        reason: f.reason,
        decision: d ? { decision: d.decision, criterion: d.criterion, brief: d.brief ?? null, reason: d.reason } : null,
        fix: d?.decision === 'fix' && fx ? { id: fx.id, brief: fx.brief ?? null, instruction: fx.instruction, round: round.n + 1 } : null,
        followUp: d?.decision === 'fix' && next ? { round: next.n, status: row?.status ?? null, judges: row?.judges ?? null } : null,
        now,
      });
    }
  }
  return out;
}

// 지적·수정 id에 걸린 판정 문구가 '고쳐졌다'·'아직이다' 중 무엇을 말하나 (지적 단위 근거).
// 아직(부정)이 앞선다: '해결 안 됨'·'고쳐지지 않았다'·'반영되지 않았다'에 '해결'·'고쳐'·'반영'이 들어 있다
const UNFIXED = /미해결|미반영|해결\s*(?:안|되지|못|이\s*안)|(?:고쳐지|고치|반영되|수정되)지\s*(?:않|못)|(?:반영|수정)\s*(?:이\s*)?(?:안|못)\s*(?:됨|됐|되|했)|(?:안|못)\s*고쳐|여전|그대로|남아\s*있|재현(?:됨|된다|되었|돼)|still|not\s+(?:yet\s+)?(?:fixed|resolved|applied)|unresolved/gi;
const FIXED = /해결|수정\s*(?:확인|됨|되었|됐|했)|고쳐|고침|반영|사라졌|더\s*이상|fixed|resolved|no\s+longer/gi;
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 글을 문장·절로 나눈다 (파일 이름의 점은 나누지 않는다: 점 뒤가 공백이거나 끝일 때만) */
const clauses = (s) => String(s ?? '').split(/[\n;。]|[.!?](?=\s|$)|,\s|·/).filter((x) => x.trim());
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const spans = (re, s) => [...s.matchAll(re)].map((m) => [m.index, m.index + m[0].length]);

/**
 * 절 안 id 자리 [a, b)에 직접 걸린 판정: 'unfixed' | 'fixed' | null.
 * 판정 문구는 id에 가장 가까운 것 하나다: id 뒤 첫 판정 문구, 없으면 id 앞 마지막 판정 문구.
 * 그래서 '반영됨: 원문은 펼침에 그대로 있다'에서 뒤 설명의 '그대로'는 판정이 아니다. 부정 문구 안의 '해결'·'고쳐'·'반영'은 따로 세지 않는다.
 */
function verdictAt(c, a, b) {
  const un = spans(UNFIXED, c).map(([s, e]) => ({ s, e, v: 'unfixed' }));
  const fx = spans(FIXED, c)
    .filter(([s, e]) => !un.some((u) => s < u.e && e > u.s))
    .map(([s, e]) => ({ s, e, v: 'fixed' }));
  const all = [...un, ...fx].filter((x) => x.e <= a || x.s >= b);
  // 같은 자리에서 시작하면 부정이 앞선다(un이 먼저 있다)
  const after = all.filter((x) => x.s >= b).sort((p, q) => p.s - q.s || (p.v === 'unfixed' ? -1 : 1))[0];
  if (after) return after.v;
  const before = all.filter((x) => x.e <= a).sort((p, q) => q.s - p.s || (p.v === 'unfixed' ? -1 : 1))[0];
  return before?.v ?? null;
}

/**
 * 고친 지적의 재확인: 다음 회차 검증 반환에 있는 그 지적 단위의 근거로 정한다 (새 응답 필드 없이 기존 데이터만).
 * 근거는 이 지적·수정 id에 직접 걸린 판정 문구다(verdictAt).
 * - unresolved: 같은 문제의 재지적 — 다음 회차 지적이 이 지적·수정 id를 들며 고쳐졌다고 하지 않거나, 같은 조건에 같은 글(요약·원문)이다.
 *   또는 판정 근거가 이 지적·수정 id를 들어 아직이라고 했다.
 * - resolved: 수정 확인 — 판정 근거·지적이 이 지적·수정 id를 들어 고쳐졌다고 했거나(같은 조건·같은 위치의 새 지적이 있어도 유지),
 *   그 지적을 낸 검증이 같은 조건을 충족으로 판정했다(check 조건은 다음 회차 검사 통과. 같은 위치에 새 지적이 있으면 이것만으로는 아니다).
 * - checking(확인 대기): 그 밖. 같은 조건의 미충족이나 같은 파일·줄의 새 지적만으로는 해결 안 됨으로 두지 않는다(다른 문제일 수 있다).
 */
function recheck(st, next, f, fixId) {
  const ids = [f.id, fixId].filter(Boolean).map((id) => new RegExp(`(?<![A-Za-z0-9-])${escRe(id)}(?![A-Za-z0-9]|-\\d)`, 'g'));
  const said = (text) => {
    let fixed = false;
    let unfixed = false;
    let bare = false;
    for (const c of clauses(text)) {
      for (const re of ids) {
        for (const m of c.matchAll(re)) {
          const v = verdictAt(c, m.index, m.index + m[0].length);
          if (v === 'unfixed') unfixed = true;
          else if (v === 'fixed') fixed = true;
          else bare = true;
        }
      }
    }
    return { fixed, unfixed, bare };
  };
  const reviews = ['rev1', 'rev2'].map((k) => ({ k, v: resultOf(st, next[k]) })).filter((x) => x.v);
  let fixed = false;
  let unfixed = false;
  let sameSpot = false;
  for (const { k, v } of reviews) {
    for (const j of v.conditions || []) {
      const s = said(`${j.brief ?? ''}\n${j.evidence ?? ''}`);
      fixed ||= s.fixed;
      unfixed ||= s.unfixed;
    }
    for (const x of v.findings || []) {
      const s = said([x.brief, x.text, x.reason, x.repro].filter(Boolean).join('\n'));
      fixed ||= s.fixed && !s.unfixed && !s.bare;
      const sameText = x.condition === f.condition && [x.brief, x.text].some((t) => norm(t) && [f.brief, f.text].some((o) => norm(o) === norm(t)));
      unfixed ||= s.unfixed || s.bare || sameText;
      // 같은 조건·같은 파일·줄의 새 지적: 재발의 근거는 아니지만, 충족 판정만으로 해결이라 하지도 않는다
      sameSpot ||= k === f.source && x.condition === f.condition && !!x.file && x.file === f.file && x.line != null && x.line === f.line;
    }
  }
  if (unfixed) return 'unresolved';
  if (fixed) return 'resolved';
  if (sameSpot) return 'checking';
  if (st.task.conditions.find((c) => c.id === f.condition)?.verify === 'check') {
    // 검사로만 판정하는 조건: 다음 회차 검사 통과가 수정 확인 (실패는 다른 이유일 수 있어 그것만으로 해결 안 됨이 아니다)
    if (resultOf(st, next.check)?.pass) return 'resolved';
  } else {
    const v = resultOf(st, next[f.source]);
    if (v?.conditions.find((x) => x.id === f.condition)?.status === 'met') return 'resolved';
  }
  return 'checking';
}

const ms = (c) => (c.startedAt && c.endedAt ? Date.parse(c.endedAt) - Date.parse(c.startedAt) : null);
const sumUsd = (calls) => calls.reduce((s, c) => s + (typeof c.usd === 'number' ? c.usd : 0), 0);
const statusMap = (rows) => Object.fromEntries(rows.map((x) => [x.id, x.status]));

/**
 * 회차 요약: [{ round, aimed:{kind, fixes, conditions}, steps:[{n, role, attempt, status, ms, usd}], ms, usd, usdUnknown,
 *   result:{ conditions:{id:status}, changes:[{id, from, to}], newFindings, blocking, fixes, outcome } }]
 */
export function roundSummaries(st) {
  let prev = null;
  return st.rounds.map((round) => {
    const calls = st.calls.filter((c) => c.round === round.n);
    const prevMed = round.n > 1 ? resultOf(st, st.rounds.find((x) => x.n === round.n - 1)?.med) : null;
    const fixes = prevMed?.fixes || [];
    const lint = round.n > 1 ? lintResult(st, st.rounds.find((x) => x.n === round.n - 1))?.new || [] : [];
    const aimed =
      round.n === 1
        ? { kind: 'impl', fixes: [], conditions: st.task.conditions.map((c) => c.id) }
        : { kind: 'fix', fixes, ...(st.task.lint ? { lint } : {}), conditions: [...new Set(fixes.map((f) => f.condition).filter(Boolean))] };
    const rows = round.snapshot || conditionRound(st, round.n);
    const cur = statusMap(rows);
    const changes = Object.entries(cur)
      .filter(([id, s]) => (prev ? prev[id] : null) !== s)
      .map(([id, to]) => ({ id, from: prev ? prev[id] : null, to }));
    prev = cur;
    const fs = allFindings(st, round);
    const starts = calls.map((c) => Date.parse(c.startedAt)).filter(Number.isFinite);
    const ends = calls.map((c) => Date.parse(c.endedAt)).filter(Number.isFinite);
    const med = resultOf(st, round.med);
    return {
      round: round.n,
      aimed,
      steps: calls.map((c) => ({ n: c.n, role: c.role, attempt: c.attempt, status: c.status, ms: ms(c), usd: c.usd ?? null })),
      ms: starts.length && ends.length ? Math.max(...ends) - Math.min(...starts) : null,
      usd: sumUsd(calls),
      usdUnknown: calls.filter((c) => c.kind === 'codex' && c.usd == null).length,
      result: {
        ...(st.task.lint ? { lint: lintResult(st, round) ? { new: lintResult(st, round).new.length, existing: lintResult(st, round).existing } : null } : {}),
        conditions: cur,
        changes,
        newFindings: fs.length,
        blocking: fs.filter((f) => f.severity === 'blocking').length,
        fixes: med ? med.fixes.length : null,
        outcome: round.outcome ?? null,
      },
    };
  });
}

/**
 * 남은 것: { now:{status, round, running, blocked}, toReady:{ waiting:[{id, missing}], openFixes:[지적], lint?:[{round, call, line}] }, outside:[지적 + why] }
 * lint는 작업에 린트 명령이 있을 때만: 지금 채택된 중재 회차의 린트 결과에서 새 위반 줄(원문). 앞 회차 린트 결과는 넣지 않는다.
 * toReady는 READY까지 남은 것(지금 회차의 대기 판정, 마지막 중재에서 fix로 남은 지적), outside는 조건 밖으로 남는 것.
 */
export function remaining(st) {
  const lives = findingLives(st);
  const done = st.status === 'READY' || st.status === 'DONE';
  const cur = st.rounds.at(-1);
  const waiting = [];
  if (!done && cur) {
    // 상태와 무관하게(이미 unmet이어도) 아직 오지 않은 판정이 있는 조건
    for (const row of cur.snapshot || conditionRound(st, cur.n)) {
      const missing = Object.entries(row.judges)
        .filter(([k, v]) => v === null && (row.verify === 'review' || k === 'check'))
        .map(([k]) => k);
      if (missing.length) waiting.push({ id: row.id, missing });
    }
  }
  const mediated = [...st.rounds].reverse().find((r) => resultOf(st, r.med));
  const openFixes = !done && mediated && mediated.outcome !== 'READY' ? lives.filter((l) => l.round === mediated.n && l.decision?.decision === 'fix') : [];
  // 린트 새 위반: 지금 채택된 중재 회차(openFixes와 같은 회차)의 린트 결과만. 그 회차가 린트 없이 끝났으면(중재가 고칠 것을 남김)
  // 앞 회차 린트 결과는 집계하지 않는다(마지막 린트 요약에만 회차와 함께 남는다). 통합 준비됨·가져옴이면 없다
  const lr = !done && mediated ? lintResult(st, mediated) : null;
  const lint = lr ? lr.new.map((line) => ({ round: mediated.n, call: mediated.lint, line })) : [];
  const outside = lives
    .filter((l) => l.decision?.decision !== 'fix' && (l.decision || l.severity !== 'blocking'))
    .map((l) => ({ ...l, why: l.decision ? l.decision.decision : l.severity }));
  return {
    now: { status: st.status, round: cur?.n ?? 0, running: st.calls.filter((c) => c.status === 'running').map((c) => c.role), blocked: st.blocked ?? null },
    toReady: { waiting, openFixes, ...(st.task.lint ? { lint } : {}) },
    outside,
  };
}

/** 목록용 한 줄: { id, title, status, round, met, total, usd, usdUnknown, blocked } (met은 지금 회차 기준) */
export function overview(st) {
  const cur = st.rounds.at(-1);
  const rows = cur ? cur.snapshot || conditionRound(st, cur.n) : [];
  return {
    id: st.id,
    title: st.title ?? st.task.title,
    status: st.status,
    round: cur?.n ?? 0,
    met: rows.filter((r) => r.status === 'met').length,
    total: st.task.conditions.length,
    usd: sumUsd(st.calls),
    usdUnknown: st.calls.filter((c) => c.kind === 'codex' && c.usd == null).length,
    blocked: st.blocked ?? null,
  };
}

const strip = (x) => (x ? { status: x.status, have: x.have, need: x.need, judges: x.judges } : { status: 'n/a', have: 0, need: 0, judges: {} });
