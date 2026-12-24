// 계획 뒤 한도 제안 (순수 함수). 모델에게 금액을 묻지 않고, 계획의 예상 회차와 데이터 폴더의 지난 작업 기록으로 앱이 계산한다.
import { DEFAULT_LIMITS } from './taskfile.js';

export const LIMIT_KEYS = ['maxRounds', 'maxUsd', 'callTimeoutMin'];
/** 비용 제안의 여유 배수 */
export const USD_MARGIN = 1.5;
/** 호출 시간 제안: 지난 최장 호출 × 2, 최소 20분 */
export const TIME_FACTOR = 2;
export const TIME_MIN = 20;

const ROLE_KO = { impl: '구현', rev1: '검증1', rev2: '검증2', med: '중재' };
/** 호출 역할 → 작업 파일 역할 (수정은 구현 설정으로 부른다) */
const roleKey = (role) => (role === 'fix' ? 'impl' : role);
const money = (x) => `$${x.toFixed(2)}`;
const ceilCents = (x) => Math.ceil(x * 100 - 1e-9) / 100;
const msOf = (c) => {
  const a = Date.parse(c.startedAt);
  const b = Date.parse(c.endedAt);
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
};
const num1 = (x) => Math.round(x * 10) / 10;
const optStr = (v) => v === undefined || v === null || typeof v === 'string';

/**
 * 지난 호출 항목을 계산에 쓸 수 있나: 객체이고 role·kind는 문자열, model·startedAt·endedAt·status는 문자열(또는 없음),
 * usd는 유한한 수(또는 없음: 비용 미집계), round는 정수(또는 없음). 아니면(null·배열·타입이 다른 필드·Infinity 같은 유한하지 않은 비용)
 * 그 항목만 뺀다 — 비용·호출 수·소요 시간 어느 계산에도 들어가지 않는다
 */
export function usableCall(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  if (typeof c.role !== 'string' || typeof c.kind !== 'string') return false;
  if (!optStr(c.model) || !optStr(c.startedAt) || !optStr(c.endedAt) || !optStr(c.status)) return false;
  if (!(c.usd === undefined || c.usd === null || (typeof c.usd === 'number' && Number.isFinite(c.usd)))) return false;
  if (!(c.round === undefined || c.round === null || Number.isInteger(c.round))) return false;
  return true;
}

/**
 * 한도 제안. → { maxRounds, maxUsd, callTimeoutMin } 각각 { value, fixed, basis(근거 한 줄) }
 * - task: 정규화한 작업(roles, limits, limitsFixed: 작업 파일에 적은 항목 — 제안하지 않고 그 값을 '작업 파일에 고정'으로)
 * - plan: 계획 반환({ rounds, size })
 * - history: { tasks: [{ id, calls: [{ role, kind, model, usd, startedAt, endedAt, round, status }] }], broken(읽을 수 없던 기록 수) }
 *   깨진 호출 항목(usableCall이 아닌 것)은 빼고 그 건수를 근거에 적는다
 *   이 작업 자신은 넣지 않는다(지난 작업 기록만)
 * - spent: 이 작업이 이미 쓴 알려진 비용(계획 호출). 비용 한도는 작업 전체 합으로 보므로 더한다
 * 회차: 계획의 rounds(1~6).
 * 비용: claude 역할마다 지난 작업의 같은 역할·같은 모델 호출 평균 비용 × 회차당 호출 수(지난 기록의 회차당 평균, 최소 1) × 회차 × 1.5의 합 + spent.
 *   기록이 없는 claude 역할은 몫을 빼고 근거에 '근거 없음'으로 적는다. claude 역할이 하나도 근거가 없으면 기본 구현 예산 + spent. codex 비용은 알 수 없어 빠진다.
 *   비용이 없는(null) 호출은 평균에서 빼고 근거에 적는다(모두 비용이 없으면 '기록 없음'과 구별해 그 건수를 적는다).
 * 호출 시간: 이 작업의 역할(진행 요약 sum 제외) 모델들과 같은 모델의 지난 호출 중 가장 긴 시간 × 2를 분으로 올림, 최소 20분. 기록이 없으면 기본값.
 *   끊긴(interrupted) 호출은 종료 시각이 복구 시각이라 뺀다.
 */
export function suggestLimits({ task, plan, history = { tasks: [] }, spent = 0, teams }) {
  // 팀 수: 주지 않으면 계획의 teams 수(없으면 1). 둘 이상이면 회차 루프가 팀마다 한 번 + 합친 뒤 전체 검증 한 번 돈다
  const nTeams = Number.isInteger(teams) && teams > 0 ? teams : Array.isArray(plan?.teams) && plan.teams.length > 1 ? plan.teams.length : 1;
  const loops = nTeams > 1 ? nTeams + 1 : 1;
  const loopNote = nTeams > 1 ? ` × (팀 ${nTeams}개 + 합친 뒤 전체 검증 1)` : '';
  const fixed = new Set(task.limitsFixed || []);
  // 깨진 호출 항목(null·필드 타입이 다른 것)은 그 항목만 빼고, 같은 기록의 유효한 호출은 그대로 쓴다
  let badCalls = 0;
  const tasks = (Array.isArray(history.tasks) ? history.tasks : [])
    .filter((t) => t && typeof t === 'object')
    .map((t) => {
      const all = Array.isArray(t.calls) ? t.calls : [];
      const calls = all.filter(usableCall);
      badCalls += all.length - calls.length;
      return { ...t, calls };
    });
  const brokenNote = (history.broken ? ` · 읽을 수 없는 기록 ${history.broken}건 뺌` : '') + (badCalls ? ` · 깨진 호출 항목 ${badCalls}건 뺌` : '');
  const out = {};

  // 회차
  const r = Number.isInteger(plan?.rounds) ? Math.min(6, Math.max(1, plan.rounds)) : DEFAULT_LIMITS.maxRounds;
  const roundsNote = nTeams > 1 ? ` · 팀마다와 합친 뒤 전체 검증에서 따로 센다` : '';
  out.maxRounds = { value: r, fixed: false, basis: (Number.isInteger(plan?.rounds) ? `계획의 예상 회차 ${r}${plan.size ? ` (규모 ${plan.size})` : ''}` : `계획에 예상 회차가 없음 — 기본값 ${r}`) + roundsNote };
  // 비용 계산에 쓰는 회차는 확정될 회차(고정이면 그 값)
  const rounds = fixed.has('maxRounds') ? task.limits.maxRounds : r;

  // 비용
  // 계획·진행 요약(sum)은 회차마다 도는 역할이 아니다 — 비용 제안에 넣지 않는다
  const roles = Object.entries(task.roles).filter(([k]) => k !== 'plan' && k !== 'sum');
  const parts = [];
  const none = [];
  const codex = [];
  let total = 0;
  for (const [k, cfg] of roles) {
    if (cfg.kind !== 'claude') {
      codex.push(ROLE_KO[k] || k);
      continue;
    }
    const same = tasks.flatMap((t) => t.calls.filter((c) => c.kind === 'claude' && c.model === cfg.model && roleKey(c.role) === k).map((c) => ({ ...c, task: t.id })));
    const costed = same.filter((c) => typeof c.usd === 'number' && Number.isFinite(c.usd));
    if (!costed.length) {
      // 일치 기록이 0건인 것과, 기록은 있으나 모두 비용이 없는 것을 구별해 적는다
      none.push(same.length ? `${ROLE_KO[k] || k}(${cfg.model}) 지난 호출 ${same.length}건 모두 비용 없음 — 근거 없음, 몫 뺌 (비용 없는 호출 ${same.length}건 뺌)` : `${ROLE_KO[k] || k}(${cfg.model}) 지난 기록 없음 — 근거 없음, 몫 뺌`);
      continue;
    }
    const avg = costed.reduce((s, c) => s + c.usd, 0) / costed.length;
    const roundsSeen = new Set(same.map((c) => `${c.task}:${c.team ?? ''}:${c.round}`)).size;
    const per = Math.max(1, num1(same.length / Math.max(1, roundsSeen)));
    const share = avg * per * rounds * USD_MARGIN;
    total += share;
    const skipped = same.length - costed.length;
    parts.push(`지난 ${costed.length}건 ${cfg.model} ${ROLE_KO[k] || k} 호출 평균 ${money(avg)} × ${per}회/회차 × ${rounds}회차 × ${USD_MARGIN}${skipped ? ` (비용 없는 호출 ${skipped}건 뺌)` : ''}`);
  }
  const tail = [...none, ...(codex.length ? [`codex 역할(${codex.join('·')}) 비용은 알 수 없어 빠짐`] : [])];
  if (!parts.length) {
    // 근거가 없으면 기본 구현 예산 + 이미 쓴 계획 비용 (비용 한도는 작업 전체 합이라 계획 비용을 빼먹으면 첫 구현 전에 막힌다)
    const why = roles.some(([, c]) => c.kind === 'claude') ? '지난 기록 없음' : 'claude 역할 없음';
    const sp = spent || 0;
    const budget = loops > 1 ? `기본 구현 예산 ${money(DEFAULT_LIMITS.maxUsd)}${loopNote}` : `기본 구현 예산 ${money(DEFAULT_LIMITS.maxUsd)}`;
    out.maxUsd = { value: ceilCents(DEFAULT_LIMITS.maxUsd * loops + sp), fixed: false, basis: [`${why} — ${budget} + 계획 호출 ${money(sp)}`, ...tail].join(' · ') + brokenNote };
  } else {
    const value = ceilCents(total * loops + (spent || 0));
    const plus = spent ? [`계획 호출 ${money(spent)}`] : [];
    const head = loops > 1 ? `(${parts.join(' + ')})${loopNote}` : parts.join(' + ');
    out.maxUsd = { value: Math.max(0.01, value), fixed: false, basis: [head, ...plus, ...tail].join(' · ') + brokenNote };
  }

  // 호출 시간
  // 진행 요약(sum) 역할만 뺀다: 요약 전용 모델의 지난 호출 시간이 본 호출 시간 한도를 끌어올리지 않게(같은 모델을 본 역할도 쓰면 그 역할로 들어간다)
  const models = new Set(
    Object.entries(task.roles)
      .filter(([k]) => k !== 'sum')
      .map(([, c]) => c.model),
  );
  let longest = null;
  let count = 0;
  let cut = 0;
  for (const t of tasks) {
    for (const c of t.calls) {
      if (c.kind === 'shell' || !models.has(c.model)) continue;
      // 끊긴 호출(interrupted)의 종료 시각은 복구 시각이라 실제 호출 시간이 아니다
      if (c.status === 'interrupted') {
        cut++;
        continue;
      }
      const ms = msOf(c);
      if (ms == null) continue;
      count++;
      if (!longest || ms > longest.ms) longest = { ms, model: c.model };
    }
  }
  const cutNote = cut ? ` · 끊긴 호출 ${cut}건 뺌(종료 시각이 복구 시각)` : '';
  if (!longest) out.callTimeoutMin = { value: TIME_MIN, fixed: false, basis: `같은 모델의 지난 호출 기록 없음 — 기본값 ${TIME_MIN}분${cutNote}${brokenNote}` };
  else {
    const min = longest.ms / 60_000;
    const value = Math.max(TIME_MIN, Math.ceil(min * TIME_FACTOR - 1e-9));
    out.callTimeoutMin = { value, fixed: false, basis: `같은 모델 지난 ${count}건 중 최장 ${num1(min)}분(${longest.model}) × ${TIME_FACTOR} 올림, 최소 ${TIME_MIN}분${cutNote}${brokenNote}` };
  }

  for (const k of LIMIT_KEYS) if (fixed.has(k)) out[k] = { value: task.limits[k], fixed: true, basis: '작업 파일에 고정' };
  return out;
}

/**
 * 승인 본문의 한도 검사와 확정. given: { maxRounds?, maxUsd?, callTimeoutMin? } | undefined
 * → { ok: true, limits } | { ok: false, error }. given이 null·객체가 아니면, 개별 값이 null이면 오류. 적지 않은 항목은 제안값, 고정 항목은 작업 파일 값(다른 값으로 바꾸려 하면 오류)
 * spent: 이미 쓴 알려진 비용(계획 호출). 확정 비용 한도가 이보다 작으면 첫 구현 호출의 비용 검사(spent > maxUsd)에서 막히므로 오류
 */
export function approveLimits(task, suggestion, given, { spent = 0 } = {}) {
  // 키가 없으면(undefined) 제안값 그대로. null·객체가 아닌 값은 오류
  if (given !== undefined && (given === null || typeof given !== 'object' || Array.isArray(given))) return { ok: false, error: `limits는 객체여야 함 (${JSON.stringify(given)})` };
  const g = given || {};
  for (const k of Object.keys(g)) if (!LIMIT_KEYS.includes(k)) return { ok: false, error: `limits.${k}: 알 수 없는 한도 (${LIMIT_KEYS.join(' | ')})` };
  const fixed = new Set(task.limitsFixed || []);
  const limits = {};
  for (const k of LIMIT_KEYS) {
    const v = g[k];
    if (v === undefined) {
      limits[k] = fixed.has(k) ? task.limits[k] : (suggestion?.[k]?.value ?? task.limits[k]);
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || (k === 'maxRounds' && !Number.isInteger(v))) return { ok: false, error: `limits.${k}: 양수${k === 'maxRounds' ? ' 정수' : ''}여야 함 (${JSON.stringify(v)})` };
    if (fixed.has(k) && v !== task.limits[k]) return { ok: false, error: `limits.${k}: 작업 파일에 고정된 한도라 바꿀 수 없음 (${task.limits[k]})` };
    limits[k] = v;
  }
  if (spent > limits.maxUsd) {
    const where = fixed.has('maxUsd') ? '작업 파일에 고정된 ' : '';
    return { ok: false, error: `limits.maxUsd: ${where}비용 한도 ${money(limits.maxUsd)}가 이미 쓴 계획 비용 ${money(spent)}보다 작아 첫 구현 호출 전에 막힘 — ${money(spent)} 이상이어야 함` };
  }
  return { ok: true, limits };
}
