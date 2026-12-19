// A1 완료 조건 8: logpose up — 떠 있으면 재사용, 없으면 앱을 띄우고 기다린다
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { probe } from '../src/probe.js';
import { startServer } from '../src/server.js';
import { launchPlan, up } from '../src/up.js';
import { appEnv, freePort, ROOT, start } from './app-helpers.js';
import { alive, BIN, sleep, waitFor } from './helpers.js';

/** up()을 이 프로세스에서 부른다 (플랫폼을 바꿔 보기 위해) */
async function upHere(argv, opts) {
  const out = [];
  const err = [];
  const code = await up(argv, { out: (l) => out.push(l), err: (l) => err.push(l), ...opts });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('8: 응답하는 서버가 있으면 running과 0, 아무것도 띄우지 않는다', async (t) => {
  const s = appEnv(t);
  const srv = await startServer({ dataDir: path.join(s.dir, 'd'), port: 0 });
  t.after(() => srv.close());
  const r = await start(t, BIN, ['up', '--port', String(srv.port)], { env: s.env }).done;
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), `logpose running: http://127.0.0.1:${srv.port}`);
  assert.equal(s.window(), null);
});

test('8: 없으면 앱을 떼어 띄우고 응답할 때까지 기다린다. 두 번째 up은 그 서버를 쓴다', async (t) => {
  const s = appEnv(t, { DISPLAY: ':0' });
  const port = await freePort();
  const [a, b] = await Promise.all([1, 2].map(() => start(t, BIN, ['up', '--port', String(port)], { env: s.env }).done));
  for (const r of [a, b]) {
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, new RegExp(`^logpose (started|running): http://127\\.0\\.0\\.1:${port}$`, 'm'));
  }
  const w = await s.opened();
  assert.ok(alive(w.ppid), 'up이 끝난 뒤에도 앱은 돈다');
  const again = await start(t, BIN, ['up', '--port', String(port)], { env: s.env }).done;
  assert.match(again.out, /^logpose running: /);
  assert.equal(s.window().pid, w.pid);
  process.kill(w.pid, 'SIGTERM');
  await waitFor(() => !alive(w.ppid));
});

/** 주소를 받고 ms 뒤에 열리거나(ok) 실패하는 창 대역 */
function slowWindow(s, ms, ok) {
  const file = path.join(s.dir, 'slow-window.js');
  const then = ok ? "process.send({ type: 'shown' })" : "process.send({ type: 'error', message: '창 초기화 실패 대역' }, () => process.exit(2))";
  fs.writeFileSync(
    file,
    `const fs = require('node:fs');
     process.on('SIGTERM', () => process.exit(0));
     process.on('disconnect', () => process.exit(0));
     process.on('message', (m) => m.type === 'open' && setTimeout(() => {
       fs.writeFileSync(process.env.FAKE_WINDOW_OUT, JSON.stringify({ pid: process.pid, ppid: process.ppid, url: m.url }));
       ${then};
     }, ${ms}));`,
  );
  s.env.LOGPOSE_DESKTOP_WINDOW = file;
}

test('수정 1차 #2: 서버가 잠깐 응답해도 창이 실패하면 started가 아니라 오류와 1 (동시에 부른 up도)', async (t) => {
  const s = appEnv(t, { DISPLAY: ':0' });
  slowWindow(s, 1200, false);
  const port = await freePort();
  const first = start(t, BIN, ['up', '--port', String(port)], { env: s.env });
  // 서버는 응답하지만 창은 아직인 때에 부른 두 번째 up
  await waitFor(() => /앱 시작/.test(first.err()));
  while ((await probe(port)).state !== 'logpose') await sleep(20);
  const second = start(t, BIN, ['up', '--port', String(port), '--timeout', '8'], { env: s.env });
  const a = await first.done;
  assert.equal(a.code, 1, a.out + a.err);
  assert.equal(a.out, '');
  assert.match(a.err, /창 초기화 실패 대역/);
  const b = await second.done;
  assert.equal(b.code, 1, b.out + b.err);
  assert.equal(b.out, '');
  assert.equal((await probe(port)).state, 'absent');
});

test('수정 1차 #2: started는 창이 열린 뒤에 나온다. 제한 시간 안에 창이 열리지 않으면 1', async (t) => {
  const s = appEnv(t, { DISPLAY: ':0' });
  slowWindow(s, 1000, true);
  let r = await start(t, BIN, ['up', '--port', String(await freePort())], { env: s.env }).done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /^logpose started: /);
  const w = s.window();
  assert.ok(w && alive(w.ppid), '그때 창이 열려 있다');
  process.kill(w.pid, 'SIGTERM');
  await waitFor(() => !alive(w.ppid));

  slowWindow(s, 60_000, true);
  const port = await freePort();
  r = await start(t, BIN, ['up', '--port', String(port), '--timeout', '2'], { env: s.env }).done;
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.out, '');
  assert.match(r.err, /2초/);
});

test('수정 1차 #2: 따로 띄운 서버는 그것을 쓰는 앱의 창이 아직이어도 바로 running', async (t) => {
  const s = appEnv(t);
  const srv = await startServer({ dataDir: path.join(s.dir, 'd'), port: 0 });
  t.after(() => srv.close());
  slowWindow(s, 60_000, true);
  const app = start(t, BIN, ['app', '--local', '--port', String(srv.port)], { env: s.env });
  await waitFor(() => /떠 있는 서버를 씀/.test(app.out()));
  const r = await start(t, BIN, ['up', '--port', String(srv.port), '--timeout', '3'], { env: s.env }).done;
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^logpose running: /);
  app.proc.kill('SIGTERM');
  assert.equal((await app.done).code, 0);
});

test('8: 화면 없는 Linux·웹뷰 없음은 앱을 띄우지 않고 serve를 안내한다', async (t) => {
  const s = appEnv(t);
  const { DISPLAY, WAYLAND_DISPLAY, ...env } = s.env;
  const port = String(await freePort());
  const launch = () => assert.fail('앱을 띄우면 안 된다');
  let r = await upHere(['--port', port], { env, platform: 'linux', launch });
  assert.equal(r.code, 1);
  assert.match(r.err, /화면이 없어 앱을 띄울 수 없습니다.*Herdr 패인에서 `logpose serve/s);
  const { LOGPOSE_DESKTOP_WINDOW, ...bare } = env;
  r = await upHere(['--port', port], { env: { ...bare, DISPLAY: ':0' }, platform: 'linux', root: s.dir, launch });
  assert.equal(r.code, 1);
  assert.match(r.err, /창 모듈이 설치되지 않.*`logpose serve/s);
  r = await upHere(['--port', port], { env, platform: 'win32', launch });
  assert.equal(r.code, 1);
  assert.match(r.err, /WSL/);
});

test('8: 다른 프로그램이 쓰는 포트, 앱 시작 실패, 제한 시간 초과는 종료 코드 1. 인수 오류는 2', async (t) => {
  const s = appEnv(t, { DISPLAY: ':0' });
  const other = http.createServer((_, res) => res.end('hi'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => {
    other.closeAllConnections();
    other.close();
  });
  let r = await start(t, BIN, ['up', '--port', String(other.address().port)], { env: s.env }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /logpose가 아닌/);

  // 앱이 바로 끝나면 그 이유를 보인다
  fs.mkdirSync(path.dirname(s.config), { recursive: true });
  fs.writeFileSync(s.config, '{ broken');
  r = await start(t, BIN, ['up', '--port', String(await freePort())], { env: s.env }).done;
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(s.config), r.err);

  const slow = path.join(s.dir, 'slow.js');
  fs.writeFileSync(slow, 'setTimeout(() => {}, 4000);\n');
  const { spawn } = await import('node:child_process');
  const launch = (_, __, o) => spawn(process.execPath, [slow], o);
  r = await upHere(['--port', String(await freePort()), '--timeout', '1'], { env: s.env, launch });
  assert.equal(r.code, 1);
  assert.match(r.err, /1초/);

  for (const a of [['--port', '0'], ['--port', 'x'], ['--timeout', '0'], ['--what']]) {
    assert.equal((await start(t, BIN, ['up', ...a], { env: s.env }).done).code, 2, a.join(' '));
  }
});

test('8: 무엇을 띄우나 — 체크아웃은 node desktop/main.js, 포장 앱은 그 실행기', () => {
  const args = ['--local', '--port', '4777'];
  const main = path.join(ROOT, 'desktop', 'main.js');
  assert.deepEqual(launchPlan({ root: ROOT, port: 4777, execPath: '/n', platform: 'darwin', packed: null }), { program: '/n', args: [main, ...args] });
  const root = path.resolve('/a/logpose.app/Contents/Resources/app');
  assert.deepEqual(launchPlan({ root, port: 4777, execPath: '/n', platform: 'darwin', packed: { platform: 'darwin', launcher: '../../MacOS/logpose' } }), {
    program: path.resolve('/a/logpose.app/Contents/MacOS/logpose'), args,
  });
  const win = launchPlan({ root, port: 4777, execPath: 'C:\\l\\node.exe', platform: 'win32', packed: { platform: 'win32', launcher: '..\\logpose.vbs' } });
  assert.equal(win.program, 'C:\\l\\node.exe', 'Windows 포장 앱은 묶인 node로 바로 띄운다');
});
