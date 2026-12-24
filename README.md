# logpose — 에이전트 개발 하네스 (v2)

<img src="ui/icon.svg" width="64" alt="logpose 아이콘">

logpose는 작업 파일(목적·완료 조건·역할별 에이전트·검사 명령) 하나를 받아, **구현 → 검사 → 독립 검증 2명 → 중재 → 수정**을 앱이 회차로 돌리는 로컬 앱이다. 단계 순서·회차 한도·검사 실행·끝 판정은 앱 코드가 정하고, 에이전트(`claude -p`, `codex exec`)는 단계 하나씩 불려 정해진 JSON으로만 답한다. 완료 조건별 상태는 그 구조화 반환과 검사 명령의 종료 코드로 앱이 계산한다. 모든 작업은 격리 사본에서 하고, 원본 저장소는 사용자가 **가져오기**를 할 때만 바뀐다. 현황판(웹 화면)은 사용자와 에이전트가 같은 진행 상태를 보는 곳이고, 에이전트가 앱을 다룰 때는 운전 스킬 [`skills/logpose`](skills/logpose/SKILL.md)를 쓴다.

## 실행

```bash
node bin/logpose.js serve                 # 현황판 서버 http://127.0.0.1:4777 (127.0.0.1에만 열림)
node bin/logpose.js serve --port 0        # 빈 포트. 첫 줄에 "logpose: http://127.0.0.1:<포트>"
node bin/logpose.js install               # logpose 명령과 Claude·Codex 스킬 링크 (macOS·Linux·Windows)
npm test                                  # 시험 (가짜 에이전트 + 임시 git 저장소, 실제 모델을 부르지 않음)
```

- 작업을 만들고 기다리고 중단·다시 시도·가져오기 하는 일은 에이전트가 서버를 거쳐 `lp`로 한다([운전 스킬](skills/logpose/SKILL.md)의 명령 표). 중단·다시 시도·가져오기는 화면에서도 된다.
- 서버는 npm 의존성 없이 돈다([데스크톱 앱](#데스크톱-앱)의 창만 선택 의존성 하나를 쓴다). Node 20 이상(확인은 Node 25.6.1). git 필요. 작업 파일의 역할에 쓴 CLI(`claude`, `codex`)가 설치·로그인돼 있어야 한다.
- 데이터 폴더: `LOGPOSE_DATA`(기본 **실행한 폴더의** `./data`).
- 실행 파일 바꾸기: `LOGPOSE_CLAUDE_BIN`, `LOGPOSE_CODEX_BIN`(시험은 이것으로 가짜 바이너리를 쓴다).
- `install`은 `~/.local/bin/logpose`를 만들고(PATH에 없으면 안내만) `~/.claude/skills/logpose`와 `~/.codex/skills/logpose`를 이 저장소의 `skills/logpose`로 잇는다. 이미 다른 파일·링크·폴더가 있으면 건드리지 않고 "건너뜀"과 종료 코드 1. 저장소를 옮겼으면 그것들을 지우고 다시 실행한다. Windows는 아래 [Windows 로컬 서버](#windows-로컬-서버).

## 실행 위치: 두 로컬 구성

저장소가 있는 기기에서 그 기기의 logpose 서버를 돌린다. 원본 저장소·격리 사본·에이전트·검사 명령이 모두 같은 기기에 있다.

| 저장소 | 서버 | 검사·린트 명령 셸 |
|---|---|---|
| Linux(Ubuntu)·macOS 로컬 저장소 | 그 기기의 `logpose serve` | `/bin/sh -c` |
| Windows 로컬 저장소 | 그 Windows의 `logpose serve` | `cmd.exe /d /s /c "<명령>"` |

두 서버의 작업은 각자의 현황판에 따로 보인다. Windows에서 Ubuntu 서버의 현황판만 보는 [원격 모드](#원격-모드)는 그대로다.

### Windows 로컬 서버

> **확인 상태**: Windows 서버 코드는 실제 Windows 기기에서 아직 확인하지 않았다. 프로세스 끝내기(`taskkill`)·`cmd.exe` 검사·콘솔 창·codex의 Windows sandbox는 문서화된 동작에 맞췄고, 시험은 macOS에서 플랫폼을 바꿔 돌렸다.

준비물:

- **Node 20 이상**(`node`가 PATH에).
- **Git for Windows**: `git`이 PATH에 있어야 하고, claude 역할에는 Git Bash(`bash.exe`)가 필요하다. claude의 도구 허용 목록과 git 금지 규칙이 Bash 도구 기준이라, 앱은 claude를 PowerShell 도구 없이 띄운다. Git Bash를 찾지 못하면(PATH의 `git.exe` 옆, `%ProgramFiles%\Git\bin\bash.exe`) claude 역할이 있는 작업은 에이전트를 부르기 전에 이유와 해결법을 보이고 BLOCKED가 된다(진행 요약 `roles.sum`만 claude면 막지 않고 그 요약만 건너뛴다). 다른 곳에 있으면 `CLAUDE_CODE_GIT_BASH_PATH`에 `bash.exe` 경로를 준다.
- **claude·codex CLI 설치와 로그인**: `.exe` 설치든 npm 설치(`claude.cmd`·`codex.cmd`)든 PATH에서 찾는다. npm 실행기는 앱이 풀어 `node <cli.js>`로 직접 띄운다(JSON 스키마 같은 인수가 `cmd.exe`를 거치지 않게). 찾지 못하면 찾은 곳과 해결법이 든 BLOCKED. 다른 위치는 `LOGPOSE_CLAUDE_BIN`·`LOGPOSE_CODEX_BIN`에 `.exe`나 스크립트(`.js`) 경로를 준다.
- **codex의 Windows sandbox 설정**: codex는 Windows에서 자체 sandbox 설정이 필요하다(codex 문서의 Windows 안내대로 한 번 설정하고, 저장소에서 `codex exec`가 파일을 쓸 수 있는지 먼저 확인한다). sandbox 자체 문제는 앱이 우회하지 않는다.
- Git for Windows 기본값 `core.autocrlf=true` 저장소도 된다: 격리 사본은 원본의 `core.autocrlf`·`core.eol`을 이어받아 같은 줄바꿈으로 펼치고, 손대지 않은 파일은 변경으로 잡히지 않는다.

서버 띄우기(PowerShell):

```powershell
cd C:\work\logpose
node bin\logpose.js install        # %USERPROFILE%\.local\bin\logpose.cmd와 스킬 링크(junction)
node bin\logpose.js serve          # http://127.0.0.1:4777, 끝낼 때는 Ctrl+C
```

- `install`은 `%USERPROFILE%\.local\bin\logpose.cmd`를 만들고(PATH에 없으면 사용자 PATH에 더하는 PowerShell 한 줄을 안내만), 스킬 링크는 관리자 권한이 필요 없는 junction으로 만든다. 이미 다른 것이 있으면 macOS·Linux처럼 건너뛴다.
- 검사·린트 명령은 `cmd.exe`에서 돈다: `npm test`, `msbuild /p:Configuration=Release`, `powershell -File .\t.ps1`처럼 cmd 터미널에 친 것과 같이 적는다(sh 문법이 아님). 명령을 찾을 수 없음(exit 9009)은 "검사 실행 불가"로 BLOCKED, 그 밖의 실패 코드는 검사 실패다. 구현·검증 지시문에도 이 셸을 알린다.
- 중단·시간 초과·서버 종료(Ctrl+C·창 닫기) 때 띄운 프로세스와 그 자손을 `taskkill /PID <pid> /T /F`로 끝내고, 프로세스 목록(PowerShell `Get-CimInstance Win32_Process`)으로 끝난 것을 확인한 뒤에만 정리된 것으로 본다. 확인하지 못하면 결과(종료 코드 0·유효한 반환·시간 초과 포함)를 쓰지 않고 BLOCKED(`reap`), 다시 시도는 남은 프로세스를 먼저 다시 확인한다. 재시작·종료 정리는 띄운 직후 조회한 생성 시각이 정확히 같은 프로세스만 끝내 번호가 재사용된 다른 프로세스를 건드리지 않는다. 서버 종료가 시작되면 새 요청·작업·호출을 받지 않고, 진행 중이던 호출은 결과를 쓰지 않고 BLOCKED(재시작으로 끊김)로 남긴다(다시 시도로 이어 간다). 에이전트·검사 명령은 콘솔 창 없이 돈다.

## 메인 에이전트 깨우기

Herdr 패인의 에이전트가 `lp create`·`approve`·`retry`를 하면 서버가 그 패인을 기억한다(`lp wake <id>`로 직접 등록할 수도 있다). 작업이 멈추면(계획 승인 대기·통합 준비됨·한도 도달·막힘·중단됨) 서버가 `herdr agent prompt`로 그 패인에 한 줄을 보내므로, 에이전트는 기다리지 않고 턴을 끝내도 이어 간다.

- 글에는 작업 id·상태·조건 충족 수만 넣고, 사용자의 결정이 아니라고 밝힌다. 작업 제목이나 에이전트가 쓴 글은 넣지 않는다.
- 에이전트가 승인·질문 창에 있거나 Herdr가 응답하지 않으면 15초마다 다시 보낸다(12시간까지). 서버가 꺼져 못 보낸 것은 다음 시작 때 보낸다. 그 사이 작업 상태가 바뀌었으면 보내지 않는다. 패인의 터미널이 바뀌었으면 보내지 않고 `알림 못 보냄`으로 남긴다.
- 스스로 `lp abort`한 패인에는 중단됨을 알리지 않는다. 서버와 Herdr는 같은 기기에 있어야 하고, 서버의 PATH에 `herdr`가 있어야 한다.
- Herdr 밖에서는 전과 같다: `lp wait`를 에이전트의 백그라운드 명령으로 건다.

## 데스크톱 앱

Ubuntu에 둔 저장소·logpose 서버·에이전트를 Windows에서 앱 창으로 볼 때(원격 모드)의 구성이다. Windows 저장소는 [Windows 로컬 서버](#windows-로컬-서버)로 그 기기에서 돌린다.

1. **Ubuntu**: logpose 폴더에서 `node bin/logpose.js install`을 한 번 하고, 거기서 `logpose serve`를 켜 둔다(Herdr 패인 등). 앱은 서버를 대신 켜지 않는다.
2. **에이전트**: `herdr --remote me@ubuntu`로 붙어 Ubuntu 안에서 `lp`를 쓴다. 앱과 같은 서버를 본다.
3. **Windows**: 저장소를 받아 Node 24 이상에서 아래를 한 번 한다. 그 뒤로는 묶음의 `logpose.vbs`를 더블클릭하면 같은 서버가 열린다.

```bash
npm ci                                    # 창 모듈(선택 의존성 @webviewjs/webview 하나) 설치
node bin/logpose.js app --remote me@ubuntu --save    # SSH 터널을 열고 창을 띄움. 대상을 기억한다
npm run app:pack                          # dist/에 logpose-win32-x64 같은 앱 묶음 (Windows에서만)
```

로컬에서 볼 때는 `logpose serve`를 띄운 뒤 `logpose app --local`(원격 설정이 없으면 `--local` 생략 가능) 또는 브라우저로 연다. 서버가 없으면 오류와 종료 코드 1이고, 창을 닫아도 서버는 그대로다.

### 원격 모드

- 앱이 `ssh -N -L`로 터널을 열고, 터널로 logpose가 응답하면 창을 띄운다. 로컬 포트는 기본이 빈 포트다. 창을 닫으면 ssh만 끝나고 원격 서버와 돌던 작업은 그대로다.
- **키 인증이 필요하다.** 비밀번호·호스트 키 확인을 물어야 하는 연결은 지원하지 않는다(`BatchMode=yes`). 먼저 터미널에서 `ssh me@ubuntu`가 묻지 않고 되는지 확인한다.
- SSH가 실패하거나 `--timeout`(기본 30초) 안에 서버가 응답하지 않으면 이유를 보이고 종료 코드 1. Windows에서 더블클릭으로 켰으면 대화 상자로도 보인다(`LOGPOSE_DESKTOP_DIALOG=0`이면 끔).
- 창이 열린 동안 터널이 끊기면 같은 로컬 포트로 다시 연다. 간격은 1·2·5·10·30초이고 그 뒤로는 30초마다 창을 닫을 때까지 한다.
- 사용자의 SSH 설정(`~/.ssh/config`)을 그대로 쓰되, 연결 공유(`ControlMaster`)는 쓰지 않는다. 실행 파일은 `LOGPOSE_SSH_BIN`으로 바꾼다.
- 설정은 `~/.logpose/app.json`(`LOGPOSE_APP_CONFIG`로 바꿈)에 있다. 모든 필드는 선택이고 명령줄 값(`--remote-port`, `--port` 등)이 우선한다. `--save`는 명령줄로 준 값만 덮어쓴다. `--local`은 `remote`를 무시한다. 잘못된 파일이면 경로와 필드를 알리고 종료 코드 2.

```json
{ "remote": "me@ubuntu", "remotePort": 4777, "port": 0 }
```

`port`는 이 기기의 포트다. 0은 원격 모드에서 빈 포트, 로컬 모드에서 기본 4777이다.

### 앱의 한계

- **확인 상태**: 실제 창은 macOS(Apple Silicon)에서만 확인했다. Windows·Linux의 창과 Windows 앱 묶음은 실제 기기에서 아직 검증하지 못했다. 묶음은 서명하지 않는다.
- 앱 프로세스가 강제 종료(`kill -9`)되면 ssh 프로세스가 남을 수 있다.

## 작업 파일

```json
{
  "title": "math.js에 clamp·mean 추가",
  "repo": "/home/dev/mini-math",
  "purpose": "작은 수학 모듈에 clamp와 mean 함수를 더한다",
  "goal": "펌웨어 빌드 스크립트가 쓰는 clamp·mean이 Ubuntu 빌드 서버에서 바로 쓰인다",
  "conditions": [
    { "id": "C1", "name": "clamp 경계와 오류", "text": "clamp(x, lo, hi)는 x를 [lo, hi]로 자르고, lo > hi이면 RangeError", "verify": "review" },
    { "id": "C2", "text": "mean(xs)는 산술 평균, 빈 배열이면 RangeError", "verify": "review" },
    { "id": "C3", "text": "`npm test`가 통과한다", "verify": "check" }
  ],
  "nonScope": ["add 함수 변경", "의존성 추가"],
  "owned": ["math.js", "test/**"],
  "check": "npm test",
  "lint": "cppcheck --addon=misra --quiet --template='{file}:{line}: {id} {message}' src",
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
| `goal` | 선택. 비어 있지 않은 문자열(왜 하는지, 성공하면 어떤 모습인지, 실제 사용 환경). 계획 단계가 없는 작업은 이것이 확정 목표, 계획 단계가 있으면 계획이 이것을 바탕으로 목표를 다듬는다. 빼면 목표 없음(아래 목표 규칙 없이 지금과 같다) |
| `repo` | 필수. git 저장소의 **최상위** 경로(상대 경로는 실행 폴더 기준으로 풀어 실제 경로로 저장) |
| `conditions` | 필수, 하나 이상. `id`(중복 없음)·`text`·`verify`. `check` = 검사 명령 통과만으로 판정, `review` = 검사 통과 + 검증 두 명의 충족 판정. 선택 `name`: 30자 이내 짧은 이름 — 진행 중 화면 오른쪽 조건 목록에 문장 대신 보인다(없으면 문장의 첫 `:`·`(`·마침표 앞 부분이 30자 이내면 그것, 아니면 문장을 두 줄까지). 전체 문장은 호버와 누르면 펼침 |
| `owned` | 필수. 문자열 배열(빈 배열 가능). 에이전트에게 "이 밖은 고치지 않는다"로 전한다 |
| `nonScope` | 선택. 문자열 배열. 에이전트에게 비범위로 전한다 |
| `check` | 필수. 검사 명령. 격리 사본에서 `/bin/sh -c`로 실행 (Windows 서버는 `cmd.exe /d /s /c`) |
| `lint` | 선택. 비어 있지 않은 문자열(린트 명령, `/bin/sh -c`로 실행, Windows 서버는 `cmd.exe`). 있으면 끝에 [린트 관문](#린트-관문)을 거친다. 필드를 빼면 린트 단계·표시가 없다(`null`·빈 문자열 같은 값을 적으면 400 필드 오류) |
| `roles` | 필수. `impl`·`rev1`·`rev2`·`med` 각각 `{kind: claude \| codex, model, effort?}`. 수정 회차는 `impl` 설정으로 부른다. 선택 `plan`(같은 모양): 있으면 구현 전에 [계획 단계](#계획-단계)를 돈다. 선택 `roles.sum`(같은 모양, 예: claude `claude-haiku-5-5`): 있으면 [진행 요약](#진행-요약)을 만든다. 앱은 받은 값으로만 띄운다(기본 모델 없음) |
| `plan` | 선택. 불리언. `false`면 `roles.plan`이 있어도 계획 단계 없이 바로 구현한다 |
| `limits` | 선택. `maxRounds`(양의 정수, 기본 3), `maxUsd`(기본 5), `callTimeoutMin`(호출·검사 하나의 시간 한도 분, 기본 20). 계획 단계를 도는 작업은 적은 항목이 고정값이고, 적지 않은 항목은 계획 뒤 제안값을 사용자가 고쳐 승인한다 |
| `maxTeams` | 선택. 양의 정수, 기본 3. 계획이 나눌 수 있는 [팀](#팀으로-나누기) 수의 상한 |

`owned`·`nonScope`는 지시문으로만 전한다. 앱이 그 밖의 파일 변경을 막거나 되돌리지는 않는다(검증·중재가 지적할 수 있다).

### 진행 요약

`roles.sum`(선택)이 있으면 계획·구현·수정·검증·중재 호출이 도는 동안 서버가 그 호출의 활동 기록을 가벼운 모델로 한국어 요약한다. 진행 중 화면을 연 사용자가 명령어나 영어 메모를 해석하지 않아도 지금 하는 일과 그 사정, 지금까지 한 일, 완료 조건마다 어디까지 왔는지를 알게 하려는 것이다.

- **언제**: 새 활동이 있을 때만 만든다. 첫 요약은 호출 시작 30초 뒤부터, 그 뒤로는 직전 요약을 시작한 때부터 60초 이상 간격이고, 한 호출에 요약은 동시에 하나만 돈다. 검사·린트 같은 셸 단계는 요약하지 않는다.
- **입력**: 그 호출의 활동 기록(메모, 도구와 대상, Bash 설명 `input.description`, 명령 결과의 요점: 시험 수, 실패한 시험, 오류 첫머리, 끝 2줄), 완료 조건 목록, 직전 요약. 크기 상한(12KB)을 넘으면 오래된 활동부터 뺀다. 요약 에이전트는 도구가 없다(claude `--tools ""`, codex는 도구를 끄는 옵션이 없어 `read-only`와 빈 작업 폴더, 지시문까지).
- **반환**: `{now(지금 하는 일 한 문장), why(사정 한두 문장), done[{at, title, text}](지금까지 한 일, 최대 6개), conditions[{id, text}](구현·수정 호출만 조건별 한 줄, 기록에 없으면 비움)}`. 지시문은 한국어로, 파일·함수 이름 대신 하는 일로 쓰고, 기록에 없는 것·직접 센 숫자·충족 판정은 쓰지 말라고 한다. 길이는 지시문이 요청하고(now 40자, why 100자, title 12자, text 50자, 조건 40자), 앱은 그보다 넉넉한 상한에서만 자른다(80·200·30·110·90자). 결과는 그 호출 기록의 `summary`에 남는다.
- **비용**: 요약에 쓴 금액은 호출 기록의 `sumUsd`로 쌓여 화면·`lp status <id>`의 작업 비용 합에 들어가고, 화면 머리·작업 정보와 `lp status <id>`에 `(요약 $x)`로 따로 보인다. `maxUsd` 비용 한도 검사(다음 호출 전·승인·한도 올리기)도 요약 비용을 더한 이 합을 본다. 합이 한도를 넘었으면 새 요약도 시작하지 않는다. 요약은 호출 목록·회차 단계에 들어가지 않고, 계획 뒤 한도 제안 계산에도 들어가지 않는다.
- **판정·흐름에 영향 없음**(비용 한도만 예외): 요약은 보기 위한 것이다. 요약의 실패·시간 초과(90초)·형식 오류·늦은 응답은 작업의 단계·판정·막힘에 영향이 없고 다른 에이전트의 입력으로 쓰이지 않는다. 본 호출이 끝나면 요약을 기다리지 않고 돌던 요약 프로세스를 끝낸다(중단·서버 종료 때도). 늦게 온 결과는 버린다. `roles.sum`이 없거나 요약이 아직 없거나 그 호출의 마지막 요약 시도가 실패했으면 화면과 `lp status`는 지난 요약 대신 지금의 활동 줄·마지막 메모를 그대로 보이고, 다음 유효한 요약이 오면 다시 요약을 보인다. 요약 입력은 지시문 전체가 12,288바이트 이하다(최신 활동 몫을 먼저 잡고 조건 설명·직전 요약을 줄인다).

### 계획 단계

`roles.plan`이 있고 `plan`이 `false`가 아니면, 구현 전에 계획 호출(역할 `plan`, 0회차) 하나를 격리 사본에서 읽기 전용으로 돈다(claude는 중재와 같은 `Read, Glob, Grep` — Bash 없음, codex는 `read-only`). 계획 호출 뒤 격리 사본이 호출 전과 다르면 그 호출을 실패로 보고 `BLOCKED`(에이전트 진행 불가, 사유에 바뀐 파일)로 멈춘다(승인·구현으로 넘어가지 않음). 반환은 `{goal(다듬은 목표 한두 문장), direction(우선할 것 2~5개), notGoals(이번에 좇지 않을 것 1개 이상), approach, alternatives[{shape, whyNot}], files[{path, why}], steps[{conditions, change, verify}], risks, questions, size: small|medium|large, rounds(1~6), split(나누기 이유 | null), teams[{name, conditions, files, why}]}`이고(`teams`는 아래 [팀으로 나누기](#팀으로-나누기)), 없는 조건 id를 쓰거나 조건을 빠뜨리면 형식 오류(한 번 다시, 또 틀리면 BLOCKED)다. 계획 지시문은 사람이 읽는 글(goal·direction·notGoals·approach·alternatives·files.why·steps·risks·questions·split)을 한국어로 쓰고 코드·경로·식별자·명령은 원문 그대로 두라고 한다(다른 역할 지시문의 언어 규칙은 그대로). 그 뒤 앱이 한도를 제안하고 `PLANNED`(계획 승인 대기)에서 멈춘다(에이전트 프로세스는 남지 않고 서버를 다시 띄워도 그대로).

- **한도 제안**(모델에게 묻지 않는다): 회차는 계획의 `rounds`. 비용은 데이터 폴더의 지난 작업에서 이 작업의 claude 역할마다 같은 역할·같은 모델 호출의 평균 비용 × 회차당 호출 수 × 회차 × 1.5의 합(+ 계획 호출 비용). 기록이 없는 역할은 몫을 빼고 근거에 적고, 아무 기록도 없으면 기본값. codex 비용은 알 수 없어 빠진다. 호출 시간은 같은 모델들의 지난 최장 호출 × 2를 분으로 올림(최소 20분). 제안마다 근거 한 줄. 작업 파일에 적은 항목은 제안하지 않고 고정.
- **승인**: 화면의 `승인하고 시작` 또는 `lp approve <id> [--rounds n] [--usd x] [--min m] [--goal "…"] [--answer "…"]…`. 확정 한도는 `task.limits`와 `plan.limits`·`plan.approvedAt`에 남고 1회차 구현이 시작된다. PLANNED 화면 맨 위의 목표 칸(계획의 goal로 채움)은 고칠 수 있고, 승인 본문의 `goal`(또는 `--goal`)이 확정 목표가 된다(빼면 계획의 goal). 계획에 목표가 있는데 화면의 목표 칸을 비우면 승인하지 않고 목표를 입력하라고 알린다(목표가 없는 이전 계획은 빈 칸으로 승인). 확정 목표·방향·하지 않을 것은 `plan.goal`·`plan.direction`·`plan.notGoals`에 남는다. 본문의 `goal: null`은 400이다(계획의 목표를 쓰려면 `goal`을 뺀다). 계획의 질문마다 PLANNED 화면에 답 칸이 있고(다시 그려도 입력이 남는다), 승인 본문의 `answers`(질문과 같은 순서·같은 길이의 문자열 배열, 빈 문자열은 답 없음 — `lp approve --answer "…"`를 질문 순서대로 반복, `lp status`의 질문 번호 순서)가 `plan.answers`에 남는다(빼면 모두 답 없음). 길이가 다르거나 문자열이 아닌 값이 있으면 400이고 PLANNED 그대로다. 승인 화면의 한도 칸 아래에 '비용 한도에 막혀도 올려 다시 시도할 수 있음'이 보인다(아래 다시 시도). PLANNED에서 중단할 수 있다.
- **목표의 쓰임**: 확정 목표가 있으면 구현·수정·검증·중재 지시문 맨 앞에 목표·방향·하지 않을 것을 넣는다. 구현·수정은 목표에 필요하지 않은 방어·일반화를 하지 않는다. 검증은 지적마다 `goalImpact`(`breaks` 목표의 실제 사용에서 일어나 목표를 깨뜨림 · `minor` 일어나지만 목표를 깨지 않음 · `none` 드문 입력·하지 않을 것)와 `goalWhy`(한 줄)를 쓰고, 차단 기준 (a)·(b)의 차단 지적은 `breaks`여야 한다((c) 검사 실패·(d) 이번 회차 회귀는 관계없음). 중재의 `fix`는 `breaks`이거나 기준이 (c)·(d)인 지적만, `minor`는 `record`·`hold`, `none`은 `record`이고, 수정 항목마다 `fix` 판정 지적을 하나 이상 `findings`에 연결한다. 어기면 형식 오류(한 번 다시, 또 틀리면 BLOCKED). 목표가 없는 작업은 이 규칙 없이 지금과 같다. 검증이 영향을 부풀리는 것은 앱이 막지 않는다(중재가 판단).
- **계획의 쓰임**: 구현·수정 지시문에 승인된 계획(approach·files·steps·risks)과, 계획에 질문이 있으면 '계획의 질문과 사용자 답' 절(질문과 답을 짝으로, 답 없는 질문은 '답 없음 — 계획의 기본안')을, 검증 지시문에 계획의 바꿀 파일 목록을 넣는다. 검증은 목록에 없는 파일이 바뀌었으면 지적으로 낸다(막지는 않는다. 차단 여부는 검증·중재가 정한다).

### 팀으로 나누기

계획은 review 조건을 팀으로 나눈 `teams`를 함께 낸다(팀마다 `name`, 맡은 `conditions`, 바꿀 `files`, 나눈 이유 `why`). 큰 작업의 서로 기대지 않는 조건들을 동시에 진행해 걸리는 시간을 줄이려는 것이다.

- **언제 나누나**: 서로 기다리지 않고 따로 구현할 수 있을 때만 나눈다. 한 조건이 다른 조건의 결과에 기대거나 같은 내용을 함께 바꿔야 하면 한 팀(모든 review 조건)으로 둔다. 변경 기록·README·목록처럼 기능마다 한두 줄씩 더하는 **공용 파일**은 나누지 않을 이유가 아니다: 어느 팀의 `files`에도 넣지 않고, 팀마다 자기 줄을 더하면 앱이 합친다(같은 줄이 부딪치면 충돌 해결). 꼭 나누고 싶으면 작업 파일의 `purpose`에 그렇게 적는다. 앱은 review 조건마다 정확히 한 팀, 팀끼리 겹치지 않는 파일(대소문자만 다른 경로와 `src/**` 같은 와일드카드의 상위 폴더도 겹침으로 본다), 팀 수 ≤ `maxTeams`(기본 3), 팀 이름(공백·`:`·`]` 없이 40자 이내, 중복 없음)을 확인하고 어기면 형식 오류(한 번 다시, 또 틀리면 BLOCKED)다. check 조건은 팀에 넣지 않고, 팀마다 검사 명령을 돌린다. 팀이 하나면 지금과 같다.
- **승인 때 고르기**: 팀이 둘 이상이면 PLANNED 화면에 팀 표(팀·맡은 조건·파일·이유)와 `팀대로 — 팀 N개가 동시에` · `한 팀으로` 선택이 있다(`lp status <id>`도 팀 표와 한 팀일 때의 한도 제안을 보인다). 승인 본문 `teams: "plan"`(기본) 또는 `"one"`, `lp approve <id> --one-team`이 한 팀이다. 한도 제안은 고른 쪽 기준이다: 나누면 비용 제안이 (팀 수 + 합친 뒤 전체 검증 1)배이고 근거에 그렇게 적는다. 회차 한도는 팀마다와 합친 뒤 전체 검증에서 따로 센다.
- **팀 단계**: 팀마다 같은 시작 상태에서 만든 따로 사본(`work/<id>.team-<n>`)에서 구현·검사·검증·중재·수정 회차를 평소 규칙대로 **동시에** 돈다(앱의 회차 진행은 하나이고 팀마다 따로 돌 뿐이다). 팀 지시문 머리에는 `team=<이름>`이 붙고, 다른 팀의 이름·조건·파일이 들어가 그쪽 파일을 고치지 않게 한다. 검증 지적 id는 `<팀>:R1-1-1`처럼 팀 이름이 붙는다. 린트는 팀 단계에서 돌지 않는다.
- **합치기**: 모든 팀이 끝나면(READY 또는 LIMIT) 앱이 팀마다 마지막 회차 결과를 작업 사본(`work/<id>`) 하나에 파일 단위 3방향 병합으로 합친다(호출 목록의 `합치기`, 비용 없음). 같은 파일을 두 팀이 다르게 바꿨으면 구현 역할(`impl` 설정)이 `충돌 해결` 호출로 두 팀의 뜻을 모두 살려 푼다. 충돌 표시(`<<<<<<<`·`>>>>>>>`)가 남으면 형식 오류다.
- **전체 검증**: 합친 사본에서 검사, 린트(`lint`가 있으면), 검증 1·2, 중재, 수정 회차를 평소 규칙대로 돈다(회차는 1부터 `maxRounds`까지 다시 센다). 한도에 닿은 팀의 남은 수정 항목은 전체 검증 1회차 검증·중재에 `<팀>:<수정 id>`로 넘어간다. READY·LIMIT은 합친 결과로만 정하고 가져오기는 합친 사본에서 한 번이다.
- **비용**: 팀마다 한 작업만큼 호출이 들고 전체 검증이 한 번 더 들어 비용이 팀 수만큼 는다. `maxUsd`는 모든 팀과 전체 검증의 합에 걸리고 새 호출마다 그 앞에서 확인한다. 팀별 비용은 화면의 팀 칸과 `lp status <id>`의 팀 표에 있다.
- **막혔을 때**: 한 팀이 막혀도 다른 팀은 끝까지 돌고, 그 뒤 작업이 BLOCKED가 된다. 사유 원문은 `팀 <이름> 막힘 — <이름>: [라벨] 사유`이고 `blocked.teams`에 팀별 사유가 있다. 막힌 팀의 사유가 모두 같은 종류면 그 코드, 아니면 `team`이다. 다시 시도는 막힌 팀만 막힌 단계부터 이어 간다(끝난 팀은 다시 돌지 않음). 중단·서버 종료는 모든 팀의 프로세스를 끝내고, 재시작 복구는 팀마다 끊긴 호출을 찾아 그 팀을 막힘으로 둔다. 정리는 팀 사본도 지운다.
- **화면**: 진행 중 화면에 팀마다 이름·회차와 단계·지금 하는 일(진행 요약)·조건 충족 수가 나란히 보이고, 합치기와 전체 검증은 단계 줄에서 팀 단계와 구분된다. 조건·지적·호출에 팀 이름이 붙는다. `lp status`·`lp wait`도 팀별 상태를 보인다.

## 흐름

```
create → (roles.plan이 있으면) 계획 → PLANNED → 사용자 승인(한도 확정) →
회차 r:
  구현(r=1) | 수정(r>1, 직전 중재의 수정 항목만)
  → 검사 (검사 명령, 종료 코드)
  → 검증1 ∥ 검증2 (병렬, 같은 변경본)
  → 중재 (두 검증 결과 + 검사 결과 → 지적마다 fix | hold | record, 수정 항목)
  → 수정 항목이 없으면 (lint가 있으면 린트 관문: 새 위반이 없을 때만) READY
    수정 항목이나 린트 새 위반이 있으면 r < maxRounds → 회차 r+1, r = maxRounds → LIMIT
오류·시간 초과·진행 불가·비용 한도 → BLOCKED (사유, 다시 시도 또는 중단)
중단 → ABORTED (프로세스 그룹이 사라진 것을 확인한 뒤)
팀이 둘 이상이면: 팀마다 위 회차를 동시에 → 모두 READY·LIMIT → 합치기 (충돌이면 충돌 해결)
  → 합친 사본에서 위 회차를 다시 (전체 검증) → READY·LIMIT
READY·LIMIT → 가져오기 (patch | branch) → DONE
DONE·ABORTED → 정리 (격리 사본과 원본에 합쳐진 가져오기 브랜치를 지움, 상태는 그대로, 기록은 남김)
```

| 상태 | 뜻 |
| --- | --- |
| `PLANNED` | 계획 승인 대기: 계획과 한도 제안을 보이고 사용자 승인(`approve`)이나 중단을 기다린다 |
| `RUNNING` | 진행 중 (계획 호출 포함) |
| `READY` | 통합 준비됨: 마지막 중재가 fix 판정도 수정 항목도 내지 않음 |
| `LIMIT` | 한도 도달: `maxRounds`회차 중재 뒤에도 수정 항목이나 린트 새 위반이 남음 |
| `BLOCKED` | 막힘. 사유 코드: `format` 형식 오류 2회 연속, `budget` 비용 한도, `timeout` 시간 초과, `restart` 재시작으로 끊김, `agent` 에이전트 진행 불가(반환의 `blocked` 또는 CLI 실패), `check` 검사 명령 실행 불가(띄울 수 없음, exit 126·127), `lint` 린트 명령 실행 불가(시작 상태 사본을 만들 수 없음, 띄울 수 없음, exit 126·127, 신호로 끝남, 린트가 기존 파일을 바꿈, 린트 전에 격리 사본이 회차 결과와 다름), `reap` 중단 정리 실패, `team` 팀들이 서로 다른 사유로 막힘([팀으로 나누기](#팀으로-나누기)), `error` 그 밖의 오류 |
| `ABORTED` | 중단됨 (격리 사본은 정리할 때까지 남음) |
| `DONE` | 가져옴 |

- **정리**: 끝난 작업(DONE·ABORTED)만 사용자가 정리한다(자동 정리는 없다). 격리 사본(`work/<id>`)과 남은 시작 상태 사본을 지우고, `branch`로 가져온 작업이면 원본의 `logpose/<id>` 브랜치가 원본의 현재 HEAD에 이미 합쳐졌을 때만(HEAD의 조상인지로 판단하고 upstream 설정은 보지 않는다. 지우기 직전에 다시 확인하고 그 사이 끝 커밋이 바뀌었으면 남긴다) 지운다. 합쳐지지 않았거나 체크아웃된 브랜치, 원본이 없어진 경우는 남기고 이유를 적는다. 원본의 다른 브랜치·작업 트리·index·HEAD와 작업 기록(상태 파일·호출 로그)은 그대로다. 결과는 상태 파일의 `cleaned: {at, removed: [...], kept: [{what, reason}]}`이고, 다시 정리하면 남은 것만 다시 시도한다. 정리한 작업은 상세·호출·지적은 그대로 보이고 diff는 볼 수 없다. READY·LIMIT·BLOCKED는 가져오기 전 결과가 격리 사본에 있어 정리할 수 없다(409).
- **호출**: 단계마다 호출 하나. 번호·회차·역할·종류·모델·시도·시각·종료 코드·토큰·비용·세션 id·상태(`ok`·`invalid`·`failed`·`timeout`·`aborted`·`interrupted`·`blocked`)·구조화 반환을 남긴다.
- **구조화 반환**: 구현·수정 `{brief, summary, changedFiles, tests[{condition, file, name}], outOfScope, blocked, blockedReason}`, 검증 `{verdict, conditions[{id, status: met|unmet|unknown, brief, evidence}], findings[{id, condition, severity: blocking|nonblocking|outOfScope, criterion, file, line, brief, text, reason, repro, goalImpact, goalWhy}], rechecks[{fix, status: fixed|unfixed|unknown, evidence}]}`(`goalImpact: breaks|minor|none`·`goalWhy`는 확정 목표가 있는 작업의 스키마에만 있다 — 목표 없는 작업은 두 필드 없는 지금 스키마. `rechecks`: 2회차부터 지시문에 보인 지난 회차 수정 id마다 정확히 한 항목, 빠진 id·없는 id·중복은 형식 오류. 1회차와 지난 회차 수정 항목이 없으면 빈 배열), 중재 `{brief, decisions[{finding, decision: fix|hold|record, criterion, brief, reason}], fixes[{id, findings, condition, brief, instruction}], summary}`. `brief`는 현황판이 원문 대신 보이는 한 줄 요약(60자 안팎, 길이는 검사하지 않음)이다. 스키마(`src/prompts.js`)는 claude `--json-schema`와 codex `--output-schema`에 그대로 넘긴다.
- **형식 검사**: 스키마(필수·타입·추가 필드)와 참조(작업 파일에 있는 조건 id, review 조건마다 판정, 그 회차의 지적 id, fix 판정 지적은 모두 수정 항목에)를 본다. 틀리면 오류 목록을 붙여 같은 호출을 한 번 더 부르고, 또 틀리면 BLOCKED(`format`). 검증 지적 id는 앱이 `R<검증자>-<회차>-<순번>`으로 다시 매긴다.
- **검사**: 종료 코드 0이면 통과. 실패해도 검증·중재로 넘긴다(검증은 실패 원인을 차단 지적 (c)로 낸다). 명령을 띄울 수 없거나 exit 126·127(Windows 서버는 9009, 또는 `cmd.exe`가 명령 줄의 명령을 "명령이 아님"으로 진단하고 0이 아닌 코드로 끝남)이면 BLOCKED(`check`), 시간 초과면 BLOCKED(`timeout`).
- **적대적 검증**: 두 검증은 서로 다른 가정에서 출발해 그것을 입증하려 한다. **검증 1**은 "완료 조건이 실제로는 충족되지 않았다"고 가정하고 경계값·오류 경로·실패를 성공으로 표시하는 곳·시험이 조건을 실제로 확인하는지를 깨려 한다. **검증 2**는 "변경이 기존 동작을 깼다"고 가정하고 바뀐 코드를 부르는 곳·건드리지 않은 경로·데이터 손실·다른 플랫폼과 설정을 깨려 한다. 차단 기준과 요구 밖 제안의 처리(비차단·범위 밖)는 둘 다 같다. 차단(`blocking`) 지적의 `repro`(재현)가 비어 있으면 앱이 형식 오류로 돌려보낸다.
- **비용 한도**: 에이전트 호출을 띄우기 전에 알려진 비용(claude `total_cost_usd`) 합이 `maxUsd`를 넘으면 BLOCKED(`budget`). codex 호출은 비용을 알 수 없어 합에 들어가지 않는다. 같은 작업에서 한도를 올려 이어 갈 수 있다(아래 다시 시도).
- **에이전트 권한**: claude `-p --output-format stream-json --verbose --permission-mode dontAsk --tools … --allowedTools … --json-schema … --model … [--effort …]`. 도구는 구현·수정 `Read, Edit, Write, Bash, Glob, Grep`, 검증 `Read, Bash, Glob, Grep`, 중재·계획 `Read, Glob, Grep`. Bash가 있으면 `git commit·push·reset·checkout·switch·restore·stash·rebase·merge·clean·add·rm`을 `--disallowedTools`로 거부한다. codex `exec -m … [-c model_reasoning_effort=…] -s workspace-write(구현·수정) | read-only(검증·중재·계획) -C <격리 사본> --skip-git-repo-check --color never --json --output-schema … -o … -`. 지시문은 표준 입력으로 보낸다.
- **다시 시도**: BLOCKED 작업을 막힌 단계부터 이어 간다(이미 채택된 호출은 되풀이하지 않음). 작업 파일은 바꿀 수 없다. 본문 `limits: {maxUsd?, callTimeoutMin?}`(또는 `lp retry <id> [--usd x] [--min m]`)를 주면 그 한도를 올린 뒤 이어 간다: 값은 지금 값보다 커야 하고 비용 한도는 이미 쓴 비용 이상이어야 하며(아니면 400, BLOCKED 그대로), 회차 한도(`maxRounds`)는 여기서 바꾸지 않는다(400). 작업 파일에 고정한 한도도 올릴 수 있다. 바꾼 한도는 `task.limits`에, 기록은 `limitChanges: [{at, from, to}]`(바꾼 항목의 이전 값·새 값)에 남는다. 비용 한도로 막힌 화면의 지금 칸에는 지금 쓴 비용 / 한도, 새 비용 한도 입력칸(기본값은 쓴 비용·한도 중 큰 값 × 1.5)과 `한도 올려 다시 시도` 버튼이 있다. 한도 없이 보내면 지금과 같다.
- **재시작**: 서버가 시작할 때와 목록 요청 때(5초에 한 번) 실행하던 프로세스가 죽은 RUNNING 작업을 BLOCKED(`restart`)로 바꾸고, 남은 에이전트 프로세스 그룹은 리더의 시작 시각이 기록과 같을 때만 정리한다.

## 린트 관문

작업 파일에 `lint`가 있으면, 어떤 회차의 중재가 고칠 것을 남기지 않았을 때(원래 READY가 되는 때) 앱이 READY 전에 린트를 돌린다. 이번 변경이 만든 **새 위반**이 없을 때만 READY다.

- **실행**: 같은 명령을 시작 상태(`refs/logpose/start`)의 별도 사본(`<데이터 폴더>/work/<id>.lint-start`, 격리 사본을 건드리지 않고 끝나면 지움. 작업 트리와 index는 시작 상태, HEAD는 격리 사본처럼 작업을 만들 때의 원본 HEAD 커밋이라 HEAD 대비 차이를 보는 명령도 두 사본에서 같게 돈다. 원본에 커밋이 없었으면 HEAD도 커밋이 없다)과 격리 사본(결과)에서 각각 `/bin/sh -c`로 돌린다. 시작 상태 결과는 작업당 한 번 구해 다시 쓴다. 두 실행 모두 검사 명령처럼 호출(역할 `lintStart`·`lint`, 명령·출력 로그)로 남고 `callTimeoutMin`·중단을 따른다. 명령을 띄울 수 없거나 exit 126·127(Windows 서버는 9009)이거나 신호로 끝나면(출력이 잘렸을 수 있어서) BLOCKED(`lint`)이고, 다시 시도하면 그 단계부터 한다(이미 구한 시작 상태 결과는 다시 쓴다). 시간 초과·중단은 다른 호출처럼 `timeout`·ABORTED다.
- **캐시·보고서 파일**: 린트 호출(시작 상태·결과 양쪽)이 실행 중에 새로 만든, 무시 규칙(`.gitignore`·`.git/info/exclude`·전역 제외)에 걸리지 않는 미추적 파일·폴더(`cppcheck --cppcheck-build-dir`의 빌드 폴더, `--dump`의 `<파일>.dump`, `eslint --cache`의 `.eslintcache`, 보고서 파일 등)는 호출이 끝나면(정상 종료·실행 오류·시간 초과·중단 모두) 앱이 지운다. 앱은 띄우기 전에 그 호출의 정리 기준(그때 작업 트리에 있던 모든 파일·링크·폴더 경로. 무시 규칙·추적 여부와 무관, `.git` 제외)을 호출 기록에 저장해 두고, 호출 뒤 git이 무시 규칙 밖 미추적으로 보고하는 파일·링크 중 기준에 없던 것만 하나씩 지운다(린트가 무시 규칙을 바꿔 기존 무시 파일이 무시 규칙 밖이 되어도, 종류가 바뀌어도 기존 경로는 지우지 않는다). 새로 생긴 무시 규칙 밖 폴더는 깊은 것부터 비어 있을 때만 지운다: 안에 무시 규칙에 걸린 파일·폴더가 남아 있으면(예: `*.a1`을 무시하는 저장소의 `.cppcheck-build/a.a1`) 그 폴더와 상위 폴더는 남긴다. 호출 전부터 있던 파일·폴더, 무시 규칙에 걸린 곳, 작업 트리 밖은 건드리지 않고 심볼릭 링크는 따라가지 않는다(링크 자체만 지운다). 그래서 그런 파일 때문에 막히지 않고, 다시 시도도 막히지 않으며, 가져오기 대상 트리에 들어가지 않는다. 실제로 지운 경로만 호출 기록(`cleaned`)에 남는다. 엔진이 린트 호출 중에 끊기면(재시작으로 끊김) 다음 복구 때 그 호출의 프로세스 그룹이 사라진 것을 확인한 뒤 저장한 기준으로 같은 정리를 한다(기준 기록이 없거나 전체 경로 목록이 없는 예전 형식이면 추정으로 지우지 않고 그 사유를 호출 기록에 남긴다). 지우지 못하면 호출 기록과 막힌 사유에 남는다. 캐시를 호출 사이에 남기려면 무시 규칙에 걸리는 폴더에 둔다(앱이 지우지 않는다). 다만 남은 캐시는 다음 호출에서 기존 파일이므로 그 호출이 다시 쓰면 아래처럼 BLOCKED다: 호출마다 새로 쓰는 캐시는 무시 규칙 밖 폴더(위 예의 `.cppcheck-build`)에 두어 앱이 매번 지우게 한다.
- **기존 파일은 그대로여야 한다**: 두 호출 모두 기존 파일 변경을 검사한다. 시작 상태 쪽은 호출 직전 시작 상태 사본의 트리와 (위 정리를 마친) 호출 뒤 트리를 비교해, 린트가 호출 전부터 있던 파일을 바꾸거나 지웠으면 BLOCKED(`lint`, 역할 `lintStart`)이고 사유는 "린트 명령(시작 상태)이 호출 전부터 있던 파일을 바꾸거나 지움: M src/a.c …"다. 이때 시작 상태 결과(기준선)는 저장하지 않고 결과 쪽 린트도 돌리지 않는다. 결과 쪽은 린트를 돌리기 직전과(위 정리를 마친) 끝난 직후에 격리 사본이 그 회차의 가져오기 대상 트리(회차 결과)와 같은지 확인한다. 린트가 호출 전부터 있던 파일(추적 파일 포함)을 바꾸거나 지우면 BLOCKED(`lint`)이고 사유는 "린트 명령이 호출 전부터 있던 파일을 바꾸거나 지움: M src/a.c …"다. 린트를 돌리기 전에 이미 다르면(검증·중재 에이전트가 남긴 파일 등) 린트는 돌리지 않고 BLOCKED(`lint`)이며 사유는 린트 탓이 아니라 "린트 전에 격리 사본이 회차 결과와 다름"과 바뀐 경로다(`린트 전에 격리 사본이 1회차 결과와 다름: A notes.txt …`). 두 호출 모두 기존 파일에는 무시 규칙에 걸린 파일(검사·앞 호출이 남긴 보고서 등)도 들어간다: 앱은 호출 직전 작업 트리의 모든 항목의 메타데이터(종류·크기·수정 시각(ns)·권한·링크 대상)를 기억했다가 호출 뒤와 비교한다. 파일 내용은 읽지 않고 트리를 비동기로 나눠 걸으므로 수백 MB~수 GB의 무시된 빌드 산출물·SDK 폴더가 있어도 그동안 서버가 화면·`lp status`에 응답한다. 같은 크기로 덮어써도 수정 시각이 바뀌므로 잡는다(같은 크기로 같은 수정 시각 안에 내용만 바뀐 파일은 못 잡는다). 무시 규칙만 바뀌어 내용이 그대로인 기존 파일이 트리에 들어가거나 빠진 것은 그 파일의 변경으로 치지 않고, 바뀐 무시 규칙 파일(`M .gitignore`)이 사유에 나온다. 어느 경우에도 가져오기 대상은 바꾸지 않는다. 확인할 수 없어도 BLOCKED(`lint`)다. 자동 수정 옵션(`--fix` 등)은 쓰지 않는다.
- **새 위반 판정**: 출력(stdout·stderr)의 비어 있지 않은 줄 하나가 위반 하나다. 비교 전에 줄에서 위치 필드의 줄·열 번호(`:12`, `:12:5`처럼 콜론 뒤 숫자로, 바로 뒤가 `:`·공백·`]`·`)`·`,`·줄 끝인 첫 자리)와 끝 공백을 지운다. 파일명 속 콜론·숫자(`src/port:1.c:12: …`의 `port:1.c`)와 위치 필드 뒤의 메시지는 그대로 둔다. 두 실행은 서로 다른 폴더에서 돌므로, 그 실행의 사본 루트를 가리키는 절대 경로(실행 경로와 심볼릭 링크를 푼 실제 경로 모두)도 비교 전에 저장소 상대 경로로 바꾼다(`<사본>/src/a.c` → `src/a.c`). 루트 바로 뒤가 `/`·줄 끝·경로에 쓰지 않는 글자일 때만 바꾸므로 `<사본>-old/a.c`처럼 이름만 비슷한 바깥 경로는 그대로다. 시작 상태 결과에는 그 사본 루트를 함께 보관해 다시 시도·다음 회차에도 같은 비교 키를 만든다. 정규화한 줄마다 결과 쪽 개수가 시작 상태 개수보다 많은 만큼이 새 위반이다. 종료 코드는 판정에 쓰지 않는다(위반이 있으면 0이 아닌 도구가 많다). 시작 상태에도 있던 위반(기존 위반)은 기록만 한다(개수, 호출의 결과 파일). 줄 원문은 줄 구분자로만 나누고 앞뒤 공백·탭을 그대로 두어 수정 지시·현황판·`lp status`에 그대로 보인다(공백뿐인 줄은 뺀다).
- **새 위반이 있으면**: 회차가 `maxRounds` 미만이면 다음 회차를 열고, 수정 단계가 새 위반 줄(원문 그대로, 줄 번호 포함)을 고칠 항목으로 받는다. 그 회차도 검사 → 검증 → 중재를 거쳐 다시 관문에 온다. 회차가 상한이면 LIMIT이고 남은 새 위반은 남은 것 목록에 원문으로 보인다.
- **명령 쓰는 법**: 위반을 한 줄에 하나씩, 파일·줄 번호·규칙·메시지를 함께 찍게 한다. 도구별 출력 형식(SARIF 등)은 해석하지 않는다. 진행 표시·요약 줄도 위반 한 줄로 세므로 끄거나 거른다. 예: cppcheck MISRA 애드온 `cppcheck --addon=misra --quiet --template='{file}:{line}: {id} {message}' src`는 위반마다 `src/filter.c:21: misra-c2012-10.4 Unpermitted operand types in arithmetic conversion` 같은 한 줄을 찍는다
- **Ubuntu에서 cppcheck MISRA 애드온**: `sudo apt install cppcheck python3`(애드온 `misra.py`는 cppcheck 패키지에 들어 있고 python3로 돈다). 빌드 폴더를 쓰는 명령 예:

  ```sh
  mkdir -p .cppcheck-build && cppcheck --quiet --addon=misra --cppcheck-build-dir=.cppcheck-build --template='{file}:{line}: {id} {message}' src
  ```

  cppcheck는 `--cppcheck-build-dir` 폴더가 없으면 오류로 끝나므로 `mkdir -p`로 먼저 만든다. 호출마다 새로 생긴 `.cppcheck-build` 안의 캐시 파일과 비게 된 폴더는 끝나면 앱이 지운다(가져오기에 들어가지 않음). 진단은 stderr로 나오고 종료 코드는 위반이 있어도 0이다(판정에 쓰지 않으니 상관없다). 규칙 원문 메시지를 쓰려면 `--rule-texts=<파일>`을 넘기는 애드온 설정 JSON(`--addon=misra.json`)을 쓴다.

## 앱이 계산하는 것

모두 채택된 호출(형식 검사를 통과한 반환)과 검사 결과에서 계산한다(`src/derive.js`). 에이전트의 실시간 출력 문장은 세지 않는다.

- **조건 상태**(회차마다, 중재가 끝나면 그 회차 스냅숏으로 고정)
  - `check` 조건: 검사 통과면 `met`, 실패면 `unmet`, 아직이면 `checking`. 증거 n/1.
  - `review` 조건: 판정 셋(검사·검증1·검증2). 하나라도 `unmet`이거나 그 회차 중재가 이 조건의 차단 지적에 fix를 냈으면 `unmet`, 셋 다 `met`이면 `met`, 그 밖(아직, `unknown` 포함)은 `checking`. 증거 n/3 = 받은 판정 수.
- **지적의 일생**: 검증 → 중재 판정 → 수정 항목 → 다음 회차의 검사·검증. 지금 상태: `pending` 중재 전, `held` 보류, `recorded` 기록만, `open` 수정 대기, `checking` 확인 대기, `resolved` 해결됨, `unresolved` 해결 안 됨. 고친 지적의 상태는 다음 회차 검증 반환의 `rechecks`(그 지적을 묶은 수정 id의 항목)로만 정한다: 한 검증이라도 `unfixed`면 해결 안 됨, 아니고 `fixed`가 있으면 해결됨, 그 밖(`unknown`, 아직 반환 전, `rechecks`가 없는 이전 기록)은 확인 대기. 조건 판정이나 판정 문장은 읽지 않는다.
- **회차 요약**: 풀려던 것(1회차는 조건 전체, 그 뒤는 수정 항목), 거친 단계(호출·시간·비용), 결과(조건 변화, 새 지적·차단 수, 수정 항목 수, 끝).
- **남은 것**: 가져온 작업(DONE)은 가져오기 전 상태(가져오기 기록의 `from`: READY | LIMIT, 없는 이전 기록은 마지막 회차 결과) 기준이다 — 한도 도달에서 가져왔으면 남은 수정이 그대로 보이고 통합 준비됨이라고 하지 않는다. 통합 준비됨까지(지금 회차에서 아직 오지 않은 판정, 마지막 중재의 fix 지적, `lint`가 있으면 마지막 중재 회차의 린트 결과에서 새 위반 줄 — 그 회차가 중재의 수정 항목 때문에 린트 없이 끝났으면 앞 회차 린트 결과는 넣지 않는다)와 조건 밖으로 남는 것(보류·기록만·비차단·범위 밖 지적).

## 현황판 읽는 법

`http://127.0.0.1:4777/#/<작업 id>`. 진행 중인 작업이 있으면 2초마다, 없으면 10초마다 다시 읽는다.

- **왼쪽**: 저장소(작업 파일의 `repo`)마다 묶음 하나와 그 밑의 작업(상태·회차·작업 id·조건 충족 수). 최근 작업이 있는 저장소가 위, 묶음 안은 최근 작업이 위. 묶음 제목은 저장소 이름(겹치면 상위 폴더까지), 마우스를 올리면 저장소 경로. 정리한 작업은 묶음 맨 아래 "정리한 작업 n개" 한 줄로 접힌다(누르면 펼침).
- **요약과 원문**: 판정 근거·지적·중재 이유·수정 지시는 에이전트가 쓴 한 줄 요약(`brief`)으로 보인다. 글 끝에 ▸가 있으면 원문이 따로 있다: 마우스를 올리면 툴팁으로, 누르거나 키보드(Tab → Enter·Space)로 펼치면 그 아래에 전체가 보인다. `brief`가 없는 예전 작업은 원문 첫 줄을 60자에서 잘라 보인다. 펼친 칸은 다시 읽어도 열려 있다.
- **맨 위**: 제목과 메타 한 줄(작업 id·상태·회차 n/최대·경과·비용), 확정 목표가 있으면 `목표` 한 줄(넘치면 말줄임, 전체와 방향·하지 않을 것은 호버·누르면 펼침), **지금** 칸 — 조건 충족 수, 지금 실행 중인 역할과 경과, 그 아래 최근 활동과 "마지막 활동 n초 전"(에이전트는 도구 호출·명령 같은 최근 단계, 검사·린트 명령은 출력 마지막 1~2줄. 격리 사본·시작 상태 사본 경로는 상대 경로로, 그 밖의 사용자 홈 경로는 `~`로 — 검사·린트 호출의 로그 보기도 같다, 원문 로그는 그대로. 파이프·리다이렉트 없는 단순 셸 명령 중 `cat`·`head`·`tail`·`sed -n`·`nl`·`less`·`wc` + 파일은 읽기, `rg`·`grep`·`find`·`ls`·`git grep`은 검색으로 센다. 설명 글에 섞인 코드 펜스는 `〔코드 n줄〕`로 줄여 보인다), 지금 기다리는 것(예: "검증2가 C1·C2 판정 반환 대기"), 다음 단계, 상태별 버튼(중단 / 다시 시도 / 가져오기 patch·branch / 끝난 작업의 정리 — 확인 창에 지울 격리 사본 경로·크기와 브랜치 이름). 정리한 작업은 제목 아래에 "정리함 · 시각"과 지운 것·남긴 것(이유) 한 줄. `roles.sum`이 있는 작업은 [진행 요약](#진행-요약)이 생기면 지금 칸이 지금 하는 일(큰 글자)·사정·지금까지 한 일(최근이 위)과 "요약 HH:MM"을 보이고, 활동 줄과 마지막 메모는 "원래 기록 보기"로 접힌다(펼친 상태는 다시 읽어도 남는다). 요약 뒤의 새 활동은 "마지막 활동" 시각으로 알 수 있고, 검증 둘이 함께 돌면 칸마다 자기 요약이다. 오른쪽 완료 조건 목록에는 조건 이름 아래에 마지막 구현·수정 호출의 요약 한 줄이 흐린 글씨로 붙고, 그것이 작업 기록을 정리한 요약이며 판정이 아니라는 안내가 한 번 붙는다(판정 칸은 앱의 판정 그대로). 비용에는 요약에 쓴 금액이 `(요약 $x)`로 따로 붙는다. `lint`가 있는 작업은 **린트** 한 줄(마지막 린트 결과 "새 위반 n · 기존 위반 m · k회차" 또는 "아직 안 돎")이 더 보이고, 새 위반이 있으면 펼쳐서 줄 원문을 본다.
- **완료 조건**: 조건마다 한 줄 — 지금 상태, 증거 n/m, 지금 회차의 검사·검증1·검증2. 줄을 펼치면 조건 원문, 그 조건의 과정(시각순: 구현의 시험, 검사, 검증 판정·지적, 중재, 수정 지시)과 연결된 파일(누르면 diff).
- **통합 준비됨까지 남은 것**: 기다리는 판정과 아직 풀리지 않은 수정 항목, 린트 새 위반(줄 원문). "조건 밖으로 남는 것 n건"(보류·기록·비차단·범위 밖)은 접힌 칸.
- **지적**: 지금 손이 가는 것(중재 전·수정 대기·재확인 중·해결 안 됨)만. 전체 표(조건·위치·출처·중재 판정·지금, 목표가 있는 작업은 목표 영향: 목표를 깨뜨림·작음·목표 밖)는 "지적 전체 n건" 접힌 칸. 요약을 누르면 원문이 펼쳐지고, 번호를 누르면 상세 패널이 열린다.
- **회차**: 회차마다 한 줄(시간·거친 단계·비용). 펼치면 풀려던 것, 한 일, 중재, 단계(누르면 그 호출), 결과.
- 접힌 칸: **지금 실행 중**(실시간 출력), **기록**(호출 전체, 최근 먼저).
- **오른쪽**: 변경 파일(관련 조건·+/−, 누르면 diff). 마지막으로 구현·수정이 끝난 회차 기준이라 도는 중인 변경은 보이지 않는다. 목적·비범위·소유 경로·검사 명령·역할·한도·위치(원본·기준 커밋·격리 사본)는 "작업 정보" 접힌 칸.
- 상세 패널: 호출(위에 상태·모델·시간·비용·토큰과 반환 요약, 접힌 칸에 보낸 지시·구조화 반환 원문·출력·실행 정보. 진행 중이면 출력을 펼친 채 1초마다 끝부분을 다시 읽음), 지적의 과정(내용·이유·재현 원문은 펼치기), 파일 diff. 출력은 claude stream-json·codex JSONL 이벤트를 사람이 읽는 줄(시작·메시지·도구 호출·도구 결과·권한 거부·끝)로 바꿔 보인다.
- **우클릭 메뉴**: 누른 자리에 맞는 메뉴가 뜬다. 키보드는 메뉴 키나 Shift+F10으로 열고 화살표·Enter·Esc로 쓴다. 글자를 선택해 두었으면 맨 위에 "선택한 글자 복사". Shift+우클릭은 브라우저 기본 메뉴.
  - 저장소 묶음: 경로 복사, 끝난 작업 모두 정리(정리 안 한 DONE·ABORTED가 있을 때, 확인 창에 대상 n개).
  - 작업 줄: 열기, ID 복사, 그 작업의 상태별 동작(중단 / 다시 시도 / 가져오기 / 정리, 확인창을 거침). 본문 제목 줄도 같다(열기 빼고).
  - 본문 항목(조건·기다리는 것·남은 것·지적·회차): 펼치기·접기, 상세 열기, 연결 파일 diff, 요약·원문 복사. 기록 행은 호출 상세.
  - 변경 파일: diff 보기, 경로 복사, 전체 diff. 작업 정보의 줄은 그 값 복사(목록은 한 줄에 하나, 기준 커밋은 전체).
  - 상세 패널: 지시문·결과·지적 원문·패치 복사, 닫기.
  - 빈 곳: 새로고침.

## API

127.0.0.1에만 열린다. POST는 `x-todo-client: 1` 헤더가 있어야 한다(없으면 403, 브라우저 위조 방지이고 인증은 아님). 본문은 1MiB까지(넘으면 413).

| 요청 | 응답 |
| --- | --- |
| `GET /api/tasks` | `{tasks: [{id, title, repo, status, statusText, blocked, round, maxRounds, met, checking, unmet, total, elapsedMs, usd, sumUsd, usdUnknown, callCount, cleaned, createdAt, updatedAt, actions}]}` (`usd`: 알려진 비용 합(진행 요약 포함), `sumUsd`: 그중 진행 요약에 쓴 금액. `actions`: 그 상태에서 할 수 있는 동작 `[{op, mode?, label}]`, `headline.actions`와 같음. `cleaned`: 정리 기록 또는 `null`) |
| `POST /api/tasks` (작업 파일) | 201 `{id, status: "RUNNING"}`. 작업 파일 오류는 400 `{error, errors: [{field, message}]}` |
| `GET /api/tasks/:id` | 목록 한 줄(`phase`: 계획 단계가 있는 작업이 1회차 전이면 `"plan"`) + `plan`(계획 단계가 없으면 `null`, 있으면 `{call, result, suggestion, approvedAt, limits, fixed, goal, direction, notGoals, answers}`), `limitChanges`(다시 시도 때 올린 한도 기록 `[{at, from, to}]`), `goal`(확정 목표 `{text, direction, notGoals}` \| `null`), `task`, `origin`, `workspace`, `base`, `calls`, `conditions`(회차별 상태·판정·증거·과정·연결 파일), `findings`, `rounds`, `remaining`, `headline`(지금 남은 것·다음·동작. 진행 중 호출마다 `live[].calls[].summary`: 진행 요약 `{at, now, why, done, conditions}` \| `null`), `condNotes`(마지막 구현·수정 호출의 조건별 요약 한 줄 `{call, at, items: {조건 id: 글}}` \| `null`), `changes`, `imported`, `lint`(`lint`가 없는 작업은 `null`, 있으면 `{command, ran, round, call, new, existing, text, lines}`: 마지막 린트 결과와 새 위반 줄 원문) |
| `GET /api/tasks/:id/calls/:n` | `{call, prompt, result, raw, lines}` (`lines`: 로그 끝 64KiB) |
| `GET /api/tasks/:id/diff[?file=]` | `{files: [{path, status, add, del, conditions}], add, del, tree, file, patch, truncated}` (시작 상태 대비, 마지막으로 저장된 회차까지). 정리한 작업은 410 `{error: "정리한 작업이라 diff를 볼 수 없습니다(격리 사본을 지움)", cleaned}` |
| `POST /api/tasks/:id/approve` `{limits?: {maxRounds?, maxUsd?, callTimeoutMin?}, answers?, goal?}` | PLANNED → 202 `{id, status: "RUNNING", limits, goal}`(answers를 보냈으면 `answers`도. 확정 한도, 적지 않은 항목은 제안값. 확정 목표: 본문 goal, 생략하면 계획의 goal. answers: 계획 questions와 같은 순서·길이의 문자열 배열, 빈 문자열은 답 없음, 생략하면 모두 답 없음). 고정 항목을 바꾸려 하거나 잘못된 값, 빈 글·`null`·문자열이 아닌 goal, 길이가 다르거나 문자열이 아닌 값이 섞인 answers는 400(PLANNED 그대로), PLANNED가 아니면 409 |
| `POST /api/tasks/:id/wake` `{session, pane}` | 작업이 멈추면 알릴 에이전트의 Herdr 패인 등록 → 200 `{ok: true, session, pane, agent, status}` 또는 `{ok: false, reason, status}`(그 패인에 에이전트가 없거나 Herdr에 물어볼 수 없음). 등록한 작업의 상세에는 `wake: {to, last}`가 붙는다 |
| `POST /api/tasks/:id/abort` | RUNNING·PLANNED·BLOCKED → 200 목록 한 줄. `status`는 중단 처리 뒤의 실제 상태: BLOCKED·PLANNED는 바로 ABORTED, RUNNING은 엔진이 멈춘 뒤의 상태(보통 ABORTED, 프로세스 정리를 확인하지 못하면 BLOCKED(`reap`), 그 사이 끝났으면 그 상태) |
| `POST /api/tasks/:id/retry` `{limits?: {maxUsd?, callTimeoutMin?}}` | BLOCKED → 202 `{id, status: "RUNNING"}`(limits를 주면 올린 뒤 막힌 단계부터, 응답에 올린 뒤의 `limits`도). 지금 값보다 작거나 같은 값, 쓴 비용보다 작은 비용 한도, `maxRounds`·알 수 없는 한도는 400(BLOCKED 그대로), BLOCKED가 아니면 409 |
| `POST /api/tasks/:id/import` `{mode: "patch" \| "branch"}` | READY·LIMIT → 200 목록 한 줄 + `imported` |
| `GET /api/tasks/:id/cleanup` | 정리 미리 보기(아무것도 바꾸지 않음): DONE·ABORTED → 200 `{id, status, cleaned, remove: [{what, path?, bytes?, branch?}], keep: [{what, reason}]}` (`bytes`: 격리 사본 크기, 3초 안에 못 재면 `null`) |
| `POST /api/tasks/:id/cleanup` | 정리: DONE·ABORTED → 200 목록 한 줄(`cleaned: {at, removed, kept}`). 다시 부르면 남은 것만 다시 시도. 그 밖의 상태는 409와 이유 |

405는 `/api/tasks`에 GET·POST 밖의 메서드, 화면 경로에 GET·HEAD 밖의 메서드를 보냈을 때뿐이다. 없는 작업과, `/api/tasks/:id` 아래의 다른 메서드·경로는 404(예: `DELETE /api/tasks/T-0001`, `GET …/abort`). 잘못된 JSON·`import`의 `mode`는 400, 그 상태에서 할 수 없는 동작·가져오기 거부는 409.

## 저장 위치

```
<데이터 폴더>/
  tasks/<id>.json                 작업 상태(작업 파일, 회차, 호출 요약과 구조화 반환, 조건 스냅숏, 막힌 사유, 가져오기)
  tasks/<id>/wake.json            깨울 메인 에이전트의 Herdr 패인과 마지막 알림 (Herdr에서 맡긴 작업만)
  tasks/<id>/calls/<n>.prompt.txt 보낸 지시 (검사는 명령)
  tasks/<id>/calls/<n>.log        실시간 출력 원문 (claude stream-json · codex JSONL · 검사 출력)
  tasks/<id>/calls/<n>.json       구조화 반환 (해석 실패면 원문)
  tasks/<id>/calls/<n>.schema.json, <n>.out.txt   codex의 --output-schema 파일과 -o 마지막 메시지
  work/<id>/                      격리 사본 (git 저장소, 정리하면 지움)
  work/<id>.lint-start/           린트 관문의 시작 상태 사본 (시작 상태 린트를 돌리는 동안만)
```

작업 id는 `T-0001`부터 차례로 붙는다. 데이터 폴더가 대상 저장소 안에 있으면(`.gitignore`로 무시되는 기본 `./data`에서 serve하고 같은 저장소를 대상으로 해도) 그 경로는 원본 지문·시작 상태·격리 사본에서 뺀다.

## 원본 보호와 가져오기

- **격리 사본**: 만들 때 원본을 복제하고, 원본 작업 트리 그대로(커밋하지 않은 변경과 무시되지 않은 새 파일 포함)를 시작 상태로 채운다. 시작 상태 커밋은 격리 사본의 `refs/logpose/start`(검증이 `git diff refs/logpose/start`로 본다).
- **가져오기 `patch`**: 원본의 HEAD·브랜치·index·작업 트리가 시작 때와 같을 때만(작업이 도는 동안은 보지 않고 가져오기 직전에 비교), 시작 상태 → 마지막 회차 트리의 패치를 원본 작업 트리에 적용한다(index·HEAD 그대로). 다르거나 패치가 맞지 않으면 원본을 건드리지 않고 거부.
- **가져오기 `branch`**: 원본에 `logpose/<id>` 브랜치를 만든다. 기준 커밋 위에 (시작 때 커밋하지 않은 변경이 있었으면) 시작 상태 커밋, 그 위에 최종 결과 커밋 하나. 원본의 현재 브랜치·작업 트리·index는 그대로. 같은 이름 브랜치가 있으면 거부.
- 가져온 뒤 상태는 `DONE`. 원본에서 테스트를 다시 돌리거나 커밋하는 것은 사용자가 한다.

## 한계

- 서버는 Node 20 이상, macOS·Linux·Windows에서 돈다. Windows 서버는 실제 Windows 기기에서 아직 확인하지 않았다([Windows 로컬 서버](#windows-로컬-서버)). WSL 전용 경로, 260자 넘는 경로, 네트워크 드라이브(UNC)는 다루지 않는다.
- codex는 비용을 알려 주지 않는다. 비용 표시는 claude 호출만 더하고 codex 호출은 "미상 n건"으로 따로 보이며, `maxUsd` 한도에도 들어가지 않는다.
- 공격 대비 장치는 없다. 에이전트가 원본에 쓰는 것을 막지 않고(가져오기 직전에 시작 상태와 대조할 뿐), `owned`·`nonScope`는 지시문으로만 전한다. 에이전트는 사용자의 CLI 설정(claude의 훅·전역 CLAUDE.md·스킬, codex 설정)을 그대로 읽는다.
- 앱은 지시문에서 "앱을 다루는 logpose 스킬을 쓰지 않는다"고 알린다(실제 codex가 지시문의 "logpose"를 보고 전역 스킬을 읽은 일이 있었음).
- 작업 파일·한도는 만든 뒤 바꿀 수 없다. 한도를 바꾸려면 중단하고 새 작업을 만든다.
- 서버를 끄면 서버가 돌리던 작업은 끊기고, 다음 시작 때 BLOCKED(`restart`)가 된다. Windows는 끌 때 돌리던 호출의 프로세스 트리도 끝낸다.

## v1과의 관계

v1(의도 확인·요구 초안 승인·계획 승인, node 프로필의 케이스 단위 판정, 보호 파일·우회 표시·테스트 잠금·린트 수정, 문서 단계, 교차 검토, OS 실행 경계, 서명 기록)은 [`v1` 태그](../../tree/v1)에 그대로 있다. v2는 그 기능을 넣지 않고, task-team 코딩 흐름(구현 → 검사 → 독립 검증 2명 → 중재 → 수정)을 앱이 직접 돌리는 것에 집중한다. 설계는 [`team-plan/v2/DESIGN.md`](team-plan/v2/DESIGN.md).
