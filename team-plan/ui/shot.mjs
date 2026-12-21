// L3 C7 화면 확인: 임시 데이터 폴더와 가짜 에이전트로 네 상태(구현 중·검증 중·중재 중(지적 있음)·한도 도달)를 만들고,
// 진행 중 호출의 로그에 실제 모양의 활동 이벤트(claude stream-json·codex JSONL)를 덧붙인 뒤
// 서버를 띄워 헤드리스 Chrome으로 1600×1000과 1366×768을 찍는다. 끝나면 작업을 중단해 에이전트 프로세스를 정리하고
// 서버·브라우저 프로세스를 닫는다(임시 폴더는 시험 도우미가 프로세스 끝에 지운다).
// 사용법: node team-plan/ui/shot.mjs [출력 폴더] (기본 team-plan/ui). CHROME 환경 변수로 실행 파일을 바꾼다.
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

const root = tmpdir('logpose-l3-shot-');
const repo = makeRepo(path.join(root, 'logpose'));
const dataDir = path.join(root, 'data');

// 이 작업(L3)과 같은 모양의 완료 조건 9개 (C8 없음, C10만 check)
const CONDS = [
  ['C1', '상태 상자 첫 줄에 지금 실행 중인 역할과 그 호출의 경과가 보이고, 검증1·2는 한 줄로 묶는다'],
  ['C2', '조건 표: 이번 회차 검사 결과는 표 머리에 한 번, 색은 충족·미충족만, 판정 전은 회색 대기'],
  ['C3', '지적 목록: 줄마다 앞에 차단/비차단, 링크 문구는 읽을 수 있는 출처, 마지막 회차 지적을 먼저'],
  ['C4', "'남은 것'에는 실제 해결할 항목(판정 대기 조건·수정 대기 지적)만 남는다"],
  ['C5', "'중단'은 테두리 없는 약한 버튼, 가져오기 두 버튼은 원본에 적용·별도 브랜치로"],
  ['C6', '변경 파일이 0개면 오른쪽 열이 본문에 폭을 돌려주고, 파일 줄은 한 줄 경로 +n −m'],
  ['C7', '네 상태를 두 폭으로 헤드리스 Chrome 캡처를 남기고 프로세스를 정리한다'],
  ['C9', '실행 중인 호출마다 역할 줄 바로 아래에 최근 활동 2~3줄이 2초 안팎으로 갱신된다'],
  ['C10', '`npm test`가 통과한다', 'check'],
];
const taskFile = (title, over = {}) => ({
  title,
  repo,
  purpose: '사람이 현황판을 처음 봐도 5초 안에 지금 누가 무엇을 하는지, 무엇이 남았는지 답하게 한다',
  conditions: CONDS.map(([id, text, verify = 'review']) => ({ id, text, verify })),
  nonScope: ['새 기능·새 버튼·새 API', '데스크톱 앱'],
  owned: ['ui/**', 'src/view.js', 'src/derive.js', 'test/**'],
  check: 'true',
  roles: {
    impl: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' },
    rev1: { kind: 'claude', model: 'claude-opus-5-5' },
    rev2: { kind: 'codex', model: 'gpt-6.2-sol' },
    med: { kind: 'codex', model: 'gpt-6.2-sol' },
  },
  limits: { maxRounds: 3, maxUsd: 10, callTimeoutMin: 30 },
  ...over,
});

const LONG_PATH = 'ui/components/status-box/live-activity/recent-activity-summary-renderer.helpers.js';
const ids = CONDS.filter(([, , v]) => v !== 'check').map(([id]) => id);
const judge = (unmet = {}) => ids.map((id) => (unmet[id] ? { id, status: 'unmet', brief: unmet[id], evidence: unmet[id] } : { id, status: 'met', brief: `${id} 확인`, evidence: 'ui/render.js' }));
const FILES = {
  'ui/render.js': 'export const nowBox = () => "";\n'.repeat(40),
  'ui/style.css': '.now { gap: 6px; }\n'.repeat(12),
  'src/view.js': 'export const headline = () => ({});\n'.repeat(25),
  'test/render.test.js': "test('L3', () => {});\n".repeat(8),
  // 긴 경로: 1366 폭에서도 한 줄(폴더 부분 말줄임)과 증감 수가 같은 행에 남는지 (F6)
  [LONG_PATH]: 'export const x = 1;\n'.repeat(3),
};
const implDone = { result: { ...implOk('상태 상자·조건 표·지적 목록을 새 모습으로 바꾸고 시험을 고쳤다'), changedFiles: Object.keys(FILES), tests: [{ condition: 'C1', file: 'test/render.test.js', name: '상태 상자 첫 줄' }] }, write: FILES };
const rev1Find = [
  { ...finding('a', 'C2', 'blocking'), brief: '중재 전에 한쪽 미충족만으로 빨강이 된다', text: '두 검증이 갈린 조건이 미충족(빨강)으로 보인다', file: 'ui/render.js', line: 172 },
  { ...finding('b', 'C6', 'nonblocking'), brief: '좁은 폭에서 파일 경로가 두 줄로 넘어간다', text: '경로가 길면 줄바꿈된다', file: 'ui/style.css', line: 160 },
];
const rev2Find = [{ ...finding('c', 'C3', 'blocking'), brief: '지난 회차 지적이 다른 이유로 해결 안 됨으로 보인다', text: '같은 조건의 다른 지적 때문에 지난 지적이 해결 안 됨이 된다', file: 'src/derive.js', line: 96 }];

// ───────── 로그에 덧붙일 활동 이벤트 ─────────
const iso = (agoMs) => new Date(Date.now() - agoMs).toISOString();
const claude = (content, agoMs) => ({ type: 'assistant', ...(agoMs != null ? { timestamp: iso(agoMs) } : {}), message: { content } });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const toolResult = (id, text, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: text }] } });
const cmd = (type, id, command, extra = {}) => ({ type, item: { id, type: 'command_execution', command, ...extra } });

function append(id, n, events) {
  fs.appendFileSync(callPath(dataDir, id, n, 'log'), events.map((e) => `${JSON.stringify(e)}\n`).join(''));
}

/** 작업 하나를 만들고 돌린다. until(st)가 참이 될 때까지 기다린다(진행 중으로 남길 호출이 시작될 때까지) */
async function start(name, title, scenario, over, until) {
  setupFake(path.join(root, name), scenario); // 이 작업이 부르는 가짜만 이 시나리오를 읽는다 (데이터 폴더는 모두 dataDir)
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
const ready = (id, role) => (st) => {
  const c = runningCall(st, role);
  return c && logHas(id, c.n, '작업 중');
};

const tasks = {};
// 한도 도달: 1회차 검증2가 C3 차단 → 2회차 수정 → 검증1이 C9 차단(다른 이유) → 한도
{
  setupFake(path.join(root, 'limit'), {
    impl: implDone,
    fix: { result: { ...implOk('지난 지적의 재확인 기준을 그 지적을 낸 검증으로 바꿨다'), changedFiles: ['src/derive.js'] }, write: { 'src/derive.js': 'export const recheck = () => "resolved";\n'.repeat(10) } },
    'rev1:1': { result: { verdict: 'changes', conditions: judge(), findings: [rev1Find[1]] } },
    'rev2:1': { result: { verdict: 'changes', conditions: judge({ C3: '지난 지적 상태가 틀린다' }), findings: rev2Find } },
    'rev1:2': { result: { verdict: 'changes', conditions: judge({ C9: '활동 줄이 갱신되지 않는다' }), findings: [{ ...finding('d', 'C9', 'blocking'), brief: '같은 로그를 다시 읽으면 마지막 활동 시각이 바뀐다', text: '다시 읽을 때마다 지금 시각으로 바뀐다', file: 'src/events.js', line: 220 }] } },
    'rev2:2': { result: { verdict: 'pass', conditions: judge(), findings: [] } },
    'med:1': { result: { brief: 'C3 차단 한 건을 고친다', summary: 'C3', decisions: [{ finding: 'R1-1-1', decision: 'record', criterion: null, reason: '조건 밖' }, { finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: 'C3 미충족' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C3', brief: '재확인 기준을 그 지적을 낸 검증으로', instruction: 'recheck' }] } },
    'med:2': { result: { brief: 'C9 차단 한 건이 남는다', summary: 'C9', decisions: [{ finding: 'R1-2-1', decision: 'fix', criterion: 'a', reason: 'C9 미충족' }], fixes: [{ id: 'F1', findings: ['R1-2-1'], condition: 'C9', brief: '처음 본 시각을 기억해 다시 읽어도 그대로 둔다', instruction: 'seenAt' }] } },
  });
  const { id } = createTask(taskFile('현황판 한눈에 읽히게 (한도 도달)', { limits: { maxRounds: 2, maxUsd: 10, callTimeoutMin: 30 } }), { dataDir });
  const st = await runTask(id, { dataDir });
  if (st.status !== 'LIMIT') throw new Error(`LIMIT이 아님: ${st.status} ${JSON.stringify(st.blocked)}`);
  tasks.limit = { id, done: Promise.resolve(st) };
}

// 중재 중(지적 있음): 1회차 검증 둘이 지적을 내고(C2는 판정 갈림) 중재가 도는 중
tasks.med = await start(
  'med',
  '현황판 한눈에 읽히게 (중재 중)',
  {
    impl: implDone,
    rev1: { result: { verdict: 'changes', conditions: judge({ C2: '갈린 조건이 빨강으로 보인다' }), findings: rev1Find } },
    rev2: { result: { verdict: 'changes', conditions: judge({ C3: '지난 지적 상태가 틀린다' }), findings: rev2Find } },
    med: { result: { brief: 'x', summary: 'x', decisions: [], fixes: [] }, sleepMs: LONG },
  },
  {},
  (st) => ready(st.id, 'med')(st),
);
{
  const st = load(dataDir, tasks.med.id);
  const n = runningCall(st, 'med').n;
  append(tasks.med.id, n, [
    { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: '**지적 대조** 두 검증의 C2 판정이 갈린다' } },
    cmd('item.started', 'c1', `bash -lc 'sed -n 150,190p ${st.workspace}/ui/render.js'`),
    cmd('item.completed', 'c1', `bash -lc 'sed -n 150,190p ${st.workspace}/ui/render.js'`, { exit_code: 0, aggregated_output: '...' }),
    cmd('item.started', 'c2', `bash -lc 'node --test test/render.test.js'`),
    // 구조화된 반환 모양의 메시지는 상단 활동 후보가 아니다 (F7)
    { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: JSON.stringify({ brief: '초안', decisions: [], fixes: [], summary: '' }) } },
  ]);
}

// 검증 중: 1회차 구현·검사 뒤 검증 둘이 도는 중
tasks.review = await start(
  'review',
  '현황판 한눈에 읽히게 (검증 중)',
  { impl: implDone, rev1: { result: { verdict: 'pass', conditions: judge(), findings: [] }, sleepMs: LONG }, rev2: { result: { verdict: 'pass', conditions: judge(), findings: [] }, sleepMs: LONG } },
  {},
  (st) => ready(st.id, 'rev1')(st) && ready(st.id, 'rev2')(st),
);
{
  const st = load(dataDir, tasks.review.id);
  append(tasks.review.id, runningCall(st, 'rev1').n, [
    claude([{ type: 'thinking', thinking: '조건 표부터 본다' }], 40_000),
    claude([toolUse('t1', 'Read', { file_path: path.join(st.workspace, 'ui/render.js') })], 31_000),
    toolResult('t1', '파일 내용'),
    claude([toolUse('t2', 'Grep', { pattern: 'shownStatus', path: path.join(st.workspace, 'src') })], 6_000),
  ]);
  append(tasks.review.id, runningCall(st, 'rev2').n, [
    cmd('item.started', 'c1', `bash -lc 'npm test -- test/render.test.js'`),
    // 70,000자 출력의 실패: 64KiB 꼬리 재파싱이었다면 이 줄과 그 앞이 사라진다 (F7)
    cmd('item.completed', 'c1', `bash -lc 'npm test -- test/render.test.js'`, { exit_code: 1, status: 'failed', aggregated_output: `${'ok 1 - 시험\n'.repeat(5000).slice(0, 70_000)}# fail 1\n` }),
    { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: '실패 원인을 본다' } },
    cmd('item.started', 'c2', `bash -lc 'rg -n "판정 갈림" ${st.workspace}/ui'`),
  ]);
}

// 구현 중: 첫 구현이 도는 중(변경 파일 0개 → 오른쪽 열 없음), 라이브 활동 줄
tasks.impl = await start('impl', '현황판 한눈에 읽히게 (구현 중)', { impl: { ...implDone, sleepMs: LONG } }, {}, (st) => ready(st.id, 'impl')(st));
{
  const st = load(dataDir, tasks.impl.id);
  const n = runningCall(st, 'impl').n;
  append(tasks.impl.id, n, [
    claude([{ type: 'thinking', thinking: '상태 상자부터' }], 50_000),
    { type: 'system', subtype: 'thinking_tokens', tokens: 120 },
    { type: 'system', subtype: 'thinking_tokens', tokens: 240 },
    claude([toolUse('t1', 'Read', { file_path: path.join(st.workspace, 'src/view.js') })], 42_000),
    toolResult('t1', 'export function headline ...'),
    claude([toolUse('t2', 'Edit', { file_path: path.join(st.workspace, 'ui/render.js'), old_string: 'a', new_string: 'b' })], 20_000),
    toolResult('t2', 'ok'),
    claude([toolUse('t3', 'Bash', { command: 'npm test', description: '시험' })], 3_000),
  ]);
}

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
  // 브라우저 프로세스 그룹(도우미 프로세스 포함)을 정리한다
  try {
    process.kill(-chrome.pid, 'SIGKILL');
  } catch {}
  if (!fs.existsSync(out)) throw new Error(`스크린샷이 없음: ${file} (chrome exit ${code})`);
  console.log(`찍음: ${path.relative(process.cwd(), out)} (${id})`);
}

// ───────── 브라우저 확인 (CDP): 1366×768에서 긴 경로 한 줄(F6), 키보드 초점의 중단 버튼이 폴링을 거쳐도 남아 Enter로 확인창(F5) ─────────
/** 비동기 조건을 기다린다 (시험 도우미의 waitFor는 동기 조건만) */
async function until(fn, ms) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('until 시간 초과');
    await new Promise((r) => setTimeout(r, 100));
  }
}
async function browserCheck(id) {
  const prof = path.join(root, 'chrome-cdp');
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${prof}`, '--window-size=1366,768', '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore', detached: true });
  try {
    const portFile = path.join(prof, 'DevToolsActivePort');
    await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('\n'), 30_000);
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
    const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
    let seq = 0;
    const wait = new Map();
    const dialogs = [];
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && wait.has(d.id)) {
        wait.get(d.id)(d);
        wait.delete(d.id);
      } else if (d.method === 'Page.javascriptDialogOpening') {
        dialogs.push(d.params.message);
        send('Page.handleJavaScriptDialog', { accept: false }); // 확인창은 닫기(중단하지 않음)
      }
    };
    const send = (method, params = {}) => new Promise((r) => {
      const n = ++seq;
      wait.set(n, r);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
    const js = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
    const key = async (k, code, vk, text) => {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.navigate', { url: `${srv.url}/#/${id}` });
    await until(async () => (await js(`!!document.querySelector('.frow') && !!document.querySelector('[data-op="abort"]')`)) === true, 30_000);
    const out = [];
    // F6: 파일 줄마다 경로와 증감 수가 같은 행, 경로는 한 줄
    const rows = await js(`[...document.querySelectorAll('.frow')].map((r) => {
      const a = r.querySelector('a'), n = r.querySelector('.fnum'), ra = a.getBoundingClientRect(), rn = n.getBoundingClientRect();
      const lh = parseFloat(getComputedStyle(a).lineHeight) || 20;
      return { path: a.title, oneLine: ra.height <= lh * 1.5, sameRow: Math.abs(ra.top - rn.top) < lh / 2, cut: a.scrollWidth > a.clientWidth || [...a.children].some((s) => s.scrollWidth > s.clientWidth), num: n.textContent.trim() };
    })`);
    for (const r of rows) out.push(`F6 ${r.oneLine && r.sameRow ? '통과' : '실패'} · ${r.path} · 한 줄 ${r.oneLine} · 증감 같은 행 ${r.sameRow} · 말줄임 ${r.cut} · ${r.num}`);
    const long = rows.find((r) => r.path === LONG_PATH);
    const f6 = rows.length > 0 && rows.every((r) => r.oneLine && r.sameRow) && long?.cut === true;
    // F5: Tab으로 중단 버튼에 초점 → 폴링(2초) 두 번 넘게 기다림 → 버튼이 새로 그려졌어도 초점 유지 → Enter로 확인창
    let focused = false;
    for (let i = 0; i < 200 && !focused; i++) {
      await key('Tab', 'Tab', 9);
      focused = (await js(`document.activeElement?.dataset?.op === 'abort'`)) === true;
    }
    await js(`(window.__abortBefore = document.activeElement, true)`);
    const box0 = await js(`document.querySelector('.now .live')?.textContent`);
    await new Promise((r) => setTimeout(r, 5000));
    const after = await js(`({ op: document.activeElement?.dataset?.op ?? null, redrawn: document.activeElement !== window.__abortBefore, box: document.querySelector('.now .live')?.textContent })`);
    await key('Enter', 'Enter', 13, '\r');
    await until(() => dialogs.length > 0, 5000).catch(() => {});
    const f5 = focused && after.op === 'abort' && after.redrawn && after.box !== box0 && dialogs.some((m) => m.includes('중단할까'));
    out.push(`F5 ${f5 ? '통과' : '실패'} · Tab으로 중단 초점 ${focused} · 5초 뒤(폴링 2회+) 초점 ${after.op} · 상태 상자 다시 그림 ${after.redrawn && after.box !== box0} · Enter 확인창 ${JSON.stringify(dialogs)}`);
    ws.close();
    return { ok: f5 && f6, text: out.join('\n') };
  } finally {
    try {
      process.kill(-chrome.pid, 'SIGKILL');
    } catch {}
  }
}

let failed = null;
try {
  for (const [name, t] of Object.entries({ impl: tasks.impl, review: tasks.review, med: tasks.med, limit: tasks.limit })) {
    for (const size of SIZES) await shot(t.id, `L3-${name}-${size[0]}.png`, size);
  }
  const check = await browserCheck(tasks.review.id);
  fs.writeFileSync(path.join(outDir, 'L3-check.txt'), `${check.text}\n`);
  console.log(check.text);
  if (!check.ok) throw new Error('브라우저 확인 실패 (L3-check.txt)');
} catch (e) {
  failed = e;
}

// ───────── 정리: 진행 중 작업을 중단해 가짜 에이전트 프로세스를 끝내고 서버를 닫는다 ─────────
for (const t of [tasks.impl, tasks.review, tasks.med]) {
  if (load(dataDir, t.id).status === 'RUNNING') await abortTask(t.id, { dataDir });
  await t.done;
}
await srv.close();
if (failed) throw failed;
console.log('정리함: 진행 중 작업 중단 · 서버 닫음 · 브라우저 프로세스 그룹 종료');
process.exit(0);
