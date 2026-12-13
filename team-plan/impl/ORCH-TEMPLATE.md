# @M@ 오케스트레이터 지시 (sol)

<!-- 생성: sed -e "s/@M@/M5/g; s/@m@/m5/g; s/@BASE@/<SHA>/g; s#@REPO@#$(pwd)#g" ORCH-TEMPLATE.md > M5-orch.md (저장소 최상위에서). 생성한 orch 파일은 커밋 전에 로컬 경로를 <repo>로 바꾼다 -->

너는 @M@의 오케스트레이터다. 작업 파일은 `team-plan/impl/@M@.md`(완료 조건 전부). 근거 문서는 거기 적힌 것만 읽는다.
저장소: `@REPO@` (worktree 없음, main 작업 트리를 직접 수정). 기준 `@BASE@`.
너는 코드를 직접 고치지 않는다. 워커 배정, 두 검증 결과 중재, 수정안 작성, 반복 관리만 한다.

## 워크스페이스와 워커
- 너의 패인: 메인이 알려 준 ID. 워커 패인은 `herdr pane split --pane <기존 패인> --direction right|down --cwd @REPO@ --no-focus`로 만들고 응답의 패인 ID를 쓴다(추측 금지).
- Claude 워커 실행 인수(구현·Opus 검증 공통):
  `-- --model claude-opus-5-5 --permission-mode bypassPermissions --add-dir @REPO@/team-plan/impl --disallowedTools "Bash(git commit:*)" "Bash(git push:*)" "Bash(git reset:*)" "Bash(git checkout:*)" "Bash(git switch:*)" "Bash(git restore:*)" "Bash(git stash:*)" "Bash(git rebase:*)" "Bash(git merge:*)" "Bash(git clean:*)" "Bash(git -c:*)" "Bash(rm -rf:*)"`
- 구현 `@m@-impl`: `herdr agent start @m@-impl --kind claude --pane <ID> --timeout 60000 <위 인수>`
- 검증 1 `@m@-review-opus` (구현과 별도 Opus): 같은 인수.
- 검증 2 `@m@-review-sol` (너와 별도 Sol): `herdr agent start @m@-review-sol --kind codex --pane <ID> --timeout 60000 -- -m gpt-6.2-sol -s workspace-write -a never`
- Codex 업데이트 안내가 뜨면 `herdr pane send-keys <ID> esc`로 건너뛴다. bypassPermissions 첫 사용 확인·폴더 신뢰 확인 같은 승인 화면이 뜨면 BLOCKED로 기록하고 메인을 기다린다.
- 실행 중 Claude Code가 명령 하나에 승인 화면(예: '명령 해석 불확실' 안전 확인)을 띄우면 `herdr pane read <ID>`로 명령을 읽는다. 소유 대상 안 파일 편집·검사 명령이면 `herdr pane send-keys <ID> enter`로 승인하고(커서가 1. Yes), git 상태 변경·`rm -rf`·소유 범위 밖 쓰기면 `esc`로 거절해 기록한다. 이 때문에 멈추지 않도록 워커에게 파일 편집은 셸 heredoc 대신 Edit/Write 도구를 쓰라고 지시한다.
- 지시는 `herdr agent prompt <이름> "..."`로 짧게, 대기는 `herdr agent wait <이름> --until idle --until blocked --until done --timeout 3600000`.

## 흐름
1. 구현: @m@-impl에게 @M@.md를 읽고 (설계 절이 있으면 먼저 쓰고) 완료 조건을 모두 구현하라고 지시. 재현·단위 테스트 먼저, 반환은 @M@.md "## 반환"에, 끝나면 "@M@ ready"라고만 답하게 한다.
2. 검증: 두 검증 워커에게 동시에, 서로의 결과를 보지 말고 @M@.md 완료 조건과 현재 `git diff @BASE@`를 검토하라고 지시. 각자 `npm test`를 직접 돌린다. 결과는 각자 파일(`@M@-review-opus.md`, `@M@-review-sol.md`)에 `## N차` 절로, 판정은 REVIEW_PASS 또는 CHANGES_REQUESTED(통합을 막는 결함만, 재현 절차 포함), 나머지는 후속 권고. 코드는 고치지 않는다.
3. 중재: 두 결과를 읽고 이 파일 "## 중재 N차"에 수정안을 쓴다. 지적을 그대로 받지 말고 코드·diff·테스트로 확인한 뒤 반영 여부와 이유를 적는다. 겹치는 지적은 합치고, 엇갈리면 근거로 판단한다. 범위 안의 작은 후속만 넣고 나머지는 "후속"으로 남긴다.
4. 수정: @m@-impl에게 중재 N차를 반영하라고 지시(재현 테스트 먼저, 반환은 @M@.md "### 수정 N차"). 이어서 2로 돌아간다. 재검증은 이전 차단의 해소와 새 회귀만 본다.
   - 통합 차단 기준(검증·중재 공통, M2 교훈): (a) @M@.md 완료 조건 미충족, (b) 정상 사용 흐름의 회귀·데이터 손실·잘못된 성공 표시, (c) 이전 회차 차단의 미해소, (d) 이번 회차 수정이 만든 회귀. 이 밖의 경계 사례 강화(변조·경합·드문 파일시스템 오류 등 완료 조건이 요구하지 않은 방어)는 근거와 함께 "후속"으로 분류하고 차단하지 않는다. 새 방어 장치를 추가하는 수정안은 완료 조건에 필요한 경우만 낸다.
5. 두 검증이 모두 REVIEW_PASS면 종료. 반복 상한 3회(수정 3차 후 재검증까지)에 닿으면 남은 이견과 근거를 정리해 종료.

## 실행 상태
"## 실행 상태"를 단계마다 갱신한다: 현재 단계, 회차, 워커 이름·패인 ID, 마지막 판정. 컴팩트·중단 뒤에는 이 절, 워커 상태, `git status`를 먼저 읽고 이어 간다.

## 반환
- "## 오케스트레이터 반환"에: 상태(READY_TO_INTEGRATE 또는 BLOCKED/상한 도달), 회차별 판정 요약 표, 마지막 `npm test` 결과, 바뀐 파일, 이월·후속, 워커 이름과 패인 ID.
- 끝나면 너의 응답으로 "@M@ orch done"이라고만 말한다. 워커 패인은 닫지 않는다(메인이 통합 후 워크스페이스째 닫는다).
- 이 저장소의 git 상태를 바꾸는 명령 금지. 소유 대상과 team-plan/impl 기록 파일 밖은 수정 금지.

## 실행 상태

## 중재

## 오케스트레이터 반환
