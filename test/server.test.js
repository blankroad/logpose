// V2 완료 조건 1·2·9: API 모양(404·403·400 포함), 백그라운드 실행, abort·retry·import, 로그 이어 받기, diff, serve 명령과 재시작 처리.
// 서버는 127.0.0.1의 빈 포트(0). 에이전트는 가짜(test/fake-agent.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { load } from '../src/store.js';
import { startServer } from '../src/server.js';
import { alive, allMet, BIN, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir, waitFor } from './helpers.js';
import { twoRounds } from './v2-fixture.js';
import * as R from '../ui/render.js';

const H = { 'x-todo-client': '1', 'content-type': 'application/json' };

async function api(base, p, { method = 'GET', body, headers = method === 'POST' ? H : {} } = {}) {
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text, type: r.headers.get('content-type') };
}

async function until(base, id, pred, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await api(base, `/api/tasks/${id}`);
    if (r.status === 200 && pred(r.json)) return r.json;
    if (Date.now() > end) throw new Error(`대기 시간 초과: ${id} ${r.json?.status}`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

async function setup(scenario = twoRounds()) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  const srv = await startServer({ dataDir: env.LOGPOSE_DATA, port: 0 });
  return { root, repo, env, srv, base: srv.url, data: env.LOGPOSE_DATA };
}

test('1: POST /api/tasks → 201 id, 백그라운드 실행 → READY. 목록·상세·호출·로그·diff 모양', async (t) => {
  const s = await setup();
  t.after(() => s.srv.close());
  assert.match(s.base, /^http:\/\/127\.0\.0\.1:\d+$/);
  let r = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.id, 'T-0001');
  const id = r.json.id;
  const d = await until(s.base, id, (j) => j.status === 'READY');

  // 목록
  r = await api(s.base, '/api/tasks');
  assert.equal(r.status, 200);
  assert.match(r.type, /application\/json/);
  const [row] = r.json.tasks;
  for (const k of ['id', 'title', 'status', 'statusText', 'round', 'maxRounds', 'met', 'total', 'elapsedMs', 'usd', 'usdUnknown']) assert.ok(k in row, k);
  assert.deepEqual([row.id, row.status, row.round, row.maxRounds, row.met, row.total], [id, 'READY', 2, 3, 4, 4]);

  // 상세: 작업 파일, 회차, 호출 요약, 조건 표, 지적, 회차 요약, 남은 것 두 목록
  assert.equal(d.task.title, '시험 작업');
  assert.equal(d.rounds.length, 2);
  assert.equal(d.calls.length, 10);
  assert.deepEqual(d.conditions.map((c) => [c.id, c.now.status]), [['C1', 'met'], ['C2', 'met'], ['C3', 'met'], ['C4', 'met']]);
  assert.equal(d.conditions[1].prev.status, 'unmet');
  assert.deepEqual(d.findings.map((f) => [f.id, f.now]), [['R1-1-1', 'recorded'], ['R2-1-1', 'resolved']]);
  assert.ok(Array.isArray(d.remaining.toReady.waiting) && Array.isArray(d.remaining.outside));
  assert.equal(d.headline.waiting, '기다리는 것 없음 — 통합 준비됨');
  assert.deepEqual(d.changes.files.map((f) => [f.path, f.status, f.add, f.del, f.conditions]), [['c1.txt', 'A', 1, 0, ['C1']], ['c2.txt', 'A', 1, 0, ['C2']]]);

  // 호출 상세: 지시문, 구조화 반환, 출력 끝, 토큰·비용·시간
  r = await api(s.base, `/api/tasks/${id}/calls/1`);
  assert.equal(r.status, 200);
  assert.match(r.json.prompt, /^\[logpose role=impl round=1 attempt=1\]/);
  assert.equal(r.json.result.summary, 'c1 구현');
  assert.equal(r.json.call.role, 'impl');
  assert.ok(r.json.call.tokens.output > 0);
  assert.equal(typeof r.json.call.usd, 'number');
  assert.ok(r.json.call.ms >= 0);
  assert.ok(r.json.lines.some((l) => l.kind === 'end'), '출력 끝에 result 이벤트 줄');
  assert.ok(r.json.logSize > 0);
  // 검사 호출의 출력(원문 줄)도 읽는다
  r = await api(s.base, `/api/tasks/${id}/calls/2`);
  assert.equal(r.json.call.role, 'check');
  assert.deepEqual(r.json.result, { exit: 0, pass: true, tail: '' });

  // 로그 이어 받기
  r = await api(s.base, `/api/tasks/${id}/calls/1/log?from=0`);
  assert.equal(r.status, 200);
  assert.equal(r.json.from, 0);
  assert.equal(r.json.running, false);
  assert.deepEqual(r.json.lines.map((l) => l.kind), ['start', 'message', 'end']);
  assert.equal(r.json.next, r.json.size);
  const half = (await api(s.base, `/api/tasks/${id}/calls/1/log`)).json; // from 생략 = 0
  assert.equal(half.from, 0);
  const firstLen = Buffer.byteLength(fs.readFileSync(path.join(s.data, 'tasks', id, 'calls', '1.log'), 'utf8').split('\n')[0]) + 1;
  r = await api(s.base, `/api/tasks/${id}/calls/1/log?from=${firstLen}`);
  assert.deepEqual(r.json.lines.map((l) => l.kind), ['message', 'end']);
  assert.equal((await api(s.base, `/api/tasks/${id}/calls/1/log?from=-1`)).status, 400);
  assert.equal((await api(s.base, `/api/tasks/${id}/calls/1/log?from=abc`)).status, 400);

  // diff
  r = await api(s.base, `/api/tasks/${id}/diff`);
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.add, r.json.del, r.json.files.length], [2, 0, 2]);
  assert.match(r.json.patch, /\+\+\+ b\/c1\.txt/);
  r = await api(s.base, `/api/tasks/${id}/diff?file=c2.txt`);
  assert.equal(r.status, 200);
  assert.match(r.json.patch, /\+\+\+ b\/c2\.txt/);
  assert.doesNotMatch(r.json.patch, /c1\.txt/);
  assert.equal((await api(s.base, `/api/tasks/${id}/diff?file=none.txt`)).status, 404);

  // 404
  assert.equal((await api(s.base, '/api/tasks/T-0099')).status, 404);
  assert.equal((await api(s.base, `/api/tasks/${id}/calls/99`)).status, 404);
  assert.equal((await api(s.base, `/api/tasks/${id}/calls/99/log?from=0`)).status, 404);
  assert.equal((await api(s.base, '/api/tasks/T-0099/diff')).status, 404);
  assert.equal((await api(s.base, '/api/nothing')).status, 404);
  assert.equal((await api(s.base, '/api/tasks/T-0099/abort', { method: 'POST', body: {} })).status, 404);
  assert.equal((await api(s.base, '/../package.json')).status, 404);
});

test('1: POST 403(헤더 없음)·400(JSON 아님·필드별 오류)·413', async (t) => {
  const s = await setup();
  t.after(() => s.srv.close());
  let r = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo), headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 403);
  r = await api(s.base, '/api/tasks/T-0001/abort', { method: 'POST', body: {}, headers: { 'x-todo-client': '0' } });
  assert.equal(r.status, 403, '없는 작업이어도 헤더 검사가 먼저');
  assert.equal(fs.existsSync(path.join(s.data, 'tasks', 'T-0001.json')), false);

  r = await api(s.base, '/api/tasks', { method: 'POST', body: '{ not json' });
  assert.equal(r.status, 400);
  assert.equal(r.json.errors[0].field, '(전체)');
  const bad = taskFile(s.repo);
  delete bad.check;
  bad.roles.impl.model = '';
  bad.conditions[0].verify = 'x';
  r = await api(s.base, '/api/tasks', { method: 'POST', body: bad });
  assert.equal(r.status, 400);
  const fields = r.json.errors.map((e) => e.field).sort();
  assert.deepEqual(fields, ['check', 'conditions[0].verify', 'roles.impl.model']);
  assert.ok(r.json.errors.every((e) => e.message));
  r = await api(s.base, '/api/tasks', { method: 'POST', body: { ...taskFile(s.repo), repo: path.join(s.root, 'nope') } });
  assert.equal(r.status, 400);
  assert.equal(r.json.errors[0].field, 'repo');
  r = await api(s.base, '/api/tasks', { method: 'POST', body: JSON.stringify({ title: 'x'.repeat(1_100_000) }) });
  assert.equal(r.status, 413);
  assert.equal((await api(s.base, '/api/tasks')).json.tasks.length, 0);
});

test('1: abort(실행 중) · retry(BLOCKED → READY) · import(patch·branch, 409·400)', async (t) => {
  const pidFile = path.join(tmpdir(), 'p.json');
  const slow = { ...twoRounds(), impl: { result: implOk(), sleepMs: 30000, child: pidFile } };
  const s = await setup(slow);
  t.after(() => s.srv.close());
  // abort
  let r = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  const a = r.json.id;
  await waitFor(() => fs.existsSync(pidFile));
  const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  let d = await until(s.base, a, (j) => j.status === 'RUNNING');
  assert.deepEqual(d.running, ['impl']);
  assert.deepEqual(d.headline.actions.map((x) => x.op), ['abort']);
  r = await api(s.base, `/api/tasks/${a}/abort`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'ABORTED');
  assert.equal(alive(pids.child), false);
  r = await api(s.base, `/api/tasks/${a}/abort`, { method: 'POST', body: {} });
  assert.equal(r.status, 409, 'ABORTED는 다시 중단할 수 없음');
  assert.match(r.json.error, /ABORTED/);

  // retry: 중재 형식 오류로 BLOCKED → 시나리오를 고치고 다시 시도
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify({ impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { raw: 'x' } }));
  r = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  const b = r.json.id;
  d = await until(s.base, b, (j) => j.status === 'BLOCKED');
  assert.equal(d.blocked.label, '형식 오류');
  assert.equal((await api(s.base, `/api/tasks/${b}/import`, { method: 'POST', body: { mode: 'patch' } })).status, 409);
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify({ impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } }));
  r = await api(s.base, `/api/tasks/${b}/retry`, { method: 'POST', body: {} });
  assert.equal(r.status, 202, r.text);
  assert.equal(r.json.status, 'RUNNING');
  assert.equal(load(s.data, b).status === 'RUNNING' || load(s.data, b).status === 'READY', true, '응답 때 이미 RUNNING으로 저장');
  await until(s.base, b, (j) => j.status === 'READY');
  assert.equal((await api(s.base, `/api/tasks/${b}/retry`, { method: 'POST', body: {} })).status, 409);

  // import
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(twoRounds()));
  r = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  const c = r.json.id;
  await until(s.base, c, (j) => j.status === 'READY');
  assert.equal((await api(s.base, `/api/tasks/${c}/import`, { method: 'POST', body: { mode: 'zip' } })).status, 400);
  assert.equal((await api(s.base, `/api/tasks/${c}/import`, { method: 'POST', body: 'x' })).status, 400);
  r = await api(s.base, `/api/tasks/${c}/import`, { method: 'POST', body: { mode: 'branch' } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, 'DONE');
  assert.equal(r.json.imported.branch, `logpose/${c}`);
  r = await api(s.base, `/api/tasks/${c}/import`, { method: 'POST', body: { mode: 'branch' } });
  assert.equal(r.status, 409);
  // 원본이 바뀐 뒤 patch는 409 (ImportError)
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(twoRounds()));
  r = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  const e = r.json.id;
  await until(s.base, e, (j) => j.status === 'READY');
  fs.writeFileSync(path.join(s.repo, 'README.md'), '사용자 수정\n');
  r = await api(s.base, `/api/tasks/${e}/import`, { method: 'POST', body: { mode: 'patch' } });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /원본/);
});

test('6: 진행 중 호출의 로그를 from으로 이어 받는다 (running=true, 반쪽 줄은 다음 차례)', async (t) => {
  const s = await setup({ ...twoRounds(), impl: { result: implOk(), sleepMs: 1500 } });
  t.after(() => s.srv.close());
  const { json } = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  const log = path.join(s.data, 'tasks', json.id, 'calls', '1.log');
  await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('작업 중'));
  let r = await api(s.base, `/api/tasks/${json.id}/calls/1/log?from=0`);
  assert.equal(r.json.running, true);
  assert.deepEqual(r.json.lines.map((l) => l.text), ['시작 · 세션 fake-impl-1-1', '작업 중']);
  const next = r.json.next;
  await until(s.base, json.id, (j) => j.status === 'READY');
  r = await api(s.base, `/api/tasks/${json.id}/calls/1/log?from=${next}`);
  assert.equal(r.json.running, false);
  assert.deepEqual(r.json.lines.map((l) => l.kind), ['end']);
});

test('수정 1차 #5·#3: 진행 중 호출 상세는 반쪽 줄을 빼고 logNext부터 이어 받으면 한 줄로 / 같은 +/−로 내용이 바뀌면 변경 키가 바뀐다', async (t) => {
  const s = await setup({ ...twoRounds(), impl: { result: implOk(), write: { 'c1.txt': '1\n' }, sleepMs: 30000 } });
  t.after(() => s.srv.close());
  const { json } = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  const id = json.id;
  const log = path.join(s.data, 'tasks', id, 'calls', '1.log');
  await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('작업 중'));
  // #5: 상세를 처음 열기 전에 반쪽 이벤트가 이미 있다
  const before = fs.statSync(log).size;
  const ev = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '반쪽 메시지' }] } });
  fs.appendFileSync(log, ev.slice(0, 25));
  let r = await api(s.base, `/api/tasks/${id}/calls/1`);
  assert.equal(r.json.call.status, 'running');
  assert.deepEqual(r.json.lines.map((l) => l.text), ['시작 · 세션 fake-impl-1-1', '작업 중']);
  assert.equal(r.json.logNext, before, '완성된 줄 경계');
  assert.equal(r.json.logSize, before + 25);
  fs.appendFileSync(log, `${ev.slice(25)}\n`);
  r = await api(s.base, `/api/tasks/${id}/calls/1/log?from=${r.json.logNext}`);
  assert.deepEqual(r.json.lines.map((l) => [l.kind, l.text]), [['message', '반쪽 메시지']]);

  // #3: 같은 +1 −0이지만 내용이 다르다
  const d1 = (await api(s.base, `/api/tasks/${id}`)).json;
  assert.deepEqual(d1.changes.files.map((f) => [f.path, f.add, f.del]), [['c1.txt', 1, 0]]);
  fs.writeFileSync(path.join(d1.workspace, 'c1.txt'), '9\n');
  const d2 = (await api(s.base, `/api/tasks/${id}`)).json;
  assert.deepEqual(d2.changes.files.map((f) => [f.path, f.add, f.del]), [['c1.txt', 1, 0]]);
  assert.notEqual(R.changesKey(d1.changes), R.changesKey(d2.changes));
  r = await api(s.base, `/api/tasks/${id}/diff?file=c1.txt`);
  assert.match(r.json.patch, /^\+9$/m);
  assert.equal((await api(s.base, `/api/tasks/${id}/abort`, { method: 'POST', body: {} })).json.status, 'ABORTED');
});

test('수정 2차 #1: 64KiB보다 긴 미완성 이벤트가 있는 채 진행 중 호출 상세를 열고, 완성 뒤 logNext부터 받으면 그 이벤트가 한 줄로 한 번', async (t) => {
  const s = await setup({ ...twoRounds(), impl: { result: implOk(), sleepMs: 30000 } });
  t.after(() => s.srv.close());
  const { json } = await api(s.base, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  const id = json.id;
  const log = path.join(s.data, 'tasks', id, 'calls', '1.log');
  await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('작업 중'));
  const before = fs.statSync(log).size;
  const ev = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `긴 메시지 ${'y'.repeat(70 * 1024)}` }] } });
  fs.appendFileSync(log, ev.slice(0, ev.length - 10));
  let r = await api(s.base, `/api/tasks/${id}/calls/1`);
  assert.equal(r.json.call.status, 'running');
  assert.equal(r.json.logNext, before, '완성된 줄 경계(창 밖)');
  assert.ok(!r.json.lines.some((l) => l.text.includes('yyy')), '반쪽 이벤트를 원문 줄로 보이지 않음');
  fs.appendFileSync(log, `${ev.slice(-10)}\n`);
  r = await api(s.base, `/api/tasks/${id}/calls/1/log?from=${r.json.logNext}`);
  assert.equal(r.json.lines.length, 1);
  assert.equal(r.json.lines[0].kind, 'message');
  assert.match(r.json.lines[0].text, /^긴 메시지 y+/);
  assert.equal((await api(s.base, `/api/tasks/${id}/abort`, { method: 'POST', body: {} })).json.status, 'ABORTED');
});

test('8: 화면 파일 — / 는 index.html, render.js·app.js·style.css·아이콘', async (t) => {
  const s = await setup();
  t.after(() => s.srv.close());
  let r = await api(s.base, '/');
  assert.equal(r.status, 200);
  assert.match(r.type, /text\/html/);
  assert.match(r.text, /<script type="module" src="\/app\.js">/);
  assert.doesNotMatch(r.text, /https?:\/\//, '외부 요청 없음');
  for (const [p, type] of [['/app.js', /javascript/], ['/render.js', /javascript/], ['/style.css', /text\/css/], ['/favicon.svg', /svg/]]) {
    r = await api(s.base, p);
    assert.equal(r.status, 200, p);
    assert.match(r.type, type, p);
  }
  assert.equal((await api(s.base, '/nope.js')).status, 404);
});

// ───────────── 2: serve 명령 ─────────────

function serve(env, args = ['--port', '0']) {
  const p = spawn(process.execPath, [BIN, 'serve', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  const ready = new Promise((resolve, reject) => {
    p.stdout.on('data', (d) => {
      out += d;
      if (out.includes('\n')) resolve(out);
    });
    p.on('exit', (code) => reject(new Error(`serve가 끝남 (${code}): ${err}`)));
  });
  return { p, ready, err: () => err };
}

function cli(args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
}

test('2: serve --port 0 → 주소 한 줄, 서버를 띄운 채 CLI create로 만든 작업도 목록에 보임, 잘못된 포트는 2', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, twoRounds());
  const sv = serve(env);
  t.after(() => sv.p.kill('SIGKILL'));
  const line = await sv.ready;
  const m = /^logpose: (http:\/\/127\.0\.0\.1:(\d+))\n$/.exec(line);
  assert.ok(m, line);
  assert.notEqual(m[2], '0');
  const base = m[1];
  assert.deepEqual((await api(base, '/api/tasks')).json.tasks, []);
  const file = path.join(root, 'task.json');
  fs.writeFileSync(file, JSON.stringify(taskFile(repo)));
  const c = await cli(['create', file], env);
  assert.equal(c.code, 0, c.out);
  const { tasks } = (await api(base, '/api/tasks')).json;
  assert.deepEqual(tasks.map((x) => [x.id, x.status]), [['T-0001', 'READY']]);
  // SIGTERM이면 닫고 0
  const code = await new Promise((resolve) => {
    sv.p.on('exit', resolve);
    sv.p.kill('SIGTERM');
  });
  assert.equal(code, 0);
  const bad = await cli(['serve', '--port', 'abc'], env);
  assert.equal(bad.code, 2);
});

test('2: 재시작 처리 — 실행하던 프로세스가 죽은 작업은 serve 시작 때 BLOCKED(재시작으로 끊김), 남은 에이전트 그룹 정리', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const pidFile = path.join(root, 'p.json');
  const env = setupFake(root, { ...twoRounds(), impl: { result: implOk(), sleepMs: 30000, child: pidFile } });
  const file = path.join(root, 'task.json');
  fs.writeFileSync(file, JSON.stringify(taskFile(repo)));
  const run = spawn(process.execPath, [BIN, 'create', file], { env: { ...process.env, ...env }, stdio: 'ignore' });
  await waitFor(() => fs.existsSync(pidFile) && load(env.LOGPOSE_DATA, 'T-0001')?.calls[0]?.leaderStart);
  const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((resolve) => {
    run.on('exit', resolve);
    run.kill('SIGKILL');
  });
  assert.equal(load(env.LOGPOSE_DATA, 'T-0001').status, 'RUNNING');
  assert.equal(alive(pids.leader), true, '가짜 에이전트는 따로 그룹이라 남아 있음');
  const sv = serve(env);
  t.after(() => sv.p.kill('SIGKILL'));
  const base = /^logpose: (\S+)/.exec(await sv.ready)[1];
  const d = (await api(base, '/api/tasks/T-0001')).json;
  assert.equal(d.status, 'BLOCKED');
  assert.equal(d.blocked.label, '재시작으로 끊김');
  assert.equal(d.calls[0].status, 'interrupted');
  assert.deepEqual(d.headline.actions.map((x) => x.op), ['retry', 'abort']);
  await waitFor(() => !alive(pids.leader) && !alive(pids.child));
});
