// 앱이 계산하는 상태 (DESIGN.md 5). 모두 상태 객체 하나를 입력으로 받는 순수 함수다.
// 세는 것은 채택된 호출(round의 역할 칸이 가리키는 status 'ok' 호출)의 구조화 반환과 검사 결과뿐이다.

const resultOf = (st, n) => {
  if (n == null) return null;
  const c = st.calls.find((x) => x.n === n);
  return c && c.status === 'ok' ? c.result : null;
};

/**
 * 확정 목표: { text, direction, notGoals } | null. 엔진(지시문·반환 검사)과 화면이 같은 것을 쓴다.
 * 계획 단계가 있는 작업은 승인 때 기록한 plan.goal·direction·notGoals (승인 전이거나 목표 없이 승인된 이전 기록은 null).
 * 계획 단계가 없는 작업은 작업 파일의 goal (방향·하지 않을 것은 빈 배열), 없으면 null — 지금과 같다
 */
export function goalOf(st) {
  if (st.task?.plan) {
    const p = st.plan;
    if (!p?.approvedAt || typeof p.goal !== 'string' || !p.goal.trim()) return null;
    return { text: p.goal, direction: Array.isArray(p.direction) ? p.direction : [], notGoals: Array.isArray(p.notGoals) ? p.notGoals : [] };
  }
  const g = st.task?.goal;
  return typeof g === 'string' && g.trim() ? { text: g, direction: [], notGoals: [] } : null;
}

/** 린트 관문 결과(그 회차의 lint 호출 result) 또는 null */
export const lintResult = (st, round) => (round ? resultOf(st, round.lint) : null);

/** 마지막 린트 결과: { round, call, result } | null (lint가 있는 작업에서 관문을 지난 마지막 회차) */
export function lastLint(st) {
  const round = [...st.rounds].reverse().find((r) => lintResult(st, r));
  return round ? { round: round.n, call: round.lint, result: lintResult(st, round) } : null;
}

/** 중재가 이번에 고치라고 남긴 것이 있나 */
export const medLeft = (med) => med.decisions.some((d) => d.decision === 'fix') || med.fixes.length > 0;

/**
 * 검사 관문: 중재가 고칠 것을 남기지 않았는데 그 회차 검사가 실패했으면 { round, call, exit, tail } (통합 준비됨이 될 수 없다), 아니면 null.
 * 검사 실패는 앱이 직접 본 결과라 중재의 보류·기록으로 넘어가지 않는다. 팀 단계의 회차에는 쓰지 않는다(다른 팀 몫이 없어 실패할 수 있다 — 합친 뒤 전체 검증이 본다)
 */
export function checkGate(st, round) {
  const med = round && resultOf(st, round.med);
  const chk = round && resultOf(st, round.check);
  return med && chk && !chk.pass && !medLeft(med) ? { round: round.n, call: round.check, exit: chk.exit, tail: chk.tail || '' } : null;
}

/**
 * 팀 단계에서 남은 수정: 회차 한도(LIMIT)로 끝난 팀의 마지막 중재 수정 항목. id는 '팀이름:수정id'. 합친 뒤 전체 검증 1회차가 이어받는다
 */
export function carriedFixes(st) {
  return (st.teams || [])
    .filter((t) => t.outcome === 'LIMIT')
    .flatMap((t) => {
      const last = t.rounds.filter((r) => r.med != null).at(-1);
      return (resultOf(st, last?.med)?.fixes || []).map((f) => ({ ...f, id: `${t.name}:${f.id}` }));
    });
}

/**
 * 남은 수정이 고치려던 팀 지적 [{ …지적, source, team, fixes:[수정 id], recheck: fixed|unfixed|unknown }]: 전체 검증 1회차 중재가 다시 판정한다.
 * recheck는 전체 1회차 두 검증의 재확인: 하나라도 unfixed면 unfixed, 아니고 fixed가 있으면 fixed, 그 밖은 unknown.
 * 지적과 연결되지 않은 수정 항목(목표 없이 승인된 이전 기록)은 수정 id를 그대로 지적 id로 쓴다
 */
export function carriedFindings(st) {
  const r1 = st.rounds[0];
  const out = new Map();
  for (const f of carriedFixes(st)) {
    const team = f.id.slice(0, f.id.indexOf(':'));
    for (const id of f.findings.length ? f.findings : [f.id]) {
      if (!out.has(id)) {
        const c = st.calls.find((x) => x.team === team && x.status === 'ok' && (x.role === 'rev1' || x.role === 'rev2') && x.result.findings.some((y) => y.id === id));
        const own = c?.result.findings.find((y) => y.id === id) ?? { id, condition: f.condition, severity: 'blocking', criterion: null, file: '', line: null, brief: f.brief, text: f.instruction, reason: '', goalImpact: 'breaks', goalWhy: '' };
        out.set(id, { ...own, source: c?.role ?? 'rev1', team, fixes: [] });
      }
      out.get(id).fixes.push(f.id);
    }
  }
  return [...out.values()].map((f) => ({ ...f, recheck: RECHECK[r1 ? recheck(st, r1, f.fixes) : 'checking'] }));
}
const RECHECK = { unresolved: 'unfixed', resolved: 'fixed', checking: 'unknown' };

/** 그 회차 중재에서 fix로 남은 차단 지적의 조건 id 집합 */
function fixedBlocking(st, round) {
  const med = resultOf(st, round.med);
  if (!med) return new Set();
  const findings = [...(resultOf(st, round.rev1)?.findings || []), ...(resultOf(st, round.rev2)?.findings || []), ...carriedAt(st, round)];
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
/** 그 회차 중재가 함께 판정하는 팀 단계의 남은 지적 (전체 검증 1회차만. mainView가 carried로 붙여 둔다) */
const carriedAt = (st, round) => (round.n === 1 && st.carried) || [];

const allFindings = (st, round) =>
  ['rev1', 'rev2'].flatMap((k) => (resultOf(st, round[k])?.findings || []).map((f) => ({ ...f, source: k })));

/**
 * 지적의 일생: [{ id, round, source, condition, severity, criterion, file, line, brief, text, reason,
 *   decision:{decision, criterion, brief, reason}|null, fix:{id, brief, instruction, round}|null, followUp:{round, status, judges}|null, now }]
 * brief는 반환의 한 줄 요약을 나르기만 한다(예전 반환에는 없어 null).
 * now: pending(중재 전) | held | recorded | open(수정 대기) | checking | resolved | unresolved
 *   checking·resolved·unresolved는 다음 회차 검증 반환의 rechecks로 정한다 (recheck)
 */
export function findingLives(st) {
  const out = [];
  for (const round of st.rounds) {
    const med = resultOf(st, round.med);
    const next = st.rounds.find((x) => x.n === round.n + 1);
    const nextRows = next ? next.snapshot || conditionRound(st, next.n) : null;
    // 팀 단계에서 넘어온 지적은 이 중재가 판정한 것만 (판정하지 않은 것은 팀의 지적 행에만 있다)
    for (const f of [...allFindings(st, round), ...carriedAt(st, round).filter((x) => med?.decisions.some((y) => y.finding === x.id))]) {
      const d = med?.decisions.find((x) => x.finding === f.id) || null;
      const fxs = med?.fixes.filter((x) => x.findings.includes(f.id)) || []; // 한 지적이 여러 수정 항목에 걸릴 수 있다
      const fx = fxs[0] || null;
      const row = nextRows && f.condition ? nextRows.find((x) => x.id === f.condition) : null;
      let now;
      if (!med) now = 'pending';
      else if (!d) now = 'recorded';
      else if (d.decision === 'hold') now = 'held';
      else if (d.decision === 'record') now = 'recorded';
      else if (!next) now = 'open';
      else now = recheck(st, next, fxs.map((x) => x.id));
      out.push({
        id: f.id,
        round: round.n,
        source: f.source,
        ...(f.team ? { team: f.team } : {}), // 팀 단계에서 넘어와 이 중재가 판정한 지적
        condition: f.condition,
        severity: f.severity,
        criterion: f.criterion,
        file: f.file,
        line: f.line,
        brief: f.brief ?? null,
        text: f.text,
        reason: f.reason,
        goalImpact: f.goalImpact ?? null, // 이전 기록·목표 없는 작업은 null
        goalWhy: f.goalWhy ?? null,
        decision: d ? { decision: d.decision, criterion: d.criterion, brief: d.brief ?? null, reason: d.reason } : null,
        fix: d?.decision === 'fix' && fx ? { id: fx.id, brief: fx.brief ?? null, instruction: fx.instruction, round: round.n + 1 } : null,
        followUp: d?.decision === 'fix' && next ? { round: next.n, status: row?.status ?? null, judges: row?.judges ?? null } : null,
        now,
      });
    }
  }
  return out;
}

/**
 * 고친 지적의 재확인: 다음 회차 검증 반환의 rechecks(수정 id마다 fixed | unfixed | unknown)로만 정한다.
 * fixIds: 그 지적이 걸린 같은 회차 수정 항목 id 모두 — 두 검증의 그 id들 재확인을 함께 본다(수정 항목 순서와 무관).
 * 하나라도 unfixed면 unresolved, 아니고 fixed가 있으면 resolved, 그 밖(unknown, 아직 반환 전, rechecks가 없는 이전 기록)은 checking.
 */
function recheck(st, next, fixIds) {
  const got = ['rev1', 'rev2'].flatMap((k) => (resultOf(st, next[k])?.rechecks || []).filter((x) => fixIds.includes(x.fix)).map((x) => x.status));
  return got.includes('unfixed') ? 'unresolved' : got.includes('fixed') ? 'resolved' : 'checking';
}

const ms = (c) => (c.startedAt && c.endedAt ? Date.parse(c.endedAt) - Date.parse(c.startedAt) : null);
const sumUsd = (calls) => calls.reduce((s, c) => s + (typeof c.usd === 'number' ? c.usd : 0), 0);
/** 진행 요약(sum 역할)에 쓴 비용 합: 호출 기록마다 sumUsd */
const summaryUsd = (calls) => calls.reduce((s, c) => s + (typeof c.sumUsd === 'number' ? c.sumUsd : 0), 0);
/** 작업이 쓴 알려진 비용 합(화면·lp status의 합계, 비용 한도 검사): 본 호출 비용 + 진행 요약 비용 */
export const spentUsd = (st) => sumUsd(st.calls) + summaryUsd(st.calls);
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
    const before = round.n > 1 ? st.rounds.find((x) => x.n === round.n - 1) : null;
    const lint = lintResult(st, before)?.new || [];
    const check = checkGate(st, before);
    const aimed =
      round.n === 1
        ? { kind: 'impl', fixes: [], conditions: st.task.conditions.map((c) => c.id) }
        : { kind: 'fix', fixes, ...(st.task.lint ? { lint } : {}), ...(check ? { check: { call: check.call, exit: check.exit } } : {}), conditions: [...new Set(fixes.map((f) => f.condition).filter(Boolean))] };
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
 * 가져온 작업(DONE)의 가져오기 전 상태 READY | LIMIT: 가져오기 기록의 from, 없으면(이전 기록) 마지막 회차 결과(READY가 아니면 LIMIT).
 * DONE이 아니면 null
 */
export function beforeImport(st) {
  if (st.status !== 'DONE') return null;
  const from = st.imported?.from;
  if (from === 'READY' || from === 'LIMIT') return from;
  return st.rounds.at(-1)?.outcome === 'READY' ? 'READY' : 'LIMIT';
}

/**
 * 남은 것: { now:{status, round, running, blocked}, toReady:{ waiting:[{id, missing}], openFixes:[지적], check?:{round, call, exit}, lint?:[{round, call, line}] }, outside:[지적 + why] }
 * check는 마지막 중재가 고칠 것을 남기지 않았는데 그 회차 검사가 실패했을 때만(checkGate).
 * lint는 작업에 린트 명령이 있을 때만: 지금 채택된 중재 회차의 린트 결과에서 새 위반 줄(원문). 앞 회차 린트 결과는 넣지 않는다.
 * toReady는 READY까지 남은 것(지금 회차의 대기 판정, 마지막 중재에서 fix로 남은 지적), outside는 조건 밖으로 남는 것.
 * 가져온 작업(DONE)은 가져오기 전 상태(beforeImport) 기준: 한도 도달에서 가져왔으면 LIMIT과 같이 남은 수정이 있다.
 */
export function remaining(st) {
  const lives = findingLives(st);
  const done = (st.status === 'DONE' ? beforeImport(st) : st.status) === 'READY';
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
  const gate = !done && mediated && mediated.outcome !== 'READY' ? checkGate(st, mediated) : null;
  const outside = lives
    .filter((l) => l.decision?.decision !== 'fix' && (l.decision || l.severity !== 'blocking'))
    .map((l) => ({ ...l, why: l.decision ? l.decision.decision : l.severity }));
  return {
    now: { status: st.status, round: cur?.n ?? 0, running: st.calls.filter((c) => c.status === 'running').map((c) => c.role), blocked: st.blocked ?? null },
    toReady: { waiting, openFixes, ...(gate ? { check: { round: gate.round, call: gate.call, exit: gate.exit } } : {}), ...(st.task.lint ? { lint } : {}) },
    outside,
  };
}

/** 목록용 한 줄: { id, title, status, round, met, total, usd(진행 요약 비용 포함), sumUsd(그중 진행 요약), usdUnknown, blocked } (met은 지금 회차 기준) */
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
    usd: spentUsd(st),
    sumUsd: summaryUsd(st.calls),
    usdUnknown: st.calls.filter((c) => c.kind === 'codex' && c.usd == null).length,
    blocked: st.blocked ?? null,
  };
}

// ───────────── 팀 (계획이 작업을 팀으로 나눈 작업만: st.teams) ─────────────

/**
 * 팀이 보는 작업: 그 팀이 맡은 review 조건과 모든 check 조건만 남기고, 린트는 뺀다(린트는 합친 뒤 전체 검증에서만 돈다).
 * 엔진(지시문·반환 검사)과 화면이 같은 범위를 쓴다
 */
export function scopedTask(task, team) {
  const own = new Set(team.conditions);
  const { lint, ...rest } = task;
  return { ...rest, conditions: task.conditions.filter((c) => c.verify === 'check' || own.has(c.id)) };
}

/**
 * 팀 하나의 보기: 회차·조건·호출을 그 팀 것으로 바꾼 상태 사본 — conditionRound·findingLives·roundSummaries 등을 그대로 쓴다.
 * 비용 합(spentUsd)은 원래 st로 센다(작업 전체 합)
 */
export function teamView(st, team) {
  return { ...st, task: scopedTask(st.task, team), rounds: team.rounds || [], calls: st.calls.filter((c) => c.team === team.name), teams: undefined, merge: undefined };
}

/**
 * 팀 단계에서 조건 밖으로 남는 것: 팀마다 remaining(teamView).outside(같은 규칙 — fix가 아닌 판정, 또는 판정 없는 비차단)에
 * team(팀 이름)·stage 'team'을 붙여 팀 순서·회차 순서로. 팀이 없으면 [].
 * teamView는 작업 전체 상태(st.status)를 그대로 쓰지만 outside는 상태와 무관하다 — now·toReady는 쓰지 않는다
 */
export function teamOutside(st) {
  return (st.teams || []).flatMap((t) => remaining(teamView(st, t)).outside.map((l) => ({ ...l, team: t.name, stage: 'team' })));
}

/** 합친 뒤 전체 검증의 보기: 팀 호출을 뺀 상태 사본(회차 번호가 팀 회차와 섞이지 않게)에 팀 단계의 남은 지적(carried)을 붙인다. 팀이 없는 작업은 그대로 */
export const mainView = (st) => (st.teams?.length ? { ...st, calls: st.calls.filter((c) => !c.team), carried: carriedFindings(st) } : st);

/** 팀 단계가 끝났나(모든 팀이 READY·LIMIT) */
export const teamsDone = (st) => !!st.teams?.length && st.teams.every((t) => t.outcome === 'READY' || t.outcome === 'LIMIT');

/**
 * 진행 단계: 팀이 없는 작업은 null. 팀 작업은 teams(팀마다 회차) | merge(합치기·충돌 해결) | all(합친 뒤 전체 검증)
 */
export function teamPhase(st) {
  if (!st.teams?.length) return null;
  const r1 = st.rounds[0];
  if (!r1 && !st.merge) return 'teams';
  if (!r1 || r1.work == null) return 'merge';
  return 'all';
}

/** 팀별 비용: { teams: [{ name, usd, sumUsd }], rest(팀 밖 호출: 계획·합치기·전체 검증), total(= spentUsd) } */
export function teamCosts(st) {
  const teams = (st.teams || []).map((t) => {
    const calls = st.calls.filter((c) => c.team === t.name);
    return { name: t.name, usd: sumUsd(calls) + summaryUsd(calls), sumUsd: summaryUsd(calls) };
  });
  const rest = st.calls.filter((c) => !c.team);
  return { teams, rest: sumUsd(rest) + summaryUsd(rest), total: spentUsd(st) };
}

const strip = (x) => (x ? { status: x.status, have: x.have, need: x.need, judges: x.judges } : { status: 'n/a', have: 0, need: 0, judges: {} });
