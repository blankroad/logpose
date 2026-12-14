# logpose v2 설계

v2는 task-team 코딩 흐름을 앱이 직접 돌리는 하네스다. 사람(또는 메인 에이전트)이 작업 파일을 넘기면, 앱이 구현 → 검사 → 독립 검증 2명 → 중재 → 수정을 최대 N회차 돌린다. 끝나면 사용자가 변경을 원본에 가져온다. 현황판은 에이전트와 사용자가 같은 진행 상태를 보는 화면이다.

v1(`v1` 태그)의 의도 확인·요구 초안·계획 승인, node 프로필(junit 케이스 판정), 보호 파일·우회 표시·테스트 잠금·린트 수정, 문서 단계, 지표, OS 실행 경계, 서명 기록, 앱 상태 변조 복원은 넣지 않는다. 새 요구가 생기면 이 문서의 범위와 대조해 사용자에게 먼저 묻는다.

## 1. 원칙

1. **흐름은 앱이 몬다.** 단계 순서, 회차 한도, 검사 실행, 끝 판정은 앱 코드가 정한다. 에이전트에게 "다음 단계로 가라"고 맡기지 않는다.
2. **조건 상태는 앱이 계산한다.** 에이전트의 구조화 반환값(구현·검증·중재)과 검사 명령 결과만 센다. 실시간 출력의 문장은 세지 않는다.
3. **원본은 가져오기로만 바뀐다.** 작업은 격리 사본에서 하고, 가져오기 전에 원본이 시작 때와 같은지 확인한다.
4. **작게 유지한다.** 에이전트의 실수(원본 쓰기 등)는 호출 앞뒤로 원본 상태를 비교해 막는 정도로 다룬다. 공격 대비 장치는 두지 않는다.

## 2. 작업 파일 (입력)

```json
{
  "title": "로그인 실패 5회 시 계정 잠금",
  "repo": "/home/dev/api-server",
  "purpose": "로그인을 5회 연속 실패하면 계정을 15분 잠근다",
  "conditions": [
    { "id": "C1", "text": "6번째 시도는 잠금 응답(423)", "verify": "review" },
    { "id": "C2", "text": "성공 로그인 때 실패 횟수 초기화", "verify": "review" },
    { "id": "C3", "text": "15분 뒤 자동 해제", "verify": "review" },
    { "id": "C4", "text": "기존 테스트 모두 통과", "verify": "check" }
  ],
  "nonScope": ["관리자 잠금 해제 화면", "알림 메일"],
  "owned": ["src/auth/**", "test/lockout.test.ts"],
  "check": "npm test",
  "roles": {
    "impl": { "kind": "claude", "model": "claude-opus-5-5", "effort": "high" },
    "rev1": { "kind": "claude", "model": "claude-opus-5-5", "effort": "high" },
    "rev2": { "kind": "codex", "model": "<sol 모델>" },
    "med":  { "kind": "codex", "model": "<sol 모델>" }
  },
  "limits": { "maxRounds": 3, "maxUsd": 5, "callTimeoutMin": 20 }
}
```

- `verify`: `check`는 검사 명령 통과만으로 판정, `review`는 검사 통과 + 검증 두 명의 충족 판정이 필요하다.
- 역할별 에이전트는 작업마다 사용자가 확인한 값이다. 앱은 받은 값으로만 띄운다.
- 화면의 "새 작업"과 API(`POST /api/tasks`) 둘 다 이 형식을 받는다.

## 3. 흐름

```
create → [round r]
  impl (r=1) | fix (r>1, 이전 중재의 수정 지시)
  → check (검사 명령, 종료 코드)
  → rev1 ∥ rev2 (병렬, 같은 변경본)
  → med (두 리뷰 + 조건 표 → 판단)
  → 차단 수정 0건이면 READY (통합 준비됨)
    아니면 r < maxRounds → round r+1, r = maxRounds → LIMIT (한도 도달)
오류·시간 초과·에이전트의 진행 불가 → BLOCKED (사유, 사용자가 다시 시도 또는 중단)
중단 → ABORTED (프로세스 그룹 종료 확인 뒤)
READY/LIMIT → 사용자가 가져오기(patch | branch) → DONE
```

- 검사 실패도 검증·중재로 넘긴다(중재가 (c) 검사 실패로 수정을 낸다). 검사 명령 자체를 못 돌리면(명령 없음·시간 초과) BLOCKED.
- 각 단계는 호출(call) 하나다. 호출은 `{id, round, role, kind, model, prompt, startedAt, endedAt, exit, tokens, usd, output(전체 출력 파일), result(구조화 반환)}`를 남긴다.
- 비용이 `maxUsd`를 넘으면 다음 호출을 띄우지 않고 BLOCKED(budget).

## 4. 구조화 반환 (에이전트 → 앱)

구현·수정
```json
{ "summary": "...", "changedFiles": ["..."],
  "tests": [{ "condition": "C2", "file": "test/lockout.test.ts", "name": "성공 로그인 뒤 실패 횟수 초기화" }],
  "outOfScope": ["범위 밖 필요 변경"], "blocked": false, "blockedReason": "" }
```
검증 (검증1·2 같은 형식)
```json
{ "verdict": "pass | changes",
  "conditions": [{ "id": "C2", "status": "met | unmet | unknown", "evidence": "login.ts:31 ..." }],
  "findings": [{ "id": "R1-1", "condition": "C3", "severity": "blocking | nonblocking | outOfScope",
                 "criterion": "a | b | c | d | null", "file": "src/auth/lockout.ts", "line": 58,
                 "text": "...", "reason": "...", "repro": "..." }] }
```
중재
```json
{ "decisions": [{ "finding": "R1-1", "decision": "fix | hold | record", "criterion": "b", "reason": "..." }],
  "fixes": [{ "id": "F1", "findings": ["R1-1"], "condition": "C3", "instruction": "..." }],
  "summary": "..." }
```
- 형식이 틀리면 같은 호출을 한 번 다시 부르고, 또 틀리면 BLOCKED.
- 조건 ID·지적 ID가 없는 항목은 형식 오류다(화면의 조건 표가 비지 않게).

## 5. 앱이 계산하는 상태

- **조건 상태** (회차마다 스냅숏): `met`(검사 통과 + review 조건은 그 회차 검증 두 명 모두 met), `unmet`(누가 unmet 또는 열린 차단 지적이 그 조건에 걸림), `checking`(판정 대기), `n/a`. 증거 수 = 필요한 판정 중 받은 수.
- **지적의 일생**: 검증 → 중재 판정 → 수정 항목 → 다음 회차 검사·검증 확인. 지적 ID로 묶는다.
- **회차 요약**: 풀려던 것(수정 지시), 거친 단계, 결과(조건 변화, 새 지적, 남긴 것).
- **남은 것**: READY까지 남은 것(대기 중 판정, 열린 차단)과 조건 밖으로 남는 것(보류·범위 밖·비차단).

## 6. 실행·저장

- 격리 사본: v1 방식(원본 작업 트리를 `data/work/<id>`로 복제, 기준 커밋 기록). 가져오기: patch(작업 트리에 적용) | branch(`logpose/<id>`에 회차별 커밋).
- 에이전트 호출: `claude -p --output-format stream-json --json-schema …`, `codex exec --json --output-schema …`. 프로세스 그룹으로 띄우고 중단·시간 초과 때 그룹을 종료한다. 실시간 출력은 호출별 로그 파일에 쌓는다.
- 검사 명령: `/bin/sh -c`, 격리 사본에서, 종료 코드와 출력 끝부분.
- 원본 보호: 호출·검사 앞뒤로 원본 HEAD·index·작업 트리 해시를 비교, 바뀌면 BLOCKED(사유 표시, 되돌리지 않음).
- 저장: `data/tasks/<id>.json`(작업·회차·호출 요약·조건·지적), `data/tasks/<id>/calls/<n>.log|.prompt|.json`.
- 재시작: 진행 중 호출이 있던 작업은 BLOCKED(재시작으로 끊김)로 두고 사용자가 다시 시도한다.
- 지원 OS: macOS, Linux (Windows는 WSL). Node 20+.

## 7. API

- `GET /api/tasks` 목록(제목, 단계, 회차, 조건 충족 수, 경과, 비용)
- `GET /api/tasks/:id` 전체 상태(작업 파일, 회차, 호출 요약, 조건 표, 지적, 남은 것)
- `GET /api/tasks/:id/calls/:n` 호출 상세(지시, 구조화 반환, 출력 끝), `GET …/calls/:n/log?from=` 실시간 출력
- `GET /api/tasks/:id/diff[?file=]` 기준 대비 diff
- `POST /api/tasks` 작업 생성, `POST /api/tasks/:id/{abort|retry|import}` (`import {mode}`)
- POST는 `x-todo-client: 1` 헤더(브라우저 위조 방지). 127.0.0.1에만 열린다.

## 8. 화면 (Fable 안 + Astra의 간결한 맨 위)

- 맨 위: 제목·목적·메타 한 줄, **지금 남은 것** 칸(지금 무엇을 기다리는지, 다음 단계) — Astra 안.
- **완료 조건 표**: 조건 × (1회차 끝 … 지금 회차: 검사·검증1·검증2 … 지금 상태, 증거 n/m). 줄을 펼치면 조건의 과정(시각순)과 관련 diff — Fable 안.
- **회차별 과정** 표: 풀려던 것 / 거친 단계(누르면 호출 상세) / 결과·남긴 것.
- **남은 것** 두 칸: 통합 준비됨까지 / 조건 밖으로 남는 것.
- **지적** 표: 조건·위치·출처·중재 판정·지금.
- 접어 둔 것: 지금 실행 중 출력, 기록(시각순 호출).
- 오른쪽: 작업 파일, 역할·한도, 변경 파일(조건 표시), 위치.
- 누르면 오른쪽 패널로 상세: 호출(지시·반환 원문·출력·토큰·비용), 지적의 과정, 파일 diff, 호출 목록.
- 갱신: 2초 폴링(진행 중일 때), 실시간 출력은 `log?from=`로 이어 받기.

## 9. 단계 (구현 순서)

- **V1 엔진**: 작업 파일 검증, 격리 사본, 호출 어댑터(claude·codex, 가짜 백엔드 포함), 회차 루프, 조건·지적 계산, 저장, 중단·재시도·가져오기, CLI(`serve`, `list`). 가짜 에이전트로 전체 흐름 시험.
- **V2 서버·화면**: API, 현황판(위 8), 상세 패널, 새 작업 폼.
- **V3 마무리**: `skills/logpose` v2 갱신(lp 명령), README, 실제 claude·codex로 작은 저장소 1건 끝까지.
