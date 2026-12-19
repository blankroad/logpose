// A1 수정 1차 #3: 시작 실패 대화 상자가 열린 동안 다시 실행하면 "이미 실행 중"이 아니라 새로 시작한다.
// 대화 상자는 PATH 앞에 둔 대역(osascript·zenity)이 시험이 풀어 줄 때까지 쥐고 있는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { probe } from '../src/probe.js';
import { startServer } from '../src/server.js';
import { appEnv, freePort, MAIN, start } from './app-helpers.js';
import { waitFor } from './helpers.js';

function withDialog(t) {
  const s = appEnv(t);
  const bins = path.join(s.dir, 'dialogs');
  const shown = path.join(s.dir, 'dialog.txt');
  const release = path.join(s.dir, 'release');
  fs.mkdirSync(bins);
  for (const n of ['osascript', 'zenity']) {
    fs.writeFileSync(path.join(bins, n), `#!/bin/sh\necho "$@" > "${shown}"\nwhile [ ! -e "${release}" ] && [ -d "${s.dir}" ]; do sleep 0.05; done\n`, { mode: 0o755 });
  }
  const env = { ...s.env, PATH: `${bins}:${process.env.PATH}` };
  delete env.LOGPOSE_DESKTOP_DIALOG;
  t.after(() => fs.writeFileSync(release, ''));
  return { ...s, dialogEnv: env, dialogOpen: () => waitFor(() => fs.existsSync(shown)), release: () => fs.writeFileSync(release, '') };
}

test('수정 1차 #3: 로컬 — 창 실패 대화 상자 중에 서버·단일 실행이 풀려 재시도가 새로 시작한다', async (t) => {
  const s = withDialog(t);
  const bad = path.join(s.dir, 'bad.js');
  fs.writeFileSync(bad, "process.once('message', () => process.send({ type: 'error', message: '창 실패 대역' }, () => process.exit(2)));\n");
  const port = await freePort();
  const args = ['--local', '--port', String(port)];
  const first = start(t, MAIN, args, { env: { ...s.dialogEnv, LOGPOSE_DESKTOP_WINDOW: bad } });
  await s.dialogOpen();
  assert.equal((await probe(port)).state, 'absent', '실패한 앱의 서버는 이미 꺼졌다');
  const second = start(t, MAIN, args, { env: s.env });
  const w = await Promise.race([s.opened(), second.done]);
  assert.equal(w.status, 200, JSON.stringify(w));
  assert.doesNotMatch(second.out(), /이미 실행 중/);
  assert.equal(first.proc.exitCode, null, '첫 앱의 대화 상자는 아직 열려 있다');
  // 첫 앱이 끝나도 두 번째 앱의 단일 실행 표시는 남는다
  s.release();
  const r = await first.done;
  assert.equal(r.code, 1);
  assert.match(r.err, /창 실패 대역/);
  const third = await start(t, MAIN, args, { env: s.env }).done;
  assert.equal(third.code, 0);
  assert.match(third.out, /이미 실행 중/);
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await second.done).code, 0);
});

test('수정 1차 #3: 원격 — ssh 실패 대화 상자 중의 재시도도 새 터널로 시작한다', async (t) => {
  const s = withDialog(t);
  const srv = await startServer({ dataDir: path.join(s.dir, 'remote'), port: 0 });
  t.after(() => srv.close());
  const args = ['--remote', `fake-retry-${process.pid}`, '--remote-port', String(srv.port)];
  fs.writeFileSync(s.env.FAKE_SSH_FAIL, 'Permission denied (publickey).\n');
  const first = start(t, MAIN, args, { env: s.dialogEnv });
  await s.dialogOpen();
  fs.rmSync(s.env.FAKE_SSH_FAIL);
  const second = start(t, MAIN, args, { env: s.env });
  const w = await Promise.race([s.opened(), second.done]);
  assert.equal(w.status, 200, JSON.stringify(w));
  assert.equal(s.sshRuns().length, 2);
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await second.done).code, 0);
  s.release();
  assert.equal((await first.done).code, 1);
});
