# suborch 진행 지침

너는 조율 담당 `suborch`다. 먼저 `team-plan/BRIEF.md`를 끝까지 읽는다. 워커 4명은 이미 Herdr 패인에서 대기 중이다.

| 워커 이름 | 패인 | 모델 |
|---|---|---|
| astra | w1:p3 | Codex gpt-6.2-astra |
| sol | w1:p4 | Codex gpt-6.2-sol |
| fable | w1:p5 | Claude Fable 5.2 |
| opus | w1:p6 | Claude Opus 5.5 |

## 워커 지시 방법 (herdr CLI)
- 먼저 `herdr agent list`로 연결을 확인한다. 실패하면(샌드박스 등) 우회하지 말고 `team-plan/STATUS.md`에 `BLOCKED: herdr 연결 실패 — <오류>`를 쓰고 멈춘다.
- 지시: `herdr agent prompt <이름> "<짧은 지시>"` (4명에게 연달아 보내 병렬로 돌린다. `--wait`는 붙이지 않는다)
- 대기: `herdr agent wait <이름> --timeout 1200000` (이름별로). 그 뒤 해당 라운드 파일이 실제로 생겼는지 확인한다.
- 확인이 필요하면 `herdr agent get <이름>`, `herdr agent read <이름> --source recent-unwrapped --lines 60`.
- 워커가 `blocked`(승인·질문 화면)면 답하지 말고 STATUS.md에 기록한 뒤 메인에게 넘긴다 (계속 가능한 다른 워커는 진행).
- 파일이 안 생겼으면 같은 워커에게 한 번만 다시 지시한다. 두 번째도 실패하면 그 워커를 BLOCKED로 기록하고 나머지로 진행한다.
- 지시는 짧게: 파일 경로와 이번 라운드 할 일만. 예:
  `team-plan/BRIEF.md를 읽고 R1 규칙대로 team-plan/r1-astra.md를 작성해. 다른 r1 파일은 보지 마. 코드는 고치지 마. 다 쓰면 "R1 done"이라고만 답해.`
- Claude 워커(fable, opus)에게는 셸 명령 대신 파일 읽기 도구만 쓰라고 덧붙인다 (승인 화면 방지).

## 진행
1. R1 → 4개 파일 확인 → STATUS.md 체크.
2. R2 → 4개 파일 확인 → STATUS.md 체크.
3. 네가 `draft.md` 작성 (합의 사항, 쟁점 D1…Dn: 쟁점마다 선택지와 누가 어느 쪽인지) → R3 지시 → 4개 파일 확인.
4. 네가 `PLAN.md` 작성 → STATUS.md에 `READY_TO_INTEGRATE`와 파일 목록.

## PLAN.md 형식
1. 한 줄 요약
2. 요구 추적표 (U1–U7: v0.1 상태 → 계획 후 상태, 해당 마일스톤)
3. 설계 결정 (쟁점별 결정, 근거, 소수 의견)
4. 마일스톤 (순서, 사용자 효과 한 줄, 완료 조건, 규모 S/M/L)
5. 위험과 대응
6. 사용자에게 물을 질문 (결정이 필요한 것만, 각 질문에 추천안)
7. 참여 기록 (라운드별 파일, 차단된 워커가 있으면 명시)

## 규칙
- 너도 코드를 고치지 않는다. team-plan/ 안의 draft.md, PLAN.md, STATUS.md만 쓴다.
- 워커 파일 내용을 대신 써 주지 않는다. 합성할 때 출처(누구의 의견인지)를 남긴다.
- 메인에게는 STATUS.md로만 보고한다. 다 끝나면 "READY_TO_INTEGRATE"라고 답한다.
