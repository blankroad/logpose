// 역할별 지시문, 구조화 반환 스키마(DESIGN.md 4), 반환 검증·정규화.
// 스키마는 codex --output-schema strict 모드에 맞춘다: 모든 필드 필수, 추가 필드 없음, 없는 값은 null.
import path from 'node:path';
import { shellNote } from './platform.js';
import { DEFAULT_MAX_TEAMS } from './taskfile.js';

const str = { type: 'string' };
const strArr = { type: 'array', items: str };
const obj = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });

/** 검증 반환 스키마. withGoal이면 지적마다 goalImpact(breaks 목표를 깨뜨림 | minor 일어나지만 목표를 깨지 않음 | none 드문 입력·하지 않을 것)와 goalWhy를 더한다 */
function reviewSchema(withGoal) {
  return obj({
    verdict: { type: 'string', enum: ['pass', 'changes'] },
    conditions: { type: 'array', items: obj({ id: str, status: { type: 'string', enum: ['met', 'unmet', 'unknown'] }, brief: str, evidence: str }) },
    findings: {
      type: 'array',
      items: obj({
        id: str,
        condition: { type: ['string', 'null'] },
        severity: { type: 'string', enum: ['blocking', 'nonblocking', 'outOfScope'] },
        criterion: { type: ['string', 'null'], enum: ['a', 'b', 'c', 'd', null] },
        file: str,
        line: { type: ['integer', 'null'] },
        brief: str,
        text: str,
        reason: str,
        repro: str,
        // 목표 영향(목표가 있는 작업만): null 허용은 criterion과 같은 꼴(codex strict), null이면 앱이 형식 오류로 돌려보낸다
        ...(withGoal ? { goalImpact: { type: ['string', 'null'], enum: ['breaks', 'minor', 'none', null] }, goalWhy: { type: ['string', 'null'] } } : {}),
      }),
    },
    // 지난 회차 수정 항목마다 정확히 하나: 고쳐졌는지(fixed) 아닌지(unfixed) 판단 못 함(unknown). 1회차는 빈 배열
    rechecks: { type: 'array', items: obj({ fix: str, status: { type: 'string', enum: ['fixed', 'unfixed', 'unknown'] }, evidence: str }) },
  });
}

// brief: 화면이 원문 대신 보이는 한 줄 요약. 길이는 검사하지 않는다(화면이 자른다)
// 긴 글(summary)은 맨 뒤: 앞에 두면 claude-haiku-5-5가 그 끝에 다음 항목을 태그째 섞어 써서 항목 누락으로 자주 실패한다(같은 지시문 8번 중 5번 → 0번)
const WORK_FIELDS = {
  changedFiles: strArr,
  tests: { type: 'array', items: obj({ condition: str, file: str, name: str }) },
  outOfScope: strArr,
  blocked: { type: 'boolean' },
  blockedReason: str,
};
const WORK_TEXT = { brief: str, summary: str };
export const SCHEMAS = {
  work: obj({ ...WORK_FIELDS, ...WORK_TEXT }),
  // 합치기 충돌 해결: 구현 반환 + 충돌 파일마다 어떻게 풀었는지 (표식이 없는 충돌도 아무 결정 없이 지나가지 않게)
  resolve: obj({ ...WORK_FIELDS, resolutions: { type: 'array', items: obj({ path: str, how: str }) }, ...WORK_TEXT }),
  review: reviewSchema(false),
  // 확정 목표가 있는 작업의 검증 반환: 지적마다 목표 영향(goalImpact)과 그 이유(goalWhy)가 필수
  reviewGoal: reviewSchema(true),
  med: obj({
    brief: str,
    decisions: { type: 'array', items: obj({ finding: str, decision: { type: 'string', enum: ['fix', 'hold', 'record'] }, criterion: { type: ['string', 'null'], enum: ['a', 'b', 'c', 'd', null] }, brief: str, reason: str }) },
    fixes: { type: 'array', items: obj({ id: str, findings: strArr, condition: { type: ['string', 'null'] }, brief: str, instruction: str }) },
    summary: str,
  }),
  // 계획(구현 전, 읽기 전용): 목표·방향·하지 않을 것, 고른 설계·버린 대안·바꿀 파일·조건별 단계·위험·질문·규모·예상 회차·나누기 제안
  plan: obj({
    goal: str,
    direction: strArr,
    notGoals: strArr,
    approach: str,
    alternatives: { type: 'array', items: obj({ shape: str, whyNot: str }) },
    files: { type: 'array', items: obj({ path: str, why: str }) },
    steps: { type: 'array', items: obj({ conditions: strArr, change: str, verify: str }) },
    risks: strArr,
    questions: strArr,
    size: { type: 'string', enum: ['small', 'medium', 'large'] },
    rounds: { type: 'integer' },
    split: { type: ['string', 'null'] },
    // 팀 나누기: 서로 기다리지 않고 따로 구현할 수 있을 때만 둘 이상, 아니면 한 팀(모든 review 조건)
    teams: { type: 'array', items: obj({ name: str, conditions: strArr, files: strArr, why: str }) },
  }),
  // 진행 요약(선택 역할 sum, 도구 없음): 지금 하는 일·사정·지금까지 한 일·조건별 한 줄. 화면 표시용이고 판정·흐름에 쓰지 않는다
  sum: obj({
    now: str,
    why: str,
    done: { type: 'array', items: obj({ at: str, title: str, text: str }) },
    conditions: { type: 'array', items: obj({ id: str, text: str }) },
  }),
};

/**
 * 역할의 반환 스키마. ctx.goal(확정 목표)이 있으면 검증은 목표 영향 필드가 있는 스키마(reviewGoal), 없으면 지금 스키마(review).
 * 에이전트 호출과 반환 검사가 같은 ctx로 부른다.
 */
export const schemaFor = (role, ctx) =>
  role === 'impl' || role === 'fix' ? SCHEMAS.work : role === 'resolve' ? SCHEMAS.resolve : role === 'med' ? SCHEMAS.med : role === 'plan' ? SCHEMAS.plan : ctx?.goal?.text ? SCHEMAS.reviewGoal : SCHEMAS.review;

// ───────────── 검증 ─────────────

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** 선언 스키마(위 SCHEMAS가 쓰는 부분: type·enum·items·properties·required·additionalProperties:false) 검사. 오류 문장을 errs에 */
function checkSchema(s, v, p, errs) {
  const types = Array.isArray(s.type) ? s.type : [s.type];
  const fits = (t) =>
    t === 'null' ? v === null : t === 'array' ? Array.isArray(v) : t === 'object' ? isObj(v) : t === 'integer' ? Number.isInteger(v) : typeof v === t;
  const at = p || '(반환)';
  if (!types.some(fits)) return errs.push(`${at}: ${types.join(' | ')}이어야 함 (받은 값 ${String(JSON.stringify(v)).slice(0, 60)})`);
  if (s.enum && !s.enum.includes(v)) return errs.push(`${at}: ${s.enum.map((x) => String(x)).join(' | ')} 중 하나여야 함 (받은 값 ${JSON.stringify(v)})`);
  if (Array.isArray(v) && s.items) v.forEach((x, i) => checkSchema(s.items, x, `${p}[${i}]`, errs));
  if (isObj(v) && s.properties) {
    const key = (k) => (p ? `${p}.${k}` : k);
    // 자기 속성만 본다 (toString·constructor·__proto__ 같은 상속 이름이 선언된 것으로 통과하지 않게)
    const has = Object.hasOwn;
    for (const k of s.required || []) if (!has(v, k)) errs.push(`${key(k)}: 필수 필드가 없음`);
    for (const k of Object.keys(v)) if (!has(s.properties, k)) errs.push(`${key(k)}: 스키마에 없는 필드`);
    for (const [k, sub] of Object.entries(s.properties)) if (has(v, k)) checkSchema(sub, v[k], key(k), errs);
  }
}

/** 목표 영향 기준: (c) 검사 실패·(d) 이번 회차 회귀는 목표 영향과 관계없이 차단·수정할 수 있다 */
const CD = (criterion) => criterion === 'c' || criterion === 'd';

/** 팀 단계에서 넘어온 지적이 있을 때: 수정 항목 id('팀:F1')를 지적 id로 잘못 쓴 경우를 위한 안내 */
const CARRIED_HINT = (ctx) => {
  const ids = (ctx.findings || []).filter((f) => f.team).map((f) => f.id);
  return ids.length ? ` — 팀 단계에서 남은 것은 지적 id로 가리킨다: ${ids.join(', ')}` : '';
};

/**
 * 반환 검증·정규화. ctx: { task, round, reviewer(1|2), findings(중재: 판정할 지적 [{id, goalImpact, optional?}] — optional이면 판정이 없어도 된다), conflicts(충돌 해결: 충돌 파일 경로), prevFixes(검증: 지난 회차 수정 항목 [{id}], 1회차는 []),
 *   goal(확정 목표 { text, direction, notGoals } | 없음) }
 * 확정 목표가 있으면 검증 지적의 goalImpact·goalWhy와 중재 fix 판정의 목표 영향 규칙을 함께 본다.
 * → { ok:true, value } | { ok:false, errors:[문장] }. 먼저 선언 스키마(필수·타입·추가 필드)를 보고, 맞을 때만 참조(조건 id·지적 id)를 본다.
 * 검증 반환의 지적 id는 앱이 R<k>-<회차>-<순번>으로 다시 매긴다.
 */
export function validateResult(role, out, ctx) {
  const errors = [];
  checkSchema(schemaFor(role, ctx), out, '', errors);
  if (errors.length) return { ok: false, errors };
  const e = (m) => errors.push(m);
  const ids = new Set(ctx.task.conditions.map((c) => c.id));
  const blank = (v) => !String(v).trim();

  let value;
  if (role === 'impl' || role === 'fix' || role === 'resolve') {
    out.tests.forEach((t, i) => {
      if (!ids.has(t.condition)) e(`tests[${i}].condition: 작업 파일에 없는 조건 id (${JSON.stringify(t.condition)})`);
    });
    if (out.blocked && blank(out.blockedReason)) e('blockedReason: blocked=true인데 사유가 없음');
    const { brief, summary, changedFiles, tests, outOfScope, blocked, blockedReason } = out;
    value = { brief, summary, changedFiles, tests, outOfScope, blocked, blockedReason };
    if (role === 'resolve') {
      const want = new Set(ctx.conflicts || []);
      const seen = new Set();
      value.resolutions = out.resolutions.map((x, i) => {
        const p = want.has(x.path) ? x.path : x.path.trim().replace(/^\.\//, '');
        if (!want.has(p)) e(`resolutions[${i}].path: 충돌 파일 목록에 없는 경로 (${JSON.stringify(x.path)})`);
        else if (seen.has(p)) e(`resolutions[${i}].path: 중복 (${p})`);
        seen.add(p);
        if (blank(x.how)) e(`resolutions[${i}].how: 어떻게 풀었는지가 비어 있음`);
        return { path: p, how: x.how };
      });
      if (!out.blocked) for (const p of want) if (!seen.has(p)) e(`resolutions: 충돌 파일 ${p}를 어떻게 풀었는지가 없음`);
    }
  } else if (role === 'rev1' || role === 'rev2') {
    const seen = new Set();
    out.conditions.forEach((c, i) => {
      if (!ids.has(c.id)) e(`conditions[${i}].id: 작업 파일에 없는 조건 id (${JSON.stringify(c.id)})`);
      else if (seen.has(c.id)) e(`conditions[${i}].id: 중복 (${c.id})`);
      seen.add(c.id);
    });
    for (const c of ctx.task.conditions) if (c.verify === 'review' && !seen.has(c.id)) e(`conditions: review 조건 ${c.id}의 판정이 없음`);
    const fids = new Set();
    out.findings.forEach((f, i) => {
      const p = `findings[${i}]`;
      if (blank(f.id)) e(`${p}.id: 지적 id가 없음`);
      else if (fids.has(f.id)) e(`${p}.id: 중복 (${f.id})`);
      fids.add(f.id);
      if (f.condition === null) {
        if (f.severity !== 'outOfScope') e(`${p}.condition: 조건 id가 없음 (범위 밖 지적만 null 가능)`);
      } else if (!ids.has(f.condition)) e(`${p}.condition: 작업 파일에 없는 조건 id (${JSON.stringify(f.condition)})`);
      if (f.line !== null && f.line < 0) e(`${p}.line: 0 이상이어야 함`);
      if (f.severity === 'blocking' && blank(f.repro)) e(`${p}.repro: 차단(blocking) 지적인데 재현이 비어 있음 (재현 명령·입력과 기대·실제를 쓴다)`);
      if (ctx.goal?.text) {
        // 필드가 있는지와 값의 종류는 목표 스키마(reviewGoal)가 본다
        if (f.goalImpact === null) e(`${p}.goalImpact: 목표가 있는 작업이라 breaks | minor | none 중 하나를 쓴다`);
        if (f.goalWhy === null || blank(f.goalWhy)) e(`${p}.goalWhy: 목표 영향의 이유 한 줄이 없음`);
        if (f.severity === 'blocking' && !CD(f.criterion) && f.goalImpact !== 'breaks') {
          e(`${p}.goalImpact: 차단 기준 ${f.criterion ? `(${f.criterion})` : '(a)·(b)'}로 낸 차단 지적은 goalImpact가 breaks여야 함 (받은 값 ${JSON.stringify(f.goalImpact)}) — 목표를 깨지 않으면 nonblocking·outOfScope로 낸다. (c) 검사 실패·(d) 이번 회차 회귀만 목표 영향과 관계없이 차단할 수 있다`);
        }
      }
    });
    // 수정 재확인: 지난 회차 수정 id마다 정확히 한 항목
    const want = new Set((ctx.prevFixes || []).map((x) => x.id));
    const rc = new Set();
    out.rechecks.forEach((x, i) => {
      if (!want.has(x.fix)) e(`rechecks[${i}].fix: 지난 회차 수정 항목에 없는 id (${JSON.stringify(x.fix)})${want.size ? '' : ' — 재확인할 수정 항목이 없으니 빈 배열'}`);
      else if (rc.has(x.fix)) e(`rechecks[${i}].fix: 중복 (${x.fix})`);
      rc.add(x.fix);
    });
    for (const id of want) if (!rc.has(id)) e(`rechecks: 지난 회차 수정 ${id}의 재확인이 없음`);
    value = {
      verdict: out.verdict,
      conditions: out.conditions.map(({ id, status, brief, evidence }) => ({ id, status, brief, evidence })),
      // 팀 단계의 지적 id는 팀 이름을 앞에 붙인다(팀마다 회차 번호가 따로라 R1-1-1이 겹치지 않게)
      findings: out.findings.map((f, i) => ({
        id: `${ctx.idPrefix ?? ''}R${ctx.reviewer}-${ctx.round}-${i + 1}`,
        agentId: f.id,
        condition: f.condition,
        severity: f.severity,
        criterion: f.criterion,
        file: f.file,
        line: f.line,
        brief: f.brief,
        text: f.text,
        reason: f.reason,
        repro: f.repro,
        goalImpact: f.goalImpact ?? null, // 목표 없는 작업은 null
        goalWhy: f.goalWhy ?? null,
      })),
      rechecks: out.rechecks.map(({ fix, status, evidence }) => ({ fix, status, evidence })),
    };
  } else if (role === 'plan') {
    if (blank(out.goal)) e('goal: 목표가 비어 있음 (왜 하는지·성공하면 어떤 모습인지·실제 사용 환경을 한두 문장으로)');
    if (out.direction.length < 2 || out.direction.length > 5) e(`direction: 우선할 것은 2~5개여야 함 (받은 개수 ${out.direction.length})`);
    out.direction.forEach((x, i) => {
      if (blank(x)) e(`direction[${i}]: 비어 있음`);
    });
    if (!out.notGoals.length) e('notGoals: 이번에 좇지 않을 것이 하나 이상 있어야 함 (드문 입력·목표에 필요 없는 방어 등)');
    out.notGoals.forEach((x, i) => {
      if (blank(x)) e(`notGoals[${i}]: 비어 있음`);
    });
    if (blank(out.approach)) e('approach: 고른 설계가 비어 있음');
    if (!out.alternatives.length) e('alternatives: 버린 대안이 하나 이상 있어야 함');
    out.alternatives.forEach((a, i) => {
      if (blank(a.shape)) e(`alternatives[${i}].shape: 대안이 비어 있음`);
    });
    out.files.forEach((f, i) => {
      if (blank(f.path)) e(`files[${i}].path: 경로가 비어 있음`);
    });
    if (!out.steps.length) e('steps: 단계가 하나 이상 있어야 함');
    const covered = new Set();
    out.steps.forEach((x, i) => {
      if (!x.conditions.length) e(`steps[${i}].conditions: 조건 id가 하나 이상 있어야 함`);
      x.conditions.forEach((id, j) => {
        if (!ids.has(id)) e(`steps[${i}].conditions[${j}]: 작업 파일에 없는 조건 id (${JSON.stringify(id)})`);
        covered.add(id);
      });
      if (blank(x.change)) e(`steps[${i}].change: 바꿀 것이 비어 있음`);
      if (blank(x.verify)) e(`steps[${i}].verify: 확인 방법이 비어 있음`);
    });
    for (const c of ctx.task.conditions) if (!covered.has(c.id)) e(`steps: 조건 ${c.id}를 다루는 단계가 없음 (모든 조건 id가 어느 단계에든 한 번 이상)`);
    if (out.rounds < 1 || out.rounds > 6) e(`rounds: 1~6 정수여야 함 (받은 값 ${out.rounds})`);
    if (out.split !== null && blank(out.split)) e('split: 나누지 않으면 null, 나누면 이유');
    for (const m of teamErrors(out.teams, ctx.task)) e(m);
    const { goal, direction, notGoals, approach, alternatives, files, steps, risks, questions, size, rounds, split, teams } = out;
    value = {
      goal: goal.trim(),
      direction,
      notGoals,
      approach,
      alternatives: alternatives.map(({ shape, whyNot }) => ({ shape, whyNot })),
      files: files.map(({ path, why }) => ({ path, why })),
      steps: steps.map(({ conditions, change, verify }) => ({ conditions, change, verify })),
      risks,
      questions,
      size,
      rounds,
      split,
      teams: teams.map(({ name, conditions, files: fs, why }) => ({ name: name.trim(), conditions, files: fs, why })),
    };
  } else if (role === 'med') {
    const byId = new Map((ctx.findings || []).map((f) => [f.id, f]));
    const known = new Set(byId.keys());
    const decided = new Map();
    out.decisions.forEach((d, i) => {
      const p = `decisions[${i}]`;
      if (!known.has(d.finding)) e(`${p}.finding: 이번 회차에 없는 지적 id (${JSON.stringify(d.finding)})${CARRIED_HINT(ctx)}`);
      else if (decided.has(d.finding)) e(`${p}.finding: 같은 지적에 판정이 둘 (${d.finding})`);
      else {
        decided.set(d.finding, d.decision);
        if (ctx.goal?.text) {
          // 목표가 있는 작업: fix는 목표를 깨뜨리는 지적(breaks)이나 기준 (c)·(d)만. minor는 record·hold, none은 record
          const gi = byId.get(d.finding).goalImpact ?? null;
          if (d.decision === 'fix' && gi !== 'breaks' && !CD(d.criterion)) {
            e(`${p}.decision: ${d.finding}의 goalImpact가 ${gi ?? '없음'}이라 fix로 할 수 없음 — fix는 goalImpact가 breaks이거나 기준(criterion)이 c·d인 지적만. minor는 record 또는 hold, none은 record`);
          } else if (d.decision === 'hold' && gi === 'none') e(`${p}.decision: ${d.finding}의 goalImpact가 none(목표 밖)이라 record로 한다 (hold 불가)`);
        }
      }
    });
    for (const id of known) if (!decided.has(id) && !byId.get(id).optional) e(`decisions: 지적 ${id}의 판정이 없음`);
    const covered = new Set();
    const fxids = new Set();
    out.fixes.forEach((x, i) => {
      const p = `fixes[${i}]`;
      if (blank(x.id)) e(`${p}.id: 수정 항목 id가 없음`);
      else if (fxids.has(x.id)) e(`${p}.id: 중복 (${x.id})`);
      fxids.add(x.id);
      // 목표가 있는 작업: 수정 항목마다 fix 판정을 받은 지적이 하나 이상 연결돼야 한다(목표 밖 지적을 빈 연결로 고치게 하지 않게)
      if (ctx.goal?.text && !x.findings.length) e(`${p}.findings: 목표가 있는 작업이라 수정 항목마다 fix 판정을 받은 지적을 하나 이상 연결한다 (빈 배열)`);
      x.findings.forEach((f) => {
        if (!known.has(f)) e(`${p}.findings: 이번 회차에 없는 지적 id (${JSON.stringify(f)})${CARRIED_HINT(ctx)}`);
        else if (decided.get(f) !== 'fix') e(`${p}.findings: ${f}는 fix 판정이 아님`);
        covered.add(f);
      });
      if (x.condition !== null && !ids.has(x.condition)) e(`${p}.condition: 작업 파일에 없는 조건 id (${JSON.stringify(x.condition)})`);
      if (blank(x.instruction)) e(`${p}.instruction: 수정 지시가 없음`);
    });
    for (const [f, d] of decided) if (d === 'fix' && !covered.has(f)) e(`fixes: fix 판정 지적 ${f}가 어느 수정 항목에도 없음`);
    value = {
      brief: out.brief,
      decisions: out.decisions.map(({ finding, decision, criterion, brief, reason }) => ({ finding, decision, criterion, brief, reason })),
      fixes: out.fixes.map(({ id, findings, condition, brief, instruction }) => ({ id, findings, condition, brief, instruction })),
      summary: out.summary,
    };
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

/**
 * 팀 파일 경로 비교용 정규화(저장소 기준): 구분자 `/`, `.`·`..` 마디를 풀고 끝의 `/` 없이. `.`(저장소 전체)은 ''.
 * 저장소 밖(절대 경로·드라이브 경로·풀었을 때 `..`로 시작)은 null. 와일드카드 경로는 그 상위 폴더
 */
export function teamPath(p) {
  const s = String(p).trim().replace(/\\/g, '/');
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const n = path.posix.normalize(s).replace(/\/+$/, '');
  if (n === '..' || n.startsWith('../')) return null;
  // `src/**`·`src/*.js`처럼 와일드카드가 든 마디부터는 버리고 그 상위 폴더 전체로 본다
  const parts = n.split('/');
  const g = parts.findIndex((x) => /[*?]/.test(x));
  const m = g < 0 ? n : parts.slice(0, g).join('/');
  return m === '.' ? '' : m;
}
/** 두 경로가 겹치나: 같거나 한쪽이 다른 쪽의 상위 폴더. 대소문자만 다른 경로도 같은 것으로 본다(macOS·Windows에서는 같은 파일이다) */
const pathsOverlap = (x, y) => {
  const [a, b] = [x.toLowerCase(), y.toLowerCase()];
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || a === '' || b === '';
};
/** 팀 이름: 비어 있지 않고 공백·':'·']' 없음(지시문 머리 team=이름, 수정 항목 이름 '팀:id'에 쓴다) */
const TEAM_NAME = /^[^\s:\]]{1,40}$/;

/**
 * 계획의 팀 나누기 검사 → [오류 문장]. 팀은 하나 이상, 이름 유일, 팀 수 ≤ task.maxTeams(기본 DEFAULT_MAX_TEAMS),
 * 모든 review 조건이 정확히 한 팀에 (check 조건·없는 id는 넣지 않는다), 두 팀의 파일이 겹치지 않는다(같은 경로·상위 폴더 포함)
 */
export function teamErrors(teams, task) {
  const errs = [];
  const max = task.maxTeams ?? DEFAULT_MAX_TEAMS;
  if (!teams.length) errs.push('teams: 팀이 하나 이상 있어야 함 (나누지 않으면 모든 review 조건을 한 팀에)');
  if (teams.length > max) errs.push(`teams: 팀은 ${max}개 이하여야 함 (받은 개수 ${teams.length}) — 작업 파일의 maxTeams가 상한`);
  const byId = new Map(task.conditions.map((c) => [c.id, c]));
  const owner = new Map();
  const names = new Set();
  // review 조건이 하나도 없는 작업(검사 조건만)은 나눌 것이 없다: conditions가 빈 팀 하나만 (지금 흐름 그대로 돈다)
  const noReview = !task.conditions.some((c) => c.verify === 'review');
  teams.forEach((t, i) => {
    const p = `teams[${i}]`;
    if (!TEAM_NAME.test(t.name.trim())) errs.push(`${p}.name: 비어 있지 않은 짧은 이름(공백·':'·']' 없이, 40자 이내)이어야 함 (${JSON.stringify(t.name)})`);
    else if (names.has(t.name.trim())) errs.push(`${p}.name: 팀 이름 중복 (${t.name.trim()})`);
    names.add(t.name.trim());
    if (!t.conditions.length && !(noReview && teams.length === 1)) {
      errs.push(noReview ? `${p}.conditions: review 조건이 없는 작업은 conditions가 빈 팀 하나로 둔다 (받은 팀 ${teams.length}개)` : `${p}.conditions: 맡을 review 조건이 하나 이상 있어야 함`);
    }
    t.conditions.forEach((id, j) => {
      const c = byId.get(id);
      if (!c) errs.push(`${p}.conditions[${j}]: 작업 파일에 없는 조건 id (${JSON.stringify(id)})`);
      else if (c.verify !== 'review') errs.push(`${p}.conditions[${j}]: ${id}는 check 조건이라 팀에 넣지 않음 (모든 팀이 자기 사본에서 검사 명령을 돌린다)`);
      else if (owner.has(id)) errs.push(`${p}.conditions[${j}]: ${id}가 두 팀(${owner.get(id)}, ${t.name})에 있음 — 조건은 정확히 한 팀에`);
      else owner.set(id, t.name);
    });
    t.files.forEach((f, j) => {
      if (!String(f).trim()) errs.push(`${p}.files[${j}]: 경로가 비어 있음`);
      else if (teamPath(f) === null) errs.push(`${p}.files[${j}]: 저장소 밖 경로 (${JSON.stringify(f)}) — 저장소 안의 상대 경로로 쓴다`);
    });
  });
  for (const c of task.conditions) if (c.verify === 'review' && !owner.has(c.id)) errs.push(`teams: review 조건 ${c.id}를 맡은 팀이 없음 (모든 review 조건이 정확히 한 팀에)`);
  for (let i = 0; i < teams.length; i++) {
    for (let j = i + 1; j < teams.length; j++) {
      // 빈 경로·저장소 밖 경로는 위에서 따로 오류로
      const norm = (t) => t.files.filter((f) => String(f).trim()).map(teamPath).filter((x) => x !== null);
      for (const a of norm(teams[i])) {
        const b = norm(teams[j]).find((x) => pathsOverlap(a, x));
        if (b !== undefined) errs.push(`teams: 팀 ${teams[i].name}과 ${teams[j].name}의 파일이 겹침 (${a || '(전체)'} · ${b || '(전체)'}) — 여러 팀이 한두 줄씩 더하는 공용 파일이면 어느 팀의 files에도 넣지 않고, 같은 내용을 함께 바꿔야 하면 한 팀으로 둔다`);
      }
    }
  }
  return errs;
}

// ───────────── 지시문 ─────────────

const condTable = (task) => task.conditions.map((c) => `- ${c.id} [${c.verify}] ${c.text}`).join('\n');
const json = (v) => JSON.stringify(v, null, 2);

function common(task) {
  return [
    `# 작업: ${task.title}`,
    `목적: ${task.purpose}`,
    '',
    '## 완료 조건',
    condTable(task),
    '',
    `비범위: ${task.nonScope.length ? task.nonScope.join(' / ') : '없음'}`,
    `소유 대상(이 밖은 고치지 않는다): ${task.owned.join(', ')}`,
    `검사 명령: \`${task.check}\``,
    ...(task.lint ? [`린트 명령: \`${task.lint}\` (끝 관문: 중재가 고칠 것을 남기지 않으면 시작 상태와 결과에 각각 돌려, 이번 변경이 만든 새 위반이 없을 때만 통합 준비)`] : []),
    '',
    '규칙: 지금 폴더(격리 사본) 안에서만 일한다. git commit·push·reset·checkout·switch·restore·stash·rebase·merge·clean·add를 쓰지 않는다. 사용자에게 묻지 않는다. 마지막 반환은 주어진 JSON 스키마를 따른다.',
    '이 지시는 logpose 앱이 보낸 한 단계다. 앱을 다루는 logpose 스킬·`lp` 도우미·logpose 서버는 이 일과 관계없으니 읽거나 쓰지 않는다.',
  ].join('\n');
}

const CRITERIA = '차단 기준: (a) 완료 조건 미충족 (b) 정상 흐름 회귀·데이터 손실·실패를 성공으로 표시 (c) 검사 실패 또는 이전 회차 차단이 풀리지 않음 (d) 이번 회차 수정이 만든 회귀. 그 밖(스타일·더 나은 설계·요구 밖 방어)은 nonblocking 또는 outOfScope.';

// 적대적 검증: 두 검증은 서로 다른 가정에서 출발해 그 가정을 입증하려 한다
const STANCE = {
  rev1: [
    '관점(검증 1): "완료 조건이 실제로는 충족되지 않았다"고 가정하고 그것을 입증하려 한다.',
    '경계값(0·빈 값·최대·바로 앞뒤), 오류 경로(실패·예외·입력 오류), 실패를 성공으로 표시하는 곳, 시험이 조건을 실제로 확인하는지(조건이 깨져도 통과하는 시험인지)를 직접 실행하거나 읽어서 깨 본다.',
  ],
  rev2: [
    '관점(검증 2): "변경이 기존 동작을 깼다"고 가정하고 그것을 입증하려 한다.',
    '바뀐 코드를 부르는 곳, 이번에 건드리지 않은 경로, 데이터 손실(저장·삭제·덮어쓰기), 다른 플랫폼과 설정(OS·셸·경로·환경 변수·선택 필드가 없을 때)을 직접 실행하거나 읽어서 깨 본다.',
  ],
};
const REPRO = '차단(blocking) 지적은 repro에 재현(실행할 명령이나 입력, 기대와 실제)을 반드시 쓴다. 재현이 비어 있는 차단 지적은 형식 오류로 돌려보낸다. 깨지 못한 가정은 지적으로 지어내지 않는다.';

/** 검증 지시문의 수정 재확인 절: 지난 회차 수정 항목(id·지시)과 답할 형식. 항목이 없으면 빈 배열이라고만 */
function recheckPart(fixes, round) {
  if (!fixes.length) return ['', `## 지난 회차 수정 재확인\n${round > 1 ? '지난 회차 중재가 낸 수정 항목이 없다' : '1회차라 재확인할 수정 항목이 없다'}: rechecks는 빈 배열 []로 낸다.`];
  return [
    '',
    // 1회차에 수정 항목이 있으면 팀 단계에서 남은 수정(회차 한도에 닿은 팀, id는 '팀:id')
    round > 1 ? `## 지난 회차 수정 재확인 (${round - 1}회차 중재의 수정 항목 ${fixes.length}건)` : `## 지난 회차 수정 재확인 (팀 단계에서 남은 수정 항목 ${fixes.length}건)`,
    '아래 수정 항목마다 rechecks에 정확히 한 항목을 낸다: fix(수정 id), status(fixed: 지시대로 고쳐져 원래 문제가 재현되지 않음 | unfixed: 아직 재현되거나 지시가 반영되지 않음 | unknown: 확인할 수 없음), evidence(확인한 근거 위치·명령). 빠진 id·없는 id·중복은 형식 오류로 돌려보낸다. 새로 찾은 다른 문제는 rechecks가 아니라 findings에 낸다.',
    json(fixes.map(({ id, findings, condition, instruction }) => ({ id, findings, condition, instruction }))),
  ];
}

export const NO_ANSWER = '답 없음 — 계획의 기본안';

/**
 * 구현·수정 지시문의 승인된 계획 절 (계획 단계가 있는 작업만).
 * 계획에 질문이 있으면 승인 때 받은 답(plan.answers, 질문과 같은 순서)과 짝으로 '계획의 질문과 사용자 답' 절을 붙인다. 빈 답은 NO_ANSWER
 */
function planPart(plan, team = null) {
  if (!plan) return [];
  return [
    '',
    '## 승인된 계획',
    '사용자가 아래 계획을 읽고 승인했다. 이 계획대로 한다. 계획에 없는 파일을 바꿔야 하면 summary에 그 파일과 이유를 쓴다.',
    ...(team ? [`설계(approach)는 작업 전체의 것이고, 바꿀 파일과 단계는 팀 ${team.name}의 몫과 공용만 남겼다. 설계에 나오는 다른 팀의 파일은 이 사본에 없어도 만들지 않는다.`] : []),
    ...planBody(plan, team),
  ];
}

/** 계획 본문(JSON)과 '계획의 질문과 사용자 답' 절. 팀이면 바꿀 파일과 단계는 그 팀 몫과 공용만 */
function planBody(plan, team) {
  const { approach, risks } = plan;
  // 팀에는 자기 몫과 공용만: 다른 팀의 파일·단계까지 주면 그것까지 만든다 (claude-haiku-5-5가 다른 팀 파일을 만들어 합칠 때 충돌했다)
  const norm = (x) => String(x).trim().replace(/^\.\//, '').replace(/\/+$/, '');
  const theirs = (team?.others || []).flatMap((o) => o.files || []).map(norm);
  const theirIds = new Set((team?.others || []).flatMap((o) => o.conditions.map((c) => c.id)));
  const files = (plan.files || []).filter((f) => !theirs.some((t) => norm(f.path) === t || norm(f.path).startsWith(`${t}/`)));
  const steps = (plan.steps || []).filter((x) => !x.conditions?.length || x.conditions.some((id) => !theirIds.has(id)));
  const qs = Array.isArray(plan.questions) ? plan.questions : [];
  const answer = (i) => {
    const a = plan.answers?.[i];
    return typeof a === 'string' && a.trim() ? a : NO_ANSWER;
  };
  const qa = qs.length
    ? ['', '## 계획의 질문과 사용자 답', '계획이 남긴 질문에 사용자가 승인 때 답했다. 답을 따른다. 답이 없는 질문은 계획의 기본안대로 한다.', ...qs.map((q, i) => `${i + 1}. 질문: ${q}\n   답: ${answer(i)}`)]
    : [];
  return [json({ approach, files, steps, risks }), ...qa];
}

/**
 * 중재 지시문의 승인된 계획 절 (계획 단계가 있는 작업만). 검증에는 설계를 주지 않아(계획의 실수를 따라가지 않게) 계획과 반대로 읽은 지적이 나올 수 있다.
 * 중재가 계획을 모르면 사용자가 승인한 해석이 조용히 뒤집힌다 (gpt-6.1-terra가 맞던 반올림 순서를 뒤집었다)
 */
function planMedPart(plan, team = null) {
  if (!plan) return [];
  return [
    '',
    '## 승인된 계획과 지적',
    '사용자가 아래 계획을 읽고 승인했다. 검증은 이 설계를 보지 않고 판정했다. 지적마다 계획이 정한 동작을 바꾸라는 것인지 먼저 본다. 아니면(계획에 없거나, 계획대로 되지 않은 결함) 위 기준대로 판정한다.',
    '계획이 정한 동작을 바꾸라는 지적이면, 지적의 인용을 믿지 말고 규격 원문(완료 조건, 그 조건이 가리키는 헤더·문서)을 직접 읽고 한 가지를 묻는다: 계획대로 한 동작도 그 문장에 맞다고 읽을 수 있는가?',
    '- 읽을 수 없다(문장이 결과를 못박았고 계획의 결과는 그것과 다르다): 계획이 틀렸다. 규격이 계획보다 먼저이므로 hold로 미루지 않고 위 기준대로 fix. 계획대로 해서 검사가 실패하거나 데이터가 손실되는 것도 같다.',
    '- 읽을 수 있다(문장이 순서·기준·경우를 적지 않아 계획의 읽기도 성립한다): 이번에는 확정 목표(맨 위 목표·방향·하지 않을 것)와 사용자 답에서 바로 이 경우의 결과를 적은 문장을 찾는다. "규칙대로 한다", "정확히 한다"처럼 어느 읽기로도 지켜지는 문장은 찾은 것이 아니다.',
    '  - 그 문장이 지적의 결과를 요구한다: 목표가 계획의 세부보다 먼저다. 사용자에게 미루지 않고 위 기준대로 판정하고(goalImpact가 breaks면 fix), reason에 그 문장을 그대로 인용한다.',
    '  - 그 문장이 계획의 결과를 요구하거나, 지적의 goalImpact가 breaks가 아니다: record.',
    '  - 그런 문장이 없고 goalImpact가 breaks다: hold. 지적의 읽기가 더 그럴듯해도 사용자가 정한다. reason에 계획의 문장과 지적이 읽은 뜻을 나란히 쓴다.',
    ...(team ? [`바꿀 파일과 단계는 팀 ${team.name}의 몫과 공용만 남겼다.`] : []),
    ...planBody(plan, team),
  ];
}

/** 검증 지시문의 계획 파일 목록 절 (계획 단계가 있는 작업만) */
function planFilesPart(plan) {
  if (!plan) return [];
  return [
    '',
    '## 승인된 계획의 바꿀 파일',
    (plan.files || []).map((f) => `- ${f.path}${f.why ? ` — ${f.why}` : ''}`).join('\n') || '(없음)',
    '이 목록에 없는 파일이 바뀌었으면 그 파일과 이유를 지적(findings)으로 낸다(file에 그 경로). 차단 여부는 아래 차단 기준대로 정한다.',
  ];
}

/** 목표 절의 역할별 규칙 */
const GOAL_RULE = {
  work: '목표에 필요하지 않은 방어·일반화는 하지 않는다. 하지 않을 것(드문 입력 등)에 해당하는 경우는 다루지 않는다.',
  rev: [
    '지적(findings)마다 goalImpact와 goalWhy(한 줄 이유)를 쓴다. goalImpact: breaks(목표의 실제 사용에서 일어나 목표를 깨뜨림) | minor(실제로 일어나지만 목표를 깨지 않음) | none(드문 입력·하지 않을 것에 해당).',
    '차단 기준 (a)·(b)로 내는 차단 지적은 goalImpact가 breaks여야 한다. 목표를 깨지 않는 것은 nonblocking 또는 outOfScope로 낸다. (c) 검사 실패·(d) 이번 회차 회귀는 목표 영향과 관계없이 차단할 수 있다. 어기면 형식 오류로 돌려보낸다.',
  ].join('\n'),
  med: 'fix로 판정할 수 있는 지적은 goalImpact가 breaks이거나 판정 기준(criterion)이 c·d인 것뿐이다. goalImpact가 minor면 record 또는 hold, none이면 record. 수정 항목(fixes)마다 findings에 fix 판정을 받은 지적을 하나 이상 연결한다(빈 배열 불가). 어기면 형식 오류로 돌려보낸다.',
};

/** 확정 목표 절 (지시문 맨 앞, 머리 줄 바로 뒤). 목표가 없으면 [] — 지시문은 지금과 같다 */
function goalPart(goal, role) {
  if (!goal?.text) return [];
  const list = (xs) => (xs?.length ? xs.map((x) => `- ${x}`).join('\n') : '(없음)');
  const rule = WORK_ROLE(role) ? GOAL_RULE.work : role === 'med' ? GOAL_RULE.med : GOAL_RULE.rev;
  return ['## 목표 (사용자가 승인한 기준)', `목표: ${goal.text}`, `방향(우선할 것):\n${list(goal.direction)}`, `하지 않을 것:\n${list(goal.notGoals)}`, rule, ''];
}
const WORK_ROLE = (role) => role === 'impl' || role === 'fix' || role === 'resolve';

/** 계획 지시문의 언어 규칙: 사용자가 승인 화면에서 한국어로 읽는다 (다른 역할 지시문은 바꾸지 않는다) */
export const PLAN_LANG =
  '언어: 사람이 읽는 글(goal, direction, notGoals, approach, alternatives, files.why, steps, risks, questions, split)은 한국어로 쓴다. 코드·파일 경로·식별자·명령은 원문 그대로 둔다.';

/** 계획 지시문의 팀 나누기 규칙 */
const TEAM_RULE = (task) => [
  // 따로 한 줄로 맨 앞에: 긴 문단 속에 두면 claude-haiku-5-5가 '지정이 없다'고 읽었다
  ...(task.maxTeams > 1 ? [`사용자 지정 — 팀 수: 사용자가 maxTeams ${task.maxTeams}를 적었다. 나눠서 동시에 하기를 원한다는 뜻이다. 조건들을 따로 구현할 수 있으면 반드시 둘 이상(최대 ${task.maxTeams}개)의 팀으로 나눈다. 작업이 작다, 비용이 는다, 한 팀으로도 충분하다는 것은 나누지 않을 이유가 아니다.`] : []),
  `팀 나누기: teams([{name, conditions, files, why}])로 이 작업을 몇 팀이 맡을지 정한다. 팀마다 자기 격리 사본에서 구현 → 검사 → 검증 2명 → 중재 → 수정 회차를 동시에 돌고, 모든 팀이 끝나면 앱이 결과를 합쳐 전체를 다시 검사·검증한다. 비용은 팀 수만큼 는다.`,
  `서로 기다리지 않고 따로 구현할 수 있을 때만 나눈다(다른 팀의 결과가 있어야 시작할 수 있거나 같은 함수·모듈의 내용을 함께 바꿔야 하면 나누지 않는다). 아니면 한 팀으로 둔다: 팀 하나에 모든 review 조건. 팀마다 자기 몫만 든 사본에서 검사 명령을 그대로 돌리므로, 검사가 여러 팀의 결과가 함께 있어야만 통과하면(예: 한 팀의 함수를 다른 팀이 불러 함께 있어야 빌드·링크되는 C 펌웨어, 두 기능을 한꺼번에 보는 시험) 나누지 않는다. 사용자가 작업 파일에 나누기를 원한다고 적었으면, 따로 구현할 수 있는 한 나눈다. 팀은 ${task.maxTeams ?? DEFAULT_MAX_TEAMS}개 이하. review 조건이 하나도 없으면(검사 조건만) 나누지 않고 conditions가 빈 팀 하나로 둔다.`,
  '공용 파일(변경 기록·README·목록·설정처럼 기능마다 한두 줄씩 더하는 파일)을 여러 팀이 고치는 것은 나누지 않을 이유가 아니다: 앱이 줄 단위로 합치고, 같은 줄이 부딪치면 구현 담당이 양쪽을 살려 해결한다. 이런 파일은 어느 팀의 files에도 넣지 않고 계획의 files에만 적는다.',
  'name은 짧은 이름(공백·\':\' 없이, 예: api, ui), conditions는 그 팀이 맡을 review 조건 id(모든 review 조건이 정확히 한 팀에, check 조건은 넣지 않는다 — 모든 팀이 검사 명령을 돌린다), files는 그 팀이 바꿀 파일·폴더(두 팀의 파일이 겹치면 안 된다), why는 이렇게 나눈 이유(한국어). 어기면 형식 오류로 돌려보낸다.',
];

/**
 * 팀 단계 지시문의 팀 절: 맡은 조건·파일과 다른 팀이 맡은 조건·파일. team: { name, conditions, files, count, others:[{ name, conditions:[{id, text}], files }] } | 없음(절 없음)
 */
function teamPart(team, role) {
  if (!team) return [];
  const files = (xs) => (xs?.length ? xs.join(', ') : '(정하지 않음)');
  const who = { impl: '구현', fix: '수정', rev1: '검증 1', rev2: '검증 2', med: '중재' }[role] || role;
  return [
    '',
    `## 팀 ${team.name} (팀 ${team.count}개가 동시에 일한다)`,
    `이 작업은 승인된 계획대로 팀 ${team.count}개로 나뉘어, 팀마다 자기 격리 사본에서 동시에 진행된다. 너는 팀 ${team.name}의 ${who}다. 위 완료 조건은 이 팀이 맡은 review 조건과 모든 팀이 함께 보는 check 조건뿐이다.`,
    `이 팀이 바꿀 파일: ${files(team.files)}`,
    '승인된 계획의 바꿀 파일 중 어느 팀에도 없는 것은 공용 파일이다: 이 팀의 조건에 필요한 줄만 더하거나 고친다(다른 팀 몫은 그 팀이 쓰고 앱이 합친다. 다른 팀 몫이 없다고 지적하지 않는다).',
    '검사 명령은 작업 전체를 보므로 이 사본에 없는 다른 팀 몫 때문에 실패할 수 있다. 그런 실패는 이 팀의 지적·수정 대상이 아니다: 다른 팀 몫을 대신 만들거나 시험을 고쳐 통과시키지 않고, 차단 지적(c)으로도 내지 않는다. 합친 뒤 앱이 검사를 다시 돌린다. 이 팀 몫 때문에 실패한 것만 고친다.',
    '다른 팀이 맡은 것 (고치지도 판정하지도 않는다. 지적의 condition은 위 조건 id만 쓰고 다른 팀 조건이면 범위 밖(null)으로 낸다. 모든 팀이 끝나면 앱이 합쳐 전체를 다시 검증한다):',
    ...(team.others.length ? team.others.map((o) => `- 팀 ${o.name}: 조건 ${o.conditions.map((c) => `${c.id} ${c.text}`).join(' / ') || '(없음)'} · 파일 ${files(o.files)}`) : ['(없음)']),
  ];
}

/** 팀 단계에서 남은 수정(회차 한도에 닿은 팀의 마지막 중재 수정 항목, id는 '팀:id')과 그것이 고치려던 지적 — 합친 뒤 1회차 중재 지시문 절 */
function carriedPart(carried, findings) {
  if (!carried?.length) return [];
  const must = (findings || []).filter((f) => f.recheck !== 'fixed');
  const fixed = (findings || []).filter((f) => f.recheck === 'fixed');
  return [
    '',
    `## 팀 단계에서 남은 수정 ${carried.length}건 (회차 한도에 닿은 팀)`,
    '아래는 팀 단계에서 회차 한도로 고치지 못하고 넘어온 수정 항목과, 그것이 고치려던 팀 지적이다. 검증의 재확인(rechecks)을 보고 위 검증 지적과 함께 판정한다. 가리킬 때는 수정 항목 id가 아니라 지적 id를 쓴다(decisions의 finding, fixes의 findings).',
    json(carried.map(({ id, findings: fs, condition, instruction }) => ({ id, findings: fs, condition, instruction }))),
    `반드시 판정할 지적(재확인이 fixed가 아님. 아직 남은 문제면 fix로 판정해 fixes에 넣는다): ${must.map((f) => f.id).join(', ') || '없음'}`,
    ...(fixed.length ? [`판정하지 않아도 되는 지적(재확인에서 고쳐짐): ${fixed.map((f) => f.id).join(', ')}`] : []),
    json((findings || []).map(({ id, condition, severity, criterion, file, line, text, reason, goalImpact, recheck }) => ({ id, condition, severity, criterion, file, line, text, reason, goalImpact, recheck }))),
  ];
}

/** 합치기 충돌 해결 지시문의 본문. merge: { conflicts:[{ path, kind, teams, paths? }], dropped:[경로], teams:[{ name, conditions, summary, files, ref }] } */
function resolvePart(merge) {
  const KIND = {
    content: '같은 곳을 다르게 바꿈',
    delete: '한 팀은 지우고 다른 팀은 바꿈 — 바꾼 쪽을 두었다',
    binary: '줄 단위로 합칠 수 없는 파일 — 첫 팀의 것을 두었다',
    add: '두 팀이 같은 새 파일을 다르게 만듦',
    dir: '한 팀은 파일로, 다른 팀은 그 아래 경로를 둔 폴더로 씀 — 폴더 쪽을 두었다',
    case: '대소문자만 다른 이름이라 이 기기에서는 같은 파일 — 이 이름 하나로 모았다. 이름을 바꾸면 부르는 곳도 맞춘다',
  };
  const ref = new Map(merge.teams.map((t) => [t.name, t.ref]));
  const where = (x) => (x.paths ?? [x.path]).flatMap((p) => x.teams.filter((n) => ref.get(n)).map((n) => `  팀 ${n}의 원래 내용: \`git show ${ref.get(n)}:${p}\``));
  return [
    '## 할 일 (합치기 충돌 해결)',
    `팀 ${merge.teams.length}개가 각자 격리 사본에서 한 변경을 앱이 파일 단위로 이 사본에 합쳤다. 아래 파일은 두 팀 이상이 같은 곳을 다르게 바꿔 자동으로 합쳐지지 않았다.`,
    '충돌 파일 안의 표식(<<<<<<< · ||||||| · ======= · >>>>>>>)을 모두 없애고, 양쪽 팀의 의도를 함께 살리도록 고친다. 한쪽을 버리지 않는다. 충돌 파일 밖은 합치기 때문에 꼭 필요한 것만 고친다. 표식이 남으면(다른 파일로 옮겨도) 형식 오류로 돌려보낸다.',
    '표식이 없는 충돌(지움·합칠 수 없는 파일·폴더)은 한쪽 내용만 이 사본에 있다. 아래 명령으로 다른 팀의 내용을 읽고(없다고 나오면 그 팀이 지웠거나 그 이름으로 만들지 않은 것이다) 어느 쪽을 쓸지, 함께 살릴지, 다시 만들지 정한다.',
    `충돌 파일:\n${merge.conflicts.flatMap((x) => [`- ${x.path} — ${KIND[x.kind] || x.kind} (팀 ${x.teams.join(', ')})`, ...where(x)]).join('\n')}`,
    `팀별 요약:\n${merge.teams.map((t) => `- 팀 ${t.name} (조건 ${t.conditions.join(', ')}): ${t.summary || '(요약 없음)'}\n  바꾼 파일: ${t.files.join(', ') || '(없음)'}`).join('\n')}`,
    ...droppedPart(merge),
    '반환 형식은 구현과 같고 resolutions가 더 있다: 충돌 파일마다 정확히 한 항목 { path(위 경로 그대로), how(어떻게 풀었는지 한 줄 — 누구의 무엇을 살렸고 버린 것이 있으면 왜) }. changedFiles에는 이번에 고친 파일을 쓴다.',
  ];
}

/** 합치기에서 산출물로 보고 뺀 새 파일 알림 (없으면 []) */
const droppedPart = (merge) =>
  merge?.dropped?.length ? [`합치기에서 뺀 새 파일(검사 명령이 팀 사본마다 다르게 만들었고 어느 팀도 바꿨다고 적지 않아 산출물로 보았다. 결과에 있어야 하는 파일이면 그렇게 지적하거나 다시 만든다): ${merge.dropped.join(', ')}`] : [];

/** 합친 뒤 1회차 검증 지시문의 합치기 절: 충돌마다의 해결 방법과 뺀 산출물 (둘 다 없으면 []) */
function mergedPart(merge) {
  if (!merge) return [];
  const how = new Map((merge.resolutions || []).map((x) => [x.path, x.how]));
  const lines = merge.conflicts.map((x) => `- ${x.path} (팀 ${x.teams.join(', ')}): ${how.get(x.path) || '(해결 방법이 적히지 않음)'}`);
  return [...(lines.length ? [`팀 결과를 합칠 때 충돌한 파일과 해결 방법(한 팀의 몫이 빠지지 않았는지 본다):\n${lines.join('\n')}`] : []), ...droppedPart(merge)];
}

const BRIEF = (what) => `brief는 현황판에 원문 대신 보이는 요약이다: 한국어 한 줄, 60자 안팎, 파일 경로·코드 없이 ${what}. 자세한 내용은 다른 필드에 그대로 쓴다.`;

/**
 * ctx: { task, round, attempt, fixes, prevFixes(검증: 지난 회차 수정 항목), changed:[문장], check:{exit, pass, tail}, work, reviews:{rev1, rev2}, formatErrors }
 */
export function buildPrompt(role, ctx) {
  const { task, round, attempt = 1 } = ctx;
  const goal = role === 'plan' ? null : ctx.goal;
  // 검사 명령이 어느 셸에서 도는지: Windows 서버일 때만 구현·수정·검증 지시문에 (그 밖은 지시문이 지금과 같다)
  const sh = ['impl', 'fix', 'rev1', 'rev2', 'resolve'].includes(role) ? shellNote(ctx.platform) : null;
  // 팀 단계 호출만 머리에 team=이름과 팀 절이 붙는다 (팀이 없는 작업의 지시문은 지금과 같다)
  const tag = ctx.team ? ` team=${ctx.team.name}` : '';
  const parts = [`[logpose role=${role} round=${round} attempt=${attempt}${tag}]`, ...goalPart(goal, role), common(task), ...(sh ? [sh] : []), ...teamPart(ctx.team, role), ''];
  if (role === 'resolve') {
    parts.push(...resolvePart(ctx.merge), BRIEF('이번에 무엇을 했는지'), ...planPart(ctx.plan, ctx.team));
  } else if (role === 'impl') {
    parts.push('## 할 일 (구현)', '완료 조건을 모두 구현한다. 조건마다 확인 시험을 먼저 쓰고 구현한다. 검사 명령이 통과하게 만든다.', '반환: changedFiles, tests(조건 id·파일·시험 이름), outOfScope(소유 대상 밖에 필요한 변경), 진행할 수 없으면 blocked=true와 blockedReason, brief, summary.', BRIEF('이번에 무엇을 했는지'), ...planPart(ctx.plan, ctx.team));
  } else if (role === 'plan') {
    parts.push(
      '## 할 일 (계획)',
      '구현하지 않는다. 코드·파일을 고치지 않고 읽기만 한다. 이 계획은 사용자가 읽고 승인한 뒤에야 구현이 시작된다.',
      '도구: 파일 읽기·찾기(Read·Glob·Grep)만 쓴다. 셸 명령·시험을 실행하지 않는다. 계획 호출 뒤 격리 사본이 계획 전과 다르면 이 호출은 실패로 처리되고 작업이 멈춘다.',
      '저장소를 읽고 설계안을 두세 가지 견준 뒤 하나를 고른다. 완료 조건마다 무엇을 바꾸고 어떻게 확인할지 단계로 쓴다. 사소한 작업이면 모든 필드를 짧게 쓴다.',
      ...(task.goal ? [`작업 파일의 목표: ${task.goal}`] : []),
      `먼저 목표와 방향을 세운다. 사용자가 승인하면 구현·검증·중재가 모두 이것을 기준으로 일한다: goal(다듬은 목표 한두 문장 — 왜 하는지, 성공하면 어떤 모습인지, 실제 사용 환경. ${task.goal ? '위 작업 파일의 목표를 바탕으로' : '목적에서 세운다'}), direction(우선할 것 2~5개), notGoals(이번에 좇지 않을 것 1개 이상 — 드문 입력, 목표에 필요 없는 방어·일반화 등).`,
      '반환: goal, direction, notGoals, approach(고른 설계 한두 문단), alternatives([{shape, whyNot}] 버린 대안 하나 이상), files([{path, why}] 바꿀 것으로 예상하는 파일), steps([{conditions: [조건 id], change, verify}] — 모든 조건 id가 어느 단계에든 한 번 이상), risks(문자열 배열), questions(사용자에게 물을 것, 없으면 []), size(small | medium | large), rounds(예상 회차 1~6 정수), split(작업을 나누는 게 낫다면 그 이유, 아니면 null), teams(아래 팀 나누기).',
      '작업 파일에 없는 조건 id를 쓰거나 조건을 빠뜨리면 형식 오류로 돌려보낸다.',
      ...TEAM_RULE(task),
      PLAN_LANG,
    );
  } else if (role === 'fix') {
    const fixes = ctx.fixes || [];
    const lint = ctx.lintNew || [];
    parts.push(`## 할 일 (수정 ${round - 1}차)`, '아래 수정 항목만 반영한다. 항목에 없는 것은 고치지 않는다. 항목마다 재현 시험을 먼저 쓰고 고친다.');
    if (fixes.length || !(lint.length || ctx.checkFail)) parts.push(json(fixes));
    if (lint.length) {
      parts.push(
        '',
        `### 린트 새 위반 (고칠 항목 ${lint.length}건)`,
        `린트 명령 \`${ctx.lintCommand || task.lint}\`이 시작 상태에 없던 위반을 냈다. 아래 줄(린트 출력 원문, 줄 번호 포함)마다 그 위반이 사라지게 고친다. 시작 상태에도 있던 기존 위반은 고치지 않는다.`,
        '```',
        ...lint,
        '```',
      );
    }
    if (ctx.checkFail) {
      parts.push(
        '',
        '### 검사 실패 (고칠 항목)',
        `검사 명령 \`${task.check}\`이 지난 회차에 실패했다(exit ${ctx.checkFail.exit}). 중재가 고칠 지적을 남기지 않았어도 검사가 통과해야 통합 준비가 된다. 원인을 찾아 고친다. 시험을 지우거나 약하게 해 통과시키지 않는다. 이 사본에서 고칠 수 없는 원인(도구가 없음 등)이면 blocked=true와 blockedReason으로 돌려준다.`,
        '출력 끝:',
        '```',
        ctx.checkFail.tail.slice(-3000),
        '```',
      );
    }
    parts.push('반환 형식은 구현과 같다.', BRIEF('이번에 무엇을 했는지'), ...planPart(ctx.plan, ctx.team));
  } else if (role === 'rev1' || role === 'rev2') {
    parts.push(
      `## 할 일 (독립 검증 ${role === 'rev1' ? 1 : 2}, ${round}회차)`,
      '코드는 고치지 않는다. 변경을 읽고 검사 결과를 보고 완료 조건마다 판정한다. 다른 검증자의 판단은 보지 않는다.',
      ...STANCE[role],
      `시작 상태 대비 바뀐 파일:\n${(ctx.changed || []).join('\n') || '(없음)'}`,
      '시작 상태 커밋은 `refs/logpose/start`다 (`git diff refs/logpose/start`, 새 파일은 직접 읽는다).',
      `검사 결과: exit ${ctx.check?.exit} (${ctx.check?.pass ? '통과' : '실패'})\n출력 끝:\n${(ctx.check?.tail || '').slice(-3000)}`,
      `구현 반환 요약: ${ctx.work?.summary || ''}`,
      ...mergedPart(ctx.merge),
      ...recheckPart(ctx.prevFixes || [], round),
      ...planFilesPart(ctx.plan),
      '',
      '반환: verdict(pass | changes), conditions(모든 review 조건의 met | unmet | unknown, brief, 근거 위치 evidence), findings(id는 이 반환 안에서 유일, condition은 조건 id(범위 밖만 null), severity, criterion, file, line, brief, text, reason, repro), rechecks(지난 회차 수정 id마다 정확히 한 항목 { fix, status: fixed | unfixed | unknown, evidence }. 재확인할 수정 항목이 없으면 빈 배열).',
      BRIEF('판정 근거가 무엇인지(conditions), 무엇이 문제인지(findings)'),
      CRITERIA,
      REPRO,
      `검사가 실패했으면 그 원인을 차단 지적(c)으로 낸다${ctx.team ? '(다른 팀 몫이 없어 실패한 것은 빼고)' : ''}.`,
    );
  } else if (role === 'med') {
    // 목표가 없는 작업: 검증 반환의 빈 목표 영향 칸(null)은 지시문에 넣지 않는다 (지시문은 지금과 같다)
    const rv = (r) => (goal?.text || !r?.findings ? r : { ...r, findings: r.findings.map(({ goalImpact, goalWhy, ...f }) => f) });
    parts.push(
      `## 할 일 (중재, ${round}회차)`,
      '두 검증 결과를 대조해 지적마다 판정한다: fix(이번에 고친다), hold(보류, 사용자 판단), record(기록만). 모든 지적에 판정을 낸다. fix 판정 지적은 모두 fixes 항목에 넣고, 항목마다 구현이 그대로 따를 지시를 쓴다. 차단 기준에 해당하지 않는 지적은 fix로 하지 않는다.',
      // 재현 사례만 적으면 그 값만 고친다 (gpt-6-luna가 63비트만 고치고 54~62비트를 남겼다)
      '수정 지시(instruction)에는 재현 사례만이 아니라 원인과, 같은 원인이 닿는 범위(다른 값·길이·분기·호출하는 곳)를 함께 쓴다. 원인이 다른 새 요구는 더하지 않는다.',
      CRITERIA,
      `검사 결과: exit ${ctx.check?.exit} (${ctx.check?.pass ? '통과' : '실패'})`,
      ...(ctx.check && !ctx.check.pass && !ctx.team ? ['검사가 실패한 회차는 통합 준비됨이 되지 않는다. 원인을 짚은 지적이 있으면 fix로 판정한다. 고칠 것을 남기지 않으면 앱이 검사 실패를 다음 회차 수정으로 넘긴다.'] : []),
      `검증 1:\n${json(rv(ctx.reviews?.rev1))}`,
      `검증 2:\n${json(rv(ctx.reviews?.rev2))}`,
      ...carriedPart(ctx.carried, ctx.carriedFindings),
      ...planMedPart(ctx.plan, ctx.team),
      ...(ctx.plan ? [''] : []),
      '반환: brief, decisions(finding은 위 지적 id, decision, criterion, brief, reason), fixes(id, findings, condition, brief, instruction), summary.',
      BRIEF('이번 중재 결과가 무엇인지(맨 위 brief), 왜 그렇게 판정했는지(decisions), 무엇을 고칠지(fixes)'),
    );
  }
  if (ctx.formatErrors?.length) {
    parts.push('', '## 직전 반환의 형식 오류', '직전 반환이 형식에 맞지 않았다. 아래를 고쳐 스키마에 맞게 다시 반환한다:', ...ctx.formatErrors.map((x) => `- ${x}`));
  }
  return parts.join('\n');
}

// ───────────── 진행 요약 (선택 역할 sum) ─────────────

/** 요약 항목별로 지시문이 요청하는 길이(글자) */
export const SUM_ASK = { now: 40, why: 100, title: 12, text: 50, cond: 40 };
/** 앱이 지키는 상한(글자)과 한 일 수: 모델이 조금 넘겨도 문장이 '…'로 끊기지 않게 요청보다 넉넉하다 */
export const SUM_MAX = { now: 80, why: 200, title: 30, text: 110, cond: 90, done: 6 };
/** 요약 입력(지시문) 크기 상한(바이트) */
export const SUM_INPUT_MAX = 12 * 1024;

const clip = (s, max) => {
  const cs = [...String(s ?? '').replace(/\s+/g, ' ').trim()];
  return cs.length > max ? `${cs.slice(0, max - 1).join('')}…` : cs.join('');
};
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const pad2 = (n) => String(n).padStart(2, '0');
/** ISO 시각 → 이 기기 기준 HH:MM (모르면 '--:--') */
export function hhmm(iso) {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return '--:--';
  return `${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
}

const SUM_KIND = { search: '검색', read: '읽기', edit: '수정', run: '실행', memo: '메모', tool: '도구', err: '오류' };
/** 활동 항목 한 줄: 'HH:MM 실행 npm test — 설명 ✗ 실패 끝줄 / → 결과 끝줄' */
const digestLine = (x) =>
  `${hhmm(x.t)} ${SUM_KIND[x.kind] || x.kind} ${x.target}${x.desc ? ` — ${x.desc}` : ''}${x.fail ? ` ✗ ${x.fail}` : ''}${x.out ? ` → ${x.out}` : ''}`;

const SUM_ROLE_KO = { plan: '계획', impl: '구현', fix: '수정', rev1: '검증1', rev2: '검증2', med: '중재', resolve: '합치기 충돌 해결' };

/** 문자열을 UTF-8 n바이트 이하로 자른다(글자 경계, 잘랐으면 끝에 …) */
function clipBytes(s, n) {
  if (bytes(s) <= n) return s;
  if (n < 3) return '';
  let out = '';
  let used = 3; // '…'
  for (const ch of s) {
    const b = bytes(ch);
    if (used + b > n) break;
    out += ch;
    used += b;
  }
  return `${out}…`;
}

/** 조건 목록 덩어리를 budget바이트 안에 맞춘다: 조건 문장을 점점 짧게(200→120→60→30자→이름만), 그래도 넘치면 바이트로 자른다 */
function fitConditions(conditions, budget) {
  const at = (len) => conditions.map((c) => `- ${c.id}${c.name ? ` ${c.name}` : ''}${len ? `: ${clip(c.text, len)}` : ''}`).join('\n');
  for (const len of [200, 120, 60, 30, 0]) {
    const t = at(len);
    if (bytes(t) <= budget) return t;
  }
  return clipBytes(at(0), budget);
}

/** 직전 요약 덩어리를 budget바이트 안에 맞춘다: 조건 줄 → 오래된 한 일 → 사정 순으로 빼고, 그래도 넘치면 바이트로 자른다 */
function fitPrev(prev, budget) {
  if (!prev) return clipBytes('(없음 — 첫 요약)', budget);
  const v = { now: prev.now, why: prev.why, done: [...(prev.done || [])], conditions: prev.conditions || [] };
  const t = () => JSON.stringify(v);
  if (bytes(t()) <= budget) return t();
  v.conditions = [];
  while (v.done.length && bytes(t()) > budget) v.done.shift();
  if (bytes(t()) > budget) delete v.why;
  return bytes(t()) <= budget ? t() : clipBytes(t(), budget);
}

/**
 * 진행 요약 지시문. ctx: { task, round, attempt(이 호출의 n번째 요약), role(요약 대상 역할), call(대상 호출 번호), items(digestTracker 항목, 직전 요약 뒤 새 활동),
 * prev(직전 요약 | null), max(바이트 상한) }.
 * 최종 지시문 전체(고정 지시·구분자·조건 목록·직전 요약·활동 기록)가 UTF-8 max바이트 이하다. 남은 공간의 절반까지는 최신 활동 몫으로 먼저 잡고,
 * 조건 설명과 직전 요약을 나머지에 맞춰 줄인다. 새 활동은 들어갈 만큼 최신 것부터 넣고 오래된 것은 버린다(버린 수를 적는다)
 */
export function buildSumPrompt({ task, round, attempt = 1, role, call, items = [], prev = null, max = SUM_INPUT_MAX }) {
  const work = WORK_ROLE(role);
  const who = `${round ? `${round}회차 ` : ''}${SUM_ROLE_KO[role] || role} 에이전트(호출 #${call})`;
  const intro = [
    `[logpose role=sum round=${round} attempt=${attempt}]`,
    '## 할 일 (진행 요약)',
    `너는 요약만 한다. ${who}가 지금 하는 일을 사용자에게 알리려고, 아래 활동 기록을 읽고 짧게 정리한다. 도구를 쓰지 않고 파일·명령을 보지 않는다. 기록만 읽는다.`,
    '- 읽는 사람은 코드를 열어 보지 않고 진행만 확인하는 사용자다. 한국어로 쓴다. 어디를 건드렸는지가 아니라 무엇이 되게 하려는 일인지를 쓴다.',
    '- 파일·함수·변수·시험 이름과 경로·명령어·코드 조각을 쓰지 않는다. 그것이 하는 일로 바꿔 쓴다. 예: "agents.js에 agentCommand 추가" → "에이전트 실행 파일을 찾는 기능 추가", "l14.test.js 9건 통과" → "새로 쓴 시험 9건 통과".',
    '- 숫자는 기록에 적힌 것만 그대로 옮긴다. 직접 세거나 어림하지 않는다. 확실하지 않으면 숫자 없이 쓴다.',
    '- 기록에 없는 것은 쓰지 않는다. 짐작하거나 앞으로 할 일을 지어내지 않는다.',
    '- 완료 조건의 충족·미충족을 판정하지 않는다. "충족", "완료됨", "통과했으니 끝" 같은 판정은 쓰지 않는다. 판정은 앱과 검증이 한다. 기록에 있는 일만 쓴다.',
    `- now: 지금 하는 일 한 문장 (${SUM_ASK.now}자 이내).`,
    `- why: 그 일을 하는 사정 한두 문장 (${SUM_ASK.why}자 이내, 기록에 근거).`,
    `- done: 지금까지 한 일, 시간순(오래된 것부터) 최대 ${SUM_MAX.done}개. at(시작 시각 HH:MM), title(일의 이름, ${SUM_ASK.title}자 이내), text(한 문장, ${SUM_ASK.text}자 이내). 직전 요약이 있으면 그 done을 이어 받아 고치고 보탠다.`,
    work
      ? `- conditions: 완료 조건마다 기록에 나온 진행 한 줄 { id, text } (${SUM_ASK.cond}자 이내). 기록에 그 조건 이야기가 없으면 그 조건은 넣지 않는다.`
      : '- conditions: 빈 배열 []로 낸다 (구현·수정 호출만 조건별 한 줄을 쓴다).',
    '',
    '## 완료 조건',
  ].join('\n');
  const mid = '\n\n## 직전 요약\n';
  const title = '\n\n## 새 활동 기록 (직전 요약 뒤, 시각 종류 대상 — 설명 ✗ 실패 → 결과)\n';
  const note = (n) => `(앞의 오래된 활동 ${n}건은 길이 상한으로 뺌)\n`;
  const lines = items.map(digestLine);
  const NONE = '(새 활동 없음)';
  // 고정 부분과 버린 수 안내의 몫을 뺀 나머지 = 조건 + 직전 요약 + 활동
  const avail = Math.max(0, max - bytes(intro) - 1 - bytes(mid) - bytes(title) - bytes(note(items.length)) - bytes(NONE));
  const actNeed = lines.reduce((s, l) => s + bytes(l) + 1, 0);
  // 최신 활동 몫을 먼저 잡는다(남은 공간의 절반까지). 조건 설명과 직전 요약은 그 나머지에 맞춰 줄인다
  const ctxRoom = avail - Math.min(actNeed, Math.floor(avail / 2));
  const prevFull = fitPrev(prev, Infinity);
  // 직전 요약은 맥락 몫의 40%까지(조건 목록이 덜 쓰면 그만큼 더)
  const condText = fitConditions(task.conditions, Math.max(0, ctxRoom - Math.min(bytes(prevFull), Math.floor(ctxRoom * 0.4))));
  const prevText = fitPrev(prev, Math.max(0, ctxRoom - bytes(condText)));
  const head = `${intro}\n${condText}${mid}${prevText}${title}`;
  // 활동: 남은 공간에 최신 것부터
  let room = max - bytes(head) - bytes(note(items.length));
  const kept = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const b = bytes(lines[i]) + 1;
    if (b > room) break;
    room -= b;
    kept.unshift(lines[i]);
  }
  const dropped = lines.length - kept.length;
  return `${head}${dropped ? note(dropped) : ''}${kept.length ? kept.join('\n') : NONE}`;
}

/**
 * 요약 반환 검사·정규화. ctx: { task, work(구현·수정 호출인가) }.
 * 스키마가 틀리거나 now가 비면 { ok:false, errors }. 맞으면 길이 상한으로 자르고 done은 최근 SUM_MAX.done개, 모르는 조건 id·빈 줄·중복은 버린다.
 * 구현·수정이 아니면 conditions는 비운다. → { ok:true, value: { now, why, done, conditions } }
 */
export function validateSum(out, { task, work = false } = {}) {
  const errors = [];
  checkSchema(SCHEMAS.sum, out, '', errors);
  if (!errors.length && !String(out.now).trim()) errors.push('now: 지금 하는 일이 비어 있음');
  if (errors.length) return { ok: false, errors };
  const ids = new Set(task.conditions.map((c) => c.id));
  const seen = new Set();
  const conditions = work
    ? out.conditions
        .filter((c) => ids.has(c.id) && String(c.text).trim() && !seen.has(c.id) && seen.add(c.id))
        .map((c) => ({ id: c.id, text: clip(c.text, SUM_MAX.cond) }))
    : [];
  const done = out.done
    .filter((x) => String(x.title).trim() || String(x.text).trim())
    .slice(-SUM_MAX.done)
    .map((x) => ({ at: clip(x.at, 8), title: clip(x.title, SUM_MAX.title), text: clip(x.text, SUM_MAX.text) }));
  return { ok: true, value: { now: clip(out.now, SUM_MAX.now), why: clip(out.why, SUM_MAX.why), done, conditions } };
}
