// 원격 모드의 ssh 터널: 띄우기, logpose 응답 확인, 끊기면 같은 로컬 포트로 다시 열기, 정리.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { reapGroup, signalGroup } from '../src/proc.js';
import { probe } from '../src/probe.js';

const win = process.platform === 'win32';
const RECONNECT_DELAYS = [1000, 2000, 5000, 10_000, 30_000];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** n번째(0부터) 재연결 전에 기다릴 시간. 마지막 값을 반복한다 */
export const reconnectDelay = (n, delays = RECONNECT_DELAYS) => delays[Math.min(n, delays.length - 1)];

export function sshCommand({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  if (env.LOGPOSE_SSH_BIN) return env.LOGPOSE_SSH_BIN;
  if (platform !== 'win32') return 'ssh';
  const openssh = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
  return exists(openssh) ? openssh : 'ssh.exe';
}

// ControlPath=none: 사용자의 ControlMaster로 연결을 공유하면 이 ssh가 끝나도 포트 전달이 마스터에 남는다
export const sshArgs = ({ target, localPort, remotePort }) => [
  '-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ControlPath=none',
  '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, target,
];

/** 127.0.0.1의 포트를 잠깐 열어 본다 → 열린 포트 번호. 쓰이는 포트면 던진다 */
export function freePort(port = 0) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(port, '127.0.0.1', () => {
      const actual = s.address().port;
      s.close(() => resolve(actual));
    });
  });
}

export function createTunnel({ target, remotePort, localPort, env = process.env, log = () => {}, delays = RECONNECT_DELAYS }) {
  let ssh = null; // { child, gone, why, exited }
  let stopped = false;
  let wake;
  const stopSignal = new Promise((r) => (wake = r));

  function launch() {
    const bin = sshCommand({ env });
    // POSIX에서는 자기 프로세스 그룹으로 띄운다: 터미널의 Ctrl+C를 앱이 받아 정리하고, ProxyCommand 같은 자식까지 끝낸다
    const child = spawn(bin, sshArgs({ target, localPort, remotePort }), { env, stdio: ['ignore', 'ignore', 'pipe'], detached: !win, windowsHide: true });
    const me = { child, gone: false, why: '', exited: null };
    let err = '';
    child.stderr.on('data', (d) => (err = (err + d).slice(-4000)));
    me.exited = new Promise((resolve) => {
      const closed = new Promise((r) => child.once('close', r));
      child.once('error', (e) => {
        me.gone = true;
        me.why = `${bin}를 실행할 수 없음 (${e.code || e.message})`;
        resolve();
      });
      child.once('exit', async (code, signal) => {
        me.gone = true;
        if (!win) signalGroup(child.pid, 'SIGKILL'); // ssh가 남긴 자식
        await Promise.race([closed, sleep(300)]); // 남은 표준 오류까지
        const lines = err.split(/\r?\n/).filter((l) => l.trim()).slice(-5);
        me.why = [...lines, ...(lines.length ? [] : [`ssh 종료 (${signal || `종료 코드 ${code}`})`])].join('\n');
        resolve();
      });
    });
    ssh = me;
    return me;
  }

  /** 터널로 logpose가 응답하면 true. ssh가 끝나거나 멈추거나 시간이 지나면 false */
  async function ready(me, timeoutMs = Infinity) {
    const end = Date.now() + timeoutMs;
    while (!stopped && !me.gone && Date.now() < end) {
      const r = await probe(localPort, { timeoutMs: Math.max(1, Math.min(2000, end - Date.now())) });
      if (r.state === 'logpose' && !me.gone) return !stopped;
      await Promise.race([me.exited, stopSignal, sleep(Math.min(timeoutMs === Infinity ? 1000 : 150, Math.max(1, end - Date.now())))]);
    }
    return false;
  }

  async function supervise() {
    let n = 0;
    while (!stopped) {
      await ssh.exited;
      if (stopped) return;
      const ms = reconnectDelay(n, delays);
      n += 1;
      log(`터널 끊김 (${ssh.why.split('\n').at(-1)}) — ${ms / 1000}초 뒤 다시 엶 (시도 ${n})`);
      await Promise.race([sleep(ms), stopSignal]);
      if (stopped) return;
      if (await ready(launch())) {
        log(`터널 다시 연결됨 (127.0.0.1:${localPort})`);
        n = 0;
      }
    }
  }

  return {
    /** 처음 연결. 준비되면 재연결 감시를 시작한다. 실패하면 이유를 담아 던진다 */
    async open({ timeoutMs }) {
      try {
        await freePort(localPort);
      } catch (e) {
        throw new Error(`로컬 포트 127.0.0.1:${localPort}를 쓸 수 없습니다 (${e.code}). --port로 다른 포트를 쓰거나 0(빈 포트)으로 두세요.`);
      }
      if (stopped) return;
      const me = launch();
      if (await ready(me, timeoutMs)) {
        supervise();
        return;
      }
      if (stopped) return;
      if (me.gone) {
        await me.exited;
        throw new Error(`${target}에 SSH로 연결할 수 없습니다.\n${me.why}`);
      }
      throw new Error(`원격 logpose 서버가 응답하지 않습니다: ${target}의 127.0.0.1:${remotePort}에서 \`logpose serve\`가 떠 있는지 확인하세요.`);
    },
    /** 재연결을 멈추고 ssh를 끝낸다 → 사라진 것을 확인했으면 true */
    async stop() {
      stopped = true;
      wake();
      if (!ssh || ssh.gone) return true;
      const { child, exited } = ssh;
      if (win) child.kill();
      else signalGroup(child.pid, 'SIGTERM');
      await Promise.race([exited, sleep(2000)]);
      if (ssh.gone) return true;
      if (!win) await reapGroup(child.pid);
      await Promise.race([exited, sleep(1000)]);
      return ssh.gone;
    },
    /** 프로세스가 끝날 때 동기로 부른다 */
    killNow() {
      if (!ssh || ssh.gone) return;
      if (win) ssh.child.kill();
      else signalGroup(ssh.child.pid, 'SIGKILL');
    },
  };
}
