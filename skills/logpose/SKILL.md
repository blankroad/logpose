---
name: logpose
description: logpose(앱이 claude -p를 단계별로 부리고 테스트·린트를 직접 판정하는 에이전트 개발 하네스)로 저장소 변경 작업을 돌린다. 서버 띄우기, 작업 만들기, 의도·계획 승인과 수락을 사용자에게 받아 중계, 진행 대기, 막힘 처리, 원본으로 가져오기까지 다룬다. 저장소·빌드가 SSH 원격 리눅스에 있고 메인·Herdr가 윈도우 등 다른 기기에 있는 경우(터널로 원격 서버를 부림)도 다룬다. 사용자가 "logpose로", "하네스로 구현해", "앱으로 돌려"처럼 요청하거나, task-team 코딩 작업의 구현 엔진으로 logpose를 고른 경우 사용한다.
---

# logpose 운전

logpose는 강제를 앱 코드에 둔 개발 하네스다. 이 스킬은 그 앱을 **다루는 법**만 적는다. 판정·승인 관문은 앱에 있고, 너는 사용자와 앱 사이에서 내용을 보여 주고 사용자 결정을 전달한다.

## 원칙 (먼저 읽는다)

1. **앱이 판정한다. 너는 중계한다.** 구현은 앱이 띄운 `claude -p`가, 실패 재현·검증·린트·완료 판정은 앱이 한다. 너는 격리 공간이나 원본의 코드를 고치지 않고, 관문 명령을 대신 돌려 판정을 바꾸지 않고, `claude -p`를 직접 불러 단계를 대신하지 않는다. 결과가 틀렸다고 보이면 사용자에게 근거를 보이고 피드백·반려·요구 변경을 제안한다.
2. **상태를 바꾸는 요청은 사용자의 그 건 결정이 있을 때만 보낸다.** `lp create`와 모든 `lp act`가 여기에 해당한다. `lp show`·`lp diff`로 결정할 내용(초안 rev, 계획안 id, 판정 근거, 변경)을 사용자에게 보이고 그 건에 대한 명시적 답을 받은 뒤 보낸다. 서버는 너와 사용자를 구분하지 못한다(`x-todo-client` 헤더는 브라우저 위조 방지일 뿐 인증이 아니다). 이 원칙이 무너지면 앱의 승인 관문이 의미를 잃는다.
   - 예외는 사용자가 범위를 정해 위임한 경우뿐이다(예: "계획 검사 오류가 없으면 계획은 승인해"). 그 범위만 지키고, 보낼 때마다 무엇을 보냈는지 보고한다. "알아서 해"는 범위가 아니다. 어느 결정을 맡길지 한 번 묻는다.
   - 읽기(`status`, `config`, `show`, `wait`, `diff`, `url`)는 언제든 한다.
3. **원본 저장소는 가져오기(`import`)로만 바뀐다.** 작업이 끝나기 전에는 원본을 고치거나 커밋하지 않는다. 가져오기 전 확인이 시작 때 상태와 비교해 멈춘다. 같은 저장소에 끝나지 않은 작업이 있으면 새 작업을 만들 수 없다.
4. **거부는 그대로 보인다.** 서버가 거부하면 메시지를 사용자에게 그대로 보인다. 거부를 피하려고 값만 바꿔 다시 보내지 않는다. 예를 들어 rev나 계획안 id가 달라 거부되면 `lp show`로 새 내용을 다시 보이고 다시 묻는다.

## 도우미 `lp`

`lp` = `node <logpose>/skills/logpose/scripts/lp.mjs [--port 4777]`. `<logpose>`는 이 스킬 폴더의 두 단계 위(logpose 저장소 최상위)다. API를 curl로 직접 부르지 말고 `lp`를 쓴다.

| 명령 | 하는 일 |
| --- | --- |
| `lp status` | 서버 확인과 작업 목록 |
| `lp config <repo>` | 저장소별로 기억된 설정. 새 작업 spec의 출발점 |
| `lp create <spec.json>` | 작업 생성(사용자 확인 뒤) |
| `lp show <id>` | 지금 단계의 결정 내용과 고를 수 있는 동작(정확한 `act` 형식 포함) |
| `lp wait <id> [--timeout 초]` | 결정 대기·막힘·끝 단계가 될 때까지 5초 간격으로 확인한 뒤 `show`. 시간 초과는 종료 코드 2(실패 아님, 다시 건다) |
| `lp act <id> <동작> ['<json>']` | 동작 보내기. 거부되면 종료 코드 1과 서버 메시지 |
| `lp diff <id> [n]` | 검증본 n(기본 마지막)의 시작 대비 변경 파일과 diff |
| `lp url <id>` | 화면 주소 |

## 0. 실행 위치 (먼저 정한다)

logpose 서버·`claude -p`·실행 경계·git·관문 명령(테스트·빌드·린트)은 모두 **저장소가 있는 기기**에서 돈다. 너(메인)와 Herdr가 그 기기에 없으면(예: 윈도우 메인 + SSH 리눅스) 원격 방식을 쓴다. 처음 한 번 사용자에게 확인하고 기억한다: 저장소가 있는 기기, SSH 호스트(`~/.ssh/config` 별칭 권장), 그 기기의 logpose 경로(`<원격 logpose>`).

| | 로컬 (같은 기기) | 원격 (윈도우 메인 + SSH 리눅스) |
| --- | --- | --- |
| 서버 | Herdr 패인에서 `node bin/todo.js serve` | Herdr 패인에서 `ssh -L` 터널을 열고 원격에서 serve (아래 1-2) |
| `lp` | `node <logpose>/skills/logpose/scripts/lp.mjs` | 메인 기기에 Node 20+가 있으면 같은 명령(터널로 `127.0.0.1`에 닿는다). 없으면 `ssh <host> node <원격 logpose>/skills/logpose/scripts/lp.mjs` |
| `repo`·경로 | 로컬 절대 경로 | **리눅스 절대 경로**(`/home/...`). 윈도우 경로(`C:\...`)를 넣지 않는다 |
| 저장소 확인 | `git -C <repo> ...` | `ssh <host> git -C <repo> ...` |
| 화면 | `http://127.0.0.1:4777` | 같은 주소 (터널) |

원격 기기 준비는 한 번 확인한다: `ssh <host> 'node --version; bwrap --version; claude --version; git --version'`.
- Node는 20 이상. `claude`는 그 기기에서 로그인돼 있어야 한다(교차 검토를 켜면 `codex`도).
- 리눅스의 실행 경계는 bubblewrap(`bwrap`)이다. 없거나 쓸 수 없으면 앱이 에이전트·관문을 띄우지 않고 `blocked`(종류 `sandbox`)로 막는다. 설치(`sudo apt install bubblewrap` 등)와 커널 설정은 사용자가 한다. 너는 사유를 그대로 보이고, 경계를 끄거나 우회하는 방법을 찾지 않는다.

## 1. 서버

1. `lp status`로 확인한다. 응답하면 그 서버를 쓴다. 다른 세션이 띄운 것일 수 있으니 끄지 않는다.
2. 응답이 없으면 Herdr 패인의 포그라운드에서 띄운다. 백그라운드(`&`, `nohup`)로 띄우지 않는다.
   ```sh
   herdr pane split --current --direction down --cwd <logpose> --no-focus      # 응답의 패인 ID를 쓴다
   herdr pane run <패인> "node bin/todo.js serve --port 4777"
   herdr pane wait-output <패인> --match "http://127.0.0.1" --timeout 15000
   ```
   원격이면 패인에서 SSH로 원격 서버를 띄우고 같은 연결로 포트를 넘긴다.
   ```sh
   herdr pane split --current --direction down --no-focus
   herdr pane run <패인> "ssh -t -L 4777:127.0.0.1:4777 <host> 'cd <원격 logpose> && node bin/todo.js serve --port 4777'"
   herdr pane wait-output <패인> --match "http://127.0.0.1" --timeout 30000
   ```
   - 메인 기기의 4777이 이미 쓰이면 앞 번호만 바꾼다(`-L 4778:127.0.0.1:4777`, 이후 `lp --port 4778`).
   - 원격 서버가 이미 떠 있으면(`ssh <host> node <원격 logpose>/skills/logpose/scripts/lp.mjs status`가 응답) 터널만 연다: `ssh -N -L 4777:127.0.0.1:4777 <host>`.
   - SSH가 비밀번호·호스트 키 확인을 물으면 사용자에게 패인에서 답해 달라고 하고 기다린다.
   - 이 패인(SSH 연결)을 닫으면 원격 서버도 끝난다. 작업이 도는 동안 닫지 않는다. 끊겼으면 같은 명령으로 다시 띄우고 `lp show <id>`로 상태부터 확인한다.

   Herdr를 쓸 수 없으면(`HERDR_ENV`가 1이 아님) 사용자에게 터미널에서 위 명령(`node bin/todo.js serve` 또는 `ssh -t -L ...`)을 실행해 달라고 하고 기다린다.
3. 데이터는 기본 `<logpose>/data`(원격이면 원격 기기의 것)다. `--data`를 바꾸면 이전 작업이 보이지 않는다.
4. 사용자에게 화면 주소(`http://127.0.0.1:4777`)를 알린다. 사용자가 화면에서 직접 결정해도 된다. 그때는 `lp wait`가 바뀐 단계를 잡는다.

## 2. 작업 만들기

1. **저장소 확인.** 서버 기기의 git 최상위 경로여야 한다. `git -C <repo> status --short`(원격이면 `ssh <host>`를 앞에 붙인다)로 미커밋 변경을 본다. 미커밋 변경도 격리 공간에 그대로 복사된다는 점을 사용자에게 알린다.
2. **설정 초안.** `lp config <repo>`로 기억된 설정을 읽고 spec을 만든다(아래 형식).
3. **사용자 확인 (필수).** 다음을 한 표로 보여 주고 확인받는다. task-team의 "작업마다 에이전트 확인" 규칙도 이 확인으로 채운다.
   - 구현 에이전트: `config.model`(빈 값 = claude 기본 모델)과 `effort`
   - 교차 검토: `review`(`''` 끔 / `'codex'`), `reviewModel`, `reviewRequired`
   - 판정 명령: `profile`(`''` / `'node'`), `testAll`, `testDir`, `lint`, `lintFix`, `typecheck`·`typecheckOn`. node 프로필이면 이 명령과 실행 경로를 사용자가 확인한 것이 `approveProfile: true`의 근거다.
   - 상한·방식: `maxItemUsd`, `maxTaskUsd`, `maxFailures`, `acceptMode`(`all` / `exceptions`), 문서 양식 `docTemplate`·`docOutput`
   - 린트·타입 검사가 없으면 사유를 적은 `waivers`가 필요하다. 사유는 사용자에게 받는다.
4. **요청 글.** `request`는 사용자의 말 그대로 쓴다(사용자가 확인한 보충은 덧붙여도 된다). 요구를 미리 쪼개거나 해석해 넣지 않는다. 그것은 의도 확인 단계의 일이다.
5. spec을 임시 파일로 쓰고 `lp create <파일>`을 실행한다(SSH로 `lp`를 부를 때는 `ssh <host> node .../lp.mjs create - < <파일>`). 출력의 작업 id를 기록한다.

```json
{
  "repo": "/절대/경로/저장소",
  "title": "짧은 제목",
  "request": "사용자의 요청 그대로",
  "config": { "model": "claude-opus-5-5", "effort": "", "profile": "node", "testAll": "node --test", "testDir": "test/", "lint": "npm run lint", "maxTaskUsd": 5, "acceptMode": "all", "review": "codex", "reviewRequired": false },
  "approveProfile": true,
  "waivers": []
}
```

## 3. 기다리기와 단계별 처리

`lp wait <id>`를 건다. Claude Code에서는 백그라운드 명령으로 걸고 완료 알림을 받는다. 변화 없는 상태를 모델로 반복 확인하지 않는다. 끝나면 출력(= `lp show`)을 읽고 단계에 맞게 처리한 뒤 다시 `lp wait`를 건다.

| 단계 | 사용자에게 보여 줄 것 | 사용자에게 받을 결정 → 보낼 동작 |
| --- | --- | --- |
| `intent_review` 의도 확인 대기 | 재진술, 가정, 에이전트의 질문, 요구 초안(rev·체크 상태), 수정안이 있으면 변경표 | 승인 → `intent-approve {rev}`. 요구를 고치고 싶다 → `req-revise {text}` 뒤 변경마다 `req-adopt {id, adopt, rev, token}`. 요구 하나 빼기 → `req-toggle {id, on:false, rev}`. 이해 자체가 틀렸다 → `intent-reject {text}`. 에이전트의 질문에는 사용자가 답하고, 그 답을 위 text에 넣는다. 승인에는 글을 붙일 수 없다 |
| `plan_review` 계획 승인 대기 | 계획안 id, 항목별 유형·요구·완료 조건·테스트 파일·케이스, 재계획이면 사유, 계획 검사 오류 | 승인 → `plan-approve {plan}`(검사 오류가 있으면 불가). 수정 → `plan-reject {plan, text}`. 의도부터 다시 → `plan-reject {plan, text, toIntent:true}` |
| `blocked` 막힘 | 막힘 종류·항목·사유와 `lp show`의 처리 선택지 | 종류에 따라 다르다. `prefail`: 원인 수정 뒤 `resume` 또는 사유를 받아 `prefail-waive {text}`. `budget`: 사용자가 정한 값으로 `budget {maxItemUsd, maxTaskUsd}` 뒤 `resume`. `agent`: 사유를 보이고 `feedback {text, item}` 뒤 `resume`, `block-replan`, `req-change` 중 선택. 그 밖: 원인 확인 뒤 `resume` 또는 `abort` |
| `accept_review` 수락 대기 | 결과·판정 근거·검증 제한·요구별 상태·교차 검토 판정과 `lp diff` 변경 | 수락 → `accept`. 반려 → `reject {text}`. 교차 검토 보류: 다시 검토 `review-retry`, 필수 검토 막힘을 미검토로 수락 `review-waive {text}`, 유효한 이견 수용 `review-accept {text}`. 요구를 바꾼다 → `req-change` |
| `done` + 자동 완료 미확인 | 같은 수락 내용 | 확인 → `accept` 또는 `reject {text}` |
| 진행 중 단계 | 필요 없으면 보고하지 않는다 | 사용자가 의견을 주면 → `feedback {text[, item]}`(다음 에이전트 호출에 붙는다). 멈춤·재개 → `pause`/`resume`. 중단 → `abort` |

- 각 단계의 정확한 JSON은 `lp show` 출력의 "사용자가 고를 동작"을 그대로 쓴다.
- 결정을 물을 때는 `lp show` 출력의 핵심을 요약하되 요구 문장·완료 조건·판정 사유는 원문대로 인용한다. 화면 주소도 함께 준다.
- 에이전트의 호출 로그가 필요하면 화면의 시도 기록을 보라고 안내한다. `data/` 아래 파일을 직접 읽거나 고치지 않는다.

## 4. 원본에 가져오기와 마무리

1. 수락(`done`) 뒤 가져오기 방식을 사용자에게 고르게 한다.
   - `patch`: 원본 작업 트리에만 적용한다. index·HEAD는 그대로다.
   - `branch`: 원본에 `logpose/<작업>` 브랜치를 만들고 항목별 커밋을 둔다. 현재 브랜치는 그대로다.
2. `lp act <id> import '{"checkpoint":"last","mode":"patch"}'`. 원본이 시작 때와 다르면 앱이 적용 전에 멈춘다. 그 메시지를 그대로 보인다.
3. `git -C <repo> status`·`git -C <repo> diff --stat`(원격이면 `ssh <host>`로)으로 반영을 확인하고 보고한다. 원본에서 테스트를 다시 돌릴지, 커밋할지는 사용자(또는 task-team 통합 절차)가 정한다.
4. 사용자가 원하면 `cleanup`으로 격리 공간을 지운다. 패치 파일은 남는다.
5. 보고: 작업 id, 항목·검증본 수, 비용, 교차 검토 판정, 가져오기 방식과 원본 변경 파일, 남은 후속 제안.

## task-team과 함께 쓸 때

task-team 코딩 작업의 0단계(에이전트 확인)에서 사용자가 구현 엔진으로 logpose를 고르면, Herdr 팀 루프(오케스트레이터·구현·검증 워커) 대신 이 스킬로 돌린다.

| task-team 역할 | logpose에서 |
| --- | --- |
| 구현 | 앱이 부르는 `claude -p`(`config.model`·`effort`) |
| 검증 | 앱의 관문: 실패 재현·검증·린트·재검증(자동) |
| 독립 검토 | 교차 검토(`review: 'codex'`, `reviewModel`) |
| 오케스트레이터 | 앱(단계 진행·재시도·재계획) |
| 메인 | 이 스킬의 중계와, 가져오기 뒤 task-team 통합 절차(원본 검사·커밋·보고) |

- 작업 파일(task-team `assets/task-file.md`)의 완료 조건은 `request`에 사용자의 말과 함께 넣을 수 있다. 의도 확인 단계에서 요구로 다시 쪼개진다.
- task-team의 커밋 규칙은 가져오기 뒤의 원본에 적용한다. 앱 안에서는 커밋하지 않는다.
