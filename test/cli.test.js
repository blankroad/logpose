// 완료 조건 11: CLI (create·list·show·abort·retry·import, 종료 코드 0·1·2)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { load } from '../src/store.js';
import { allMet, BIN, finding, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir, waitFor } from './helpers.js';

/** CLI 한 번 → { code, out, err } */
function cli(args, { input, env } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(input ?? '');
  });
}

const ok = {
  impl: { result: implOk('구현함'), write: { 'c1.txt': '1\n' } },
  rev1: { result: { ...allMet(), findings: [finding('s', 'C1', 'nonblocking', '문체 지적')] } },
  rev2: { result: allMet() },
  med: { result: { decisions: [{ finding: 'R1-1-1', decision: 'record', criterion: null, reason: '기록' }], fixes: [], summary: '' } },
};

function setup(scenario = ok, over = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  const file = path.join(root, 'task.json');
  fs.writeFileSync(file, JSON.stringify(taskFile(repo, over)));
  return { root, repo, env, file, data: env.LOGPOSE_DATA };
}

test('11: create <파일> → id 출력 후 끝까지 실행, READY면 0', async () => {
  const s = setup();
  const r = await cli(['create', s.file], { env: s.env });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.split('\n')[0], 'T-0001');
  assert.match(r.out, /READY/);
  assert.equal(load(s.data, 'T-0001').status, 'READY');
});

test('11: create - (표준 입력), 작업 파일 오류는 2', async () => {
  const s = setup();
  let r = await cli(['create', '-'], { env: s.env, input: fs.readFileSync(s.file) });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.split('\n')[0], 'T-0001');
  r = await cli(['create', '-'], { env: s.env, input: '{ not json' });
  assert.equal(r.code, 2);
  assert.match(r.err, /JSON/);
  const bad = taskFile(s.repo);
  delete bad.check;
  r = await cli(['create', '-'], { env: s.env, input: JSON.stringify(bad) });
  assert.equal(r.code, 2);
  assert.match(r.err, /check/);
  r = await cli(['create', path.join(s.root, 'none.json')], { env: s.env });
  assert.equal(r.code, 2);
  r = await cli(['create'], { env: s.env });
  assert.equal(r.code, 2);
  r = await cli(['frobnicate'], { env: s.env });
  assert.equal(r.code, 2);
});

test('11: BLOCKED로 끝나면 1, retry로 이어 가 READY면 0', async () => {
  const s = setup({ ...ok, med: { raw: 'x' } });
  let r = await cli(['create', s.file], { env: s.env });
  assert.equal(r.code, 1);
  assert.match(r.out, /BLOCKED\(형식 오류\)/);
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(ok));
  r = await cli(['retry', 'T-0001'], { env: s.env });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /READY/);
  r = await cli(['retry', 'T-0001'], { env: s.env });
  assert.equal(r.code, 2, 'READY는 다시 시도할 수 없음');
});

test('11: list, show (조건 표·회차 요약·남은 것)', async () => {
  const s = setup();
  await cli(['create', s.file], { env: s.env });
  let r = await cli(['list'], { env: s.env });
  assert.equal(r.code, 0);
  assert.match(r.out, /T-0001\s+READY/);
  assert.match(r.out, /시험 작업/);
  assert.match(r.out, /4\/4/);
  r = await cli(['show', 'T-0001'], { env: s.env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /완료 조건/);
  assert.match(r.out, /C1\s+review\s+met\s+met\s+3\/3/);
  assert.match(r.out, /C4\s+check\s+met\s+met\s+1\/1/);
  assert.match(r.out, /회차별 과정/);
  assert.match(r.out, /impl/);
  assert.match(r.out, /남은 것/);
  assert.match(r.out, /R1-1-1/);
  assert.match(r.out, /문체 지적/);
  r = await cli(['show', 'T-0099'], { env: s.env });
  assert.equal(r.code, 2);
});

test('11: abort <id> — 다른 프로세스에서 실행 중인 작업을 중단', async () => {
  const s = setup({ ...ok, impl: { result: implOk(), sleepMs: 30000, child: path.join(tmpdir(), 'p.json') } });
  const run = cli(['create', s.file], { env: s.env });
  await waitFor(() => load(s.data, 'T-0001')?.calls[0]?.pgid);
  const r = await cli(['abort', 'T-0001'], { env: s.env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /ABORTED/);
  const c = await run;
  assert.equal(c.code, 1);
  assert.equal(load(s.data, 'T-0001').status, 'ABORTED');
  assert.equal((await cli(['abort', 'T-0001'], { env: s.env })).code, 2);
});

test('11: import <id> --mode patch|branch', async () => {
  const s = setup();
  await cli(['create', s.file], { env: s.env });
  await cli(['create', s.file], { env: s.env });
  assert.equal((await cli(['import', 'T-0001'], { env: s.env })).code, 2);
  assert.equal((await cli(['import', 'T-0001', '--mode', 'zip'], { env: s.env })).code, 2);
  let r = await cli(['import', 'T-0001', '--mode', 'branch'], { env: s.env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /logpose\/T-0001/);
  r = await cli(['import', 'T-0002', '--mode', 'patch'], { env: s.env });
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(s.repo, 'c1.txt')));
  // 원본이 바뀐 뒤의 patch 거부는 1
  await cli(['create', s.file], { env: s.env });
  fs.writeFileSync(path.join(s.repo, 'c9.txt'), 'x');
  r = await cli(['import', 'T-0003', '--mode', 'patch'], { env: s.env });
  assert.equal(r.code, 1);
  assert.match(r.err, /원본/);
});
