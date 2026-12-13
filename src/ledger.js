// M3: 요구별 진척·결과 구분·수락 보류 예외·F8 집계. 작업 JSON만 읽는 순수 함수 (상태를 바꾸지 않는다).
//
//  reqProgress(t)      승인 요구(현재 버전)마다 연결 항목·항목 상태·마지막 통과 검증본(M2)·케이스 증거(M1b)와 요구 상태
//  itemOutcome(t, i)   항목 결과: 실패·통과·검증 제한·유형별 예외(refactor·config·이미 충족)·진행·대기
//  resultTally(t)      결과별 집계 + 생략한 단계 + 항목 호출 수·비용 합
//  acceptExceptions(t) 수락을 사용자 판단까지 보류하는 예외 (F4: 설정과 무관하게 보류)
//  f8Tally(tasks)      F8 파일럿 집계: 예외 없음으로 분류된 작업의 수락·반려·사용자 미확인·연속 수락, 수동 확인에서만 발견한 문제
import { WAIVABLE } from './checks.js';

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
export const EXCEPTION_KO = { 'req-change': '요구 변경', limit: '검증 제한', followup: '후속 제안 미결정', dissent: '에이전트 이견', 'doc-mismatch': '요구·구현 불일치' };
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
  return out;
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
