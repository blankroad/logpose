# logpose — 에이전트 개발 하네스 (v2)

<img src="ui/icon.svg" width="64" alt="logpose 아이콘">

logpose는 작업 파일(목적·완료 조건·역할별 에이전트·검사 명령) 하나를 받아, **구현 → 검사 → 독립 검증 2명 → 중재 → 수정**을 앱이 회차로 돌리는 로컬 앱이다. 단계 순서·회차 한도·검사 실행·끝 판정은 앱 코드가 정하고, 에이전트(`claude -p`, `codex exec`)는 단계 하나씩 불려 정해진 JSON으로만 답한다. 완료 조건별 상태는 그 구조화 반환과 검사 명령의 종료 코드로 앱이 계산한다. 모든 작업은 격리 사본에서 하고, 원본 저장소는 사용자가 **가져오기**를 할 때만 바뀐다. 현황판(웹 화면)은 사용자와 에이전트가 같은 진행 상태를 보는 곳이고, 에이전트가 앱을 다룰 때는 운전 스킬 [`skills/logpose`](skills/logpose/SKILL.md)를 쓴다.

## 실행

```bash
node bin/logpose.js serve                 # 현황판 서버 http://127.0.0.1:4777 (127.0.0.1에만 열림)
node bin/logpose.js serve --port 0        # 빈 포트. 첫 줄에 "logpose: http://127.0.0.1:<포트>"
node bin/logpose.js create task.json      # 작업을 만들고 끝까지 실행 (첫 줄에 작업 id, 끝에 결과 한 줄). "-"면 표준 입력
node bin/logpose.js list                  # 작업 목록
node bin/logpose.js show T-0001           # 조건 표·회차 요약·남은 것·지적
node bin/logpose.js abort T-0001          # 중단 (실행 중이면 프로세스 그룹 정리 뒤 ABORTED)
node bin/logpose.js retry T-0001          # BLOCKED 작업을 막힌 단계부터 다시
node bin/logpose.js import T-0001 --mode patch    # 원본 작업 트리에 적용 (둘 중 하나만 실행)
node bin/logpose.js import T-0001 --mode branch   # 원본에 logpose/T-0001 브랜치
npm test                                  # 시험 (가짜 에이전트 + 임시 git 저장소, 실제 모델을 부르지 않음)
```

- 서버·CLI는 npm 의존성 없이 돈다([데스크톱 앱](#데스크톱-앱)의 창만 선택 의존성 하나를 쓴다). Node 20 이상(확인은 Node 25.6.1). git 필요. 작업 파일의 역할에 쓴 CLI(`claude`, `codex`)가 설치·로그인돼 있어야 한다.
- 데이터 폴더: `LOGPOSE_DATA`(기본 **실행한 폴더의** `./data`). 서버와 CLI가 같은 데이터 폴더를 보면 CLI로 만든 작업도 화면에 보인다.
- 실행 파일 바꾸기: `LOGPOSE_CLAUDE_BIN`, `LOGPOSE_CODEX_BIN`(시험은 이것으로 가짜 바이너리를 쓴다).
- CLI 종료 코드: 0 성공(`create`·`retry`는 READY로 끝남, `abort`는 ABORTED), 1 그 밖의 끝(BLOCKED·LIMIT 등) 또는 가져오기 거부, 2 사용자 입력 오류(없는 작업, 그 상태에서 할 수 없는 명령 포함).
- `create`는 그 프로세스가 끝까지 돌린다. 서버에서 만들면(화면의 "새 작업", `POST /api/tasks`) 서버 프로세스가 백그라운드로 돌린다.

## 데스크톱 앱

현황판을 브라우저 탭 대신 앱 창으로 연다. 창은 OS의 웹뷰(macOS WKWebView, Windows WebView2, Linux WebKitGTK 4.1)를 쓰고, npm 선택 의존성 `@webviewjs/webview` 하나로 띄운다. 창을 쓰려면 Node 24 이상에서 설치한다(그보다 낮으면 npm이 이 패키지를 조용히 건너뛸 수 있다). 서버만 쓸 기기는 설치가 필요 없거나 `npm ci --omit=optional`이면 된다.

```bash
npm ci                                    # 창 모듈 설치
npm run app                               # 앱 실행 (logpose app과 같음)
npm run app:pack                          # 지금 플랫폼용 앱 묶음을 dist/에
node bin/logpose.js install               # logpose 명령과 Claude·Codex 스킬 링크
```

### 권장 구성: 화면은 메인 기기, 나머지는 항상 켜진 Ubuntu

저장소·logpose 서버·에이전트는 Ubuntu에 두고, 메인 기기(Windows·macOS)는 화면만 본다.

1. **Ubuntu**: logpose 폴더에서 `node bin/logpose.js install`을 한 번 하고, 서버를 켜 둔다(`logpose serve`를 Herdr 패인 등에서). 앱은 원격 서버를 대신 켜지 않는다.
2. **메인 기기**: `logpose app --remote me@ubuntu --save`를 한 번 실행한다. 그 뒤로는 인수 없이 앱을 켜면(포장 앱 더블클릭 포함) 같은 서버가 열린다.
3. **에이전트**: `herdr --remote me@ubuntu`로 붙어 Ubuntu 안에서 `lp`와 `logpose up`을 쓴다. 앱과 같은 서버를 본다.

### 원격 모드

```bash
logpose app --remote me@ubuntu            # 원격 127.0.0.1:4777에 터널을 열고 창을 띄움
logpose app --remote me@ubuntu --remote-port 5000 --port 4800 --timeout 60 --save
```

- 앱이 `ssh -N -L`로 터널을 열고, 터널로 logpose가 응답하면 창을 띄운다. 로컬 포트는 기본이 빈 포트다. 창을 닫으면 ssh만 끝나고 원격 서버와 돌던 작업은 그대로다.
- **키 인증이 필요하다.** 비밀번호·호스트 키 확인을 물어야 하는 연결은 지원하지 않는다(`BatchMode=yes`). 먼저 터미널에서 `ssh me@ubuntu`가 묻지 않고 되는지 확인한다.
- SSH가 실패하거나 `--timeout`(기본 30초) 안에 서버가 응답하지 않으면 이유를 보이고 종료 코드 1. 터미널 없이 켰으면 대화 상자로도 보인다.
- 창이 열린 동안 터널이 끊기면 같은 로컬 포트로 다시 연다. 간격은 1·2·5·10·30초이고 그 뒤로는 30초마다 창을 닫을 때까지 한다.
- 사용자의 SSH 설정(`~/.ssh/config`)을 그대로 쓰되, 연결 공유(`ControlMaster`)는 쓰지 않는다. 실행 파일은 `LOGPOSE_SSH_BIN`으로 바꾼다.

### 로컬 모드

원격 설정이 없거나 `--local`을 주면 이 기기의 `127.0.0.1:4777`(`--port`)을 쓴다.

- logpose 서버가 이미 응답하면 창만 열고, 창을 닫아도 그 서버는 끄지 않는다.
- 응답이 없으면 앱이 서버를 함께 띄우고, **창을 닫으면 그 서버도 끈다.** 그때 돌던 작업은 다음 시작 때 BLOCKED(`restart`)가 되고 다시 시도로 이어 간다. 오래 도는 작업은 `serve`를 따로 띄워 둔다.
- 다른 프로그램이 쓰는 포트면 오류와 종료 코드 1.
- 데이터 폴더는 `serve`와 같다(`LOGPOSE_DATA`, 기본 실행한 폴더의 `./data`). **포장한 앱은 `~/.logpose/data`**가 기본이다. 그 작업을 CLI로 보려면 `LOGPOSE_DATA`를 그 폴더로 둔다.

같은 대상(로컬은 포트, 원격은 SSH 대상과 원격 포트)으로 다시 켜면 새로 띄우지 않고 앞의 창을 앞으로 가져온다.

### 설정 파일

`~/.logpose/app.json`(`LOGPOSE_APP_CONFIG`로 바꿈). 모든 필드는 선택이고 명령줄 값이 우선한다. `--save`는 명령줄로 준 값만 덮어쓴다. `--local`은 `remote`를 무시한다. 잘못된 파일이면 경로와 필드를 알리고 종료 코드 2.

```json
{ "remote": "me@ubuntu", "remotePort": 4777, "port": 0 }
```

`port`는 이 기기의 포트다. 0은 원격 모드에서 빈 포트, 로컬 모드에서 기본 4777이다.

### install · up

- `logpose install [--bin DIR] [--no-skills] [--no-path]`: macOS·Linux는 `~/.local/bin/logpose`(PATH에 없으면 안내만), Windows는 `%LOCALAPPDATA%\logpose\bin`에 명령을 만들고 사용자 Path에 더한다. `~/.claude/skills/logpose`와 `~/.codex/skills/logpose`를 이 저장소의 `skills/logpose`로 잇는다. 이미 같은 곳을 가리키는 링크는 "이미 최신"이고, 그 밖에 install이 만들지 않은 파일·링크·폴더가 있으면 건드리지 않고 "건너뜀"과 종료 코드 1. 만든 링크는 `~/.logpose/skill-links.json`에 적어 두고, 적힌 그대로인 링크만 나중에 바꾸거나 지운다.
- `logpose uninstall [--bin DIR] [--no-path]`: install이 만든 것만 지운다. 손으로 만든 링크는 logpose를 가리켜도 남기고 "건너뜀"으로 알린다.
- `logpose up [--port 4777] [--timeout 30]`: 서버가 응답하면 `logpose running: …`, 아니면 로컬 모드 앱을 터미널과 떼어 띄우고 창이 열릴 때까지 기다려 `logpose started: …`. 창을 열지 못하거나 제한 시간을 넘기면 이유와 종료 코드 1. 화면이 없는 Linux나 창 모듈이 없는 기기에서는 띄우지 않고 종료 코드 1과 함께 `logpose serve`를 안내한다.

### 앱 묶음

`npm run app:pack`은 macOS에서 `dist/logpose.app`, Linux·Windows에서 `dist/logpose-<platform>-<arch>/`를 만든다(Windows는 `logpose.vbs`로 콘솔 창 없이 시작). 앱 파일, 창 모듈, Node 런타임이 들어간다. 지금 `node`가 Homebrew·배포판처럼 혼자 돌지 못하는 빌드면 같은 버전의 공식 빌드를 nodejs.org에서 받아 체크섬을 확인한다. `-- --node <경로>`로 넣을 node를 고르고, `-- --system-node`는 런타임을 넣지 않고 로그인 셸의 Node 20 이상을 쓴다. 포장한 앱은 켤 때마다 조용히 `install`을 돌려 `logpose` 명령과 스킬 링크가 앱을 따라가게 한다(체크아웃의 `npm run app`은 하지 않는다).

### 앱의 한계

- 서명·공증하지 않는다. 다른 Mac으로 옮긴 앱은 Gatekeeper가 막을 수 있다.
- **확인 상태**: macOS(Apple Silicon)에서만 실제 창을 확인했다. Windows·Linux의 창과 앱 묶음, Windows의 `install`은 이 기기에서 검증하지 못했다.
- 앱 프로세스가 강제 종료(`kill -9`)되면 ssh 프로세스가 남을 수 있다.
- Finder·런처로 켠 앱은 로그인 셸의 PATH를 읽어 `claude`·`codex`·`ssh`를 찾는다(`LOGPOSE_DESKTOP_LOGIN_PATH=0`이면 하지 않음). `LOGPOSE_DESKTOP_DIALOG=0`은 오류 대화 상자를 끈다.

## 작업 파일

```json
{
  "title": "math.js에 clamp·mean 추가",
  "repo": "/home/dev/mini-math",
  "purpose": "작은 수학 모듈에 clamp와 mean 함수를 더한다",
  "conditions": [
    { "id": "C1", "text": "clamp(x, lo, hi)는 x를 [lo, hi]로 자르고, lo > hi이면 RangeError", "verify": "review" },
    { "id": "C2", "text": "mean(xs)는 산술 평균, 빈 배열이면 RangeError", "verify": "review" },
    { "id": "C3", "text": "`npm test`가 통과한다", "verify": "check" }
  ],
  "nonScope": ["add 함수 변경", "의존성 추가"],
  "owned": ["math.js", "test/**"],
  "check": "npm test",
  "roles": {
    "impl": { "kind": "claude", "model": "claude-sonnet-5-5", "effort": "low" },
    "rev1": { "kind": "claude", "model": "claude-sonnet-5-5", "effort": "low" },
    "rev2": { "kind": "codex", "model": "gpt-6.2-sol" },
    "med":  { "kind": "codex", "model": "gpt-6.2-sol" }
  },
  "limits": { "maxRounds": 2, "maxUsd": 2, "callTimeoutMin": 10 }
}
```

| 필드 | 뜻 |
| --- | --- |
| `title`, `purpose` | 필수. 비어 있지 않은 문자열 |
| `repo` | 필수. git 저장소의 **최상위** 경로(상대 경로는 실행 폴더 기준으로 풀어 실제 경로로 저장) |
| `conditions` | 필수, 하나 이상. `id`(중복 없음)·`text`·`verify`. `check` = 검사 명령 통과만으로 판정, `review` = 검사 통과 + 검증 두 명의 충족 판정 |
| `owned` | 필수. 문자열 배열(빈 배열 가능). 에이전트에게 "이 밖은 고치지 않는다"로 전한다 |
| `nonScope` | 선택. 문자열 배열. 에이전트에게 비범위로 전한다 |
| `check` | 필수. 검사 명령. 격리 사본에서 `/bin/sh -c`로 실행 |
| `roles` | 필수. `impl`·`rev1`·`rev2`·`med` 각각 `{kind: claude \| codex, model, effort?}`. 수정 회차는 `impl` 설정으로 부른다. 앱은 받은 값으로만 띄운다(기본 모델 없음) |
| `limits` | 선택. `maxRounds`(양의 정수, 기본 3), `maxUsd`(기본 5), `callTimeoutMin`(호출·검사 하나의 시간 한도 분, 기본 20) |

`owned`·`nonScope`는 지시문으로만 전한다. 앱이 그 밖의 파일 변경을 막거나 되돌리지는 않는다(검증·중재가 지적할 수 있다).

## 흐름

```
create → 회차 r:
  구현(r=1) | 수정(r>1, 직전 중재의 수정 항목만)
  → 검사 (검사 명령, 종료 코드)
  → 검증1 ∥ 검증2 (병렬, 같은 변경본)
  → 중재 (두 검증 결과 + 검사 결과 → 지적마다 fix | hold | record, 수정 항목)
  → 수정 항목이 없으면 READY
    있으면 r < maxRounds → 회차 r+1, r = maxRounds → LIMIT
오류·시간 초과·진행 불가·비용 한도·원본 변경 → BLOCKED (사유, 다시 시도 또는 중단)
중단 → ABORTED (프로세스 그룹이 사라진 것을 확인한 뒤)
READY·LIMIT → 가져오기 (patch | branch) → DONE
```

| 상태 | 뜻 |
| --- | --- |
| `RUNNING` | 진행 중 |
| `READY` | 통합 준비됨: 마지막 중재가 fix 판정도 수정 항목도 내지 않음 |
| `LIMIT` | 한도 도달: `maxRounds`회차 중재 뒤에도 수정 항목이 남음 |
| `BLOCKED` | 막힘. 사유 코드: `format` 형식 오류 2회 연속, `origin` 원본 변경 감지, `budget` 비용 한도, `timeout` 시간 초과, `restart` 재시작으로 끊김, `agent` 에이전트 진행 불가(반환의 `blocked` 또는 CLI 실패), `check` 검사 명령 실행 불가(띄울 수 없음, exit 126·127), `reap` 중단 정리 실패, `error` 그 밖의 오류 |
| `ABORTED` | 중단됨 (격리 사본은 남음) |
| `DONE` | 가져옴 |

- **호출**: 단계마다 호출 하나. 번호·회차·역할·종류·모델·시도·시각·종료 코드·토큰·비용·세션 id·상태(`ok`·`invalid`·`failed`·`timeout`·`aborted`·`interrupted`·`blocked`)·구조화 반환을 남긴다.
- **구조화 반환**: 구현·수정 `{brief, summary, changedFiles, tests[{condition, file, name}], outOfScope, blocked, blockedReason}`, 검증 `{verdict, conditions[{id, status: met|unmet|unknown, brief, evidence}], findings[{id, condition, severity: blocking|nonblocking|outOfScope, criterion, file, line, brief, text, reason, repro}]}`, 중재 `{brief, decisions[{finding, decision: fix|hold|record, criterion, brief, reason}], fixes[{id, findings, condition, brief, instruction}], summary}`. `brief`는 현황판이 원문 대신 보이는 한 줄 요약(60자 안팎, 길이는 검사하지 않음)이다. 스키마(`src/prompts.js`)는 claude `--json-schema`와 codex `--output-schema`에 그대로 넘긴다.
- **형식 검사**: 스키마(필수·타입·추가 필드)와 참조(작업 파일에 있는 조건 id, review 조건마다 판정, 그 회차의 지적 id, fix 판정 지적은 모두 수정 항목에)를 본다. 틀리면 오류 목록을 붙여 같은 호출을 한 번 더 부르고, 또 틀리면 BLOCKED(`format`). 검증 지적 id는 앱이 `R<검증자>-<회차>-<순번>`으로 다시 매긴다.
- **검사**: 종료 코드 0이면 통과. 실패해도 검증·중재로 넘긴다(검증은 실패 원인을 차단 지적 (c)로 낸다). 명령을 띄울 수 없거나 exit 126·127이면 BLOCKED(`check`), 시간 초과면 BLOCKED(`timeout`).
- **비용 한도**: 에이전트 호출을 띄우기 전에 알려진 비용(claude `total_cost_usd`) 합이 `maxUsd`를 넘으면 BLOCKED(`budget`). codex 호출은 비용을 알 수 없어 합에 들어가지 않는다.
- **에이전트 권한**: claude `-p --output-format stream-json --verbose --permission-mode dontAsk --tools … --allowedTools … --json-schema … --model … [--effort …]`. 도구는 구현·수정 `Read, Edit, Write, Bash, Glob, Grep`, 검증 `Read, Bash, Glob, Grep`, 중재 `Read, Glob, Grep`. Bash가 있으면 `git commit·push·reset·checkout·switch·restore·stash·rebase·merge·clean·add·rm`을 `--disallowedTools`로 거부한다. codex `exec -m … [-c model_reasoning_effort=…] -s workspace-write(구현·수정) | read-only(검증·중재) -C <격리 사본> --skip-git-repo-check --color never --json --output-schema … -o … -`. 지시문은 표준 입력으로 보낸다.
- **다시 시도**: BLOCKED 작업을 막힌 단계부터 이어 간다(이미 채택된 호출은 되풀이하지 않음). 작업 파일·한도는 바꿀 수 없다.
- **재시작**: 서버·CLI가 시작할 때(서버는 목록 요청 때도 5초에 한 번) 실행하던 프로세스가 죽은 RUNNING 작업을 BLOCKED(`restart`)로 바꾸고, 남은 에이전트 프로세스 그룹은 리더의 시작 시각이 기록과 같을 때만 정리한다.

## 앱이 계산하는 것

모두 채택된 호출(형식 검사를 통과한 반환)과 검사 결과에서 계산한다(`src/derive.js`). 에이전트의 실시간 출력 문장은 세지 않는다.

- **조건 상태**(회차마다, 중재가 끝나면 그 회차 스냅숏으로 고정)
  - `check` 조건: 검사 통과면 `met`, 실패면 `unmet`, 아직이면 `checking`. 증거 n/1.
  - `review` 조건: 판정 셋(검사·검증1·검증2). 하나라도 `unmet`이거나 그 회차 중재가 이 조건의 차단 지적에 fix를 냈으면 `unmet`, 셋 다 `met`이면 `met`, 그 밖(아직, `unknown` 포함)은 `checking`. 증거 n/3 = 받은 판정 수.
- **지적의 일생**: 검증 → 중재 판정 → 수정 항목 → 다음 회차의 검사·검증. 지금 상태: `pending` 중재 전, `held` 보류, `recorded` 기록만, `open` 수정 대기, `applied` 조건 없는 지적의 수정이 반영됨, `checking` 재확인 중, `resolved` 다음 회차에 그 조건 충족, `unresolved` 다음 회차에도 미충족.
- **회차 요약**: 풀려던 것(1회차는 조건 전체, 그 뒤는 수정 항목), 거친 단계(호출·시간·비용), 결과(조건 변화, 새 지적·차단 수, 수정 항목 수, 끝).
- **남은 것**: 통합 준비됨까지(지금 회차에서 아직 오지 않은 판정, 마지막 중재의 fix 지적)와 조건 밖으로 남는 것(보류·기록만·비차단·범위 밖 지적).

## 현황판 읽는 법

`http://127.0.0.1:4777/#/<작업 id>`. 진행 중인 작업이 있으면 2초마다, 없으면 10초마다 다시 읽는다.

- **왼쪽**: 저장소(작업 파일의 `repo`)마다 묶음 하나와 그 밑의 작업(상태·회차·작업 id·조건 충족 수). 최근 작업이 있는 저장소가 위, 묶음 안은 최근 작업이 위. 묶음 제목에 작업 수와 진행·막힘·가져오기 대기 수, 마우스를 올리면 저장소 경로. 묶음은 접을 수 있고(고른 작업이 든 묶음은 늘 펼침), 접은 상태는 작업을 바꿔도 남는다. 오른쪽 위 **새 작업**(폼 또는 JSON, 오류는 필드 옆).
- **요약과 원문**: 판정 근거·지적·중재 이유·수정 지시는 에이전트가 쓴 한 줄 요약(`brief`)으로 보인다. 글 끝에 ▸가 있으면 원문이 따로 있다: 마우스를 올리면 툴팁으로, 누르거나 키보드(Tab → Enter·Space)로 펼치면 그 아래에 전체가 보인다. `brief`가 없는 예전 작업은 원문 첫 줄을 60자에서 잘라 보인다. 펼친 칸은 다시 읽어도 열려 있다.
- **맨 위**: 제목과 메타 한 줄(작업 id·상태·회차 n/최대·경과·비용), **지금** 칸 — 조건 충족 수, 지금 기다리는 것(예: "검증2가 C1·C2 판정 반환 대기"), 다음 단계, 상태별 버튼(중단 / 다시 시도 / 가져오기 patch·branch).
- **완료 조건**: 조건마다 한 줄 — 지금 상태, 증거 n/m, 지금 회차의 검사·검증1·검증2. 줄을 펼치면 조건 원문, 그 조건의 과정(시각순: 구현의 시험, 검사, 검증 판정·지적, 중재, 수정 지시)과 연결된 파일의 diff.
- **통합 준비됨까지 남은 것**: 기다리는 판정과 아직 풀리지 않은 수정 항목. "조건 밖으로 남는 것 n건"(보류·기록·비차단·범위 밖)은 접힌 칸.
- **지적**: 지금 손이 가는 것(중재 전·수정 대기·재확인 중·해결 안 됨)만. 전체 표(조건·위치·출처·중재 판정·지금)는 "지적 전체 n건" 접힌 칸. 요약을 누르면 원문이 펼쳐지고, 번호를 누르면 상세 패널이 열린다.
- **회차**: 회차마다 한 줄(시간·거친 단계·비용). 펼치면 풀려던 것, 한 일, 중재, 단계(누르면 그 호출), 결과.
- 접힌 칸: **지금 실행 중**(실시간 출력), **기록**(호출 전체, 최근 먼저).
- **오른쪽**: 변경 파일(관련 조건·+/−, 누르면 diff). 목적·비범위·소유 경로·검사 명령·역할·한도·위치(원본·기준 커밋·격리 사본)는 "작업 정보" 접힌 칸.
- 상세 패널: 호출(위에 상태·모델·시간·비용·토큰과 반환 요약, 접힌 칸에 보낸 지시·구조화 반환 원문·출력·실행 정보. 진행 중이면 출력을 펼친 채 1초마다 이어 받음), 지적의 과정(내용·이유·재현 원문은 펼치기), 파일 diff. 출력은 claude stream-json·codex JSONL 이벤트를 사람이 읽는 줄(시작·메시지·도구 호출·도구 결과·권한 거부·끝)로 바꿔 보인다.
- **우클릭 메뉴**: 누른 자리에 맞는 메뉴가 뜬다. 키보드는 메뉴 키나 Shift+F10으로 열고 화살표·Enter·Esc로 쓴다. 글자를 선택해 두었으면 맨 위에 "선택한 글자 복사". Shift+우클릭과 입력칸 안에서는 브라우저 기본 메뉴.
  - 저장소 묶음: 접기·펼치기(모두 포함), 경로 복사, 이 저장소로 새 작업.
  - 작업 줄: 열기, ID 복사, 그 작업의 상태별 동작(중단 / 다시 시도 / 가져오기, 확인창을 거침). 본문 제목 줄도 같다(열기 빼고).
  - 본문 항목(조건·기다리는 것·남은 것·지적·회차): 펼치기·접기, 상세 열기, 연결 파일 diff, 요약·원문 복사. 기록 행은 호출 상세.
  - 변경 파일: diff 보기, 경로 복사, 전체 diff. 작업 정보의 줄은 그 값 복사(목록은 한 줄에 하나, 기준 커밋은 전체).
  - 상세 패널: 지시문·결과·지적 원문·패치 복사, 닫기.
  - 빈 곳: 새 작업, 새로고침.

## API

127.0.0.1에만 열린다. POST는 `x-todo-client: 1` 헤더가 있어야 한다(없으면 403, 브라우저 위조 방지이고 인증은 아님). 본문은 1MiB까지(넘으면 413).

| 요청 | 응답 |
| --- | --- |
| `GET /api/tasks` | `{tasks: [{id, title, repo, status, statusText, blocked, round, maxRounds, met, checking, unmet, total, elapsedMs, usd, usdUnknown, callCount, createdAt, updatedAt, actions}]}` (`actions`: 그 상태에서 할 수 있는 동작 `[{op, mode?, label}]`, `headline.actions`와 같음) |
| `POST /api/tasks` (작업 파일) | 201 `{id, status: "RUNNING"}`. 작업 파일 오류는 400 `{error, errors: [{field, message}]}` |
| `GET /api/tasks/:id` | 목록 한 줄 + `task`, `origin`, `workspace`, `base`, `calls`, `conditions`(회차별 상태·판정·증거·과정·연결 파일), `findings`, `rounds`, `remaining`, `headline`(지금 남은 것·다음·동작), `changes`, `imported` |
| `GET /api/tasks/:id/calls/:n` | `{call, prompt, result, raw, lines, logSize, logNext}` |
| `GET /api/tasks/:id/calls/:n/log?from=<바이트>` | `{from, next, size, lines, running}` (완성된 줄까지, 다음은 `from=next`) |
| `GET /api/tasks/:id/diff[?file=]` | `{files: [{path, status, add, del, conditions}], add, del, tree, file, patch, truncated}` (시작 상태 대비) |
| `POST /api/tasks/:id/abort` | RUNNING·BLOCKED → 200 목록 한 줄. `status`는 중단 처리 뒤의 실제 상태: BLOCKED는 바로 ABORTED, RUNNING은 엔진이 멈춘 뒤의 상태(보통 ABORTED, 프로세스 정리를 확인하지 못하면 BLOCKED(`reap`), 그 사이 끝났으면 그 상태) |
| `POST /api/tasks/:id/retry` | BLOCKED → 202 `{id, status: "RUNNING"}` |
| `POST /api/tasks/:id/import` `{mode: "patch" \| "branch"}` | READY·LIMIT → 200 목록 한 줄 + `imported` |

405는 `/api/tasks`에 GET·POST 밖의 메서드, 화면 경로에 GET·HEAD 밖의 메서드를 보냈을 때뿐이다. 없는 작업과, `/api/tasks/:id` 아래의 다른 메서드·경로는 404(예: `DELETE /api/tasks/T-0001`, `GET …/abort`). 잘못된 JSON·`import`의 `mode`는 400, 그 상태에서 할 수 없는 동작·가져오기 거부는 409.

## 저장 위치

```
<데이터 폴더>/
  tasks/<id>.json                 작업 상태(작업 파일, 회차, 호출 요약과 구조화 반환, 조건 스냅숏, 막힌 사유, 가져오기)
  tasks/<id>/calls/<n>.prompt.txt 보낸 지시 (검사는 명령)
  tasks/<id>/calls/<n>.log        실시간 출력 원문 (claude stream-json · codex JSONL · 검사 출력)
  tasks/<id>/calls/<n>.json       구조화 반환 (해석 실패면 원문)
  tasks/<id>/calls/<n>.schema.json, <n>.out.txt   codex의 --output-schema 파일과 -o 마지막 메시지
  work/<id>/                      격리 사본 (git 저장소)
```

작업 id는 `T-0001`부터 차례로 붙는다. 데이터 폴더가 대상 저장소 안에 있으면 그 경로는 원본 지문에서 뺀다.

## 원본 보호와 가져오기

- **격리 사본**: 만들 때 원본을 복제하고, 원본 작업 트리 그대로(커밋하지 않은 변경과 무시되지 않은 새 파일 포함)를 시작 상태로 채운다. 시작 상태 커밋은 격리 사본의 `refs/logpose/start`(검증이 `git diff refs/logpose/start`로 본다).
- **원본 지문 비교**: 호출·검사 앞뒤로 원본의 HEAD·브랜치·index·작업 트리를 비교한다. 바뀌면 그 단계 뒤로 가지 않고 BLOCKED(`origin`, 바뀐 파일 목록). 되돌리지 않는다.
- **가져오기 `patch`**: 원본이 시작 때와 같을 때만, 시작 상태 → 마지막 회차 트리의 패치를 원본 작업 트리에 적용한다(index·HEAD 그대로). 다르거나 패치가 맞지 않으면 원본을 건드리지 않고 거부.
- **가져오기 `branch`**: 원본에 `logpose/<id>` 브랜치를 만든다. 기준 커밋 위에 (시작 때 커밋하지 않은 변경이 있었으면) 시작 상태 커밋, 그 위에 회차별 커밋. 원본의 현재 브랜치·작업 트리·index는 그대로. 같은 이름 브랜치가 있으면 거부.
- 가져온 뒤 상태는 `DONE`. 원본에서 테스트를 다시 돌리거나 커밋하는 것은 사용자가 한다.

## 한계

- 서버는 Node 20 이상, macOS·Linux. Windows는 WSL 안에서 저장소·logpose·CLI를 모두 두고 쓴다(서버는 네이티브 Windows를 지원하지 않음). 앱 창은 네이티브 Windows에서도 원격 모드로 쓸 수 있게 만들었으나 실제 Windows에서는 아직 검증하지 못했다.
- codex는 비용을 알려 주지 않는다. 비용 표시는 claude 호출만 더하고 codex 호출은 "미상 n건"으로 따로 보이며, `maxUsd` 한도에도 들어가지 않는다.
- 공격 대비 장치는 없다. 원본 쓰기는 호출 앞뒤 지문 비교로 잡을 뿐 막지 않고, `owned`·`nonScope`는 지시문으로만 전한다. 에이전트는 사용자의 CLI 설정(claude의 훅·전역 CLAUDE.md·스킬, codex 설정)을 그대로 읽는다.
- 앱은 지시문에서 "앱을 다루는 logpose 스킬을 쓰지 않는다"고 알린다(실제 codex가 지시문의 "logpose"를 보고 전역 스킬을 읽은 일이 있었음).
- 작업 파일·한도는 만든 뒤 바꿀 수 없다. 한도를 바꾸려면 중단하고 새 작업을 만든다.
- 서버를 끄면 서버가 돌리던 작업은 끊기고, 다음 시작 때 BLOCKED(`restart`)가 된다.

## v1과의 관계

v1(의도 확인·요구 초안 승인·계획 승인, node 프로필의 케이스 단위 판정, 보호 파일·우회 표시·테스트 잠금·린트 수정, 문서 단계, 교차 검토, OS 실행 경계(bwrap), 서명 기록)은 [`v1` 태그](../../tree/v1)에 그대로 있다. v2는 그 기능을 넣지 않고, task-team 코딩 흐름(구현 → 검사 → 독립 검증 2명 → 중재 → 수정)을 앱이 직접 돌리는 것에 집중한다. 설계는 [`team-plan/v2/DESIGN.md`](team-plan/v2/DESIGN.md).
