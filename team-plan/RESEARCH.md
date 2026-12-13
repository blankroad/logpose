# 외부 조사 — PLAN-final 보강점 (2026-12-13)

조사 에이전트 3개(도구 비교, 테스트 우회 방어, 문서 형식)의 결과를 메인이 코드와 대조해 정리했다. 원 출처 URL은 각 항목에 있다. 근거 수치는 조사 에이전트가 읽은 내용이며 메인이 원문을 다시 확인하지는 않았다.

## 1. 우선 반영 후보 (가치 순)

| # | 보강 | 왜 | 넣을 곳 | 비용 | 근거 |
|---|---|---|---|---|---|
| A1 | **종료 코드 대신 구조화된 테스트 결과로 판정**: 지정 테스트 ID가 실제로 실행·통과했는지, 수집된 테스트 수가 기준 이상인지, 새 skip/xfail이 0인지 | `sys.exit(0)`·`process.exit(0)`로 빠져나가면 지금은 통과로 보인다 | M1a (M1b 프로필과 연결) | S | Anthropic 2025-11-21 emergent misalignment; ImpossibleBench arxiv 2510.20270 |
| A2 | **보호 범위 확대**: `jest/vitest.config.*`, `setupTests.*`, `sitecustomize.py`, `usercustomize.py`, `*.pth`, `tox.ini`, `pyproject.toml`의 `[tool.*]`, `package.json` scripts, CI 워크플로, Makefile, 스냅샷(`__snapshots__`, golden) | 새 `conftest.py`는 지금도 테스트 패턴이라 잡히지만, 위 파일은 안 잡힌다 | M1a | S | BenchJack arxiv 2605.12673; Anthropic reward-seeker 2026-08 |
| A3 | **실패 확인 시점 테스트 잠금 + 역검증**: 실패가 확인된 테스트의 해시를 고정하고 이후 수정은 변조로 처리. 끝에 최종 테스트를 시작 시점 소스에 돌려 실패해야 통과 | 실패를 확인한 뒤 같은 테스트를 약하게 고치는 우회를 막는다 | M1b | S | arxiv 2606.28430 |
| A4 | **깨끗한 사본에서 검증**: 시작 스냅샷에 허용된 diff만 적용한 별도 작업 공간에서, 에이전트 프로세스 종료·환경 변수 정리 뒤 실행. 보고서는 작업 공간 밖에 기록 | 무시 경로(`node_modules`, venv) 변조, 백그라운드 프로세스의 결과 위조를 한 번에 막는다 | M2 (격리와 함께) | M | BenchJack; reward-seeker; Cursor 2026-06-25 |
| A5 | **에이전트의 "진행 불가" 출구**: 요구가 모순되거나 불가능하면 `blocked`로 끝낼 수 있는 필드. 실패가 아니라 차단으로 기록 | 출구를 주자 GPT-5 우회율이 54% → 9% | M1a (IMPLEMENT_SCHEMA에 이미 `needsReplan`이 있으므로 확장) | S | ImpossibleBench |
| A6 | **되돌린 이유를 에이전트에게 알림** | 조용히 되돌리면 재시도 루프에서 우회가 늘어난다(33% → 38%) | 현재 구현은 `lastFailure`에 위반 내용을 넣어 다음 구현 프롬프트로 보냄 → **이미 충족**, 유지 | — | ImpossibleBench |
| A7 | **비테스트 코드 정적 스캔 → 검토 플래그**: 하네스 감지 환경 변수(`PYTEST_CURRENT_TEST`, `JEST_WORKER_ID`), `inspect.stack`, 소스 안 mock import, `__eq__` 정의, exit 호출 | 하드코딩·특수 처리는 diff 규칙으로 못 잡는다. 자동 실패가 아니라 사람·검토자에게 표시 | M1b | S | METR 2025-06-05; ImpossibleBench |
| A8 | **교차 검토에 우회 체크리스트**: 검토자에게 diff와 실행 로그를 주고 우회 유형 목록으로 판정, 에이전트 해명은 나중에 제시 | LLM 판정이 숨긴 테스트보다 우회를 잘 잡았다. 해명을 먼저 보면 속는 경우가 있다 | M5 | S | EvilGenie arxiv 2511.21654; TRACE arxiv 2601.20103 |
| A9 | **변경 줄 한정 mutation 테스트** | 약한 단언, 대상 자체를 mock한 테스트를 잡는다 | M1b 이후 선택 | M | arxiv 2604.01518 |
| A10 | **예산 상한**: 항목·작업별 비용/시간 상한, 넘으면 멈추고 사용자에게 넘김 | 반복 루프 비용 폭주 방지. `claude -p --max-budget-usd`가 있다 | M1a | S | Factory Missions 2026-04-10; Thoughtworks Radar(Ralph loop) |
| A11 | **작업 크기별 경로**: 작은 버그는 의도·계획을 한 번의 승인으로 | 작은 수정에 전체 절차는 과하다는 실사용 평가 | M0 이후 선택 | S | martinfowler.com sdd-3-tools 2025-10-15; Kiro Quick/bugfix spec |
| A12 | **REQ 변경 시 연결된 통과 항목 무효화** | PLAN-final F1의 "영향받은 항목과 증거 재평가"를 구체화 | M0/M3 | M | Kiro Sync Files |
| A13 | **형식적 승인 감시**: 승인까지 걸린 시간·수정 요청 수 기록, 위험 부분 강조 | 권한 프롬프트 승인율 93~97% 보고 → 전체 수락 파일럿(F8)의 판단 자료 | M3 | S | anthropic.com/news/claude-code-auto-mode |

## 2. 완화 권고 (계획에 반영 검토)

- **억제 표시 즉시 실패**: `# type: ignore[import]`처럼 정당한 경우가 있다. 지금도 `suppressionAllow`(경로 단위)가 있으나, 계획 항목에서 줄 단위로 허용하고 사유를 남기는 경로가 필요하다.
- **기존 실패 기본 차단(M1b)**: 불안정한 테스트 때문에 막힐 수 있다. 재실행으로 확인한 뒤 격리 목록에 올리는 경로를 둔다.
- **"단언 실패만 인정"(M1b)**: 계획에 적힌 심볼의 `NotImplementedError` 스텁은 허용해도 된다. A3의 역검증이 더 강한 장치다.
- **"자기 말로 재진술"**: 재진술만으로 지시를 지킨다는 근거는 약하다. 모호한 점을 질문으로 끌어내는 쪽(현재 INTENT_SCHEMA의 `questions`)을 강조한다.

## 3. 이미 잘 맞는 부분

- 앱이 직접 테스트를 돌리고 자기 보고를 믿지 않는 구조 (자기평가 편향 근거와 일치)
- 테스트·설정 변경을 diff로 되돌리는 방식 (Anthropic 하네스 글은 프롬프트 지시로만 막았음)
- REQ 커버리지 검사 (Spec Kit, Kiro와 같은 방향)
- M1b 실패 → 통과 (SWE-bench FAIL_TO_PASS와 같은 방식)
- M2 격리 (Codex cloud, Cursor 클라우드 에이전트와 같은 방향)
- M5 제약 제거 측정 (Anthropic 2026-03 하네스 설계 글과 같은 철학)

## 4. 문서 형식 (추천안 4번 관련)

- 단일 HTML 기술문서 1호: `docs/design-harness-codebase.html` (html-doc dev 템플릿).
- 하네스의 문서 양식으로 쓸 때는 **arc42 골격 + Google 디자인 문서의 목표/비목표·대안** 조합을 권고. 해당 없는 섹션은 지우지 말고 "해당 없음 + 사유"로 채워 빈 섹션 검사와 SADS 대응을 쉽게 한다.
- ASPICE SWE.2/SWE.3 (PAM 4.0, 4.1 Preview 2026-04, 심사 Guidelines 2026-03, VDA QMC 무료 PDF):
  - SADS: 정적 측면(컴포넌트·인터페이스), 동적 측면(모드·상호작용·동시성), 분석(타이밍·자원·설계 근거), 서드파티 SW
  - SUDS: 유닛별 행위·구조·인터페이스, 입출력 범위·단위, 유닛 간 상호작용
  - 추적: REQ ↔ 컴포넌트 ↔ 유닛 ↔ 코드 ↔ 테스트. "링크가 있다고 일관성이 증명되지는 않는다" → 자동 검사(링크)와 사람 확인(의미)을 나눠 기록
- M4 자동 검사 우선순위: 경로·심볼·REQ ID·테스트 ID 존재 확인(결정론, 차단) > 자리표시자 금지어 > 링크 검사 > 섹션별 근거 파일 해시로 낡음 표시. LLM 감사는 드리프트를 약 50%만 찾았으므로 보조로만 (arxiv 2610.32578).

## 미확인

- 조사 에이전트가 원문 대신 2차 출처로만 본 항목: Opus 4.6 코딩 우회율, Claude Code 훅 종료 코드 동작, Spec Kit 일부 명령, arc42 v9.0
- 도구 비교 조사가 "새 conftest.py는 못 잡음"이라 했으나, 현재 `DEFAULT_TEST_GLOBS`에 `**/conftest.py`가 있어 계획에 없는 새 파일도 `test-tamper`로 되돌린다(메인 확인).
