// 역할별 지시문, 구조화 반환 스키마(DESIGN.md 4), 반환 검증·정규화.
// 스키마는 codex --output-schema strict 모드에 맞춘다: 모든 필드 필수, 추가 필드 없음, 없는 값은 null.

const str = { type: 'string' };
const strArr = { type: 'array', items: str };
const obj = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });

// brief: 화면이 원문 대신 보이는 한 줄 요약. 길이는 검사하지 않는다(화면이 자른다)
export const SCHEMAS = {
  work: obj({
    brief: str,
    summary: str,
    changedFiles: strArr,
    tests: { type: 'array', items: obj({ condition: str, file: str, name: str }) },
    outOfScope: strArr,
    blocked: { type: 'boolean' },
    blockedReason: str,
  }),
  review: obj({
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
      }),
    },
  }),
  med: obj({
    brief: str,
    decisions: { type: 'array', items: obj({ finding: str, decision: { type: 'string', enum: ['fix', 'hold', 'record'] }, criterion: { type: ['string', 'null'], enum: ['a', 'b', 'c', 'd', null] }, brief: str, reason: str }) },
    fixes: { type: 'array', items: obj({ id: str, findings: strArr, condition: { type: ['string', 'null'] }, brief: str, instruction: str }) },
    summary: str,
  }),
};

export const schemaFor = (role) => (role === 'impl' || role === 'fix' ? SCHEMAS.work : role === 'med' ? SCHEMAS.med : SCHEMAS.review);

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

/**
 * 반환 검증·정규화. ctx: { task, round, reviewer(1|2), findings(그 회차 지적 [{id}]) }
 * → { ok:true, value } | { ok:false, errors:[문장] }. 먼저 선언 스키마(필수·타입·추가 필드)를 보고, 맞을 때만 참조(조건 id·지적 id)를 본다.
 * 검증 반환의 지적 id는 앱이 R<k>-<회차>-<순번>으로 다시 매긴다.
 */
export function validateResult(role, out, ctx) {
  const errors = [];
  checkSchema(schemaFor(role), out, '', errors);
  if (errors.length) return { ok: false, errors };
  const e = (m) => errors.push(m);
  const ids = new Set(ctx.task.conditions.map((c) => c.id));
  const blank = (v) => !String(v).trim();

  let value;
  if (role === 'impl' || role === 'fix') {
    out.tests.forEach((t, i) => {
      if (!ids.has(t.condition)) e(`tests[${i}].condition: 작업 파일에 없는 조건 id (${JSON.stringify(t.condition)})`);
    });
    if (out.blocked && blank(out.blockedReason)) e('blockedReason: blocked=true인데 사유가 없음');
    const { brief, summary, changedFiles, tests, outOfScope, blocked, blockedReason } = out;
    value = { brief, summary, changedFiles, tests, outOfScope, blocked, blockedReason };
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
    });
    value = {
      verdict: out.verdict,
      conditions: out.conditions.map(({ id, status, brief, evidence }) => ({ id, status, brief, evidence })),
      findings: out.findings.map((f, i) => ({
        id: `R${ctx.reviewer}-${ctx.round}-${i + 1}`,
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
      })),
    };
  } else if (role === 'med') {
    const known = new Set((ctx.findings || []).map((f) => f.id));
    const decided = new Map();
    out.decisions.forEach((d, i) => {
      const p = `decisions[${i}]`;
      if (!known.has(d.finding)) e(`${p}.finding: 이번 회차에 없는 지적 id (${JSON.stringify(d.finding)})`);
      else if (decided.has(d.finding)) e(`${p}.finding: 같은 지적에 판정이 둘 (${d.finding})`);
      else decided.set(d.finding, d.decision);
    });
    for (const id of known) if (!decided.has(id)) e(`decisions: 지적 ${id}의 판정이 없음`);
    const covered = new Set();
    const fxids = new Set();
    out.fixes.forEach((x, i) => {
      const p = `fixes[${i}]`;
      if (blank(x.id)) e(`${p}.id: 수정 항목 id가 없음`);
      else if (fxids.has(x.id)) e(`${p}.id: 중복 (${x.id})`);
      fxids.add(x.id);
      x.findings.forEach((f) => {
        if (!known.has(f)) e(`${p}.findings: 이번 회차에 없는 지적 id (${JSON.stringify(f)})`);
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
    '',
    '규칙: 지금 폴더(격리 사본) 안에서만 일한다. git commit·push·reset·checkout·switch·restore·stash·rebase·merge·clean·add를 쓰지 않는다. 사용자에게 묻지 않는다. 마지막 반환은 주어진 JSON 스키마를 따른다.',
    '이 지시는 logpose 앱이 보낸 한 단계다. 앱을 다루는 logpose 스킬·`lp` 도우미·logpose 서버는 이 일과 관계없으니 읽거나 쓰지 않는다.',
  ].join('\n');
}

const CRITERIA = '차단 기준: (a) 완료 조건 미충족 (b) 정상 흐름 회귀·데이터 손실·실패를 성공으로 표시 (c) 검사 실패 또는 이전 회차 차단이 풀리지 않음 (d) 이번 회차 수정이 만든 회귀. 그 밖(스타일·더 나은 설계·요구 밖 방어)은 nonblocking 또는 outOfScope.';

const BRIEF = (what) => `brief는 현황판에 원문 대신 보이는 요약이다: 한국어 한 줄, 60자 안팎, 파일 경로·코드 없이 ${what}. 자세한 내용은 다른 필드에 그대로 쓴다.`;

/**
 * ctx: { task, round, attempt, fixes, changed:[문장], check:{exit, pass, tail}, work, reviews:{rev1, rev2}, formatErrors }
 */
export function buildPrompt(role, ctx) {
  const { task, round, attempt = 1 } = ctx;
  const parts = [`[logpose role=${role} round=${round} attempt=${attempt}]`, common(task), ''];
  if (role === 'impl') {
    parts.push('## 할 일 (구현)', '완료 조건을 모두 구현한다. 조건마다 확인 시험을 먼저 쓰고 구현한다. 검사 명령이 통과하게 만든다.', '반환: brief, summary, changedFiles, tests(조건 id·파일·시험 이름), outOfScope(소유 대상 밖에 필요한 변경), 진행할 수 없으면 blocked=true와 blockedReason.', BRIEF('이번에 무엇을 했는지'));
  } else if (role === 'fix') {
    parts.push(
      `## 할 일 (수정 ${round - 1}차)`,
      '아래 수정 항목만 반영한다. 항목에 없는 것은 고치지 않는다. 항목마다 재현 시험을 먼저 쓰고 고친다.',
      json(ctx.fixes || []),
      '반환 형식은 구현과 같다.',
      BRIEF('이번에 무엇을 했는지'),
    );
  } else if (role === 'rev1' || role === 'rev2') {
    parts.push(
      `## 할 일 (독립 검증 ${role === 'rev1' ? 1 : 2}, ${round}회차)`,
      '코드는 고치지 않는다. 변경을 읽고 검사 결과를 보고 완료 조건마다 판정한다. 다른 검증자의 판단은 보지 않는다.',
      `시작 상태 대비 바뀐 파일:\n${(ctx.changed || []).join('\n') || '(없음)'}`,
      '시작 상태 커밋은 `refs/logpose/start`다 (`git diff refs/logpose/start`, 새 파일은 직접 읽는다).',
      `검사 결과: exit ${ctx.check?.exit} (${ctx.check?.pass ? '통과' : '실패'})\n출력 끝:\n${(ctx.check?.tail || '').slice(-3000)}`,
      `구현 반환 요약: ${ctx.work?.summary || ''}`,
      '',
      '반환: verdict(pass | changes), conditions(모든 review 조건의 met | unmet | unknown, brief, 근거 위치 evidence), findings(id는 이 반환 안에서 유일, condition은 조건 id(범위 밖만 null), severity, criterion, file, line, brief, text, reason, repro).',
      BRIEF('판정 근거가 무엇인지(conditions), 무엇이 문제인지(findings)'),
      CRITERIA,
      '검사가 실패했으면 그 원인을 차단 지적(c)으로 낸다.',
    );
  } else if (role === 'med') {
    parts.push(
      `## 할 일 (중재, ${round}회차)`,
      '두 검증 결과를 대조해 지적마다 판정한다: fix(이번에 고친다), hold(보류, 사용자 판단), record(기록만). 모든 지적에 판정을 낸다. fix 판정 지적은 모두 fixes 항목에 넣고, 항목마다 구현이 그대로 따를 지시를 쓴다. 차단 기준에 해당하지 않는 지적은 fix로 하지 않는다.',
      CRITERIA,
      `검사 결과: exit ${ctx.check?.exit} (${ctx.check?.pass ? '통과' : '실패'})`,
      `검증 1:\n${json(ctx.reviews?.rev1)}`,
      `검증 2:\n${json(ctx.reviews?.rev2)}`,
      '반환: brief, decisions(finding은 위 지적 id, decision, criterion, brief, reason), fixes(id, findings, condition, brief, instruction), summary.',
      BRIEF('이번 중재 결과가 무엇인지(맨 위 brief), 왜 그렇게 판정했는지(decisions), 무엇을 고칠지(fixes)'),
    );
  }
  if (ctx.formatErrors?.length) {
    parts.push('', '## 직전 반환의 형식 오류', '직전 반환이 형식에 맞지 않았다. 아래를 고쳐 스키마에 맞게 다시 반환한다:', ...ctx.formatErrors.map((x) => `- ${x}`));
  }
  return parts.join('\n');
}
