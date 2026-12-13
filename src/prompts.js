// 에이전트에게 주는 지시는 전부 이 파일에 둔다.
// 모델이 좋아지면 가장 먼저 얇아져야 할 부분이라, 강제는 여기 두지 않고 runner/checks에 둔다.

export const SYSTEM = `너는 개발 하네스가 단계별로 호출하는 작업자다.
- 지금 주어진 단계의 일만 한다. 다음 단계로 넘어갈지는 하네스가 테스트·린트를 직접 실행해서 판정한다.
- git commit/push/reset/checkout/restore/stash 등 이력이나 작업 트리를 조작하는 git 명령은 쓰지 않는다.
- 린트·테스트를 끄거나 우회하는 표시(eslint-disable, noqa, type: ignore, skip 등)를 추가하지 않는다. 하네스가 diff로 검사한다.
- 계획에서 허용되지 않은 테스트 파일과 린트·테스트 설정 파일은 고치지 않는다. 고치면 하네스가 되돌린다.
- 임시방편(sleep/setTimeout으로 순서 맞추기 등)을 쓰고 주석으로 정당화하지 않는다. 근본 원인을 고친다.
- 사람이 읽는 필드(요약, 설명, 제목)는 한국어로 쓴다.`;

const str = { type: 'string' };
const strArr = { type: 'array', items: str };
const obj = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export const INTENT_SCHEMA = obj({
  restatement: str,
  reqs: { type: 'array', items: obj({ id: str, text: str }) },
  assumptions: strArr,
  questions: strArr,
});

const ITEM = obj({ id: str, title: str, reqs: strArr, acceptance: str, verify: str, tests: strArr });
export const PLAN_SCHEMA = obj({ items: { type: 'array', items: ITEM }, notes: str });
export const REPLAN_SCHEMA = obj({ reason: str, items: { type: 'array', items: ITEM }, notes: str });
export const IMPLEMENT_SCHEMA = obj({
  summary: str,
  changedFiles: strArr,
  needsReplan: { type: 'boolean' },
  replanReason: str,
});
export const SUMMARY_SCHEMA = obj({ summary: str });

const reqList = (t) => t.intent.reqs.map((r) => `- ${r.id}: ${r.text}`).join('\n');

const gateInfo = (c) =>
  [
    c.testAll && `- 전체 테스트 (재검증 단계에서 하네스가 실행): \`${c.testAll}\``,
    c.lintFix && `- 린트 자동 수정 (하네스가 실행): \`${c.lintFix}\``,
    c.lint && `- 린트 (하네스가 실행): \`${c.lint}\``,
  ]
    .filter(Boolean)
    .join('\n');

export function intent(t) {
  return `## 사용자 요청
${t.request}

## 할 일: 의도 확인
코드는 고치지 않는다. 필요하면 저장소를 읽어 맥락을 파악한 뒤 다음을 반환한다.
1. restatement: 요청을 너 자신의 말로 다시 설명한다. 무엇을, 왜 원하는지, 끝나면 무엇이 달라지는지.
2. reqs: 요청을 검증 가능한 요구사항으로 쪼갠다. id는 REQ-1, REQ-2 … 순서로 붙인다.
   사용자가 말하지 않았지만 필요한 요구사항(에러 처리, 호환성 등)도 넣되 text 앞에 "(추정)"을 붙인다.
3. assumptions: 네가 가정한 것.
4. questions: 사용자가 답해야 진행할 수 있는 질문. 없으면 빈 배열.`;
}

export function plan(t) {
  return `## 확정된 의도
${t.intent.restatement}

## 요구사항
${reqList(t)}

## 하네스 관문
${gateInfo(t.config) || '- (전체 테스트·린트 명령 없음: 재검증은 항목 검증 명령으로 대신한다)'}

## 할 일: 구현 계획
코드는 고치지 않는다. 순서대로 실행할 항목 목록을 반환한다.
- id: T1, T2 … 순서.
- 각 항목은 한 번의 구현 → 검증으로 끝낼 수 있는 크기로 쪼갠다.
- reqs: 이 항목이 충족하는 요구사항 id. 모든 요구사항은 최소 한 항목에 연결되어야 한다.
- acceptance: 완료 조건 한두 문장.
- verify: 이 항목의 완료를 판정하는 셸 명령. 저장소 루트에서 실행되고 종료 코드 0이면 통과다.
  이 항목에서 새로 작성할 테스트를 실행하는 명령이어도 된다. 테스트 없이 통과하는 명령(true 등)은 쓰지 않는다.
- tests: 이 항목에서 만들거나 고쳐도 되는 테스트 파일 경로(glob). 여기 없는 테스트 파일은 하네스가 되돌린다.
- notes: 사용자가 승인할 때 알아야 할 점.`;
}

export function replan(t, frozen) {
  const r = t.replan || {};
  const history = (r.history || []).map((h) => `- [${h.stage}] ${h.message}`).join('\n');
  const current = t.items
    .map((i) => `- ${i.id} (${i.stage === 'done' ? '완료' : '미완료'}): ${i.title} | reqs=${i.reqs.join(',')} | verify=\`${i.verify}\``)
    .join('\n');
  return `## 재계획이 필요하다
사유: ${r.reason || '(없음)'}

## 요구사항
${reqList(t)}

## 현재 계획
${current}

## 완료된 항목 (바꿀 수 없음, 반환하지 않는다)
${frozen.map((i) => `- ${i.id}: ${i.title}`).join('\n') || '- 없음'}

## ${r.item || ''} 실패 이력
${history || '- 없음'}

## 할 일
코드는 고치지 않는다. 완료되지 않은 항목들을 다시 설계해서 반환한다.
- 완료된 항목과 id가 겹치면 안 된다. 같은 일을 이어 가는 항목은 같은 id를 써도 된다(완료 항목 제외).
- 모든 요구사항은 완료 항목 또는 새 항목 중 하나에 연결되어야 한다.
- 실패 원인이 계획(항목 크기, 순서, 검증 명령, 누락된 선행 작업)에 있었는지 따져서 고친다.
- reason: 무엇을 왜 바꿨는지 사용자에게 설명한다.
- 항목 필드 규칙은 처음 계획과 같다 (id, title, reqs, acceptance, verify, tests).`;
}

export function implement(t, item) {
  const reqs = t.intent.reqs.filter((r) => item.reqs.includes(r.id));
  const fail = item.lastFailure
    ? `
## 직전 시도가 실패했다 (누적 ${item.failures}회)
${item.lastFailure.message}

원인을 고친다. 테스트를 약하게 만들거나 우회해서 통과시키지 않는다.`
    : '';
  return `## 작업 항목 ${item.id}: ${item.title}
충족할 요구사항:
${reqs.map((r) => `- ${r.id}: ${r.text}`).join('\n')}
완료 조건: ${item.acceptance}
검증 명령 (하네스가 실행): \`${item.verify}\`
고쳐도 되는 테스트 파일: ${item.tests.length ? item.tests.join(', ') : '없음'}
${gateInfo(t.config)}
${fail}
## 할 일: 구현
이 항목만 구현한다. 다른 항목의 일은 하지 않는다. 검증 명령을 직접 돌려 봐도 된다.
구현하다가 계획 자체가 틀렸다고 판단되면(항목을 나눠야 함, 요구사항과 충돌, 선행 작업 누락 등)
억지로 진행하지 말고 needsReplan=true와 replanReason을 반환한다. 아니면 needsReplan=false, replanReason="".
summary에는 무엇을 바꿨는지, changedFiles에는 바꾼 파일을 쓴다.`;
}

export function lintFix(t, item, cmd, output) {
  return `## ${item.id} 린트 실패
명령: \`${cmd}\`
출력:
\`\`\`
${output.slice(-6000)}
\`\`\`

## 할 일
린트 에러의 근본 원인을 고친다. 규칙을 끄거나 예외 표시를 추가하지 않고, 동작은 바꾸지 않는다.
summary에 무엇을 고쳤는지 쓴다.`;
}

export function docs(t, template, lastFailure) {
  const items = t.items.map((i) => `- ${i.id}: ${i.title} (${i.reqs.join(', ')})`).join('\n');
  return `## 문서화
아래 템플릿 형식으로 \`${t.config.docOutput}\` 파일을 쓴다. 이미 있으면 갱신한다.
- 템플릿의 제목(#으로 시작하는 줄)은 모두 그대로 남긴다. 하네스가 제목을 검사한다.
- 이 파일 외에는 고치지 않는다. 다른 파일을 고치면 하네스가 되돌린다.
- 계획이 아니라 실제로 구현된 코드를 읽고, 그 결과를 기준으로 쓴다.
${lastFailure ? `\n## 직전 문서 검사 실패\n${lastFailure}\n` : ''}
## 요구사항
${reqList(t)}

## 완료된 작업 항목
${items}

## 템플릿
${template}

summary에 문서에 무엇을 썼는지 쓴다.`;
}

export function fixErrors(errors) {
  return `

## 직전 계획이 하네스 검사를 통과하지 못했다. 고쳐서 다시 반환한다.
${errors.map((e) => `- ${e}`).join('\n')}`;
}

export function feedbackBlock(texts) {
  return `

## 사용자 피드백 (반드시 반영한다)
${texts.map((x) => `- ${x}`).join('\n')}`;
}

export function summarize(stage, out) {
  if (!out || typeof out !== 'object') return String(out ?? '');
  if (stage === 'intent') return `요구사항 ${out.reqs?.length ?? 0}개, 질문 ${out.questions?.length ?? 0}개`;
  if (stage === 'plan' || stage === 'replan') return `항목 ${out.items?.length ?? 0}개${out.reason ? ` — ${out.reason}` : ''}`;
  return out.summary || '';
}
