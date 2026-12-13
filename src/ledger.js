// M3: 요구별 진척·결과 구분·수락 보류 예외·F8 집계. 작업 JSON만 읽는 순수 함수 (상태를 바꾸지 않는다).
//
//  reqProgress(t)      승인 요구(현재 버전)마다 연결 항목·항목 상태·마지막 통과 검증본(M2)·케이스 증거(M1b)와 요구 상태
//  itemOutcome(t, i)   항목 결과: 실패·통과·검증 제한·유형별 예외(refactor·config·이미 충족)·진행·대기
//  resultTally(t)      결과별 집계 + 생략한 단계 + 항목 호출 수·비용 합
//  acceptExceptions(t) 수락을 사용자 판단까지 보류하는 예외 (F4: 설정과 무관하게 보류)
//  f8Tally(tasks)      F8 파일럿 집계: 예외 없음으로 분류된 작업의 수락·반려·사용자 미확인·연속 수락, 수동 확인에서만 발견한 문제
//  reviewState(t)      M5 교차 검토: 판정 이력·지금 판정(변경본이 바뀌었으면 만료)·미검토 이력·검토 비용
//  constraintTally(t)  M5 제약 기록(작업): 검사별 발동·판정 실패 종류·검토 이견·누락·재시도·비용·고정 회귀 사례
//  constraintReport(tasks, repo)  M5 제약 기록(저장소): 설정(모델·검토·제약 세트)별로 같은 표 — 모델 교체·제약 완화 전후 비교
import crypto from 'node:crypto';
import { WAIVABLE } from './checks.js';
import { DEFAULT_REVIEW_MODEL, VERDICT_KO } from './review.js';

/** 요구 상태 (화면 표시 순서) */
export const REQ_STATUS_KO = { todo: '미착수', active: '진행', pass: '통과', limited: '검증 제한', accepted: '수락', rejected: '반려' };
/** 항목 결과 */
export const OUTCOME_KO = {
  pending: '대기',
  active: '진행',
  fail: '실패',
  pass: '통과',
  limited: '검증 제한',
  refactor: '예외 · 변경 전후(refactor)',
  config: '예외 · 설정(config·chore)',
  satisfied: '예외 · 이미 충족',
};
/** 수락 보류 예외 */
export const EXCEPTION_KO = {
  'req-change': '요구 변경',
  limit: '검증 제한',
  followup: '후속 제안 미결정',
  dissent: '에이전트 이견',
  'doc-mismatch': '요구·구현 불일치',
  'review-dissent': '교차 검토 이견',
  'review-blocked': '필수 검토 막힘',
  'review-expired': '검토 판정 만료',
  unreviewed: '미검토',
};
/** F8: 전환 검토를 안내하는 연속 수락 수 (PLAN-final F8 추천 기준). 안내만 하고 자동 전환하지 않는다 */
export const F8_THRESHOLD = 20;

const approved = (t) => t.reqs?.approved?.at(-1) || null;

/** 작업 전체에 걸린 검증 제한이 있는가 (프로필 없음 = 종료 코드 판정, 필수 검사 예외, 예전 설정) */
export function taskLimited(t) {
  if (t.config?.profile !== 'node') return true;
  if (t.config.legacyReport) return true;
  return (t.limits || []).some((l) => l.kind === 'missing-check');
}

/** 수정 1차: 작업 전체에 걸린 검증 제한의 문구 (없으면 '') */
export function taskLimitText(t) {
  if (!taskLimited(t)) return '';
  if (t.config?.profile !== 'node') return '프로필 없음 — 종료 코드 판정 (케이스 단위 실패→통과 확인 없음)';
  const parts = [];
  if (t.config.legacyReport) parts.push('예전 설정에서 변환 (프로필 승인·필수 검사 확인 없음)');
  for (const l of t.limits || []) if (l.kind === 'missing-check') parts.push(`${WAIVABLE[l.check] || l.check} 없음 (사유: ${l.reason})`);
  return parts.join(' · ');
}

/** 항목에 기록된 검증 제한 (케이스 확인 없음·승인한 기존 실패) */
function itemLimited(t, item) {
  if (item.evidence?.type === 'no-case') return true;
  return (t.limits || []).some((l) => (l.kind === 'no-case' || l.kind === 'prefail') && l.item === item.id);
}

export function itemOutcome(t, item) {
  let key;
  if (item.stage === 'done') {
    if (itemLimited(t, item)) key = 'limited';
    else if (item.kind === 'refactor') key = 'refactor';
    else if (item.kind === 'satisfied') key = 'satisfied';
    else if (item.kind === 'config' || item.kind === 'chore') key = 'config';
    else key = 'pass';
  } else if (item.stage === 'pending' || !item.stage) key = 'pending';
  else if (item.lastFailure || Object.values(item.marks || {}).includes('fail')) key = 'fail';
  else key = 'active';
  return { key, ko: OUTCOME_KO[key] };
}

const ids = (cs) => (cs || []).map((c) => c.id);
/** 케이스 증거 (M1b): 변경 전(실패 재현·변경 전 통과)과 변경 뒤(검증) 케이스 */
function casesOf(e) {
  if (!e) return null;
  if (e.type === 'fail-to-pass') return { red: ids(e.red), green: ids(e.green), recheck: ids(e.recheck) };
  if (e.type === 'same-before-after') return { red: ids(e.before), green: ids(e.green), recheck: ids(e.recheck) };
  if (e.type === 'existing-result') return { red: [], green: ids(e.cases), recheck: ids(e.recheck) };
  return null;
}

/** 항목의 마지막 통과 검증본. current=false: 그 뒤 항목이 다시 열림(요구 변경 등) — 이전 통과 기록 */
function checkpointOf(t, item) {
  const cp = (t.checkpoints || []).filter((c) => c.item === item.id).at(-1);
  return cp ? { n: cp.n, tree: cp.tree, commit: cp.commit, at: cp.at, current: item.stage === 'done' } : null;
}

export function reqProgress(t) {
  const v = approved(t);
  if (!v) return [];
  const decision = t.acceptance?.decision || null;
  const limitedTask = taskLimited(t);
  return v.items.map((r) => {
    const linked = (t.items || []).filter((i) => (i.reqs || []).includes(r.id));
    const items = linked.map((i) => ({
      id: i.id,
      title: i.title,
      kind: i.kind || '',
      stage: i.stage,
      outcome: itemOutcome(t, i),
      failures: i.failures || 0,
      calls: i.calls || 0,
      costUsd: i.costUsd || 0,
      checkpoint: checkpointOf(t, i),
      evidence: i.evidence ? { type: i.evidence.type, source: i.evidence.source, cmd: i.evidence.cmd, code: i.evidence.code } : null,
      cases: casesOf(i.evidence),
    }));
    const allDone = linked.length > 0 && linked.every((i) => i.stage === 'done');
    const started = linked.some((i) => i.stage && i.stage !== 'pending');
    let status;
    if (decision === 'reject') status = 'rejected';
    else if (!allDone) status = started ? 'active' : 'todo';
    else if (decision === 'accept') status = 'accepted';
    else if (limitedTask || items.some((i) => i.outcome.key === 'limited')) status = 'limited';
    else status = 'pass';
    return {
      id: r.id,
      text: r.text,
      version: v.version,
      status,
      statusKo: REQ_STATUS_KO[status],
      unconfirmed: decision === 'auto' && allDone,
      items,
    };
  });
}

/**
 * 결과 집계. 항목 결과(통과·항목 검증 제한·유형별 예외·실패…)는 항목 단위로 세고, 작업 전체에 걸린 검증 제한(프로필 없음·
 * 필수 검사 예외·예전 설정)은 taskLimit에 따로 둔다: { limited, text, items: 그 제한이 걸린 완료 항목 수(= 완료 항목 전부) }.
 */
export function resultTally(t) {
  const out = { pass: 0, limited: 0, exceptions: { refactor: 0, config: 0, satisfied: 0 }, failingNow: 0, failures: 0, skipped: 0, pending: 0, active: 0, calls: 0, costUsd: 0 };
  for (const i of t.items || []) {
    const k = itemOutcome(t, i).key;
    if (k in out.exceptions) out.exceptions[k] += 1;
    else if (k === 'fail') out.failingNow += 1;
    else out[k] += 1;
    out.failures += i.failures || 0;
    out.skipped += Object.values(i.marks || {}).filter((m) => m === 'skip').length;
    out.calls += i.calls || 0;
    out.costUsd += i.costUsd || 0;
  }
  const limited = taskLimited(t);
  out.taskLimit = { limited, text: limited ? taskLimitText(t) : '', items: limited ? (t.items || []).filter((i) => i.stage === 'done').length : 0 };
  return out;
}

/** 아직 사용자가 정하지 않은 후속 제안 (채택했어도 요구·계획 재승인 전이면 미결정) */
export const openFollowups = (t) => (t.followups || []).filter((f) => ['proposed', 'adopted', 'drafted', 'approved'].includes(f.status));

/**
 * 수락을 사용자 판단까지 보류하는 예외 (PLAN-final F4). M4: 문서 단계 에이전트가 보고한 요구·구현 불일치(t.docMismatches).
 * 교차 검토 이견(M5)은 그 단계가 들어올 때 여기에 더한다.
 */
export function acceptExceptions(t) {
  const out = [];
  const versions = t.reqs?.approved || [];
  if (versions.length > 1) out.push({ kind: 'req-change', text: `작업 중 요구가 바뀜 (요구 v${versions[0].version} → v${versions.at(-1).version})` });
  if (taskLimited(t) || (t.items || []).some((i) => i.stage === 'done' && itemLimited(t, i))) out.push({ kind: 'limit', text: limitLine(t) });
  const open = openFollowups(t);
  if (open.length) out.push({ kind: 'followup', text: `사용자가 정하지 않은 후속 제안 ${open.length}건 (${open.map((f) => f.id).join(', ')})` });
  const ds = t.dissents || [];
  if (ds.length) out.push({ kind: 'dissent', text: `에이전트가 사유를 들어 이견을 냄 ${ds.length}건 — ${ds.map((d) => `${d.item || '작업'} ${d.kind === 'blocked' ? '진행 불가' : '재계획 요청'}: ${d.reason}`).join(' / ')}` });
  const mm = t.docMismatches || [];
  if (mm.length) out.push({ kind: 'doc-mismatch', text: `문서 단계 에이전트가 요구와 구현이 다르다고 보고함 ${mm.length}건 — ${mm.map((m) => `${m.req || '(요구 미지정)'}: ${m.detail}`).join(' / ')}` });
  const rv = reviewException(t);
  if (rv) out.push(rv);
  return out;
}

// ───────────── M5: 교차 검토 판정과 제약 기록 ─────────────

/** 완료 후보(변경본) = 마지막 검증본 tree (없으면 작업 시작 tree) */
export const candidateTree = (t) => (t.checkpoints || []).at(-1)?.tree || t.workspace?.startTree || null;
const candidateN = (t) => (t.checkpoints || []).at(-1)?.n || 0;

/**
 * 교차 검토 상태. history: 판정마다(작업당 완료 후보 한 번 + 사용자 "다시 검토") — 시도(attempts, 자동 재시도 최대 1회)·분류·이견과
 * 근거 확인 결과·미검토(unreviewed)·이견 수용(dissentAccepted)·만료(expired). current: 마지막 판정, expired는 판정 tree가 지금 변경본과
 * 다르거나 만료 기록이 있으면 true. unreviewed: 미검토로 남은 판정 (완료 뒤에도 남음).
 */
export function reviewState(t) {
  const c = t.config || {};
  const r = t.review || {};
  const history = r.history || [];
  const last = history.at(-1) || null;
  const cand = candidateTree(t);
  const current = last
    ? {
        ...last,
        expired: Boolean(last.expired) || (cand != null && last.tree !== cand),
        expiredWhy: last.expired?.reason || (cand != null && last.tree !== cand ? `검토 뒤 변경본이 바뀜 (검증본 ${last.checkpoint} → ${candidateN(t)})` : ''),
        kindKo: VERDICT_KO[last.kind] || last.kind,
      }
    : null;
  // 수정 1차(차단 1): 지금 변경본(같은 tree)에 남은 미해결 유효한 이견. 같은 변경본은 다시 검토(뒤의 통과 판정)로 풀리지 않고,
  // 수정(새 검증본 → 만료)하거나 사유를 적어 수용해야 풀린다
  const open = [...history].reverse().find((h) => h.kind === 'valid' && !h.dissentAccepted && !h.expired && (cand == null || h.tree === cand));
  const openDissent = open ? { ...open, kindKo: VERDICT_KO.valid } : null;
  return {
    enabled: Boolean(c.review),
    backend: c.review || '',
    model: c.review ? c.reviewModel || DEFAULT_REVIEW_MODEL : '',
    required: Boolean(c.review && c.reviewRequired),
    current,
    openDissent,
    pending: r.pending || null,
    history,
    unreviewed: history.filter((h) => h.unreviewed).map((h) => ({ n: h.n, tree: h.tree, checkpoint: h.checkpoint, kind: h.kind, reason: h.reason, ...h.unreviewed })),
    costUsd: r.costUsd || 0,
    // 검토 비용 상한 (응답 뒤 토큰 × 가격으로 판정 — 호출 중 청구를 미리 막지 못함)
    maxUsd: Number(c.reviewMaxUsd) > 0 ? Number(c.reviewMaxUsd) : null,
    calls: r.calls || 0,
    tokens: r.tokens || { input: 0, output: 0 },
  };
}

const cite = (d) => `${d.file}:${d.line} ${d.issue}`;

/** 교차 검토가 남긴 수락 보류 예외 (없으면 null) */
function reviewException(t) {
  const s = reviewState(t);
  const cur = s.current;
  if (!cur) return null;
  const od = s.openDissent;
  if (od && od.n !== cur.n) {
    const valid = od.dissents.filter((d) => d.valid);
    return { kind: 'review-dissent', text: `${od.backend}:${od.model} 유효한 이견 ${valid.length}건(판정 ${od.n}, 같은 변경본) — ${valid.map(cite).join(' / ')} — 다시 검토로는 풀리지 않음. 수정하거나 사유를 적어 수용해야 완료` };
  }
  if (cur.expired) return s.enabled ? { kind: 'review-expired', text: `${cur.expiredWhy || '검토 뒤 변경본이 바뀜'} — 다시 검토해야 함` } : null;
  if (cur.kind === 'valid') {
    const valid = cur.dissents.filter((d) => d.valid);
    const accepted = cur.dissentAccepted ? ` · 사용자 수용 사유: ${cur.dissentAccepted.text}` : ' — 수정하거나 사유를 적어 수용해야 완료';
    return { kind: 'review-dissent', text: `${cur.backend}:${cur.model} 유효한 이견 ${valid.length}건 — ${valid.map(cite).join(' / ')}${accepted}` };
  }
  if (cur.kind === 'invalid' || cur.kind === 'unavailable') {
    if (cur.unreviewed) return { kind: 'unreviewed', text: `${VERDICT_KO[cur.kind]} (${cur.reason}) — ${cur.unreviewed.by === 'user' ? `사용자가 사유를 적어 미검토로 수락: ${cur.unreviewed.text}` : '필수 검토가 아니라 미검토로 진행'}` };
    if (cur.blocked) return { kind: 'review-blocked', text: `필수 검토가 막힘 — ${VERDICT_KO[cur.kind]}: ${cur.reason} (자동 재시도 ${Math.max(0, cur.attempts.length - 1)}회 뒤). "다시 검토" 또는 사유를 적어 "미검토로 수락"` };
  }
  return null;
}

/** 고정 회귀 사례: 실패 재현 → 통과로 끝난 케이스 (제약을 줄일 때 다시 돌릴 사례) */
export function regressionCases(t) {
  const out = [];
  for (const i of t.items || []) {
    if (i.stage !== 'done' || i.evidence?.type !== 'fail-to-pass') continue;
    for (const c of i.evidence.red || []) out.push({ task: t.id, item: i.id, reqs: i.reqs || [], case: c.id, file: c.file, at: i.doneAt || null });
  }
  return out;
}

const add = (m, k, n = 1) => {
  if (n) m[k] = (m[k] || 0) + n;
  return m;
};
const addAll = (m, src) => {
  for (const [k, n] of Object.entries(src || {})) add(m, k, n);
  return m;
};

/** 발동 기록 (runner가 t.triggers에 쌓음). 예전 작업이면 남은 기록(위반 목록·항목 실패 수)에서 다시 센다 */
function triggersOf(t) {
  if (t.triggers) return t.triggers;
  const violations = {};
  for (const v of t.violations || []) for (const x of v.list || []) add(violations, x.kind);
  const fails = {};
  for (const i of t.items || []) addAll(fails, i.fails);
  return { violations, fails, cases: {}, legacy: true };
}

/**
 * 작업 단위 제약 기록. violations: 변경 검사 위반 종류별(보호 파일 포함), fails: 판정 실패 단계별, cases: 실패 케이스 분류별,
 * review: 검토 시도 분류별 + 만료·미검토·이견 수용, retries: 실제로 다시 실행한 항목·검토(자동+사용자)·문서 재시도
 * (예전 기록은 항목·문서 재시도를 모름 → null, known: false),
 * missed: 사용자 반려로 드러난 문제(누락), 비용(에이전트 + 검토), 고정 회귀 사례.
 */
export function constraintTally(t) {
  const tr = triggersOf(t);
  const review = { pass: 0, valid: 0, invalid: 0, unavailable: 0, expired: 0, unreviewed: 0, dissentAccepted: 0 };
  let reviewRetries = 0;
  for (const h of t.review?.history || []) {
    for (const a of h.attempts || []) add(review, a.kind);
    // 수정 1차(차단 2): 실제로 다시 부른 호출만 (비용 상한·백엔드 없음으로 부르지 않은 시도는 빼고, 첫 호출은 재시도가 아님 — 사용자 "다시 검토"는 첫 호출부터)
    const calls = (h.attempts || []).filter((a) => a.error !== 'skip').length;
    reviewRetries += h.retry === 'user' ? calls : Math.max(0, calls - 1);
    if (h.expired) review.expired += 1;
    if (h.unreviewed) review.unreviewed += 1;
    if (h.dissentAccepted) review.dissentAccepted += 1;
  }
  // 수정 1차(차단 2): 항목·문서 재시도는 실행기가 실제로 다시 실행할 때 센 기록(tr.retries)만 쓴다. 그 기록이 없는 예전 작업은
  // 실패 수로 바꿔 채우지 않고 "모름"(null, known: false)으로 둔다
  const known = Boolean(tr.retries);
  const items = known ? tr.retries.items || 0 : null;
  const docs = known ? tr.retries.docs || 0 : null;
  const reviewCostUsd = t.review?.costUsd || 0;
  const missed = t.acceptance?.decision === 'reject' ? [{ task: t.id, title: t.title, at: t.acceptance.at, reason: t.acceptance.text, late: Boolean(t.acceptance.late) }] : [];
  return {
    violations: { ...(tr.violations || {}) },
    fails: { ...(tr.fails || {}) },
    cases: { ...(tr.cases || {}) },
    review,
    retries: { items, review: reviewRetries, docs, total: known ? items + reviewRetries + docs : null, known },
    missed,
    agentCostUsd: t.costUsd || 0,
    reviewCostUsd,
    costUsd: (t.costUsd || 0) + reviewCostUsd,
    regressions: regressionCases(t),
    legacy: Boolean(tr.legacy),
  };
}

/** 설정 묶음: 구현 모델 · 검토(백엔드:모델, 필수 여부) · 제약 세트(검사 규칙의 해시). 같은 묶음끼리 한 행으로 센다 */
export function setupOf(t) {
  const c = t.config || {};
  const model = c.model || '기본 모델';
  const reviewer = c.review ? `${c.review}:${c.reviewModel || DEFAULT_REVIEW_MODEL} (${c.reviewRequired ? '필수' : '선택'})` : '검토 없음';
  const rules = {
    profile: c.profile || '',
    protected: c.protected || [],
    testGlobs: c.testGlobs || [],
    suppressions: c.suppressions || [],
    suppressionAllow: c.suppressionAllow || [],
    maxFailures: c.maxFailures,
    maxLintFixes: c.maxLintFixes,
    // 수정 1차(차단 3): 검사 범위를 정하는 실제 설정 — 명령·실행 경로·켜짐 여부·사유 있는 예외가 다르면 다른 묶음
    testAll: String(c.testAll || '').trim(),
    testDir: c.testDir || '',
    lint: String(c.lint || '').trim(),
    lintFix: String(c.lintFix || '').trim(),
    typecheck: String(c.typecheck || '').trim(),
    typecheckOn: Boolean(c.typecheckOn),
    docTemplate: c.docTemplate || '',
    waived: (t.limits || [])
      .filter((l) => l.kind === 'missing-check')
      .map((l) => l.check)
      .sort(),
    acceptMode: c.acceptMode || 'all',
  };
  const hash = crypto.createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 6);
  return { key: `${model}|${reviewer}|${hash}`, label: `${model} · ${reviewer} · 제약 ${hash}`, model, reviewer, constraints: hash, rules };
}

/**
 * 저장소 단위 제약 기록 (repo를 비우면 모든 작업). rows: 설정 묶음별(처음 작업 순서) — 작업 수·수락·누락(반려)·판단 대기,
 * 검사별 발동·판정 실패 종류·검토 분류, 재시도·비용·고정 회귀 사례 수. 모델을 바꾸거나 제약을 줄인 뒤 같은 표에서 전후를 비교한다.
 */
export function constraintReport(tasks, repo = '') {
  const list = (tasks || []).filter((t) => !repo || t.repo === repo).sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const rows = new Map();
  const totals = { tasks: 0, missed: 0, retries: 0, costUsd: 0, regressions: 0 };
  const missed = [];
  const regressions = [];
  for (const t of list) {
    const s = setupOf(t);
    const x = constraintTally(t);
    if (!rows.has(s.key)) {
      rows.set(s.key, {
        setup: { label: s.label, model: s.model, reviewer: s.reviewer, constraints: s.constraints },
        from: t.createdAt || null,
        to: null,
        tasks: 0,
        accepted: 0,
        missed: 0,
        open: 0,
        violations: {},
        fails: {},
        cases: {},
        review: {},
        retries: 0,
        retriesUnknown: 0,
        costUsd: 0,
        reviewCostUsd: 0,
        regressions: 0,
      });
    }
    const row = rows.get(s.key);
    row.to = t.createdAt || row.to;
    row.tasks += 1;
    const d = t.acceptance?.decision;
    if (d === 'accept' || d === 'auto') row.accepted += 1;
    else if (d === 'reject') row.missed += 1;
    else row.open += 1;
    addAll(row.violations, x.violations);
    addAll(row.fails, x.fails);
    addAll(row.cases, x.cases);
    addAll(row.review, x.review);
    // 예전 기록(재시도 모름)은 아는 검토 재시도만 더하고 따로 센다
    row.retries += x.retries.known ? x.retries.total : x.retries.review;
    if (!x.retries.known) row.retriesUnknown += 1;
    row.costUsd += x.costUsd;
    row.reviewCostUsd += x.reviewCostUsd;
    row.regressions += x.regressions.length;
    totals.tasks += 1;
    totals.missed += x.missed.length;
    totals.retries += x.retries.known ? x.retries.total : x.retries.review;
    totals.costUsd += x.costUsd;
    totals.regressions += x.regressions.length;
    missed.push(...x.missed);
    regressions.push(...x.regressions);
  }
  return { repo: repo || null, rows: [...rows.values()], totals, missed, regressions };
}

function limitLine(t) {
  if (t.config?.profile !== 'node') return '프로필 없음 — 종료 코드 판정 (케이스 단위 실패→통과 확인 없음)';
  const parts = [];
  if (t.config.legacyReport) parts.push('예전 설정에서 변환');
  for (const l of t.limits || []) {
    if (l.kind === 'missing-check') parts.push(`${WAIVABLE[l.check] || l.check} 없음`);
    else if (l.kind === 'prefail') parts.push(`${l.item} 기존 실패 ${l.cases.length}건 허용`);
    else if (l.kind === 'no-case') parts.push(`${l.item} 케이스 확인 없음`);
  }
  return parts.join(' · ') || '케이스 확인 없이 끝난 항목';
}

/**
 * F8 집계. 예외 없음 = 수락 판정 때 acceptCheck.exceptions가 비어 있던 작업. 수락 대기에 닿지 않은 작업은 세지 않는다.
 *  - accepted: 사용자 수락 (자동 완료 뒤 나중에 수락한 것 포함) · rejected: 사용자 반려 · unconfirmed: 자동 완료 뒤 확인 안 함 · pending: 판단 대기
 *  - streak: 판정 시각 순서로 마지막 반려 뒤 연속 사용자 수락 수 (사용자 미확인은 세지도 끊지도 않음)
 *  - manualFindings: 예외 없음 작업의 반려 사유 = 앱이 예외로 잡지 못하고 수동 확인에서만 발견한 문제
 *  - suggest: 연속 수락이 기준(20) 이상 — 전환 검토 안내일 뿐 설정은 바꾸지 않는다 (autoSwitch는 항상 false)
 */
export function f8Tally(tasks) {
  const blank = () => ({ total: 0, accepted: 0, rejected: 0, unconfirmed: 0, pending: 0 });
  const noException = { ...blank(), streak: 0 };
  const withException = blank();
  const manualFindings = [];
  const decided = [];
  for (const t of tasks || []) {
    const c = t.acceptCheck;
    if (!c) continue;
    const clean = (c.exceptions || []).length === 0;
    const bucket = clean ? noException : withException;
    bucket.total += 1;
    const d = t.acceptance?.decision;
    if (d === 'accept') bucket.accepted += 1;
    else if (d === 'reject') bucket.rejected += 1;
    else if (d === 'auto') bucket.unconfirmed += 1;
    else bucket.pending += 1;
    if (!clean || !d) continue;
    decided.push({ d, at: t.acceptance.at || '' });
    if (d === 'reject') manualFindings.push({ task: t.id, title: t.title, repo: t.repo, at: t.acceptance.at, reason: t.acceptance.text, mode: c.mode });
  }
  decided.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  for (const x of decided) {
    if (x.d === 'reject') noException.streak = 0;
    else if (x.d === 'accept') noException.streak += 1;
  }
  manualFindings.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return { noException, withException, manualFindings, threshold: F8_THRESHOLD, suggest: noException.streak >= F8_THRESHOLD, autoSwitch: false };
}
