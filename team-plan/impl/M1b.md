# M1b — 같은 테스트의 실패와 통과 확인 (M–L)

작업 / 상태 / 담당: M1b / 진행 / 오케스트레이터 sol · 구현 opus · 검증 opus-review + sol-review (Herdr 워크스페이스 `m1b`)
목적: 실제로 실행된 테스트가 어느 동작의 실패를 재현하고, 수정 뒤 그 같은 케이스가 통과했는지 앱이 판정하고 보여 준다.
비범위: 요구별 진척 화면 전체(M3), 문서 양식(M4), 교차 검토(M5). Node 외 러너 프로필(후속).
소유 대상 / 작업 위치: `src/*.js`, `ui/*`, `test/*`, `README.md`, `docs/design-harness-codebase.html` / 저장소 `<repo>` main 작업 트리 직접 수정
기준 버전: `d49862a`
근거 문서(읽기만): `team-plan/PLAN-final.md`의 F2·M1b, `team-plan/BRIEF.md:69-73`(slugify 사례), M1a 후속 권고(`team-plan/impl/M1a-orch.md` 반환), `team-plan/RESEARCH.md`.
기본값(사용자 미결정 → PLAN-final 추천안): 첫 저장소는 대표 Node 저장소, 필수 검사는 테스트·린트·(해당 시) 타입 검사. 필수 검사 누락·기존 실패는 기본 차단, 명시 승인한 예외만 `검증 제한`으로 기록.

## 완료 조건
1. **Node 프로필.** 저장소 설정에 프로필 `node`를 둔다: 사용자가 승인한 테스트 명령·린트 명령·(선택) 타입 검사 명령과 테스트 실행 경로(예: `test/`). 프로필은 작업 생성 화면에서 고르고 승인하며, 필수 검사(테스트·린트, 타입 검사를 켰으면 타입 검사)가 비어 있으면 작업을 시작하지 않는다. M1a의 `testReport: 'node'`는 이 프로필로 흡수한다(예전 설정은 읽을 때 변환).
2. **실행 인수 구성.** 계획 항목은 테스트 경로와 케이스 참조(`testCases: [{file, name}]`, name은 `node --test`의 테스트 이름 전체 경로)를 적는다. 앱이 이것으로 `node --test --test-name-pattern=...` 등 실행 인수를 만든다(에이전트가 명령 문자열을 쓰지 않음). 패턴 이스케이프와 정확 일치를 테스트로 확인한다.
3. **결과 분류.** 실행 결과를 `파일 없음`, `실행 오류`(구문·import 오류·프로세스 비정상 종료), `대상 0건`(패턴에 맞는 케이스 없음), `단언 실패`, `통과`로 구분한다. 단언 실패만 "실패 재현"으로 인정한다.
4. **실패→통과.** `feature`·`fix` 항목: 구현 전(테스트만 추가·수정한 상태, 또는 항목 시작 기준)에 지정 케이스가 **단언 실패**로 실패해야 하고, 구현 뒤 **같은 케이스**가 통과해야 완료된다. 테스트 준비 호출(선택)은 같은 세션에서 승인된 테스트 파일만 쓴다. `refactor`는 변경 전후 동작 동일(같은 케이스 전후 통과), `config`는 재현 가능한 검사 명령, 이미 충족된 요구는 기존 검사 결과 연결로, 각각 유형별 증거를 남기고 따로 집계한다(PLAN-final F2).
5. **린트 회귀.** 린트 수정이 회귀를 만든 예제(slugify 사례 기반)는 항목 재검증과 프로젝트 재검증에서 완료가 막힌다. 테스트로 보인다.
6. **기본 차단과 검증 제한.** 필수 검사 누락이나 기존 실패(항목 시작 때 이미 실패하던 케이스)는 기본 차단한다. 사용자가 화면에서 사유를 적어 명시 승인한 예외만 진행하며 `검증 제한`으로 기록·표시한다. M1a의 "원인 미분류" 표시는 실제 케이스 단위 분류로 대체한다.
7. **오류 안내.** 실패·오류에는 위치(파일:줄)·규칙(린트 규칙 ID 등)·도구가 제공하는 해결법(있을 때)을 화면과 다음 구현 프롬프트에 보여 준다.
8. **M1a 후속 중 범위 안.** 시작 기준 오류 뒤 재측정 경로, 사용자 지정 reporter 옵션 처리(앱이 붙이는 보고 형식과 충돌 시 거절 또는 병합), 이전 실패 세부 정보 보존.
9. 기존 테스트 전부 통과(M2 격리 공간 위에서 동작). README·기술 문서(설정·프로필, 판정 표, 알려진 한계, 로드맵, 변경 이력) 갱신. M2의 "검증 제한(케이스 단위 확인 없음)" 표시는 이 마일스톤 판정이 적용된 작업에서 걷어 낸다.

## 금지
- 이 저장소(logpose)의 git 상태를 바꾸는 명령 금지(메인이 통합 커밋). `git status`, `git diff`, `git log`는 된다. 테스트가 임시 폴더 저장소에서 git을 쓰는 것은 코드·테스트 안에서만.
- 소유 대상 밖 파일 수정 금지. 기록은 `team-plan/impl/` 아래 지정 파일에만. 하위 에이전트 금지. 의존성 추가 금지.

## 반환 (구현 담당이 작성)
- 상태 / 바뀐 파일과 요약 / 테스트: 명령, 결과(개수) / 이월·남은 제한

### 1차 (2026-12-14, 기준 `d49862a`, main 작업 트리, git 상태 변경 없음)

**상태**: 완료 조건 1–9 구현, 검증 대기. 재현·단위 테스트(`test/m1b-units.test.js`, `test/m1b.test.js`)를 먼저 쓰고 구현했다. 설계 절은 이 파일에 없어 따로 쓰지 않았다.

**바뀐 파일과 요약**
- `src/testreport.js`: 케이스 실행 인수 — `testFlags`(승인한 테스트 명령의 옵션만, 경로 인수 제거)·`namePattern`(` > ` 전체 경로 → node가 맞추는 공백 이음, 정규식 이스케이프, `^…$`)·`caseCommand`(작은따옴표 인수). 분류 `classifyCases`/`resolveProbe`(패턴 없는 확인 실행으로 대상 0건·조기 종료 구분)/`classifyFailures`(시작 기준 실패). junit 실패 본문 보존(`failure.type/message/text`), `&amp;quot;` 이름 복원, `judgeReport(…, allowFail)`(승인한 기존 실패만 허용). reporter·이름 패턴·only·shard·watch 옵션 충돌 검출(`reporterConflicts`), `withNodeReport`는 충돌 시 거절(병합 안 함).
- `src/diag.js`(새): 린트·타입 검사·테스트 출력에서 위치(파일:줄:열)·규칙·해결법(`help:`/`hint:`/eslint `--fix`) 읽기, junit 스택·기대/실제 값, 격리 공간 절대 경로를 저장소 상대로 줄임.
- `src/checks.js`: `profile`·`testDir`·`typecheck`·`typecheckOn` 설정, `upgradeConfig`(예전 `testReport: 'node'` → node 프로필, `legacyReport`), `configErrors(config, waivers)`(테스트 필수·예외 불가, 린트·켠 타입 검사는 사유 있는 예외만), 계획 검사(node 프로필: feature·fix·refactor·satisfied는 `testCases` 필수·`testDir` 안·빈 단계 금지, config·chore는 검증 명령, `satisfied` 유형 추가, `test-locked` 위반 종류).
- `src/runner.js`: 생성 때 프로필 승인(`approveProfile`)·예외(`waivers`) → `t.limits`·`profileApproval`·승인 기록 `profile-approve`. 단계 `red`(실패 재현) + 같은 세션 `prepare`(테스트 준비, 승인된 테스트 파일만, 밖은 되돌림+실패), 재현 뒤 케이스 파일 잠금(`test-locked`, 재현 tree로 복원). 유형별 판정·근거(`fail-to-pass`(start/prepare)·`same-before-after`·`existing-result`·`check-command`·`no-case`), `evidenceTally`, `limitText`. 재검증 = 항목 재검증(같은 케이스) + 프로젝트 재검증(전체 실행 보고 + 타입 검사). 시작 기준: 기존 실패 케이스 분류·차단(`blockKind: 'prefail'`), 측정 불가 차단(`baseline`), 다시 시도 = 재측정, `prefail-waive {text}`로 사유 예외. 실패 이력(`history`)에 케이스·진단 보존, 다음 구현/린트 수정 프롬프트에 위치·규칙·해결법. node 프로필에서 `원인 미분류` 제거.
- `src/prompts.js`: `prepare` 프롬프트, 항목 스키마 `testCases`, 프로필별 항목 규칙, 구현 프롬프트에 지정 케이스·잠금 안내, `lintFix`에 진단 목록.
- `src/store.js`: 작업 로드·저장소 설정 읽기 때 `upgradeConfig`. `src/server.js`: `verifyLimit: limitText(t)`(케이스 판정이 적용되고 예외가 없으면 null), `evidence`.
- `ui/index.html`·`ui/app.js`·`ui/style.css`: 프로필 선택·테스트 실행 경로·타입 검사(켜기)·빠진 검사 사유·프로필 승인 체크, 막힘 `prefail`(사유 입력 → 예외 승인, 다시 측정)·`baseline`, 진행표 `실패 재현` 열·케이스 분류·위치·해결법·근거 유형, 이벤트의 케이스·진단, 수락 화면 판정 근거 집계와 (있을 때만) 검증 제한.
- 테스트: `test/m1b-units.test.js`(새, 12), `test/m1b.test.js`(새, 11), `test/ui-app.test.js`(+4), `test/checks.test.js`·`test/m1a.test.js`(`testReport: 'node'` 시험을 node 프로필 + 프로필 승인 + 린트 예외로 옮김, node 프로필의 검증 명령 판정 항목은 chore로, 수정1차-3은 시작 기준 측정 불가 차단·재측정으로).
- `README.md`·`docs/design-harness-codebase.html`: 흐름·단계 표, 계획 검사, 케이스 단위 판정 표, 사전 실패, 설정·프로필, API, 화면, 테스트, 알려진 한계, 로드맵, 변경 이력.

**테스트**: `npm test` (= `node --test test/*.test.js`, macOS 네이티브, Node 25.6.1) → tests 205 · pass 205 · fail 0 (약 84초). 기준 버전에서는 178/178.

**이월·남은 제한**
- 케이스 단위 판정은 node 프로필만(jest·vitest·pytest 등 없음). 프로필 없음은 종료 코드 판정 + 검증 제한 표시 그대로.
- 케이스 이름 ` > ` 이음과 node의 공백 이음이 겹치면(이름에 ` > `가 있거나 공백 경계가 같은 다른 케이스) 구분 못 할 수 있음. 케이스는 잎이어야 함. 테스트 명령 옵션 값은 `--opt=값` 형태만 옵션으로 인식.
- 실패 재현은 "지정 케이스가 단언 실패"까지만. 단언의 질(약한 단언, 역검증·변이)은 보지 않음(RESEARCH A3 이월).
- 위치·해결법은 읽을 수 있는 도구 형식(eslint stylish·unix, ruff, tsc, `help:`, node 스택)만.
- reporter 옵션은 병합하지 않고 거절(계획·설정 검사, 실행 때도 거절).
- 예전 `testReport: 'node'` 작업은 읽을 때 프로필로 바꾸되 프로필 승인을 거치지 않았음을 검증 제한으로 표시. 디스크 JSON은 다음 저장 때 바뀜.
- 실제 `claude -p`로 테스트 준비·실패 재현 흐름을 끝까지 돌린 확인은 없음(가짜 에이전트 + 실제 `node --test`·git으로 확인).

### 수정 1차 (2026-12-14, 중재 1차 채택 1–9, main 작업 트리, git 상태 변경 없음)

**상태**: 채택 1–9 수정 완료, 재검증 대기. 항목마다 재현 테스트를 먼저 쓰고(수정 전 11개 모두 실패 확인, UI 1개도 실패 확인) 고쳤다. 후속 방어(도우미·fixture 변조, 단언 품질, 이름 구분자 모호함, 파일 조회 오류 세분화, 후속 문구·화면 항목)는 손대지 않았다.

**항목별 변경 · 재현 테스트 개수** (새 파일 `test/m1b-fix1.test.js` 11개 + `test/ui-app.test.js` 1개)
1. 실행 오류와 단언 실패 구분 — `src/testreport.js`: 단언 실패는 실패 종류 `testCodeFailure`이고 junit 본문의 **첫** `cause`가 `AssertionError`일 때만(`isAssertion`/`firstCause`). `hookFailed`(before·beforeEach 단언 포함)는 "훅 실패 — 본문 미실행" 실행 오류. 케이스 분류·시작 기준 분류가 같은 함수(`failedCase`)를 쓴다. 테스트 2개(실제 node: before·beforeEach 훅·메시지에 ERR_ASSERTION이 든 TypeError·정상 단언 대조와 전체 실행 분류 / fix 흐름에서 훅 실패는 재현 안 됨·구현 호출 없음).
2. 동적 하위 테스트 — `classifyCases`가 계층이 있는 이름이 이름 패턴 실행에 없으면 확인 실행으로 넘기고(`ambiguous`), `resolveProbe(c, report, root)`가 부모까지 실행된 확인 실행에서 파일·전체 계층이 같은 케이스로 판정(`fromHits`, 이웃 케이스 무시). describe·접두어·특수 문자 기존 시험 유지. 테스트 1개(실제 node: `parent > child` 통과·`parent > deep > leaf` 단언 실패·없는 이름은 대상 0건·이웃 실패 무시·describe 케이스).
3. 승인 옵션 값 — `VALUE_OPTS`(Node 25 `node --help`의 값 받는 옵션)로 `testFlags`가 띄어 쓴 값을 보존(`--import ./setup.mjs`, `-r ./x.cjs`, `--test-concurrency 1`), 케이스 실행·확인 실행 모두. 값이 빠진 옵션은 `configErrors`가 거절(`missingValues`), 기준을 오류 문구·README·설계 문서에 밝힘. 테스트 1개(실제 node 실행 통과, 생성 명령 문자열, 값 없는 옵션 거절).
4. 기존 실패 예외 범위 — `waivedCases(t, item)`: 그 항목 시작 기준에서도 실패한 승인 케이스만 `allowFail`. 테스트 1개(T1에서 예외 승인 → 고침 → T2 린트 자동 수정으로 재발 → T2 프로젝트 재검증 실패·재계획).
5. 재계획 뒤 대상 재분류 — `isTarget(t, item, c)`: 이어받은 기준의 측정치는 그대로 두고 대상 여부는 지금 항목의 케이스 참조·테스트 파일로 판정(`prefails`, 시작 기준 분류). 테스트 1개(fix 대상 → 같은 id config 재계획 → 구현 호출 전 `prefail` 차단).
6. 프로젝트 재검증 진단 — `gate`가 판정한 node 실행의 실패도 `classifyFailures`로 분류해 이벤트 `failedCases`·요약·상세에 남기고(승인 예외 제외), `doReverify`가 그 케이스를 실패 메시지와 `fail(…, {cases, diags})`로 넘김 → 이력·진행표·다음 구현 프롬프트. 테스트 1개(전체 재검증에서만 깨진 `test/other.test.js › other`의 `:5` · `ERR_ASSERTION`이 이력·이벤트·두 번째 구현 프롬프트에).
7. 계획 승인 표 — `ui/app.js` `planRow`: "검증 대상" 칸에 케이스 판정이면 지정 케이스(`파일 › 전체 이름`)와 "앱이 실행 인수를 만듦", "고칠 수 있는 테스트" 칸에 테스트 준비가 쓸 수 있는 경로(testFiles·케이스 파일·tests). 계획·재계획 공통. 테스트 1개(`test/ui-app.test.js`, plan·replan).
8. 실패 재현 뒤 테스트 린트 수정 — `runner.redLintFix`: 준비한 테스트에 잠그기 전 승인한 `lintFix`를 돌리고(승인 경로 밖 변경은 되돌림) 바뀌었으면 같은 케이스 단언 실패를 다시 확인한 tree로 잠금. `runner.relock`: 잠근 뒤 `lintFix`·린트 수정 호출이 케이스 파일을 바꾸면 격리 공간을 잠근 tree(구현 제외)로 돌리고 바뀐 케이스 파일만 얹어 같은 케이스 실행 → feature·fix 단언 실패(refactor·satisfied 통과)면 그 tree로 다시 잠그고 구현을 되살림, 아니면 케이스 파일을 잠근 내용으로 되돌리고 `test-locked` 위반·실패. 구현 포함 결과는 실패 재현으로 기록하지 않음. 준비·린트 수정 프롬프트에 린트 명령과 잠긴 테스트 조건을 알림. 테스트 3개(승인 자동 수정 경로 / 에이전트 린트 수정 경로 재확인·구현 되살림 / 구현 없이도 통과하게 바꾼 수정은 되돌림·실패).
9. satisfied 실패 처리 — `fail()`이 satisfied 케이스 항목의 기본 복귀(구현)를 실패 재현 단계(기존 결과 다시 확인)로 바꿈. 통과하면 린트로, 아니면 재계획. 실패 이벤트 문구도 "(기존 결과 다시 확인)". 테스트 1개(린트 실패 2회 동안 구현 호출 0, 재확인 2회, 재계획).

**바뀐 파일**: `src/testreport.js`, `src/checks.js`, `src/runner.js`, `src/prompts.js`, `ui/app.js`, `test/m1b-fix1.test.js`(새), `test/ui-app.test.js`, `README.md`, `docs/design-harness-codebase.html`.

**테스트**: `npm test` (= `node --test test/*.test.js`, macOS 네이티브, Node 25.6.1) → tests 217 · pass 217 · fail 0 · skipped 0 (약 87초). 1차 205 + 수정 1차 12.

**남은 제한**
- `VALUE_OPTS`는 Node 25의 값 필수 옵션 목록을 앱에 둔 것이다. 값이 선택인 옵션(`--inspect` 등)·목록 밖 옵션의 값은 `--opt=값`으로 써야 하고, 띄우면 경로로 보여 빠진다. Node 버전이 바뀌면 목록 확인 필요.
- 동적 하위 케이스는 확인 실행(그 파일 전체, 패턴 없음)으로 판정하므로 그 파일의 다른 케이스도 함께 실행된다(판정에는 세지 않음). 이름 구분자(` > `)·공백 경계가 겹치는 이름은 그대로 후속.
- `relock`은 재확인 실행 동안 격리 공간을 잠근 tree로 잠시 돌렸다가 되살린다(무시 파일은 그대로). 재확인 중 중단·막힘이면 되살린 뒤 멈춘다.
- 잠그기 전 자동 수정은 준비 호출이 있었던 항목(`source: 'prepare'`)에만 돈다. 시작 상태에서 이미 재현된 기존 테스트가 잠근 뒤 린트에 걸리면 `relock` 경로로 처리한다.
- 린트 명령 자체는 실패 재현 단계에서 돌리지 않는다(자동 수정만). 잠근 뒤 린트가 케이스 파일을 가리키면 린트 수정 호출 → `relock`으로 처리.
- 중재 1차의 후속(도우미·fixture 변조, 단언 품질, 파일 조회 오류 세분화, 수락 대기 문구, 꺼진 타입 검사 예외 문구, 폼 초기화, 정적 import 경험, 구형 작업 진행 표시)은 손대지 않았다.

### 수정 2차 (2026-12-14, 중재 2차 차단 1–3 + 작은 문서 정정, main 작업 트리, git 상태 변경 없음)

**상태**: 차단 1–3과 문서 정정 반영, 재검증 대기. Sol 2차의 세 재현을 먼저 테스트로 옮겨 수정 전 3개 모두 실패(2-1은 `accept_review` 도달, 2-2는 `does not provide an export named 'example'` 실행 오류로 되돌림, 2-3은 보호 파일 변경이 남음)를 확인한 뒤 고쳤다. 후속(강제 종료 복구 정보, 무시된 빌드 산출물, 옵션 목록 버전 확장, `afterEach` 문구)은 손대지 않았다.

**항목 · 결과 · 테스트 개수** (모두 `test/m1b-fix1.test.js`에 추가, 3개)
1. 재확인 전후 index 보존 — `runner.relock`이 `git.resetTree`(실제 index에 `read-tree`)를 쓰지 않는다. 잠근 tree와 다른 경로 중 재확인에 얹지 않는 것(구현 등)만 `git.restoreFile`(`git restore --worktree`, index 불변)로 작업 트리에서 잠시 잠근 시점 내용으로 돌렸다가, 실행 뒤 같은 방식으로 현재 내용으로 되살린다(실행이 바꾼 파일 포함). 결과: index(`git ls-files -s`)가 그대로, `git diff --check` 종료 2 유지·`--cached` 0, `node lint.cjs && git diff --check` 린트가 재확인 뒤에도 trailing whitespace로 실패, 구현 내용 보존. 테스트 1개(수정2-1).
2. 승인된 보조 테스트 함께 재확인 — 린트 자동 수정·린트 수정 호출 전 스냅샷(`before`)을 받아, 그 호출이 바꾸고 일반 변경 검사를 통과해 남은 승인된 테스트 경로(`testFiles`·`tests` glob) 파일을 케이스 파일과 함께 잠근 tree에 얹어 재확인한다. 구현 변경은 제외. 결과: `sample`→`example` 양쪽 변경이 구현 제외 코드에서 단언 실패로 재확인되고 다시 잠긴 뒤 린트·재검증 통과, `accept_review`(호출: intent·plan·implement·lint-fix), 위반 없음. 테스트 1개(수정2-2).
3. 검사를 통과한 변경으로만 잠금 갱신 — `itemEnforce`를 `generalEnforce`(테스트 경로·보호 파일·우회 표시, 기존 검사·위반 기록 그대로) + `enforceLock`으로 나누고, `doLint`의 두 경로 모두 순서를 일반 검사 → `relock`(남은 변경만) → 잠금 검사로 바꿨다. 결과: 허용 없이 린트 수정한 `test/setupTests.js`(보호 파일·케이스 파일)는 `protected` 위반으로 실제로 되돌려지고 잠금 재확인·갱신(`red.relocked`) 없음, 재계획 대기에서 파일은 원래 내용. 테스트 1개(수정2-3).
4. 작은 문서 정정 — 설계 문서 알려진 한계의 옵션 표기를 "값을 받는 Node 옵션(`VALUE_OPTS`)은 띄어 써도 되고, 값이 선택인 옵션·목록 밖 옵션만 `--opt=값`"으로, 잠금과 린트 수정 설명(일반 검사 먼저, 승인 보조 테스트 포함, index 불변)과 README의 같은 설명·변경 이력, 설계 문서 테스트 목록·실행 로그·변경 이력을 고쳤다.

**바뀐 파일**: `src/runner.js`, `test/m1b-fix1.test.js`, `README.md`, `docs/design-harness-codebase.html`.

**테스트**: `npm test` (= `node --test test/*.test.js`, macOS 네이티브, Node 25.6.1) → tests 220 · pass 220 · fail 0 · skipped 0 (약 89초). 수정 1차 217 + 수정 2차 3.

**남은 제한**
- 재확인 중에는 작업 트리 파일을 잠시 잠근 시점 내용으로 바꾼다(index는 그대로). 실행 중 프로세스가 강제 종료되면 되살리기 전 상태가 남을 수 있다(정상 중단·막힘·예외는 `finally`로 되살림) — 중재 2차 후속.
- 함께 재확인하는 보조 파일은 "이번 린트 수정 호출(또는 자동 수정)이 바꾼 승인된 테스트 경로"만이다. 앞선 구현 호출이 바꾼 승인 보조 파일은 잠근 시점 내용으로 재확인한다.
- 보호 파일인 케이스 파일은 `allowProtected` 허용이 없으면 린트 수정으로 고칠 수 없다(되돌리고 실패, 기존 보호 규칙 그대로).
- 수정 1차의 남은 제한(`VALUE_OPTS` 버전 의존, 동적 하위 케이스 확인 실행 범위, 이름 구분자 모호함 등)은 그대로.

### 수정 3차 (2026-12-14, 중재 3차 차단 1–3, main 작업 트리, git 상태 변경 없음)

**상태**: 차단 1–3 반영, 재검증 대기. 검토의 재현을 먼저 테스트로 옮겨 수정 전 4개 모두 실패를 확인했다(3-1a·1b: 우회 주석이 든 테스트가 다시 잠겨 구현 반복 실패, 3-2: 중단 뒤 `test-state.txt`가 `during-probe`로 남음, 3-3: `config/default.cjs` 처리에서 막힘). 후속(보조 파일 이후 잠금, 강제 종료 복구, 무시된 빌드 산출물)은 손대지 않았다.

**항목 · 결과 · 테스트 개수**
1. 위반이 남은 파일은 다시 잠그지 않음 — `doLint`의 자동 수정·린트 수정 호출 두 경로 모두 일반 검사 결과(`gv`)를 `relock`에 넘긴다. 바뀐 케이스 파일이나 함께 얹을 보조 파일에 위반이 남아 있으면(되돌리지 않는 `suppression` 등) 재확인·재잠금 없이 케이스 파일을 잠근 내용(`red.tree`)으로 되돌리고 `test-locked`를 기록, 기존 위반(우회 표시)도 그대로 기록하고 린트 실패로 센다. 결과: 린트 수정 호출이 `// eslint-disable-next-line no-var`를 넣은 경우 다음 린트 수정 호출이 주석 없이 고쳐 한 번만 다시 잠그고 수락 대기(재확인 이벤트 1회, `suppression`·`test-locked` 기록), 첫 실행만 우회 주석을 넣는 자동 수정기도 다음 자동 수정 결과로 다시 잠그고 수락 대기. 테스트 2개(수정3-1a·1b, `test/m1b-fix1.test.js`).
2. 일반 중단에서 재확인 변경 정리 — `relock`의 `finally`가 중단(halt)·예외 여부와 무관하게 재확인 뒤 스냅샷을 찍어 작업 트리 전체를 재확인 직전 tree로 되돌린다(실행이 바꾼 파일 포함). 루프가 끝난 뒤 `finishAbort`가 미완료 패치를 남기므로 패치에는 원래 상태만 들어간다. 결과: 재확인 중 테스트가 `test-state.txt`에 `during-probe`를 쓴 직후 실제 `runner.act(abort)` → `aborted`, `test-state.txt`는 `original`, 구현(`slugify.js`)·린트 수정한 테스트 되살아남, index(`git ls-files -s`) 불변, 미완료 패치 변경 목록·본문에 `test-state.txt` 없음·구현 변경 있음. 테스트 1개(수정3-2).
3. 파일↔디렉터리 왕복 — 경로별 `restoreFile` 교체를 `git.pickPaths`(잠근 tree에 케이스·보조 파일만 현재 내용으로 얹은 tree, 임시 index) + `git.checkoutTree`(임시 index에 from tree를 읽고 `read-tree -u --reset to`)로 바꿨다. git이 파일↔디렉터리 교체 순서를 처리하고 격리 공간 index는 쓰지 않으며 무시 파일은 건드리지 않는다. 결과: 구현이 `config`→`config/default.cjs`, `config/default.cjs`→`config`로 옮긴 두 방향 모두 린트 수정 뒤 재확인 성공·수락 대기, 구현 구조 보존, index 불변. 단위 테스트는 중첩 디렉터리 양방향 왕복·스테이징된 사용자 index 보존·무시 파일 보존·`pickPaths` 추가/삭제를 확인. 테스트 2개(수정3-3 흐름 `test/m1b-fix1.test.js`, 수정3-3 단위 `test/m1b-units.test.js`).
4. 문서 — README 린트 재확인 설명·변경 이력, 설계 문서 잠금과 린트 수정 절·테스트 목록·실행 로그·변경 이력(0.11).

**바뀐 파일**: `src/git.js`(`pickPaths`, `checkoutTree` 추가), `src/runner.js`(`relock`, `doLint`), `test/m1b-fix1.test.js`, `test/m1b-units.test.js`, `README.md`, `docs/design-harness-codebase.html`.

**테스트**: `npm test` (= `node --test test/*.test.js`, macOS 네이티브, Node 25.6.1) → tests 225 · pass 225 · fail 0 · skipped 0 · cancelled 0 (약 91초). 수정 2차 220 + 수정 3차 5.

**남은 제한**
- 재확인 중 프로세스가 강제 종료되면 작업 트리가 구현 제외 상태로 남을 수 있다(정상 중단·막힘·예외는 `finally`로 되살림) — 2차 후속 그대로.
- 되살리기는 재확인 직전 스냅샷(무시 파일 제외) 기준이다. 재확인 실행이 무시 경로(`.gitignore`)에 만든 산출물은 그대로 남는다 — 2차 후속(무시된 빌드 산출물).
- 위반이 남은 경우 케이스 파일만 잠근 내용으로 되돌리고, 함께 바뀐 보조 파일의 우회 표시는 기존 규칙대로 남겨 다음 호출이 지운다. 재확인한 보조 파일은 이후 구현 호출에서 따로 잠기지 않는다 — 1차 후속 5·3차 후속 14.
- 수정 1·2차의 남은 제한은 그대로.

### 수정 4차 (2026-12-14, 중재 4차 차단 1–2만, main 작업 트리, git 상태 변경 없음)

**상태**: 차단 1–2 반영. 회귀 시험 4개를 먼저 추가해 수정 전 모두 실패를 확인한 뒤 고쳤다. 지시대로 README·설계 문서 등 다른 제품·문서는 바꾸지 않았다(설계 문서 테스트 로그는 수정 3차의 225로 남아 있음).

**수정 전 실패 (실제 실행)**
- 수정4-1 (`test/m1b-fix1.test.js`): 린트 수정이 보조 `test/samples.mjs`의 export를 `example`로 바꾸며 우회 주석을 넣고 케이스 import도 바꿈 → 케이스만 원복되어 다음 구현 호출 뒤 검증이 `does not provide an export named 'sample'`로 실패, 두 번째 린트 수정 호출 없이 `plan_review`(Sol 4차 재현과 같음).
- 수정4-2 (`test/m1b-fix1.test.js`): 구현이 `config` → `config/default.cjs`로 옮기고 무시된 `config/local.env`를 만든 뒤 린트 수정 재확인 → 수락 대기까지 가지만 `config/local.env`가 사라짐(`ENOENT`).
- 수정4-3 (`test/m1b-fix1.test.js`): 승인 보조 `test/fixtures`(파일)를 린트 수정이 디렉터리(`test/fixtures/index.mjs`, 우회 주석)로 바꾸고 그 안에 무시된 `test/fixtures/local.json`이 있음 → 거절이 보조 파일을 되돌리지 않아 막힘 사유가 무시 파일 보존과 무관(`implement 응답이 없음`).
- 수정4-2 단위 (`test/m1b-units.test.js`): `git.ignoredConflicts`가 없음(`TypeError`).

**항목 · 결과**
1. 거절 시 케이스·보조 파일 일관 원복 — `relock`의 거절 두 경로(남은 위반, 구현 제외 재확인 실패)가 공통 `reject()`를 쓴다. 케이스 파일은 잠근 내용(`red.tree`), 같은 린트 호출이 바꾼 승인 보조 파일은 호출 전(`before`) 내용으로 한 tree(`git.pickPaths` 두 번)를 만들어 `git.checkoutTree`로 한꺼번에 작업 트리만 바꾼다(index 불변, 파일↔디렉터리 포함). `test-locked`는 케이스 파일에만 기록하고 보조 파일 원복은 실패 메시지에 적는다. 결과: 수정4-1이 `intent, plan, implement, lint-fix, implement, lint-fix` 순서로 두 번째 린트 수정에 도달해 다시 잠그고 수락 대기, `suppression:test/samples.mjs`·`test-locked:test/slugify.test.js` 기록, 최종 케이스·보조 파일 일치.
2. 무시된 로컬 파일 보존 — `git.ignoredConflicts(root, to)`(to에서 그 경로나 상위 경로가 파일이라 전환이 지우는 무시 파일·디렉터리, `ls-files -o -i --exclude-standard --directory` 기준, 디렉터리 안으로 to 파일이 들어오면 안을 개별 확인), `git.stashPaths`/`unstashPaths`(격리 공간 git 디렉터리 안 임시 폴더로 rename 보존·복원, 복원 실패 시 보존 위치를 알리는 오류)를 추가했다. 재확인 왕복은 전환 전에 보존하고 `finally`에서 작업 트리를 되살린 뒤 복원한다(중단·예외 포함). 거절 원복처럼 되돌아오지 않는 전환에서 무시 파일이 걸리면 전환하지 않고 `blocked`로 막으며 사유(걸린 무시 파일과 되돌리지 않은 경로)를 표시한다. 결과: 수정4-2에서 `config/local.env` 내용 보존·index 불변·수락 대기, 수정4-3에서 `blocked`·사유에 `무시된 로컬 파일`과 `test/fixtures/local.json`, 파일 그대로, 단위에서 충돌 목록(`config/local.env`만, 걸리지 않는 `build/`는 제외)·왕복 복원·스냅샷 일치.

**바뀐 파일**: `src/git.js`(`ignoredConflicts`, `stashPaths`, `unstashPaths`), `src/runner.js`(`relock`), `test/m1b-fix1.test.js`(+3), `test/m1b-units.test.js`(+1), 이 반환.

**테스트**: `npm test` (= `node --test test/*.test.js`, macOS 네이티브, Node 25.6.1) → tests 229 · pass 229 · fail 0 · skipped 0 · cancelled 0 (약 91초). 수정 3차 225 + 수정 4차 4.

**남은 제한**
- 보존은 재확인 왕복 동안만이다. 프로세스가 강제 종료되면 무시 파일이 `.git/logpose-keep-*`에 남을 수 있다(강제 종료 복구 후속과 같음). 복원 실패는 하네스 오류 막힘으로 보존 위치를 알린다.
- 거절 원복에서 무시 파일이 걸리면 자동으로 해결하지 않고 막는다(사용자가 옮기거나 지운 뒤 재개). 그때 린트 수정 변경은 되돌리지 않은 채 남는다.
- 재확인 실행이 무시 경로에 새로 만든 산출물, 보조 파일의 이후 잠금, `checkoutTree` 재쓰기·mtime(Opus 후속 15) 등 이전 후속은 그대로.

## 검증·중재
검증 결과는 `M1b-review-opus.md`, `M1b-review-sol.md`에 회차별로, 중재안과 오케스트레이터 반환은 `M1b-orch.md`에 쓴다.

## 메인 통합

## 메인 수정 (중재 5차 차단 2건, 2026-12-14)

- 배경: 추가 승인 회차(수정 4차) 뒤에도 중재 5차 차단 2건으로 BLOCKED. 범위가 좁아 메인이 직접 수정, 두 검증자에게 이 범위의 독립 검증을 맡김.
- `src/runner.js` `relock`: 잠긴 케이스 diff가 없더라도, 일반 변경 검사(gv)가 이 호출의 잠긴 케이스·승인 테스트 변경을 되돌렸으면(restore) 같은 호출이 바꾼 나머지 승인 보조 파일도 호출 전(`before`) 내용으로 되돌리고 실패로 반환한다. 되돌림에 파일↔디렉터리 전환이 필요하고 무시된 로컬 파일이 걸리면 전환하지 않고 막는다(기존 거절 경로와 같은 규칙).
- `src/git.js` `ignoredConflicts`: to tree에서 디렉터리여야 하는 경로 집합을 만들어, 무시된 일반 파일 자리에 디렉터리가 들어오는 전환(파일 → 디렉터리)과 무시된 디렉터리 안 파일의 양방향 전환도 찾는다. 결과 중복 제거.
- 회귀: `test/m1b-fix1.test.js` `메인1`(보호 케이스 + 승인 보조 파일, Sol 5차 재현 기반), `test/m1b-units.test.js` `메인2 단위`(무시된 일반 파일 `config`, `fixtures/data` → 디렉터리 전환 왕복 보존). 수정 전 둘 다 실패, 수정 후 통과.
- 네이티브 `npm test` 231/231, `node --check ui/app.js`, `git diff --check` 통과. 수정 전 사본 `<scratch>`.

## 메인 실제 Claude 스모크 (2026-12-14)

- 임시 저장소(slugify 소문자 버그, `lint.cjs` no-var), node 프로필(`node --test`, `node lint.cjs`, `test/`) 승인, 실제 `claude` sonnet 5.5, 실행 경계 기본.
- 의도 승인 → 계획 승인(fix, testCases 3) → 테스트 준비 호출이 `test/slugify.test.js` 작성 → 실패 재현: 단언 실패 3(`expected 'hello-world' · actual 'Hello-World'` 진단) → 구현(`toLowerCase`) → 검증 같은 케이스 통과 3 → 린트 통과 → 항목 재검증 통과 3 → 프로젝트 재검증 전체 통과 → 검증본 1 → "T1 완료 — 증거: 실패→통과" → 수락 대기("케이스 단위 실패→통과 확인 적용"). 비용 $0.39.

## 메인 수정 2 (중재 6차 차단, 2026-12-14)

- `relock`: 일반 변경 검사가 이 호출의 잠긴 케이스·승인 테스트 변경을 하나라도 되돌렸으면(`undone`), 잠긴 케이스 diff가 남아 있어도 재확인·재잠금하지 않고 같은 호출의 테스트 변경 전체를 기존 `reject()`로 함께 되돌린다(케이스는 잠근 내용, 보조 파일은 호출 전 내용). 메인 수정 1의 별도 분기는 이 규칙으로 합쳤다.
- 회귀 `메인1b`(보호 케이스 + 일반 케이스 + 승인 보조 파일, Sol 6차 재현 기반). 메인 수정 1 코드에서 실패, 현재 통과. `메인1`·`메인2 단위` 계속 통과. 네이티브 `npm test` 232/232.

## 메인 통합 (2026-12-14)

- 오케스트레이터 반환 READY_TO_INTEGRATE (검증 7차). 경과: 검증 1~5차(수정 1~4차, 4차는 상한 뒤 1회 추가 허용) → 메인 수정 1(검증 6차) → 메인 수정 2(검증 7차, Sol).
- 워커 커밋 없음(HEAD `d49862a`). 변경은 소유 대상 안.
- 메인 확인: 네이티브 `npm test` 232/232 두 번 연속, `node --check ui/app.js ui/review.js`, `git diff --check` 통과. 실제 Claude 스모크(위) 실패→통과 판정 확인.
- 후속: 병렬 전체 시험에서 M2 타이밍 불안정(Sol·오케스트레이터 환경), 사전 차단 뒤 재시도 상태, 강제 종료 복구·보존 폴더, 무시 산출물·mtime, 미승인 테스트 경로 호출의 복구 범위, 기술 문서의 테스트 수(225) 갱신, 그 밖 `M1b-orch.md` 후속.
