모델: claude-opus-5-5 (검증1)

## 1차

판정: REVIEW_PASS

검사: `npm test` (macOS, D1 변경이 함께 있는 작업 트리) 2회
- 1회째: tests 185 · pass 184 · fail 1 · skipped 0, 종료 코드 1. 실패는 `test/loop.test.js:105` "3: 검사 명령을 실행할 수 없거나 시간 초과면 BLOCKED"(114행에서 검사 호출이 `undefined`).
- 2회째: tests 185 · pass 185 · fail 0 · skipped 0, 종료 코드 0.
- 1회째 실패의 판단: 결함으로 보지 않는다. 이 시험은 호출 제한이 0.01분(0.6초)이고 이 제한이 가짜 구현 호출에도 걸린다. 검사 호출이 없었으므로 구현 호출이 먼저 제한을 넘긴 것으로 추정한다(그때의 상태 파일은 남아 있지 않아 직접 확인은 못 했다). 대체 확인: 그 시험만 단독으로 3회 돌려 모두 통과. 시험 파일과 `src/agents.js`·`src/proc.js`는 기준 대비 변경이 없다.

확인한 범위: 기준 `d84fca7`
- 읽음: 작업 파일(설계·반환 포함), `src/{diff,engine,events,git,server,view}.js`와 `ui/**`의 diff 전체, D2 시험 11개의 diff, README·SKILL의 diff와 맡은 절 본문, 새 파일 `D2-main.png`.
- D1 분리: `bin/`, `desktop/`, `src/{appconfig,install,up}.js`, `lp.mjs`, `test/{app-*,cli,readme}`, `test/fake-window.js`, README "실행"·"데스크톱 앱"·"한계", SKILL 맨 위~1절은 판정에서 뺐다. D2 소유 밖을 D2가 고친 흔적은 찾지 못했다.
- 읽지 않음: 다른 검증 파일, `D2-orch.md`, 근거 문서(R1·DESIGN·A2·A3). 조건은 작업 파일의 문장으로 판정했다.
- 탐침 2개(저장소 밖, 끝난 뒤 삭제. 띄운 서버·Chrome 정리 확인)
  - 엔진·git: 기준 버전 `git.js`가 만든 시작 지문을 새 코드가 같다고 봄(깨끗함·미커밋 변경·충돌 index). patch 거부(브랜치·HEAD·작업 트리 각각), 원본을 되돌리면 patch 적용되고 index 불변. 변경 없는 작업의 branch 가져오기. 비용이 한도와 같으면 READY, 넘으면 BLOCKED(`budget`). 예전에 `origin`으로 막힌 채 저장된 작업도 상세 계산이 됨.
  - 화면: 실제 서버 + 가짜 에이전트 + 헤드리스 Chrome. 아래 표의 "화면 탐침". 페이지 예외 0건.

### 완료 조건별 확인
| # | 판정 | 근거 |
| --- | --- | --- |
| 1 | 충족 | `originState`·`originMoved`·`originErr`·`BLOCK_LABELS.origin`과 분기가 없고, 검색에서도 남은 참조가 없다. 도는 동안 원본을 고쳐도 READY까지 가고 patch만 거부한다(`guard.test.js`, 탐침). `importTask`의 지문 대조와 `applyPatch --check`는 남아 있다. README 상태 표와 SKILL 처리 표에서 사유가 빠졌다 |
| 2 | 충족 | `/log` 경로 404, `readLog`·`lastNewlineBefore`·`logNext`·`logSize` 없음. 화면 탐침: 로그에 덧붙인 메시지가 호출 패널과 "지금 실행 중" 칸에 한 번씩 나타나고, 위로 올려 둔 스크롤 자리를 지키며, 호출이 끝나면 패널이 끝난 상태로 바뀐다 |
| 3 | 충족 | 버튼·폼·폼 상태·CSS·메뉴 두 항목이 없다. 빈 목록 문구가 `lp create`를 안내한다(화면 탐침). `POST /api/tasks`와 필드 오류 시험은 남아 통과한다 |
| 4 | 충족 | 조건을 펼쳐도 `/diff` 요청 0건, 연결 파일 링크가 기존 diff 패널을 연다. 2회차 수정이 `c2.txt`를 쓰는 중에도 변경 파일은 `c1.txt`뿐이다(화면 탐침). 회차 tree가 없으면 빈 목록(`server.test.js`) |
| 5 | 충족 | 시작 상태(있으면)와 최종 결과 커밋 하나씩(`import.test.js` 두 시험). patch 경로의 절차는 그대로다 |
| 6 | 충족 | `decimal`·`overBudget`·BigInt 없음. `src/engine.js`의 합 > `maxUsd` 비교와 한도 차단을 탐침으로 확인. "미상 n건" 표시는 그대로(스크린샷) |
| 7 | 충족 | 왼쪽 목록에 `<details>`가 없고 제목은 이름뿐이다. 겹치는 이름은 상위 폴더로 구분(`work/app`·`side/app`). 묶음 메뉴는 "저장소 경로 복사"만 남았다 |
| 8 | 충족 | 맡은 절에서 지운 기능 설명을 찾지 못했다. 스크린샷이 있고 화면과 맞다. 반환의 줄 수는 다시 세어 일치: 제품 11개 파일 +94 −578, 시험 11개 파일 +85 −455 (문서 줄 수는 다시 세지 않음) |

### 후속 권고 (차단 아님)
1. 64KiB보다 긴 이벤트 한 줄이 로그 끝에 있으면 `tailLog`가 그 줄을 앞쪽 반쪽 줄로 보고 버려, 다음 줄이 올 때까지 출력 칸이 비어 보일 수 있다(코드로 판단, 재현하지 않음). 기준 버전의 `final` 경로와 같은 동작이고 조건 2가 그 경로를 쓰라고 정했으므로 차단이 아니다. 호출 원문 파일은 그대로 남는다.
2. 호출 패널의 "이어 받는 중" 표시(`ui/render.js:433`)는 이제 끝부분을 다시 읽는 방식과 말이 조금 다르다. 다음에 손댈 때 "진행 중" 정도로 바꾸면 된다.
3. `test/loop.test.js:105`는 0.6초 제한이 구현 호출에도 걸려 부하가 있으면 흔들린다. 이번 변경과 무관한 기존 시험이다.
4. assume-unchanged 파일의 미커밋 변경이 시작 상태와 가져오기 대조에 보이지 않는 것은 반환에 적힌 대로이고, 조건 1이 그 해제 코드를 지우라고 정한 결과다. 새 방어를 요구하지 않는다.

## 2차

판정: REVIEW_PASS

검사: `npm test` (macOS, D1 변경이 함께 있는 작업 트리) 2회
- 1회째: tests 189 · pass 188 · fail 1 · skipped 0, 종료 코드 1. 실패는 1차 때와 같은 `test/loop.test.js:105` "3: 검사 명령을 실행할 수 없거나 시간 초과면 BLOCKED".
- 2회째: tests 189 · pass 189 · fail 0 · skipped 0, 종료 코드 0.
- 1회째 실패의 판단: 부하 탓이며 수정 1차와 무관하다. 이 시험의 0.6초 제한은 가짜 구현 호출에도 걸린다. 탐침으로 같은 조건을 만들면 평소에는 `impl:ok check:timeout`인데, 가짜 구현의 시작만 0.9초 늦추면 `impl:timeout`에서 끝나 검사 호출이 생기지 않는다. 검사 호출이 없으면 이 시험의 마지막 단언이 깨진다. 실패한 그 실행의 상태 파일은 남아 있지 않아 직접 확인은 못 했다. 중재 1차 #5(후속)와 같은 항목이다.

확인한 범위: 기준 `d84fca7`
- 읽음: `D2-orch.md`의 "## 중재 1차" 절만, 작업 파일의 "### 수정 1차", `src/view.js` diff, `src/git.js` `snapshot`, `ui/render.js` `remainingLists`, 막힘 정보를 쓰는 곳(`src/view.js`, `src/derive.js`, `ui/render.js`, `lp.mjs`), 이번에 바뀐 시험 둘(`fix2`·`render`).
- 이번 회차에 바뀐 D2 파일은 수정 시각으로 보아 `src/git.js`, `src/view.js`, `ui/render.js`, `test/fix2.test.js`, `test/render.test.js`, `D2.md`로 반환과 맞다. 같은 시간대의 `src/install.js`, `test/app-install.test.js`, `test/app-remote.test.js`는 D1 소유라 판정에서 뺐다.
- 줄 수 재확인: 제품 11개 파일 +106 −582, 시험 11개 파일 +120 −446. 반환과 일치.
- 탐침 1개(저장소 밖 임시 폴더, 끝난 뒤 삭제). 브라우저로는 띄우지 않고 렌더 함수의 HTML로 확인했다.
- 읽지 않음: 다른 검증 파일, `D2-orch.md`의 다른 절.

### 이전 차단 확인
| 중재 1차 # | 해소 여부 | 근거 |
| --- | --- | --- |
| 1 | 해소 | `snapshot`이 임시 index에서만 assume-unchanged 표시를 지운 뒤 `add -A`를 한다. 탐침(공백·한글 이름 파일 포함): 시작 때 로컬 내용이 격리 사본에 들어가고, 나중에 바꾸면 `작업 트리가 바뀜: M 한글 이름.txt`로 patch를 거부하며 `new.txt`를 쓰지 않는다. 시작 내용으로 되돌리면 적용되고 로컬 내용이 유지된다. 원본 index의 표시는 그대로다. 기준 버전 `git.js`가 만든 지문과도 같다. `fix2.test.js` "수정2 #4"가 같은 동작을 지킨다 |
| 2 | 해소 | `withoutOldBlock`이 `listItem`·`taskDetail` 입구에서 라벨·사유·파일을 뺀다. 탐침: 예전 `origin` 막힘을 저장한 작업의 목록·상세 HTML과 API 값에 옛 라벨·사유·파일이 없고 "막힘"과 다시 시도 버튼은 남는다. 저장 파일과 입력 상태는 바뀌지 않으며, 다시 시도하면 READY까지 간다. `render.test.js`의 새 시험이 같은 동작을 지킨다 |

### 수정 1차가 만든 회귀
찾지 못했다.
- 호출·검사별 원본 감시는 되살아나지 않았다. `originState`·`originMoved`·`originErr`·`originChanged`가 없고, `guard.test.js`의 "도는 동안 원본이 바뀌어도 작업은 계속" 시험이 통과한다.
- 커밋이 없는 저장소의 스냅숏이 기준 버전과 같다.
- 다른 막힘 사유(비용 한도)의 라벨과 사유는 그대로 보인다.
- 사유가 없을 때 화면에 빈 괄호·`undefined`·`null`이 나오지 않는다.
- 사유가 없으면 API의 `blocked`가 `null`이 된다. `lp status`는 `d.blocked`가 있을 때만 "막힌 사유" 줄을 쓰므로 오류 없이 그 줄만 빠진다(코드로 확인, 실행하지 않음).

### 후속 권고 (차단 아님)
1. 1차 결과의 후속 4(assume-unchanged)는 이 수정으로 해소됐다. 작업 파일 1차 반환의 "판단·한계"에는 옛 설명이 남아 있지만 "수정 1차"가 더는 맞지 않는다고 적어 두었다.
2. 중재 1차의 후속(#3~#5)은 이번에 손대지 않았고 상태가 같다.
