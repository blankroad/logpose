# M1a 오케스트레이터 지시 (sol)

너는 M1a의 오케스트레이터다. 작업 파일은 `team-plan/impl/M1a.md`(완료 조건 1~16). 근거 문서는 거기 적힌 것만 읽는다.
저장소: `<repo>` (worktree 없음, main 작업 트리를 직접 수정). 기준 `8670e27`.
너는 코드를 직접 고치지 않는다. 워커 배정, 두 검증 결과 중재, 수정안 작성, 반복 관리만 한다.

## 워크스페이스와 워커
- 너의 패인: 메인이 알려 준 ID. 워커 패인은 `herdr pane split --pane <기존 패인> --direction right|down --cwd <repo> --no-focus`로 만들고 응답의 패인 ID를 쓴다(추측 금지).
- 구현 `m1a-impl` (Opus):
  `herdr agent start m1a-impl --kind claude --pane <ID> --timeout 60000 -- --model claude-opus-5-5 --permission-mode acceptEdits --add-dir <repo>/team-plan/impl --allowedTools "Bash(npm test)" "Bash(node:*)" "Bash(git status:*)" "Bash(git diff:*)" "Bash(git log:*)" "Bash(ls:*)"`
- 검증 1 `m1a-review-opus` (Opus, 구현과 별도): 위와 같은 인수.
- 검증 2 `m1a-review-sol` (Sol, 너와 별도): `herdr agent start m1a-review-sol --kind codex --pane <ID> --timeout 60000 -- -m gpt-6.2-sol -s workspace-write -a never`
- Codex 시작 때 업데이트 안내가 뜨면 `herdr pane send-keys <ID> esc`로 건너뛴다. Claude의 셸 명령 승인 화면이 뜨면 승인하지 말고 워커에게 "파일은 Read/Grep 도구로, 셸은 허용된 단일 명령만"이라고 다시 지시한다. 폴더 신뢰 확인 등 그 밖의 승인 화면은 BLOCKED로 기록하고 메인을 기다린다.
- 지시는 `herdr agent prompt <이름> "..."`로 짧게, 대기는 `herdr agent wait <이름> --until idle --until blocked --until done --timeout 3600000`.

## 흐름
1. 구현: m1a-impl에게 M1a.md를 읽고 완료 조건 1~16을 구현하라고 지시. 재현·단위 테스트 먼저, 반환은 M1a.md "## 반환"에, 끝나면 "M1a ready"라고만 답하게 한다.
2. 검증: 두 검증 워커에게 동시에, 서로의 결과를 보지 말고 M1a.md 완료 조건과 현재 `git diff`(기준 8670e27)를 검토하라고 지시. 각자 `npm test`를 직접 돌린다. 결과는 각자 파일(`M1a-review-opus.md`, `M1a-review-sol.md`)에 `## N차` 절로, 판정은 REVIEW_PASS 또는 CHANGES_REQUESTED(통합을 막는 결함만, 재현 절차 포함), 나머지는 후속 권고. 코드는 고치지 않는다.
3. 중재: 두 결과를 읽고 이 파일 "## 중재 N차"에 수정안을 쓴다. 겹치는 지적은 합치고, 엇갈리면 근거(코드 위치·재현)를 보고 판단해 이유를 적는다. 후속 권고 중 범위 안의 작은 것만 넣고 나머지는 "후속"으로 남긴다.
4. 수정: m1a-impl에게 중재 N차를 반영하라고 지시(재현 테스트 먼저, 반환은 M1a.md "### 수정 N차"). 이어서 2로 돌아간다. 재검증은 이전 차단의 해소와 새 회귀만 본다.
5. 두 검증이 모두 REVIEW_PASS면 종료. 반복 상한 3회(수정 3차 후 재검증까지)에 닿으면 남은 이견과 근거를 정리해 종료.

## 반환
- 이 파일 "## 오케스트레이터 반환"에: 상태(READY_TO_INTEGRATE 또는 BLOCKED/상한 도달), 회차별 판정 요약, 마지막 `npm test` 결과, 바뀐 파일, 이월·후속, 워커 이름과 패인 ID.
- 끝나면 너의 응답으로 "M1a orch done"이라고만 말한다. 워커 패인은 닫지 않는다(메인이 통합 후 워크스페이스째 닫는다).
- git 변경 명령 금지. 소유 대상과 team-plan/impl 기록 파일 밖은 수정 금지.

## 중재

## 오케스트레이터 반환
