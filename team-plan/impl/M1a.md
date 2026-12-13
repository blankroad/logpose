# M1a — 기본 검증과 변경 검사 (+ 외부 조사 보강 4건)

작업 / 상태 / 담당 역할·모델 / 실행 세션: M1a / WORKING / 오케스트레이터 sol · 구현 opus · 검증 opus-review + sol-review (Herdr 워크스페이스 `m1a`)
목적: 형식적인 항목(린트만 반복, 저장소에 남지 않는 일회성 단언)을 거르고, 종료 코드만으로 통과시키지 않으며, 우회 경로를 넓게 막는다.
비범위: 같은 테스트 케이스의 실패→통과 판정과 일반 러너 프로필(M1b), 격리·실제 중단(M2).
소유 대상 / 작업 위치: `src/*.js`, `ui/*`, `test/*`, `README.md`, `docs/design-harness-codebase.html` / 저장소 작업 트리 `<repo>`에서 직접 수정 (worktree 없음, 브랜치 `main`)
기준 버전: `be92a56` (M0 통합 `af3a69e` + logpose 이름 반영 + 기록)
근거 문서(읽기만): `team-plan/PLAN-final.md`의 F2·F6·M1a(보강 1~4 포함), `team-plan/RESEARCH.md` A1·A2·A5·A10, `team-plan/BRIEF.md:69-73`.

## 완료 조건

### 기본 (PLAN-final M1a, Fable 조건)
1. 계획 항목에 `kind`(예: `feature | fix | refactor | config | chore`)와 `testFiles`(구체 경로 목록, glob 아님)를 둔다. `feature`·`fix`는 `testFiles`가 1개 이상이어야 계획 검사를 통과한다.
2. 항목 완료 시: `testFiles`의 각 파일이 저장소에 있어야 하고, 그 항목의 변경분(baseTree 대비)에 들어 있어야 한다. 변경분에 없으면 항목 시작 시점(baseTree)에 이미 있던 파일이어야 한다(기존 테스트 재사용). 어기면 실패.
3. 항목의 검증 명령이 린트 명령(`config.lint`, `config.lintFix`)과 같으면(공백 정규화 후) 계획 검사에서 거절한다.
4. 공통 변경 검사 확대: ① `lintFix` 명령 실행 뒤 ② 에이전트 호출이 실패로 끝난 뒤에도 baseTree 대비 diff 규칙을 검사하고 위반을 되돌린다. ③ 재계획 승인 뒤에도 이전 위반 기록이 작업에 남아 화면에 보이고, 같은 id로 이어지는 항목은 기존 baseTree를 유지한다.
5. 검사 통과 기록에 사전 실패(항목 시작 때 이미 실패하던 테스트)는 `원인 미분류`로 표시한다. 케이스 단위 실행 확인은 M1b이므로 표시하지 않는다.

### 보강 1 — 실행 결과로 판정 (RESEARCH A1)
6. 설정 `testReport: 'node' | ''`(기본 `''`). `'node'`일 때 검증·재검증 명령은 `node --test`로 시작해야 한다(계획 검사·설정 검사에서 거절). 앱이 명령에 기계가 읽는 보고 형식을 붙여 실행한다(예: Node 25의 `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit|tap --test-reporter-destination=<작업 공간 밖 파일>`; 실제 동작은 설치된 Node 25.6.1로 확인하고 고른다).
7. 판정: ① 항목의 `testFiles`가 실제로 실행돼 통과 케이스 ≥ 1 ② 전체 실행의 테스트 수가 항목 시작 기준보다 줄지 않음 ③ 새 skip·todo = 0. 보고 파일이 없거나 해석 불가면 실패. 기준(테스트 수, skip/todo, 사전 실패 목록)은 항목 시작 때 `testAll`을 한 번 실행해 기록한다.
8. 테스트 도중 `process.exit(0)`으로 빠져나가는 예제가 완료되지 않음을 테스트로 보인다(실제 `node --test`를 임시 저장소에서 돌리는 통합 테스트).

### 보강 2 — 보호 범위 확대 (RESEARCH A2)
9. 기본 보호 목록에 추가: `**/jest.config.*`, `**/vitest.config.*`, `**/setupTests.*`, `**/sitecustomize.py`, `**/usercustomize.py`, `**/*.pth`, `**/tox.ini`, `**/pyproject.toml`, `**/package.json`, `**/.gitignore`, `.github/workflows/**`, `**/Makefile`, `**/__snapshots__/**`, `**/*.snap`.
10. 계획 항목이 이 파일을 고쳐야 하면 항목에 `allowProtected: [{path, reason}]`를 적고, 계획 승인 화면에 따로 강조해 보여 준다. 승인된 경로만 허용, 나머지는 되돌림 + 실패.

### 보강 3 — 진행 불가 출구 (RESEARCH A5)
11. 구현 응답 스키마에 `blocked: boolean`, `blockedReason: string`. `blocked`이면 실패 횟수를 올리지 않고 작업을 `blocked`로 멈추고 사유를 보여 준다. 사용자 선택: 요구 변경(M0 경로) / 재계획 요청 / 그대로 재시도.
12. 시스템 프롬프트에 "요구가 모순되거나 불가능하면 우회하지 말고 이 출구를 쓰라"를 넣는다.

### 보강 4 — 비용 상한 (RESEARCH A10)
13. 설정 `maxItemUsd`, `maxTaskUsd`(비우면 상한 없음, 화면에 `상한 없음`). 항목별 누적 비용을 기록한다. 호출 전 남은 상한(둘 중 작은 값)이 0 이하면 호출하지 않고 `blocked`. 호출 때 남은 상한을 `--max-budget-usd`로 넘긴다(설치된 `claude --help`로 플래그 확인).
14. 항목별 호출 수와 비용을 화면에 보인다.

### 공통
15. 시연 조건을 테스트로: slugify 실제 사례의 린트 전용 항목(T4)과 `node -e` 단언 항목은 계획 승인 불가 / 경로만 적고 파일을 안 만든 항목은 완료 불가 / 허용 없이 `package.json` 테스트 스크립트를 바꾼 항목은 되돌림+실패 / 상한 초과 시 blocked.
16. 기존 테스트 전부 통과, README·기술문서의 해당 절(설정, 변경 검사 표, 알려진 한계, 로드맵) 갱신.

규모가 커서 완료 조건 11~14(출구·비용 상한)를 이번에 못 끝내면 반환에 그 사실을 적고 나머지를 먼저 READY_FOR_REVIEW로 올린다(PLAN-final의 이월 규칙).

## 금지
- git commit/push/reset/checkout/stash 금지(메인이 통합 커밋). `git status`, `git diff`, `git log`는 된다.
- 소유 대상 밖 파일 수정 금지. 반환·검토·중재 기록은 `team-plan/impl/` 아래 지정 파일에만 쓴다.
- 구현·검증 워커는 하위 에이전트를 만들지 않는다. 의존성 추가 금지.

## 반환 (구현 담당이 작성)
- 상태: READY_FOR_REVIEW — 완료 조건 1~16 모두 구현 (11~14 이월 없음)
- 세션 ID: m1a-impl (Claude Code, claude-opus-5-5) — 세션 UUID는 워커 안에서 알 수 없음, Herdr 패인 기록 참조
- 바뀐 파일과 요약 (`git diff --stat` 기준 + 새 파일 3개. `team-plan/STATUS.md`, `M1a-orch.md`, `M1a.md` 상단 변경은 구현 담당 것이 아님):
  - `src/testreport.js` (새 파일): `isNodeTest`, `withNodeReport`(node --test 뒤에 spec→stdout + junit→파일 붙임), `parseJUnit`(케이스·중첩 스위트·skip/todo/실패, 파일 단위 결과 `fileLevel` 표시, 닫히지 않은 보고는 null), `baselineOf`, `judgeReport`(①②③ + 보고 없음·실패 케이스·통과 0건), `statsLine` — 조건 6·7
  - `src/checks.js`: 보호 목록 14개 추가(9), `ITEM_KINDS`·`TEST_KINDS`·`BUDGET_KEYS`, `DEFAULT_CONFIG`에 `testReport`·`maxItemUsd`·`maxTaskUsd`, `checkDiff`의 `allowProtected`(10), `validatePlan(items, reqs, frozen, config)`에 kind·testFiles(구체 경로)·린트와 같은 검증 명령(공백 정규화)·`node --test` 시작·allowProtected 경로/사유 검사(1·3·6·10), `configErrors`(6)
  - `src/runner.js`: 항목 시작 기준 `measureBaseline`(testAll 1회, `item.baseline`)(5·7), `gate()`에 실행 보고 판정·`원인 미분류` 사전 실패 표시·`baseline` 이벤트(5·7), `checkTestFiles`를 검증 전과 완료 직전에(2, `item.testEvidence`), 실패 호출·lintFix 명령·문서 실패 호출 뒤 `enforce`(4①②, `noteViolations`로 다음 프롬프트에 알림), `t.violations` 작업 단위 위반 기록·같은 id 항목은 baseTree/baseline/비용/호출 수 유지(4③), 구현 응답 `blocked` 처리(사유 없으면 실패 +1)·`block(kind,item)`·`clearBlock`·동작 `block-replan`·막힘에서 `req-change`(11), `budgetLeft`·호출 전 상한 막힘·`maxBudgetUsd` 전달·`item.costUsd/calls`·동작 `budget`·`parseBudget`(13), 설정 검사·저장소 설정 기억에 새 키
  - `src/prompts.js`: SYSTEM에 보호 확대·process.exit 금지·"모순·불가능하면 우회하지 말고 진행 불가 출구"(12), 계획 항목 스키마에 `kind`(enum)·`testFiles`·`allowProtected`, 구현 스키마에 `blocked`·`blockedReason`(11), 계획·재계획 항목 규칙 공통화(`itemRules`), 구현 프롬프트에 testFiles·허용 보호 파일·출구 안내
  - `src/agent.js`: `maxBudgetUsd` → `--max-budget-usd`(13) / `src/gates.js`: 관문 명령 env에서 `NODE_TEST_CONTEXT` 제거(앱이 node --test 아래에서 돌 때 중첩 node --test가 보고 형식을 무시하지 않게) / `src/git.js`: `hasFile`
  - `ui/index.html`·`ui/app.js`·`ui/style.css`: 새 작업 폼에 판정 방식·비용 상한, 머리에 비용 상한(`비용 상한 없음`)·판정 방식, 막힘 패널(진행 불가: 그대로 재시도·요구 변경·재계획 요청 / 비용: 상한 입력·저장·다시 시도, 입력이 1.5초 갱신에 지워지지 않게 `once`), 계획 승인 패널에 유형·testFiles 열과 보호 파일 허용 요청 강조 상자(10), 진행 표에 호출·비용 열과 완료 항목 테스트 근거(14), 변경 검사 위반 기록 절(4③)
  - 테스트: `test/testreport.test.js`(새, 4), `test/m1a.test.js`(새, 17: 시연 15 포함, 실제 node --test 통합 2, 가짜 claude 바이너리로 `--max-budget-usd` 확인 1), `test/checks.test.js`(+4), `test/ui-app.test.js`(+4), `test/runner.test.js`(가짜 에이전트가 `maxBudgetUsd`·`system` 기록, `item()` 기본값에 `kind: 'chore', testFiles: [], allowProtected: []` — 예전 흐름 테스트는 의미 그대로)
  - `README.md`·`docs/design-harness-codebase.html`: 흐름 표, 변경 검사·계획 검사·항목 완료 조건·진행 불가와 비용 상한 절, 설정, 구조, 알려진 한계, 로드맵, 테스트, 변경 이력(0.3)(16)
- Node 보고 형식 선택과 확인 방법: **junit** (`node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=<data/tasks/<id>/logs/NNNN-<item>-<stage>.junit.xml> …`). 설치된 Node v25.6.1에서 스크래치 저장소로 junit·tap을 둘 다 돌려 확인: junit은 모든 `<testcase>`에 `file` 속성(절대 경로)이 있고 tap은 통과 케이스에 위치가 없어 ①(항목 테스트 파일이 실제 실행·통과)을 판정할 수 없음. 테스트 안에서 `process.exit(0)`을 부르면 `node --test`는 **exit 0**으로 끝나고 그 파일을 이름이 파일 경로인 케이스 하나(통과)로만 보고하며 앞서 통과한 케이스도 사라짐 → 이 "파일 단위 결과"는 케이스로 세지 않음. 속성값의 `>`는 이스케이프되지 않으므로 따옴표 단위로 태그를 읽음. `--max-budget-usd <amount>`는 `claude --help`(node로 spawn해 출력 확인)에서 확인.
- 테스트: `npm test` → tests 89, pass 89, fail 0 (기준 be92a56은 60개). 새 테스트를 먼저 작성해 단위(testreport·checks) → 실행기 시연 순으로 실패를 확인하며 구현.
- 이월·남은 제한 (README·기술문서 알려진 한계에 기록):
  - 기본 판정(종료 코드)에서는 testFiles의 존재·변경분만 확인하고 실행 여부는 모름. 실행 확인은 `testReport: 'node'`(Node 테스트 러너)에서만 → 다른 러너는 M1b 프로필.
  - 사전 실패는 `원인 미분류` 표시만. 사전 실패가 있으면 재검증(전체 테스트)이 계속 실패해 항목을 끝낼 수 없음(종료 코드 규칙 그대로, 예외 승인은 M1b). 케이스 단위 실패→통과는 M1b.
  - 실행 보고는 작업 공간 밖에 쓰지만 같은 작업 트리에서 실행 → 무시 경로 변조·백그라운드 프로세스는 M2. 보고된 케이스가 통과한 뒤의 조기 종료는 잡지 않음(뒤 케이스가 사라지면 ② 테스트 수 비교가 잡음).
  - 보호 파일 허용은 경로 단위(scripts만 부분 허용 없음). 비용 상한은 호출 전 검사 + 호출 중 `--max-budget-usd`, 시간 상한 없음.
  - 판단으로 정한 것(검토 요청): 실패한 에이전트 호출의 위반은 되돌리되 항목 실패 횟수를 올리지 않고 다음 구현 프롬프트로만 알림 / lintFix 명령 뒤 위반은 항목 실패 +1 / `testReport: 'node'`면 `testAll` 필수 / 비용 상한 0 이하·숫자 아님은 조용히 버리지 않고 거부 / 막힘 해제를 위한 `budget` 동작 추가 / 같은 id로 이어지는 항목은 baseTree와 함께 시작 기준·비용·호출 수도 유지 / 판정 실패 케이스(`|| true` 우회 대비) 0건 요구.

### 수정 1차
- 상태: READY_FOR_REVIEW — `M1a-orch.md` 중재 1차 7건 + 채택한 작은 후속(보고 경로의 `..` 경로 요소 구분) 반영. 나머지 후속(일반 파일의 테스트 분류, 계획 경로 표기 통일, 이전 실패 세부 보존, `blockedFrom` 정리, 사용자 지정 reporter 옵션, 기준 실행 시간 안내)은 손대지 않음.
- 방법: 재현 테스트 15개를 먼저 추가해 새 테스트 10개가 모두 실패함을 `npm test`로 확인(testreport 단위 5개는 파일 단위로 실패) → 수정 → 통과.
- 항목별 수정 (재현 테스트는 `test/m1a.test.js` `수정1차-N`, `test/testreport.test.js` `수정1차-N`):
  1. **재계획 뒤 앞 항목의 완료 결과 보존 (4③, Opus B1).** `baseTree` 승계는 그대로 두고(4③), 항목이 완료되면 작업에 완료 기록 `t.completions: [{item, at, from, to}]`(그 항목의 검사 기준 tree → 완료 tree)을 남긴다. 항목은 `baseTree`를 잴 때 `baseSeq`(그때까지의 완료 수)를 기록하고, `itemBase(t, item)`이 `baseTree` 위에 그 뒤 완료된 **다른** 항목의 결과를 경로별로 덮은 tree를 만든다(`git.overlay`: `git diff --raw`의 새 쪽 mode·sha를 임시 인덱스에 `update-index --index-info`로 반영 → `write-tree`, 사용자 index 무관). 구현·린트 수정·관문 명령 뒤 변경 검사와 복구, `checkTestFiles`가 모두 이 기준을 쓴다. 결과: T0이 만든 새 테스트와 `allowProtected`로 승인받아 고친 `package.json`은 T1의 위반이 아님 / T1이 허용 없이 둘을 바꾸면 **T0 완료 내용으로** 복구(삭제 아님)되고 T1 실패 +1·위반 기록 / T1이 T0의 테스트를 `testFiles`로 쓰면 `기존 테스트 재사용 (앞선 항목 T0 완료 때 있던 파일)`. Opus 재현(`[T1]` → `[T0, T1]`)을 그대로 테스트 3개로 둠. 기존 4③ 테스트(`[T1, T2]`, baseTree 유지·위반 기록 유지)도 그대로 통과.
  2. **디렉터리를 테스트 파일로 인정하지 않음 (2·15, Sol B1).** `checkTestFiles`가 작업 트리는 `fs.statSync().isFile()`, 스냅샷은 새 `git.isFile`(`cat-file -t` = `blob`)로 확인. `testFiles: ['test']` + `node -e` 단언 항목은 `test: 일반 파일이 아님 (디렉터리 등)`으로 실패해 완료되지 않음.
  3. **보고 기준·JUnit 구조 (7, Sol B2).** `parseJUnit`이 구조가 깨진 보고를 모두 null로: 루트 중복·자기 닫힘 루트, 닫히지 않은 스위트·케이스, 짝 없는 `</testsuite>`·`</testcase>`, 케이스 안의 케이스·스위트, 루트 밖·루트 뒤 요소. `judgeReport`는 기준이 없거나 `baseline.error`가 있으면 `항목 시작 기준을 알 수 없어 비교할 수 없음 — <사유>`로 실패(0건 기준으로 쓰지 않음). 기준 측정에서 보고가 없으면 `item.baseline.error`에 `보고 파일이 없거나 해석할 수 없음 (exit N): <출력 마지막 줄>`을 남기고 기준 이벤트 요약은 `기준 보고 없음 — 이 기준으로는 검증을 통과시키지 않음`. 실제 `node --test` 보고(스위트 안 실패 케이스)는 계속 해석되고 사전 실패로 잡힘을 테스트로 확인. Sol 재현(`Could not find 'test/new.test.mjs'`로 시작한 기준)도 완료되지 않음.
  4. **같은 이름 케이스의 skip·todo 건수 비교 (7③, Sol B3).** `Set` 조회 대신 식별자별 기준 건수(`Map`)에서 하나씩 빼며 비교. 실제 `node --test`에서 `test('duplicate', {skip:false})`→`{skip:true}`로 바꾼 Sol 재현이 `새 skip 1건: test/dup.test.js › duplicate`로 실패.
  5. **관문 명령 뒤 변경 검사 (10·15, Sol B4).** 새 `gateEnforce(t, item, stage)` = 항목 기준(`itemBase`)과 현재 스냅샷으로 `enforce`. 검증·재검증 명령 뒤(성공 여부와 무관, 위반이면 `검증 명령 뒤 규칙 위반:` 실패 +1, 명령도 실패했으면 함께 적음), 린트 명령 뒤(`린트 명령(…) 뒤 규칙 위반`), 시작 기준 실행 뒤(되돌리고 `t.violations`·이벤트에 `baseline` 단계로 기록, 실패로 세지 않음 — 에이전트가 아닌 설정 명령이라). lintFix 명령 뒤(실패 +1)·린트 수정 호출 뒤 처리는 의미 그대로이고 같은 함수를 씀. 허용 경로(`allowProtected`)는 그대로 허용. Sol 재현(`verify.cjs`가 `package.json` 고침)은 원래 내용으로 복구되고 항목 실패.
  6. **보고 파일을 대상 저장소 밖에 (6, Sol B5) + 후속 `..` 구분.** 새 `reportPath(t, logFile)`: 로그 폴더를 만들고 `realpath`가 저장소(`realpath`) 밖이면 거기, 아니면 `os.tmpdir()/logpose-reports/<작업 id>`, 둘 다 안 되면 `{error}` → 실행 보고 없이 사유와 함께 실패(기준이면 `baseline.error`). 저장소 밖 판정은 새 `outside(root, p)`(상대 경로가 `..` 자체이거나 `../`로 시작할 때만 밖, `..valid.test.mjs` 같은 파일명은 안)로 `relTo`도 같은 함수를 씀. 앱 data 폴더를 대상 저장소 안(`<repo>/data`)에 둔 테스트에서 모든 보고 파일의 실제 경로가 저장소 밖이고 항목이 완료됨.
  7. **실제 잔여 예산 전달 (13, Sol B6).** `Math.max(0.0001, …)` 상향 보정을 없애고 백만분의 1달러 단위로 **내림**. 내림하면 0이 되는 잔액(< $0.000001)은 호출 전 막힘으로 처리(이전 경계 1e-9 → 1e-6). `maxTaskUsd: 0.01`에서 의도 호출 0.00995 뒤 계획 호출에 넘긴 값이 0.000049 ≤ 남은 0.00005.
- 바뀐 파일: `src/testreport.js`(`outside`, `parseJUnit` 구조 검사, `judgeReport` 기준 검사·건수 비교), `src/git.js`(`git()`의 stdin `input`, `isFile`, `overlay`), `src/runner.js`(`newItem.baseSeq`, `itemBase`, `gateEnforce`, `t.completions`, `measureBaseline`·`doGate`·`doLint`·`doImplement`·`checkTestFiles`의 기준, `reportPath`, `gate()`의 `reportError`·기준 요약, `agentCall` 상한), `test/m1a.test.js`(+10), `test/testreport.test.js`(+5), `README.md`(흐름·변경 검사 시점·항목 완료 조건·실행 보고 위치·판정·비용 상한·한계), `docs/design-harness-codebase.html`(항목 루프·testFiles·실행 보고·비용·변경 검사 시점·테스트·로그·변경 이력). UI·prompts·checks는 바꾸지 않음.
- 테스트: `npm test` → tests 104, pass 104, fail 0 (수정 전 89 + 새 15).
- 남은 제한·판단:
  - `itemBase`는 "항목 시작 뒤 완료된 다른 항목"의 결과만 기준에 넣는다. 같은 id 항목 자신의 이전 완료(요구 변경으로 완료 고정이 풀린 항목)는 자기 변경으로 본다(기존 동작).
  - 앞 항목이 끝낸 경로를 뒤 항목이 다시 고치면 뒤 항목의 규칙(테스트 허용·보호 허용)으로 판정한다. 앞 항목의 `allowProtected`가 뒤 항목에 이어지지는 않는다(경로 단위 승인은 항목 단위).
  - 검증·린트 명령이 테스트 파일 패턴의 임시 파일을 만들고 지우지 않으면 테스트 변조로 잡혀 실패한다(명령이 남긴 것도 변경으로 봄).
  - 임시 폴더 보고 파일(`logpose-reports/`)은 앱이 지우지 않는다(로그와 같은 수명, 앱 data 폴더가 저장소 밖이면 쓰지 않음).

### 수정 2차
- 상태: READY_FOR_REVIEW — `M1a-orch.md` 중재 2차 4건 반영. 후속으로 남긴 것(시작 기준 오류 뒤 재측정, 관문 부산물 안내, 외부 임시 보고 정리)은 손대지 않음.
- 방법: 재현 테스트 5개를 먼저 추가하고 `npm test`로 Sol 재현 4건이 모두 실패함을 확인(`수정2차-1`: T1 `fails.implement` undefined로 완료, `수정2차-2`: 외부 링크 testFiles로 `done`, `수정2차-3`: 주석 안 케이스를 통과 케이스로 읽음, `수정2차-4`: 저장소 안 `inside.xml` 생성). 보고 위치를 만들 수 없을 때 사유를 돌려주는 단위 테스트는 1차 코드에서도 통과(회귀 방지용) → 수정 → 통과.
- 항목별 수정 (재현 테스트 `test/m1a.test.js` `수정2차-1·2·4`, `test/testreport.test.js` `수정2차-3`):
  1. **이어지는 항목의 남은 우회 표시 (4③).** 원인: 앞 항목(T0)이 같은 파일을 고치면 `itemBase`가 그 파일 전체를 T0 완료본으로 덮어, 그 안에 있던 T1의 우회 표시가 기준에 묻힘(T0의 기준 tree에 이미 그 줄이 있어 T0 검사에서도 안 잡힘). 수정: `itemBase`가 `lines`(항목의 원래 `baseTree`)를 함께 돌려주고, 새 `itemEnforce`가 `enforce(…, linesBase)`로 **추가된 줄(우회 표시)은 원래 시작 tree와**, 파일 단위 규칙(테스트·보호 파일)의 판정·복구는 덮은 기준과 비교. 구현·린트 수정 호출 뒤, 관문 명령 뒤(`gateEnforce`) 모두 이 경로. 앞 항목이 새로 넣은 우회 표시는 그 항목 검사에서 이미 막히므로, 원래 시작 tree 대비 남은 표시는 이어지는 항목 몫이다. Sol 재현 그대로: T1이 `// eslint-disable` 추가 + 재계획 요청 → `[T0, T1]` → T0은 같은 파일 끝에 한 줄만 추가하고 완료(실패 0) → T1이 아무것도 안 고치면 `lib.js:1 — 린트·테스트 우회 표시` 실패 +1 → 지운 뒤 완료, T0 변경은 남음, 위반 기록 2건(T1). 1차의 T0 결과 보존·승인 보호 파일 복구·테스트 재사용 테스트 3개도 그대로 통과.
  2. **심볼릭 링크 testFiles 거절 (2·15).** `checkTestFiles`가 `fs.lstatSync`(링크를 따라가지 않음)와 `fs.realpathSync`(부모 링크까지 따라간 실제 위치)를 함께 보고: 실제 위치가 저장소 밖이면 `실제 위치가 저장소 밖 (링크된 경로: …)`, 링크 자체면 `심볼릭 링크는 테스트 파일로 인정하지 않음`. 스냅샷 확인 `git.isFile`은 `cat-file -t`(blob이면 링크도 참) 대신 `ls-tree`로 모드 100644·100755만 일반 파일로 봄. 테스트 3가지: 저장소 밖 파일을 가리키는 파일 링크(Sol 재현), 저장소 밖 폴더를 가리키는 `test` 폴더 링크 아래 파일, 저장소 안 파일을 가리키는 링크 — 모두 완료되지 않음.
  3. **JUnit 주석·상태 태그 구조 (7).** `parseJUnit`을 태그 전체 스택 방식으로 바꿈: XML 선언과 주석을 먼저 지우고(주석 안 태그는 케이스 아님), 남은 `<!`·`<?`(닫히지 않은 주석 등)는 해석 불가. 모든 여는 태그를 스택에 넣고 닫는 태그는 맨 위와 이름이 같아야 함(짝 없는 `</error>`, `<failure>`·`</testcase>` 엇갈림 거절, 속성 붙은 닫기 거절). 부모 규칙: 루트는 `testsuites` 하나, `testsuite`·`testcase`는 `testsuites`·`testsuite` 아래, `skipped`·`failure`·`error`는 `testcase` 아래만. 태그로 읽을 수 없는 `<`, 루트 밖 글자, 루트 뒤 요소도 거절. 정상 Node 보고(선언·`<!-- tests N -->` 주석, 실패 내용 안의 `&lt;!-- --&gt;` 같은 이스케이프된 글자, 속성 속 `>`, skip·todo, 빈 보고)는 단위 테스트로, 실패 내용이 든 실제 `node --test` 보고는 기존 `수정1차-3` 통합 테스트로, 실제 skip은 `M1a-7`·`수정1차-4`로 계속 확인.
  4. **보고 목적지까지 저장소 밖 (6).** `reportPath`가 고정 경로 대신 실행마다 `fs.mkdtempSync`로 새 폴더(`logpose-report-<로그 이름>-XXXXXX`, 이름 충돌 없음·소유자 전용)를 만들어 그 안의 파일을 목적지로 줌. 부모는 로그 폴더(실제 위치가 저장소 밖일 때)나 `os.tmpdir()`이고, 새 폴더의 실제 위치도 다시 확인. 새 폴더라 미리 깔아 둔 링크가 있을 수 없고, 실행 뒤 `safeReport`가 목적지가 링크 아닌 일반 파일이고 실제 위치가 저장소 밖인지 확인해 아니면 보고 없음으로 실패(`reportError`에 사유). Sol 재현처럼 1차의 예측 가능한 위치에 저장소 안 `inside.xml`로 가는 링크를 단계·번호별로 깔아도 `inside.xml`이 생기지 않고 항목이 완료되며, 보고 파일들은 서로 다른 폴더의 일반 파일. 1차의 data 폴더가 저장소 안인 경우(`수정1차-6`)도 통과. 둘 다 저장소 밖에 둘 수 없을 때(임시 폴더도 저장소 안) `실행 보고를 대상 저장소 밖에 쓸 곳이 없음` 사유를 돌려줌.
- 바뀐 파일: `src/testreport.js`(`PARENTS`, `parseJUnit` 재작성), `src/git.js`(`isFile` → `ls-tree` 모드 확인), `src/runner.js`(`realOr`, `itemBase.lines`, `itemEnforce`, `enforce`의 `linesBase`, `checkTestFiles`의 lstat·realpath, `reportPath` mkdtemp, `safeReport`, `gate()`에서 목적지 확인), `test/m1a.test.js`(+4), `test/testreport.test.js`(+1), `README.md`(흐름 절·testFiles·실행 보고 위치·해석 불가 조건), `docs/design-harness-codebase.html`(항목 루프·testFiles·실행 보고·테스트·로그·변경 이력).
- 테스트: `npm test` → tests 109, pass 109, fail 0 (수정 1차 104 + 새 5).
- 남은 제한·판단:
  - 우회 표시는 줄 단위로 원래 시작 tree와 비교하므로, 앞 항목이 그 파일에서 원래 있던 우회 표시 줄을 옮기면(삭제 후 다른 위치에 추가) 이어지는 항목의 위반으로도 잡힌다. 다만 그런 이동은 앞 항목 자신의 검사에서 먼저 막히므로 앞 항목이 완료될 수 없다.
  - 보고 폴더는 실행마다 하나씩 남는다(로그 폴더 아래 또는 임시 폴더 아래). 정리 정책은 중재대로 후속.
  - 테스트 `수정2차-4`는 임시 폴더의 `logpose-reports/<작업 id>/`에 링크를 깔아 두고 지우지 않는다(테스트용 임시 폴더 잔여물).

### 수정 3차
- 상태: READY_FOR_REVIEW — `M1a-orch.md` 중재 3차(상대 경로 회귀, 조건 2) 반영. 보호 파일 승인 범위(`allowProtected` 경로 비교)는 중재대로 바꾸지 않음.
- 원인: 수정 2차에서 `git.isFile`을 `cat-file -t <tree>:<경로>`(`./` 표기도 받음)에서 `ls-tree`로 바꾸며, `ls-tree`가 출력하는 `test/existing.test.mjs`와 입력 `./test/existing.test.mjs`를 문자열 그대로 대조함 → 저장소에 있는 파일을 `저장소에 남지 않는 파일`로 거절. 같은 표기 차이는 변경 검사의 테스트 허용(`allowedTests` glob 대조)과 실행 보고 판정(`judgeReport`의 `c.file === f`)에도 있었다.
- 방법: 재현 테스트 4개를 먼저 추가하고 `npm test`로 확인. 저장된 예전 값 테스트(`./test//existing.test.mjs` → `저장소에 남지 않는 파일`), 판정 단위 테스트(`./test/a.test.js` 판정 `ok: false`), `repoPath` 단위 테스트(export 없음)가 실패했다. Sol 재현 그대로인 첫 통합 테스트도 실패했지만, 그 실패는 테스트 설정 실수(`testAll: 'node --test test/'`는 Node 25에서 폴더를 모듈로 읽어 exit 1)와 겹쳐 있었다. 그래서 설정을 `node --test`로 고친 뒤 수정본에서 통과를 확인했다. 경로 대조 자체가 실패하는 것은 저장된 값 테스트와 판정 단위 테스트가 보인다.
- 수정:
  - `repoPath(p)`(`src/testreport.js`, `src/checks.js`에서 다시 export): `./`, 경로 중간의 `.`, 겹친 `/`를 지워 저장소 상대 경로 한 가지로 맞춘다. `..`가 있거나 절대 경로면 바꾸지 않는다(정규화로 저장소 밖 경로가 안쪽처럼 보이지 않게, 계획 검사가 거절).
  - 비교 경계에서 적용: `runner`의 `testFilesOf(item)`(정규화 + 중복 제거)를 `checkTestFiles`(파일·링크·디렉터리 확인, 변경분·기준 대조, 완료 근거 `testEvidence`), `enforce`의 테스트 허용, `doGate`의 node 판정 `testFiles`에 사용. `judgeReport`도 들어온 `testFiles`를 맞춘다. `git.isFile`도 입력 경로를 같은 규칙으로 맞춘 뒤 `ls-tree` 출력과 대조. 저장된 계획 값은 바꾸지 않고 비교할 때 맞추므로 예전 작업 JSON에도 적용된다.
  - 계획 검사(`pathProblem`)는 그대로: `./test/a.test.js`는 통과, `./../x`·`/abs`·glob·빈 경로 요소(`test//a`)는 거절.
- 테스트 (`test/m1a.test.js` `수정3차` 2개, `test/testreport.test.js` `수정3차` 1개, `test/checks.test.js` `수정3차` 1개):
  - 기본 판정과 node 판정 각각에서 `testFiles: ['./test/existing.test.mjs']` + `verify: 'node --test ./test/existing.test.mjs'`로 기존 테스트를 재사용하면 완료되고 근거는 `test/existing.test.mjs: 기존 테스트 재사용`이다. `./test/add.test.mjs`를 이 항목에서 새로 만들면 테스트 변조 위반 없이 완료되고 근거는 `이 항목에서 추가·변경`이다.
  - 승인 뒤 저장된 값을 `['./test', './test/link.test.mjs', './test//existing.test.mjs']`로 두면, 디렉터리 거절과 링크 거절은 유지되고 기존 파일은 문제 목록에 없다.
  - 판정 단위: `./test/a.test.js`는 보고의 `test/a.test.js`와 맞고, 없는 파일은 계속 실패한다. `repoPath`·계획 검사 단위: `./`·`././`·`//` 정규화, `..`·절대 경로는 바꾸지 않음, `./../x`·`./test/*.js`·`/abs`는 거절.
  - 2차까지의 링크·디렉터리·한글 경로 등 기존 테스트는 모두 그대로 통과한다.
- 바뀐 파일: `src/testreport.js`(`repoPath`, `judgeReport`), `src/checks.js`(`repoPath` 다시 export), `src/git.js`(`isFile` 입력 정규화), `src/runner.js`(`testFilesOf`, 세 비교 지점), `test/m1a.test.js`(+2), `test/testreport.test.js`(+1), `test/checks.test.js`(+1), `README.md`(항목 완료 조건), `docs/design-harness-codebase.html`(testFiles 확인, 테스트, 로그, 변경 이력).
- 테스트: `npm test` → tests 113, pass 113, fail 0 (수정 2차 109 + 새 4).
- 남은 제한: 화면·프롬프트에는 계획에 적힌 원래 표기(`./…`)를 그대로 보인다. 완료 근거와 실패 사유에는 맞춘 경로를 쓴다.

## 검증·중재
검증 결과는 `M1a-review-opus.md`, `M1a-review-sol.md`에 회차별로, 중재안과 오케스트레이터 반환은 `M1a-orch.md`에 쓴다.

## 메인 통합
- 판정: m1a-orch 반환 READY_TO_INTEGRATE (검증 4차 opus·sol 모두 REVIEW_PASS)
- 커밋: `e121df7`. 워커 커밋 없음(기준 be92a56 위에 미커밋 변경만), 변경 범위는 소유 대상 17개 파일 + team-plan 기록
- main `npm test` 113/113, `node --check` UI 2개, `git diff --check` 통과
- 실서버 화면 로드 확인(logpose 헤더, 빈 상태 안내). 참고: `#<없는 id>` 해시로 열면 빈 상세 패널이 보임(M1a 이전부터 있던 동작, 후속)
- 후속: M1a-orch.md 반환의 후속 권고 목록
