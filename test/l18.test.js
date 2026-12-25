// L18 호출을 Herdr 패인의 포그라운드에서: 배치, 화면, 숨김으로 넘어가기, 중단·패인 닫힘·다시 시도, 끝난 작업의 워크스페이스 닫기. herdr와 에이전트는 가짜.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as E from '../src/engine.js';
import { SCHEMAS } from '../src/prompts.js';
import { closePanes, loadPanes, paneHost } from '../src/panes.js';
import { runProcess } from '../src/proc.js';
import { startServer } from '../src/server.js';
import * as S from '../src/store.js';
import * as V from '../src/view.js';
import { header } from '../ui/render.js';
import { alive, allMet, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir, waitFor } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const IN = { HERDR_ENV: '1', HERDR_SESSION: 'todo' };
const base = (extra = {}) => ({ impl: { result: implOk(), write: { 'x.txt': '1' } }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() }, ...extra });

function setup(scenario = base(), { task = {}, herdr = {} } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  const hf = path.join(root, 'herdr.json');
  fs.writeFileSync(hf, JSON.stringify({ n: 0, workspaces: {}, tabs: {}, panes: {}, ...herdr }));
  Object.assign(process.env, { LOGPOSE_HERDR_BIN: path.join(here, 'fake-herdr-panes.mjs'), FAKE_HERDR: hf });
  const dir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo, task), { dataDir: dir });
  const s = { root, repo, env, dir, id, hf };
  s.herdr = () => JSON.parse(fs.readFileSync(hf, 'utf8'));
  s.setHerdr = (o) => fs.writeFileSync(hf, JSON.stringify({ ...s.herdr(), ...o }));
  s.sent = (op) => fs.readFileSync(`${hf}.log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a.slice(0, 2).join(' ') === op);
  s.screen = (p) => fs.readFileSync(`${hf}.${p}.screen`, 'utf8').replace(/\x1b\[\d+m/g, '');
  s.panes = () => loadPanes(dir, id);
  s.run = (o = {}) => E.runTask(id, { dataDir: dir, panes: paneHost({ dir, id, env: IN, pollMs: 20, ...o }) });
  s.calls = (role) => fs.readFileSync(env.FAKE_ARGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.role === role).length;
  return s;
}

test('패인: 작업 하나가 워크스페이스 하나에서 끝까지 돌고, 결과·비용은 숨겨 돌릴 때와 같다', async () => {
  const s = setup(base(), { task: { check: 'echo "cc -c main.c"; echo "경고 한 줄" >&2; echo "FLASH 34%"' } });
  const ws = S.load(s.dir, s.id).workspace;
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(base({ impl: { result: implOk(), write: { 'x.txt': '1' }, ticks: [{ text: `읽음 ${ws}/src/a.c` }, { text: '{ "verdict": "pass", "brief": "요약 \\"한 줄", "conditions": [] }' }] } })));
  const st = await s.run();
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.ok(st.calls.every((c) => c.status === 'ok' && Number.isInteger(c.pgid)));
  assert.equal(V.listItem(st).usd, 0.02);
  const h = s.herdr();
  const { workspace, tabs, hidden } = s.panes();
  assert.deepEqual([Object.keys(h.workspaces), h.workspaces[workspace].label, hidden], [[workspace], `logpose ${s.id}`, null]);
  const { main, rev1, rev2 } = tabs[''];
  assert.deepEqual([main, rev1, rev2].map((p) => h.panes[p].label), ['계획·구현·검사·중재', '검증 1', '검증 2']);
  assert.deepEqual([h.panes[rev1].from, h.panes[rev1].direction, h.panes[rev2].from, h.panes[rev2].direction], [main, 'right', rev1, 'down']);
  assert.equal(Object.keys(h.panes).length, 3, '같은 자리는 같은 패인을 다시 쓴다');
  assert.ok(s.sent('workspace create')[0].includes('--no-focus') && s.sent('pane split').every((a) => a.includes('--no-focus')));
  // 화면: 검사 출력은 전체, 에이전트는 읽을 수 있는 줄
  assert.match(s.screen(main), /── 호출 #1 · 1회차 구현 · claude-opus-5-5 ──\n[^]*작업 중\n[^]*── 끝 \(exit 0\) ──/);
  assert.match(s.screen(main), /\$ echo "cc -c main\.c"[^\n]*\n[^]*cc -c main\.c\n[^]*FLASH 34%\n[^]*── 끝/);
  assert.match(s.screen(main), /경고 한 줄/);
  assert.match(s.screen(rev2), /1회차 검증2 · sol/);
  assert.match(s.screen(main), /\n읽음 src\/a\.c\n/, '사본 경로는 상대 경로로');
  assert.match(s.screen(main), /\n→ 반환: pass · 요약 "한 줄\n/, '마지막 JSON은 요약만');
  assert.doesNotMatch(s.screen(main), /"type":/);
  // 원문 로그는 전처럼 남고, 할 일·결과 파일은 남지 않는다
  assert.match(fs.readFileSync(S.callPath(s.dir, s.id, 1, 'log'), 'utf8'), /"type":"result"/);
  assert.deepEqual(fs.readdirSync(S.callsDir(s.dir, s.id)).filter((f) => f.includes('pane')), []);
});

test('패인: 에이전트 환경은 서버의 것이고, 할 일 파일은 이 사용자만 읽을 수 있다', async () => {
  const s = setup(base({ impl: { result: implOk(), write: { 'x.txt': '1' }, tryShell: 'env > env.txt' } }), { herdr: { deaf: true } });
  process.env.L18_SERVER_ONLY = 'yes';
  const done = s.run({ startMs: 1500 });
  const spec = S.callPath(s.dir, s.id, 1, 'pane.spec');
  await waitFor(() => fs.existsSync(spec));
  assert.equal(fs.statSync(spec).mode & 0o777, 0o600);
  s.setHerdr({ deaf: false });
  const st = await done;
  delete process.env.L18_SERVER_ONLY;
  assert.equal(st.status, 'READY');
  const s2 = setup(base({ impl: { result: implOk(), write: { 'x.txt': '1' }, tryShell: 'env > env.txt' } }));
  process.env.L18_SERVER_ONLY = 'yes';
  const st2 = await s2.run();
  delete process.env.L18_SERVER_ONLY;
  const env = fs.readFileSync(path.join(st2.workspace, 'env.txt'), 'utf8');
  assert.match(env, /^L18_SERVER_ONLY=yes$/m);
  assert.match(env, new RegExp(`^HERDR_PANE_ID=${s2.panes().tabs[''].main}$`, 'm'));
  assert.doesNotMatch(env, /PANE_ONLY/);
});

test('패인: 검증 둘은 전처럼 동시에 돈다', async () => {
  const s = setup(base({ rev1: { result: allMet(), sleepMs: 700 }, rev2: { result: allMet(), sleepMs: 700 } }));
  assert.equal((await s.run()).status, 'READY');
  const t = Object.fromEntries(fs.readFileSync(`${s.env.FAKE_ARGS}.times`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((x) => [x.role, x]));
  assert.ok(t.rev1.start < t.rev2.end && t.rev2.start < t.rev1.end, JSON.stringify(t));
});

test('패인: 팀으로 나눈 작업은 팀마다 탭 하나', async () => {
  const conditions = [{ id: 'C1', text: 'a', verify: 'review' }, { id: 'C2', text: 'b', verify: 'review' }, { id: 'C3', text: '검사', verify: 'check' }];
  const plan = {
    goal: '둘을 만든다', direction: ['따로', '합친 결과로'], notGoals: ['드문 입력'], approach: '두 팀', alternatives: [{ shape: '한 팀', whyNot: '느리다' }],
    files: [{ path: 'a.txt', why: 'C1' }, { path: 'b.txt', why: 'C2' }], steps: [{ conditions: ['C1', 'C2', 'C3'], change: '쓴다', verify: '검사' }],
    risks: [], questions: [], size: 'medium', rounds: 2, split: '둘로',
    teams: [{ name: 'a', conditions: ['C1'], files: ['a.txt'], why: '' }, { name: 'b', conditions: ['C2'], files: ['b.txt'], why: '' }],
  };
  const met = (ids) => ({ result: allMet(ids) });
  const s = setup(
    { plan: { result: plan }, 'impl:a': { result: implOk(), write: { 'a.txt': 'a' } }, 'impl:b': { result: implOk(), write: { 'b.txt': 'b' } }, 'rev1:a': met(['C1', 'C3']), 'rev2:a': met(['C1', 'C3']), 'rev1:b': met(['C2', 'C3']), 'rev2:b': met(['C2', 'C3']), rev1: met(['C1', 'C2', 'C3']), rev2: met(['C1', 'C2', 'C3']), med: { result: medNone() } },
    { task: { conditions, roles: { ...taskFile('').roles, plan: { kind: 'claude', model: 'claude-opus-5-5' } }, limits: { callTimeoutMin: 1 } } },
  );
  assert.equal((await s.run()).status, 'PLANNED');
  E.approveTask(s.id, {}, { dataDir: s.dir });
  const st = await s.run();
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const h = s.herdr();
  assert.equal(Object.keys(h.workspaces).length, 1, '계획과 구현이 같은 워크스페이스');
  assert.deepEqual(Object.values(h.tabs).map((t) => t.label).sort(), ['a', 'b', '작업']);
  assert.deepEqual(Object.values(s.panes().tabs).map((t) => Object.keys(t).length), [3, 3, 3]);
  assert.match(s.screen(s.panes().tabs.b.main), /팀 b · 1회차 구현/);
});

test('패인: 쓸 수 없으면 숨겨서 돌리고 이유를 보인다 — Herdr 밖, Herdr 오류, 시작하지 않는 패인(두 번 돌지 않는다), Windows', async () => {
  for (const [o, herdr, why] of [
    [{ env: {} }, {}, /서버와 작업을 맡긴 에이전트가 Herdr 밖에 있음/],
    [{}, { down: true }, /server_not_running/],
    [{ startMs: 200 }, { deaf: true }, /패인 w1:p3에서 호출 1이 시작하지 않음/],
    [{ platform: 'win32' }, {}, /Windows에서는 아직/],
  ]) {
    const s = setup(base(), { herdr });
    let first = null;
    const host = paneHost({ dir: s.dir, id: s.id, env: IN, pollMs: 20, ...o });
    const st = await E.runTask(s.id, { dataDir: s.dir, panes: { run: async (m, x) => { const r = await host.run(m, x); first ??= s.panes()?.hidden?.reason; return r; } } });
    assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
    assert.match(first, why);
    assert.equal(s.calls('impl'), 1);
  }
});

test('패인: 서버가 Herdr 밖이어도 작업을 맡긴 에이전트가 Herdr에 있으면 그 세션에 연다', async () => {
  const s = setup();
  fs.writeFileSync(path.join(S.tasksDir(s.dir), s.id, 'wake.json'), JSON.stringify({ to: { session: 'mine', pane: 'w1:p1', at: 'x' }, last: null }));
  assert.equal((await s.run({ env: {} })).status, 'READY');
  assert.equal(s.panes().session, 'mine');
});

test('패인: 중단하면 에이전트와 그 자식까지 사라지고 ABORTED', async () => {
  const s = setup();
  const pids = path.join(s.root, 'pids');
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(base({ impl: { result: implOk(), child: pids, sleepMs: 60000 } })));
  const done = s.run();
  await waitFor(() => fs.existsSync(pids) && fs.readFileSync(pids, 'utf8'));
  E.requestAbort(s.id, { dataDir: s.dir });
  const st = await done;
  assert.equal(st.status, 'ABORTED', JSON.stringify(st.blocked));
  const { leader, child } = JSON.parse(fs.readFileSync(pids, 'utf8'));
  assert.deepEqual([alive(leader), alive(child)], [false, false]);
});

test('패인: 패인을 닫거나 실행기가 죽으면 에이전트를 정리하고 이유와 함께 막힌 뒤, 다시 시도하면 새 패인에서 이어 간다', async () => {
  for (const sig of ['SIGHUP', 'SIGKILL']) {
    const s = setup();
    const pids = path.join(s.root, 'pids');
    fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(base({ rev2: { result: allMet(), child: pids, sleepMs: 60000 } })));
    const done = s.run();
    await waitFor(() => fs.existsSync(pids) && fs.readFileSync(pids, 'utf8'));
    const live = JSON.parse(fs.readFileSync(S.callPath(s.dir, s.id, 4, 'pane.live'), 'utf8'));
    const gone = s.panes().tabs[''].rev2;
    const h = s.herdr();
    delete h.panes[gone];
    fs.writeFileSync(s.hf, JSON.stringify(h));
    process.kill(live.pid, sig);
    const st = await done;
    assert.equal(st.status, 'BLOCKED');
    assert.match(st.blocked.reason, /패인/);
    const { leader, child } = JSON.parse(fs.readFileSync(pids, 'utf8'));
    await waitFor(() => !alive(leader) && !alive(child));
    fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(base()));
    const again = await s.run();
    assert.equal(again.status, 'READY', JSON.stringify(again.blocked));
    assert.notEqual(s.panes().tabs[''].rev2, gone);
    assert.equal(s.calls('impl'), 1, '끝난 단계는 다시 돌지 않는다');
  }
});

test('패인: 호출 시간 한도는 패인에서도 걸린다', async () => {
  const s = setup(base({ impl: { result: implOk(), sleepMs: 60000 } }), { task: { limits: { maxRounds: 1, maxUsd: 5, callTimeoutMin: 0.02 } } });
  const st = await s.run();
  assert.equal(st.blocked?.code, 'timeout', JSON.stringify(st.blocked));
  assert.match(s.screen(s.panes().tabs[''].main), /시간 초과로 끝냄/);
});

test('패인: 끝난 작업의 워크스페이스는 닫고, 사용자가 이름을 바꾼 것은 둔다', async () => {
  const s = setup();
  await s.run();
  const { workspace } = s.panes();
  const h = s.herdr();
  h.workspaces[workspace].label = '내 작업';
  fs.writeFileSync(s.hf, JSON.stringify(h));
  await closePanes(s.dir, s.id);
  assert.ok(s.herdr().workspaces[workspace]);
  assert.equal(s.panes().workspace, null);
});

test('패인: 서버 — 상세·lp·화면에 어디서 도는지 보이고, 가져오면 워크스페이스를 닫는다. 기본은 끔', async (t) => {
  const s = setup();
  Object.assign(process.env, IN);
  t.after(() => {
    for (const k of Object.keys(IN)) delete process.env[k];
  });
  const srv = await startServer({ dataDir: s.dir, port: 0, panes: true });
  t.after(() => srv.close());
  const call = async (m, p, body) => (await fetch(`${srv.url}/api${p}`, { method: m, headers: { 'x-todo-client': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
  const { id } = await call('POST', '/tasks', taskFile(s.repo));
  await waitFor(() => S.load(s.dir, id).status === 'READY', 20000);
  const d = await call('GET', `/tasks/${id}`);
  assert.equal(d.panes.label, `logpose ${id}`);
  assert.equal(d.panes.hidden, null);
  assert.match(header(d), new RegExp(`Herdr 워크스페이스 <b>logpose ${id}</b>에서 돌림`));
  assert.match(header({ ...d, panes: { ...d.panes, hidden: '이유 <x>' } }), /Herdr 패인 없이 숨겨서 돌림 — 이유 &lt;x&gt;/);
  await call('POST', `/tasks/${id}/import`, { mode: 'patch' });
  assert.equal(s.herdr().workspaces[d.panes.workspace], undefined);
  const off = await startServer({ dataDir: s.dir, port: 0 });
  t.after(() => off.close());
  const before = s.sent('workspace create').length;
  const r = await (await fetch(`${off.url}/api/tasks`, { method: 'POST', headers: { 'x-todo-client': '1' }, body: JSON.stringify(taskFile(makeRepo(path.join(s.root, 'repo2')))) })).json();
  await waitFor(() => S.load(s.dir, r.id).status === 'READY', 20000);
  assert.equal(s.sent('workspace create').length, before);
});

test('출력 조각 경계에서 잘린 한글도 깨지지 않는다', async () => {
  const code = "const b=Buffer.from('가나다');process.stdout.write(b.subarray(0,4));setTimeout(()=>process.stdout.write(b.subarray(4)),150)";
  const seen = [];
  const r = await runProcess({ bin: process.execPath, args: ['-e', code], cwd: tmpdir(), onData: (d) => seen.push(d.length) });
  assert.deepEqual([r.out, r.tail, seen], ['가나다', '가나다', [4, 5]]);
});

test('형식: CLI가 반환 형식을 못 맞추고 끝나면 형식 오류로 한 번 다시 부르고, 두 번이면 읽을 수 있는 사유로 막힌다', async () => {
  const bad = { result: null, isError: true, subtype: 'error_max_structured_output_retries', errors: ["Failed to provide valid structured output — must have required property 'changedFiles'"], exit: 1 };
  const s = setup(base({ 'impl:1:1': bad }));
  const st = await E.runTask(s.id, { dataDir: s.dir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(st.calls.slice(0, 2).map((c) => [c.role, c.status]), [['impl', 'invalid'], ['impl', 'ok']]);
  const s2 = setup(base({ impl: bad }));
  const st2 = await E.runTask(s2.id, { dataDir: s2.dir });
  assert.equal(st2.blocked.code, 'format');
  assert.match(st2.blocked.reason, /must have required property 'changedFiles'/);
  // 다른 CLI 오류는 전처럼 에이전트 진행 불가, 사유는 출력 끝의 JSON이 아니라 오류 글
  const s3 = setup(base({ impl: { result: null, raw: 'usage limit reached', isError: true, exit: 1 } }));
  const st3 = await E.runTask(s3.id, { dataDir: s3.dir });
  assert.equal(st3.blocked.code, 'agent');
  assert.match(st3.blocked.reason, /^claude 오류 \(exit 1, error_during_execution\): usage limit reached$/);
});

test('형식: 구현 반환의 긴 글(summary)은 맨 뒤 항목이다', () => {
  for (const k of ['work', 'resolve']) assert.equal(Object.keys(SCHEMAS[k].properties).at(-1), 'summary');
});
