// A1 완료 조건 4·5·6: 원격 모드 — ssh 터널, 실패 메시지, 재연결, --save (가짜 ssh + 창 대역)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createTunnel, reconnectDelay, sshCommand } from '../desktop/tunnel.js';
import { probe } from '../src/probe.js';
import { startServer } from '../src/server.js';
import { appEnv, asPlatform, freePort, MAIN, readJson, start } from './app-helpers.js';
import { alive, BIN, waitFor } from './helpers.js';

let seq = 0;
const host = () => `fake-${process.pid}-${(seq += 1)}`;

async function remoteServer(t, s) {
  const srv = await startServer({ dataDir: path.join(s.dir, 'remote'), port: 0 });
  t.after(() => srv.close());
  return srv;
}

test('4: 터널 → 창이 받은 주소로 API 성공 → 창 닫기 → ssh만 사라지고 원격 서버는 그대로', async (t) => {
  const s = appEnv(t);
  const srv = await remoteServer(t, s);
  const target = host();
  const app = start(t, BIN, ['app', '--remote', target, '--remote-port', String(srv.port)], { env: s.env });
  const w = await s.opened();
  assert.equal(w.status, 200);
  assert.deepEqual(w.body, { tasks: [] });
  const local = new URL(w.url).port;
  assert.notEqual(Number(local), srv.port);
  const [run] = s.sshRuns();
  assert.deepEqual(run.args.slice(-3), ['-L', `127.0.0.1:${local}:127.0.0.1:${srv.port}`, target]);
  for (const o of ['BatchMode=yes', 'ExitOnForwardFailure=yes', 'ServerAliveInterval=30']) assert.equal(run.args[run.args.indexOf(o) - 1], '-o', o);
  assert.ok(run.args.includes('-N'));
  assert.ok(alive(run.pid));
  process.kill(w.pid, 'SIGTERM');
  const r = await app.done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(alive(run.pid), false, 'ssh 프로세스가 사라졌다');
  assert.equal(s.sshRuns().length, 1, '닫은 뒤 다시 연결하지 않는다');
  assert.equal((await probe(srv.port)).state, 'logpose');
});

test('4: 준비 전에 ssh가 끝나면 표준 오류 끝줄을 보이고 종료 코드 1, 창은 열지 않는다', async (t) => {
  const s = appEnv(t);
  fs.writeFileSync(s.env.FAKE_SSH_FAIL, 'noise\nuser@box: Permission denied (publickey).\n');
  const r = await start(t, MAIN, ['--remote', host()], { env: s.env }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /Permission denied \(publickey\)/);
  assert.equal(s.window(), null);
});

test('4: 서버가 제한 시간 안에 응답하지 않으면 안내와 종료 코드 1, ssh도 정리한다', async (t) => {
  const s = appEnv(t);
  const target = host();
  const port = await freePort(); // 아무도 듣지 않는 원격 포트
  const r = await start(t, MAIN, ['--remote', target, '--remote-port', String(port), '--timeout', '1'], { env: s.env }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /원격 logpose 서버가 응답하지 않습니다/);
  assert.ok(r.err.includes(target) && r.err.includes(`127.0.0.1:${port}`) && r.err.includes('logpose serve'), r.err);
  assert.equal(s.window(), null);
  assert.equal(alive(s.sshRuns()[0].pid), false);
});

test('4: ssh 실행 파일이 없거나 로컬 포트가 쓰이면 그 이유와 종료 코드 1', async (t) => {
  const s = appEnv(t);
  const srv = await remoteServer(t, s);
  let r = await start(t, MAIN, ['--remote', host(), '--remote-port', String(srv.port), '--port', String(srv.port)], { env: s.env }).done;
  assert.equal(r.code, 1, '다른 logpose가 그 포트에서 응답해도 터널로 착각하지 않는다');
  assert.ok(r.err.includes(`127.0.0.1:${srv.port}`), r.err);
  r = await start(t, MAIN, ['--remote', host()], { env: { ...s.env, LOGPOSE_SSH_BIN: path.join(s.dir, 'no-ssh') } }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /no-ssh/);
  assert.equal(s.window(), null);
});

test('4: 창이 열린 동안 ssh가 끝나면 같은 로컬 포트로 다시 열고, 창을 닫으면 멈춘다', async (t) => {
  const s = appEnv(t);
  const srv = await remoteServer(t, s);
  const app = start(t, MAIN, ['--remote', host(), '--remote-port', String(srv.port)], { env: s.env });
  const w = await s.opened();
  const local = Number(new URL(w.url).port);
  process.kill(s.sshRuns()[0].pid, 'SIGKILL');
  await waitFor(() => s.sshRuns().length === 2);
  await waitFor(() => /다시 연결됨/.test(app.out()));
  assert.equal((await probe(local)).state, 'logpose', '같은 포트로 다시 응답');
  assert.match(app.out(), /터널.*1초 뒤.*시도 1/);
  // 다시 끊긴 채 재연결이 실패하는 동안 창을 닫는다
  fs.writeFileSync(s.env.FAKE_SSH_FAIL, 'ssh: connect to host box port 22: Network is unreachable\n');
  process.kill(s.sshRuns()[1].pid, 'SIGKILL');
  await waitFor(() => s.sshRuns().length === 3);
  await waitFor(() => /Network is unreachable.*2초 뒤/.test(app.out()));
  process.kill(w.pid, 'SIGTERM');
  const r = await app.done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(s.sshRuns().length, 3);
  assert.ok(s.sshRuns().every((x) => !alive(x.pid)));
});

test('4: 앱이 신호를 받아도 ssh와 창을 정리한다 (연결 중 포함)', async (t) => {
  const s = appEnv(t);
  const app = start(t, MAIN, ['--remote', host(), '--remote-port', String(await freePort())], { env: s.env });
  await waitFor(() => s.sshRuns().length === 1);
  app.proc.kill('SIGTERM');
  await app.done;
  assert.equal(alive(s.sshRuns()[0].pid), false);
  assert.equal(s.window(), null);
});

test('4: 재연결 간격 1·2·5·10·30초, 그 뒤 30초 반복. 실패가 이어져도 계속 시도한다', async (t) => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map((n) => reconnectDelay(n)), [1000, 2000, 5000, 10000, 30000, 30000, 30000]);
  const s = appEnv(t);
  const srv = await remoteServer(t, s);
  const lines = [];
  const tunnel = createTunnel({ target: 'x', remotePort: srv.port, localPort: await freePort(), env: s.env, log: (l) => lines.push(l), delays: [10, 20] });
  t.after(() => tunnel.stop());
  await tunnel.open({ timeoutMs: 10_000 });
  fs.writeFileSync(s.env.FAKE_SSH_FAIL, 'down\n');
  process.kill(s.sshRuns()[0].pid, 'SIGKILL');
  await waitFor(() => s.sshRuns().length >= 5);
  fs.rmSync(s.env.FAKE_SSH_FAIL);
  await waitFor(() => lines.some((l) => /다시 연결됨/.test(l)));
  const tries = lines.filter((l) => /시도 \d+/.test(l)).length;
  assert.equal(tries, s.sshRuns().length - 1, '시도마다 한 줄');
  assert.equal(await tunnel.stop(), true);
});

test('4: ssh 실행 파일 고르기', () => {
  assert.equal(sshCommand({ env: { LOGPOSE_SSH_BIN: '/x/ssh' } }), '/x/ssh');
  assert.equal(sshCommand({ env: {}, platform: 'linux' }), 'ssh');
  const win = { env: { SystemRoot: 'C:\\Windows' }, platform: 'win32' };
  assert.equal(sshCommand({ ...win, exists: () => true }), 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');
  assert.equal(sshCommand({ ...win, exists: () => false }), 'ssh.exe');
});

test('두 번 켜면 창도 터널도 둘이고, 각자 자기 것만 닫는다', async (t) => {
  const [a, b] = [appEnv(t), appEnv(t)];
  const srv = await remoteServer(t, a);
  const args = ['--remote', host(), '--remote-port', String(srv.port)];
  const apps = [a, b].map((s) => start(t, MAIN, args, { env: s.env }));
  const [wa, wb] = await Promise.all([a.opened(), b.opened()]);
  assert.deepEqual([wa.status, wb.status], [200, 200]);
  assert.notEqual(wa.url, wb.url);
  process.kill(wa.pid, 'SIGTERM');
  assert.equal((await apps[0].done).code, 0);
  assert.equal(alive(a.sshRuns()[0].pid), false);
  assert.ok(alive(wb.pid) && alive(b.sshRuns()[0].pid), '다른 앱의 창과 터널은 그대로');
  assert.equal((await probe(Number(new URL(wb.url).port))).state, 'logpose');
  process.kill(wb.pid, 'SIGTERM');
  assert.equal((await apps[1].done).code, 0);
  assert.equal(alive(b.sshRuns()[0].pid), false);
});

test('5: --save 뒤에는 인수 없이 같은 원격으로 연다', async (t) => {
  const s = appEnv(t);
  const srv = await remoteServer(t, s);
  const target = host();
  let app = start(t, BIN, ['app', '--remote', target, '--remote-port', String(srv.port), '--save'], { env: s.env });
  let w = await s.opened();
  assert.deepEqual(readJson(s.config), { remote: target, remotePort: srv.port });
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await app.done).code, 0);

  fs.rmSync(s.env.FAKE_WINDOW_OUT);
  app = start(t, MAIN, [], { env: s.env });
  w = await s.opened();
  assert.equal(w.status, 200);
  assert.equal(s.sshRuns().at(-1).args.at(-1), target);
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await app.done).code, 0);
});

test('4: ssh 실패 대화 상자가 열린 동안 다시 켜면 새 터널과 창으로 시작한다 (Windows 대역)', async (t) => {
  const s = appEnv(t);
  const srv = await remoteServer(t, s);
  // 대화 상자 대역: PATH 앞의 powershell.exe가 시험이 풀어 줄 때까지 끝나지 않는다
  const bins = path.join(s.dir, 'dialogs');
  const shown = path.join(s.dir, 'dialog.txt');
  const release = path.join(s.dir, 'release');
  fs.mkdirSync(bins);
  fs.writeFileSync(path.join(bins, 'powershell.exe'), `#!/bin/sh\necho "$LOGPOSE_DIALOG_TEXT" > "${shown}"\nwhile [ ! -e "${release}" ] && [ -d "${s.dir}" ]; do sleep 0.05; done\n`, { mode: 0o755 });
  t.after(() => fs.writeFileSync(release, ''));
  const env = { ...s.env, PATH: `${bins}:${process.env.PATH}` };
  delete env.LOGPOSE_DESKTOP_DIALOG;
  const [flag, preload] = asPlatform('win32');
  const run = () => start(t, flag, [preload, MAIN, '--remote', 'fake-retry', '--remote-port', String(srv.port)], { env });

  fs.writeFileSync(s.env.FAKE_SSH_FAIL, 'Permission denied (publickey).\n');
  const first = run();
  await waitFor(() => fs.existsSync(shown) && /Permission denied/.test(fs.readFileSync(shown, 'utf8')));
  fs.rmSync(s.env.FAKE_SSH_FAIL);
  const second = run();
  const w = await Promise.race([s.opened(), second.done]);
  assert.equal(w.status, 200, JSON.stringify(w));
  assert.equal(s.sshRuns().length, 2);
  assert.equal(first.proc.exitCode, null, '첫 앱의 대화 상자는 아직 열려 있다');
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await second.done).code, 0);
  fs.writeFileSync(release, '');
  const r = await first.done;
  assert.equal(r.code, 1);
  assert.match(r.err, /Permission denied/);
});

test('4: logpose가 아닌 응답은 준비로 보지 않는다', async (t) => {
  const s = appEnv(t);
  const other = http.createServer((_, res) => res.end('{"ok":true}'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => {
    other.closeAllConnections();
    other.close();
  });
  const r = await start(t, MAIN, ['--remote', host(), '--remote-port', String(other.address().port), '--timeout', '1'], { env: s.env }).done;
  assert.equal(r.code, 1);
  assert.match(r.err, /응답하지 않습니다/);
  assert.equal(s.window(), null);
});
