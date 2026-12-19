// 단일 실행 (Loom desktop/instance.mjs 방식). 첫 앱이 사용자별 로컬 소켓(Windows는 named pipe)을 연다.
// 같은 대상의 다음 실행은 거기에 접속해 창을 앞으로 가져와 달라고 하고 끝난다.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 대상(로컬: 포트, 원격: ssh 대상 + 원격 포트)마다 하나인 소켓 이름 */
export function instanceAddress(o, { platform = process.platform, env = process.env } = {}) {
  const target = o.mode === 'remote' ? ['remote', o.remote, o.remotePort] : ['local', o.port];
  const key = createHash('sha256').update(JSON.stringify([os.userInfo().username, ...target])).digest('hex').slice(0, 16);
  if (platform === 'win32') return `\\\\.\\pipe\\logpose-app-${key}`;
  // 소켓 경로는 104바이트쯤이 한도라 짧게 둔다
  return path.join(env.XDG_RUNTIME_DIR || os.tmpdir(), `logpose-app-${key}.sock`);
}

/**
 * 앞의 앱에 묻는다. what: 'focus'(창을 앞으로) | 'status'(상태만)
 * → 'ready'(창이 열림) | 'starting'(아직 시작 중) | 'absent'(듣는 앱 없음) | 'error'
 */
export function askInstance(address, what, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = net.connect(address);
    const done = (v) => {
      clearTimeout(timer);
      s.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done('starting'), timeoutMs); // 접속은 되는데 답이 늦다: 살아 있다
    s.on('connect', () => s.write(`${what}\n`));
    s.on('data', (d) => done(String(d).startsWith('ready') ? 'ready' : 'starting'));
    s.on('error', (e) => done(['ENOENT', 'ECONNREFUSED'].includes(e.code) ? 'absent' : 'error'));
    s.on('close', () => done('absent'));
  });
}

function listen(address, { onFocus, isReady }) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((s) => {
      s.on('error', () => {});
      s.once('data', (d) => {
        if (String(d).startsWith('focus')) onFocus();
        s.end(isReady() ? 'ready\n' : 'starting\n');
      });
    });
    server.once('error', reject);
    server.listen(address, () => resolve(server));
  });
}

/** 첫 앱이면 { close() }, 이미 실행 중이면(창을 앞으로 가져오게 했다) null. isReady: 창이 열렸나 (묻는 쪽에 알린다) */
export async function claimInstance(address, onFocus, { isReady = () => true, timeoutMs = 1500, settleMs = 150 } = {}) {
  const inode = () => (address.startsWith('\\\\') ? undefined : fs.statSync(address, { throwIfNoEntry: false })?.ino);
  for (let i = 0; ; i += 1) {
    try {
      const server = await listen(address, { onFocus, isReady });
      return { close: () => server.close() }; // 소켓 파일은 node가 닫으면서 지운다
    } catch (e) {
      // 동시에 시작하면 EEXIST로도 온다
      if (!['EADDRINUSE', 'EEXIST'].includes(e.code) || i === 9) throw e;
      const asked = inode();
      let state = await askInstance(address, 'focus', timeoutMs);
      if (state === 'absent') {
        // 막 시작해 아직 듣지 않는 앱일 수 있으니 한 번 더 묻는다
        await sleep(settleMs);
        state = await askInstance(address, 'focus', timeoutMs);
      }
      if (state === 'ready' || state === 'starting') return null;
      if (asked !== undefined) await removeStale(address, () => inode() === asked);
    }
  }
}

/**
 * 죽은 앱이 남긴 소켓을 지운다. 동시에 시작한 앱들이 서로의 새 소켓을 지우지 않게, 잠금 폴더를 만든 하나만
 * 물어본 그 파일이 그대로인지 다시 보고 지운다. 나머지는 잠깐 기다렸다가 처음부터 다시 묻는다.
 */
async function removeStale(address, unchanged) {
  const lock = `${address}.lock`;
  try {
    fs.mkdirSync(lock);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // 잠금을 쥔 채 죽은 앱이 있었으면 치운다 (정상이면 1ms도 걸리지 않는다)
    const st = fs.statSync(lock, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > 5000) fs.rmSync(lock, { recursive: true, force: true });
    await sleep(50);
    return;
  }
  try {
    if (unchanged()) fs.rmSync(address, { force: true });
  } finally {
    fs.rmdirSync(lock);
  }
}
