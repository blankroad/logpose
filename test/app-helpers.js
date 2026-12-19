// 데스크톱 앱 시험 공용: 임시 HOME, 창·ssh 대역, 자식 프로세스 정리. 실제 창·ssh·사용자 홈은 쓰지 않는다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alive, tmpdir, waitFor } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(here, '..');
export const MAIN = path.join(ROOT, 'desktop', 'main.js');

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** 임시 HOME과 대역을 쓰는 환경. 앱이 띄운 것은 시험이 끝날 때 모두 정리한다 */
export function appEnv(t, extra = {}) {
  const dir = tmpdir();
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const ssh = path.join(dir, 'ssh');
  fs.writeFileSync(ssh, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'fake-ssh.js')}" "$@"\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOGPOSE_DATA: path.join(dir, 'data'),
    LOGPOSE_DESKTOP_WINDOW: path.join(here, 'fake-window.js'),
    LOGPOSE_DESKTOP_DIALOG: '0',
    LOGPOSE_DESKTOP_LOGIN_PATH: '0',
    LOGPOSE_SSH_BIN: ssh,
    FAKE_WINDOW_OUT: path.join(dir, 'window.json'),
    FAKE_SSH_LOG: path.join(dir, 'ssh.jsonl'),
    FAKE_SSH_FAIL: path.join(dir, 'ssh-fail'),
    ...extra,
  };
  if (!('LOGPOSE_APP_CONFIG' in extra)) delete env.LOGPOSE_APP_CONFIG;
  const sshRuns = () => {
    try {
      return fs.readFileSync(env.FAKE_SSH_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
  t.after(() => {
    const w = readJson(env.FAKE_WINDOW_OUT);
    for (const pid of [w?.ppid, w?.pid, ...sshRuns().map((r) => r.pid)]) {
      if (pid && pid !== process.pid && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
  return {
    dir,
    home,
    env,
    sshRuns,
    config: path.join(home, '.logpose', 'app.json'),
    window: () => readJson(env.FAKE_WINDOW_OUT),
    /** 창 대역이 주소를 받아 열어 볼 때까지 */
    opened: () => waitFor(() => readJson(env.FAKE_WINDOW_OUT)?.url && readJson(env.FAKE_WINDOW_OUT), 20_000),
  };
}

/** node 스크립트를 띄운다 → { proc, out(), done: Promise<{code, signal, out, err}> } */
export function start(t, script, args, { env, cwd } = {}) {
  const proc = spawn(process.execPath, [script, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  proc.stdout.on('data', (d) => (out += d));
  proc.stderr.on('data', (d) => (err += d));
  const done = new Promise((resolve) => proc.on('exit', (code, signal) => setTimeout(() => resolve({ code, signal, out, err }), 30)));
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    // up이 떼어 띄운 앱은 시험이 중간에 실패해도 정리한다 (SIGTERM이면 앱이 창과 소켓까지 치운다)
    const app = Number(/앱 시작 \(pid (\d+)\)/.exec(err)?.[1]);
    if (!app || !alive(app)) return;
    process.kill(app, 'SIGTERM');
    await waitFor(() => !alive(app), 5000).catch(() => process.kill(app, 'SIGKILL'));
  });
  return { proc, out: () => out, err: () => err, done };
}
