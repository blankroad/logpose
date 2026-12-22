// V3 수정 1차 #1·#3: README의 실행 예시와 API 설명이 실제 셸·서버 동작과 맞는다. 에이전트는 가짜.
import test from 'node:test';
import assert from 'node:assert/strict';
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
  assert.ok(lines.some((l) => l.endsWith('logpose.js serve')), '서버 띄우기 예시가 있음');
  for (const l of lines) assert.ok(!/[|<>]/.test(l), `셸이 파이프·리다이렉트로 해석하는 글자: ${l}`);
  // 지금 있는 logpose 명령만 안내한다
  const commands = lines.map((l) => /^(?:node bin\/logpose\.js|logpose) (\S+)/.exec(l)?.[1]).filter(Boolean);
  for (const c of commands) assert.ok(['serve', 'app', 'install'].includes(c), c);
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

test('L13 C4: README API 표의 모든 행은 이스케이프하지 않은 | 기준 2칸 (값 설명의 |는 \\|)', () => {
  const lines = README.split('\n');
  const start = lines.indexOf('| 요청 | 응답 |');
  assert.ok(start >= 0, 'API 표');
  const rows = [];
  for (let i = start + 2; i < lines.length && lines[i].startsWith('|'); i++) rows.push(lines[i]);
  assert.ok(rows.length >= 10, `API 표 행 ${rows.length}개`);
  for (const r of rows) {
    const cells = r.split(/(?<!\\)\|/).slice(1, -1);
    assert.equal(cells.length, 2, r.slice(0, 80));
  }
});
