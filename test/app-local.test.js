// 로컬 모드(떠 있는 서버에 창만 열기)와 창 프로세스 (창 대역)
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { probe } from '../src/probe.js';
import { startServer } from '../src/server.js';
import { appEnv, freePort, MAIN, ROOT, start } from './app-helpers.js';
import { alive, BIN, tmpdir, waitFor } from './helpers.js';

const listen = (server, port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port)));

async function localServer(t, s) {
  const srv = await startServer({ dataDir: path.join(s.dir, 'other'), port: 0 });
  t.after(() => srv.close());
  return srv;
}

test('로컬: 떠 있는 logpose 서버에 창만 열고, 창을 닫아도 서버는 그대로', async (t) => {
  const s = appEnv(t);
  const srv = await localServer(t, s);
  const app = start(t, BIN, ['app', '--local', '--port', String(srv.port)], { env: s.env });
  const w = await s.opened();
  assert.equal(w.url, `http://127.0.0.1:${srv.port}/`);
  assert.equal(w.title, 'logpose');
  assert.equal(w.status, 200);
  assert.deepEqual(w.body, { tasks: [] });
  assert.equal(w.ppid, app.proc.pid, '창은 앱의 자식 프로세스');
  assert.deepEqual(w.argv, [], '주소는 인수가 아니라 IPC로');
  process.kill(w.pid, 'SIGTERM');
  const r = await app.done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal((await probe(srv.port)).state, 'logpose');
});

test('로컬: 서버가 없으면 `logpose serve`를 먼저 띄우라는 오류와 1. 서버도 창도 만들지 않는다', async (t) => {
  const s = appEnv(t);
  const port = await freePort();
  const r = await start(t, MAIN, ['--local', '--port', String(port)], { env: s.env, cwd: s.dir }).done;
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /logpose serve/);
  assert.ok(r.err.includes(`127.0.0.1:${port}`), r.err);
  assert.equal(s.window(), null);
  assert.equal((await probe(port)).state, 'absent');
  assert.equal(fs.existsSync(s.env.LOGPOSE_DATA), false);
});

test('로컬: logpose가 아닌 프로그램이 쓰는 포트는 오류와 종료 코드 1', async (t) => {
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

test('창은 앱이 죽으면 같이 끝난다', async (t) => {
  const s = appEnv(t);
  const srv = await localServer(t, s);
  const app = start(t, MAIN, ['--local', '--port', String(srv.port)], { env: s.env });
  const w = await s.opened();
  app.proc.kill('SIGKILL');
  await app.done;
  await waitFor(() => !alive(w.pid));
});

/** node_modules 없는 사본: 설치 상태와 상관없이 "웹뷰 없음"을 만든다 */
function bareCopy() {
  const dir = tmpdir();
  for (const d of ['bin', 'src', 'ui', 'desktop', 'package.json']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  return dir;
}

test('1: 웹뷰가 없으면 터널을 만들기 전에 설치 안내와 종료 코드 1. 서버는 웹뷰 없이 돈다', async (t) => {
  const s = appEnv(t);
  delete s.env.LOGPOSE_DESKTOP_WINDOW;
  const dir = bareCopy();
  for (const args of [['--local', '--port', String(await freePort())], ['--remote', 'fake-none']]) {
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
  const srv = await localServer(t, s);
  const bad = path.join(s.dir, 'bad.js');
  fs.writeFileSync(bad, 'process.once("message", () => process.exit(3));\n');
  s.env.LOGPOSE_DESKTOP_WINDOW = bad;
  const r = await start(t, MAIN, ['--local', '--port', String(srv.port)], { env: s.env }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /창/);
});
