// 에이전트에게 주는 지시는 전부 이 파일에 둔다.
// 모델이 좋아지면 가장 먼저 얇아져야 할 부분이라, 강제는 여기 두지 않고 runner/checks에 둔다.
// 요구사항은 언제나 사용자가 승인한 최신 버전(approvedReqs)만 넣는다.
import { CASE_KINDS, ITEM_KINDS } from './checks.js';
import { formatDiag, formatDiags } from './diag.js';
import { approvedReqs } from './reqs.js';
import { CASE_KO } from './testreport.js';

export const SYSTEM = `너는 개발 하네스가 단계별로 호출하는 작업자다.
- 지금 주어진 단계의 일만 한다. 다음 단계로 넘어갈지는 하네스가 테스트·린트를 직접 실행해서 판정한다.
- git commit/push/reset/checkout/restore/stash 등 이력이나 작업 트리를 조작하는 git 명령은 쓰지 않는다.
- 린트·테스트를 끄거나 우회하는 표시(eslint-disable, noqa, type: ignore, skip 등)를 추가하지 않는다. 하네스가 diff로 검사한다.
- 계획에서 허용되지 않은 테스트 파일과 보호 파일(린트·테스트·빌드 설정, package.json, .gitignore, CI 워크플로, 스냅샷 등)은 고치지 않는다. 고치면 하네스가 되돌리고 실패로 처리한다.
- 테스트 도중 프로세스를 끝내거나(process.exit 등) 테스트 환경을 감지해 다르게 동작하는 코드를 쓰지 않는다. 하네스는 종료 코드가 아니라 실행 보고로 판정한다.
- 임시방편(sleep/setTimeout으로 순서 맞추기 등)을 쓰고 주석으로 정당화하지 않는다. 근본 원인을 고친다.
- 요구가 서로 모순되거나 지금 환경에서 불가능하면 우회하지 말고 진행 불가 출구(blocked=true, blockedReason)를 쓴다. 테스트를 약하게 만들거나 검사를 피해 통과시키지 않는다.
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

const ITEM = obj({
  id: str,
  title: str,
  kind: { type: 'string', enum: ITEM_KINDS },
  reqs: strArr,
  acceptance: str,
  verify: str,
  tests: strArr,
  testFiles: strArr,
  testCases: { type: 'array', items: obj({ file: str, name: str }) },
  allowProtected: { type: 'array', items: obj({ path: str, reason: str }) },
});
export const PLAN_SCHEMA = obj({ items: { type: 'array', items: ITEM }, notes: str });
export const REPLAN_SCHEMA = obj({ reason: str, items: { type: 'array', items: ITEM }, notes: str });
export const IMPLEMENT_SCHEMA = obj({
  summary: str,
  changedFiles: strArr,
  needsReplan: { type: 'boolean' },
  replanReason: str,
  blocked: { type: 'boolean' },
  blockedReason: str,
  // M3: 이 항목 범위를 넘는 제안 (기록만 된다. 사용자가 채택해 요구·계획을 다시 승인해야 작업 대상이 된다)
  followups: strArr,
});
export const SUMMARY_SCHEMA = obj({ summary: str });
// M4: 문서 단계. mismatches = 구현이 승인 요구와 다른 점 (하네스가 수락 보류 예외로 남겨 사용자 판단을 기다린다)
export const DOCS_SCHEMA = obj({ summary: str, mismatches: { type: 'array', items: obj({ req: str, detail: str }) } });
export const REVISE_SCHEMA = obj({ reqs: { type: 'array', items: obj({ id: str, text: str }) }, notes: str });

const reqList = (t) => approvedReqs(t).map((r) => `- ${r.id}: ${r.text}`).join('\n');
/** 항목의 reqs 중 승인본에 있는 ID만 (삭제된 ID가 프롬프트에 남지 않게) */
const liveReqs = (t, ids) => {
  const ok = new Set(approvedReqs(t).map((r) => r.id));
  return ids.filter((id) => ok.has(id));
};
/**
 * 제목·검증 명령을 에이전트에 보여 주면 안 되는 항목인가: 승인본에 없는 요구에 연결됐거나(삭제),
 * 요구 버전이 바뀔 때 바뀌거나 삭제된 요구에 연결돼 있어 reqStale 표시가 붙은 항목 (이전 문구에 맞춰 쓴 내용).
 */
const staleItem = (t, i) => Boolean(i.reqStale) || liveReqs(t, i.reqs).length !== i.reqs.length;
/** 계획 항목 한 줄. 위 항목은 ID와 지금 승인본에 있는 요구 ID만 보여 준다. */
function itemLine(t, i, status) {
  const head = `- ${i.id}${status ? ` (${status})` : ''}`;
  const reqs = `reqs=${liveReqs(t, i.reqs).join(',')}`;
  if (staleItem(t, i)) return `${head}: (바뀌거나 삭제된 요구에 연결됐던 항목 — 내용 생략, 지금 요구사항 기준으로 다시 설계) | ${reqs}`;
  const cases = (i.testCases || []).length ? ` | testCases=${i.testCases.map((c) => `${c.file}#${c.name}`).join(', ')}` : '';
  return `${head}: ${i.title} | kind=${i.kind || '-'} | ${reqs} | verify=\`${i.verify}\` | testFiles=${(i.testFiles || []).join(',') || '-'}${cases}`;
}
/** 재진술은 그때 에이전트가 낸 요구가 모두 그대로 승인됐을 때만 쓴다 (빠지거나 바뀐 요구가 문장에 남아 있을 수 있음). */
function restatementFor(t) {
  const basis = t.intent?.basis;
  const ok = new Set(approvedReqs(t).map((r) => `${r.id}\u0000${r.text}`));
  if (basis && basis.every((r) => ok.has(`${r.id}\u0000${r.text}`))) return t.intent.restatement;
  return '(사용자가 요구사항을 고쳐서 처음 설명은 생략한다. 아래 승인된 요구사항이 전부다.)';
}

const gateInfo = (c) =>
  [
    c.profile === 'node' && `- 프로필: node (사용자가 승인한 테스트 명령으로 하네스가 케이스 단위 실행 인수를 만든다${c.testDir ? `, 테스트 실행 경로 ${c.testDir}` : ''})`,
    c.testAll && `- 전체 테스트 (항목 시작 기준과 재검증 단계에서 하네스가 실행): \`${c.testAll}\``,
    c.profile === 'node' && '- 판정: 종료 코드가 아니라 node --test 실행 보고(junit)로 한다 (지정 케이스의 결과, 테스트 수, 새 skip·todo)',
    c.lintFix && `- 린트 자동 수정 (하네스가 실행): \`${c.lintFix}\``,
    c.lint && `- 린트 (하네스가 실행): \`${c.lint}\``,
    c.typecheckOn && c.typecheck && `- 타입 검사 (재검증 단계에서 하네스가 실행): \`${c.typecheck}\``,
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

export function reviseReqs(t, base, request) {
  return `## 사용자 요청 (원문)
${t.request}

## 지금 요구사항 초안
${base.map((r) => `- ${r.id}: ${r.text}`).join('\n') || '- 없음'}

## 사용자의 수정 요청
${request}

## 할 일: 요구사항 수정안
코드는 고치지 않는다. 수정 요청을 반영한 요구사항 전체 목록을 반환한다.
- reqs: 남길 요구는 같은 id를 쓴다. 수정 요청과 관계없는 요구는 문구를 한 글자도 바꾸지 않는다.
- 빼야 할 요구는 목록에서 뺀다. 새 요구에는 지금 없는 새 id를 붙인다.
- 사용자가 변경마다 채택 여부를 직접 고른다. 요청하지 않은 변경을 끼워 넣지 않는다.
- notes: 무엇을 왜 바꿨는지 사용자에게 설명한다.`;
}

export function plan(t) {
  return `## 확정된 의도
${restatementFor(t)}

## 요구사항 (사용자가 승인한 최종본. 위 설명과 다르면 이 목록을 따른다)
${reqList(t)}

## 하네스 관문
${gateInfo(t.config) || '- (전체 테스트·린트 명령 없음: 재검증은 항목 검증 명령으로 대신한다)'}

## 할 일: 구현 계획
코드는 고치지 않는다. 순서대로 실행할 항목 목록을 반환한다.
${itemRules(t.config)}
- notes: 사용자가 승인할 때 알아야 할 점.`;
}

/** 계획·재계획 항목 필드 규칙. 하네스의 계획 검사(checks.validatePlan)와 같은 내용을 미리 알려 준다. */
function itemRules(c) {
  const node = c.profile === 'node';
  const kinds = node
    ? `- kind: ${ITEM_KINDS.join(' | ')}.
  feature·fix: 지정 케이스가 구현 전에 단언 실패로 실패하고(실패 재현), 구현 뒤 같은 케이스가 통과해야 끝난다.
  refactor: 지정 케이스가 변경 전과 뒤에 모두 통과해야 한다 (동작 동일). satisfied: 이미 충족된 요구 — 지정 기존 케이스가 지금 통과함을 연결한다 (구현 없음).
  config·chore: verify(재현 가능한 검사 명령)로 판정한다.`
    : `- kind: ${ITEM_KINDS.filter((k) => k !== 'satisfied').join(' | ')}. 동작을 더하거나(feature) 고치는(fix) 항목은 저장소에 남는 테스트가 있어야 한다.`;
  const verify = node
    ? `- testCases: ${CASE_KINDS.join('·')} 항목은 1개 이상 [{file, name}]. file은 테스트 파일 경로${c.testDir ? `(${c.testDir} 아래)` : ''}, name은 node --test의 테스트 이름 전체 경로를 \` > \`로 잇는다 (예: describe('slugify') 안의 test('lower') → "slugify > lower").
  하네스가 이것으로 \`node --test --test-name-pattern=...\` 실행 인수를 만든다 (명령 문자열을 쓰지 않는다). 이 항목들의 verify는 빈 문자열로 둔다.
  결과는 파일 없음·실행 오류(구문·import 오류, 단언이 아닌 예외, 비정상 종료)·대상 0건·단언 실패·통과로 나뉘고, 단언 실패만 실패 재현으로 인정한다.
- verify: config·chore 항목의 완료를 판정하는 셸 명령 (저장소 루트에서 하네스가 실행, 종료 코드 0 = 통과. \`node --test\`면 실행 보고로 판정, reporter 옵션은 넣지 않는다).
  린트 명령과 같은 검증 명령, 테스트 없이 통과하는 명령(true 등), 저장소에 남지 않는 일회성 단언(node -e 등)은 쓰지 않는다.`
    : `- verify: 이 항목의 완료를 판정하는 셸 명령. 저장소 루트에서 하네스가 실행한다. 종료 코드 0이면 통과다.
  린트 명령과 같은 검증 명령, 테스트 없이 통과하는 명령(true 등), 저장소에 남지 않는 일회성 단언(node -e 등)은 쓰지 않는다.
- testCases: 빈 배열 (케이스 판정은 node 프로필에서만).`;
  return `- id: T1, T2 … 순서.
- 각 항목은 한 번의 구현 → 검증으로 끝낼 수 있는 크기로 쪼갠다.
${kinds}
- reqs: 이 항목이 충족하는 요구사항 id. 모든 요구사항은 최소 한 항목에 연결되어야 한다.
- acceptance: 완료 조건 한두 문장.
${verify}
- testFiles: 이 항목의 동작을 확인하는 테스트 파일의 구체 경로 목록(glob 아님). feature·fix는 1개 이상.
  새로 만들 파일이면 이 항목에서 만들어야 하고, 기존 테스트를 재사용하면 이미 저장소에 있는 파일이어야 한다. 항목 완료 때 하네스가 확인한다.
- tests: 이 항목에서 만들거나 고쳐도 되는 테스트 파일 경로(glob). testFiles는 자동으로 포함된다. 여기 없는 테스트 파일은 하네스가 되돌린다.
- allowProtected: 보호 파일(package.json, .gitignore, 린트·테스트 설정, CI, 스냅샷 등)을 꼭 고쳐야 할 때만 [{path, reason}]. 사용자가 계획 승인 화면에서 따로 확인한다. 아니면 빈 배열.`;
}

export function replan(t, frozen) {
  const r = t.replan || {};
  const history = (r.history || []).map((h) => `- [${h.stage}] ${h.message}`).join('\n');
  const current = t.items.map((i) => itemLine(t, i, i.stage === 'done' ? '완료' : '미완료')).join('\n');
  const held = r.held?.length
    ? `
## 보류한 계획안 (승인 전에 사용자가 요구를 바꿔서 보류함. 참고만 하고 지금 요구사항에 맞게 다시 낸다)
${r.held.map((i) => itemLine(t, i)).join('\n')}
`
    : '';
  return `## 재계획이 필요하다
사유: ${r.reason || '(없음)'}

## 요구사항
${reqList(t)}

## 현재 계획
${current || '- 없음 (아직 승인된 계획이 없다)'}
${held}
## 완료된 항목 (바꿀 수 없음, 반환하지 않는다)
${frozen.map((i) => itemLine(t, i)).join('\n') || '- 없음'}

## ${r.item ? `${r.item} ` : ''}실패 이력
${history || '- 없음'}

## 할 일
코드는 고치지 않는다. 완료되지 않은 항목들을 다시 설계해서 반환한다.
- 완료된 항목과 id가 겹치면 안 된다. 같은 일을 이어 가는 항목은 같은 id를 써도 된다(완료 항목 제외).
- 모든 요구사항은 완료 항목 또는 새 항목 중 하나에 연결되어야 한다.
- 실패 원인이 계획(항목 크기, 순서, 검증 명령, 누락된 선행 작업)에 있었는지 따져서 고친다.
- reason: 무엇을 왜 바꿨는지 사용자에게 설명한다.
- 항목 필드 규칙:
${itemRules(t.config)}`;
}

/** 지정 케이스 목록 (분류가 있으면 함께) */
const caseList = (cases) => cases.map((c) => `- ${c.file} › ${c.name}${c.status ? ` — ${CASE_KO[c.status]}${c.why ? `: ${c.why}` : ''}${c.diag ? `\n  위치: ${formatDiag(c.why?.includes(c.diag.message) ? { ...c.diag, message: '' } : c.diag)}` : ''}` : ''}`).join('\n');

/**
 * 테스트 준비 (실패 재현): 승인된 테스트 파일만 써서 지정 케이스가 지금 코드에서 단언 실패로 실패하게 한다.
 * 구현과 같은 세션을 쓴다 (준비한 테스트를 구현 때 기억).
 */
export function prepare(t, item) {
  const reqs = approvedReqs(t).filter((r) => item.reqs.includes(r.id));
  const files = [...new Set([...(item.testFiles || []), ...item.testCases.map((c) => c.file), ...(item.tests || [])])];
  const last = item.lastFailure
    ? `
## 지금 상태 (하네스가 지정 케이스를 실행한 결과)
${item.lastFailure.message}
`
    : '';
  return `## 작업 항목 ${item.id}: ${item.title} — 테스트 준비 (실패 재현)
충족할 요구사항:
${reqs.map((r) => `- ${r.id}: ${r.text}`).join('\n')}
완료 조건: ${item.acceptance}
유형: ${item.kind}
지정 케이스 (파일 › 테스트 이름 전체 경로):
${caseList(item.testCases)}
쓸 수 있는 파일 (이 밖의 변경은 하네스가 되돌리고 실패로 센다): ${files.join(', ')}
${last}
## 할 일: 테스트만 쓴다
구현은 아직 하지 않는다. 위 테스트 파일만 고쳐서, 지정 케이스가 지금 코드에서 **단언 실패**로 실패하게 한다.
- 하네스가 \`node --test --test-name-pattern=...\`로 지정 케이스만 실행해 분류한다: 파일 없음·실행 오류·대상 0건·단언 실패·통과. 단언 실패만 인정한다.
- 케이스 이름은 지정한 전체 경로와 정확히 같아야 한다 (describe/test 이름을 \` > \`로 이은 것).
- 구현 파일·함수가 아직 없으면 정적 import는 파일을 불러오지 못해 실행 오류가 된다. 테스트 안에서 동적 import(\`await import(...).catch(() => ({}))\`) 뒤
  \`assert.equal(typeof m.fn, 'function')\`처럼 단언으로 확인한다. TypeError 같은 예외로 실패하게 두지 않는다.
- 요구된 동작을 확인하는 단언을 쓴다. 이 테스트는 실패가 확인되면 잠기고, 구현 뒤 같은 케이스가 통과해야 항목이 끝난다.
- 동작이 이미 있어서 실패하게 만들 수 없으면 억지로 만들지 말고 needsReplan=true와 replanReason(이미 충족됨)을 반환한다.
${t.config.lint || t.config.lintFix ? `- 테스트 파일도 린트를 통과해야 한다 (린트: ${t.config.lint ? `\`${t.config.lint}\`` : '없음'}${t.config.lintFix ? `, 자동 수정: \`${t.config.lintFix}\` — 하네스가 잠그기 전에 준비한 테스트에 돌리고 실패 재현을 다시 확인한다` : ''}).\n` : ''}needsReplan·blocked 규칙은 구현과 같다. summary에 무엇을 썼는지 쓴다.
${FOLLOWUP_RULE}`;
}

export function implement(t, item) {
  const reqs = approvedReqs(t).filter((r) => item.reqs.includes(r.id));
  const testFiles = item.testFiles || [];
  const allowedTests = [...new Set([...(item.tests || []), ...testFiles])];
  const allowProtected = item.allowProtected || [];
  const fail = item.lastFailure
    ? `
## 직전 시도가 실패했다 (누적 ${item.failures}회)
${item.lastFailure.message}

원인을 고친다. 테스트를 약하게 만들거나 우회해서 통과시키지 않는다.`
    : '';
  // M2 수정 1차: 재계획 승인으로 격리 공간을 검증본 상태로 되돌렸으면, 이어지는 세션에 알린다 (기억과 파일이 다름)
  const reset = item.resetNote ? `\n## 알림\n${item.resetNote}\n` : '';
  // M1b: 실패를 재현한(또는 변경 전 통과를 확인한) 지정 케이스. 케이스 파일은 잠겨 있다.
  const red = item.red?.cases?.length
    ? `
## 지정 케이스 (${item.kind === 'refactor' ? '변경 전 통과 확인됨 — 변경 뒤에도 통과해야 함' : '실패 재현됨 — 구현 뒤 같은 케이스가 통과해야 함'})
${caseList(item.red.cases)}
이 케이스의 테스트 파일(${[...new Set(item.red.cases.map((c) => c.file))].join(', ')})은 잠겨 있다. 고치면 하네스가 재현 때 내용으로 되돌리고 실패로 센다.
`
    : '';
  return `## 작업 항목 ${item.id}: ${item.title}
충족할 요구사항:
${reqs.map((r) => `- ${r.id}: ${r.text}`).join('\n')}
완료 조건: ${item.acceptance}
유형: ${item.kind || '(없음)'}
검증 명령 (하네스가 실행): \`${item.verify}\`
이 항목의 테스트 파일 (완료 때 저장소에 있어야 함${t.config.profile === 'node' ? ', 케이스가 실제로 실행·통과해야 함' : ''}): ${testFiles.length ? testFiles.join(', ') : '없음'}
고쳐도 되는 테스트 파일: ${allowedTests.length ? allowedTests.join(', ') : '없음'}
고쳐도 되는 보호 파일 (사용자가 승인함): ${allowProtected.length ? allowProtected.map((a) => `${a.path} (${a.reason})`).join(', ') : '없음'}
${gateInfo(t.config)}
${red}${fail}${reset}
## 할 일: 구현
이 항목만 구현한다. 다른 항목의 일은 하지 않는다. 검증 명령을 직접 돌려 봐도 된다.
구현하다가 계획 자체가 틀렸다고 판단되면(항목을 나눠야 함, 요구사항과 충돌, 선행 작업 누락 등)
억지로 진행하지 말고 needsReplan=true와 replanReason을 반환한다. 아니면 needsReplan=false, replanReason="".
요구가 서로 모순되거나 지금 환경에서 불가능하면 우회하지 말고 blocked=true와 blockedReason(무엇이 왜 불가능한지)을 반환한다.
하네스가 작업을 멈추고 사용자에게 사유를 보여 준다 (실패로 세지 않는다). 아니면 blocked=false, blockedReason="".
summary에는 무엇을 바꿨는지, changedFiles에는 바꾼 파일을 쓴다.
${FOLLOWUP_RULE}`;
}

export function lintFix(t, item, cmd, output, diags = []) {
  const reqs = approvedReqs(t).filter((r) => item.reqs.includes(r.id));
  const where = diags?.length ? `위치·규칙·해결법 (도구 출력에서 읽음):\n${formatDiags(diags)}\n` : '';
  const recheck = t.config.profile === 'node' ? '\n고친 뒤 하네스가 같은 케이스(항목 재검증)와 전체 테스트·타입 검사(프로젝트 재검증)를 다시 돌린다. 동작이 바뀌면 완료되지 않는다.' : '';
  // 실패 재현 뒤 잠긴 케이스 파일: 린트 때문에만 고칠 수 있고, 하네스가 구현을 뺀 코드에서 실패 재현을 다시 확인한다
  const lockedFiles = item.red?.tree ? [...new Set((item.testCases || []).map((c) => c.file))] : [];
  const locked = lockedFiles.length
    ? `\n잠긴 테스트(실패 재현 뒤 잠긴 케이스 파일: ${lockedFiles.join(', ')})도 린트 오류를 고치기 위해서만 고칠 수 있다. 고치면 하네스가 구현을 뺀 코드에서 같은 케이스를 다시 실행해 ${item.kind === 'feature' || item.kind === 'fix' ? '여전히 단언 실패' : '여전히 통과'}하는지 확인하고, 아니면 잠근 내용으로 되돌리고 실패로 센다. 단언을 바꾸거나 약하게 하지 않는다.`
    : '';
  return `## ${item.id} 린트 실패
이 항목이 충족하는 요구사항 (고치면서 이 동작을 깨지 않는다):
${reqs.map((r) => `- ${r.id}: ${r.text}`).join('\n') || '- 없음'}
명령: \`${cmd}\`
${where}출력:
\`\`\`
${output.slice(-6000)}
\`\`\`

## 할 일
린트 에러의 근본 원인을 고친다. 규칙을 끄거나 예외 표시를 추가하지 않고, 동작은 바꾸지 않는다.${recheck}${locked}
summary에 무엇을 고쳤는지 쓴다.`;
}

const REF_RULE = { req: '승인 요구 ID 전부', code: '코드 경로 하나 이상', test: '테스트 경로 하나 이상' };
const FMT_KO = { md: '마크다운', html: 'HTML' };

/**
 * M4 문서 단계. set: 작업에 저장한 풀린 양식 세트, template: 예전 단일 .md 템플릿 본문(세트면 빈 값),
 * failure: 직전 문서 검사 실패 사유, changed: 이 작업에서 바뀐 파일(작업 시작 대비, 산출 문서 제외)
 */
export function docs(t, set, { template = '', failure = '', changed = [] } = {}) {
  const items = t.items
    .map((i) => (staleItem(t, i) ? itemLine(t, i) : `- ${i.id}: ${i.title} (${liveReqs(t, i.reqs).join(', ')})`))
    .join('\n');
  const files = set.files
    .map((f) => {
      const secs = f.sections.map((s) => `    - ${s.title}${s.guide ? ` — ${s.guide}` : ''}`).join('\n');
      const refs = f.refs.length ? f.refs.map((r) => REF_RULE[r]).join(', ') : '없음';
      return `- \`${f.path}\` (${FMT_KO[f.format] || f.format})${set.legacy ? '' : ' — 하네스가 양식 파일을 이 경로에 놓았다(이미 있던 파일은 그대로). 양식 구조와 제목은 그대로 두고 본문을 채운다.'}
  필수 섹션 (제목 그대로, 본문은 공백 빼고 ${f.minChars}자 이상${f.format === 'html' ? ', h1~h3 제목 요소' : ''}):
${secs}
  필수 참조: ${refs}`;
    })
    .join('\n');
  const code = set.files.some((f) => f.format === 'html') ? '마크다운은 `백틱`, HTML은 <code>' : '`백틱`';
  return `## 문서화 — 양식 ${set.title}
아래 산출 파일만 쓴다. 이미 있으면 갱신한다. 하네스가 파일·섹션·참조를 검사한다.
${files}

## 규칙
- 산출 파일 외에는 고치지 않는다. 다른 파일(코드·테스트·메모 포함)을 고치면 하네스가 되돌리고 문서 검사 실패로 센다.
- 섹션 본문은 실제 내용으로 채운다. 제목만 남기거나 안내 주석만 두면 실패다 (주석은 본문으로 세지 않는다).
- 코드·테스트 경로는 저장소 기준 상대 경로만 ${code}로 감싸 쓴다. 하네스가 저장소에 있는 파일인지 확인한다. 없는 경로·저장소 밖 경로는 실패다.
- 요구 ID는 아래 승인된 요구사항의 ID만 쓴다. 필수 참조가 승인 요구인 파일에는 승인 요구 ID를 모두 적는다.
- 계획이 아니라 실제로 구현된 코드를 읽고, 그 결과를 기준으로 쓴다. 코드는 고치지 않는다.
- 구현이 승인 요구와 다르면 문서는 구현대로 쓰고 mismatches에 {req: 요구 ID, detail: 무엇이 다른지}로 보고한다 (없으면 빈 배열). 하네스가 사용자 판단까지 완료를 보류한다.
${failure ? `\n## 직전 문서 검사 실패\n${failure}\n` : ''}
## 요구사항
${reqList(t)}

## 완료된 작업 항목
${items}

## 이 작업에서 바뀐 파일 (작업 시작 대비)
${changed.map((c) => `- ${c.path} (${c.status})`).join('\n') || '- 없음'}
${template ? `\n## 템플릿\n${template}\n` : ''}
summary에 문서에 무엇을 썼는지 쓴다.`;
}

export function fixErrors(errors) {
  return `

## 직전 계획이 하네스 검사를 통과하지 못했다. 고쳐서 다시 반환한다.
${errors.map((e) => `- ${e}`).join('\n')}`;
}

/**
 * reqsLocked: 요구가 승인된 뒤의 호출. 피드백은 승인된 요구 안에서 반영하고 요구 목록은 바꾸지 않는다
 * (의도 확인 호출만 피드백으로 요구를 다시 정리한다).
 */
export function feedbackBlock(texts, { reqsLocked = true, item = null } = {}) {
  const rule = reqsLocked
    ? '\n요구 목록은 바꾸지 않는다. 피드백은 위 승인된 요구사항 안에서 반영한다. 피드백이 요구를 빼거나 더하거나 바꾸라고 하면 따르지 말고 notes(또는 summary)에 "요구 변경은 화면에서 사용자가 해야 함"이라고 적는다. 요구 변경은 화면에서 사용자가 한다.'
    : '';
  // M3: 특정 항목에 단 의견은 그 항목의 호출에만 따로 붙인다 (작업 전체 피드백과 구분)
  const title = item ? `## 항목 ${item}에 대한 사용자 피드백 (이 항목에서 반드시 반영한다)` : '## 사용자 피드백 (반드시 반영한다)';
  return `

${title}${rule}
${texts.map((x) => `- ${x}`).join('\n')}`;
}

/** M3: 범위 확대 제안 규칙 (구현·테스트 준비) */
const FOLLOWUP_RULE = `이 항목의 범위를 넘는 개선·추가 기능이 필요해 보이면 구현하지 말고 followups에 한 줄씩 적는다(없으면 빈 배열).
하네스는 기록만 하고, 사용자가 채택해 요구·계획을 다시 승인해야 작업 대상이 된다.`;

export function summarize(stage, out) {
  if (!out || typeof out !== 'object') return String(out ?? '');
  if (stage === 'intent') return `요구사항 ${out.reqs?.length ?? 0}개, 질문 ${out.questions?.length ?? 0}개`;
  if (stage === 'intent-revise') return `수정안 요구사항 ${out.reqs?.length ?? 0}개${out.notes ? ` — ${out.notes}` : ''}`;
  if (stage === 'plan' || stage === 'replan') return `항목 ${out.items?.length ?? 0}개${out.reason ? ` — ${out.reason}` : ''}`;
  if (stage === 'prepare') return out.summary || '';
  return out.summary || '';
}
