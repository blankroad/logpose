# M1b 검증 — Opus (m1b-review-opus)

검증 대상: `git diff d49862a` (main 작업 트리) + 새 파일(`src/diag.js`, `test/m1b-units.test.js`, `test/m1b.test.js`, `team-plan/impl/M1b-orch.md`).
기준: `team-plan/impl/M1b.md` 완료 조건 1–9, `team-plan/impl/M1b-orch.md` 흐름 4의 통합 차단 기준 (a)–(d). 상대 검증 파일은 보지 않았다.

## 1차

**판정: CHANGES_REQUESTED** (차단 1건, 후속 10건)

### 테스트
- 명령: `npm test` (= `node --test test/*.test.js`), macOS, 이 저장소 main 작업 트리, 2026-12-14
- 결과: **tests 205 · pass 205 · fail 0** · cancelled 0 · skipped 0 · todo 0 · duration 약 113초 · exit 0
- 따로 돌린 재현 시험: scratchpad의 `lintlock.test.mjs`, `autofix.test.mjs` (저장소 밖, 저장소 코드는 import만 함). 아래 차단 1의 재현 결과다.

### 완료 조건 대조
| # | 판정 | 근거 |
|---|---|---|
| 1 Node 프로필 | 충족 | `checks.js` `configErrors(config, waivers)`·`PROFILES`·`upgradeConfig`, `runner.create`의 `approveProfile` 필수, `store.js` 로드·`repoConfig`에서 변환. UI 프로필 선택·승인 체크. 시험 `M1b-6·1`, `M1b-1` ×2 |
| 2 실행 인수 구성 | 충족 | `testreport.js` `namePattern`(단계별 이스케이프, `^…$`)·`caseCommand`·`testFlags`. 실제 `node --test`로 특수 문자·접두 이름·중첩 describe 정확 일치 확인(`m1b-units` M1b-2) |
| 3 결과 분류 | 충족 | `classifyCases`·`resolveProbe`(확인 실행으로 대상 0건과 조기 종료를 구분)·`isAssertion`. 실제 실행으로 다섯 분류 확인. 단언 실패만 `red` 통과 |
| 4 실패→통과 | 충족 (차단 1의 회귀 있음) | `doRed`(start/prepare)·`doPrepare`(같은 세션 `resume: item.sessionId`, `onlyPaths=prepPaths`)·`enforceLock`·`doVerifyCases`·`evidenceOf`·`evidenceTally`. refactor·satisfied·config 근거와 유형별 집계 시험 있음 |
| 5 린트 회귀 | 충족 | `doReverify` = 항목 재검증(같은 케이스) + 프로젝트 재검증(전체·타입 검사). slugify 시험 2건(같은 케이스, 다른 모듈) |
| 6 기본 차단·검증 제한 | 충족 | `baselineOk`(`prefail`/`baseline` 막힘), `prefail-waive`(사유 필수, `t.limits`·승인 기록), `judgeReport allowFail`, `limitText`. node 프로필은 `원인 미분류` 대신 케이스 단위 분류 |
| 7 오류 안내 | 충족 | `diag.js`, 실패 메시지·`lastFailure.cases/diags` → 구현·린트 수정·준비 프롬프트, UI `diagList`(진행표·이벤트) |
| 8 M1a 후속 | 충족 | 시작 기준 재측정(막힘 → 다시 시도 = `baseline=null`), reporter 충돌 거절(설정·계획·`withNodeReport`), `history`에 6000자와 케이스·진단 보존 |
| 9 기존 테스트·문서 | 충족 | 205/205. README·설계 문서에 설정·프로필, 판정 표, 알려진 한계, 로드맵, 변경 이력이 있다. node 작업은 제한이 없으면 `verifyLimit: null` |

### 차단

**차단 1 — 유형 (b) 정상 사용 흐름 회귀. 관련 완료 조건 4·5: 실패 재현 뒤 케이스 파일 잠금 때문에, 준비한 테스트 파일의 린트·형식 문제를 누구도 고칠 수 없어 항목이 끝나지 않는다.**

- 원인: `enforceLock`(`src/runner.js` `itemEnforce` → `gateEnforce`)이 린트 자동 수정 명령(`doLint`의 `c.lintFix` 관문)과 린트 수정 호출(`lint-fix`)에도 적용된다. 그래서 잠긴 케이스 파일의 변경은 모두 `red.tree`로 되돌리고 위반으로 센다. 구현 호출도 그 파일을 고칠 수 없다. M1b 전에는 `item.tests`/`testFiles`에 든 테스트 파일이면 린트 수정·자동 수정이 고칠 수 있었다.
- 정상 흐름인 이유:
  - node 프로필은 린트가 필수다. `eslint .`, `ruff check .`, prettier·`eslint --fix`·`ruff format` 같은 일반 설정은 테스트 폴더도 검사하거나 고친다.
  - 준비 호출 프롬프트(`P.prepare`)에는 린트 명령이나 형식 요구가 없다.
  - README도 자동 수정 명령을 권한다. 그래서 에이전트가 준비한 테스트에 린트·형식 문제가 있는 일은 흔하다.
- 재현 1 (린트 수정 호출):
  1. 저장소에 `lint.cjs`를 둔다: 루트와 `test/`의 `.js`에서 `var `가 있으면 exit 1.
  2. 설정은 `{profile:'node', testAll:'node --test', lint:'node lint.cjs', testDir:'test/'}`, `approveProfile: true`.
  3. 계획은 feature 항목 하나: `testCases: [{file:'test/slugify.test.js', name:'slugify > lowercases and joins words'}]`.
  4. 가짜 에이전트 응답:
     - `prepare`: `var m = await import('../slugify.js').catch(() => ({}))`를 쓰는 단언 실패 테스트를 만든다.
     - `implement`: 올바른 `slugify.js`를 쓴다.
     - `lint-fix`: 테스트의 `var`를 `const`로 고친다.
  5. 결과: `fails {"lint":3}`, 호출 순서 `prepare, implement, lint-fix, implement, lint-fix, implement, lint-fix, replan`, phase `plan_review`. 재계획 사유는 "린트 수정 중 규칙 위반: test/slugify.test.js — 실패 재현 뒤 잠긴 테스트(케이스 파일)를 고침 → 재현 때 내용으로 되돌림"이다.
- 재현 2 (사용자가 승인한 자동 수정 명령, 결정적): 재현 1과 같고, 설정에 `lintFix: 'node fix.cjs'`(테스트 포함 `var `→`const ` 치환)만 더한다. 결과는 `fails {"lint":3}`, 호출 순서 `prepare, implement, implement, implement, replan`이고, 매번 "린트 자동 수정 명령(`node fix.cjs`) 뒤 규칙 위반: test/slugify.test.js — … 잠긴 테스트 …"가 남는다. 자동 수정 명령이 테스트 파일을 건드리는 한 매번 같은 결과다. 구현 호출 3번은 비용만 쓰고 쓸모가 없다. 같은 id로 재계획해도 준비 호출은 린트 정보를 받지 못해 같은 결과가 날 수 있다.
- 수정 방향 (택일·조합은 중재에 맡김, 잠금의 목적은 유지한다):
  - (권장) 실패 재현 단계에서 준비가 끝나면, 잠그기 전에 `lintFix`(있으면)를 돌린다. 그 뒤 같은 케이스가 여전히 단언 실패인지 다시 확인하고 그 tree로 잠근다.
  - 준비 프롬프트에 린트·자동 수정 명령과 "테스트 파일도 린트를 통과해야 함"을 넣는다.
  - 린트 단계 진단이 잠긴 케이스 파일을 가리키면 구현으로 돌리지 않는다. 대신 실패 재현(테스트 준비)으로 진단과 함께 돌린다.
  - `lintFix` 프롬프트에 잠긴 파일을 알린다.
  - 재현 시험은 위 두 절차를 그대로 쓰면 된다.

### 후속 (차단 아님, 근거 포함)
1. **공백으로 값을 띄운 옵션.** 테스트 명령의 `--import tsx`처럼 띄어 쓴 옵션 값은 `testFlags`가 경로로 보고 뺀다. 그러면 `caseCommand`가 `node --test '--import' '--test-name-pattern=…' …`를 만들고, 모든 케이스가 실행 오류가 되어 항목이 실패 재현을 통과하지 못한다. 알려진 한계로 문서화돼 있지만 `configErrors`가 거르지 않는다. 생성 때 "값이 있는 옵션은 `=`로" 오류를 내는 것을 권한다.
2. **재계획 뒤 시작 기준의 대상 표시.** 같은 id로 재계획하면 `newItem`이 `baseline`을 이어받는다. 그런데 `baseline.failedCases[].target`은 이전 `testCases` 기준이라, 바뀐 대상에 맞지 않게 기존 실패 판단이 빗나갈 수 있다. 다만 프로젝트 재검증(`allowFail` 없음)이 실패로 잡으므로 잘못된 성공은 아니다. `prefails`에서 `target`을 지금 `testCases`로 다시 계산하는 것을 권한다.
3. **satisfied 항목의 실패 경로.** satisfied 항목이 린트·재검증에서 실패하면 `fail()` 기본값(`to: 'implement'`)으로 구현 단계에 간다. 이때 구현 프롬프트는 "실패 재현됨 — 구현 뒤 같은 케이스가 통과해야 함"이라고 안내해 상황과 맞지 않는다.
4. **실행 경로와 테스트 명령 범위.** `testDir`가 테스트 명령(`testAll`)의 실행 범위와 맞는지 확인하지 않는다. 예를 들어 `testAll: node --test test/unit/`, `testDir: test/`이면 `test/x/` 케이스는 계획 검사를 통과하지만 프로젝트 재검증의 testFiles 조건에서 계속 실패한다. 막히기만 하고 잘못된 성공은 아니다.
5. **잠금 범위 (변조).** 잠금은 케이스 파일만 대상이다. 그래서 `item.tests` glob에 든 도우미·fixture 파일(케이스가 import하는 기대값)을 구현 호출이 바꿔 같은 케이스를 통과시킬 수 있다. 완료 조건 밖의 변조 방어라 후속이다 (RESEARCH A3 단언 품질과 함께).
6. **수락 대기 문구.** 케이스 항목 없이 config·chore만 있는 node 작업도 수락 대기 요약이 "케이스 단위 실패→통과 확인 적용"이다. 상세의 유형별 근거는 맞으므로 문구만 조정하면 된다.
7. **타입 검사를 끈 경우의 예외 기록.** 타입 검사를 끄고(`typecheckOn: false`) 사유 칸에 글을 적으면 서버가 예외를 거르지 않는다(명령이 빈 경우만 거름). 그래서 "타입 검사 없음 — 사유" 검증 제한이 생긴다. 과다 표시일 뿐 잘못된 성공은 아니다.
8. **화면 초기화.** 새 작업 폼 제출 뒤 `e.target.reset()`이 프로필을 없음으로 되돌리지만 `showProfile()`을 다시 부르지 않는다. 그래서 node 전용 칸의 표시가 남을 수 있다 (화면 표시만).
9. **새 함수 테스트의 형태.** 새 함수·모듈의 feature 테스트는 정적 import면 실행 오류다. 그래서 준비 호출이 `await import(...).catch(() => ({}))` 형태를 쓰도록 안내받고, 이 형태가 잠긴 채 저장소에 남는다. 완료 조건 3대로이지만, 준비 단계에서 빈 구현 뼈대를 허용할지 등 설계 검토를 권한다.
10. **예전 작업의 진행 표시.** M1b 전에 시작해 진행 중이던 항목은 `marks.red`가 없다. 그래서 진행표 실패 재현 열이 대기로 보이고 진행 단계 수가 하나 덜 세진다 (화면 표시만).

## 2차

**판정: REVIEW_PASS** (차단 0건, 후속 3건 추가)

범위는 중재 1차 채택 1–9의 해소와 수정 1차가 만든 회귀(d)다. 1차 후속 중 이번에 손대지 않은 항목은 1차 절 그대로 두고 다시 보지 않았다. 상대 검증 파일은 보지 않았다.

### 테스트
- 명령: `npm test` (= `node --test test/*.test.js`), macOS, main 작업 트리, 2026-12-14
- 결과: **tests 217 · pass 217 · fail 0** · cancelled 0 · skipped 0 · todo 0 · duration 약 125초 · exit 0. 1차 205에 수정 1차 12(`test/m1b-fix1.test.js` 11, `test/ui-app.test.js` 1)가 더해졌다. 이 환경에서는 M2 시험 실패가 없다.
- 1차 차단 재현 시험 두 개(scratchpad `probe/lintlock.test.mjs`, `probe/autofix.test.mjs`)를 고치지 않고 다시 돌렸다. 결과는 아래 표의 8에 적었다.

### 1차 차단·중재 채택 해소 확인
| 중재 | 판정 | 근거 |
|---|---|---|
| 8 (Opus 차단 1) | **해소** | 린트 수정 호출 경로: 1차 `fails {"lint":3}` → 재계획이던 것이 이제 `phase accept_review`, 항목 `done`, `fails {}`, 호출 `prepare, implement, lint-fix`. 승인한 자동 수정 경로: 1차 구현 3회 → 재계획이던 것이 이제 `accept_review`, `fails {}`, 호출 `prepare, implement`. 코드: `redLintFix`가 잠그기 전에 `lintFix`를 돌리고(승인 경로 밖은 되돌림) 단언 실패를 다시 확인한 tree로 잠근다. `relock`이 잠근 뒤의 케이스 파일 변경을 "잠근 tree(구현 제외) + 바뀐 케이스 파일"에서 다시 실행해, feature·fix는 단언 실패, refactor·satisfied는 통과일 때만 다시 잠근다. 실행이 파일을 바꿨거나(`touched`) 조건이 깨지면 잠근 내용으로 되돌리고 `test-locked`로 센다. 기록하는 실패 재현은 구현을 뺀 실행 결과이고, `finally`에서 `cur`로 구현을 되살린다. 수정1-8a·8b·8c가 세 경로를 덮는다 |
| 1 실행 오류·단언 실패 | 해소 | `isAssertion` = `failure.type === 'testCodeFailure'`이고 본문 첫 `cause:`가 `AssertionError`일 때만. `hookFailed`는 실행 오류. 시작 기준 분류와 케이스 분류가 `failedCase`를 함께 쓴다. 실제 node 시험(수정1-1 ×2) |
| 2 동적 하위 테스트 | 해소 | 계층 이름이 패턴 실행에 없으면 `ambiguous` → 확인 실행 → `resolveProbe`/`fromHits`가 파일과 전체 계층이 같은 케이스만 본다(이웃 무시). 기존 describe·접두어·특수 문자 시험 유지(수정1-2) |
| 3 옵션 값 | 해소 | `testFlags`가 `VALUE_OPTS` 옵션의 띄어 쓴 값을 보존하고, 끝에 값 없는 옵션은 `missingValues` → `configErrors`가 거절한다. 케이스 실행과 확인 실행 모두 적용(수정1-3) |
| 4 예외 범위 | 해소 | `waivedCases(t, item)`은 그 항목 시작 기준에서도 실패한 승인 케이스만. `gate`의 `allowFail`과 요약이 항목 범위를 쓴다(수정1-4) |
| 5 재계획 뒤 대상 | 해소 | `isTarget`이 지금 `testCases`·testFiles로 다시 판정하고 측정치는 보존한다. `prefails`와 시작 기준 분류에 적용(수정1-5) |
| 6 프로젝트 재검증 진단 | 해소 | `gate`가 판정한 node 실행의 실패를 `classifyFailures`로 분류하고(승인 예외 제외), `doReverify`가 `fail(…, {cases, diags})`로 이력·이벤트·다음 구현 프롬프트에 넘긴다(수정1-6) |
| 7 계획 승인 표 | 해소 | `planRow` 검증 대상 칸에 케이스 참조와 "앱이 실행 인수를 만듦", 고칠 수 있는 테스트 칸에 준비 경로를 보인다. 계획·재계획 공통(ui-app 시험) |
| 9 satisfied 실패 | 해소 | `fail()`의 satisfied 기본 복귀가 `red`(기존 결과 다시 확인)다. 통과하면 린트로, 아니면 재계획. 구현 호출 0(수정1-9) |

### 이번 수정의 회귀 (d) 검토
- **`relock`의 작업 공간 되돌림·되살림.**
  - `resetTree(cur → red.tree)` 뒤 케이스 파일을 얹고 실행한 다음, `finally`에서 `resetTree(지금 → cur)`로 되살린다.
  - halt·예외에도 되살린다. 성공하면 `red.tree`가 probe로 바뀌므로 이어지는 `enforceLock`이 같은 변경을 다시 위반으로 세지 않는다.
  - 정상 흐름에서 구현 손실은 없다(수정1-8b가 구현 되살림을 확인).
- **`redLintFix`.** 준비가 있었던 항목에만 돈다. 자동 수정이 승인 경로 밖에서 바꾼 것은 `out-of-scope`로 되돌리고 실패로 세지 않는다. 이 변경은 린트 단계에서 다시 생긴다. 실패 재현이 깨지면 실패 +1과 함께 실패 재현 단계로 돌아간다.
- **`doLint` 린트 수정 경로.** `relock`이 실패하면 `lintAttempts`를 올리고 실패로 처리한다. 성공하면 기존 흐름 그대로다. 기존 M1a 린트 시험(M1a-2·4①·4② 등)도 통과했다.
- **분류 엄격화.** 1의 분류가 엄격해지면서 단언 라이브러리가 `AssertionError` 외의 이름을 던지면 실행 오류가 된다. 완료 조건 3("단언 실패만")에 맞는 결과라 회귀가 아니다.
- 프로필 없는 작업과 M2 흐름은 바뀐 경로가 없다(`caseMode`·`profile` 조건 뒤). 전체 시험도 통과했다.

### 후속 (2차 추가, 차단 아님)
11. **재확인 중 중단 시 구현 복구.** `relock`이 다시 확인하는 동안 앱 프로세스가 죽으면(재시작·강제 종료) 격리 공간은 "잠근 tree + 케이스 파일" 상태로 남는다. 구현 tree `cur`는 작업 상태 어디에도 기록되지 않는다(참조 없는 git 객체만 남음). 재시작 뒤 린트·재검증이 실패해 구현으로 돌아가므로 잘못된 성공은 없지만, 구현 작업을 잃을 수 있다. 드문 경우라 후속으로 남기며, 되살릴 tree를 실행 전에 항목에 기록해 재시작 복구가 되돌리게 하는 것을 권한다.
12. **무시 파일과 재확인 실행.** `relock`의 "구현 제외" 실행은 git이 추적하는 파일만 되돌린다. `.gitignore`된 빌드 산출물(`dist/` 등)이 구현을 담고 테스트가 그것을 import하면, 재확인이 구현이 있는 상태로 돌 수 있다. node 프로필이 직접 소스를 실행하는 보통 경우에는 해당하지 않는다.
13. **`VALUE_OPTS`와 Node 버전.** `VALUE_OPTS`는 Node 25 기준 고정 목록이다. 목록 밖 옵션의 띄어 쓴 값은 여전히 경로로 빠진다(README·설계 문서에 기준이 있다). Node를 올릴 때 다시 확인해야 한다.

## 3차

**판정: CHANGES_REQUESTED** (차단 1건 — 중재 2차 3번의 미해소, 후속 1건)

범위는 중재 2차 차단 1–3의 해소와 수정 2차가 만든 회귀(d)다. 상대 검증 파일은 보지 않았다.

### 테스트
- 명령: `npm test` (= `node --test test/*.test.js`), macOS, main 작업 트리, 2026-12-14
- 결과: **tests 220 · pass 220 · fail 0** · cancelled 0 · skipped 0 · todo 0 · duration 약 127초 · exit 0. 2차 217에 수정 2차 3(`test/m1b-fix1.test.js` 수정2-1·2-2·2-3)이 더해졌다. 이 환경에서는 M2 시험 실패가 없다.
- 따로 돌린 재현 시험: scratchpad `probe/suppress.test.mjs`(아래 차단). 저장소 밖에 있고 저장소 코드는 import만 했다.

### 중재 2차 해소 확인
| 중재 2차 | 판정 | 근거 |
|---|---|---|
| 1 index 보존 | 해소 | `relock`이 `git.resetTree`(실제 index `read-tree`)를 쓰지 않는다. `git.restoreFile` = `git restore --source=<tree> --worktree`(index 불변, tree에 없으면 파일 삭제)로 구현 쪽 차이만 작업 트리에서 바꿨다가 `finally`에서 `cur`로 되살린다. `git.snapshot`은 임시 `GIT_INDEX_FILE`을 쓴다. 수정2-1이 `ls-files -s`·`diff --check`·`--cached`를 확인한다 |
| 2 승인 보조 테스트 함께 재확인 | 해소 | 호출 전 `before` 스냅샷 대비로 이번 린트 수정이 바꾼 승인 경로(`testFilesOf`·`tests` glob, 케이스 파일 제외)를 `apply`에 넣는다. 구현 차이는 `swap`이다. 수정2-2 |
| 3 검사를 통과한 변경으로만 잠금 갱신 | **일부만 해소** | 되돌리는 위반(`protected`·`test-tamper`)은 `generalEnforce`를 먼저 돌려 되돌린 뒤 `relock`을 하므로 해소됐다(수정2-3). 그러나 되돌리지 않는 일반 검사 위반(`suppression`, 우회 표시)이 있는 잠긴 파일은 그대로 다시 잠긴다 → 아래 차단 |
| 문서 정정 | 해소 | 설계 문서 알려진 한계의 옵션 표기와 잠금·린트 수정 설명이 바뀌었다 |

### 이번 수정의 회귀 (d) 검토
- `itemEnforce` = `generalEnforce` + `enforceLock`으로 나눴다. 구현·검증·재검증 등 다른 호출부의 결과는 그대로다(두 검사를 같은 순서로 합침).
- `doLint` 두 경로의 순서는 일반 검사 → `relock` → 잠금 검사다. `relock`이 실패하면 그 안에서 되돌리고 `test-locked`를 기록하므로, 뒤 `enforceLock`이 같은 위반을 두 번 세지 않는다.
- `relock`에서 예외가 나도 `finally`가 되살린다. 위반이 아닌 정상 흐름에서는 회귀를 찾지 못했다. 1·2차 재현 시험(`lintlock`·`autofix`)도 2차와 같이 수락 대기까지 간다.

### 차단

**차단 1 — 유형 (c) 중재 2차 3번 미해소 ("보호·승인 검사를 통과한 변경으로만 잠금 갱신"). 결과는 (b) 정상 흐름이 재계획 전까지 진행 불가.**

- 원인 (`src/runner.js` `doLint` 린트 수정 경로):
  - `generalEnforce`가 우회 표시 위반(`suppression`, `restore: false` — "직접 지워야 함")을 찾아도 파일을 되돌리지 않는다.
  - 이어지는 `relock`은 `gv`를 보지 않고, 남은 케이스 파일 변경을 재확인한다. 우회 표시는 주석이라 동작이 그대로이므로 단언 실패가 유지되고, 그 상태가 `red.tree`로 다시 잠긴다.
  - 그 뒤 하네스는 "직접 지워야 함"이라고 다음 호출에 맡기지만, 잠금 때문에 구현·린트 수정 어느 호출도 그 줄을 지울 수 없다. 지우면 `enforceLock`이 새 잠금(우회 표시 포함)으로 되돌린다.
  - 반면 일반 검사는 항목 기준(`itemBase`) 대비 추가 줄을 보므로, 다음 관문마다 같은 위반이 다시 나온다.
  - 그래서 실패만 쌓이다 재계획(격리 공간 초기화)으로만 빠져나온다.
- 정상 흐름인 이유: 린트 수정 호출이 규칙을 끄는 주석을 넣는 것은 하네스가 예상해 막는 일반적인 에이전트 실수다(`suppression` 위반 종류, 린트 수정 프롬프트의 "규칙을 끄거나 예외 표시를 추가하지 않고"). 1차 코드에서는 잠금이 그 변경을 되돌렸으니, 수정 1차의 `relock` 도입 때 생긴 경로다. 2차 검토에서 놓쳤다.
- 재현 (2차의 `lintlock` 재현에서 린트 수정 응답만 바꿈):
  1. 저장소에 `lint.cjs`를 둔다: 루트와 `test/`의 `.js`에서 `var `가 있으면 exit 1.
  2. 설정은 `{profile:'node', testAll:'node --test', lint:'node lint.cjs', testDir:'test/'}`, `approveProfile: true`.
  3. feature 항목 하나: `testCases: [{file:'test/slugify.test.js', name:'slugify > lowercases and joins words'}]`.
  4. 가짜 에이전트 응답:
     - `prepare`: `var m = await import('../slugify.js').catch(() => ({}))` 단언 실패 테스트를 만든다.
     - `implement`: 올바른 `slugify.js`를 쓴다.
     - `lint-fix`: 테스트의 `var`를 `const`로 고치면서 `describe(` 앞에 `// eslint-disable-next-line no-undef` 줄을 넣는다.
  5. 결과:
     - `fails {"lint":1,"implement":2}`, 호출 `prepare, implement, lint-fix, implement, implement, replan`, phase `plan_review`.
     - `red.relocked`에 `{stage:'lint-fix', files:['test/slugify.test.js']}`가 남는다.
     - 격리 공간의 잠긴 테스트에 `// eslint-disable-next-line no-undef`가 남는다.
     - 재계획 사유는 "하네스 규칙 위반: test/slugify.test.js:3 — 린트·테스트 우회 표시를 추가함 → 직접 지워야 함".
     - 구현 호출 두 번은 고칠 수 없는 위반 때문에 실패로만 세졌다.
- 수정 방향 (작게):
  - `relock`에 일반 검사 결과(`gv`)를 넘긴다.
  - 위반이 남은 파일(되돌리지 않는 `suppression` 포함)이 잠긴 케이스 파일이나 함께 얹을 보조 파일이면 다시 잠그지 않는다.
  - 그때는 케이스 파일을 잠근 내용(`red.tree`)으로 되돌리고 `test-locked`·우회 표시 위반과 함께 실패로 센다. 다음 린트 수정 호출은 우회 표시 없이 다시 고친다.
  - 자동 수정 명령 경로도 같은 조건을 쓴다.
  - 위 절차를 회귀 시험으로 옮기면 된다(재계획 전에 같은 위반이 반복되지 않고, 잠금에 우회 표시가 들어가지 않음).

### 후속 (3차 추가, 차단 아님)
14. **함께 재확인한 보조 파일.** `relock` 성공 뒤 `red.tree`에 보조 파일도 들어가지만, 잠금 대상(`enforceLock`)은 케이스 파일뿐이다. 그래서 다시 확인한 보조 파일을 이후 구현 호출이 다시 바꿀 수 있다. 1차 후속 5(도우미·fixture 변조)와 같은 성격이라 후속으로 둔다.

## 4차

**판정: REVIEW_PASS** (차단 0건, 후속 1건 추가)

범위는 중재 3차 차단 1–3의 해소와 수정 3차가 만든 회귀(d)다. 상대 검증 파일은 보지 않았다.

### 테스트
- 명령: `npm test` (= `node --test test/*.test.js`), macOS, main 작업 트리, 2026-12-14
- 결과: **tests 225 · pass 225 · fail 0** · cancelled 0 · skipped 0 · todo 0 · duration 약 133초 · exit 0. 3차 220에 수정 3차 5(`m1b-fix1` 3-1a·3-1b·3-2·3-3, `m1b-units` 3-3 단위)가 더해졌다. 이 환경에서는 M2 시험 실패가 없다.
- 그동안의 재현 시험 세 개(scratchpad `probe/suppress`·`lintlock`·`autofix`)를 고치지 않고 다시 돌렸다.

### 중재 3차 해소 확인
| 중재 3차 | 판정 | 근거 |
|---|---|---|
| 1 위반이 남은 파일은 다시 잠그지 않음 (Opus 3차 차단) | **해소** | 두 `doLint` 경로가 `relock(…, before, gv)`로 일반 검사 결과를 넘긴다. `apply`(바뀐 케이스 파일과 보조 파일)에 위반이 남으면 재확인 없이 케이스 파일을 `red.tree`로 되돌리고 `test-locked`를 기록한 뒤 실패로 센다. 3차 재현(`suppress`)을 다시 돌린 결과: 격리 공간의 잠긴 테스트에 우회 주석이 남지 않고(잠근 내용으로 돌아감), `red.relocked`도 생기지 않으며, 구현 호출이 실패로 세지는 일이 없어졌다. 3차에는 `implement` 2회 실패였고 이번에는 `fails {"lint":3}`뿐이다. 이 재현은 가짜 린트 수정 호출이 매번 주석을 넣도록 만든 것이라 린트 실패가 쌓이는 것은 맞는 동작이다. 수정3-1a·1b가 다음 호출이 주석 없이 고치면 다시 잠기고 수락 대기까지 가는 경로를 덮는다 |
| 2 일반 중단에서 재확인 변경 정리 | 해소 | `finally`가 halt·예외와 무관하게 재확인 뒤 스냅샷 → `checkoutTree(after → cur)`로 작업 트리 전체를 재확인 직전 상태로 되돌린다(실행이 바꾼 파일 포함). 수정3-2가 실제 `abort` 뒤 작업 트리, 미완료 패치, index 불변을 확인한다 |
| 3 파일↔디렉터리 왕복 | 해소 | 경로별 `restoreFile` 대신 `git.pickPaths`(임시 index로 probe tree를 만듦) + `git.checkoutTree`(임시 index에 `read-tree from` → `read-tree -u --reset to`)를 쓴다. 교체 순서는 git이 처리하고, 격리 공간 index는 쓰지 않는다. 수정3-3 흐름(양방향)과 단위(중첩 디렉터리, 스테이징된 index 보존, 무시 파일 보존) 시험이 있다 |

### 이번 수정의 회귀 (d) 검토
- 1·2차 재현(`lintlock`·`autofix`)은 그대로 수락 대기까지 가고 실패가 없다. 정상 흐름 회귀는 없다.
- `relock` 위반 경로는 `changed`만 되돌린다. 보조 파일의 되돌리지 않는 위반은 기존 규칙대로 남아 다음 호출이 지운다. 보호 파일 등 되돌리는 위반은 `generalEnforce`가 먼저 되돌리므로 수정2-3 경로가 유지된다.
- `checkoutTree`는 `from`이 지금 작업 트리의 스냅샷일 때만 불린다(`cur`, `after`). 그래서 `--reset`이 버리는 로컬 변경이 없고, 무시 파일은 추적되지 않으므로 건드리지 않는다.
- 프로필 없는 작업과 M2 흐름에는 바뀐 호출부가 없다.

### 후속 (4차 추가, 차단 아님)
15. **`checkoutTree`의 파일 다시 쓰기 (추정, 미확인).** `checkoutTree`는 stat 정보가 없는 임시 index에서 `read-tree -u --reset`을 한다. 코드를 읽어 보면 git이 내용이 같은 추적 파일도 "바뀜"으로 보고 다시 써서, 재확인 한 번에 격리 공간의 추적 파일 전체가 왕복으로 다시 쓰일 수 있다(내용은 같고 mtime만 바뀜). 그러면 큰 저장소에서 시간이 들고, mtime을 쓰는 캐시(증분 빌드·테스트 캐시)가 무효가 된다. eol·smudge 필터가 있는 저장소라면 바이트가 달라질 수도 있다. 재확인은 린트 수정이 잠긴 테스트를 바꿀 때만 돌고 잘못된 성공·데이터 손실도 아니라 후속으로 둔다. 실제 동작 확인(임시 저장소에서 mtime 비교)은 이 회차 권한 제약으로 하지 못했다. 바뀐 경로만 교체하거나 `update-index --refresh` 뒤 진행하는 방법을 검토할 것을 권한다.

## 5차

**판정: REVIEW_PASS** (차단 0건, 후속 3건 추가)

범위는 중재 4차 차단 2건의 해소와 수정 4차가 만든 회귀(d)다(메인이 예외로 허용한 마지막 회차). 상대 검증 파일은 보지 않았다.

**4차 판단 정정.** 4차 회귀 검토에서 "무시 파일은 추적되지 않으므로 건드리지 않는다"고 썼다. 하지만 파일↔디렉터리 전환이 그 자리를 요구하면 `read-tree -u --reset`이 무시 파일을 지운다. 이것은 중재 4차 2번의 재현이 맞다. 4차에서 이 경로를 확인하지 않고 판단했다.

### 테스트
- 명령: `npm test` (= `node --test test/*.test.js`), macOS, main 작업 트리, 2026-12-14
- 결과: **tests 229 · pass 228 · fail 1** · cancelled 0 · skipped 0 · todo 0 · duration 약 141초 · exit 1
  - 실패: `test/m2.test.js:373` **M2-4** "문서 단계 중단 — 문서 에이전트 프로세스 그룹을 종료하고 모두 끝난 뒤 잠금을 푼다"
  - 단언: `아직 종료 중인 자식이 있음 (TERM 뒤 0.3초 지연)` (`abortAndCheck`, m2.test.js:324)
- 환경 확인 (판정 참고용, 위 결과는 그대로 둔다):
  - 같은 작업 트리에서 M2-4만 단독으로 3회 돌렸다 → 3/3 통과.
  - `node --test test/m2.test.js` 전체 → 60/60 통과.
  - M2-4는 문서 단계 중단과 프로세스 그룹 종료 타이밍을 보는 시험이다. 수정 4차가 바꾼 `relock`·`git.ignoredConflicts/stashPaths/unstashPaths` 경로를 지나지 않는다.
  - 그래서 전체 실행 부하 아래의 타이밍 불안정으로 보고, 차단 근거로 쓰지 않는다.
  - 1–4차 이 환경의 전체 실행에서는 실패한 적이 없다.

### 새 시험의 수정 전 실패 확인 (직접 실행)
- 방법:
  - 현재 `src`·`test`·`templates`·`ui`·`package.json`을 scratchpad(`before4/`)에 복사했다.
  - `src/git.js`·`src/runner.js`만 메인이 준 수정 전 스냅샷(`/var/folders/ln/bc49b46j5w932sv2klk5zdjh0000gn/T/m1b-fix4-before-do8gg_p7/src/`)으로 바꿨다.
  - `node --test --test-name-pattern='수정4' test/m1b-fix1.test.js test/m1b-units.test.js`를 돌렸다.
- 수정 전: **4/4 실패**. 반환의 수정 전 실패 설명과 같다.
  - 수정4-1: `plan_review`(기대 `accept_review`). 케이스만 원복되어 `does not provide an export named 'sample'` 실행 오류.
  - 수정4-2: `config/local.env` `ENOENT`(무시된 로컬 파일 삭제).
  - 수정4-3: 막힘 사유가 `가짜 에이전트: implement 응답이 없음`(무시 파일과 무관한 흐름으로 진행).
  - 수정4-2 단위: `git.ignoredConflicts is not a function`.
- 수정 뒤 (현재 작업 트리, 같은 명령): **4/4 통과**.
- 시험 단언도 해소 조건에 맞는다.
  - 4-1: 두 번째 `lint-fix`까지 도달, 최종 케이스·보조 파일 일치, `suppression`·`test-locked` 기록, 다시 잠금 1회.
  - 4-2: `config/local.env` 내용 보존, `config/default.cjs`·index 불변, 수락 대기.
  - 4-3: `blocked`, 사유에 `무시된 로컬 파일`과 `test/fixtures/local.json`, 파일 그대로.

### 중재 4차 해소 확인
| 중재 4차 | 판정 | 근거 |
|---|---|---|
| 1 거절 시 케이스·보조 파일 일관 원복 | **해소** | `relock`의 두 거절 경로(남은 위반, 구현 제외 재확인 실패)가 공통 `reject()`를 쓴다. 원복 tree는 `pickPaths(pickPaths(cur, red.tree, 케이스), before‖cur, 보조)`이고, `checkoutTree(snapshot → target)`로 한 번에 작업 트리만 바꾼다(index 불변, 파일↔디렉터리 포함). 그래서 같은 호출이 바꾼 승인 보조 파일은 호출 전 내용으로 케이스와 함께 돌아가고, `test-locked`는 케이스 파일에만 기록된다. 수정4-1 |
| 2 파일↔디렉터리 전환의 무시 파일 | **해소** | 재확인 왕복: `ignoredConflicts(ws, probe)`로 걸리는 무시 파일을 찾아 `stashPaths`(격리 공간 `.git/logpose-keep-*`로 rename)로 옮기고, `finally`에서 작업 트리를 `cur`로 되살린 뒤 `unstashPaths`로 복원한다(중단·예외 포함, 복원 실패 시 보존 위치를 알리는 오류). 격리 공간은 `git clone`이라 `.git`은 격리 공간 자신의 것이다(원본 `.git`에 쓰지 않음). 거절 원복: 걸리는 무시 파일이 있으면 전환하지 않고 `block`으로 막고, 사유에 걸린 파일과 되돌리지 않은 경로를 표시한다. 수정4-2(흐름·단위), 4-3 |

### 이번 수정의 회귀 (d) 검토
- 1–4차 재현 시험(scratchpad `probe/lintlock`·`autofix`·`suppress`)은 수정 4차가 바꾼 거절 경로 외에는 같은 흐름이고, 수정 4차 시험과 함께 m1b 계열이 모두 통과했다.
- `reject()`는 막힘 경로에서 `{halt: true}`를 돌려준다. `doLint`는 그것을 받아 그대로 멈추므로 실패 횟수나 기록이 이중으로 남지 않는다.
- 위반이 없는 정상 재확인 경로의 차이는 걸리는 무시 파일이 없을 때 `stashPaths([])`가 `null`을 돌려주는 것뿐이다. 그래서 기존 흐름은 그대로다.
- 수정 4차가 만든 정상 흐름 회귀·데이터 손실·잘못된 성공 표시는 찾지 못했다.

### 후속 (5차 추가, 차단 아님)
16. **막힘 뒤 다시 시도의 원복 범위.** 거절 원복이 무시 파일 때문에 막힌 뒤 사용자가 그 파일을 치우고 "다시 시도"하면, `relock`의 일관 원복은 다시 돌지 않는다. 다음 관문의 `enforceLock`이 케이스 파일만 경로별로 되돌리므로, 같은 호출이 바꾼 보조 파일은 린트 수정 결과로 남아 수정4-1 이전처럼 어긋날 수 있다. 보조 파일은 승인 테스트 경로라 다음 구현·린트 수정 호출이 고칠 수 있다. 린트 수정이 보조 파일을 파일↔디렉터리로 바꾸고 그 자리에 무시 파일까지 있어야 하는 드문 조합이다. 다시 시도 때 대기 중인 거절 원복을 이어서 수행하는 방법을 권한다.
17. **무시 파일 충돌의 반대 방향 (코드 읽기상 추정, 미확인).** `ignoredConflicts`는 "to에서 그 경로나 상위 경로가 파일"인 무시 파일만 찾는다. 반대 방향, 곧 무시된 **파일**이 있는 경로가 to에서 **디렉터리**인 경우(예: 무시 파일 `out`, to에 `out/x.js`)는 `--directory` 목록에서 `out`이 슬래시 없이 나와 걸러지지 않는다. 그러면 전환이 그 파일을 지울 수 있다. 무시 패턴과 추적 디렉터리 이름이 겹쳐야 하는 경계 사례라 후속으로 둔다.
18. **보존 폴더 잔존.** `finally` 안의 `checkoutTree`가 예외를 던지면 `unstashPaths`가 돌지 않아 무시 파일이 `.git/logpose-keep-*`에 남는다. 강제 종료 때도 같다(2차 후속 11과 같은 성격). 가져오기·정리 때 남은 보존 폴더를 알리는 것을 권한다.
- 참고: M2-4의 타이밍 단언(TERM 뒤 0.3초)은 이번 전체 실행에서 한 번 실패하고 단독으로는 통과했다. 같은 환경에서 다시 나오면 M2 시험의 대기 여유를 따로 볼 만하다.

## 6차

**판정: REVIEW_PASS** (차단 0건, 후속 1건 추가)

범위는 `M1b.md` "## 메인 수정"(중재 5차 차단 2건)이다: `src/runner.js` `relock`, `src/git.js` `ignoredConflicts`, 회귀 시험 `메인1`·`메인2 단위`. 두 5차 재현의 해소와 이번 메인 수정이 만든 회귀만 봤다. 상대 검증 파일은 보지 않았다.

**5차 판단 정정.** 5차에서 중재 4차 1번을 "해소"로 판정했다. 하지만 그 근거는 `reject()`가 도는 두 분기만 본 것이고, 잠긴 케이스 diff가 없을 때의 조기 반환(`if (!changed.length) return { ok: true }`)은 확인하지 않았다. 중재 5차 1번의 지적이 맞다. 5차 후속 17(반대 방향 무시 파일)은 차단으로 다뤘어야 할 파일 손실이었다.

### 테스트
- 명령: `npm test` (= `node --test test/*.test.js`), macOS 네이티브, main 작업 트리, 2026-12-14
- 결과: **tests 231 · pass 231 · fail 0** · cancelled 0 · skipped 0 · todo 0 · duration 약 141초 · exit 0. 5차 229에 메인 수정 2(`메인1`, `메인2 단위`)가 더해졌다.
- 이번 실행에는 샌드박스 실패도 건너뜀도 없다. 5차에 한 번 실패한 M2-4(타이밍)도 이번에는 통과했다.

### 메인 수정 전 사본 대조
- 사본: `<scratch>`. `fixed/`는 현재 `src/`와 같다(`diff -q` 차이 없음).
- 실제 변경 (`diff -u 사본 src/…`):
  - `relock`: `if (!changed.length)` 분기에 보조 파일 원복을 추가했다.
  - `ignoredConflicts`: `dirs`(to에서 디렉터리여야 하는 경로) 기반의 파일→디렉터리 검사와 무시된 디렉터리 안의 양방향 검사를 추가하고, 결과 중복을 없앴다.
  - 그 밖의 변경은 없다.
- 수정 전 실패 확인 (직접 실행):
  - 현재 `src`·`test`·`templates`·`ui`·`bin`·`package.json`을 scratchpad `before6/`에 복사하고, `git.js`·`runner.js`만 사본으로 바꿨다.
  - `node --test --test-name-pattern='메인' test/m1b-fix1.test.js test/m1b-units.test.js` → **2/2 실패**.
    - `메인1`: "같은 호출이 바꾼 보조 파일도 호출 전 내용"에서 actual이 `export const example = …`.
    - `메인2 단위`: `ignoredConflicts` actual이 `[]`.
  - 현재 코드에서 같은 명령 → **2/2 통과**.

### 중재 5차 해소 확인
| 중재 5차 | 판정 | 근거 |
|---|---|---|
| 1 보호 검사 원복과 같은 호출의 테스트 변경 일관성 | **해소** | 잠긴 케이스 diff가 없을 때도, 일반 검사(`gv`)가 이 호출의 잠긴 케이스나 승인 테스트 변경을 되돌렸으면(`restore`) 같은 호출이 바꾼 나머지 승인 보조 파일(`helpers − undone`)을 `pickPaths(cur, before, left)` + `checkoutTree(cur → target)`로 호출 전 내용으로 되돌린다(작업 트리만, index 불변). 그리고 `ok: false`로 돌려줘 `doLint`의 두 경로가 실패로 센다. 무시 파일이 걸리면 전환하지 않고 사유와 함께 `block`한다(기존 거절과 같은 규칙). `메인1`이 Sol 재현(보호된 `test/setupTests.js` 케이스 + 승인 `test/samples.mjs`)을 그대로 덮는다 |
| 2 반대 방향(파일→디렉터리) 무시 파일 | **해소** | `ignoredConflicts`가 무시된 일반 파일(`--directory` 목록의 슬래시 없는 항목)이 to의 디렉터리 경로이면 충돌로 잡는다. 무시된 디렉터리 안에서도 `hit(f) || dirs.has(f)`로 양방향을 본다. 재확인 왕복은 `stashPaths`로 보존하고, 거절 원복은 막는다(5차 경로 그대로). 독립 재현(scratchpad `probe6/ic.mjs`, 임시 저장소 2개): ① 무시된 파일 `out` + to `out/x.js` → 충돌 `["out"]`, 왕복 뒤 `out` 내용 `IGNORED-LOCAL` 보존, 스냅샷·index 원래대로. ② 무시된 디렉터리 `build/` 안의 무시된 파일 `build/cfg` + to `build/cfg/a.js` → 충돌 `["build/cfg"]`, 왕복 뒤 `build/cfg` 내용과 다른 무시 파일 `build/other.bin` 보존, 스냅샷·index 원래대로. 메인 수정 전 코드는 ①에서 `[]`를 돌려준다(`메인2 단위`의 수정 전 실패와 같은 원인) |

### 이번 메인 수정의 회귀 검토
- 새 분기는 `undone`(되돌린 잠긴·승인 테스트)과 `left`(남은 보조 파일)가 모두 있을 때만 동작한다. 위반이 없는 정상 린트 흐름에서는 예전처럼 `{ ok: true }`다. 1–5차 재현 시험(scratchpad `probe/lintlock`·`autofix`·`suppress`)을 다시 돌린 결과도 5차와 같다(`lintlock`·`autofix`는 실패 0으로 수락 대기, `suppress`는 잠긴 테스트에 주석이 남지 않음).
- `ignoredConflicts` 결과가 늘면, 그만큼 재확인 왕복의 보존 대상이나 거절 원복의 막힘이 늘 뿐이다. 충돌이 없으면 빈 목록이라 기존 흐름 그대로다.
- 잘못된 성공 표시·데이터 손실·정상 흐름 회귀는 찾지 못했다.

### 후속 (6차 추가, 차단 아님)
19. **승인되지 않은 테스트의 원복과 보조 파일.** 새 분기의 `undone`은 잠긴 케이스나 승인 테스트 경로만 센다. 같은 린트 호출이 **승인되지 않은** 테스트 파일(`test-tamper`, 되돌림)과 승인 보조 파일을 서로 의존하게 함께 바꾸면, 승인되지 않은 쪽만 되돌아가고 보조 파일은 남아 어긋날 수 있다. 그래도 그 호출은 위반으로 실패하고, 보조 파일은 다음 구현·린트 수정 호출이 고칠 수 있는 승인 경로다. 계획 밖 테스트를 고친 경우라 후속으로 둔다. `undone`을 "이 호출에서 되돌린 테스트 경로 전체"로 넓히는 것을 권한다.
- 5차 후속 16(막힘 뒤 다시 시도의 원복 범위)과 18(보존 폴더 잔존)은 메인 수정 범위 밖이라 그대로 둔다.
