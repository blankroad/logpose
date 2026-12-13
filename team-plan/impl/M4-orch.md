# M4 오케스트레이터 지시 (sol)

너는 M4의 오케스트레이터다. 작업 파일은 `team-plan/impl/M4.md`(완료 조건 전부). 근거 문서는 거기 적힌 것만 읽는다.
저장소: `<repo>` (worktree 없음, main 작업 트리를 직접 수정). 기준 `7f08599`.
너는 코드를 직접 고치지 않는다. 워커 배정, 두 검증 결과 중재, 수정안 작성, 반복 관리만 한다.

## 워크스페이스와 워커
- 너의 패인: 메인이 알려 준 ID. 워커 패인은 `herdr pane split --pane <기존 패인> --direction right|down --cwd <repo> --no-focus`로 만들고 응답의 패인 ID를 쓴다(추측 금지).
- Claude 워커 실행 인수(구현·Opus 검증 공통):
  `-- --model claude-opus-5-5 --permission-mode bypassPermissions --add-dir <repo>/team-plan/impl --disallowedTools "Bash(git commit:*)" "Bash(git push:*)" "Bash(git reset:*)" "Bash(git checkout:*)" "Bash(git switch:*)" "Bash(git restore:*)" "Bash(git stash:*)" "Bash(git rebase:*)" "Bash(git merge:*)" "Bash(git clean:*)" "Bash(git -c:*)" "Bash(rm -rf:*)"`
- 구현 `m4-impl`: `herdr agent start m4-impl --kind claude --pane <ID> --timeout 60000 <위 인수>`
- 검증 1 `m4-review-opus` (구현과 별도 Opus): 같은 인수.
- 검증 2 `m4-review-sol` (너와 별도 Sol): `herdr agent start m4-review-sol --kind codex --pane <ID> --timeout 60000 -- -m gpt-6.2-sol -s workspace-write -a never`
- Codex 업데이트 안내가 뜨면 `herdr pane send-keys <ID> esc`로 건너뛴다. bypassPermissions 첫 사용 확인·폴더 신뢰 확인 같은 승인 화면이 뜨면 BLOCKED로 기록하고 메인을 기다린다.
- 지시는 `herdr agent prompt <이름> "..."`로 짧게, 대기는 `herdr agent wait <이름> --until idle --until blocked --until done --timeout 3600000`.

## 흐름
1. 구현: m4-impl에게 M4.md를 읽고 (설계 절이 있으면 먼저 쓰고) 완료 조건을 모두 구현하라고 지시. 재현·단위 테스트 먼저, 반환은 M4.md "## 반환"에, 끝나면 "M4 ready"라고만 답하게 한다.
2. 검증: 두 검증 워커에게 동시에, 서로의 결과를 보지 말고 M4.md 완료 조건과 현재 `git diff 7f08599`를 검토하라고 지시. 각자 `npm test`를 직접 돌린다. 결과는 각자 파일(`M4-review-opus.md`, `M4-review-sol.md`)에 `## N차` 절로, 판정은 REVIEW_PASS 또는 CHANGES_REQUESTED(통합을 막는 결함만, 재현 절차 포함), 나머지는 후속 권고. 코드는 고치지 않는다.
3. 중재: 두 결과를 읽고 이 파일 "## 중재 N차"에 수정안을 쓴다. 지적을 그대로 받지 말고 코드·diff·테스트로 확인한 뒤 반영 여부와 이유를 적는다. 겹치는 지적은 합치고, 엇갈리면 근거로 판단한다. 범위 안의 작은 후속만 넣고 나머지는 "후속"으로 남긴다.
4. 수정: m4-impl에게 중재 N차를 반영하라고 지시(재현 테스트 먼저, 반환은 M4.md "### 수정 N차"). 이어서 2로 돌아간다. 재검증은 이전 차단의 해소와 새 회귀만 본다.
   - 통합 차단 기준(검증·중재 공통, M2 교훈): (a) M4.md 완료 조건 미충족, (b) 정상 사용 흐름의 회귀·데이터 손실·잘못된 성공 표시, (c) 이전 회차 차단의 미해소, (d) 이번 회차 수정이 만든 회귀. 이 밖의 경계 사례 강화(변조·경합·드문 파일시스템 오류 등 완료 조건이 요구하지 않은 방어)는 근거와 함께 "후속"으로 분류하고 차단하지 않는다. 새 방어 장치를 추가하는 수정안은 완료 조건에 필요한 경우만 낸다.
5. 두 검증이 모두 REVIEW_PASS면 종료. 반복 상한 3회(수정 3차 후 재검증까지)에 닿으면 남은 이견과 근거를 정리해 종료.

## 실행 상태
"## 실행 상태"를 단계마다 갱신한다: 현재 단계, 회차, 워커 이름·패인 ID, 마지막 판정. 컴팩트·중단 뒤에는 이 절, 워커 상태, `git status`를 먼저 읽고 이어 간다.

## 반환
- "## 오케스트레이터 반환"에: 상태(READY_TO_INTEGRATE 또는 BLOCKED/상한 도달), 회차별 판정 요약 표, 마지막 `npm test` 결과, 바뀐 파일, 이월·후속, 워커 이름과 패인 ID.
- 끝나면 너의 응답으로 "M4 orch done"이라고만 말한다. 워커 패인은 닫지 않는다(메인이 통합 후 워크스페이스째 닫는다).
- 이 저장소의 git 상태를 바꾸는 명령 금지. 소유 대상과 team-plan/impl 기록 파일 밖은 수정 금지.

## 실행 상태

- 단계: 독립 검증 3차 및 중재 완료, `READY_TO_INTEGRATE`. 기준 `7f08599`.
- 워커: `m4-orch` `w7:p1`, `m4-impl` `w7:p2` (세션 `<session>`), `m4-review-opus` `w7:p3` (세션 `<session>`), `m4-review-sol` `w7:p4`.
- 마지막 판정: 검증 3차 Opus·Sol 모두 `REVIEW_PASS`. 수정 2차에서 이전 차단 해소. 구현 및 Opus 최종 전체 테스트 284/284 통과.
- 메인 추가 지시: Claude 안전 확인 시 `herdr pane read`로 명령 전체를 확인한다. 소유 범위 안 편집·검사 명령은 `1. Yes`가 선택된 경우 Enter, git 상태 변경·`rm -rf`·소유 범위 밖 쓰기는 Esc로 거절하고 기록한다. 파일 편집에는 Edit/Write를 사용한다.

## 중재

## 중재 1차

Opus는 기본 양식·회귀 테스트가 완료 조건을 충족한다고 판단했다. Sol이 보고한 추가 정상 입력을 별도로 확인한 결과, 다음 네 건은 조건 (a)·(b)에 해당한다. 네 건 모두 재현 테스트를 먼저 추가하고 필수 경로에 필요한 범위만 수정한다.

| 차단 | 확인 근거 | 수정안 |
| --- | --- | --- |
| 승인된 테스트 경로가 코드로 분류됨 (조건 2·3) | Sol의 FakeAgent 작업에서 `testDir: qa/`와 승인된 `qa/add-cases.mjs` 테스트를 실행했지만 문서 검사는 `no-test-ref`였다. 현재 `stepDocs`는 `testGlobs`만 넘긴다. `checkDocs` 직접 실행에서도 해당 파일이 `refs.code`로 분류됐다. | 러너가 이미 쓰는 `testFilesOf`를 재사용해 승인 계획의 `testFiles`·`testCases` 경로를 문서 검사에 전달한다. 기존 테스트 glob과 파일 존재 검사는 적용한다. 유일한 테스트 참조가 `qa/add-cases.mjs`인 전체 흐름을 검증한다. |
| 한글 코드·테스트 경로가 검사에서 빠짐 (조건 3) | 올바른 참조와 없는 `src/없는파일.js`를 함께 넣은 `checkDocs`가 `ok: true`를 반환했다. `PATH_RE`의 ASCII 분절 제한으로 파일 검사에 도달하지 않는다. | 양식이 안내하는 코드 표시 속 한글 경로를 파일 검사에 포함한다. 있는 한글 코드·테스트 경로의 통과와 없는 경로의 별도 실패 사유를 검증한다. |
| `REQ-1a`가 승인 `REQ-1`로 집계됨 (조건 3) | 실제 `REQ-1` 없이 `REQ-1a`를 넣어 `ok: true`, `refs.req: [REQ-1]`을 직접 재현했다. 끝 경계가 숫자만 차단한다. | 승인 ID를 독립 토큰으로 집계해 부분 일치를 제거한다. `REQ-1a`만 있으면 `REQ-1` 누락으로 실패하고 정상 표기의 `REQ-1`은 통과하도록 검증한다. |
| 빈 Markdown 코드 블록이 본문으로 집계됨 (조건 1·3) | `tech-note.md`의 필수 제목마다 펜스 두 줄만 넣어 섹션 길이 6과 `ok: true`를 직접 재현했다. | 여닫는 Markdown 펜스를 본문 길이에서 제외하고 실제 코드 본문은 집계한다. 기존 단일 양식의 빈 펜스 실패와 내용 있는 코드 블록 통과를 검증한다. |

후속은 매니페스트의 wildcard 거절, `.gitignore` 산출 경로의 안내와 무시 파일 감시, 하위 섹션 집계 옵션, 이전부터 이어지는 `docAttempts`, 확장자 같은 인라인 식별자의 경로 추정, UI 경로 예시와 주석 위치, M2-6의 시간 의존 검사다. 기본 배포 양식은 구체 산출 경로를 사용하고, 하위 섹션 집계는 문서화돼 있다. 네 차단을 해소하는 데 이 후속 변경은 필요하지 않다.

`npm test`는 구현 277/277, Opus 재실행 277/277이다. Sol의 제한 환경에서 루프백 바인딩 `EPERM` 5건과 타이밍 2건이 실패했다. Sol 단독 재검사에서 타이밍 2건이 모두 통과했고, Opus의 M2-6도 단독 및 전체 재실행에서 통과했다. 테스트 제약은 판정표에 보존한다.

## 중재 2차

두 검증 모두 1차 차단 4건 해소를 확인했다. Opus는 새 회귀를 찾지 못했고 Sol은 실제 Runner에서 SADS의 정상 코드 예제가 3회 거절됨을 확인했다. `parseSections`로 동일한 본문을 직접 확인한 결과, 외부 물결표 펜스 안의 백틱 JSON 예제에서 공백 제외 21자가 11자로 줄었다. SADS 최소 20자에 미달한다. 수정 1차가 `continue`를 추가하며 내부 구분자 두 줄을 버린 회귀로 기준 (a)·(b)·(d)에 해당한다.

수정안은 Markdown 섹션 파싱이 바깥 펜스의 열림 문자와 길이를 기억하고 실제 여닫는 줄만 본문에서 제외하도록 하는 것이다. 블록 내부의 다른 문자 또는 더 짧은 펜스 줄은 코드 본문으로 보존한다. SADS 정상 예제 실패를 먼저 재현하고, 수정 뒤 정상 산출 통과와 빈 펜스 거절 유지까지 확인한다.

후속은 1차 분류를 유지한다. 새로 나온 계층형 ID(`REQ-1-1`, `REQ-1.2`)와 재계획 전 테스트 경로의 분류는 코드가 사용하는 `REQ-n` 승인 형식과 파일 존재 검사에 비추어 이번 통합을 막지 않는다. Opus 전체 재실행 282/282. Sol 제한 환경의 루프백 오류 5건과 M2-6 시간 초과 1건은 동일 원인이며, M2-6 단독 재검은 통과했다.

## 중재 3차

두 검증 모두 2차 차단이 해소되고 빈 펜스 거절이 유지됐음을 확인했다. 오케스트레이터가 `node --test --test-name-pattern '수정1-4|수정2' test/m4.test.js`를 실행해 3/3 통과를 확인했다. 중첩 펜스의 `docRefs` 사례는 두 결과에서 겹친다. 코드 비교로 수정 2차가 `parseSections`만 바꿨음을 확인했고, 예제 내부에 인라인 경로를 넣은 경우의 기존 참조 처리로 후속 분류한다. 흐름 4 기준의 남은 통합 차단은 없다.

## 오케스트레이터 반환

- 상태: **READY_TO_INTEGRATE**. 기준 `7f08599`, `w7(m4)`, main 작업 트리. 수정 2회와 독립 검증 3회를 완료했다.

| 검증 회차 | 대상 | Opus | Sol | 중재 결과 |
| --- | --- | --- | --- | --- |
| 1차 | 초기 구현 | `REVIEW_PASS` | `CHANGES_REQUESTED` | 테스트 경로 분류, 한글 참조, 승인 ID 토큰, 빈 Markdown 펜스 차단 4건 채택 |
| 2차 | 수정 1차 | `REVIEW_PASS` | `CHANGES_REQUESTED` | 이전 4건 해소, 정상 SADS Markdown 코드 예제 거절 회귀 1건 채택 |
| 3차 | 수정 2차 | `REVIEW_PASS` | `REVIEW_PASS` | 이전 회귀 해소, 빈 펜스 거절 유지, 새 통합 차단 없음 |

- 마지막 `npm test`: 구현 워커 284/284 통과. Opus는 첫 전체 실행 283/284에서 M2-6 시간 초과 1건을 관측했고, 해당 테스트 단독 1/1 및 전체 재실행 284/284 통과(종료 코드 0)를 확인했다. Sol 직접 실행은 270 통과·6 실패·8 건너뜀(종료 코드 1)이었다. 실패는 제한 환경의 `127.0.0.1` 바인딩 `EPERM` 5건과 M2-6 시간 초과 1건이며 Sol의 M2-6 단독 재실행은 통과했다. 건너뛴 8건은 `ps`·`sandbox-exec` 제약이다. 오케스트레이터의 차단 재현 테스트는 수정 1차 5/5, 수정 2차 3/3, `git diff --check 7f08599` 통과.
- 변경 파일: `src/{docset,ledger,prompts,runner,server}.js`, `ui/{app.js,index.html,style.css}`, `test/{m4,ui-app}.test.js`, `templates/docs/html-tech-doc/{manifest.json,template.html}`, `templates/docs/aspice-sads-suds/{manifest.json,SADS.md,SUDS.md}`, `README.md`, `docs/design-harness-codebase.html`. 진행 기록은 `team-plan/impl/{M4,M4-orch,M4-review-opus,M4-review-sol}.md`. 메인 소유의 `team-plan/STATUS.md`·`team-plan/impl/ORCH-TEMPLATE.md` 변경은 위 목록에서 제외했다.
- 후속: 사용자 매니페스트 wildcard 검사, Git 무시 경로 안내·감시, 하위 섹션 집계 옵션, 문서 검사 실패 횟수 초기화, 인라인 경로 추정·중첩 펜스 참조 추출, 계층형 요구 ID, 재계획 전 테스트 경로 분류, UI 경로 예시와 주석 위치, M2-6 시간 의존 테스트. 통합 차단 이월 없음.
- 워커 및 패인: `m4-orch` `w7:p1`, `m4-impl` `w7:p2`, `m4-review-opus` `w7:p3`, `m4-review-sol` `w7:p4`. 메인의 통합 및 정리를 위해 네 패인을 열어 두었다.
