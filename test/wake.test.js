// 메인 에이전트 깨우기: 작업이 멈추면 작업을 맡긴 에이전트의 Herdr 패인에 알린다. herdr·에이전트는 가짜.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as S from '../src/store.js';
import { startServer } from '../src/server.js';
import { loadWake } from '../src/wake.js';
import { allMet, implOk, makeRepo, medNone, setupFake, sleep, taskFile, tmpdir, waitFor } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const LP = path.join(here, '..', 'skills', 'logpose', 'scripts', 'lp.mjs');
const PANE = 'w1:p1';
const ME = { HERDR_ENV: '1', HERDR_SESSION: 'todo', HERDR_PANE_ID: PANE };

function lp(port, env, ...argv) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [LP, '--port', String(port), ...argv], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

async function setup(t, { impl = {}, herdr = {} } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, { impl: { result: implOk(), write: { 'x.txt': '1' }, sleepMs: 400, ...impl }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  const hf = path.join(root, 'herdr.json');
  const setHerdr = (o) => fs.writeFileSync(hf, JSON.stringify({ session: 'todo', agents: { [PANE]: { agent: 'claude', terminal_id: 'term_1', agent_status: 'idle' } }, ...o }));
  setHerdr(herdr);
  Object.assign(process.env, { LOGPOSE_HERDR_BIN: path.join(here, 'fake-herdr.mjs'), FAKE_HERDR: hf });
  const file = path.join(root, 'task.json');
  fs.writeFileSync(file, JSON.stringify(taskFile(repo)));
  const start = () => startServer({ dataDir: env.LOGPOSE_DATA, port: 0, wakeRetryMs: 100 });
  const s = { root, repo, file, dir: env.LOGPOSE_DATA, setHerdr, start, srv: await start() };
  s.prompts = () => (fs.existsSync(`${hf}.log`) ? fs.readFileSync(`${hf}.log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[3] === 'prompt') : []);
  s.last = (id = 'T-0001') => loadWake(s.dir, id)?.last;
  t.after(() => s.srv.close());
  return s;
}

test('깨우기: Herdr 안에서 만든 작업이 끝나면 그 패인에 한 번 알린다 (기다리지 않아도)', async (t) => {
  const s = await setup(t);
  const r = await lp(s.srv.port, ME, 'create', s.file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /깨우기: 작업이 멈추면 logpose가 이 패인\(claude, todo w1:p1\)에 알린다 — 기다리지 말고 턴을 끝낸다/);
  assert.doesNotMatch(r.out, /다음: lp wait/);
  await waitFor(() => s.last()?.result === 'sent', 15000);
  await sleep(300);
  assert.equal(s.prompts().length, 1);
  const [, session, , , pane, text] = s.prompts()[0];
  assert.deepEqual([session, pane], ['todo', PANE]);
  assert.match(text, /^\[logpose 자동 알림\] T-0001 통합 준비됨 · 조건 충족 4\/4\./);
  assert.match(text, new RegExp(`lp --port ${s.srv.port} status T-0001`));
  assert.match(text, /사용자의 결정이 아니다/);
  assert.doesNotMatch(text, /\n|시험 작업/, '한 줄이고 작업 글은 넣지 않는다');
  assert.match((await lp(s.srv.port, {}, 'status', 'T-0001')).out, /^깨우기: claude \(Herdr todo w1:p1\) · 알림 보냄$/m);
});

test('깨우기: Herdr 밖이면 출력과 동작이 전과 같고, 에이전트가 없는 패인이면 직접 기다리라고 알린다', async (t) => {
  const s = await setup(t);
  let r = await lp(s.srv.port, {}, 'create', s.file);
  assert.match(r.out, /\n다음: lp wait T-0001\n$/);
  assert.equal(loadWake(s.dir, 'T-0001'), null);
  assert.equal((await lp(s.srv.port, {}, 'wake', 'T-0001')).code, 1);
  s.setHerdr({ agents: {} });
  r = await lp(s.srv.port, ME, 'create', s.file);
  assert.equal(r.code, 0);
  assert.match(r.out, /다음: lp wait T-0002\n깨우기: 등록 못 함 — Herdr 패인 w1:p1에 에이전트가 없음\. lp wait T-0002를 네 백그라운드 명령으로 건다/);
  await waitFor(() => S.load(s.dir, 'T-0002').status === 'READY', 15000);
  assert.deepEqual(s.prompts(), []);
});

test('깨우기: 메인이 승인 창에 막혀 있으면 받을 수 있을 때까지 다시 보낸다', async (t) => {
  const s = await setup(t);
  await lp(s.srv.port, ME, 'create', s.file);
  s.setHerdr({ agents: { [PANE]: { agent: 'claude', terminal_id: 'term_1', agent_status: 'blocked' } } });
  await waitFor(() => s.last()?.reason, 15000);
  assert.equal(s.last().result, 'waiting');
  assert.match((await lp(s.srv.port, {}, 'status', 'T-0001')).out, /알림 못 보냄, 다시 시도 중 \(에이전트가 승인·질문 창에서 기다리는 중\)/);
  s.setHerdr({});
  await waitFor(() => s.last()?.result === 'sent', 5000);
});

test('깨우기: 패인이 다른 터미널로 바뀌었으면 보내지 않고 실패로 남긴다', async (t) => {
  const s = await setup(t);
  await lp(s.srv.port, ME, 'create', s.file);
  s.setHerdr({ agents: { [PANE]: { agent: 'codex', terminal_id: 'term_2', agent_status: 'idle' } } });
  await waitFor(() => s.last()?.result === 'failed', 15000);
  assert.match(s.last().reason, /다른 터미널/);
  assert.deepEqual(s.prompts(), []);
});

test('깨우기: 스스로 중단한 패인에는 알리지 않고, 다른 곳(화면)에서 중단하면 알린다', async (t) => {
  const s = await setup(t, { impl: { sleepMs: 20000 } });
  await lp(s.srv.port, ME, 'create', s.file);
  assert.equal((await lp(s.srv.port, ME, 'abort', 'T-0001')).code, 0);
  await sleep(300);
  assert.deepEqual(s.prompts(), []);
  await lp(s.srv.port, ME, 'create', s.file);
  assert.equal((await lp(s.srv.port, {}, 'abort', 'T-0002')).code, 0);
  await waitFor(() => s.last('T-0002')?.result === 'sent', 5000);
  assert.match(s.prompts()[0][5], /T-0002 중단됨/);
});

test('깨우기: 막힌 뒤 다시 시도하면 그다음 멈춤도 알린다', async (t) => {
  const s = await setup(t, { impl: { result: { ...implOk(), blocked: true, blockedReason: '의존성' }, sleepMs: 600 } });
  await lp(s.srv.port, ME, 'create', s.file);
  await waitFor(() => s.last()?.result === 'sent', 10000);
  const r = await lp(s.srv.port, ME, 'retry', 'T-0001');
  assert.match(r.out, /깨우기: 작업이 멈추면/);
  await waitFor(() => s.last()?.result === 'sent', 10000);
  assert.equal(s.prompts().length, 2);
  assert.match(s.prompts().at(-1)[5], /T-0001 막힘 · /);
});

test('깨우기: 서버가 꺼질 때와 Herdr가 없을 때 못 보낸 알림은 다음 시작에 보낸다', async (t) => {
  const s = await setup(t, { impl: { sleepMs: 20000 } });
  await lp(s.srv.port, ME, 'create', s.file);
  s.setHerdr({ down: true });
  await s.srv.stop();
  assert.equal(S.load(s.dir, 'T-0001').status, 'BLOCKED');
  assert.equal(s.last().result, 'waiting');
  s.setHerdr({});
  s.srv = await s.start();
  await waitFor(() => s.last()?.result === 'sent', 5000);
  assert.match(s.prompts()[0][5], /T-0001 막힘 · 재시작으로 끊김/);
});
