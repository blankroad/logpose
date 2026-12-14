// 완료 조건 8(원본 보호)·9(한도·중단·재시작)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as E from '../src/engine.js';
import * as G from '../src/git.js';
import { load } from '../src/store.js';
import { alive, allMet, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir, waitFor } from './helpers.js';

const ok = { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };

function setup(scenario, over = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, typeof scenario === 'function' ? scenario({ root, repo }) : scenario);
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo, typeof over === 'function' ? over({ root, repo }) : over), { dataDir });
  return { root, repo, env, dataDir, id };
}

// ── 조건 8 ──
test('8: 에이전트가 원본에 쓰면 BLOCKED(원본 변경 감지), 바뀐 파일 기록, 되돌리지 않음', async () => {
  const s = setup(({ repo }) => ({ ...ok, impl: { result: implOk(), writeAbs: { [path.join(repo, 'evil.txt')]: 'x' } } }));
  const st = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'origin');
  assert.equal(st.blocked.label, '원본 변경 감지');
  assert.deepEqual(st.blocked.files, ['A evil.txt']);
  assert.equal(st.blocked.role, 'impl');
  assert.ok(fs.existsSync(path.join(s.repo, 'evil.txt')), '되돌리지 않음');
  assert.ok(!st.calls.some((c) => c.role === 'check'), '다음 단계로 가지 않음');
});

test('8: 검증 호출과 검사 명령 앞뒤도 비교한다', async () => {
  let s = setup(({ repo }) => ({ ...ok, rev2: { result: allMet(), writeAbs: { [path.join(repo, 'README.md')]: 'bye\n' } } }));
  let st = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.blocked?.code, 'origin');
  assert.deepEqual(st.blocked.files, ['M README.md']);
  assert.ok(!st.calls.some((c) => c.role === 'med'));
  s = setup(ok, ({ repo }) => ({ check: `echo hi > '${path.join(repo, 'chk.txt')}'` }));
  st = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.blocked?.code, 'origin');
  assert.equal(st.blocked.role, 'check');
  assert.deepEqual(st.blocked.files, ['A chk.txt']);
});

test('8: 원본 지문은 HEAD·index·작업 트리를 본다', () => {
  const repo = makeRepo(path.join(tmpdir(), 'r'));
  const a = G.state(repo);
  fs.writeFileSync(path.join(repo, 'n.txt'), 'n');
  git(repo, 'add', 'n.txt');
  const b = G.state(repo);
  const d = G.stateDiff(repo, a, b);
  assert.ok(d.reasons.some((r) => /index/.test(r)));
  assert.deepEqual(d.files, ['A n.txt (index)', 'A n.txt']); // 수정 1차 #6: index 변경도 파일로
  git(repo, 'commit', '-q', '-m', 'x');
  assert.ok(G.stateDiff(repo, b, G.state(repo)).reasons.some((r) => /HEAD/.test(r)));
});

// ── 조건 9 ──
test('9: 알려진 비용 합이 maxUsd에 이르면 다음 호출을 띄우지 않고 BLOCKED(비용 한도)', async () => {
  const s = setup({ ...ok, impl: { result: implOk(), usd: 3 }, rev1: { result: allMet(), usd: 3 } }, { limits: { maxUsd: 5 } });
  const st = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'budget');
  assert.equal(st.blocked.label, '비용 한도');
  assert.equal(st.blocked.role, 'med');
  assert.ok(!st.calls.some((c) => c.role === 'med'), '중재를 띄우지 않음');
  assert.ok(st.calls.some((c) => c.role === 'rev2'), 'codex(비용 미상)는 합에 넣지 않음');
});

test('9: 호출이 callTimeoutMin을 넘으면 그룹을 종료하고 BLOCKED(시간 초과)', async () => {
  const s = setup(({ root }) => ({ ...ok, impl: { result: implOk(), sleepMs: 20000, child: path.join(root, 'pids.json') } }), { limits: { callTimeoutMin: 0.02 } });
  const st = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'timeout');
  assert.equal(st.calls[0].status, 'timeout');
  const pids = JSON.parse(fs.readFileSync(path.join(s.root, 'pids.json'), 'utf8'));
  assert.equal(alive(pids.leader), false);
  assert.equal(alive(pids.child), false);
});

test('9: 중단 요청 → 에이전트가 띄운 자식까지 사라진 뒤 ABORTED', async () => {
  const s = setup(({ root }) => ({ ...ok, impl: { result: implOk(), sleepMs: 30000, child: path.join(root, 'pids.json') } }));
  const run = E.runTask(s.id, { dataDir: s.dataDir });
  const pf = path.join(s.root, 'pids.json');
  await waitFor(() => fs.existsSync(pf));
  const pids = JSON.parse(fs.readFileSync(pf, 'utf8'));
  assert.ok(alive(pids.child));
  const ab = E.abortTask(s.id, { dataDir: s.dataDir });
  const st = await run;
  const st2 = await ab;
  assert.equal(st.status, 'ABORTED');
  assert.equal(st2.status, 'ABORTED');
  assert.equal(alive(pids.leader), false);
  assert.equal(alive(pids.child), false);
  assert.equal(st.calls[0].status, 'aborted');
  assert.equal(load(s.dataDir, s.id).runner, null);
});

test('9: BLOCKED 작업 중단은 바로 ABORTED, 중단할 수 없는 상태는 거부', async () => {
  const s = setup({ ...ok, impl: { result: { ...implOk(), blocked: true, blockedReason: '막힘' } } });
  await E.runTask(s.id, { dataDir: s.dataDir });
  const st = await E.abortTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'ABORTED');
  await assert.rejects(E.abortTask(s.id, { dataDir: s.dataDir }), E.UserError);
  await assert.rejects(E.retryTask(s.id, { dataDir: s.dataDir }), E.UserError);
});

test('9: 다시 시도는 막힌 단계부터 (완료된 호출은 다시 부르지 않음)', async () => {
  const s = setup({ ...ok, med: { raw: '형식 아님' } });
  let st = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.blocked?.code, 'format');
  const before = st.calls.length;
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(ok));
  st = await E.retryTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY');
  assert.equal(st.blocked, null);
  const added = st.calls.slice(before).map((c) => c.role);
  assert.deepEqual(added, ['med']);
  assert.equal(st.calls.filter((c) => c.role === 'impl').length, 1);
});

test('9: 엔진이 죽었다 새로 뜨면 진행 중 호출이 있던 작업은 BLOCKED(재시작으로 끊김)', async () => {
  const s = setup(({ root }) => ({ ...ok, impl: { result: implOk(), sleepMs: 30000, child: path.join(root, 'pids.json') } }));
  const engineUrl = new URL('../src/engine.js', import.meta.url).href;
  const runner = spawn(process.execPath, ['--input-type=module', '-e', `const E = await import(${JSON.stringify(engineUrl)}); await E.runTask(${JSON.stringify(s.id)}, { dataDir: ${JSON.stringify(s.dataDir)} });`], {
    env: process.env,
    stdio: 'ignore',
  });
  const pf = path.join(s.root, 'pids.json');
  await waitFor(() => fs.existsSync(pf));
  await waitFor(() => load(s.dataDir, s.id).calls[0]?.pgid);
  const pids = JSON.parse(fs.readFileSync(pf, 'utf8'));
  runner.kill('SIGKILL');
  await new Promise((r) => runner.once('exit', r));
  assert.ok(alive(pids.leader), '엔진만 죽고 에이전트 그룹은 남음');
  const changed = await E.recover({ dataDir: s.dataDir });
  assert.deepEqual(changed, [s.id]);
  const st = load(s.dataDir, s.id);
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'restart');
  assert.equal(st.blocked.label, '재시작으로 끊김');
  assert.equal(st.calls[0].status, 'interrupted');
  assert.equal(st.runner, null);
  await waitFor(() => !alive(pids.leader) && !alive(pids.child), 5000);
  // 실행 중인(살아 있는) 엔진의 작업은 건드리지 않는다
  assert.deepEqual(await E.recover({ dataDir: s.dataDir }), []);
});
