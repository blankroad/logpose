// API 응답을 만드는 순수 함수: 상태 객체(+ 서버가 계산한 변경 파일 목록) → 목록 한 줄, 상세(지금 남은 것 문장, 조건 행·과정, 회차 행, 지적 행).
// 계산의 근거는 derive.js(채택된 호출의 구조화 반환과 검사 결과)뿐이다. 실시간 출력은 세지 않는다.
import os from 'node:os';
import path from 'node:path';
import * as D from './derive.js';
import { activity } from './events.js';

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * 대체 요약: 원문의 첫 줄(빈 줄은 건너뜀). 60자를 넘으면 자른다.
 * 문장 끝은 판단하지 않는다(숫자·번호 목록·파일 이름의 점을 가리는 규칙은 끝없이 예외가 생긴다). 원문은 full로 남는다.
 */
function firstLine(full, max = 60) {
  const line = String(full ?? '').split(/\r?\n/).map(oneLine).find(Boolean) || '';
  const cs = [...line];
  return cs.length > max ? `${cs.slice(0, max - 1).join('')}…` : line;
}

/**
 * 화면에 넘기는 긴 글의 짝 { brief(한 줄 요약), full(자르지 않은 원문) }.
 * 요약은 에이전트 반환의 brief, 없으면(예전 반환·앱이 만든 글) 원문 첫 줄. 긴 brief는 여기서 자르지 않고 화면이 자른다.
 */
export function pair(brief, full) {
  return { brief: oneLine(brief) || firstLine(full), full: String(full ?? '') };
}
/** 앞말을 붙인 짝: "검증1: 미충족 — 요약" / "검증1: 미충족 — 원문". 원문이 비면 요약과 같다 */
function labeled(label, sep, brief, full) {
  const p = pair(brief, full);
  const b = p.brief ? `${label}${sep}${p.brief}` : label;
  return { brief: b, full: p.full.trim() ? `${label}${sep}${p.full}` : b };
}
const same = (s) => ({ brief: s, full: s });

export const ROLE_KO = { plan: '계획', impl: '구현', fix: '수정', check: '검사', rev1: '검증1', rev2: '검증2', med: '중재', lint: '린트', lintStart: '린트(시작 상태)', merge: '합치기', resolve: '충돌 해결' };
export const STATUS_KO = { PLANNED: '계획 승인 대기', RUNNING: '진행 중', READY: '통합 준비됨', LIMIT: '한도 도달', BLOCKED: '막힘', ABORTED: '중단됨', DONE: '가져옴' };
export const NOW_KO = {
  pending: '중재 전',
  held: '보류',
  recorded: '기록만',
  open: '수정 대기',
  checking: '확인 대기', // 지적 단위의 재확인 결과(수정 확인·재지적)가 아직 없다
  resolved: '해결 확인',
  unresolved: '해결 안 됨',
};
export const DECISION_KO = { fix: '수정', hold: '보류', record: '기록' };
export const SEV_KO = { blocking: '차단', nonblocking: '비차단', outOfScope: '범위 밖' };
export const CALL_KO = { running: '진행 중', ok: '완료', invalid: '형식 오류', failed: '실패', timeout: '시간 초과', aborted: '중단', interrupted: '끊김', blocked: '진행 불가' };
export const SIZE_KO = { small: '작음', medium: '보통', large: '큼' };
export const GOAL_IMPACT_KO = { breaks: '목표를 깨뜨림', minor: '작음', none: '목표 밖' };
const JUDGE_KO = { met: '충족', unmet: '미충족', unknown: '판정 없음' };
const RECHECK_KO = { fixed: '고쳐짐', unfixed: '고쳐지지 않음', unknown: '확인 못 함' };

const WORK = (role) => role === 'impl' || role === 'fix' || role === 'resolve';
const REV = (role) => role === 'rev1' || role === 'rev2';
const LINT = (role) => role === 'lint' || role === 'lintStart';

/**
 * 마지막 린트 결과 한 줄. 작업에 린트 명령이 없으면 null.
 * → { command, ran, round, call, new, existing, text, lines:[새 위반 원문] }
 */
export function lintSummary(st) {
  if (!st.task.lint) return null;
  const ll = D.lastLint(st);
  if (!ll) return { command: st.task.lint, ran: false, round: null, call: null, new: 0, existing: 0, text: '아직 안 돎', lines: [] };
  const r = ll.result;
  return { command: st.task.lint, ran: true, round: ll.round, call: ll.call, new: r.new.length, existing: r.existing, text: `새 위반 ${r.new.length} · 기존 위반 ${r.existing}`, lines: r.new };
}
const subj = (role) => `${ROLE_KO[role]}${role === 'rev2' ? '가' : '이'}`; // 검증1이 / 검증2가 / 구현이 / 수정이 / 검사가(쓰지 않음)

const callOf = (st, n) => (n == null ? null : st.calls.find((c) => c.n === n) || null);
const resultOf = (st, n) => {
  const c = callOf(st, n);
  return c && c.status === 'ok' ? c.result : null;
};
const roundOf = (st, n) => st.rounds.find((r) => r.n === n) || null;
const ms = (c) => (c.startedAt && c.endedAt ? Date.parse(c.endedAt) - Date.parse(c.startedAt) : null);

/** 지금 회차의 조건 행(스냅숏 또는 진행 중 계산). 회차가 없으면 [] */
function currentRows(st) {
  const cur = st.rounds.at(-1);
  return cur ? cur.snapshot || D.conditionRound(st, cur.n) : [];
}

function counts(st) {
  const rows = currentRows(st);
  const total = st.task.conditions.length;
  const met = rows.filter((r) => r.status === 'met').length;
  const unmet = rows.filter((r) => r.status === 'unmet').length;
  return { total, met, unmet, checking: total - met - unmet };
}

export function statusText(st) {
  if (st.status === 'BLOCKED' && st.blocked?.label) return `${STATUS_KO.BLOCKED} · ${st.blocked.label}`;
  return STATUS_KO[st.status] || st.status;
}

function elapsedMs(st, now) {
  const start = Date.parse(st.createdAt);
  if (!Number.isFinite(start)) return null;
  if (st.status === 'RUNNING') return Math.max(0, now - start);
  const ends = st.calls.map((c) => Date.parse(c.endedAt)).filter(Number.isFinite);
  const end = ends.length ? Math.max(...ends) : Date.parse(st.updatedAt);
  return Number.isFinite(end) ? Math.max(0, end - start) : null;
}

/** 상태별로 할 수 있는 동작 [{op, mode?, label}]. 지금 상자(headline)와 목록 한 줄이 같은 것을 쓴다. 끝난 작업(DONE·ABORTED)은 정리 전까지 정리 */
function actionsFor(st) {
  const abort = { op: 'abort', label: '중단' };
  switch (st.status) {
    case 'RUNNING':
      return [abort];
    case 'PLANNED':
      return [{ op: 'approve', label: '승인하고 시작' }, abort];
    case 'BLOCKED':
      return [{ op: 'retry', label: '다시 시도' }, abort];
    case 'READY':
    case 'LIMIT':
      return [
        { op: 'import', mode: 'patch', label: '원본에 적용(patch)' },
        { op: 'import', mode: 'branch', label: '별도 브랜치로(branch)' },
      ];
    case 'DONE':
    case 'ABORTED':
      return st.cleaned ? [] : [{ op: 'cleanup', label: '정리' }];
    default:
      return [];
  }
}

/** 예전에 저장된 작업의 없어진 막힘 사유(origin)는 라벨·사유 없이 막힌 단계만 남긴다 (저장 상태는 그대로) */
const withoutOldBlock = (st) => (st.blocked?.code === 'origin' ? { ...st, blocked: { round: st.blocked.round, role: st.blocked.role } } : st);

/** 목록 한 줄 */
export function listItem(saved, now = Date.now()) {
  const st = withoutOldBlock(saved);
  const o = D.overview(st);
  const c = counts(st);
  return {
    id: st.id,
    title: o.title,
    repo: st.task.repo,
    status: st.status,
    statusText: statusText(st),
    // code: 막힌 사유 코드(budget·timeout 등 — 화면이 비용 한도로 막힌 작업에 한도 올리기 칸을 보인다)
    // 팀으로 도는 작업의 막힘은 teams(막힌 팀별 { name, code, label, reason, round, role })도 함께 (팀 없는 작업은 지금 그대로)
    blocked: st.blocked?.label ? { code: st.blocked.code ?? null, label: st.blocked.label, reason: st.blocked.reason, ...(st.blocked.teams ? { teams: st.blocked.teams } : {}) } : null,
    round: o.round,
    // 계획 단계: 계획 단계가 있는 작업이 아직 1회차를 열지 않았으면 'plan' (목록·단계 띠가 '계획'으로 보인다), 아니면 null.
    // 팀으로 나눠 도는 작업은 teams(팀 단계) | merge(합치기) | all(합친 뒤 전체 검증)
    phase: D.teamPhase(st) ?? (st.task.plan && !st.rounds.length ? 'plan' : null),
    maxRounds: st.task.limits.maxRounds,
    met: c.met,
    checking: c.checking,
    unmet: c.unmet,
    total: c.total,
    elapsedMs: elapsedMs(st, now),
    usd: o.usd, // 진행 요약 비용 포함
    sumUsd: o.sumUsd, // 그중 진행 요약(sum 역할)에 쓴 비용
    usdUnknown: o.usdUnknown,
    callCount: st.calls.length,
    actions: actionsFor(st),
    // 정리 기록 { at, removed:[what], kept:[{ what, reason }] } | null
    cleaned: st.cleaned ?? null,
    createdAt: st.createdAt,
    updatedAt: st.updatedAt,
  };
}

/** 호출이 도는 사본 루트: 시작 상태 린트는 시작 상태 사본(store.lintStartDir: 격리 사본 옆 `<id>.lint-start`), 그 밖은 격리 사본 */
export const callRoot = (st, c) => (c.role === 'lintStart' ? `${st.workspace}.lint-start` : c.team ? (st.teams?.find((t) => t.name === c.team)?.workspace ?? st.workspace) : st.workspace);

const runningCalls = (st) => st.calls.filter((c) => c.status === 'running').sort((a, b) => a.n - b.n);

/**
 * 지금 남은 것: { tone, summary, waiting(한 문장), waits(불릿: [{brief, full}]), next, actions:[{op, mode?, label}], live, end }
 * waiting·next는 lp가 그대로 쓴다. 현황판 상태 상자는 live(지금 실행 중인 줄)와 end(끝난 상태의 종료 사유)를 쓴다.
 * opts: { now(경과 계산 시각), live:{ 호출 번호: { activity } | { lines, seenAt } }(서버가 이어 읽은 활동 요약, 또는 출력 줄과 그 줄을 처음 본 시각) }
 */
export function headline(st, opts = {}) {
  const h = { ...headlineText(st), actions: actionsFor(st), live: st.status === 'RUNNING' ? liveLines(st, opts) : [], end: endText(st) };
  if (st.status === 'BLOCKED') {
    const b = st.blocked || {};
    return { ...h, waits: [labeled(`막힘: ${b.label || '사유 미상'}`, ' — ', null, b.reason)] };
  }
  return { waits: [same(h.waiting)], ...h };
}

const DOING = { plan: '계획 중', impl: '구현 중', fix: '수정 중', check: '검사 명령 실행 중', lint: '린트 실행 중', lintStart: '시작 상태 린트 실행 중', rev: '판정 중', med: '중재 중', merge: '팀 결과 합치는 중', resolve: '합치기 충돌 해결 중' };

/** 팀 이름 → 그 팀의 보기 (없으면 작업 그대로) */
const teamOf = (st, name) => {
  const t = st.teams?.find((x) => x.name === name);
  return t ? D.teamView(st, t) : st;
};

/**
 * 화면·lp status에 보일 진행 요약: 그 호출의 최신 요약 시도가 실패(시간 초과·형식 오류·건너뜀 포함)했으면 null — 지난 요약을 지금 문구로 내보내지 않는다.
 * 다음 유효한 요약이 오면 sumError가 지워져 다시 보인다
 */
const shownSummary = (c) => (c.sumError ? null : (c.summary ?? null));

/**
 * 상태 상자 첫 줄들: 실행 중인 역할과 그 호출의 경과(호출마다 그 호출의 시작 기준). 같은 회차의 검증1·2는 한 줄로 묶고, 한 명이 끝나면 남은 역할만.
 * → [{ text, doing, roles, elapsedMs(호출이 하나일 때만), calls:[{ n, role, elapsedMs, activity:{ steps, lastAt, idleMs, started, shell }, summary, afterSummary }] }]
 * summary: 진행 요약(sum 역할) { at, upto, now, why, done:[{at, title, text}], conditions } | null — 그 호출 기록의 것만(검증 둘이 함께 돌면 칸마다 자기 것)
 * afterSummary: 요약 입력의 경계(summary.upto) 뒤에서 끝난 보이는 활동이 있나 (서버가 이어 읽은 마지막 활동 위치 live[n].lastPos와 견준다)
 * 에이전트 호출은 최근 활동, 검사·린트 셸 호출(shell)은 출력 마지막 1~2줄(사본 경로는 상대 경로로).
 * idleMs: 마지막 활동 뒤 지난 시간(활동 줄의 이벤트 시각, 없으면 처음 본 시각 기준)
 */
function liveLines(st, { now = Date.now(), live = {} } = {}) {
  const groups = [];
  for (const c of runningCalls(st)) {
    // 팀 작업: 같은 팀·같은 회차의 검증1·2만 한 줄로 묶는다
    const g = REV(c.role) && groups.find((x) => x.kind === 'rev' && x.round === c.round && x.team === (c.team ?? null));
    if (g) g.calls.push(c);
    else groups.push({ kind: REV(c.role) ? 'rev' : c.role, round: c.round, team: c.team ?? null, calls: [c] });
  }
  return groups.map((g) => {
    let doing = DOING[g.kind] || '진행 중';
    if (g.kind === 'med') {
      const v = g.team ? teamOf(st, g.team) : st;
      const round = roundOf(v, g.round);
      const n = ['rev1', 'rev2'].reduce((s, k) => s + (resultOf(st, round?.[k])?.findings.length || 0), 0);
      doing = `${doing} · 지적 ${n}건`;
    }
    const roles = g.calls.map((c) => c.role);
    const base = g.kind === 'rev' ? `${roles.map((r) => ROLE_KO[r]).join('·')} ${doing}` : doing;
    // 팀 호출이면 줄 앞에 팀 이름 (팀이 없는 작업은 지금과 같다)
    const text = g.team ? `팀 ${g.team} · ${base}` : base;
    const calls = g.calls.map((c) => {
      // 경과는 호출마다 그 호출의 시작 시각 기준 (같은 줄에 묶여도 따로 센다)
      const t0 = Date.parse(c.startedAt);
      const elapsed = Number.isFinite(t0) ? Math.max(0, now - t0) : null;
      const shell = c.kind === 'shell';
      const l = live[c.n] || {};
      // 서버가 호출별로 이어 읽어 만든 요약(l.activity)이 있으면 그것, 없으면 받은 줄로 계산
      const a = l.activity || activity(l.lines || [], { root: callRoot(st, c), seenAt: l.seenAt ?? null, shell });
      const at = Date.parse(a.lastAt);
      const summary = shownSummary(c);
      // 요약 입력의 경계(로그 바이트 위치) 뒤에서 끝난 보이는 활동이 있으면 요약 이후 새 활동 (분 단위 시각이 아니라 위치로 견준다)
      const afterSummary = !!summary && Number.isFinite(summary.upto) && Number.isFinite(l.lastPos) && l.lastPos > summary.upto;
      return { n: c.n, role: c.role, elapsedMs: elapsed, activity: { ...a, shell, idleMs: Number.isFinite(at) ? Math.max(0, now - at) : null }, summary, afterSummary };
    });
    // 줄의 경과: 호출이 하나면 그 호출의 경과, 여럿이면 null(호출마다 calls[].elapsedMs)
    const elapsedMs = calls.length === 1 ? calls[0].elapsedMs : null;
    return { text, doing, roles, round: g.round, elapsedMs, calls, ...(g.team ? { team: g.team } : {}) };
  });
}

/** 검사 관문에 걸린 한 토막: 중재는 고칠 것을 남기지 않았지만 검사가 실패 */
const CHECK_LEFT = (c) => `검사 실패 (exit ${c.exit})`;

/** 끝난 상태의 종료 사유 {brief, full} (진행 중이면 null). 예: '3회차 한도 도달 · 차단 지적 4건 → 남은 수정 3건' */
function endText(st) {
  const cur = st.rounds.at(-1);
  const r = cur?.n ?? 0;
  const lintNote = (n) => (n ? ` · 린트 새 위반 ${n}건` : '');
  switch (st.status) {
    case 'READY': {
      const blocking = cur ? ['rev1', 'rev2'].flatMap((k) => resultOf(st, cur[k])?.findings || []).filter((f) => f.severity === 'blocking').length : 0;
      return same(`${r}회차 · ${blocking ? `차단 지적 ${blocking}건 모두 판정됨` : '차단 지적 없음'} → 통합 준비됨`);
    }
    case 'LIMIT': {
      const mediated = [...st.rounds].reverse().find((x) => resultOf(st, x.med));
      const blocking = mediated ? ['rev1', 'rev2'].flatMap((k) => resultOf(st, mediated[k])?.findings || []).filter((f) => f.severity === 'blocking').length : 0;
      const R = D.remaining(st).toReady;
      const fixes = new Set(R.openFixes.map((l) => l.fix?.id ?? l.id)).size;
      return same(`${r}회차 한도 도달 · 차단 지적 ${blocking}건 → 남은 수정 ${fixes}건${R.check ? ` · ${CHECK_LEFT(R.check)}` : ''}${lintNote(R.lint?.length)}`);
    }
    case 'BLOCKED': {
      const b = st.blocked || {};
      const at = b.round ? `${b.round}회차${b.role ? ` ${ROLE_KO[b.role] || b.role}` : ''}에서 ` : '';
      return labeled(`${at}막힘 · ${b.label || '사유 미상'}`, ' — ', null, b.reason);
    }
    case 'ABORTED':
      return same('중단됨 — 더 기다리는 것 없음');
    case 'PLANNED':
      return same('계획 승인 대기 — 계획을 읽고 한도를 정해 승인하면 1회차 구현을 시작한다');
    case 'DONE': {
      // 한도 도달에서 가져왔으면 그때의 종료 사유(남은 수정)를 그대로 잇는다
      const limit = D.beforeImport(st) === 'LIMIT' ? ` · ${endText({ ...st, status: 'LIMIT' }).brief}` : '';
      return same(`가져옴 — ${importedHow(st)}${limit}`);
    }
    default:
      return null;
  }
}

/** 가져온 방식 한 줄: '브랜치 logpose/T-0001' | '원본 작업 트리에 적용 (n파일)' */
function importedHow(st) {
  const im = st.imported || {};
  return im.mode === 'branch' ? `브랜치 ${im.branch}` : `원본 작업 트리에 적용 (${(im.files || []).length}파일)`;
}

/** 비용 한도·시간 초과로 막힌 작업의 다음 단계 덧붙임: 같은 작업에서 한도를 올려 다시 시도하는 법 */
const RAISE_HINT = {
  budget: (st) => `비용 한도를 올려 이어 가려면 lp retry ${st.id} --usd x — 지금 한도 $${st.task.limits.maxUsd}보다 크고 쓴 비용 이상`,
  timeout: (st) => `호출 시간을 늘려 이어 가려면 lp retry ${st.id} --min m — 지금 ${st.task.limits.callTimeoutMin}분보다 크게`,
};

/**
 * 팀 단계·합치기 중의 진행 문구: 팀마다 '팀 a 2회차 구현 중' 또는 끝난 상태. → { waiting, waits, next } | null(그 밖)
 */
function teamRunning(st) {
  const phase = D.teamPhase(st);
  if (phase === 'teams') {
    const ws = st.teams.map((t) => `팀 ${t.name} ${teamNow(st, t)}`);
    return { waiting: ws.join(' · '), waits: ws.map(same), next: `모든 팀의 회차가 끝나면 팀 결과 합치기 → 전체 검사·검증1·검증2·중재 (팀 ${st.teams.length}개)` };
  }
  if (phase === 'merge') {
    const r = st.calls.some((c) => c.role === 'resolve' && c.status === 'running');
    const w = r ? '충돌 해결(구현)이 반환 대기' : '팀 결과 합치는 중';
    return { waiting: w, waits: [same(w)], next: '합친 결과로 전체 검사 → 검증1·검증2 → 중재' };
  }
  return null;
}

/** 팀 하나의 지금 한 줄: '2회차 구현 중' | '통합 준비됨' | '한도 도달' | '막힘 · 사유' | '대기' */
function teamNow(st, t) {
  if (t.outcome) return STATUS_KO[t.outcome];
  if (t.blocked) return `막힘 · ${t.blocked.label || '사유 미상'}`;
  const run = runningCalls(st).filter((c) => c.team === t.name);
  if (run.length) return `${run[0].round}회차 ${run.map((c) => ROLE_KO[c.role] || c.role).join('·')} 중`;
  return st.status === 'RUNNING' ? `${t.rounds.at(-1)?.n ?? 1}회차 다음 단계 준비 중` : '대기';
}

function headlineText(saved) {
  // 팀 작업: 팀 단계·합치기 중이면 팀 문구, 그 뒤(전체 검증)는 팀 호출을 뺀 보기로 지금과 같은 문구
  const tr = saved.status === 'RUNNING' ? teamRunning(saved) : null;
  const st = D.mainView(saved);
  const c = counts(st);
  if (tr) {
    const summary = `완료 조건 ${c.total}개 중 충족 ${c.met} · 확인 중 ${c.checking} · 미충족 ${c.unmet}`;
    return { tone: 'run', summary, ...tr };
  }
  const summary = `완료 조건 ${c.total}개 중 충족 ${c.met} · 확인 중 ${c.checking} · 미충족 ${c.unmet}`;
  const max = st.task.limits.maxRounds;
  const cur = st.rounds.at(-1) || null;
  const r = cur?.n ?? 1;
  switch (st.status) {
    case 'RUNNING': {
      const rows = cur ? cur.snapshot || D.conditionRound(st, cur.n) : [];
      const prevMed = cur && cur.n > 1 ? resultOf(st, roundOf(st, cur.n - 1)?.med) : null;
      const waits = runningCalls(st).map((call) => {
        const { role } = call;
        if (REV(role)) {
          const ids = rows.filter((x) => x.verify === 'review' && x.judges[role] == null).map((x) => x.id);
          return ids.length ? `${subj(role)} ${ids.join('·')} 판정 반환 대기` : `${subj(role)} 반환 대기`;
        }
        if (role === 'plan') return '계획이 반환 대기';
        if (role === 'impl') return `구현(${call.round}회차)이 반환 대기`;
        if (role === 'fix') {
          const fx = (prevMed?.fixes || []).map((f) => `${f.id}${f.condition ? `(${f.condition})` : ''}`);
          const ln = cur && cur.n > 1 ? D.lintResult(st, roundOf(st, cur.n - 1))?.new.length || 0 : 0;
          const ck = cur && cur.n > 1 ? D.checkGate(st, roundOf(st, cur.n - 1)) : null;
          if (ck) fx.push(CHECK_LEFT(ck));
          if (ln) fx.push(`린트 새 위반 ${ln}건`);
          return `수정(${call.round}회차)이 반환 대기${fx.length ? ` — ${fx.join(', ')}` : ''}`;
        }
        if (role === 'check') return `검사 명령(${st.task.check}) 결과 대기`;
        if (LINT(role)) return `린트 명령(${st.task.lint})${role === 'lintStart' ? '을 시작 상태에서' : ''} 결과 대기`;
        if (role === 'med') {
          const round = roundOf(st, call.round);
          const n = ['rev1', 'rev2'].reduce((s, k) => s + (resultOf(st, round?.[k])?.findings.length || 0), 0);
          return `중재가 판정 반환 대기 (지적 ${n}건)`;
        }
        return `${ROLE_KO[role] || role} 반환 대기`;
      });
      const tail = r < max ? `있으면 ${r + 1}회차${r + 1 === max ? '(마지막)' : ''}` : '있으면 한도 도달';
      // 이번 회차 검사가 이미 실패했으면 차단 지적이 없어도 통합 준비됨이 되지 않는다
      const failed = cur && resultOf(st, cur.check)?.pass === false;
      const end = failed ? (r < max ? `검사가 실패해 ${r + 1}회차${r + 1 === max ? '(마지막)' : ''} 수정` : '검사가 실패해 한도 도달') : st.task.lint ? `차단이 없으면 린트 → 새 위반도 없으면 통합 준비됨, ${tail}` : `차단이 없으면 통합 준비됨, ${tail}`;
      if (!waits.length) waits.push('다음 호출 준비 중');
      const base = { tone: 'run', summary, waiting: waits.join(' · '), waits: waits.map(same) };
      if (st.task.plan && !st.plan?.approvedAt) return { ...base, next: '계획 → 사용자가 계획·한도 승인 → 1회차 구현' };
      if (cur && cur.med != null) {
        const med = resultOf(st, cur.med);
        const left = (med && D.medLeft(med)) || D.checkGate(st, cur);
        if (st.task.lint && !left) return { ...base, next: `린트 → 새 위반이 없으면 통합 준비됨, ${tail}` };
        return { ...base, next: `${r + 1}회차 수정` };
      }
      // 다음 단계 = 아직 채택되지 않았고 지금 돌고 있지도 않은 단계 (구현이 끝나고 검사 호출 전이면 검사부터)
      const live = new Set(runningCalls(st).filter((c) => !cur || c.round === cur.n).map((c) => (WORK(c.role) ? 'work' : c.role)));
      const todo = (k) => (!cur || cur[k] == null) && !live.has(k);
      const steps = [];
      if (todo('work')) steps.push(r === 1 ? '구현' : '수정');
      if (todo('check')) steps.push('검사');
      const revs = ['rev1', 'rev2'].filter(todo);
      if (revs.length) steps.push(revs.map((k) => ROLE_KO[k]).join('·'));
      if (todo('med')) steps.push('중재');
      return { ...base, next: [...steps, end].join(' → ') };
    }
    case 'PLANNED': {
      const q = st.plan?.result?.questions?.length || 0;
      return {
        tone: 'run',
        summary,
        waiting: `계획 승인 대기 — 계획을 읽고 한도를 정해 승인하면 1회차 구현을 시작한다${q ? ` · 계획의 질문 ${q}건` : ''}`,
        next: `승인(lp approve ${st.id} [--rounds n] [--usd x] [--min m] [--goal "…"]${q ? ' [--answer "…"]…(질문 순서대로)' : ''}) 또는 중단`,
      };
    }
    case 'READY':
      return { tone: 'ok', summary, waiting: '기다리는 것 없음 — 통합 준비됨', next: `변경을 원본에 가져온다: patch(원본 작업 트리에 적용) 또는 branch(logpose/${st.id} 브랜치)` };
    case 'LIMIT': {
      const R = D.remaining(st).toReady;
      const left = R.openFixes.length;
      const lint = R.lint?.length ? ` · 린트 새 위반 ${R.lint.length}건` : '';
      return { tone: 'bad', summary, waiting: `회차 한도(${max}회차)에 도달 — 차단 지적 ${left}건${R.check ? ` · ${CHECK_LEFT(R.check)}` : ''}${lint}이 남음`, next: R.check && !left ? '실패한 검사를 확인하고 가져오거나(patch·branch) 그대로 둔다' : '남은 지적을 확인하고 가져오거나(patch·branch) 그대로 둔다' };
    }
    case 'BLOCKED': {
      const b = st.blocked || {};
      const at = b.round ? `(${b.round}회차 ${ROLE_KO[b.role] || b.role || ''})`.replace(' )', ')') : '';
      return {
        tone: 'bad',
        summary,
        waiting: `막힘: ${b.label || '사유 미상'}${b.reason ? ` — ${b.reason}` : ''}`,
        next: `다시 시도하면 막힌 단계${at}부터 이어 간다${RAISE_HINT[b.code] ? ` (${RAISE_HINT[b.code](st)})` : ''}. 그만두려면 중단`,
      };
    }
    case 'ABORTED':
      return { tone: 'none', summary, waiting: '중단됨 — 더 기다리는 것 없음', next: '격리 사본은 남아 있다. 이어 하려면 새 작업으로 만든다' };
    case 'DONE': {
      if (D.beforeImport(st) === 'LIMIT') {
        const L = headlineText({ ...st, status: 'LIMIT' });
        return { tone: 'bad', summary, waiting: `가져옴 — ${importedHow(st)} · 한도 도달 상태에서 가져옴: ${L.waiting}`, next: '남은 지적은 가져온 결과에도 남아 있다. 고치려면 새 작업으로 만든다' };
      }
      return { tone: 'ok', summary, waiting: `가져옴 — ${importedHow(st)}`, next: '끝' };
    }
    default:
      return { tone: 'none', summary, waiting: st.status, next: '' };
  }
}

const normPath = (p) => String(p || '').replace(/^\.\//, '');

/** 파일 → 관련 조건 집합: 구현·수정 반환의 tests(file↔condition)와 검증 지적(file↔condition) */
export function fileConditions(st) {
  const m = new Map();
  const add = (file, cond) => {
    if (!file || !cond) return;
    const p = normPath(file);
    if (!m.has(p)) m.set(p, new Set());
    m.get(p).add(cond);
  };
  for (const c of st.calls) {
    if (c.status !== 'ok' || !c.result) continue;
    if (WORK(c.role)) for (const t of c.result.tests || []) add(t.file, t.condition);
    if (REV(c.role)) for (const f of c.result.findings || []) add(f.file, f.condition);
  }
  return m;
}

const decisionLabel = (d) => `${DECISION_KO[d.decision] || d.decision}${d.criterion ? ` (${d.criterion})` : ''}`;
const testsText = (tests) => `시험: ${tests.map((t) => `${t.name} (${t.file})`).join(', ')}`;

/**
 * 조건 하나의 과정: [{ call, round, role, at, tone(ok|bad|run|none), brief, full }] (brief: 화면 불릿, full: 자르지 않은 원문)
 * 표시 시각(at: 호출이 끝난 시각, 없으면 시작 시각) 순, 같으면 호출 번호 순. 진행 중 항목은 at=null(지금)로 맨 뒤.
 * check 조건은 구현·수정·검사 호출만 본다(검증 판정이 없는 조건이라 검증 지적·중재는 지적 표와 상세에서 본다).
 */
export function conditionStory(st, cond) {
  const out = [];
  const review = cond.verify === 'review';
  for (const c of st.calls) {
    if (LINT(c.role) || c.role === 'plan' || (!review && !WORK(c.role) && c.role !== 'check')) continue;
    const at = c.status === 'running' ? null : c.endedAt || c.startedAt || null;
    const push = (tone, say) => out.push({ call: c.n, round: c.round, role: c.role, at, tone, ...(typeof say === 'string' ? same(say) : say) });
    const tested = (label, tests) => ({ brief: `${label} — 시험 ${tests.length}건`, full: `${label} — ${testsText(tests)}` });
    const relevant = review || c.role === 'check';
    if (c.status === 'running') {
      if (relevant) push('run', `지금 · ${ROLE_KO[c.role]} ${REV(c.role) || c.role === 'med' ? '판정 대기' : c.role === 'check' ? '결과 대기' : '반환 대기'}`);
      continue;
    }
    if (c.status !== 'ok') {
      if (relevant) push('bad', labeled(`${ROLE_KO[c.role]} ${CALL_KO[c.status] || c.status}`, ': ', null, c.error));
      continue;
    }
    const r = c.result || {};
    if (WORK(c.role)) {
      const tests = (r.tests || []).filter((t) => t.condition === cond.id);
      if (c.role === 'impl') {
        if (tests.length) push('ok', tested('구현', tests));
        else if (review) push('none', '구현 — 이 조건에 연결한 시험 없음');
      } else {
        const fixes = (resultOf(st, roundOf(st, c.round - 1)?.med)?.fixes || []).filter((f) => f.condition === cond.id);
        const label = ['수정', fixes.map((f) => f.id).join(', ')].filter(Boolean).join(' ');
        if (tests.length) push('ok', tested(label, tests));
        else if (fixes.length) push('ok', `${label} — 이 조건에 연결한 시험 없음`);
      }
    } else if (c.role === 'check') {
      push(r.pass ? 'ok' : 'bad', `검사 ${r.pass ? '통과' : '실패'} (exit ${r.exit})`);
    } else if (REV(c.role)) {
      if (review) {
        const j = (r.conditions || []).find((x) => x.id === cond.id);
        const s = j?.status || 'unknown';
        push(s === 'met' ? 'ok' : s === 'unmet' ? 'bad' : 'none', labeled(`${ROLE_KO[c.role]}: ${JUDGE_KO[s]}`, ' — ', j?.brief, j?.evidence));
      }
      for (const f of (r.findings || []).filter((x) => x.condition === cond.id)) {
        push(f.severity === 'blocking' ? 'bad' : 'none', labeled(`${ROLE_KO[c.role]} 지적 ${f.id} (${SEV_KO[f.severity] || f.severity})`, ': ', f.brief, f.text));
      }
    } else if (c.role === 'med') {
      const round = roundOf(st, c.round);
      const mine = ['rev1', 'rev2'].flatMap((k) => resultOf(st, round?.[k])?.findings || []).filter((f) => f.condition === cond.id);
      const ids = new Set(mine.map((f) => f.id));
      for (const d of (r.decisions || []).filter((x) => ids.has(x.finding))) {
        push(d.decision === 'fix' ? 'bad' : 'none', labeled(`중재: ${d.finding} → ${decisionLabel(d)}`, ' — ', d.brief, d.reason));
      }
      for (const fx of (r.fixes || []).filter((x) => x.condition === cond.id || x.findings.some((f) => ids.has(f)))) {
        push('bad', labeled(`수정 지시 ${fx.id}`, ': ', fx.brief, fx.instruction));
      }
    }
  }
  const key = (x) => {
    const t = x.at === null ? NaN : Date.parse(x.at);
    return Number.isFinite(t) ? t : Infinity;
  };
  // 같은 호출의 항목끼리는 넣은 순서(판정 → 지적, 판정 → 수정 지시)를 지킨다
  return out.map((x, i) => [x, i]).sort(([a, i], [b, j]) => key(a) - key(b) || a.call - b.call || i - j).map(([x]) => x);
}

/**
 * 화면에 보이는 조건 판정: met(충족) | unmet(미충족) | split(판정 갈림) | wait(대기).
 * 중재 전 review 조건은 두 검증의 판정으로 정한다: 둘 중 하나라도 아직이면 대기, 갈리면 판정 갈림(한쪽 미충족만으로 미충족이라 하지 않는다).
 * 검사 실패가 대기·판정 갈림을 덮지 않는다(원시 검사 결과는 표 머리와 check 조건 줄에). 두 검증이 다 충족일 때만 검사 결과가 갈음한다.
 * 중재 뒤(또는 회차 스냅숏)에는 확정 판정(계산된 상태) 그대로. check 조건은 검사 결과만.
 */
export function shownStatus(verify, cur, mediated) {
  const j = cur?.judges || {};
  if (verify === 'check') return j.check === 'met' ? 'met' : j.check === 'unmet' ? 'unmet' : 'wait';
  if (mediated) return cur?.status === 'met' ? 'met' : cur?.status === 'unmet' ? 'unmet' : 'wait';
  const r = [j.rev1, j.rev2];
  if (r.some((v) => v == null)) return 'wait';
  if (r.every((v) => v === 'met')) return j.check === 'met' ? 'met' : j.check === 'unmet' ? 'unmet' : 'wait';
  if (r.every((v) => v === 'unmet')) return 'unmet';
  return r.includes('met') && r.includes('unmet') ? 'split' : 'wait';
}

/** 지금 회차가 중재를 지났나 (스냅숏이 있으면 끝난 회차) */
const mediatedNow = (st) => {
  const cur = st.rounds.at(-1);
  return !!cur && (cur.snapshot != null || resultOf(st, cur.med) != null);
};

/** 상단 집계: 조건 표와 같은 기준 { met, unmet, split, wait, total } */
export function tally(st, rows = conditionRows(st, null)) {
  const n = (s) => rows.filter((r) => r.shown === s).length;
  return { met: n('met'), unmet: n('unmet'), split: n('split'), wait: n('wait'), total: rows.length };
}

/** 조건 표 머리의 이번 회차 검사 결과 { text, tone } (회차가 없으면 null) */
export function checkHead(st) {
  const cur = st.rounds.at(-1);
  if (!cur) return null;
  const c = callOf(st, cur.check);
  if (c?.status === 'ok') return c.result.pass ? { text: '검사 통과', tone: 'ok' } : { text: `검사 실패 (exit ${c.result.exit})`, tone: 'bad' };
  if (runningCalls(st).some((x) => x.role === 'check' && x.round === cur.n)) return { text: '검사 실행 중', tone: 'none' };
  return { text: '검사 대기', tone: 'none' };
}

/** 조건 행: conditionTable + 직전 회차(prev)·지금 회차(cur)·화면 판정(shown)·그 회차 지적 수·과정·연결 파일(바뀐 파일 중) */
export function conditionRows(st, changes) {
  const fc = fileConditions(st);
  const changed = changes ? new Set((changes.files || []).map((f) => f.path)) : null;
  const last = st.rounds.at(-1);
  const roundFindings = last ? ['rev1', 'rev2'].flatMap((k) => resultOf(st, last[k])?.findings || []) : [];
  const mediated = mediatedNow(st);
  return D.conditionTable(st).map((row) => {
    const cond = st.task.conditions.find((c) => c.id === row.id);
    const cur = row.rounds.at(-1) ?? null;
    const shown = shownStatus(row.verify, cur, mediated);
    const revs = [cur?.judges?.rev1, cur?.judges?.rev2];
    return {
      id: row.id,
      name: cond?.name ?? null, // 작업 파일의 짧은 이름(선택)
      text: row.text,
      verify: row.verify,
      rounds: row.rounds,
      prev: row.rounds.length >= 2 ? row.rounds.at(-2) : null,
      cur,
      now: row.now,
      shown,
      // 두 검증이 다 반환했는데 표가 판정 갈림·대기(한쪽 판정 없음)인 조건: 중재 판정을 기다린다 (남은 것의 판정 대기에 같은 기준으로)
      awaitsMed:
        !mediated && row.verify === 'review' && revs.every((v) => v != null) && (shown === 'split' || (shown === 'wait' && revs.includes('unknown'))),
      findingCount: roundFindings.filter((f) => f.condition === row.id).length,
      story: conditionStory(st, cond),
      files: [...fc.entries()]
        .filter(([p, cs]) => cs.has(row.id) && (!changed || changed.has(p)))
        .map(([p]) => p)
        .sort(),
    };
  });
}

/** 지적에 짝을 붙인다: say(지적), decision.say(중재 이유), fix.say(수정 지시). 원문 문자열 필드는 그대로(lp가 읽는다) */
const withSay = (l) => ({
  ...l,
  say: pair(l.brief, l.text),
  decision: l.decision && { ...l.decision, say: pair(l.decision.brief, l.decision.reason) },
  fix: l.fix && { ...l.fix, say: pair(l.fix.brief, l.fix.instruction) },
});

/** 지적 행: findingLives + 짝 + 검증 원문(agentId·repro)·관련 호출·라벨·재검증 근거(짝) */
export function findingRows(st) {
  return D.findingLives(st).map((l) => {
    const round = roundOf(st, l.round);
    const next = roundOf(st, l.round + 1);
    const reviewCall = round?.[l.source] ?? null;
    const list = resultOf(st, reviewCall)?.findings || [];
    const raw = list.find((f) => f.id === l.id) || {};
    const ref = `${ROLE_KO[l.source]} · ${list.indexOf(raw) + 1 || '?'}번`;
    const med = resultOf(st, round?.med);
    let followUp = l.followUp;
    if (followUp && (l.condition || l.fix)) {
      // 그 검증의 수정 재확인(rechecks) 근거, 없으면(이전 기록) 같은 조건의 판정 근거
      const ev = (k) => {
        const v = resultOf(st, next?.[k]);
        const rc = l.fix ? (v?.rechecks || []).find((x) => x.fix === l.fix.id) : null;
        if (rc) return labeled(`${l.fix.id} ${RECHECK_KO[rc.status] || rc.status}`, ' — ', null, rc.evidence);
        const j = (v?.conditions || []).find((x) => x.id === l.condition);
        return j ? pair(j.brief, j.evidence) : null;
      };
      followUp = { ...followUp, evidence: { rev1: ev('rev1'), rev2: ev('rev2') } };
    }
    return {
      ...withSay(l),
      followUp,
      agentId: raw.agentId ?? null,
      repro: raw.repro ?? null,
      reviewCall,
      medCall: med ? round.med : null,
      fixCall: l.fix && next?.work != null ? next.work : null,
      location: l.file ? `${l.file}${l.line ? `:${l.line}` : ''}` : '',
      sourceLabel: `${l.round}회차 ${ROLE_KO[l.source]}`,
      ref, // 읽을 수 있는 출처: '검증2 · 3번' (회차가 섞이면 refRound)
      refRound: `${l.round}회차 ${ref}`,
      severityLabel: SEV_KO[l.severity] || l.severity,
      goalImpactLabel: l.goalImpact ? GOAL_IMPACT_KO[l.goalImpact] || l.goalImpact : null,
      decisionLabel: l.decision ? decisionLabel(l.decision) : med ? '판정 없음' : '중재 전',
      nowLabel: NOW_KO[l.now] || l.now,
    };
  });
}

/**
 * 팀 단계에서 넘어온 지적(mv.carried)의 지금 상태: 전체 검증 1회차 중재가 다시 판정했으면 그 판정과 그 뒤, 아니면 재확인 결과.
 * → 팀 지적 행에 덮어쓸 필드 (넘어온 지적이 아니면 {})
 */
function settled(mv, f) {
  const c = (mv.carried || []).find((x) => x.id === f.id);
  if (!c) return {};
  const row = findingRows(mv).find((x) => x.team && x.id === f.id);
  if (row) return Object.fromEntries(['decision', 'decisionLabel', 'fix', 'followUp', 'medCall', 'fixCall', 'now', 'nowLabel'].map((k) => [k, row[k]]));
  const now = { fixed: 'resolved', unfixed: 'unresolved' }[c.recheck] ?? (mv.rounds.length ? 'checking' : 'open');
  return { now, nowLabel: NOW_KO[now] || now };
}

/** 호출 한 줄 요약 */
export function callBrief(c) {
  if (!c) return '';
  if (c.status === 'running') return '진행 중';
  if (c.status !== 'ok') return CALL_KO[c.status] || c.status;
  const r = c.result || {};
  if (c.role === 'plan') return `단계 ${(r.steps || []).length} · 파일 ${(r.files || []).length} · 규모 ${SIZE_KO[r.size] || r.size} · 예상 ${r.rounds}회차`;
  if (c.role === 'merge') return `파일 ${(r.changedFiles || []).length} · ${(r.conflicts || []).length ? `충돌 ${r.conflicts.length}` : '충돌 없음'}`;
  if (WORK(c.role)) return `파일 ${(r.changedFiles || []).length} · 시험 ${(r.tests || []).length}`;
  if (c.role === 'check') return r.pass ? '통과' : `실패 (exit ${r.exit})`;
  if (c.role === 'lintStart') return `시작 상태 위반 ${r.total ?? 0}`;
  if (c.role === 'lint') return `새 위반 ${(r.new || []).length} · 기존 위반 ${r.existing ?? 0}`;
  if (REV(c.role)) {
    const fs = r.findings || [];
    const b = fs.filter((f) => f.severity === 'blocking').length;
    const nb = fs.length - b;
    return `${b ? `차단 ${b}` : '차단 없음'}${nb ? ` · 그 밖 ${nb}` : ''}`;
  }
  if (c.role === 'med') {
    const ds = r.decisions || [];
    const hold = ds.filter((d) => d.decision === 'hold').length;
    const rec = ds.filter((d) => d.decision === 'record').length;
    return `수정 ${(r.fixes || []).length}건${hold ? ` · 보류 ${hold}` : ''}${rec ? ` · 기록 ${rec}` : ''}`;
  }
  return '';
}

/** 호출 패널의 요약: 반환(status ok·blocked)을 짝으로. 검사·반환 없는 호출은 null */
function callDigest(c) {
  const r = c.result;
  if (!r || c.role === 'check' || LINT(c.role)) return null;
  if (c.role === 'plan') return { say: pair(`규모 ${SIZE_KO[r.size] || r.size} · 예상 ${r.rounds}회차`, r.approach) };
  if (WORK(c.role) || c.role === 'merge') return { say: pair(r.brief, r.summary), files: r.changedFiles || [], tests: r.tests || [], outOfScope: (r.outOfScope || []).map((x) => pair(null, x)) };
  if (REV(c.role)) {
    return {
      verdict: r.verdict,
      conditions: (r.conditions || []).map((x) => ({ id: x.id, status: x.status, say: pair(x.brief, x.evidence) })),
      findings: (r.findings || []).map((f) => ({ id: f.id, condition: f.condition, severity: f.severity, goalImpact: f.goalImpact ?? null, say: pair(f.brief, f.text) })),
    };
  }
  return {
    say: pair(r.brief, r.summary),
    decisions: (r.decisions || []).map((d) => ({ finding: d.finding, decision: d.decision, label: decisionLabel(d), say: pair(d.brief, d.reason) })),
    fixes: (r.fixes || []).map((f) => ({ id: f.id, condition: f.condition, say: pair(f.brief, f.instruction) })),
  };
}

/**
 * 호출 상세의 요약: 목록용 한 줄 + 오류(짝)·반환 요약(digest) + home(이 기기의 홈 — 화면이 셸 로그의 경로를 ~로 보인다).
 * opts.home: 기본 os.homedir()
 */
export function callSummary(st, c, { home = os.homedir() } = {}) {
  return { ...callRow(st, c), errorSay: c.error ? pair(null, c.error) : null, digest: callDigest(c), home };
}

/** 목록용 호출 한 줄 (프로세스 정보·반환 본문 제외) */
export function callRow(st, c) {
  const role = st.task.roles[WORK(c.role) ? 'impl' : c.role];
  return {
    n: c.n,
    round: c.round,
    role: c.role,
    kind: c.kind,
    model: c.model,
    effort: c.kind === 'shell' ? null : role?.effort ?? null,
    attempt: c.attempt,
    status: c.status,
    startedAt: c.startedAt,
    endedAt: c.endedAt,
    ms: ms(c),
    exit: c.exit,
    tokens: c.tokens,
    usd: c.usd,
    sessionId: c.sessionId,
    error: c.error,
    brief: callBrief(c),
    // 호출이 도는 사본 루트: 화면이 셸 로그(검사·린트 출력)의 사본 경로를 상대 경로로 보인다 (원문 로그는 그대로)
    root: callRoot(st, c),
    // 팀 단계 호출이면 팀 이름 (팀이 없는 작업·팀 밖 호출은 null)
    team: c.team ?? null,
  };
}

/**
 * 회차 행: roundSummaries + 짝(풀려던 수정 항목 say, 구현 요약 work, 중재 요약 med)·단계 요약·진행 중 회차의 남은 단계·남은 회차 자리.
 * state: done(결과 있음) | running(작업이 RUNNING인 마지막 미완 회차, current) | blocked | aborted | stopped(그 밖의 미완).
 * 남은 회차 자리는 RUNNING과 BLOCKED(다시 시도 가능)만.
 */
export function roundRows(st) {
  const active = st.status === 'RUNNING' || st.status === 'BLOCKED';
  const last = st.rounds.at(-1);
  const rows = D.roundSummaries(st).map((s) => {
    const round = roundOf(st, s.round);
    const current = st.status === 'RUNNING' && round === last && !round.outcome;
    const state = round.outcome ? 'done' : current ? 'running' : st.status === 'BLOCKED' ? 'blocked' : st.status === 'ABORTED' ? 'aborted' : 'stopped';
    const steps = s.steps.map((x) => ({ ...x, brief: callBrief(callOf(st, x.n)) }));
    let pending = [];
    if (current) {
      const running = new Set(runningCalls(st).map((c) => (WORK(c.role) ? 'work' : c.role)));
      pending = ['work', 'check', 'rev1', 'rev2', 'med'].filter((k) => round[k] == null && !running.has(k)).map((k) => (k === 'work' ? (round.n === 1 ? 'impl' : 'fix') : k));
    }
    const aimed = { ...s.aimed, fixes: s.aimed.fixes.map((f) => ({ ...f, say: pair(f.brief, f.instruction) })) };
    const done = (k) => {
      const r = resultOf(st, round[k]);
      return r ? pair(r.brief, r.summary) : null;
    };
    return { ...s, aimed, work: done('work'), med: done('med'), steps, current, state, pending, planned: false };
  });
  if (active) {
    const max = st.task.limits.maxRounds;
    for (let n = (last?.n ?? 0) + 1; n <= max; n++) rows.push({ round: n, planned: true, last: n === max, current: false, state: 'planned', steps: [], pending: [] });
  }
  return rows;
}

/**
 * 계획 단계: 계획 단계가 없는 작업은 null. 있으면
 * { call(계획 호출 번호|null), result(계획 반환|null), suggestion({ maxRounds|maxUsd|callTimeoutMin: { value, fixed, basis } }|null),
 *   approvedAt, limits(확정 한도|null), fixed(작업 파일에 적은 한도 항목), goal·direction·notGoals(승인 때 확정한 목표, 승인 전·이전 기록은 null·[]),
 *   answers(승인 때 받은 질문의 답, 승인 전·이전 기록은 null) }
 */
export function planView(st) {
  if (!st.task.plan) return null;
  const p = st.plan || {};
  return {
    call: p.call ?? null,
    result: p.result ?? null,
    suggestion: p.suggestion ?? null,
    approvedAt: p.approvedAt ?? null,
    limits: p.limits ?? null,
    fixed: st.task.limitsFixed || [],
    goal: p.goal ?? null,
    direction: p.direction ?? [],
    notGoals: p.notGoals ?? [],
    // 승인 때 받은 계획 질문의 답(질문과 같은 순서, '' = 답 없음). 승인 전·이전 기록은 null
    answers: p.answers ?? null,
    // 팀 나누기: 계획이 둘 이상의 팀으로 나눴을 때만 [{ name, conditions, files, why }] (한 팀·이전 기록은 null),
    // 한 팀으로 승인할 때의 한도 제안, 승인 때 고른 것 plan | one (승인 전·나누지 않은 계획은 null)
    teams: (p.result?.teams?.length ?? 0) > 1 ? p.result.teams : null,
    suggestionOne: p.suggestionOne ?? null,
    teamsChoice: p.teams ?? null,
  };
}

/**
 * 조건별 진행 요약 한 줄: 유효한 요약(shownSummary)이 있는 가장 최근 구현·수정 호출(진행 중·끝남 모두)의 것만 → { call, at, items:{ 조건 id: 한 줄 } } | null.
 * 그 요약의 조건 배열이 비었거나 어떤 조건의 줄이 빠졌으면 그 줄은 비운다(앞선 호출의 줄을 끌어오지 않는다).
 * 검사·검증·중재 중에도 마지막 구현·수정의 요약이 남는다. 작업 기록을 정리한 것이며 판정이 아니다(판정 칸은 바꾸지 않는다)
 */
export function condNotes(st) {
  const c = st.calls.filter((x) => WORK(x.role) && shownSummary(x)).at(-1);
  if (!c) return null;
  const items = Object.fromEntries((c.summary.conditions || []).filter((x) => x?.text).map((x) => [x.id, x.text]));
  return { call: c.n, at: c.summary.at ?? null, items };
}

/**
 * 팀 행: [{ name, conditions, files, why, workspace, status(READY|LIMIT|BLOCKED|RUNNING|ABORTED|WAIT), statusText, round, stage(지금 단계 글), now(지금 한 줄),
 *   summary(진행 중 호출의 진행 요약 now | null), calls:[진행 중 호출 번호], met, total(맡은 review 조건 수), usd, blocked }]
 */
export function teamRows(st, { now = Date.now() } = {}) {
  const costs = D.teamCosts(st);
  return st.teams.map((t) => {
    const v = D.teamView(st, t);
    const cur = t.rounds.at(-1);
    const rows = cur ? cur.snapshot || D.conditionRound(v, cur.n) : [];
    const met = rows.filter((r) => r.verify === 'review' && r.status === 'met').length;
    const run = runningCalls(st).filter((c) => c.team === t.name);
    const status = t.outcome || (t.blocked ? 'BLOCKED' : st.status === 'RUNNING' ? 'RUNNING' : st.status === 'ABORTED' ? 'ABORTED' : 'WAIT');
    const summary = run.map(shownSummary).find((x) => x?.now)?.now ?? null;
    const stage = run.length ? `${run[0].round}회차 ${run.map((c) => ROLE_KO[c.role] || c.role).join('·')}` : cur ? `${cur.n}회차` : '시작 전';
    const t0 = run.length ? Math.min(...run.map((c) => Date.parse(c.startedAt)).filter(Number.isFinite)) : NaN;
    return {
      name: t.name,
      conditions: t.conditions,
      files: t.files,
      why: t.why,
      workspace: t.workspace,
      status,
      statusText: status === 'WAIT' ? '대기' : STATUS_KO[status] || status,
      round: cur?.n ?? 0,
      stage,
      now: teamNow(st, t),
      summary,
      calls: run.map((c) => c.n),
      elapsedMs: Number.isFinite(t0) ? Math.max(0, now - t0) : null,
      met,
      total: t.conditions.length,
      usd: costs.teams.find((x) => x.name === t.name)?.usd ?? 0,
      blocked: t.blocked ?? null,
    };
  });
}

/** 상세: 목록 한 줄 + 작업 파일·호출·조건·지적·회차·남은 것·지금 남은 것·변경 파일. home: 이 기기의 홈(화면이 셸 로그 경로를 ~로) */
export function taskDetail(saved, { changes: given = null, now = Date.now(), live = {}, home = os.homedir() } = {}) {
  const st = withoutOldBlock(saved);
  // 팀 작업: 조건·회차·남은 것은 합친 뒤 전체 검증(팀 호출을 뺀 보기)으로, 팀마다의 진행은 teams에. 팀이 없는 작업은 mv === st
  const mv = D.mainView(st);
  // { unavailable: 안내 }: 정리로 격리 사본을 지워 변경 목록을 볼 수 없음 (바뀐 파일을 모르는 것과 같게 다룬다)
  const unavailable = given?.unavailable ?? null;
  const changes = unavailable ? null : given;
  const fc = fileConditions(st);
  const files = (changes?.files || []).map((f) => ({ ...f, conditions: [...(fc.get(f.path) || [])].sort() }));
  const left = D.remaining(mv);
  const owner = new Map((st.teams || []).flatMap((t) => t.conditions.map((id) => [id, t.name])));
  const conditions = st.teams?.length ? conditionRows(mv, changes).map((r) => ({ ...r, team: owner.get(r.id) ?? null })) : conditionRows(st, changes);
  // 지적: 팀 단계의 지적(id에 팀 이름, team)과 전체 검증의 지적(team null)
  // 조건 밖으로 남는 것: 팀 작업은 팀 단계 것(stage 'team', 전체 검증 중재가 다시 판정한 지적은 빼고) + 전체 검증 것(stage 'all').
  // 팀이 없는 작업은 지금 그대로
  const judged = st.teams?.length ? new Set(D.findingLives(mv).map((l) => l.id)) : null;
  const outside = judged ? [...D.teamOutside(st).filter((l) => !judged.has(l.id)), ...left.outside.map((l) => ({ ...l, team: l.team ?? null, stage: 'all' }))] : left.outside;
  const findings = st.teams?.length
    ? [...st.teams.flatMap((t) => findingRows(D.teamView(st, t)).map((f) => ({ ...f, ...settled(mv, f), team: t.name, sourceLabel: `팀 ${t.name} ${f.sourceLabel}`, refRound: `팀 ${t.name} ${f.refRound}` }))), ...findingRows(mv).filter((f) => !f.team).map((f) => ({ ...f, team: null }))]
    : findingRows(st);
  return {
    ...listItem(st, now),
    // from: 가져오기 전 상태(READY | LIMIT). 이전 기록은 마지막 회차 결과로 채운다
    imported: st.imported ? { ...st.imported, from: D.beforeImport(st) } : null,
    task: st.task,
    origin: st.origin,
    repoName: path.basename(st.origin || ''),
    workspace: st.workspace,
    home,
    base: { commit: st.base?.commit ?? null },
    running: runningCalls(st).map((c) => c.role),
    calls: st.calls.map((c) => callRow(st, c)),
    conditions,
    findings,
    rounds: roundRows(mv),
    // 팀으로 나눠 도는 작업만: 팀마다 이름·상태·회차·지금 하는 일·맡은 조건 충족 수·비용 (팀이 없으면 null)
    teams: st.teams?.length ? teamRows(st, { now }) : null,
    // 합치기 기록 { call, conflicts:[{ path, kind, teams }], at, resolve(충돌 해결 호출 번호|null) } | null
    merge: st.merge ? { ...st.merge, resolve: st.rounds[0]?.work != null && st.rounds[0].work !== st.merge.call ? st.rounds[0].work : null } : null,
    remaining: { ...left, toReady: { ...left.toReady, openFixes: left.toReady.openFixes.map(withSay) }, outside: outside.map(withSay) },
    lint: lintSummary(st),
    plan: planView(st),
    // 다시 시도 때 올린 한도 기록 [{ at, from, to }] (없으면 [])
    limitChanges: st.limitChanges ?? [],
    // 확정 목표 { text, direction, notGoals } | null (계획 단계 작업은 승인 뒤, 계획 단계 없는 작업은 작업 파일의 goal)
    goal: D.goalOf(st),
    headline: headline(st, { now, live }),
    tally: tally(st, conditions),
    checkHead: checkHead(st),
    // 조건별 진행 요약 한 줄 (sum 역할이 없거나 아직 없으면 null)
    condNotes: condNotes(st),
    changes: { files, add: changes?.add ?? 0, del: changes?.del ?? 0, ...(unavailable ? { unavailable } : {}) },
  };
}
