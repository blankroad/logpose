// A1 완료 조건 1·2·3·6: 로컬 모드, 창 프로세스, 단일 실행 (창 대역)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { instanceAddress } from '../desktop/instance.js';
import { probe } from '../src/probe.js';
import { startServer } from '../src/server.js';
import { appEnv, freePort, MAIN, ROOT, start } from './app-helpers.js';
import { alive, BIN, tmpdir, waitFor } from './helpers.js';

const listen = (server, port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port)));

test('3: 응답하는 서버가 없으면 서버를 띄우고, 창을 닫으면 그 서버를 끈다', async (t) => {
  const s = appEnv(t);
  const port = await freePort();
  const app = start(t, BIN, ['app', '--local', '--port', String(port)], { env: s.env });
  const w = await s.opened();
  assert.equal(w.url, `http://127.0.0.1:${port}/`);
  assert.equal(w.title, 'logpose');
  assert.equal(w.status, 200);
  assert.deepEqual(w.body, { tasks: [] });
  assert.equal(w.ppid, app.proc.pid, '창은 앱의 자식 프로세스');
  assert.deepEqual(w.argv, [], '주소는 인수가 아니라 IPC로');
  process.kill(w.pid, 'SIGTERM');
  const r = await app.done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal((await probe(port)).state, 'absent', '서버가 꺼짐');
});

test('3: 이미 떠 있는 logpose 서버는 다시 쓰고, 창을 닫아도 끄지 않는다', async (t) => {
  const s = appEnv(t);
  const srv = await startServer({ dataDir: path.join(s.dir, 'other'), port: 0 });
  t.after(() => srv.close());
  const app = start(t, MAIN, ['--local', '--port', String(srv.port)], { env: s.env });
  const w = await s.opened();
  assert.equal(w.status, 200);
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await app.done).code, 0);
  assert.equal((await probe(srv.port)).state, 'logpose');
  assert.equal(fs.existsSync(s.env.LOGPOSE_DATA), false, '자기 서버를 만들지 않았다');
});

test('3: logpose가 아닌 프로그램이 쓰는 포트는 오류와 종료 코드 1', async (t) => {
  const s = appEnv(t);
  for (const body of ['<html>hi</html>', '{"tasks":[{"id":7}]}', '{"items":[]}']) {
    const other = http.createServer((_, res) => res.end(body));
    const port = await listen(other);
    const r = await start(t, MAIN, ['--local', '--port', String(port)], { env: s.env }).done;
    other.closeAllConnections();
    other.close();
    assert.equal(r.code, 1, body);
    assert.match(r.err, /logpose가 아닌/);
    assert.ok(r.err.includes(String(port)));
  }
  assert.equal(s.window(), null);
});

test('3: 데이터 폴더는 serve와 같은 규칙 — LOGPOSE_DATA가 없으면 실행 폴더의 ./data', async (t) => {
  const s = appEnv(t);
  delete s.env.LOGPOSE_DATA;
  const cwd = tmpdir();
  const app = start(t, MAIN, ['--port', String(await freePort())], { env: s.env, cwd });
  const w = await s.opened();
  const { port } = new URL(w.url);
  const res = await fetch(`http://127.0.0.1:${port}/api/tasks`, { method: 'POST', headers: { 'x-todo-client': '1' }, body: '{}' });
  assert.equal(res.status, 400);
  assert.ok(app.out().includes(path.join(cwd, 'data')), app.out());
  app.proc.kill('SIGTERM');
  assert.equal((await app.done).code, 0);
  await waitFor(() => !alive(w.pid));
});

test('6: 같은 대상으로 다시 실행하면 앞의 창을 앞으로 가져오고 0으로 끝난다', async (t) => {
  const s = appEnv(t);
  const port = await freePort();
  const app = start(t, MAIN, ['--local', '--port', String(port)], { env: s.env });
  const w = await s.opened();
  const second = await start(t, MAIN, ['--local', '--port', String(port)], { env: s.env }).done;
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /이미 실행 중/);
  await waitFor(() => s.window()?.focus === 1);
  assert.equal(s.window().pid, w.pid, '두 번째 창을 만들지 않았다');
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await app.done).code, 0);
});

test('6: 앞의 앱이 죽어 남은 소켓은 다음 시작에서 바꿔 쓰고, 창은 앱이 죽으면 같이 끝난다', async (t) => {
  const s = appEnv(t);
  const port = await freePort();
  const app = start(t, MAIN, ['--local', '--port', String(port)], { env: s.env });
  const w = await s.opened();
  app.proc.kill('SIGKILL');
  await app.done;
  await waitFor(() => !alive(w.pid));
  assert.ok(fs.existsSync(instanceAddress({ mode: 'local', port })), '소켓 파일이 남았다');
  fs.rmSync(s.env.FAKE_WINDOW_OUT);
  const again = start(t, MAIN, ['--local', '--port', String(port)], { env: s.env });
  const w2 = await s.opened();
  process.kill(w2.pid, 'SIGTERM');
  assert.equal((await again.done).code, 0);
  assert.equal(fs.existsSync(instanceAddress({ mode: 'local', port })), false, '끝나면 소켓을 지운다');
});

test('6: 동시에 시작해도 하나만 실행을 맡고 나머지는 이미 실행 중 (남은 소켓이 있을 때도)', async (t) => {
  const dir = tmpdir('lp-');
  const script = path.join(dir, 'claim.mjs');
  fs.writeFileSync(
    script,
    `import { claimInstance } from ${JSON.stringify(new URL('../desktop/instance.js', import.meta.url).href)};
     process.on('message', async (address) => {
       try { process.send((await claimInstance(address, () => {})) ? 'claimed' : 'running'); } catch (e) { process.send(String(e.code || e)); }
     });
     process.send('up');`,
  );
  for (let round = 0; round < 4; round += 1) {
    const address = path.join(dir, `${round}.sock`);
    if (round % 2) {
      // 죽은 앱이 남긴 소켓
      const dead = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(address)}, () => process.kill(process.pid, 'SIGKILL'))`]);
      await new Promise((r) => dead.on('exit', r));
      assert.ok(fs.existsSync(address));
    }
    const procs = Array.from({ length: 5 }, () => spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
    t.after(() => procs.forEach((p) => p.kill('SIGKILL')));
    const next = (p) => new Promise((r) => p.once('message', r));
    await Promise.all(procs.map(next));
    const said = Promise.all(procs.map(next));
    for (const p of procs) p.send(address);
    assert.deepEqual((await said).sort(), ['claimed', 'running', 'running', 'running', 'running'], `${round}회`);
    procs.forEach((p) => p.kill('SIGKILL'));
  }
});

test('6: 소켓 이름은 모드·대상마다 다르고 길이 제한 안이다', () => {
  const a = [
    { mode: 'local', port: 4777 }, { mode: 'local', port: 4778 },
    { mode: 'remote', remote: 'b1', remotePort: 4777 }, { mode: 'remote', remote: 'b2', remotePort: 4777 }, { mode: 'remote', remote: 'b1', remotePort: 4778 },
  ].map((o) => instanceAddress(o));
  assert.equal(new Set(a).size, a.length);
  assert.ok(a.every((x) => x.length < 104), a[0]);
  // 로컬 포트·제한 시간은 대상이 아니다
  assert.equal(instanceAddress({ mode: 'remote', remote: 'b1', remotePort: 4777, port: 9 }), a[2]);
  assert.match(instanceAddress({ mode: 'local', port: 1 }, { platform: 'win32' }), /^\\\\\.\\pipe\\logpose-app-/);
});

/** node_modules 없는 사본: 설치 상태와 상관없이 "웹뷰 없음"을 만든다 */
function bareCopy() {
  const dir = tmpdir();
  for (const d of ['bin', 'src', 'ui', 'desktop', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  return dir;
}

test('1: 웹뷰가 없으면 서버·터널을 만들기 전에 설치 안내와 종료 코드 1. 서버는 웹뷰 없이 돈다', async (t) => {
  const s = appEnv(t);
  delete s.env.LOGPOSE_DESKTOP_WINDOW;
  const dir = bareCopy();
  for (const args of [['--local', '--port', String(await freePort())], ['--remote', `fake-none-${process.pid}`]]) {
    const r = await start(t, path.join(dir, 'bin', 'logpose.js'), ['app', ...args], { env: s.env }).done;
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /창 모듈이 설치되지 않았습니다/);
    assert.match(r.err, /npm ci/);
  }
  assert.deepEqual(s.sshRuns(), []);
  const serve = start(t, path.join(dir, 'bin', 'logpose.js'), ['serve', '--port', '0'], { env: s.env });
  const [, url] = await waitFor(() => /logpose: (http:\S+)\n/.exec(serve.out()));
  const res = await fetch(`${url}/api/tasks`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { tasks: [] });
  // serve는 주소를 출력한 뒤에 종료 처리기를 등록하므로 SIGTERM의 종료 코드는 여기서 정해지지 않는다. 확실히 끝내고 사라졌는지만 본다
  serve.proc.kill('SIGKILL');
  await serve.done;
  assert.equal((await probe(Number(new URL(url).port))).state, 'absent');
});

test('1·2: 창 프로세스(desktop/window.js)는 웹뷰가 없으면 이유를 부모에게 알린다', async (t) => {
  const dir = bareCopy();
  const p = spawn(process.execPath, [path.join(dir, 'desktop', 'window.js')], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => p.kill('SIGKILL'));
  const said = [];
  p.on('message', (m) => said.push(m));
  p.send({ type: 'open', url: 'http://127.0.0.1:1/', title: 'logpose' });
  const code = await new Promise((r) => p.on('exit', r));
  assert.notEqual(code, 0);
  assert.equal(said[0]?.type, 'error');
  assert.match(said[0].message, /창 모듈이 설치되지 않았습니다.*npm ci/);
});

test('1: 선택 의존성은 웹뷰 하나, 잠금 파일이 있고, 웹뷰를 불러오는 파일은 desktop/window.js뿐', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.optionalDependencies, { '@webviewjs/webview': '0.6.0' });
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.deepEqual(lock.packages[''].optionalDependencies, pkg.optionalDependencies);
  assert.equal(lock.packages['node_modules/@webviewjs/webview'].version, '0.6.0');
  const loads = [];
  for (const d of ['bin', 'src', 'desktop', 'ui', 'skills']) {
    for (const f of fs.readdirSync(path.join(ROOT, d), { recursive: true })) {
      if (/\.m?js$/.test(f) && /(import|require)\s*\(?[^;\n]*['"]@webviewjs/.test(fs.readFileSync(path.join(ROOT, d, f), 'utf8'))) loads.push(path.join(d, f));
    }
  }
  assert.deepEqual(loads, [path.join('desktop', 'window.js')]);
});

test('2: 창이 비정상으로 끝나면 성공으로 끝내지 않는다', async (t) => {
  const s = appEnv(t);
  const bad = path.join(s.dir, 'bad.js');
  fs.writeFileSync(bad, 'process.once("message", () => process.exit(3));\n');
  s.env.LOGPOSE_DESKTOP_WINDOW = bad;
  const port = await freePort();
  const r = await start(t, MAIN, ['--local', '--port', String(port)], { env: s.env }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /창/);
  assert.equal((await probe(port)).state, 'absent');
});
