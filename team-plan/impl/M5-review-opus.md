# M5 독립 검증 — opus (m5-review-opus)

## 1차

**판정: CHANGES_REQUESTED** (통합 차단 1건: 새 시연 테스트가 간헐적으로 실패해 `npm test`가 빨갛게 끝남)

검토 범위: `team-plan/impl/M5.md` 완료 조건 1–6, `git diff 8100da9`(오케스트레이터 몫인 `team-plan/STATUS.md`는 내용 검토에서 뺌), 미추적 M5 신규 파일 `src/review.js`·`test/m5.test.js`(`team-plan/impl/M5-orch.md`는 오케스트레이터 파일이라 읽지 않음). 지침 파일 `README.md`와 근거 문서 `team-plan/PLAN-final.md`의 F5·U7·M5 절도 읽었다. 다른 검증자의 결과 파일과 대화는 읽지 않았다. 코드와 git 상태는 바꾸지 않았다. 앞뒤 `git status --porcelain`이 같았다. 재현 스크립트와 감시 바이너리는 저장소 밖 scratchpad(`<scratch>`)에만 두었다.

검증 세션 ID: `<session>` (Opus 5.5)

### 가짜 바이너리만 쓰도록 한 근거

- **호출 경로 점검(테스트 전).** `grep`으로 확인한 결과는 다음과 같다.
  - `test/m5.test.js`의 `new CodexReviewer`는 모두 `fakeCodex()`가 만든 임시 폴더 안 절대 경로를 쓴다. `fakeCodex()`는 `bin.startsWith(TMP)`를 단언하고, `reviewerOf()`는 `r.bin === fake.bin`을 단언한다. 예외는 `:245` 한 곳뿐인데, 이것도 임시 폴더 안에 없는 파일이라 spawn 실패를 확인하는 용도다.
  - `Runner`는 스스로 실제 codex를 만들지 않는다(`src/runner.js` 생성자). `createServer`는 `runner.reviewer === undefined`일 때만 `CodexReviewer({bin: LOGPOSE_CODEX_BIN || 'codex'})`를 붙인다(`src/server.js:96`). 그래서 기존 `test/m2·m3·m4`의 `createServer` 호출과 `m5.test.js:565`의 `r1`에는 실제 `codex` 백엔드가 붙는다. 다만 그 작업들은 `review: ''`(새 임시 Store라 저장소 설정도 비어 있음)라 호출 경로가 없다.
  - Claude 쪽에서 `ClaudeCliAgent`를 만드는 곳은 모두 임시 폴더의 가짜 `claude` 경로를 쓴다(`m1a:510`, `m2:302·559·1165`). `bin/todo.js`를 띄우는 테스트는 없다.
- **실행 때 차단.** 위 경로가 하나라도 새면 실제 CLI까지 가지 않도록, 매 실행마다 다음을 걸었다.
  - 감시 바이너리 `scratchpad/sentinel/{codex,claude}`를 만들었다. 불리면 `calls.log`에 기록하고 exit 97로 끝난다.
  - `PATH="<sentinel>:$PATH"`와 `LOGPOSE_CODEX_BIN=<sentinel>/codex`를 주었다. `command -v codex`·`claude`가 감시 바이너리를 가리키는 것도 확인했다.
  - 모든 `npm test`·단독 실행이 끝난 뒤 `calls.log`는 **없음(호출 0건)** 이었다.
- **도움말 조회.** 실제 codex는 `codex exec --help`(도움말)와 `codex --version`만 불렀고 검토 호출은 하지 않았다. 실제 claude는 부르지 않았다.

### npm test (직접 실행, 2026-12-14, macOS 네이티브, 감시 바이너리 적용)

| 회 | 결과 | 비고 |
|---|---|---|
| 1회 (전체) | tests 305 · pass 303 · **fail 2** · skipped 0 · cancelled 0 (exit 1, 110초) | ① `test/m5.test.js:210` M5-1 단위(시간 초과) — `ENOENT … child.pid` ② `test/m2.test.js:490` M2-6 — `T4 구현 시작이 5000ms 안에 참이 되지 않음` |
| 2회 (전체) | tests 305 · pass 305 · fail 0 · skipped 0 (exit 0) | |
| 3회 (전체) | tests 305 · pass 305 · fail 0 · skipped 0 (exit 0) | |
| `node --test test/m5.test.js` | 19/19 통과 | |
| M5-1 시간 초과 테스트만 6개 동시 실행 | **2/6 실패** (같은 `child.pid` ENOENT) | 차단 1 근거 |
| M2-6만 4개 동시 실행 | 4/4 통과 | 기존 부하 의존 대기. M5와 관계없음(검토를 켜지 않는 작업). M4 1차와 같은 현상이라 후속 |

### 완료 조건별 확인

| # | 판정 | 근거 |
|---|---|---|
| 1 검토 백엔드 | 충족 | `src/review.js` `CodexReviewer.run()`은 `src/agent.js`와 같은 `run()` 모양이고 `Runner({reviewer})`로 주입한다. 인수 `exec -m … -s read-only -C <격리 공간> --skip-git-repo-check --ephemeral --color never --json --output-schema <임시> -o <임시> -`는 설치된 `codex-cli 0.174.0`의 `codex exec --help`에 모두 있다(`-s` 값 `read-only` 포함). 구조화 출력 `REVIEW_SCHEMA`는 판정 `pass\|dissent\|invalid`이고, 이견마다 `file·line·quote·issue·req`가 필수다. `parseVerdict`가 다시 검사한다. 시간 제한과 중단은 `proc.guard`·`signalGroup`이 맡고, 그룹 종료 뒤에 돌려준다(`reaped`). M5-1 단위 ×3, 검토 중 중단(손자까지 종료, 늦은 응답) 시연으로 확인했다 |
| 2 완료 후보 검토 | 충족(해석 차이 1건은 후속 1) | `stepRunning` 끝·`stepDocs` 통과 → `toCandidate`. 같은 검증본 tree의 판정이 있으면 다시 쓰므로 작업당 한 번 검토한다. 넘기는 자료는 승인 요구, `git.diffPatch(start → 마지막 검증본)`, `reviewEvidence`(완료 항목의 유형·증거·케이스·검사 명령, 문서 검사)다. M5-2 시연은 요청 원문이 들어가지 않는 것도 단언한다. 분류는 `classifyReview`가 통과·유효한 이견·근거 무효·검토 불가 넷으로 나눈다. 검토가 격리 공간을 바꾸면 되돌리고 검토 불가로 분류한다(시연 있음) |
| 3 재시도·사용자 결정 | 충족 | 근거 무효·검토 불가는 `p.attempts.length < 2`일 때만 재시도한다. 비용 상한과 백엔드 없음(`skip`)은 재시도하지 않는다. 필수 검토가 막히면 `accept`를 거부하고(`reviewHold`), `review-retry`(새 판정) 또는 사유 필수 `review-waive`(완료, 승인 기록)를 고른다. 미검토 이력 `reviewState().unreviewed`는 새 Store로 다시 읽어도 남는다(시연). 유효한 이견은 필수 여부와 관계없이 `accept`를 거부하고, `review-accept {text}` 또는 요구 변경으로만 풀린다. 구현 에이전트 호출 수가 1 그대로인 것으로 자동 재구현이 없음을 단언한다. 보류 예외 4종은 `acceptExceptions`에 들어가므로, `acceptMode: exceptions`여도 자동 완료하지 않는다 |
| 4 판정 만료 | 충족 | 판정은 `tree`에 묶인다. `openReview`가 tree가 다른 이전 판정에 `expired`를 기록하고 "판정 만료" 이벤트를 남긴다. `reviewState`는 판정 tree가 지금 후보와 다르면 만료로 본다. 만료면 `accept`를 거부하고 `review-expired` 예외를 단다. M5-4 시연(이견 → 요구 변경 → 검증 실패 → 새 검증본 재검토 통과)에서 `T1.fails.verify === 1`과 `constraintTally().fails.verify === 1`이 남는다. 검토는 자동 검사를 통과한 뒤에만 돌기 때문에 필수 검사 실패를 덮지 않는다 |
| 5 제약 기록 | 충족 | `t.triggers`는 다음을 센다. 위반 종류별(`recordViolations`: protected·suppression 등), 판정 실패 단계별, 실패 케이스 분류별, 문서 검사 실패. `constraintTally`는 검토 시도 분류·만료·미검토·이견 수용, 재시도(항목·검토·문서), 누락(반려), 비용(에이전트+검토), 고정 회귀 사례를 낸다. `constraintReport`는 설정 묶음(모델·검토·제약 해시)별로 같은 표를 만든다. API `GET /api/constraints[?repo=]`, 작업 상세 `review`·`constraints`·`constraintReport`, 화면 `#d-constraints`(미검토 이력 포함)가 있다. M5-5 시연에서 모델 2개 행, 다른 저장소 제외, API를 확인했다 |
| 6 시연·문서 | **미충족(차단 1)** | 시연 항목(유효한 이견·근거 무효·검토 불가 각각, 막힘 → 재시도 1회 → 사용자 결정·미검토 이력, 변경본 변경 → 만료)은 `test/m5.test.js`에 모두 있다. README "교차 검토와 제약 기록" 절(설정·흐름·판정 표·제약 기록)·한계·API·로드맵·변경 이력과 기술 문서도 갱신됐다. 다만 새 테스트 하나가 부하에서 간헐적으로 실패해서, 이번 1회차 `npm test`가 exit 1로 끝났다 |

### 통합 차단 결함

#### 차단 1 — M5-1 시간 초과 단위 테스트가 간헐적으로 실패 (`npm test` 빨강)

- **기준 항목**: (a) 완료 조건 6 "시연 테스트로 보인다. 기존 테스트 전부 통과". 이번 회차에 추가된 테스트가 만든 실패라 (d)에도 해당한다.
- **파일/줄**: `test/m5.test.js:210-223`. 특히 `:216` `timeoutMs: 400`과 `:223` `fs.readFileSync(path.join(fake.dir, 'child.pid'))`.
- **재현 절차**:
  1. 감시 바이너리를 PATH 앞에 둔다.
  2. 아래 명령을 6개 동시에 띄운다(또는 `npm test` 전체를 실행한다).

     ```
     node --test --test-name-pattern="시간 초과면" test/m5.test.js
     ```
- **관찰 결과**:
  - 동시 6회 중 2회가 `Error: ENOENT: no such file or directory, open '…/todo-m5-codex-XXXX/child.pid'`로 실패했다(테스트 시간 약 409ms).
  - 전체 `npm test` 1회차도 같은 이유로 실패했다(3회 중 1회).
- **원인**: 가짜 codex(node 스크립트)는 기동한 뒤 stdin을 다 읽어야 손자를 띄우고 `child.pid`를 쓴다. 부하가 걸리면 여기까지 400ms를 넘기는데, 그 전에 시간 초과로 그룹이 죽어서 `child.pid`가 없다.
  - 제품 동작(시간 초과 → 그룹 종료 → 검토 불가)은 맞다. 이 테스트의 경합 문제다.
  - "손자도 그룹 종료로 끝남"을 확인하는 부분이 이 경우 실행되지 않으므로, 시연 근거로도 불안정하다.
- **최소 수정안**(테스트만 고치고 새 방어 장치는 넣지 않음). 다음 중 하나를 고른다.
  - (가) 이 호출만 `timeoutMs`를 넉넉히 둔다(예: 3000). 단언 `Date.now() - t0 < 8000`은 그대로 둔다.
  - (나) 가짜 바이너리가 `child`를 받으면 stdin을 기다리기 전에 손자를 띄우고 `child.pid`를 쓰게 한다.

  둘 다 동시 실행으로 다시 확인해야 한다. 같은 파일의 "검토 중 중단" 시연(`:540`대)은 이미 `child.pid`가 생길 때까지 기다리는 방식이라 문제없다.

### 후속 (차단하지 않음, 근거와 함께)

1. **인용 확인이 "변경본"을 "바뀐 파일"로 좁힘.**
   - 무엇이 문제인가: `citationCheck`(`src/review.js:184-185`)는 이 작업이 바꾸지 않은 파일의 인용을 무조건 근거 무효로 보고, 사유를 `변경본에 없는 파일 (… 이 작업이 바꾼 파일이 아님)`으로 적는다. M5.md는 "변경본(검증본)"이라는 말을 쓴다(조건 4). 그 뜻대로 읽으면, 후보 tree에 실제로 있는 인용은 근거 무효의 정의("인용이 변경본에 없음")에 맞지 않는다.
   - 재현: `scratchpad/cite-repro.mjs`. 바꾸지 않은 호출부 `calc.js:2`의 `add('1', 2)`를 그대로 인용한 이견을 넣으면 `kind: invalid`가 나오고, 사유는 "변경본에 없는 파일"이다. 그 인용은 후보 tree에 있다(`quoteInCandidate: true`).
   - 차단하지 않는 이유: README `:360`과 기술 문서 `:905`에 "바뀐 쪽을 인용해야 함"이라는 설계 선택으로 적혀 있다. 프롬프트·스키마도 바뀐 파일만 인용하라고 지시한다. 필수 검토면 막힘, 선택이면 `미검토` 예외가 되어 자동 완료를 막으므로, 잘못된 성공 표시는 생기지 않는다.
   - 권고: 사유 문구를 "이 작업이 바꾸지 않은 파일"로 바로잡는다. 다음 회차나 중재에서 다음 둘 중 하나를 정한다.
     - (가) 후보 tree(`readBlob(ws, p.tree, f)`)에 있는 인용은 유효로 본다.
     - (나) 지금 규칙을 유지하고 M5.md의 정의를 좁힌다.
2. **M2-6 부하 의존 대기**(`test/m2.test.js:490`, 5초 벽시계). M5와 관계없고 단독·동시 4회 모두 통과했다. M4 1차 후속과 같은 현상이다.
3. **검토 중에는 "요구 변경"을 누를 수 없음.** `REQ_CHANGE_FROM`(`src/runner.js:88`)에 `review`가 없어서, 검토 시간(기본 600초) 동안은 기다리거나 중단해야 한다. 완료 조건은 이것을 요구하지 않는다.
4. **검토 프로세스는 OS 실행 경계(`sandbox-exec`) 밖에서 돈다.** 다른 실행(M2)은 경계가 없으면 띄우지 않는다(fail-closed). 검토는 `-s read-only`와 앞뒤 `tamperCheck`·격리 공간 tree 비교로 막는다. 구현 반환과 README 한계에 적혀 있다. 실제 codex로 경계를 중첩할 수 있는지는 확인이 필요하다.
5. **요구만 바뀌고 변경본 tree가 같은 경우.** `toCandidate`가 이전 판정을 다시 쓴다(`src/runner.js:2252`). 판정이 이전 요구 버전 기준으로 남는다. 완료 조건은 tree 변경만 만료 사유로 요구한다.
6. **자동 완료 기록에 검토 판정 요약이 없음.** `toAcceptReview`의 자동 완료(`acceptMode: exceptions`)는 `acceptance.review`를 붙이지 않는다. `decide`만 붙인다. 판정은 `t.review.history`에 남아 있으므로 기록이 사라지지는 않는다.
7. **늦은 응답 경로의 집계 누락.** `isStale` 경로는 검토 비용만 더하고 `calls`·`tokens`는 더하지 않는다(`src/runner.js:2334-2341`). 제약 기록의 호출 수가 약간 적게 잡힐 수 있다.
8. **작업 상세를 조회할 때마다 저장소 전체를 다시 집계.** `detail()`이 매번 `constraintReport(store.list(), …)`를 부른다. 지금은 `f8Tally`와 같은 방식이고, 작업이 많아지면 비용이 든다.
9. **기술 문서의 지난 목록.** `docs/design-harness-codebase.html:365`의 "교차 모델 검토 (M5 예정)"는 초기 비범위 목록이다(M2 예정 항목과 같은 목록). 표기만 정리하면 된다.
10. **실제 codex로는 확인하지 않은 부분.** `--json` 이벤트 이름(`thread.started`, `turn.completed.usage`)은 가정이다(반환에 적혀 있음). 다르면 토큰·비용이 0으로만 잡히고 판정에는 영향이 없다. 대표 저장소에서 실제 codex로 한 번 검토해 보는 일은 PLAN-final M5 시연 범위이므로, 통합 뒤 사용자 확인으로 남긴다.

## 2차

**판정: REVIEW_PASS** (중재 1차 차단 1–7 모두 해소, 이번 수정이 만든 새 회귀 없음)

검토 범위:
- `team-plan/impl/M5.md`의 완료 조건과 `### 수정 1차`, `team-plan/impl/M5-orch.md`의 `## 중재 1차`를 읽었다.
- 현재 `git diff 8100da9`와 M5 신규 파일 `src/review.js`·`test/m5.test.js`를 확인했다.
- 다른 검증자의 결과 파일(`M5-review-sol.md`)과 대화는 읽지 않았다.
- 코드와 git 상태는 바꾸지 않았다. 앞뒤 `git status --porcelain`이 같다. 탐침은 저장소 밖 `<scratch>`에만 두었다.

검증 세션 ID: `<session>` (Opus 5.5, 1차와 같은 세션)

### 가짜 실행 파일 고정

- **PATH 고정**: `scratchpad/fakebin2/`를 만들었다.
  - `codex`·`claude`는 감시 스크립트다. 불리면 `calls.log`에 기록하고 exit 97로 끝난다.
  - `node`·`npm`·`git`은 `/opt/homebrew/bin`의 것을 개별 링크했다.
  - `PATH=fakebin2:/usr/bin:/bin:/usr/sbin:/sbin`, `LOGPOSE_CODEX_BIN=fakebin2/codex`로 실행했다.
  - `type -a`로 확인한 결과 `codex`·`claude`는 가짜로만 풀린다. `/usr/bin`에도 실제 `codex`·`claude`는 없고, `git`만 `/usr/bin/git`이 두 번째로 잡힌다.
- **테스트가 직접 넘기는 바이너리**:
  - `new ClaudeCliAgent({bin})`는 모두 `tmp(...)` 임시 폴더 안의 가짜 `claude`다. 위치는 `m1a:510`, `m2:302`(`sleeperClaude`), `m2:559`, `m2:1165`(`probeClaude`).
  - `new CodexReviewer`는 `fakeCodex()`의 임시 절대 경로(`m5:92`, 단언 포함)이거나 존재하지 않는 임시 경로(`m5:246`)다.
  - 기존 `createServer` 호출이 붙이는 기본 백엔드는 위 `LOGPOSE_CODEX_BIN`(가짜)을 가리킨다.
- **결과**: 전체 시험 2회, 동시 재현, 탐침이 모두 끝난 뒤 `fakebin2/calls.log`는 **없음**이었다. PATH의 가짜조차 한 번도 불리지 않았다. 실제 codex·claude 호출은 0건이다.

### npm test (직접 실행, 2026-12-14, macOS 네이티브, 위 고정 환경)

| 회 | 결과 | 종료 코드 | 비고 |
|---|---|---|---|
| 1회 (전체) | tests 315 · pass 314 · **fail 1** · skipped 0 · cancelled 0 · todo 0 (160초) | 1 | `test/m2.test.js:490` M2-6: `T4 구현 시작이 5000ms 안에 참이 되지 않음`. 직후 부하 평균 7.8/11.3(1·5분), 평소 실행보다 50초 느림 |
| 2회 (전체) | **tests 315 · pass 315 · fail 0** · skipped 0 · cancelled 0 · todo 0 (108초) | 0 | |
| M2-6만 4개 동시 | 4/4 통과 | — | |
| 차단 6 대상(`시간 초과면`)만 6개 동시 | **6/6 통과** | — | 1차에서는 같은 조건에서 2/6 실패 |

**환경 제약과 제품 실패의 구분**: 1회차의 M2-6 실패는 환경(부하)에 따른 것으로 본다. 근거는 네 가지다.
- 기존 테스트의 벽시계 5초 대기가 넘친 것이다.
- M5가 꺼진 경로다(검토 설정 없음).
- 1차 1회차, 구현 워커의 `/usr/bin/git` 환경, M4 1차에서도 같은 현상이 있었다.
- 단독·동시 4회 모두 통과했다.

중재 1차가 이미 후속으로 분류한 건이고, 이번 수정이 만든 회귀라는 근거는 없다. 루프백·`ps` 제한 같은 Sol 환경의 제약은 이 기기(네이티브)에는 없었다. M5-5의 실제 루프백 API 시연도 통과했다.

### 차단별 해소 확인

| 차단 | 판정 | 코드 근거 | 독립 재현 (탐침 `probe2/probe.test.mjs`, 6/6 통과) |
|---|---|---|---|
| 1 유효한 이견 보류 해제 | 해소 | `ledger.reviewState().openDissent`는 지금 후보 tree와 같고, 만료·수용되지 않은 가장 최근 `valid` 판정이다. 이 값이 다음 네 곳에 쓰인다. ① `reviewHold`가 맨 앞에서 검사한다(`src/runner.js:2254`). ② `review-retry`가 거부한다(`:749-750`). ③ `review-accept`는 그 판정에 사유를 남긴다(`:772-776`). ④ `reviewException`은 뒤 판정과 관계없이 `review-dissent`를 단다. 화면도 `od`가 있으면 "다시 검토"·"미검토로 수락" 버튼을 숨기고 수락 버튼을 끈다 | 필수와 선택 두 경우 모두 확인했다. 같은 tree에서 `review-retry`와 사유 없는 `accept`가 거부되고 검토 호출은 1회 그대로다. 같은 tree의 `pass` 판정을 직접 덧붙여도 보류와 예외가 남는다. 사유 없는 `review-accept`는 거부되고, 사유를 적으면 완료된다(이견 판정에 사유 기록, 구현 1회). **회귀 대조**: 근거 무효로 막힌 필수 검토는 여전히 `review-retry`로 통과하고 수락할 수 있다 |
| 2 첫 실패를 재시도로 표시 | 해소 | `fail()`은 재계획으로 넘기지 않을 때만 `item.retryArmed`를 세운다. `stepRunning`이 그 항목을 다시 실행할 때만 `retries.items`를 센다(`:1237-1239`). 문서는 `docRetryArmed`로 센다. 검토는 `skip`이 아닌 실제 호출만 센다. 새 작업은 `triggers.retries: {}`로 시작하므로 `known: true`, 0이다. 예전 기록은 `null`/`known: false`로 둔다 | `maxFailures: 1`에서 검증 실패가 나면 재계획으로 가고 구현은 1회다. 이때 `fails.verify` 1, `retries.items` 0이다. `maxFailures: 3`에서 한 번 실패한 뒤 통과하면 `retries.items` 1이다. 재시도가 없는 새 작업은 `known: true, total: 0`이다 |
| 3 제약 변경 전후 합산 | 해소 | `setupOf.rules`에 다음을 넣었다: `testAll`·`testDir`·`lint`·`lintFix`·`typecheck`·`typecheckOn`·`docTemplate`, 사유 있는 예외(`missing-check`) | 같은 저장소·모델에서 `lint: 'true'` 2건은 1행이다. `lint`만 다른 1건을 더하면 2행이 된다(작업 수 [2, 1]) |
| 4 작업별 고정 회귀 사례 | 해소 | `ui/app.js:805-806`은 `constraints.regressions`(이 작업)를 `data-task-regressions`로 작업 표 바로 아래에 둔다. 저장소 목록은 "저장소 고정 회귀 사례"로 따로 둔다 | `test/ui-app.test.js` "M5 화면(수정 1차 차단 4·5)"이 전체 시험에서 통과했다. A·B 작업이 각자 사례만 작업 칸에 보이는 것을 단언한다 |
| 5 비용 상한 | 해소 | `configErrors`는 상한이 있으면 양수 가격을 요구한다(`src/checks.js:254`). 상한이 있으면 응답 뒤 누적이 상한을 넘었거나 `usage === false`인 응답을 `kind: 'cost'` 검토 불가로 바꾸고 재시도하지 않는다(`src/runner.js:2380-2384`, `retryable`). 관측 비용은 `t.review.costUsd`에 남는다. 사전 차단은 할 수 없다는 점을 화면 `data-review-cost`·README `:265`·기술 문서에 표시했다 | 상한 $2·가격 $3에서 $3짜리 `pass` 응답이 오면, 필수·선택 모두 `unavailable`이 되고 비용 3이 남는다. 호출은 1회로 재시도가 없고 자동 완료도 하지 않는다. 필수면 `accept`가 거부되고, 다시 검토해도 부르지 않는다. 선택이면 `unreviewed` 예외가 붙는다. 사용량 없는 응답은 "환산 근거 없음" 검토 불가가 된다. 가격 없는 상한은 거절된다. **회귀 대조**: 상한이 없으면 사용량이 없는 `pass`도 그대로 통과한다 |
| 6 손자 종료 시험 간헐 실패 | 해소 | 시험만 고쳤다(400ms → 4초, 경과 상한 20초). 종료 단언은 유지했고 제품 코드는 바뀌지 않았다 | 1차 재현 조건(같은 시험 6개 동시 실행)에서 6/6 통과했다. 전체 2회 모두 이 시험은 통과했다 |
| 7 검증본 인용을 근거 무효로 분류 | 해소 | `citationCheck`는 후보 tree(`readBlob(ws, p.tree, f)`)에서 읽는다. 바뀌지 않은 파일은 `changed: false`와 "바뀌지 않은 파일"로 유효 처리한다. 지운 파일은 시작 상태에서 읽고 `deleted: true`·"삭제된 근거"로 표시한다. 프롬프트·스키마·README `:282`·기술 문서가 같은 규칙이다 | 1차 재현을 실행기 흐름으로 다시 했다. 바뀌지 않은 `main.js:2`의 `export const total = add('1', 2);`를 인용하면 `valid`이고, `changed: false`·"바뀌지 않은 파일"로 표시된다. 그 줄에 없는 인용과 없는 파일(`ghost.js`)은 재시도 뒤 `invalid`("변경본에 없음", "변경본에 없는 파일")가 된다 |

### 이번 수정이 만든 회귀 점검

- 근거 무효·검토 불가의 다시 검토 경로, 상한이 없을 때의 통과, 재시도 없는 새 작업의 집계(0, `known: true`)를 위 대조로 확인했다. 모두 기존 동작 그대로다.
- 전체 시험 2회차는 315/315이다. 1회차 유일한 실패는 M5가 꺼진 기존 M2-6의 부하 대기다(위 구분).
- `src/server.js`·`src/git.js`·`ui/style.css`는 이번에 바뀌지 않았다(반환 기록과 일치).

통합 차단 결함: **없음**.

### 후속 (차단하지 않음)

1. **M2-6 5초 벽시계 대기.** 부하가 걸리면 또 실패했다. 기존 후속이며 근거는 위와 같다.
2. **`retryArmed`가 남는 경로.** `retryArmed`가 선 채로 에이전트 요청 재계획이나 요구 변경으로 넘어갈 때, 같은 ID 항목이 유지되면 재계획 뒤 첫 실행이 재시도 1회로 잡힐 수 있다. 실패 횟수 기준 재계획은 `fail()`이 `retryArmed`를 지우므로 해당하지 않는다. 드문 경로이고 집계만 조금 늘어난다.
3. **문서 3회 실패 → 막힘 → 재개 뒤의 재실행.** 이 경우는 `retries.docs`에 들어가지 않는다(`docAttempts`도 0으로 초기화된다). 사용자 재개를 재시도로 볼지는 정의의 문제다.
4. 1차 후속 3–10(검토 중 요구 변경, OS 실행 경계, 같은 tree에서 요구만 바뀜, 자동 완료 판정 요약, 늦은 응답 집계, 상세 집계 성능, 지난 비범위 표기, 실제 CLI 이벤트 이름)은 그대로 남아 있다. 이번 수정이 영향을 준 흔적은 없다.

## 3차

**판정: REVIEW_PASS** (중재 2차 차단 1–4 모두 해소, 이번 수정이 만든 새 회귀 없음)

검토 범위:
- `team-plan/impl/M5.md`의 완료 조건과 `### 수정 2차`, `team-plan/impl/M5-orch.md`의 `## 중재 2차`를 읽었다.
- 현재 `git diff 8100da9`의 수정 2차 변경 지점과 M5 신규 파일을 확인했다. 변경 지점은 `src/runner.js`의 `review-waive`·`noteRetryStart`·`agentCall`·`gate`·`stepDocs` 실패 처리·`stepReview` 건너뜀·판정 이벤트 상세, 그리고 `ui/app.js` 이견 줄과 `ui/style.css`다. 신규 파일은 `src/review.js`·`test/m5.test.js`다.
- 다른 검증자의 결과 파일(`M5-review-sol.md`)과 대화는 읽지 않았다.
- 코드와 git 상태는 바꾸지 않았다. 앞뒤 `git status --porcelain`이 같다.
- 독립 탐침은 저장소 밖 `<scratch>`(이번 차단 1–4)에 두었다. 회귀 대조로 2차 탐침 `probe2/probe.test.mjs`도 다시 돌렸다.

검증 세션 ID: `<session>` (Opus 5.5, 1·2차와 같은 세션)

### 가짜 실행 파일 고정

- **PATH 고정**: 2차와 같은 `scratchpad/fakebin2/`를 썼다.
  - 가짜 `codex`·`claude`는 불리면 `calls.log`에 기록하고 exit 97로 끝난다.
  - Homebrew `node`·`npm`·`git`은 개별 링크했다.
  - 모든 실행을 `PATH=fakebin2:/usr/bin:/bin:/usr/sbin:/sbin`, `LOGPOSE_CODEX_BIN=fakebin2/codex`로 했다.
  - 실행 전에 `type -a codex claude`로 가짜로만 풀리는 것을 확인했다.
- **테스트가 직접 넘기는 바이너리**: `new ClaudeCliAgent`·`new CodexReviewer`는 2차와 같은 8곳이고, 모두 임시 폴더의 가짜다.
  - `m1a:516`, `m2:344·380·576·1001·1194`: `tmp(...)` 아래 가짜 `claude`
  - `m5:92`: `fakeCodex()` 단언 경로
  - `m5:246`: 없는 임시 경로
- **결과**: 전체 시험 2회, M2-6 단독 4회, 탐침 2종이 모두 끝난 뒤 `calls.log`는 **없음**이었다. 가짜조차 PATH로 불리지 않았다. 실제 codex·claude 호출은 0건이다.

### npm test (직접 실행, 2026-12-14, macOS 네이티브, 위 고정 환경)

| 회 | 결과 | 종료 코드 | 비고 |
|---|---|---|---|
| 1회 (전체) | tests 321 · pass 320 · **fail 1** · skipped 0 · cancelled 0 · todo 0 (149초) | 1 | `test/m2.test.js:490` M2-6: `T4 구현 시작이 5000ms 안에 참이 되지 않음`. 직후 부하 평균 **36.8/44.8**(1·5분), 다른 워커와 동시 실행 |
| 2회 (전체) | **tests 321 · pass 321 · fail 0** · skipped 0 · cancelled 0 · todo 0 (109초) | 0 | 직후 부하 평균 12.0 |
| M2-6만 4개 동시 | 4/4 통과 | — | |
| 2차 탐침 6건(회귀 대조) | 6/6 통과 | — | 수정 1차 차단 1·2·3·5·7 경로가 그대로임 |
| 3차 탐침 5건 | 5/5 통과 | — | 아래 표 |

**환경 제약과 제품 실패의 구분**: 1회차 M2-6 실패는 부하 때문으로 본다. 근거는 세 가지다.
- 부하 평균이 약 40일 때 기존 5초 벽시계 대기가 넘쳤다.
- M5가 꺼진 경로다.
- 단독·동시 4/4가 통과했고, 1·2차와 같은 현상이다.

기존 후속이며 이번 수정과 연결되는 근거는 없다. 루프백·`ps` 같은 Sol 환경의 제약은 이 기기(네이티브)에서는 나타나지 않았다.

### 차단별 해소 확인

| 차단 | 판정 | 코드 근거 | 독립 재현 (구현 측 시험과 다른 경로로 구성) |
|---|---|---|---|
| 1 미검토 수락 API의 이견 우회 | 해소 | `review-waive`가 마지막 판정을 보기 전에 `reviewState().openDissent`부터 확인한다. 이로써 수락 경로 넷(`accept`의 `reviewHold`, `review-retry`, `review-waive`, `review-accept`)이 같은 보류 규칙을 쓰고, 보류를 푸는 것은 `review-accept`뿐이다. 자동 완료 뒤 확인(`late`)은 `review-dissent` 예외 때문에 자동 완료 자체가 일어나지 않는다 | 필수 검토와 선택 검토 두 경우를 확인했다. 같은 tree 이력 `[valid, unavailable]`(필수면 막힘, 선택이면 `unreviewed: auto`)에서 `review-waive {text}`·`accept`·`review-retry`가 모두 "이견"으로 거부된다. 사용자 미검토 기록은 생기지 않고, `review-accept {text}`로만 완료된다. **대조**: 이견이 없는 장애 2회 뒤에는 `review-waive {text}`로 완료된다 |
| 2 예산 차단·문서 재개의 재시도 오집계 | 해소 | 재시도 집계를 실제 시작 지점 `noteRetryStart`로 옮겼다. `agentCall`에서는 비용 상한·실행 경계 검사를 통과한 뒤, `gate`에서는 실행 경계 검사 뒤에 센다. 표시를 한 번 소비하므로 재구현 뒤의 검증 게이트에서 두 번 세지 않는다. 문서 검사 실패는 3회째 막힘에도 `docRetryArmed`를 남기고, 재개 뒤 실제 문서 호출 때 센다. 새 문서 단계에 들어갈 때는 표시를 지운다 | **항목당** 상한 `maxItemUsd: 0.01`(구현 측 시험은 작업당 상한)로 확인했다. 검증 실패 뒤 재구현이 `budget`으로 막히면 재시도 0이고 표시는 남는다. `budget`으로 상한을 올리고 `resume`하면 재시도 1, 실패 1, 합계 1이다(검증 게이트에서 두 번 세지 않음). 문서는 3회 실패 → 막힘 → 재개 → 4번째 통과로 실행 4, `fails.docs` 3, `retries.docs` 3이다 |
| 3 저장된 단가 없는 비용 상한 | 해소 | `stepReview`는 호출 전에 상한이 있는데 양수 가격이 없으면 `skip`으로 부르지 않는다. 재시도도 없다. 새 생성 때 거부는 그대로다 | **선택 검토**·`acceptMode: exceptions`(구현 측 시험은 필수 검토)로 생성 뒤 `config.reviewUsdPerMTok = ''`로 만들었다. 이때 호출 0, `unavailable`, 시도 1이고, 자동 완료하지 않고 `unreviewed` 예외가 붙는다. 통과로 기록되지 않는다. **대조**: 상한이 없으면 가격 없이도 1회 부르고 통과한다 |
| 4 삭제 근거의 표시 누락 | 해소 | 판정 이벤트 상세에 `유효 (삭제된 근거 — 지우기 전 내용)` / `유효 (바뀌지 않은 파일)` / `유효`가 붙는다(`src/runner.js:2404-2405`). 수락 화면 이견 줄에는 `data-origin="deleted\|unchanged\|current"`와 "삭제된 근거 — 지우기 전 내용 (지금 변경본에는 없음)"(`span.warn`)이 붙는다(`ui/app.js:749-755`) | 구현이 `old.js`를 지우고, 검토가 그 2번째 줄과 `add.js:2`를 함께 인용하게 했다. 결과는 `valid`이고 `[valid, deleted, changed]`가 `[true, true, true]`·`[true, false, true]`다. 판정 이벤트 상세에 `유효 (삭제된 근거 … old.js:2`와 `- 유효 add.js:2`가 구분되어 나온다. 화면은 `test/ui-app.test.js:954` "M5 화면(수정 2차 차단 4)"이 전체 시험에서 통과했다 |

### 이번 수정이 만든 회귀 점검

- **재시도 집계를 옮긴 영향**: `agentCall`·`gate` 공통 경로로 옮겼지만 2차 탐침의 재계획 0·실제 재실행 1이 그대로다. 위 항목당 상한 탐침에서도 재구현 + 검증 게이트가 1회로만 잡혔다.
- **미검토 수락 경로**: 이견이 없는 장애의 사유 있는 미검토 수락은 정상 완료된다(대조).
- **상한 없음 경로**: 가격 없이도 검토를 부르고 통과한다(대조).
- **기존 시험**: 전체 321건 중 2회차 321/321이다. 1회차 실패는 M5가 꺼진 기존 M2-6의 부하 대기 하나뿐이다.

통합 차단 결함: **없음**.

### 후속 (차단하지 않음)

1. **M2-6 5초 벽시계 대기.** 부하 평균이 약 40일 때 또 실패했다. 기존 후속이다.
2. 2차 후속 2(재계획·요구 변경으로 넘어갈 때 남는 `retryArmed`)는 중재 2차대로 후속에 남는다. 이번 수정으로 표시를 소비하는 시점이 실제 호출 시작으로 바뀌었지만 이 경로의 성격은 같다.
3. 2차 후속 3(문서 막힘 뒤 재개)은 이번에 차단 2로 반영되어 해소됐다.
4. 1차 후속 3–10은 그대로이고, 이번 수정이 영향을 준 흔적은 없다.
