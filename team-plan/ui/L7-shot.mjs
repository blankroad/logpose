// L7 C7 화면 확인: 임시 데이터 폴더와 가짜 에이전트로 진행 중 네 상태를 만들고 헤드리스 Chrome으로 1600×1000과 1366×768을 찍는다.
//  - impl: 1회차 구현 중 — 활동 6줄(검색·읽기·수정·실행)·메모·실패 결과
//  - check: 2회차 검사 중 — ▶ 검사 명령, 지난번 소요, 출력 마지막 2줄
//  - review: 1회차 검증1·2 동시 — 칸 두 개(claude·codex 활동)
//  - fix: 2회차 수정 중 — 이번 수정 대상 한 줄, 메모, 활동
// 끝나면 작업을 중단해 에이전트·검사 프로세스를 정리하고 서버·브라우저 프로세스를 닫는다(임시 폴더는 시험 도우미가 프로세스 끝에 지운다).
// 사용법: node team-plan/ui/L7-shot.mjs [출력 폴더] (기본 team-plan/ui). CHROME 환경 변수로 실행 파일을 바꾼다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { abortTask, createTask, runTask } from '../../src/engine.js';
import { startServer } from '../../src/server.js';
import { callPath, load } from '../../src/store.js';
import { finding, implOk, makeRepo, setupFake, tmpdir, waitFor } from '../../test/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(process.argv[2] || here);
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SIZES = [
  [1600, 1000],
  [1366, 768],
];
const LONG = 10 * 60_000; // 진행 중으로 남길 호출의 가짜 대기

const root = tmpdir('logpose-l7-shot-');
const repo = makeRepo(path.join(root, 'logpose'));
const dataDir = path.join(root, 'data');

// 목업(L6)과 같은 모양의 완료 조건 5개
const CONDS = [
  ['C1', 'here-string 한 줄 규칙, 해석 코드 삭제'],
  ['C2', '여러 수정 항목 재확인 집계'],
  ['C3', '옵션에 붙은 사본 경로 → 상대 경로'],
  ['C4', "LIMIT에서 가져온 작업 '남은 수정'"],
  ['C5', '`npm test`가 통과한다', 'check'],
];
const taskFile = (title, over = {}) => ({
  title,
  repo,
  purpose: '셸 해석을 걷어내고 재확인 집계와 cppcheck 경로를 바로잡는다',
  conditions: CONDS.map(([id, text, verify = 'review']) => ({ id, text, verify })),
  nonScope: ['데스크톱 앱'],
  owned: ['src/**', 'test/**', 'ui/**'],
  check: 'echo "tests 14 · pass 14 · fail 0"',
  roles: {
    impl: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    rev1: { kind: 'claude', model: 'claude-opus-5-5' },
    rev2: { kind: 'codex', model: 'gpt-6.2-sol' },
    med: { kind: 'codex', model: 'gpt-6.2-sol' },
  },
  limits: { maxRounds: 3, maxUsd: 10, callTimeoutMin: 30 },
  ...over,
});

const ids = CONDS.filter(([, , v]) => v !== 'check').map(([id]) => id);
const judge = (unmet = {}) => ids.map((id) => (unmet[id] ? { id, status: 'unmet', brief: unmet[id], evidence: unmet[id] } : { id, status: 'met', brief: `${id} 확인`, evidence: 'src/events.js' }));
const FILES = {
  'src/events.js': 'export const relPath = (s) => s;\n'.repeat(15),
  'src/derive.js': 'export const recheck = () => 1;\n'.repeat(7),
  'test/l5.test.js': "test('C3', () => {});\n".repeat(48),
  'test/derive.test.js': "test('C2', () => {});\n".repeat(17),
  'ui/render.js': 'export const x = 1;\n'.repeat(6),
};
const implDone = { result: { ...implOk('셸 해석 코드를 걷어내고 재확인 집계와 경로 규칙을 바꿨다'), changedFiles: Object.keys(FILES), tests: [{ condition: 'C3', file: 'test/l5.test.js', name: '옵션 경로' }] }, write: FILES };
const fixDone = { result: { ...implOk('옵션에 붙은 경로를 상대 경로로 바꿨다'), changedFiles: ['src/events.js'] }, write: { 'src/events.js': 'export const relPath = (s) => s.replace(/x/, "");\n'.repeat(15) } };
const rev2C3 = { result: { verdict: 'changes', conditions: judge({ C3: '옵션에 붙은 사본 경로가 남는다' }), findings: [{ ...finding('opt', 'C3', 'blocking'), brief: '-I에 붙은 사본 경로가 상대 경로로 바뀌지 않는다', text: '--include=-I/w/T-0004/x.h가 그대로 남는다', file: 'src/events.js', line: 227 }] } };
const rev1Ok = { result: { verdict: 'changes', conditions: judge(), findings: [{ ...finding('doc', 'C2', 'nonblocking'), brief: '집계 주석이 예전 규칙을 말한다', text: '주석', file: 'src/derive.js', line: 12 }] } };
const med1 = {
  result: {
    brief: 'C3 차단 한 건을 고친다',
    summary: 'C3',
    decisions: [
      { finding: 'R1-1-1', decision: 'record', criterion: null, reason: '조건 밖' },
      { finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: 'C3 미충족' },
    ],
    fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C3', brief: '옵션에 붙은 경로를 상대 경로로 바꾸기', instruction: '-I·-L 뒤 붙은 경로도 상대 경로로' }],
  },
};

// ───────── 로그에 덧붙일 활동 이벤트 ─────────
const iso = (agoMs) => new Date(Date.now() - agoMs).toISOString();
const claude = (content, agoMs) => ({ type: 'assistant', ...(agoMs != null ? { timestamp: iso(agoMs) } : {}), message: { content } });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const toolResult = (id, text, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: text }] } });
const cmd = (type, id, command, extra = {}) => ({ type, item: { id, type: 'command_execution', command, ...extra } });
const append = (id, n, events) => fs.appendFileSync(callPath(dataDir, id, n, 'log'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));

/** 작업 하나를 만들고 돌린다. until(st)가 참이 될 때까지 기다린다 */
async function start(name, title, scenario, over, until) {
  setupFake(path.join(root, name), scenario);
  const { id } = createTask(taskFile(title, over), { dataDir });
  const done = runTask(id, { dataDir });
  await waitFor(() => {
    const st = load(dataDir, id);
    return st && until(st);
  }, 120_000);
  return { id, done };
}
const runningCall = (st, role) => st.calls.find((c) => c.role === role && c.status === 'running');
const logHas = (id, n, s) => {
  try {
    return fs.readFileSync(callPath(dataDir, id, n, 'log'), 'utf8').includes(s);
  } catch {
    return false;
  }
};
const ready = (role) => (st) => {
  const c = runningCall(st, role);
  return c && logHas(st.id, c.n, '작업 중');
};

/** 구현·수정 칸의 활동: 검색 · 읽기 · 메모 · 수정 · 실행(실패) · 메모 · 수정 · 실행(진행 중) */
const workEvents = (ws) => [
  claude([{ type: 'thinking', thinking: '경계부터 본다' }], 60_000),
  { type: 'system', subtype: 'thinking_tokens', tokens: 120 },
  claude([toolUse('g1', 'Grep', { pattern: 'include|-I|attached', path: path.join(ws, 'src/events.js') })], 52_000),
  toolResult('g1', '227: const OPT_BEFORE'),
  claude([toolUse('r1', 'Read', { file_path: path.join(ws, 'src/events.js') })], 50_000),
  toolResult('r1', '파일 내용'),
  claude([toolUse('g2', 'Grep', { pattern: 'C3|--include=', path: path.join(ws, 'test') })], 47_000),
  toolResult('g2', 'test/l5.test.js:390'),
  claude([toolUse('r2', 'Read', { file_path: path.join(ws, 'test/l5.test.js') })], 45_000),
  toolResult('r2', '파일 내용'),
  claude([{ type: 'text', text: 'Add the reproduction tests first.' }], 44_000),
  claude([toolUse('e1', 'Edit', { file_path: path.join(ws, 'test/l5.test.js'), old_string: 'a', new_string: 'b' })], 40_000),
  toolResult('e1', 'ok'),
  claude([toolUse('b1', 'Bash', { command: 'node --test test/l5.test.js | grep -E "^not ok|actual|expected"' })], 39_000),
  toolResult('b1', `Exit code 1\nnot ok 7 - C3\nactual: '--include=-Ix.h'  expected: '--include=-I${ws}/x.h'`, true),
  claude([{ type: 'text', text: 'Reproduced. Now narrow the boundary: drop `=` from the allowed preceding characters.' }], 20_000),
  claude([toolUse('e2', 'Edit', { file_path: path.join(ws, 'src/events.js'), old_string: 'a', new_string: 'b' })], 6_000),
  toolResult('e2', 'ok'),
  claude([toolUse('b2', 'Bash', { command: 'node --test test/l5.test.js' })], 3_000),
];

const tasks = {};
// 1회차 구현 중
tasks.impl = await start('impl', 'L6 L5 마무리 (구현 중)', { impl: { ...implDone, sleepMs: LONG } }, {}, ready('impl'));
{
  const st = load(dataDir, tasks.impl.id);
  append(tasks.impl.id, runningCall(st, 'impl').n, workEvents(st.workspace));
}

// 1회차 검증1·2 동시
tasks.review = await start(
  'review',
  'L6 L5 마무리 (검증 중)',
  { impl: implDone, rev1: { ...rev1Ok, sleepMs: LONG }, rev2: { ...rev2C3, sleepMs: LONG } },
  {},
  (st) => ready('rev1')(st) && ready('rev2')(st),
);
{
  const st = load(dataDir, tasks.review.id);
  const ws = st.workspace;
  append(tasks.review.id, runningCall(st, 'rev1').n, [
    claude([{ type: 'thinking', thinking: '조건부터' }], 40_000),
    claude([toolUse('t1', 'Read', { file_path: path.join(ws, 'src/events.js') })], 31_000),
    toolResult('t1', '파일 내용'),
    claude([toolUse('t2', 'Grep', { pattern: 'rechecks', path: path.join(ws, 'src/derive.js') })], 25_000),
    toolResult('t2', '96: rechecks'),
    claude([{ type: 'text', text: 'C2 집계는 수정 항목마다 따로 센다. 시험으로 확인한다.' }], 18_000),
    claude([toolUse('t3', 'Bash', { command: 'node --test test/derive.test.js' })], 6_000),
  ]);
  append(tasks.review.id, runningCall(st, 'rev2').n, [
    cmd('item.started', 'c1', `bash -lc 'sed -n 220,240p ${ws}/src/events.js'`),
    cmd('item.completed', 'c1', `bash -lc 'sed -n 220,240p ${ws}/src/events.js'`, { exit_code: 0, aggregated_output: '...' }),
    cmd('item.started', 'c2', `bash -lc 'npm test -- test/l5.test.js'`),
    cmd('item.completed', 'c2', `bash -lc 'npm test -- test/l5.test.js'`, { exit_code: 1, status: 'failed', aggregated_output: `ok 1\nnot ok 7 - C3 옵션 경로\n# fail 1\n` }),
    { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: '실패 원인을 본다' } },
    { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '-I 뒤에 붙은 사본 경로가 그대로 남는다. 차단으로 낸다.' } },
    cmd('item.started', 'c3', `bash -lc 'rg -n "OPT_BEFORE" ${ws}/src'`),
  ]);
}

// 2회차 수정 중
const round1 = { impl: implDone, 'rev1:1': rev1Ok, 'rev2:1': rev2C3, 'med:1': med1 };
tasks.fix = await start('fix', 'L6 L5 마무리 (수정 중)', { ...round1, fix: { ...fixDone, sleepMs: LONG } }, {}, ready('fix'));
{
  const st = load(dataDir, tasks.fix.id);
  append(tasks.fix.id, runningCall(st, 'fix').n, workEvents(st.workspace));
}

// 2회차 검사 중: 1회차 검사는 2초, 2회차 검사는 표시 파일이 생긴 뒤라 출력을 쓰고 기다린다
const slow = path.join(root, 'slow-check');
const checkCmd = `if [ -f ${slow} ]; then printf 'ok 13 - 옵션에 붙은 경로\\nok 14 - 재확인 집계\\n'; printf '# 남은 시험 실행 중'; sleep 600; else sleep 2; fi; echo "tests 14 · pass 14 · fail 0"`;
tasks.check = await start(
  'check',
  'L6 L5 마무리 (검사 중)',
  { ...round1, 'rev1:2': { result: { verdict: 'pass', conditions: judge(), findings: [] } }, 'rev2:2': { result: { verdict: 'pass', conditions: judge(), findings: [] } }, 'med:2': med1, fix: fixDone },
  { check: checkCmd },
  (st) => {
    if (st.calls.some((c) => c.role === 'check' && c.round === 1 && c.status === 'ok') && !fs.existsSync(slow)) fs.writeFileSync(slow, '');
    const c = runningCall(st, 'check');
    return c && c.round === 2 && logHas(st.id, c.n, 'ok 14');
  },
);

// ───────── 찍기 ─────────
const srv = await startServer({ dataDir, port: 0 });
const profile = path.join(root, 'chrome');
async function shot(id, file, [w, h]) {
  const out = path.join(outDir, file);
  fs.rmSync(out, { force: true });
  const chrome = spawn(
    CHROME,
    ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, `--window-size=${w},${h}`, '--virtual-time-budget=6000', `--screenshot=${out}`, `${srv.url}/#/${id}`],
    { stdio: 'ignore', detached: true },
  );
  const code = await new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), 60_000);
    chrome.on('exit', (c) => {
      clearTimeout(t);
      resolve(c);
    });
  });
  try {
    process.kill(-chrome.pid, 'SIGKILL'); // 브라우저 프로세스 그룹(도우미 포함)
  } catch {}
  if (!fs.existsSync(out)) throw new Error(`스크린샷이 없음: ${file} (chrome exit ${code})`);
  console.log(`찍음: ${path.relative(process.cwd(), out)} (${id})`);
}

let failed = null;
try {
  for (const [name, t] of Object.entries(tasks)) {
    // 서버가 로그를 처음 읽게 한 번 불러 둔다(시각 없는 codex 줄의 처음 본 시각)
    await fetch(`${srv.url}/api/tasks/${t.id}`);
    for (const size of SIZES) await shot(t.id, `L7-${name}-${size[0]}.png`, size);
  }
} catch (e) {
  failed = e;
}

// ───────── 정리: 진행 중 작업을 중단해 가짜 에이전트·검사 프로세스를 끝내고 서버를 닫는다 ─────────
for (const t of Object.values(tasks)) {
  if (load(dataDir, t.id).status === 'RUNNING') await abortTask(t.id, { dataDir });
  await t.done;
}
await srv.close();
if (failed) throw failed;
console.log('정리함: 진행 중 작업 중단 · 서버 닫음 · 브라우저 프로세스 그룹 종료');
process.exit(0);
