// V3 수정 1차 #1·#3: README의 실행 예시와 API 설명이 실제 셸·서버 동작과 맞는다. 에이전트는 가짜.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { implOk, makeRepo, setupFake, taskFile, tmpdir } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

/** ```bash 블록의 명령 줄 (줄 끝 # 설명은 뺌) */
function bashLines(md) {
  const out = [];
  for (const m of md.matchAll(/```bash\n([\s\S]*?)```/g)) {
    for (const l of m[1].split('\n')) {
      const cmd = l.replace(/\s+#.*$/, '').trim();
      if (cmd && !cmd.startsWith('#')) out.push(cmd);
    }
  }
  return out;
}

test('수정 1차 #1: README 실행 예시는 한 줄씩 그대로 셸에 붙여도 파이프·대체 표기가 없다', () => {
  const lines = bashLines(README);
  assert.ok(lines.some((l) => l.includes('import T-0001')), '가져오기 예시가 있음');
  for (const l of lines) assert.ok(!/[|<>]/.test(l), `셸이 파이프·리다이렉트로 해석하는 글자: ${l}`);
  // 셸 대역으로 실제 확인: node를 인수만 찍는 가짜로 두고 가져오기 줄을 sh로 실행 → 각 줄이 명령 하나로 끝난다
  const dir = tmpdir();
  fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\necho "node $*"\n');
  fs.chmodSync(path.join(dir, 'node'), 0o755);
  for (const l of lines.filter((x) => x.includes(' import '))) {
    const r = spawnSync('/bin/sh', ['-c', l], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:/usr/bin:/bin` } });
    assert.equal(r.status, 0, `${l}\n${r.stderr}`);
    assert.equal(r.stdout.trim(), l, '명령 하나로 그대로 실행');
    assert.match(l, /--mode (patch|branch)$/);
  }
  assert.ok(lines.some((l) => l.endsWith('--mode patch')) && lines.some((l) => l.endsWith('--mode branch')));
});

const H = { 'x-todo-client': '1', 'content-type': 'application/json' };

test('수정 1차 #3: README의 abort 응답·404·405 설명이 서버 동작과 같다', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, { impl: { result: { ...implOk(), blocked: true, blockedReason: 'x' } } });
  const srv = await startServer({ dataDir: env.LOGPOSE_DATA, port: 0 });
  t.after(() => srv.close());
  const req = (p, method = 'GET', body) => fetch(srv.url + p, { method, headers: method === 'POST' ? H : {}, body });

  // 서버 동작: 405는 /api/tasks의 GET·POST 밖과 화면 경로의 GET·HEAD 밖, /api/tasks/:id… 아래의 다른 메서드·경로는 404
  assert.equal((await req('/api/tasks', 'PUT')).status, 405);
  assert.equal((await req('/', 'DELETE')).status, 405);
  let r = await req('/api/tasks', 'POST', JSON.stringify(taskFile(repo)));
  assert.equal(r.status, 201);
  for (;;) {
    const d = await (await req('/api/tasks/T-0001')).json();
    if (d.status !== 'RUNNING') break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal((await req('/api/tasks/T-0001', 'DELETE')).status, 404);
  assert.equal((await req('/api/tasks/T-0001/abort', 'GET')).status, 404);
  // abort는 끝난 뒤의 실제 상태를 200으로 돌려준다 (BLOCKED → ABORTED)
  r = await req('/api/tasks/T-0001/abort', 'POST');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, 'ABORTED');

  // README가 그 규칙을 적는다
  const row = README.split('\n').find((l) => l.startsWith('| `POST /api/tasks/:id/abort`'));
  assert.ok(row, 'abort 행');
  assert.doesNotMatch(row, /\(ABORTED\) \|$/, 'ABORTED로 고정하지 않음');
  assert.match(row, /`status`/);
  assert.match(row, /BLOCKED/);
  assert.match(README, /405는 `\/api\/tasks`에 GET·POST 밖의 메서드, 화면 경로에 GET·HEAD 밖의 메서드/);
  assert.match(README, /`\/api\/tasks\/:id` 아래의 다른 메서드·경로는 404/);
});
