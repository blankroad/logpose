# M1a 독립 검토 (opus)

## 1차

**판정: CHANGES_REQUESTED**

- 대상: `git diff be92a56`(추적 파일 17개) + 새 파일 3개(`src/testreport.js`, `test/m1a.test.js`, `test/testreport.test.js`). `team-plan/STATUS.md`, `M1a-orch.md`, `M1a.md` 변경은 기록 파일이라 대조에서 뺐다.
- 실행한 검사: `npm test` → **tests 89, pass 89, fail 0** (exit 0).
- 방법: `src/` 변경 전체, `src/testreport.js`, `test/m1a.test.js`를 읽고 `README.md`를 완료 조건과 맞춰 봤다. `src/runner.js`의 재계획 승인(`plan-approve`)·막힘·비용 경로는 코드로 따라갔다. 의심 경로 하나는 저장소 밖 스크래치 테스트(실제 git 임시 저장소 + 가짜 에이전트)로 재현했다. 저장소 파일은 이 검토 파일 말고는 고치지 않았다.
- 상대 검증 워커(sol-review)의 파일과 출력은 보지 않았다.
- 줄 번호는 검토 시점의 작업 트리 기준이다.

### 통합 차단 결함

#### B1. 재계획으로 같은 id 항목 앞에 새 항목이 들어가면, 앞 항목이 완료한 변경을 뒤 항목의 변경 검사가 되돌린다 (완료된 작업 손실)

- 원인: 조건 4③ 구현에서 `newItem(spec, prev)`가 같은 id 항목의 `baseTree`를 그대로 물려준다(`src/runner.js:139`). 재계획 승인은 계획안 순서대로 `fresh`를 만든다(`src/runner.js:344-347`). 그래서 새 항목이 이어지는 항목보다 **앞에** 오면, 앞 항목은 지금 시점의 tree로 시작해 끝나고, 이어지는 항목은 그보다 **이전**의 `baseTree`로 누적 diff를 검사한다(`src/runner.js:741` → `enforce` `1069`). 앞 항목이 만든 테스트 파일은 뒤 항목의 `tests`/`testFiles`에 없으므로 `test-tamper`로 잡히고, `git.restoreFile(t.repo, base, …)`(`src/runner.js:1082`)가 그 파일을 이전 `baseTree` 상태로 되돌린다(새 파일이면 삭제). 앞 항목이 `allowProtected`로 승인받아 고친 보호 파일(`package.json` 등)도 같은 방식으로 되돌려진다. 뒤 항목은 남의 변경 때문에 실패 +1을 받는다.
- 흔히 생기는 경로다: 재계획 프롬프트가 "누락된 선행 작업"을 고치라고 한다(`src/prompts.js:186`). 선행 항목은 보통 막힌 항목 앞에 들어간다. 요구 변경 뒤 재계획과 `block-replan`도 같은 승인 경로를 쓴다.
- 회귀다: 기준 `be92a56`에서는 `newItem`이 `baseTree: null`로 시작해 이 문제가 없었다.
- 기존 테스트가 못 잡는 이유: `test/m1a.test.js:285-307`(4③)은 재계획안이 `[T1, T2]`라서 이어지는 T1이 맨 앞이다.
- 재현(스크래치 테스트로 확인, 저장소 밖 파일):
  1. 계획 `[T1(feature, testFiles: test/t1.test.js)]` 승인 → T1 구현 응답 `needsReplan: true`.
  2. 재계획안 `[T0(feature, testFiles: test/t0.test.js), T1]` 승인.
  3. T0 구현이 `test/t0.test.js`를 쓰고 검증 `true`로 완료(`stage: done`).
  4. T1 구현이 `test/t1.test.js`만 쓴다.
  - 결과: `test/t0.test.js`가 **삭제됨**. `t.violations = [{item:'T1', stage:'implement', plan:2, list:[{kind:'test-tamper', file:'test/t0.test.js', restore:true}]}]`, T1 `failures: 1`.
- 고칠 방향(택일, 구현 담당 판단): (a) 같은 id 항목의 `baseTree`를 이어받는 것은 승인된 계획에서 그 항목이 완료되지 않은 첫 항목일 때만 하고, 그 앞에 새 항목이 있으면 그 항목이 시작될 때 다시 잰다(이때 4③ 문구 "기존 baseTree 유지"의 예외를 README·기술문서에 적는다). (b) 이 항목의 `baseTree` 뒤에 완료된 다른 항목의 변경 경로는 그 항목의 완료 시점 tree를 기준으로 비교해, 이 항목의 위반에서 뺀다. 어느 쪽이든 위 재현을 테스트로 추가한다.

### 완료 조건 대조

| 조건 | 결과 | 근거 (코드 · 테스트) |
|---|---|---|
| 1. `kind`·`testFiles`, feature·fix는 1개 이상 | 충족 | `checks.validatePlan`(`ITEM_KINDS`, `TEST_KINDS`, `pathProblem`으로 glob·절대·`..` 거절), 스키마 `prompts.ITEM`의 `kind` enum · `test/checks.test.js` M1a-1, `test/m1a.test.js:91-115` |
| 2. testFiles 존재·변경분 또는 baseTree에 있던 파일 | 충족 (B1 별도) | `runner.checkTestFiles`를 검증 전·완료 직전에 호출. `fs.existsSync` + 스냅샷 `git.hasFile`(무시 파일 거절) + 변경분/`baseTree` 대조, 완료 기록 `testEvidence` · `test/m1a.test.js:117-186`(미작성, 새 파일, 재사용, .gitignore, 린트 수정이 지운 경우) |
| 3. 린트와 같은 검증 명령 거절(공백 정규화) | 충족 | `normCmd`, `validatePlan`의 `lint`·`lintFix` 비교 · `test/checks.test.js` M1a-3, slugify T4 사례 |
| 4①② lintFix 뒤·실패 호출 뒤 변경 검사 | 충족 | `doLint`의 lintFix 뒤 `enforce` → 실패 +1, `doImplement`·린트 수정·문서 호출의 `enforce`를 `res.ok` 확인 전으로 옮김, `noteViolations` · `test/m1a.test.js:237-283` |
| 4③ 위반 기록 유지·같은 id baseTree 유지 | **부분 충족 — B1** | `t.violations`(작업 단위, 최근 200건)와 UI 절은 충족. baseTree 유지가 앞에 새 항목이 들어오는 순서에서 완료 작업을 되돌림 |
| 5. 사전 실패 `원인 미분류` 표시 | 충족 | `measureBaseline` → `item.baseline.failed`, `gate`의 `pre`·`unclassified`. 케이스 단위 실패→통과 표시는 없음 · `test/m1a.test.js:311-330` |
| 6. `testReport: 'node'`, `node --test` 강제, 보고 형식 부착 | 충족 | `configErrors`(testAll 필수·`node --test` 시작), `validatePlan`(검증 명령), `withNodeReport`(spec→stdout + junit→앱 data 폴더 파일). junit 선택 근거(케이스별 `file` 속성)는 반환 기록과 맞음 · `test/m1a.test.js:332-341`, `test/testreport.test.js` |
| 7. 판정 ①②③, 보고 없음·해석 불가 실패, 시작 기준 1회 측정 | 충족 | `judgeReport`(testFiles별 통과 케이스, `full`일 때 테스트 수·파일별 케이스 사라짐, 새 skip·todo, 보고 없음, 실패 케이스, 통과 0건), `parseJUnit`(닫히지 않은 보고 null, 파일 단위 결과 `fileLevel` 제외), `measureBaseline` · `test/m1a.test.js:345-389`, `test/testreport.test.js` |
| 8. `process.exit(0)` 실제 통합 테스트 | 충족 | 임시 저장소에서 실제 `node --test` 실행, exit 0인데 판정 실패 · `test/m1a.test.js:345-369` |
| 9. 보호 목록 14개 추가 | 충족 | `DEFAULT_PROTECTED` 앞부분에 14개 모두 있음 |
| 10. `allowProtected`, 승인 화면 강조, 승인 경로만 허용 | 충족 (B1의 되돌림 경로 제외) | `checkDiff`의 `allowProtected`(정확한 경로 일치), `validatePlan`(glob·보호 대상 아님·사유 없음 거절), UI 강조 상자 · `test/m1a.test.js:190-233`, `test/ui-app.test.js` M1a-10 |
| 11. `blocked`·`blockedReason`, 실패 미증가, 세 가지 선택 | 충족 | `doImplement`의 `res.output.blocked`(사유 없으면 실패 +1), `block(kind,item)`, `resume`·`block-replan`·막힘에서 `req-change` · `test/m1a.test.js:393-452`, `test/ui-app.test.js` M1a-11 |
| 12. 시스템 프롬프트 문구 | 충족 | `prompts.SYSTEM` 마지막 규칙 + 구현 프롬프트 안내 · `test/m1a.test.js:414` |
| 13. 비용 상한, 호출 전 막힘, `--max-budget-usd` | 충족 | `parseBudget`(0 이하·숫자 아님 거절), `budgetLeft`(작업·항목 중 작은 값), `agentCall` 앞 검사 → `blocked(kind:'budget')`, `agent.js` 플래그 전달, `budget` 동작 · `test/m1a.test.js:456-525`(가짜 claude 바이너리로 인수 확인 포함) |
| 14. 항목별 호출 수·비용 화면 | 충족 | `item.calls`·`item.costUsd`, 진행 표 열 · `test/ui-app.test.js` M1a-13·14 |
| 15. 시연 조건 테스트 | 충족 | slugify T4·`node -e`(`:91`), 경로만 적은 항목(`:117`), 허용 없는 `package.json` 변경(`:190`), 상한 초과 blocked(`:456`) |
| 16. 기존 테스트 통과, 문서 갱신 | 충족 | `npm test` 89/89. README의 흐름·변경 검사 표·계획 검사·항목 완료 조건·진행 불가와 비용 상한·설정·구조·한계 갱신 확인. 기술문서도 같은 용어로 갱신됨. B1을 고칠 때 baseTree 유지 문구를 함께 고쳐야 함 |

### 따로 확인한 경로 (문제 없음)

- 수정안 호출이 비용 상한으로 막혀도(`blockedFrom: intent_revise`) `resume`으로 같은 호출을 다시 하고, `req-change-cancel`도 막힘에서 받는다.
- 비용 상한 막힘은 `agentErrors`를 올리지 않는다. 호출하지 않은 경우(`res.skipped`) 구현·린트 수정·문서 호출은 변경 검사 없이 바로 돌아간다(바뀐 것이 없으므로 맞음).
- `|| true`로 종료 코드를 숨겨도 junit의 실패 케이스로 판정이 실패한다. 보고 파일은 저장소 밖(앱 data 폴더)에 쓴다.
- `gates.js`가 `NODE_TEST_CONTEXT`를 빼는 것은 앱 자신을 `node --test`로 돌릴 때 관문의 중첩 `node --test`가 보고 형식을 무시하지 않게 하려는 것이고, 실제 사용에는 영향이 없다.

### 후속 권고 (통합을 막지 않음)

1. **[중간] 기본 판정에서 `testFiles`가 테스트 파일이 아니어도 통과한다.** `README.md` 같은 기존 파일을 적으면 "기존 테스트 재사용"으로 인정된다. 계획 검사에서 `testFiles`가 `testGlobs`에 맞는지 확인할 것을 권한다. (실행 여부를 모른다는 한계는 README에 적혀 있다.)
2. **[낮음] 막힘에서 `req-change`로 나갈 때 `t.blockedFrom`을 지우지 않는다**(`src/runner.js:280` 근처). 지금 동작에는 영향이 없지만 다음 막힘 판단에 낡은 값이 남는다.
3. **[낮음] `noteViolations`가 `item.lastFailure`를 덮어써서** 그 전의 실패 출력이 다음 구현 프롬프트에서 빠진다. 위반 알림을 앞 실패 내용 뒤에 덧붙이는 편이 낫다.
4. **[낮음] `testReport: 'node'`에서 검증 명령에 사용자가 직접 `--test-reporter` 옵션을 넣으면** 앱이 붙인 보고 옵션과 짝이 어긋날 수 있다. 계획 검사에서 거절하거나 문서에 적을 것을 권한다.
5. **[낮음] 기본 판정에서도 항목마다 `testAll`을 시작 기준으로 한 번 더 돌린다.** 전체 테스트가 긴 저장소에서는 시간이 늘어난다는 점을 README 설정 절에 적을 것을 권한다.
6. **[정보] 구현 담당이 "판단으로 정한 것"으로 적은 7건**(실패 호출의 위반은 실패 횟수에 넣지 않음, lintFix 뒤 위반은 실패 +1, node 모드에서 testAll 필수, 잘못된 상한 값 거부, `budget` 동작, 같은 id의 시작 기준·비용 유지, 실패 케이스 0건 요구)은 모두 완료 조건 취지에 맞다고 본다. 단, "같은 id 유지"는 B1의 수정 범위에 들어간다.

## 2차

**판정: REVIEW_PASS**

- 대상: `M1a-orch.md` "중재 1차" 7건, `M1a.md` "수정 1차", 현재 작업 트리(기준 `be92a56` 대비 변경 + 새 파일 3개). 이전 차단의 해소와 수정이 만든 새 회귀만 봤다. 상대 검토 파일과 출력은 보지 않았다.
- 실행한 검사:
  - `npm test` → **tests 104, pass 104, fail 0** (exit 0). 1차 89개 + 새 15개(`test/m1a.test.js` 수정1차 10개, `test/testreport.test.js` 수정1차 5개).
  - 1차 B1 재현 스크래치 테스트(저장소 밖, 1차와 같은 파일)를 현재 코드로 다시 실행 → **1/1 통과**. `[T1]` → `[T0, T1]`에서 T0 `done`, `test/t0.test.js` 남아 있음, `t.violations` 없음, T1 실패 0, 작업 `done`.
  - 수정 3번(기준 없음 = 실패)이 테스트가 하나도 없는 새 저장소를 막지 않는지 설치된 Node로 확인: 빈 폴더에서 `node --test`(spec + junit 보고) → exit 0, `<testsuites>…</testsuites>` 빈 보고 생성 → `parseJUnit`이 케이스 0건으로 읽고 `baseline.error`가 생기지 않음.

### 이전 차단의 해소

| 차단 | 결과 | 근거 |
|---|---|---|
| Opus B1 (재계획 뒤 앞 항목의 완료 결과를 되돌림) | **해소** | `newItem`이 `baseTree`와 함께 `baseSeq`를 이어받는다(`src/runner.js:139-140`). 항목 완료 때 `t.completions`에 `{item, from: itemBase, to: snapshot}`을 남긴다(`:826`). `itemBase`가 `baseSeq` 뒤에 완료된 **다른** 항목의 결과를 경로별로 덮는다(`:739-744`, `git.overlay` `src/git.js:120-141`: 임시 index에 `update-index -z --index-info`로 쓰고, 지워진 경로는 mode 0으로 뺀다). 구현(`:764`), 관문 뒤(`:748`), 린트 수정(`:914`), `checkTestFiles`(`:843`)가 모두 이 기준을 쓴다. 허용 없는 변경은 삭제가 아니라 앞 항목의 완료 내용으로 복구된다(`restoreFile`이 덮은 tree를 기준으로 씀). 4③의 "같은 id는 baseTree 유지"도 그대로다. 테스트 `수정1차-1` 3개 + 내 재현 통과 |
| 중재 2 (디렉터리를 testFiles로 인정) | 해소 | `checkTestFiles`가 `fs.statSync().isFile()`와 `git.isFile`(`cat-file -t` = `blob`)로 확인한다(`src/runner.js:848-854`, `src/git.js:95-99`) |
| 중재 3 (기준 누락 = 0건, 깨진 JUnit 허용) | 해소 | `parseJUnit`이 루트 중복·짝 없는 닫기·중첩 케이스·루트 뒤 요소를 null로 돌린다(`src/testreport.js:87-129`). `judgeReport`는 기준이 없거나 `baseline.error`면 실패한다(`:170`). 기준 이벤트에 사유가 남는다(`src/runner.js:1069-1072`, `1087`, `1093`). 실제 Node 보고의 스위트 안 실패도 계속 인식한다(테스트로 확인) |
| 중재 4 (같은 이름 케이스의 skip·todo) | 해소 | 식별자별 건수 `Map`으로 비교한다(`src/testreport.js:196-205`). 실제 `node --test` 회귀 테스트 통과 |
| 중재 5 (관문 명령 뒤 변경 검사) | 해소 | `gateEnforce`를 검증·재검증(`src/runner.js:809`, 성공 여부와 무관하게 실패 +1), 린트 자동 수정·린트(`:874`, `:888`), 시작 기준(`:728`, 기록만 하고 실패로 세지 않음) 뒤에 부른다. `allowProtected` 의미는 그대로다 |
| 중재 6 (보고 파일이 저장소 안) | 해소 | `reportPath`가 실제 경로로 저장소 밖인지 확인하고, 아니면 `os.tmpdir()/logpose-reports/<id>`를 쓴다. 둘 다 안 되면 사유를 남기고 실패한다(`src/runner.js:1121-1136`). `outside`는 `..` 경로 요소만 밖으로 본다(`src/testreport.js:45-48`) |
| 중재 7 (잔액을 올려서 전달) | 해소 | 백만분의 1달러 단위로 내림하고, 그보다 작은 잔액이면 호출 전에 막는다(`src/runner.js:971-976`) |

### 새 회귀 확인 (통합 차단 없음)

- 관문 뒤 검사가 늘어 기존 흐름 테스트(전체 흐름, 린트 수정, 재계획, 요구 변경, 문서화)가 깨지지 않았다. 104개 모두 통과했다.
- 요구 변경으로 완료 고정이 풀린 항목은 `newItem(…, {costUsd, calls})`로 `baseTree`·`baseSeq`가 비워지고, 다시 시작할 때 새로 잰다(`src/runner.js:593`, `704-707`). 그래서 이전 `completions`가 잘못 덮이지 않는다.
- 재계획 없이 차례로 도는 항목은 시작 때 `baseSeq = completions.length`라서 덮을 것이 없다. 기존 동작과 같다.
- README가 흐름 절(`README.md:47-49`)과 변경 검사 시점(`:93-96`)에 새 동작을 적고 있다.

### 후속 권고 (통합을 막지 않음, 1차 권고 1~5에 더해)

1. **[중간] 오류가 난 시작 기준은 같은 id에서 다시 잴 길이 없다.** `newItem`이 `baseline`을 오류째로 이어받는다(`src/runner.js:141`). 그래서 한 번의 시간 초과나 잘못 적은 `testAll` 때문에 그 항목은 재계획 뒤에도 `항목 시작 기준을 알 수 없어 비교할 수 없음`으로 계속 실패한다. 실행 중에는 `testAll`도 바꿀 수 없다. 기준을 막지 않고 통과시키지 않는 쪽(fail-closed)은 맞다. 다만 기준 오류 때는 반복 실패 대신 `blocked`로 사유를 보이고, 사용자가 설정을 고쳐 다시 재는 경로를 둘 것을 권한다.
2. **[낮음] 덮은 경로가 이어지는 항목의 예전 변경을 가린다.** 재계획 전에 T1이 `add.js`에 우회 표시를 넣어 실패하면, 그 표시는 되돌려지지 않은 채 남는다. 그 뒤 앞에 들어온 T0가 같은 `add.js`를 고쳐 끝나면, T1의 기준이 T0의 완료 내용(우회 표시 포함)이 되어 T1 diff에서 그 줄이 사라진다. `be92a56`(재계획 때 baseTree를 다시 잼)보다 나빠지지는 않았으므로 회귀는 아니다. 덮을 때 이어지는 항목이 같은 경로에 남긴 추가 줄은 우회 표시 검사에 남길 것을 권한다.
3. **[낮음] 관문 명령이 테스트 패턴 아래에 만든 부산물도 위반으로 잡힌다.** `.gitignore`에 없는 `tests/__pycache__/`나 새 스냅샷이 그 예다. 그러면 항목이 반복 실패한다. `M1a.md` 수정 1차의 남은 제한에 적혀 있다. 비Node 저장소를 쓸 때 README 설정 절에 `.gitignore` 안내를 넣을 것을 권한다.
4. **[정보]** `os.tmpdir()/logpose-reports/`의 보고 파일은 앱이 지우지 않는다(수정 1차에 적힘).

## 3차

**판정: REVIEW_PASS**

- 대상: `M1a-orch.md` "중재 2차" 4건, `M1a.md` "수정 2차", 현재 작업 트리. 이전 차단의 해소와 수정 2차가 만든 새 회귀만 봤다. 상대 검토 파일과 출력은 보지 않았다.
- 실행한 검사:
  - `npm test` → **tests 109, pass 109, fail 0** (exit 0). 2차 104개 + 새 5개(`test/m1a.test.js` 수정2차-1·2·4 4개, `test/testreport.test.js` 수정2차-3 1개).
  - 1차 B1 재현 스크래치 테스트(저장소 밖) 재실행 → **1/1 통과**. T0 `done`, `test/t0.test.js` 남아 있음, 위반 없음, T1 실패 0, 작업 `done`. 수정 2차의 줄 단위 비교가 1차 해소를 되돌리지 않았다.
  - 새 `parseJUnit`이 실제 Node 보고를 깨뜨리지 않는지 확인: 설치된 Node로 임시 폴더에서 `node --test --test-reporter=junit`을 실행했다(exit 1). 스위트 이름에 `<a> & "q"`, 실패 케이스 이름에 `<!-- c --> <testcase name="fake"/>`, 실패 메시지에 `<b>]]>`·`<c><!--`를 넣고, skip 사유에 `<x>`를 넣었다. → `parseJUnit`이 null 없이 케이스 4건을 `fail`·`pass`·`skip`·`todo`로 읽고, 주석·태그 모양 글자를 케이스로 세지 않았다.

### 이전 차단의 해소 (중재 2차)

| 차단 | 결과 | 근거 |
|---|---|---|
| 1. 앞 항목이 같은 파일을 고치면 이어지는 항목의 우회 표시가 묻힘 (4③) | 해소 | `itemBase`가 덮은 기준(`tree`)과 원래 시작 tree(`lines`)를 함께 돌려준다(`src/runner.js:750-755`). `itemEnforce`가 파일 단위 판정·복구는 덮은 기준으로, 추가된 줄(우회 표시)은 원래 시작 tree로 비교한다(`:758-761`, `enforce`의 `linesBase` `:1187-1191`). 구현(`:781`), 관문 뒤(`:764-766` → 검증·재검증 `:826`, 린트 자동 수정 `:900`, 시작 기준 `:736`), 린트 수정 호출(`:940`)이 모두 이 경로를 쓴다. 앞 항목이 새로 넣은 우회 표시는 그 항목 검사에서 먼저 막힌다(`checks.checkDiff`가 되돌리지 않은 파일의 추가 줄을 모두 검사, `src/checks.js:152-165`). 따라서 원래 시작 tree 대비 남은 표시는 이어지는 항목 몫이라는 설명이 맞다. 테스트 `수정2차-1` 통과 |
| 2. 심볼릭 링크를 testFiles 근거로 인정 (2·15) | 해소 | `checkTestFiles`가 `lstatSync`(링크 자체)와 `realpathSync`(부모 링크까지)를 함께 본다. 실제 위치가 저장소 밖이거나 링크면 거절한다(`src/runner.js:868-879`). 스냅샷 확인 `git.isFile`은 `ls-tree -z`로 모드 `100644`·`100755`만 인정한다(`src/git.js:98-108`, 링크 `120000` 제외, `--literal-pathspecs`). 테스트 `수정2차-2`(외부 파일 링크, 외부 폴더 링크 아래 파일, 내부 파일 링크) 통과 |
| 3. JUnit 주석·상태 태그 구조 (7) | 해소 | 선언과 주석을 먼저 지우고, 남은 `<!`·`<?`는 거절한다. 태그 전체를 스택으로 짝 맞추고 `PARENTS` 규칙으로 부모를 검사한다. 읽을 수 없는 `<`와 루트 밖 글자도 거절한다(`src/testreport.js:65-137`). 위 실제 Node 보고 확인과 기존 실제 실행 테스트(`M1a-7`, `수정1차-3·4`)가 정상 보고 인식을 지킨다 |
| 4. 보고 목적지까지 저장소 밖 (6) | 해소 | `reportPath`가 실행마다 `mkdtempSync`로 새 폴더를 만들고 부모와 새 폴더의 실제 위치를 다시 확인한다(`src/runner.js:1150-1164`). 실행 뒤 `safeReport`가 목적지가 링크가 아닌 일반 파일이고 실제 위치가 저장소 밖인지 확인한다. 아니면 보고 없음으로 실패한다(`:1094-1098`, `:1167-1176`). 테스트 `수정2차-4` 2개와 `수정1차-6` 통과 |

### 새 회귀 확인 (통합 차단 없음)

- 줄 단위 비교를 원래 시작 tree로 바꿔도, 덮은 경로의 파일 단위 판정·복구는 그대로 덮은 기준을 쓴다. 그래서 1차 해소(앞 항목 결과 보존, 승인된 보호 파일 유지, 허용 없는 변경은 앞 항목 완료본으로 복구, 테스트 재사용 근거)는 유지된다. `수정1차-1` 3개와 내 재현이 통과한다.
- 재계획 없이 차례로 도는 항목은 `lines === tree === baseTree`라서 기존 동작과 같다.
- `git.isFile`이 `cat-file -t`에서 `ls-tree` 모드 확인으로 바뀌었지만, 하위 폴더 경로·한글 경로(`-z`)에서도 기존 testFiles 테스트(새 파일, 재사용, .gitignore, 디렉터리)가 모두 통과한다.
- 문서 단계 변경 검사(`stepDocs`)는 바뀌지 않았다.

### 후속 권고 (통합을 막지 않음, 이전 회차 권고에 더해)

1. **[낮음] 실행마다 보고 폴더가 하나씩 생긴다.** 로그 폴더나 임시 폴더 아래에 생기며, 항목·단계 수에 비례해 쌓인다. 정리 정책은 중재대로 후속이다. 작업이 끝나면 지우거나, 로그 보존 기간과 묶을 것을 권한다.
2. **[낮음] 저장소 안 파일을 가리키는 링크도 testFiles로 받지 않는다.** 테스트를 링크로 관리하는 저장소는 드물지만, 계획 검사 단계에서 미리 알려 주면(구현 뒤 실패로 알게 되는 대신) 재시도 비용이 줄어든다.
3. **[정보]** 2차 후속 1(오류 난 시작 기준을 다시 잴 길 없음)과 3(관문 부산물)은 중재대로 후속으로 남아 있다.

## 4차

**판정: REVIEW_PASS**

- 대상: `M1a-orch.md` "중재 3차"(상대 경로 회귀, 조건 2), `M1a.md` "수정 3차", 현재 작업 트리. 직전 차단의 해소와 수정 3차가 만든 새 회귀만 봤다. 상대 검토 파일과 출력은 보지 않았다.
- 실행한 검사:
  - `npm test` → **tests 113, pass 113, fail 0** (exit 0). 3차 109개 + 새 4개(`test/m1a.test.js:833`, `:863`, `test/testreport.test.js:203`, `test/checks.test.js:79`).
  - 1차 B1 재현 스크래치 테스트(저장소 밖) 재실행 → **1/1 통과**(T0 결과 보존, T1 실패 0, 작업 `done`).

### 직전 차단의 해소

| 차단 | 결과 | 근거 |
|---|---|---|
| `./test/existing.test.mjs` 같은 상대 표기 testFiles를 저장소에 있어도 거절 (2) | **해소** | `repoPath`가 `./`, 중간의 `.`, 겹친 `/`를 지우고, `..`나 절대 경로는 바꾸지 않는다(`src/testreport.js:49-54`). 비교 지점 세 곳이 모두 `testFilesOf`(정규화 + 중복 제거, `src/runner.js:87`)를 쓴다: `checkTestFiles`(`:859`), node 판정(`:825`), 변경 검사의 테스트 허용(`:1195`). `judgeReport`도 들어온 경로를 맞춘다(`src/testreport.js:203`). `git.isFile`은 입력을 같은 규칙으로 맞춘 뒤 `ls-tree` 출력과 대조한다(`src/git.js:100-110`). 저장된 계획 값을 바꾸지 않고 비교할 때 맞추므로 예전 작업 JSON에도 적용된다. 테스트: 기본·node 판정 각각에서 `./` 재사용 → `기존 테스트 재사용`, `./` 새 작성 → 위반 없이 `이 항목에서 추가·변경`(`test/m1a.test.js:833-861`). 저장된 `['./test', './test/link.test.mjs', './test//existing.test.mjs']`는 디렉터리·링크만 거절된다(`:863-885`) |

### 새 회귀 확인 (통합 차단 없음)

- 정규화가 거절을 느슨하게 만들지 않는다.
  - `..`나 절대 경로는 `repoPath`가 그대로 두고, 계획 검사 `pathProblem`도 그대로 거절한다(`test/checks.test.js:79`).
  - 계획 검사를 통과하는 경계값 `.`은 정규화하면 빈 문자열이 된다. `testFilesOf`는 빈 값을 걸러내지 않으므로, `checkTestFiles`에서 `path.join(repo, '')` = 저장소 폴더 → `일반 파일이 아님`으로 거절된다(`src/runner.js:868-879`). `feature`·`fix`의 testFiles가 비어 통과하는 우회는 없다. 테스트 허용 목록의 빈 glob과 판정의 빈 경로도 어떤 파일과도 맞지 않는다.
- 링크·디렉터리·저장소 밖 실제 위치·.gitignore 거절과 한글·하위 폴더 경로 테스트(2·3차)가 모두 그대로 통과한다.
- 보호 파일 승인(`allowProtected`)의 경로 비교는 중재대로 바뀌지 않았다.

### 후속 권고 (통합을 막지 않음, 이전 회차 권고에 더해)

1. **[낮음] `tests`(테스트 수정 허용 glob)는 정규화하지 않는다.** `./test/*.js`처럼 적으면 변경 경로 `test/a.js`와 맞지 않아 테스트 변조로 되돌려진다. 이 동작은 `be92a56`부터 있었다. testFiles와 같은 표기 규칙을 계획 검사나 비교 지점에 맞출 것을 권한다.
2. **[낮음] 계획 검사가 `.` 한 글자를 testFiles로 받는다.** 완료 때 디렉터리로 거절되므로 안전하다. 다만 계획 단계에서 미리 거절하면 구현 호출 한 번을 아낄 수 있다.
3. **[정보] M1a 최종 판단:** 1차 차단 B1과 중재 1~3차의 모든 차단이 해소됐고 통합을 막는 회귀는 없다. 남은 권고는 1차 1~5, 2차 1~4, 3차 1~3, 4차 1~2이며 모두 후속 처리 대상이다.
