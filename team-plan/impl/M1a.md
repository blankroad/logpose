# M1a — 기본 검증과 변경 검사 (+ 외부 조사 보강 4건)

작업 / 상태 / 담당 역할·모델 / 실행 세션: M1a / WORKING / 오케스트레이터 sol · 구현 opus · 검증 opus-review + sol-review (Herdr 워크스페이스 `m1a`)
목적: 형식적인 항목(린트만 반복, 저장소에 남지 않는 일회성 단언)을 거르고, 종료 코드만으로 통과시키지 않으며, 우회 경로를 넓게 막는다.
비범위: 같은 테스트 케이스의 실패→통과 판정과 일반 러너 프로필(M1b), 격리·실제 중단(M2).
소유 대상 / 작업 위치: `src/*.js`, `ui/*`, `test/*`, `README.md`, `docs/design-harness-codebase.html` / 저장소 작업 트리 `<repo>`에서 직접 수정 (worktree 없음, 브랜치 `main`)
기준 버전: `8670e27` (M0 통합 `af3a69e` + logpose 이름 반영 + 기록)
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
- 상태:
- 세션 ID:
- 바뀐 파일과 요약:
- Node 보고 형식 선택과 확인 방법:
- 테스트: 명령, 결과(개수):
- 이월·남은 제한:

## 검증·중재
검증 결과는 `M1a-review-opus.md`, `M1a-review-sol.md`에 회차별로, 중재안과 오케스트레이터 반환은 `M1a-orch.md`에 쓴다.

## 메인 통합
