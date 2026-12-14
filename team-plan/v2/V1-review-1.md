검증1 모델: claude-opus-5-5 (Claude Code)

## 1차

판정: CHANGES_REQUESTED
검사: `npm test` (Node v25.6.1, macOS) → tests 57, pass 57, fail 0, cancelled 0, skipped 0, todo 0, duration_ms 30394. 환경 탓 실패 없음.
확인한 범위: 기준 `afcf6df`. `git status --porcelain` 기준 새 파일(`??`)인 `src/*`, `bin/logpose.js`, `test/*`를 모두 직접 읽음(`git diff afcf6df`에는 나오지 않음). 근거 문서 `team-plan/v2/DESIGN.md` 전체. 설치된 `claude --help`, `codex exec --help`로 인수 플래그(`--tools`, `--allowedTools`, `--disallowedTools`, `--json-schema`, `--effort`, `-s`, `-C`, `--output-schema`, `-o`, `--json`, `--skip-git-repo-check`, `--color`)가 있는지 확인. Node 21+ 전용 API는 찾지 못함(grep). 탐침 1건: 저장소 밖 임시 폴더에서 `test/helpers.js`·가짜 에이전트로 "impl이 blocked:true 반환 → retry"를 실행. 탐침 파일과 임시 폴더는 지움.

### 차단
| # | 기준(a~d) | 위치(파일:줄) | 재현 절차(명령 → 기대 → 실제) | 필요한 동작 |
|---|---|---|---|---|
| 1 | (a) 조건 9, (b) | `src/engine.js:250-252` (`accept` 뒤에 `blocked` 판정), `src/engine.js:139` (`round.work != null`이면 work를 건너뜀) | 시나리오 `impl:1:1` = `{...implOk(), blocked:true, blockedReason:'의존성 없음'}`로 `runTask` → BLOCKED(에이전트 진행 불가). 시나리오를 정상 impl로 바꾸고 `retryTask` 실행. 기대: 막힌 단계(impl)부터 다시 이어 가 impl을 다시 부른다. 실제: 호출 목록이 `1:impl:ok 2:check:ok 3:rev1:ok 4:rev2:ok 5:med:ok`이고 READY가 됨. `round1.work`는 1번 호출(진행 불가라고 답한 impl, summary "구현")을 가리킨다. impl은 다시 불리지 않았다. | 에이전트가 `blocked:true`를 반환한 impl·fix 호출은 그 회차의 work 칸에 채택하지 않는다. 그래야 다시 시도할 때 같은 단계(impl·fix)를 다시 부른다. 예: `accept` 앞에서 blocked를 판정하고 호출 상태를 `blocked`류로 남기거나, retry 때 그 칸을 비운다. 지금 `test/guard.test.js`의 retry 시험은 med 형식 오류만 다룬다. "impl blocked → retry 때 impl 다시 부름" 시험을 추가해야 한다. |

### 후속 권고 (차단 아님)
- `derive.remaining`: 중재 전인 차단 지적은 `toReady`(조건별 대기 판정만 셈)에도 `outside`(`decision` 또는 비차단만)에도 나오지 않는다. 진행 중 회차에서 "열린 차단"이 남은 것에 보이지 않는다. 조건의 대기 판정으로 간접 표시는 된다. V2 화면에서 다시 볼 것.
- `createTask`: `allocId` 뒤에 `createWorkspace`·`commitTree`가 실패하면 `tasks/<id>/` 폴더와 일부 `work/<id>`가 남는다. 상태 파일은 없어 `list`에는 안 보이지만 id 순번은 소비된다.
- 원본 변경 감지 때 반환이 맞으면 채택하고, 다시 시도하면 다음 단계로 간다. 반환에 판단으로 적혀 있고 조건 8 "되돌리지 않음"과도 맞는다. 다만 차단 1과 같은 "채택 후 BLOCKED" 패턴이다. 수정할 때 이 경우도 의도대로 남길지 함께 정하면 좋다.
- 비용 한도를 `≥ maxUsd`로 판정한다(조건 문구는 "넘으면"). 반환에 적혀 있다. 한도에 딱 닿은 경우만 다르다.
- `runProcess`는 리더가 끝나면 그룹을 즉시 SIGKILL하고, 중단 때 1.5초 유예 전에 `reapGroup`이 SIGKILL할 수 있다(리더가 SIGTERM으로 먼저 끝나 close가 오면). 설계의 "SIGTERM → 1.5초 뒤 SIGKILL"보다 빠르지만, 조건 9가 요구하는 "그룹이 사라진 것 확인 뒤 ABORTED"는 지킨다.
- `abortTask`는 실행되지 않은(만들기만 한) RUNNING 작업에서 60초 뒤 오류를 낸다(반환에 적힘). V2 서버가 만들고 바로 실행해야 한다.
- `GIT_DENY`의 `Bash(git <명령>:*)` 형식은 실제 claude로 확인하지 못했다(반환에 적힘). V3 실측 때 확인할 것.
- `package.json`의 `start`(`serve`)가 없는 명령을 가리킨다. 범위 밖이고 반환에 적혀 있다.

## 2차

판정: CHANGES_REQUESTED
검사: `npm test` (Node v25.6.1, macOS)를 전체로 7번 돌림. 5번은 tests 66, pass 66, fail 0. 2번은 pass 65, fail 1이었고, 실패한 시험은 두 번 모두 `test/demo.test.js` "12(마)"였다. 그 시험만 따로 8번 돌렸을 때는 모두 통과. 샌드박스 제한 같은 환경 탓 실패는 없음(아래 차단 1 참고).
확인한 범위: 기준 `afcf6df`. 이전 차단 1(검증1 1차)과 `V1-orch.md` "중재 1차"의 수정 1차 8건만 봄. 수정 1차가 바꾼 코드를 직접 읽음: `src/engine.js`(`agentStep`·`settle`·`accept`·`checkStep`, 비용 판정), `src/prompts.js`(`checkSchema`·`validateResult`), `src/git.js`(`withIndexCopy`·`snapshot`·`indexTree`·`state`·`stateDiff`), `src/derive.js`(`remaining`). 시험은 `test/guard.test.js`·`test/cli.test.js`·`test/demo.test.js`의 해당 부분을 읽음. 탐침 2건(저장소 밖 임시 폴더, 끝나고 지움). (1) 1차 차단 1 재현을 다시 돌림. (2) #5 회귀 확인: 원본 index가 intent-to-add·스테이징된 삭제·병합 충돌 상태일 때 작업 생성과 지문 비교.
절차 보고: `V1-orch.md`에서 "중재 1차" 절을 꺼낼 때 그 절 끝의 "후속과 범위 밖" 목록까지 함께 보였다. 판정에는 수정 1차 항목만 썼다.

### 차단 (CHANGES_REQUESTED일 때)
| # | 기준(a~d) | 위치(파일:줄) | 재현 절차(명령 → 기대 → 실제) | 필요한 동작 |
|---|---|---|---|---|
| 1 | (a) 조건 12 "모든 시험이 `npm test`로 통과". 이번 수정과의 관계는 추정이고 확인하지 못함(아래 참고) | `test/demo.test.js:23`(호출 수 단언), `:107-124`(12(마)) | `npm test`를 전체로 반복 → 기대: 매번 66/66. 실제: 7번 중 2번 `12(마)`가 `2 !== 3`으로 실패(`demo.test.js:23`, 가짜가 기록한 호출 2 ≠ 엔진의 에이전트 호출 3). 단독 실행 8/8은 통과. 원인: 12(마)는 rev1의 자식 pid 파일만 기다린 뒤 중단한다. 부하가 있으면 rev2 가짜가 `FAKE_ARGS`에 한 줄을 쓰기 전에 그룹이 종료된다. 엔진은 rev2 호출을 `aborted`로 올바르게 기록하지만, 호출 수를 비교하는 단언이 실패한다. 제품 동작(ABORTED, 그룹 정리)은 맞다. 구현 반환의 "Node 22 첫 실행 fail 2(미확인)"도 같은 원인일 가능성이 있다. | 전체 `npm test`에서 12(마)가 흔들리지 않게 한다. 예: 중단 전에 rev2 가짜도 시작(기록)된 것을 기다리거나, 단언을 "가짜가 받은 호출 수 = 프로세스가 끝까지 시작된 호출 수"처럼 중단된 호출을 허용하게 바꾼다. 실제 모델·네트워크를 부르지 않는다는 검사 취지는 유지한다. |

이번 수정과의 관계: 이 경합은 1차 시험 설계에도 있었다(1차 때 내 1회 실행은 통과). 수정 1차가 호출마다 원본 지문 작업을 늘렸고(`state`에 `indexTree` 추가 → index 복사·`write-tree` 추가), 병렬 시험 9건(`test/fix1.test.js`)도 더했다. 그래서 빈도가 올라갔을 것으로 추정하지만 비교 실행으로 확인하지는 못했다.

### 이전 차단 확인 (N≥2)
| 중재 1차 # | 해소 여부 | 근거 |
|---|---|---|
| 1 (검증1 차단 1) | 해소 | 1차와 같은 탐침: 첫 실행은 `1:impl:blocked`, `round1.work = null`, BLOCKED(에이전트 진행 불가). retry 뒤 `1:impl:blocked 2:impl:ok 3:check:ok 4:rev1:ok 5:rev2:ok 6:med:ok`, `round1.work = 2`("재시도 구현"), READY. `settle`(`engine.js`)이 정상 경로와 원본 변경 분기 모두에서 blocked 반환을 채택하지 않는다. `roundSummaries`의 단계에는 `blocked`로 남는다. fix 역할 시험(`수정1 #1` 2번째)도 통과. |
| 2 | 해소 | `validateResult`가 먼저 `checkSchema`로 구조를 보고, 틀리면 참조 검사·정규화 전에 `{ok:false}`를 돌려준다. 배열 자리에 객체가 와도 예외가 나지 않는다. 엔진 형식 오류 경로(invalid → attempt 2)를 탄다. `수정1 #2` 통과. |
| 3 | 해소 | `checkSchema`가 `SCHEMAS`의 type(null·integer 포함)·enum·items·required·추가 필드 거부를 그대로 적용한다. 조건 id·지적 id·판정 누락·fix↔수정 항목 검사는 그 뒤에 유지된다. `수정1 #3` 통과. |
| 4 | 해소 | `spent > maxUsd`로 바뀜. `수정1 #4`(합 5 = 한도면 READY, 5.1이면 BLOCKED) 통과. |
| 5 | 해소 | `withIndexCopy`가 원본 index 파일을 복사해 임시 index로 쓴다(원본 index는 읽기만). 탐침: intent-to-add 파일은 격리 사본에 들어가고, 스테이징된 삭제는 빠진다. 원본 `ls-files -s`·`status --porcelain`은 작업 생성 전후가 같다. 같은 원본을 연달아 두 번 지문 떠도 차이가 없다. 병합 충돌 index에서도 지문이 안정적이다(`indexTree = null`). 이때 격리 사본에는 충돌 표식이 든 작업 트리 내용이 들어간다(1차와 같은 동작). |
| 6 | 해소 | `state.indexTree`와 `stateDiff`가 index 차이를 `M path (index)`로 목록에 넣는다. `수정1 #6`과 고친 `8: 원본 지문…` 시험 통과. |
| 7 | 해소 | `checkStep`이 검사를 채택한 뒤 `round.tree`를 다시 스냅숏한다. 검사가 BLOCKED로 끝나면 갱신하지 않아, retry 때 검사를 다시 돈다. `수정1 #7`(patch·branch 모두 `gen.txt` 포함) 통과. |
| 8 | 해소 | `remaining`이 상태와 상관없이 null 판정이 있는 조건을 waiting에 넣고, 없는 조건은 뺀다. `수정1 #8` 통과. |

### 후속 권고 (차단 아님)
- 남은 시험 프로세스: 전체 `npm test` 3번을 연달아 돌린 뒤, 부모 없는 가짜 자식 하나(`node -e setInterval…`, pgid 15564, 시작 00:42:40)가 남아 있었다. 실패가 한 번 났던 묶음이다. 어느 시험이 남겼는지는 못 찾았다. 그 뒤 3번 더 돌렸을 때는 남지 않았다. 후보는 pgid가 기록되자마자 중단하는 시험(`cli.test.js:104` 등)에서, 가짜가 자식을 띄우는 순간과 그룹 종료가 겹치는 경우다. 구현 반환에 적힌 00:31 잔여 프로세스와 같은 현상일 수 있다. 내가 `kill`로 정리했다(검증 중 바꾼 상태는 이것뿐).
- `checkSchema`의 추가 필드 검사는 `k in s.properties`를 쓴다. 그래서 `constructor` 같은 Object 프로토타입 이름의 추가 필드는 거부하지 못한다. `Object.hasOwn`이면 충분하다. 실사용 영향은 거의 없다.
- #7 때문에 검사 명령이 만든 무시되지 않은 산출물(빌드 결과·커버리지 등)도 회차 트리와 가져오기에 들어간다. 검증이 본 트리와 같다는 점에서는 의도대로다. 실제 저장소의 `.gitignore`에 기대는 동작이라 V3 실측 때 확인할 것.
- #5 뒤로는 원본 index 상태가 시작 트리에 영향을 준다. 예: 무시 규칙에 걸린 추적 파일을 `git rm --cached`로 내렸으면 시작 트리에서 빠진다(1차는 HEAD 기준이라 포함). 조건 2 문구("추적 파일의 미커밋 변경")에는 맞는다.

## 3차

판정: CHANGES_REQUESTED
검사: `npm test` (Node v25.6.1, macOS)를 전체로 16번 돌림. 첫 묶음 5번 중 3번은 tests 70, pass 69, fail 1이었고, 실패한 시험은 세 번 모두 `test/fix1.test.js` "수정1 #5"였다. 나머지 2번은 70/70. 다음 묶음 7번은 모두 70/70. 프로세스를 많이 쓰는 4개 파일(cli·guard·demo·fix1)만 묶어 4번 더 돌렸을 때도 모두 통과. "수정1 #5" 단독 실행 6/6 통과. 12(마)는 16번 모두 통과. 샌드박스 제한 같은 환경 탓 실패는 없음. "수정1 #5" 실패는 아래 차단 1의 결정적 결함이 초 경계 타이밍에 따라 드러난 것이다.
확인한 범위: 기준 `afcf6df`. 이전 차단(검증1 2차 #1)과 `V1-orch.md` "중재 2차"의 수정 2차 5건만 봄(이번에는 표까지만 읽고 "후속" 문단 앞에서 멈춤. 표 아래 한 문단은 함께 보였다). 수정 2차가 바꾼 코드를 직접 읽음: `src/prompts.js` `checkSchema`(`Object.hasOwn`), `src/engine.js` 비용 판정(마이크로달러 정수), `src/git.js`(`clearAssumeUnchanged`·`indexInfo`·`state`·`stateDiff`), `test/fake-agent.js`(`delayStartMs`, 호출 기록 위치), `test/demo.test.js` 12(마). 탐침 3건(저장소 밖 임시 폴더, 끝나고 지움):
- (1) assume-unchanged와 skip-worktree가 섞인 index, 충돌 index에서 지문 안정성, 충돌 해결 감지, 원본 index·표시 불변.
- (2) 비용 경계 산술.
- (3) index 복사본의 racy-git 확인(차단 1).
셸로 하려던 탐침 하나(같은 조건을 git만으로 비교)는 권한 거부로 돌리지 못했다.

### 차단 (CHANGES_REQUESTED일 때)
| # | 기준(a~d) | 위치(파일:줄) | 재현 절차(명령 → 기대 → 실제) | 필요한 동작 |
|---|---|---|---|---|
| 1 | (a) 조건 2·8, 조건 12(`npm test`가 흔들림). **이번(수정 2차) 수정과 무관**: 수정 1차 #5가 만든 회귀다. 2차 때 내 7번 실행에서는 드러나지 않아 놓쳤다 | `src/git.js` `withIndexCopy`의 `fs.copyFileSync(real, idx)`. 이 함수를 쓰는 `snapshot`·`indexInfo` → `state`·`createTask`·원본 보호 | 탐침: 새 저장소에서 초가 바뀐 직후 `f.txt`에 `v1`을 쓰고 `git add f.txt`, 바로 같은 크기의 `v2`로 덮어씀 → 1.2초 기다림 → `G.snapshot(repo)`. 기대: 스냅숏의 `f.txt` = `v2`(실제 git은 `git diff --name-only`로 `f.txt`를 변경으로 본다). 실제: **5번 중 5번** 스냅숏의 `f.txt` = `v1`. 원인: 복사본 index의 mtime이 복사 시각이라 원본 index보다 늦다. 그래서 git의 racy-clean 보호(index mtime ≤ 파일 mtime이면 내용을 다시 본다)가 꺼진다. 같은 초·같은 크기 변경은 stat이 같아 `add -A`가 바뀌지 않은 것으로 본다. 영향: 시작 트리에 사용자의 미커밋 변경이 빠질 수 있다(조건 2). 그러면 격리 사본이 원본 작업 트리와 다르고, patch 가져오기가 어긋날 수 있다. 원본 보호 지문도 이런 변경을 놓친다(조건 8). `수정1 #5` 시험(`v1` 스테이징 → `v2` 덮어쓰기 → 작업 생성)이 초 경계를 넘으면 실패하는 이유도 이것이다. 수정 1차 전 방식(HEAD에서 `read-tree`, stat 정보 없음)에는 없던 문제다. | 복사본 index도 git의 racy 판정이 원본 index와 같게 동작하게 한다. 예: 복사 뒤 `fs.utimesSync(idx, src.atime, src.mtime)`로 원본 index의 시각을 보존하거나, 복사본의 stat 정보를 믿지 않게 한다. "같은 초에 스테이징 → 같은 크기로 덮어씀 → 다음 초에 스냅숏" 시험을 결정적으로(초 경계를 기다려) 먼저 쓴다. 지금 `수정1 #5`가 타이밍에 따라 흔들리지 않게 한다. |

### 이전 차단 확인 (N≥2)
| 중재 2차 # | 해소 여부 | 근거 |
|---|---|---|
| 1 | 해소 | `checkSchema`가 `Object.hasOwn`으로 필수·허용 속성을 본다. `수정2 #1` 통과. `Object.hasOwn`은 Node 16.9+라 Node 20 조건에 맞는다. |
| 2 | 해소 | 마이크로달러 정수로 비교한다. `round(0.1e6)+round(0.2e6) > round(0.3e6)`는 false, 0.2000005 쪽은 true로 확인. `수정2 #2` 통과. |
| 3 | 해소 | `indexInfo`가 충돌 항목을 따로 두고(`ls-files -u`), 나머지로 tree를 만든다. 탐침: 충돌 index에서 지문 두 번이 같다. `git add`로 충돌을 해결하면 `['U c.txt (index)']`. 원본 `ls-files -s`는 지문 전후로 같다. `수정2 #3` 통과. |
| 4 | 해소 | `clearAssumeUnchanged`가 복사본에서만 표시를 지운다. 탐침: assume-unchanged `a.txt`(고침)와 skip-worktree `s.txt`(작업 트리에서 지움)가 섞인 저장소에서 지문 두 번이 같다. 원본 `ls-files -v` 표시가 유지된다. 스냅숏은 `a.txt` = 실제 내용, `s.txt`는 index 내용 유지(skip-worktree는 건드리지 않음, 반환 판단과 같음). 이후 `a.txt`를 고치면 `['M a.txt']`. `수정2 #4` 통과. |
| 5 (검증1 2차 #1) | 해소 | 12(마)가 두 가짜의 pid 파일을 모두 기다린 뒤 중단하고, rev2에 `delayStartMs: 800`을 둔다. `fake-agent.js`는 지연 뒤에 호출을 기록한다. 전체 16번 실행에서 12(마) 실패 0. 두 리더·자식 소멸, 두 검증 `aborted`, 호출 수 대응 단언이 유지된다. |

### 후속 권고 (차단 아님)
- 남은 시험 프로세스(2차 후속과 같은 현상, 두 번째 관찰): 첫 묶음 1번째 전체 실행이 끝난 뒤 가짜 impl 리더(`fake-agent.js -p … --effort high`, pid=pgid 66350, 00:53:58 시작)와 그 자식 `node -e setInterval…`이 남아 있었다. 리더는 30초 잠 뒤 스스로 끝났고, 자식은 고아로 남았다. 엔진이 그룹을 정리하지 않은 채 시험 프로세스가 끝난 경우로 보인다. 후보는 `sleepMs: 30000, child`를 쓰는 impl 시험 3개(`cli.test.js:105`, `guard.test.js:87`, `guard.test.js:128`)다. 그중 `cli.test.js:105`는 중단 뒤 pid 소멸을 단언하지 않는다. 그 뒤 11번 실행에서는 재현하지 못했다. 내가 남은 자식을 `pkill`로 정리했다(검증 중 바꾼 상태는 이것뿐). `cli.test.js:105`에도 pid 소멸 단언을 두면 원인을 좁히는 데 도움이 된다.

## 4차

판정: REVIEW_PASS
검사: `npm test` (Node v25.6.1, macOS)를 전체로 6번 돌림. 6번 모두 tests 73, pass 73, fail 0. 3차 때 흔들리던 "수정1 #5"와 12(마)도 6번 모두 통과. 환경 탓 실패 없음.
확인한 범위: 기준 `afcf6df`. 이전 차단(검증1 3차 #1)과 `V1-orch.md` "중재 3차"의 수정 3차 3건만 봄(이번에는 표의 줄만 꺼내 읽음). 수정 3차가 바꾼 코드를 직접 읽음:
- `src/git.js` `withIndexCopy`(사본 mtime = 원본 index mtime − 1초), `indexInfo`(충돌 항목을 정렬된 `[경로, 값]` 배열로), `unmergedMap`, `stateDiff`.
- `src/engine.js` `decimal`·`overBudget`(십진 표기를 BigInt로 정확히 더함), `agentStep`의 비용 판정 입력.

탐침 1건(저장소 밖 임시 폴더, 끝나고 지움):
- (1) 3차 차단 1 재현 그대로: 초가 바뀐 직후 스테이징 → 같은 크기로 덮어씀 → 다음 초에 `G.state`.
- (2) 비용 경계 8가지.
- (3) `__proto__`라는 이름의 충돌 경로를 JSON으로 왕복시킨 뒤 지문 안정성과 해소 감지.

### 차단
없음.

### 이전 차단 확인 (N≥2)
| 중재 3차 # | 해소 여부 | 근거 |
|---|---|---|
| 1 (검증1 3차 #1) | 해소 | 3차와 같은 탐침에서 5번 중 0번 누락. 스냅숏의 `f.txt`가 5번 모두 `v2`(3차는 5번 모두 `v1`). 원본 `.git/index`의 mtime과 `ls-files -s`는 지문 전후로 같다(사본만 시각을 바꿈). 사본 시각을 원본보다 이르게 두므로 racy 범위는 넓어지기만 한다. 다시 읽는 항목이 조금 늘 뿐 결과는 같다(반환 판단과 같음). `수정3 #1`과 "수정1 #5"가 전체 6번 실행에서 모두 통과. |
| 2 | 해소 | `overBudget`: `[0.1,0.2]` 대 0.3 → false, `[0.1000001,0.2000001]` 대 0.3 → true, `[0.1000006,0.2000006]` 대 0.3000012 → false, `[0,0.01,0.01]` 대 0.02 → false, `[1e-7,0.3]` 대 0.3000001 → false, `[2.5,2.5]` 대 5 → false, `[2.5,2.6]` 대 5 → true, `[]` → false. 검사 호출의 `usd: 0`과 codex의 `null`(걸러짐) 입력에서도 예외가 없다. 숫자가 아닌 값은 JSON 출처라 들어올 수 없다. `수정3 #2` 통과. |
| 3 | 해소 | 탐침: `__proto__` 충돌 경로가 JSON 왕복 뒤에도 `indexUnmerged`에 남는다. 그대로 다시 떠도 지문 차이가 없다. `git add __proto__`로 해소하면 `['U __proto__ (index)']`. `stateDiff`는 `Map`으로 읽고, 배열이 아닌 이전 형식은 빈 것으로 본다(반환 판단에 적힘). `수정3 #3` 통과. |

### 후속 권고 (차단 아님)
- 남은 시험 프로세스(2차·3차 후속과 같은 현상, 세 번째 관찰, 이번 수정과 무관): 6번 중 1번째 전체 실행 직후 가짜 리더(`test/fake-agent.js`, pid=pgid 43417, 01:08:38 시작)와 그 자식 `node -e setInterval…`이 남아 있었다. 2번째 실행 뒤에는 둘 다 없었다. 리더가 신호 없이 살아 있었으므로, 엔진이 그 그룹을 정리하지 않은 채 시험 프로세스가 끝난 경우로 보인다. 제품의 중단 경로가 ABORTED를 낸 뒤 그룹을 남긴 것인지는 확인하지 못했다(그랬다면 리더가 SIGTERM으로 죽었어야 한다). 후보는 3차 후속과 같은 impl `sleepMs` 시험들이다(`cli.test.js:105`는 pid 소멸을 단언하지 않는다). 매번 재현되지는 않는다. V2 전에 원인을 좁혀 둘 것을 권한다.
