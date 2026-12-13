# STATUS — 하네스 계획안 팀 작업

작업 / 상태 / 담당: 계획안 3라운드 토론 / READY_TO_INTEGRATE / 조율 suborch(gpt-6.2-sol), 워커 astra·sol·fable·opus
목적 / 비범위 / 완료 조건: BRIEF.md 참고. 완료 = PLAN.md 작성 + 이 파일에 READY_TO_INTEGRATE
소유 대상 / 작업 위치 / 기준: todo/team-plan/ (각자 자기 파일만) / 기준 해시 7a6cc3a7d74565ba (README+src+ui)
통합: 메인(Claude 세션)이 PLAN.md 검토 후 사용자에게 보고. 외부 반영 없음.

## 진행 기록 (suborch가 갱신)
- [x] R1: r1-astra / r1-sol / r1-fable / r1-opus
- [x] R2: r2-astra / r2-sol / r2-fable / r2-opus
- [x] R3: draft.md → r3-astra / r3-sol / r3-fable / r3-opus
- [x] PLAN.md

## 인계 산출물

- 최종 계획 [PLAN.md](PLAN.md) · 쟁점 초안 [draft.md](draft.md)
- R1 [r1-astra.md](r1-astra.md) · [r1-sol.md](r1-sol.md) · [r1-fable.md](r1-fable.md) · [r1-opus.md](r1-opus.md)
- R2 [r2-astra.md](r2-astra.md) · [r2-sol.md](r2-sol.md) · [r2-fable.md](r2-fable.md) · [r2-opus.md](r2-opus.md)
- R3 [r3-astra.md](r3-astra.md) · [r3-sol.md](r3-sol.md) · [r3-fable.md](r3-fable.md) · [r3-opus.md](r3-opus.md)

검증 결과 — Herdr 연결 성공, 워커 차단 없음, 라운드 파일 12개와 분량 제한 확인, PLAN의 7개 섹션·U1–U7 추적·D1–D6 결정·M0–M6 완료 조건·참조 링크 확인. v0.1 기존 테스트 16개 통과(`node --test test/*.test.js`).

통합 시 확인 — Node를 첫 적용 스택으로 가정했다. 실행 격리 방식과 작업 인계, 최종 수락 정책, 실제 문서 양식과 게시 범위, 교차 검토 환경은 PLAN의 사용자 결정 항목에 남겼다. 다음 소유자는 메인이다.

## 메인 메모
- 19:27 BRIEF.md에 "추가 관찰 2"(요구사항 목록 갱신 결함) 추가. R2 지시 때 워커들이 함께 보도록 해 주세요.

## 메인 통합 (19:34)
- 상태: DONE (메인 검토 완료, 독립 검토자는 따로 두지 않음)
- 확인: PLAN.md 7개 섹션, D1–D6 결정과 소수 의견 출처 링크 확인. 인용 줄 표본(src/runner.js:147–158, 443–455, src/git.js:28–36) 대조 일치.
- 코드 무변경 확인: README+src+ui 해시 7a6cc3a7d74565ba 그대로, team-plan 밖 변경 파일 없음, 테스트 16/16 통과.
- 역할 반환: suborch·astra·sol·fable·opus 작업 종료. 패인 w1:p2–p6은 사용자 확인용으로 남겨 둠 (종료는 사용자 지시 시).

## 최종 합의 라운드
- 중재 sol, 참여 astra·fable. 지침: MEDIATION.md. 메인이 NEXT 줄을 보고 전달.
NEXT: astra,fable → m0-sol.md, MEDIATION.md, PLAN.md → m1-astra.md, m1-fable.md
NEXT: astra,fable → m2-sol.md, MEDIATION.md → m3-astra.md, m3-fable.md
- 5단계 판정 — F1–F8 합의. Fable의 F6 조건을 `PLAN-final.md`의 M1a 완료 조건에 반영했다. 추가 조정 라운드 없이 6단계를 완료했다.
MEDIATION_DONE

- 최종 계획 [PLAN-final.md](PLAN-final.md)
- 중재 산출물 [m0-sol.md](m0-sol.md), [m1-astra.md](m1-astra.md), [m1-fable.md](m1-fable.md), [m2-sol.md](m2-sol.md), [m3-astra.md](m3-astra.md), [m3-fable.md](m3-fable.md)

## 메인 통합 — 최종 합의 라운드 (19:56)
- DONE. PLAN-final.md 검토: 합의 표 F1–F8, Fable F6 조건 문장이 M1a 완료 조건에 원문 취지대로 반영됨 확인. 코드 무변경(해시 7a6cc3a7d74565ba).
- Sol은 샌드박스로 herdr 연결 불가 → 중재 판단은 Sol(파일), 지시 전달은 메인이 NEXT 줄대로 수행.

## 사용자 결정 반영 (2026-12-13 20:09)
- 사용자 지시 "M1a 보강 네 가지 반영": RESEARCH.md A1·A2·A5·A10을 PLAN-final.md M1a 완료 조건에 추가, M1a 규모 S–M → M, 넘칠 때 이월 대상을 출구·비용 상한으로 변경. 참여자 재합의 라운드는 열지 않음(사용자 결정).
