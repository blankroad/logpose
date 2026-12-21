// L9 완료 조건 1~5: 실행 중 화면 다듬기 — 셸 읽기·검색 분류, 조건 목록의 짧은 이름, 화면의 경로(상대·~), 설명과 코드 펜스가 섞인 메모, 경과 60초 올림.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../ui/render.js';
import * as V from '../src/view.js';
import { activity, activityClock, activityTracker, eventLines, sayText, shellAct, tailLog, toLines } from '../src/events.js';
import { validateTask } from '../src/taskfile.js';
import { homePath, relPath } from '../ui/paths.js';
import { makeRepo, taskFile, tmpdir } from './helpers.js';
import { rewind, richRounds, richTask, runScenario } from './v2-fixture.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(HERE, '..', 'ui', 'style.css'), 'utf8');
const app = fs.readFileSync(path.join(HERE, '..', 'ui', 'app.js'), 'utf8');
const rich = await runScenario(richRounds(), richTask);
const CHANGES = { files: [], add: 0, del: 0, tree: 't' };
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const WS = '/home/dev/.local/share/logpose/work/T-0042';
const HOME = '/home/dev';
const cl = (content, timestamp) => ({ type: 'assistant', ...(timestamp ? { timestamp } : {}), message: { content } });
const res = (id, is_error = false, t = '결과 원문') => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: t }] } });
const cx = (type, item) => ({ type, item });
const cmdStart = (id, command) => cx('item.started', { id, type: 'command_execution', command });
const cmdDone = (id, command, exit, out = '') => cx('item.completed', { id, type: 'command_execution', command, aggregated_output: out, exit_code: exit, status: exit ? 'failed' : 'completed' });
const act = (evs, opts = {}) => activity(evs.flatMap((e) => eventLines(e, { root: WS })), { root: WS, home: HOME, ...opts });

// ───────────── C1: 셸 명령의 읽기·검색 분류 ─────────────
test('L9 C1: 단순 셸 명령의 첫 단어로 읽기·검색·실행을 가른다 — 파이프·&&·;·리다이렉트·sed -i·heredoc은 실행', () => {
  const k = (c) => shellAct(c);
  // 읽기: 대상은 파일 경로
  assert.deepEqual(k('cat src/a.c'), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k("sed -n '1,80p' src/drv/uart.c"), { kind: 'read', target: 'src/drv/uart.c' });
  assert.deepEqual(k('sed -n -e 10,20p src/a.c'), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('head -n 50 include/board.h'), { kind: 'read', target: 'include/board.h' });
  assert.deepEqual(k('tail -n 20 build.log'), { kind: 'read', target: 'build.log' });
  assert.deepEqual(k('nl -ba src/a.c'), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('wc -l src/a.c src/b.c'), { kind: 'read', target: 'src/a.c src/b.c' });
  assert.deepEqual(k('less README.md'), { kind: 'read', target: 'README.md' });
  assert.deepEqual(k('/bin/cat "src/my file.c"'), { kind: 'read', target: 'src/my file.c' });
  // 검색: 대상은 명령 요약
  assert.deepEqual(k('rg -n "uart|spi" src'), { kind: 'search', target: 'rg -n "uart|spi" src' }, '따옴표 안의 |는 파이프가 아니다');
  assert.deepEqual(k('grep -rn HAL_ src'), { kind: 'search', target: 'grep -rn HAL_ src' });
  assert.deepEqual(k("find src -name '*.c'"), { kind: 'search', target: "find src -name '*.c'" });
  assert.deepEqual(k('ls'), { kind: 'search', target: 'ls' });
  assert.deepEqual(k('git grep -n uart_init'), { kind: 'search', target: 'git grep -n uart_init' });
  // 실행: 파이프·리다이렉트·&&·;·sed -i·파일 없는 읽기 명령·빌드·테스트·다른 git 명령
  for (const c of [
    'cat src/a.c | head -5',
    'cat a > b',
    'cat a >> b',
    'rg foo src 2>/dev/null',
    'cd src && cat a.c',
    'cat a.c; make',
    "sed -i 's/a/b/' src/a.c",
    "sed -ni 's/a/b/p' src/a.c",
    "sed 's/a/b/' src/a.c",
    'wc -l',
    'cat',
    'make -j8',
    'npm test',
    'git status',
    'cat $(ls)',
    'cat "unclosed',
    'cat <<EOF\nbody\nEOF',
  ]) assert.equal(k(c), null, c);
  // 셸 감싸기(bash -lc '…' · "…")는 벗기고 안쪽 명령으로
  assert.deepEqual(k("bash -lc 'sed -n 1,40p src/a.c'"), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('/bin/bash -lc "rg -n init src"'), { kind: 'search', target: 'rg -n init src' });
  assert.equal(k("bash -lc 'cat a.c | wc -l'"), null);
  assert.equal(k("bash -lc 'sed -i s/x/y/ a.c'"), null);
});

test('L9 C1: codex command 이벤트 — 셸 읽기·검색은 읽기·검색 줄과 집계, 단계 요약도 같은 기준, 실패면 결과 마지막 줄', () => {
  const read = `bash -lc 'sed -n 1,120p ${WS}/src/drv/uart.c'`;
  const find = `bash -lc 'rg -n "uart_init|spi" ${WS}/src'`;
  const missing = `bash -lc 'cat ${WS}/src/nope.c'`;
  const pipe = `bash -lc 'cat ${WS}/src/a.c | wc -l'`;
  const a = act(
    [
      cmdStart('c1', read),
      cmdDone('c1', read, 0, 'void uart_init(void) {}'),
      cmdStart('c2', find),
      cmdDone('c2', find, 0, 'src/drv/uart.c:3'),
      cmdStart('c3', missing),
      cmdDone('c3', missing, 1, `cat: ${WS}/src/nope.c: No such file or directory`),
      cmdStart('c4', pipe),
      cmdDone('c4', pipe, 0, '12'),
    ],
  );
  assert.deepEqual(
    a.feed.map((x) => [x.kind, x.target, x.state, x.fail ?? null]),
    [
      ['read', 'src/drv/uart.c', 'ok', null],
      ['search', 'rg -n "uart_init|spi" src', 'ok', null],
      ['read', 'src/nope.c', 'fail', 'cat: src/nope.c: No such file or directory'],
      ['run', 'cat src/a.c | wc -l', 'ok', null],
    ],
  );
  assert.deepEqual(a.counts, { read: 2, search: 1, edit: 0, run: 1 });
  assert.doesNotMatch(JSON.stringify(a.feed), /uart_init\(void\)|src\/drv\/uart\.c:3/, '성공한 결과 원문은 싣지 않는다');
  // 위쪽 단계 요약: 읽기·검색은 '… 읽음'·'… 찾음', 실패는 빨강, 실행 명령의 마지막 결과가 앞선다
  assert.deepEqual(
    a.steps.map((x) => [x.text, x.tone]),
    [
      ['rg -n "uart_init|spi" src 찾음', 'none'],
      ['src/nope.c 읽기 실패 · 종료 코드 1', 'bad'],
      ['cat src/a.c | wc -l 끝 · 종료 코드 0', 'ok'],
    ],
  );
  // 지금 칸: 종류 글자가 읽기·검색, 실패한 읽기 아래 ✗ 결과 마지막 줄
  const d = V.taskDetail(rewind(rich.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }), { changes: CHANGES });
  d.headline.live[0].calls[0].activity = { idleMs: 1000, ...a };
  const n = R.nowBox(d);
  const rows = [...n.matchAll(/<div class="(ln [^"]+|res bad)"[^>]*>([\s\S]*?)<\/div>/g)].map((m) => [m[1], text(m[2])]);
  assert.deepEqual(rows, [
    ['ln k-read', '읽기 src/drv/uart.c'],
    ['ln k-search', '검색 rg -n "uart_init|spi" src'],
    ['ln k-read', '읽기 src/nope.c'],
    ['res bad', '✗ cat: src/nope.c: No such file or directory'],
    ['ln k-run', '실행 cat src/a.c | wc -l'],
  ]);
  assert.match(text(n), /읽기 2 · 검색 1 · 수정 0 · 실행 1/);
});

test('L9 C1: claude Bash 도구 — 읽기 실패도 결과 마지막 줄, 실행 중 읽기·검색은 실행 커서가 아니다, 결과만 온 codex 명령도 같은 분류', () => {
  const a = act([
    cl([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: `head -n 40 ${WS}/include/board.h` } }], '2026-12-22T01:00:00.000Z'),
    res('b1', true, 'head: cannot open\nhead: include/board.h: No such file'),
    cl([{ type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'grep -rn "HAL_Init" src' } }], '2026-12-22T01:00:01.000Z'),
  ]);
  assert.deepEqual(
    a.feed.map((x) => [x.kind, x.target, x.state, x.fail ?? null]),
    [
      ['read', 'include/board.h', 'fail', 'head: include/board.h: No such file'],
      ['search', 'grep -rn "HAL_Init" src', 'run', null],
    ],
  );
  assert.deepEqual(a.counts, { read: 1, search: 1, edit: 0, run: 0 });
  const html = R.nowBox((() => {
    const d = V.taskDetail(rewind(rich.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }), { changes: CHANGES });
    d.headline.live[0].calls[0].activity = { idleMs: 1000, ...a };
    return d;
  })());
  assert.doesNotMatch(html, /k-search cur/, '실행 중 커서는 실행 줄에만');
  // id 없는 결과(codex 완료만): 같은 분류의 줄로 이어 붙는다
  const b = act([cx('item.started', { type: 'command_execution', command: 'ls src' }), cx('item.completed', { type: 'command_execution', command: 'ls src', exit_code: 2, aggregated_output: 'ls: src: No such file' })]);
  assert.deepEqual(b.feed.map((x) => [x.kind, x.target, x.state, x.fail ?? null]), [['search', 'ls src', 'fail', 'ls: src: No such file']]);
  assert.deepEqual(b.counts, { read: 0, search: 1, edit: 0, run: 0 });
  assert.deepEqual(b.steps.map((x) => [x.text, x.tone]), [['ls src 찾기 실패 · 종료 코드 2', 'bad']]);
});

// ───────────── C2: 조건 목록의 짧은 이름 ─────────────
test('L9 C2: 작업 파일 조건의 선택 필드 name — 30자 이내 문자열, 없으면 필드 없음, 상세 조건 행에 실린다', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const raw = taskFile(repo);
  raw.conditions[0].name = '잠금 응답';
  const ok = validateTask(raw);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.task.conditions[0].name, '잠금 응답');
  assert.ok(!('name' in ok.task.conditions[1]), 'name이 없으면 필드도 없다');
  for (const bad of ['가'.repeat(31), '', '   ', 7]) {
    const r = validateTask({ ...raw, conditions: [{ ...raw.conditions[0], name: bad }, ...raw.conditions.slice(1)] });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(r.errors.find((e) => e.field === 'conditions[0].name').message, /30자 이내/);
  }
  assert.equal(validateTask({ ...raw, conditions: [{ ...raw.conditions[0], name: '가'.repeat(30) }, ...raw.conditions.slice(1)] }).ok, true, '30자는 된다');
  // 상세의 조건 행
  const st = structuredClone(rich.st);
  st.task.conditions[1].name = '성공하면 초기화';
  const rows = V.taskDetail(st, { changes: CHANGES }).conditions;
  assert.equal(rows[1].name, '성공하면 초기화');
  assert.equal(rows[0].name, null);
  // README·SKILL 작업 파일 예시에 name
  const readme = fs.readFileSync(path.join(HERE, '..', 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(HERE, '..', 'skills', 'logpose', 'SKILL.md'), 'utf8');
  assert.match(readme, /\{ "id": "C1", "name": "[^"]+", "text":/);
  assert.match(readme, /\| `conditions` \|[^\n]*선택 `name`: 30자 이내/);
  assert.match(skill, /\{ "id": "C1", "name": "[^"]+", "text":/);
});

test('L9 C2: 조건 이름 — name 있음 · 짧은 머리(:·(·마침표 앞) · 짧은 문장 · 긴 문장(두 줄 말줄임), 전체는 호버와 펼침, 상태는 오른쪽', () => {
  const long = '같은 계정으로 5회 연속 실패한 뒤의 6번째 시도는 비밀번호가 맞아도 잠금 응답을 돌려주고, 응답에 남은 잠금 시간을 초 단위로 담는다';
  assert.deepEqual(R.condName({ name: '잠금 응답', text: long }), { text: '잠금 응답', short: true });
  assert.deepEqual(R.condName({ text: '화면에 이 기기의 절대 경로가 덜 나온다: 검사·린트 셸 칸의 출력 줄과 …' }), { text: '화면에 이 기기의 절대 경로가 덜 나온다', short: true });
  assert.deepEqual(R.condName({ text: '경과 시간 올림 (반올림 뒤 60초를 내보이지 않는다)' }), { text: '경과 시간 올림', short: true });
  assert.deepEqual(R.condName({ text: '셸 읽기 분류. 명령 요약의 첫 단어 기준으로 README.md 같은 파일 이름의 점은 끊지 않는다' }), { text: '셸 읽기 분류', short: true });
  assert.deepEqual(R.condName({ text: '`npm test`가 통과한다' }), { text: '`npm test`가 통과한다', short: true });
  assert.deepEqual(R.condName({ text: 'README.md와 SKILL.md의 예시 파일 이름은 그대로 두고 설명을 바꾼다' }), { text: 'README.md와 SKILL.md의 예시 파일 이름은 그대로 두고 설명을 바꾼다', short: false }, '파일 이름의 점은 마침표가 아니다');
  assert.deepEqual(R.condName({ text: `${long}: 꼬리` }), { text: `${long}: 꼬리`, short: false }, '머리가 30자를 넘으면 문장 전체');

  const st = structuredClone(rich.st);
  st.task.conditions[0].name = '잠금 응답';
  st.task.conditions[2].text = '셸 출력 경로: 격리 사본 경로를 상대 경로로 바꾸고 홈은 ~로 보인다';
  st.task.conditions[1].text = long;
  const d = V.taskDetail(rewind(st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }), { changes: CHANGES });
  const a = R.aside(d);
  const li = (id) => a.match(new RegExp(`<li><span class="id">${id}</span>([\\s\\S]*?)</li>`))[1];
  // name: 한 줄 이름, 전체 문장은 호버(title)와 누르면 펼침, 상태는 줄 오른쪽
  assert.match(li('C1'), /^<details class="cx" data-key="cname:C1"><summary class="tx" title="[^"]+">잠금 응답<\/summary><div class="full">같은 계정으로[^<]+<\/div><\/details><span class="v [a-z]+">[^<]+<\/span>$/);
  // 긴 문장: 두 줄 말줄임(펼치면 풀림)
  assert.match(li('C2'), new RegExp(`^<details class="cx" data-key="cname:C2"><summary class="tx two" title="${long}">${long}</summary></details><span class="v `));
  // 짧은 머리
  assert.match(li('C3'), /^<details class="cx" data-key="cname:C3"><summary class="tx" title="셸 출력 경로: [^"]+">셸 출력 경로<\/summary><div class="full">셸 출력 경로: 격리 사본/);
  assert.match(li('C3'), /<span class="v run">고치는 중<\/span>$/, '상태 표시는 그대로 오른쪽');
  // 짧은 문장 그대로: 한 줄, 펼침 본문 없이 누르면 이름 줄이 줄바꿈으로 다 보인다
  assert.match(li('C4'), /^<details class="cx" data-key="cname:C4"><summary class="tx" title="기존 시험이 모두 통과한다">기존 시험이 모두 통과한다<\/summary><\/details><span class="v /);
  // 펼친 상태는 다시 그려도 유지
  assert.match(R.aside(d, { open: new Set(['cname:C2']) }), /<details class="cx" data-key="cname:C2" open>/);
  assert.match(css, /ul\.clist \.cx > summary\.two\s*\{[^}]*-webkit-line-clamp:\s*2/);
  assert.match(css, /ul\.clist \.cx\[open\] > summary\.two\s*\{[^}]*-webkit-line-clamp:\s*unset/);
});

// ───────────── C3: 경로 — 격리 사본은 상대 경로, 홈은 ~ (화면 표시만) ─────────────
test('L9 C3: 홈 경로는 ~ — 완전한 접두만, 격리 사본은 먼저 상대 경로로', () => {
  assert.equal(homePath('/home/dev/proj/a.c /home/dev /home/devx/a.c x/home/dev/a', HOME), '~/proj/a.c ~ /home/devx/a.c x/home/dev/a');
  assert.equal(homePath('-I/home/dev/inc', HOME), '-I~/inc');
  assert.equal(homePath('/home/dev/a', ''), '/home/dev/a', '홈을 모르면 그대로');
  assert.equal(relPath(`${WS}/src/a.c`, WS), 'src/a.c');
  // 에이전트 활동 줄·메모: 사본 → 상대, 그 밖의 홈 → ~
  const a = act([
    cl([{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${HOME}/vendor/sdk/hal.h` } }]),
    cl([{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: `${WS}/src/a.c` } }]),
    cl([{ type: 'text', text: `SDK 헤더 ${HOME}/vendor/sdk/hal.h 를 보고 ${WS}/src/a.c 를 고친다` }], '2026-12-22T01:00:00.000Z'),
  ]);
  assert.deepEqual(a.feed.map((x) => x.target), ['~/vendor/sdk/hal.h', 'src/a.c', 'SDK 헤더 ~/vendor/sdk/hal.h 를 보고 src/a.c 를 고친다']);
  assert.equal(a.memo.text, `SDK 헤더 ~/vendor/sdk/hal.h 를 보고 ${WS.replace(HOME, '~')}/src/a.c 를 고친다`, '메모는 원문에 홈만 ~');
  assert.doesNotMatch(JSON.stringify({ ...a, memo: null }), /\/home\/dev/);
});

test('L9 C3: 검사·린트 셸 칸의 출력 줄과 셸 로그 보기 — 사본 경로는 상대, 홈은 ~, 원문 로그 파일과 API 줄은 그대로', () => {
  const dir = tmpdir();
  const f = path.join(dir, 'check.log');
  const raw = `${WS}/src/drv/uart.c:12: error: x\ncc -I${HOME}/vendor/sdk/include -c ${WS}/src/a.c\n`;
  fs.writeFileSync(f, raw);
  // 셸 칸(서버가 이어 읽는 활동): 출력 마지막 2줄
  const live = activityClock().read('k', f, 1000, { root: WS, home: HOME, shell: true }).activity;
  assert.deepEqual(live.steps.map((x) => x.text), ['src/drv/uart.c:12: error: x', 'cc -I~/vendor/sdk/include -c src/a.c']);
  // 셸 로그 보기: 호출 상세 줄(API, 원문)을 화면이 다듬는다
  const lines = tailLog(f);
  assert.deepEqual(lines.map((l) => l.text), raw.trim().split('\n'), 'API 줄은 원문 그대로');
  const st = rewind(rich.st, { running: ['check'], drop: ['rev1', 'rev2', 'med'] });
  st.workspace = WS;
  const d = V.taskDetail(st, { changes: CHANGES, home: HOME });
  assert.equal(d.home, HOME);
  const call = d.calls.find((c) => c.status === 'running');
  assert.equal(call.kind, 'shell');
  assert.equal(call.root, WS);
  const fold = R.runningFold(d, { logs: { [call.n]: lines }, open: new Set(['running']) });
  assert.match(fold, /src\/drv\/uart\.c:12: error: x/);
  assert.match(fold, /cc -I~\/vendor\/sdk\/include -c src\/a\.c/);
  assert.doesNotMatch(fold.replace(/data-value="[^"]*"/g, ''), /\/home\/dev/);
  // 호출 패널의 출력 칸도 같다 (셸 호출만, 시작 상태 린트는 그 사본 기준)
  const cd = { call: { ...V.callSummary(st, st.calls.find((c) => c.n === call.n), { home: HOME }) }, prompt: '', result: null, raw: null, lines };
  assert.equal(cd.call.home, HOME);
  const panel = R.callPanel(cd);
  assert.match(panel, /cc -I~\/vendor\/sdk\/include -c src\/a\.c/);
  assert.doesNotMatch(panel, /\/home\/dev/);
  assert.equal(R.callLogLines(cd), R.logLines(lines, { root: WS, home: HOME }));
  assert.deepEqual(R.logPaths({ kind: 'shell', role: 'lintStart', root: `${WS}.lint-start` }, HOME), { root: `${WS}.lint-start`, home: HOME });
  assert.match(app, /R\.callLogLines\(cd\)/, '호출 패널을 이어 갱신할 때도 같은 다듬기');
  // 에이전트 호출 로그는 원문 그대로
  assert.equal(R.logPaths({ kind: 'claude', root: WS }, HOME), null);
  assert.match(R.logLines(lines, null), new RegExp(`${WS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/src/a\\.c`));
  // 원문 로그 파일은 바뀌지 않는다
  assert.equal(fs.readFileSync(f, 'utf8'), raw);
});

// ───────────── C4: 설명 글과 코드 펜스가 섞인 메시지 ─────────────
test('L9 C4: 설명 + ```json 펜스는 보이고(펜스는 〔코드 n줄〕), 펜스만·JSON 시작은 숨김, 구조화된 최종 반환도 숨김', () => {
  const json = '{\n  "verdict": "pass",\n  "findings": []\n}';
  const mixed = `검증 결과를 정리했다. 아래는 판정 요약이다.\n\`\`\`json\n${json}\n\`\`\`\n남은 지적은 없다.`;
  assert.equal(sayText(mixed), '검증 결과를 정리했다. 아래는 판정 요약이다.\n〔코드 4줄〕\n남은 지적은 없다.');
  assert.equal(sayText(`\`\`\`json\n${json}\n\`\`\``), null, '펜스로 시작');
  assert.equal(sayText(`  \n\`\`\`\n${json}\n\`\`\`\n`), null, '앞 공백 뒤 펜스');
  assert.equal(sayText(json), null, 'JSON 시작');
  assert.equal(sayText('[1, 2]'), null);
  assert.equal(sayText('고친다:\n```c\nint x;\n'), '고친다:\n〔코드 1줄〕', '닫히지 않은 펜스는 끝까지');
  assert.equal(sayText('평범한 진행 메시지'), '평범한 진행 메시지');

  const at = (s) => `2026-12-22T02:00:0${s}.000Z`;
  const claude = act([
    cl([{ type: 'text', text: '먼저 본다' }], at(0)),
    cl([{ type: 'text', text: mixed }], at(1)),
    cl([{ type: 'text', text: `\`\`\`json\n${json}\n\`\`\`` }], at(2)),
    cl([{ type: 'text', text: json }], at(3)),
    cl([{ type: 'tool_use', id: 's1', name: 'StructuredOutput', input: { verdict: 'pass' } }], at(4)),
  ]);
  assert.deepEqual(claude.memo, { t: at(1), text: '검증 결과를 정리했다. 아래는 판정 요약이다.\n〔코드 4줄〕\n남은 지적은 없다.' });
  assert.deepEqual(claude.feed.map((x) => [x.kind, x.target]), [['memo', '먼저 본다'], ['memo', '검증 결과를 정리했다. 아래는 판정 요약이다. 〔코드 4줄〕 남은 지적은 없다.']]);
  assert.equal(claude.lastAt, at(1), '숨긴 반환은 활동 시각을 바꾸지 않는다');
  assert.equal(claude.steps.at(-1).text, '검증 결과를 정리했다. 아래는 판정 요약이다. 〔코드 4줄〕 남은 지적은 없다.');
  assert.doesNotMatch(JSON.stringify(claude), /verdict/);
  // codex agent_message: 섞인 것은 보이고, 마지막 반환(-o 반환과 같은 JSON)은 숨김
  const codex = act([
    cx('item.completed', { id: 'm1', type: 'agent_message', text: mixed }),
    cx('item.completed', { id: 'm2', type: 'agent_message', text: json }),
  ]);
  assert.equal(codex.memo.text, '검증 결과를 정리했다. 아래는 판정 요약이다.\n〔코드 4줄〕\n남은 지적은 없다.');
  assert.equal(codex.feed.length, 1);
  // 지금 칸: 메모 한 줄
  const d = V.taskDetail(rewind(rich.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }), { changes: CHANGES });
  d.headline.live[0].calls[0].activity = { idleMs: 1000, ...claude };
  assert.match(R.nowBox(d), /“검증 결과를 정리했다\. 아래는 판정 요약이다\. 〔코드 4줄〕 남은 지적은 없다\.”/);
});

// ───────────── C5: 경과 60초 올림 ─────────────
const LP = path.join(HERE, '..', 'skills', 'logpose', 'scripts', 'lp.mjs');
function lp(port, ...argv) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [LP, '--port', String(port), ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (x) => (out += x));
    p.stderr.on('data', (x) => (err += x));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('L9 C5: lp status 경과는 초로 반올림한 뒤 분·초로 — 59m60s·60s가 없다 (59.6분, 59분 59.6초, 59.6초)', async (t) => {
  const row = (id, elapsedMs) => ({ id, title: id, statusText: '진행 중', round: 1, maxRounds: 3, met: 0, total: 1, usd: 0, usdUnknown: 0, elapsedMs });
  const tasks = [row('T-0001', 59.6 * 60_000), row('T-0002', 3_599_600), row('T-0003', 59_600), row('T-0004', 125_400), row('T-0005', 59_400)];
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ tasks }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const r = await lp(srv.address().port, 'status');
  assert.equal(r.code, 0, r.err);
  const cell = (id) => r.out.split('\n').find((l) => l.startsWith(id)).split(/\s{2,}/)[5];
  assert.equal(cell('T-0001'), '59m36s', '59.6분');
  assert.equal(cell('T-0002'), '60m0s', '59분 59.6초');
  assert.equal(cell('T-0003'), '1m0s', '59.6초');
  assert.equal(cell('T-0004'), '2m5s');
  assert.equal(cell('T-0005'), '59s');
  assert.doesNotMatch(r.out, /\b60s\b|m60s/);
});

test('L9 C5: 화면의 같은 종류 표시도 60을 내보이지 않는다 — 머리 경과(dur), 한국어 단위(koDur), 늘어나는 경과(since·mss)', () => {
  assert.equal(R.dur(59_960), '1m0s', '60.0s가 아니라');
  assert.equal(R.dur(59_940), '59.9s');
  assert.equal(R.dur(3_599_600), '59m59s');
  assert.equal(R.koDur(3_599_600), '1시간', '60분이 아니라');
  assert.equal(R.koDur(59.6 * 60_000), '1시간', '59.6분 → 반올림 60분 → 1시간');
  assert.equal(R.koDur(59.4 * 60_000), '59분');
  assert.equal(R.koDur(59_600), '1분', '59.6초 → 60초 → 1분');
  assert.equal(R.koDur(3_599_600, { exact: true }), '1시간');
  assert.equal(R.koDur(59.6 * 60_000, { exact: true }), '59분 36초');
  assert.equal(R.since(3_599_999), '59m59s');
  assert.equal(R.mss(3_599_999), '59:59');
  for (let ms = 0; ms < 2 * 3_600_000; ms += 997) {
    assert.doesNotMatch(`${R.dur(ms)} ${R.since(ms)} ${R.mss(ms)}`, /(?:^|[^\d.])60(?:\.0)?s|m60s|h60m|:60/, String(ms));
    assert.doesNotMatch(R.koDur(ms) + R.koDur(ms, { exact: true }), /60분|60초/, String(ms));
  }
});

// ───────────── 수정 1차 (F1~F5) ─────────────

test('L9 F1: 따옴표 없는 단일 명령 래퍼(/bin/zsh -lc ls), head·tail 분리형 장형 값 옵션, 표준 입력 -·빈 인자, -- 뒤 파일, 복합 명령 경계', () => {
  const k = (c) => shellAct(c);
  // 따옴표 없는 래퍼
  assert.deepEqual(k('/bin/zsh -lc ls'), { kind: 'search', target: 'ls' });
  assert.deepEqual(k('bash -c pwd'), null);
  assert.deepEqual(k('/bin/bash -lc rg'), { kind: 'search', target: 'rg' });
  for (const c of ['/bin/zsh -lc ls | wc -l', '/bin/zsh -lc ls && make', '/bin/zsh -lc ls;make', '/bin/zsh -lc ls > out', '/bin/zsh -lc ls extra']) assert.equal(k(c), null, c);
  // head·tail: 분리형 장형 값 옵션과 붙은 값
  assert.deepEqual(k('head --lines 3 README.md'), { kind: 'read', target: 'README.md' });
  assert.deepEqual(k('head --bytes 100 a.bin'), { kind: 'read', target: 'a.bin' });
  assert.deepEqual(k('head --lines=3 README.md'), { kind: 'read', target: 'README.md' });
  assert.deepEqual(k('head -n3 README.md'), { kind: 'read', target: 'README.md' });
  assert.deepEqual(k('tail --lines 20 -s 1 build.log'), { kind: 'read', target: 'build.log' });
  assert.deepEqual(k('tail --sleep-interval 2 --pid 42 build.log'), { kind: 'read', target: 'build.log' });
  assert.deepEqual(k("sed -n --expression '1,5p' src/a.c"), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('sed -n -l 80 1,5l src/a.c'), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('sed -n --line-length 80 1,5l src/a.c'), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('nl --body-numbering a --number-width 4 src/a.c'), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('nl -l 2 src/a.c'), { kind: 'read', target: 'src/a.c' });
  assert.deepEqual(k('wc -l --files0-from list.txt'), null, '파일 목록을 다른 파일에서 받으면 파일 인자가 없다');
  // 표준 입력·빈 인자는 파일이 아니다
  assert.equal(k('cat -'), null);
  assert.equal(k("cat ''"), null);
  assert.equal(k('cat - ""'), null);
  assert.equal(k('head --lines 3'), null, '값만 있고 파일이 없다');
  assert.deepEqual(k('cat - a.c'), { kind: 'read', target: 'a.c' });
  // -- 뒤의 -로 시작하는 낱말은 파일
  assert.deepEqual(k('cat -- -weird.c'), { kind: 'read', target: '-weird.c' });
  assert.deepEqual(k('head -n 5 -- --lines'), { kind: 'read', target: '--lines' });
  assert.equal(k('cat -- -'), null, '-- 뒤에도 단독 -는 표준 입력');
  assert.deepEqual(k("sed -n -- '1p' -x.c"), { kind: 'read', target: '-x.c' });
});

test('L9 F1: 실제 codex fixture — /bin/zsh -lc ls는 검색, 셸 읽기·실행과 함께 집계와 단계 요약', () => {
  // 익명화 자리표시(<home>·<repo>)를 실제 경로 모양으로 되돌린다 (자리표시의 <·>는 리다이렉트 기호로 읽힌다)
  const raw = fs.readFileSync(path.join(HERE, 'fixtures', 'codex-exec.jsonl'), 'utf8').replaceAll('<home>', HOME).replaceAll('<repo>', WS);
  const a = activity(toLines(raw, { root: WS }), { root: WS, home: HOME });
  assert.deepEqual(
    a.feed.filter((x) => x.kind !== 'memo').map((x) => [x.kind, x.target, x.state]),
    [
      ['read', '~/.codex/skills/logpose/SKILL.md', 'ok'],
      ['search', 'ls', 'ok'],
      ['run', 'git add -A', 'ok'],
      ['read', 'add.js', 'ok'],
    ],
  );
  assert.deepEqual(a.counts, { read: 2, search: 1, edit: 0, run: 1 });
  const texts = a.steps.map((x) => x.text);
  assert.ok(texts.includes('git add -A 끝 · 종료 코드 0'), texts.join(' / '));
  assert.ok(texts.includes('add.js 읽음'), texts.join(' / '));
  assert.ok(!texts.some((t) => /ls (?:실행|끝)/.test(t)), 'ls는 실행이 아니다');
  // 단계를 더 보이면: 검색 단계는 실행이 아니라 '찾음'
  const b = activity(toLines(raw, { root: WS }), { root: WS, home: HOME, max: 6 });
  assert.ok(b.steps.some((x) => x.text === 'ls 찾음' && x.tone === 'none'), b.steps.map((x) => x.text).join(' / '));
});

test('L9 F2: 진행 중인 셸 읽기는 단계 정리 한도를 넘겨도 호출 id로 실패 결과를 받는다 — 단계·활동 줄·집계', () => {
  const tr = activityTracker({ root: WS, home: HOME });
  const feed = (ev) => tr.push(eventLines(ev, { root: WS }), '2026-12-22T03:00:00.000Z');
  feed(cl([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: `sed -n 1,40p ${WS}/src/a.c` } }]));
  for (let i = 0; i < 80; i++) feed(cl([{ type: 'tool_use', id: `e${i}`, name: 'Edit', input: { file_path: `${WS}/src/f${i}.c` } }]));
  feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'sed: can\'t read src/a.c: No such file or directory' }] } });
  const v = tr.view();
  assert.ok(v.steps.some((x) => x.text === 'src/a.c 읽기 실패' && x.tone === 'bad'), v.steps.map((x) => x.text).join(' / '));
  const row = v.feed.find((x) => x.kind === 'read');
  assert.deepEqual(row && [row.target, row.state, row.fail], ['src/a.c', 'fail', "sed: can't read src/a.c: No such file or directory"]);
  assert.deepEqual(v.counts, { read: 1, search: 0, edit: 80, run: 0 });
  // 같은 결과를 다시 받아도 집계·줄이 늘지 않는다
  feed({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'x' }] } });
  assert.deepEqual(tr.view().counts, v.counts);
  assert.equal(tr.view().feed.filter((x) => x.kind === 'read').length, 1);
});

test('L9 F3: 이름과 문장이 같은 조건도 누르면 펼친다 — 이름 없는 짧은 문장, 명시 이름이 문장과 같은 경우', () => {
  const st = structuredClone(rich.st);
  st.task.conditions[0].name = st.task.conditions[0].text.slice(0, 30);
  st.task.conditions[0].text = st.task.conditions[0].name;
  const d = V.taskDetail(rewind(st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }), { changes: CHANGES });
  const a = R.aside(d);
  const li = (id) => a.match(new RegExp(`<li><span class="id">${id}</span>([\\s\\S]*?)</li>`))[1];
  const t1 = R.esc(st.task.conditions[0].text);
  assert.match(li('C1'), new RegExp(`^<details class="cx" data-key="cname:C1"><summary class="tx" title="${t1}">${t1}</summary></details><span class="v `));
  assert.match(li('C4'), /^<details class="cx" data-key="cname:C4"><summary class="tx" title="기존 시험이 모두 통과한다">기존 시험이 모두 통과한다<\/summary><\/details><span class="v [a-z]+">[^<]+<\/span>$/);
  assert.match(R.aside(d, { open: new Set(['cname:C4']) }), /<details class="cx" data-key="cname:C4" open>/);
  assert.match(css, /ul\.clist \.cx\[open\] > summary\s*\{[^}]*white-space:\s*normal/);
});

test('L9 F4: 검색 패턴의 홈 경로도 ~ — 활동 줄과 단계 요약, 따옴표·검색 디렉터리 그대로, 원문 줄은 그대로', () => {
  const evs = [
    cl([{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: `${HOME}/vendor/sdk`, path: `${HOME}/vendor` } }]),
    cl([{ type: 'tool_use', id: 'g2', name: 'Glob', input: { pattern: `${HOME}/vendor/**/*.h`, path: `${HOME}/vendor` } }]),
  ];
  const a = act(evs);
  assert.deepEqual(a.feed.map((x) => [x.kind, x.target]), [['search', '"~/vendor/sdk" ~/vendor'], ['search', '~/vendor/**/*.h ~/vendor']]);
  assert.deepEqual(a.steps.map((x) => x.text), ['"~/vendor/sdk" 찾음 (~/vendor)', '~/vendor/**/*.h 찾음 (~/vendor)']);
  assert.doesNotMatch(JSON.stringify(a), /\/home\/dev/);
  assert.match(eventLines(evs[0])[0].text, /\/home\/dev\/vendor\/sdk/, '원문 줄은 그대로');
});

test('L9 F5: 펜스를 먼저 접고 나서 줄인다 — 4,000자 넘는 JSON 블록·네 백틱 블록 뒤 설명이 남고, 숨김은 원문 요약으로 바뀌지 않는다', () => {
  const big = `{\n${Array.from({ length: 300 }, (_, i) => `  "k${i}": "${'v'.repeat(20)}",`).join('\n')}\n  "end": 1\n}`;
  assert.ok(big.length > 4000);
  const msg = `판정을 정리했다.\n\`\`\`json\n${big}\n\`\`\`\n남은 지적은 없다.`;
  const n = big.split('\n').length;
  const want = `판정을 정리했다.\n〔코드 ${n}줄〕\n남은 지적은 없다.`;
  assert.equal(sayText(msg), want);
  const quad = '바꾼 예시:\n````md\n```js\nx()\n```\n````\n이렇게 둔다.';
  assert.equal(sayText(quad), '바꾼 예시:\n〔코드 3줄〕\n이렇게 둔다.', '닫는 펜스는 여는 펜스의 백틱 수 이상');
  assert.equal(sayText('보자:\n```\na\n``` 뒤 글\nb\n```\n끝'), '보자:\n〔코드 3줄〕\n끝', '뒤에 글이 있는 ```는 닫는 펜스가 아니다');
  assert.equal(sayText('보자:\n```\na\n`````\n끝'), '보자:\n〔코드 1줄〕\n끝', '더 긴 닫는 펜스');
  for (const [name, ev] of [
    ['claude', cl([{ type: 'text', text: msg }], '2026-12-22T04:00:00.000Z')],
    ['codex', cx('item.completed', { id: 'm1', type: 'agent_message', text: msg })],
  ]) {
    const a = act([ev]);
    assert.equal(a.memo?.text, want, name);
    assert.deepEqual(a.feed.map((x) => [x.kind, x.target]), [['memo', want.replace(/\s+/g, ' ')]], name);
    assert.equal(a.steps.at(-1).text, cutText(want, 70), name);
    const q = act([name === 'claude' ? cl([{ type: 'text', text: quad }]) : cx('item.completed', { id: 'm2', type: 'agent_message', text: quad })]);
    assert.equal(q.memo?.text, '바꾼 예시:\n〔코드 3줄〕\n이렇게 둔다.', name);
  }
  // 숨긴 반환(4,000자 넘는 JSON 시작)은 원문 요약으로 대신 보이지 않는다
  for (const ev of [cl([{ type: 'text', text: big }]), cx('item.completed', { id: 'm3', type: 'agent_message', text: big }), cl([{ type: 'text', text: `\`\`\`json\n${big}\n\`\`\`` }])]) {
    const a = act([ev]);
    assert.deepEqual([a.feed, a.memo, a.steps, a.started], [[], null, [], false]);
  }
  // 원문 줄(상세)은 그대로
  assert.match(eventLines(cl([{ type: 'text', text: msg }]))[0].text, /^판정을 정리했다\. ```json \{/);
});
const cutText = (s, max) => {
  const cs = [...s.replace(/\s+/g, ' ').trim()];
  return cs.length > max ? `${cs.slice(0, max - 1).join('')}…` : cs.join('');
};

// ───────────── 수정 2차 (F6~F9) ─────────────
test('L9 F6: 인용 래퍼 뒤에 리다이렉트·파이프가 붙으면 실행 — codex 시작·완료 이벤트의 집계와 단계 요약', () => {
  const k = (c) => shellAct(c);
  assert.equal(k("bash -lc 'ls src' >'out'"), null);
  assert.equal(k("bash -lc 'ls src' | 'wc'"), null);
  assert.equal(k('bash -lc "ls src" >"out"'), null);
  // 지원 중인 정상 래퍼는 그대로
  assert.deepEqual(k("bash -lc 'ls src'"), { kind: 'search', target: 'ls src' });
  assert.deepEqual(k("bash -lc 'ls src'  "), { kind: 'search', target: 'ls src' });
  assert.deepEqual(k('/bin/bash -lc "rg -n \'a b\' src"'), { kind: 'search', target: "rg -n 'a b' src" });
  assert.deepEqual(k('/bin/zsh -lc ls'), { kind: 'search', target: 'ls' });
  for (const command of ["bash -lc 'ls src' >'out'", "bash -lc 'ls src' | 'wc'"]) {
    const a = act([cmdStart('w1', command), cmdDone('w1', command, 0, 'a.c')]);
    assert.deepEqual(a.counts, { read: 0, search: 0, edit: 0, run: 1 }, command);
    assert.deepEqual(a.feed.map((x) => x.kind), ['run'], command);
    assert.match(a.steps.at(-1).text, / 끝 · 종료 코드 0$/, command);
    assert.equal(a.steps.at(-1).tone, 'ok', command);
  }
});

test('L9 F7: 읽기 명령의 묶음 옵션과 시작 명령 — sed -ne1p, tail -fn 20, less +G는 파일만 대상', () => {
  const k = (c) => shellAct(c);
  assert.deepEqual(k('sed -ne1p README.md'), { kind: 'read', target: 'README.md' });
  assert.deepEqual(k('tail -fn 20 build.log'), { kind: 'read', target: 'build.log' });
  assert.deepEqual(k('less +G a.c'), { kind: 'read', target: 'a.c' });
  // 값이 시작되면 그 뒤 글자는 옵션이 아니다 (스크립트 안의 i는 제자리 고침이 아니다)
  assert.deepEqual(k('sed -nes/a/i/p a.c'), { kind: 'read', target: 'a.c' });
  assert.deepEqual(k("sed -ne '1p' a.c"), { kind: 'read', target: 'a.c' });
  // 실제 제자리 고침은 실행
  for (const c of ['sed -ni 1p a.c', 'sed -nie1p a.c', 'sed -i.bak -n 1p a.c', 'sed --in-place -n 1p a.c']) assert.equal(k(c), null, c);
  assert.deepEqual(k('tail -n20 build.log'), { kind: 'read', target: 'build.log' });
  assert.deepEqual(k('tail -fn20 build.log'), { kind: 'read', target: 'build.log' });
  const cmd = `bash -lc 'sed -ne1p ${WS}/README.md'`;
  const a = act([cmdStart('r1', cmd), cmdDone('r1', cmd, 0, '# x')]);
  assert.deepEqual(a.feed.map((x) => [x.kind, x.target]), [['read', 'README.md']]);
});

test('L9 F8: 색상 시퀀스 바로 뒤의 사본·홈 경로도 화면에서 축약 — 셸 칸 활동 줄과 셸 로그 보기, 원문 로그 바이트는 그대로', () => {
  const E = '\x1b';
  const raw = `${E}[1m${WS}/src/a.c:3:${E}[0m ${E}[31merror${E}[0m\n${E}[33m${HOME}/vendor/sdk/x.h${E}[0m: warning\n`;
  assert.equal(relPath(`${E}[1m${WS}/src/a.c`, WS), `${E}[1msrc/a.c`);
  assert.equal(homePath(`${E}[33m${HOME}/v`, HOME), `${E}[33m~/v`);
  const dir = tmpdir();
  const f = path.join(dir, 'lint.log');
  fs.writeFileSync(f, raw);
  const before = fs.readFileSync(f);
  const live = activityClock().read('k', f, 1000, { root: WS, home: HOME, shell: true }).activity;
  const shown = JSON.stringify(live.steps.map((x) => x.text));
  assert.doesNotMatch(shown, /\/home\/dev/);
  assert.match(shown, /src\/a\.c:3:/);
  assert.match(shown, /~\/vendor\/sdk\/x\.h/);
  const lines = tailLog(f);
  const html = R.logLines(lines, { root: WS, home: HOME });
  assert.doesNotMatch(html, /\/home\/dev/);
  assert.match(text(html), /src\/a\.c:3:/);
  assert.match(text(html), /~\/vendor\/sdk\/x\.h/);
  assert.ok(fs.readFileSync(f).equals(before), '원문 로그 바이트는 그대로');
  assert.ok(lines.some((l) => l.text.includes(`${WS}/src/a.c`)), 'API 줄은 원문');
});

test('L9 F9: 대괄호로 시작하는 설명은 보이고, 시작 부분이 유효한 JSON이면 숨김 — claude·codex 메모·활동 줄·단계 요약', () => {
  const plain = '[진행] uart 드라이버를 먼저 본다';
  const json = '{\n  "verdict": "pass"\n}';
  const mixed = `[요약] 판정을 정리했다.\n\`\`\`json\n${json}\n\`\`\`\n남은 지적은 없다.`;
  const want = '[요약] 판정을 정리했다.\n〔코드 3줄〕\n남은 지적은 없다.';
  assert.equal(sayText(plain), plain);
  assert.equal(sayText(mixed), want);
  assert.equal(sayText('{ 중괄호 설명 }'), '{ 중괄호 설명 }');
  // 실제 JSON 반환은 계속 숨김
  assert.equal(sayText(json), null);
  assert.equal(sayText('[1, 2]'), null);
  assert.equal(sayText(`${json}\n뒤 글`), null, '시작 부분이 유효한 JSON');
  assert.equal(sayText('[{"a": "]"}]'), null, '문자열 안의 괄호');
  assert.equal(sayText(`\`\`\`json\n${json}\n\`\`\``), null);
  for (const [name, mk] of [
    ['claude', (t, i) => cl([{ type: 'text', text: t }], `2026-12-22T05:00:0${i}.000Z`)],
    ['codex', (t, i) => cx('item.completed', { id: `m${i}`, type: 'agent_message', text: t })],
  ]) {
    const a = act([mk(plain, 0)]);
    assert.equal(a.memo?.text, plain, name);
    assert.deepEqual(a.feed.map((x) => [x.kind, x.target]), [['memo', plain]], name);
    assert.equal(a.steps.at(-1).text, plain, name);
    const b = act([mk(mixed, 1)]);
    assert.equal(b.memo?.text, want, name);
    assert.deepEqual(b.feed.map((x) => [x.kind, x.target]), [['memo', want.replace(/\s+/g, ' ')]], name);
    assert.equal(b.steps.at(-1).text, cutText(want, 70), name);
    for (const shown of [b.memo.text, b.feed[0].target, b.steps.at(-1).text]) {
      for (const s of ['[요약] 판정을 정리했다.', '〔코드 3줄〕', '남은 지적은 없다.']) assert.ok(shown.includes(s), `${name}: ${s} in ${shown}`);
    }
    const c = act([mk(json, 2)]);
    assert.deepEqual([c.feed, c.memo, c.steps], [[], null, []], name);
  }
  const s = act([cl([{ type: 'tool_use', id: 's1', name: 'StructuredOutput', input: { verdict: 'pass' } }])]);
  assert.deepEqual([s.feed, s.memo], [[], null]);
});
