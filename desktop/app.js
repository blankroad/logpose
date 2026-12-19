// 데스크톱 앱 본체. 서버(로컬 모드)나 ssh 터널(원격 모드)을 준비하고, 창은 자식 프로세스(window.js)로 띄운다.
// 창의 네이티브 루프가 서버·터널 I/O를 막지 않게 하려는 것이다. 주소는 IPC로 넘긴다.
//
//   LOGPOSE_DESKTOP_WINDOW      창 스크립트 바꾸기 (시험용 대역). {type:'open', url}을 받고, 열리면 {type:'shown'}을 보낸다
//   LOGPOSE_DESKTOP_DIALOG=0    시작 오류를 표준 오류로만
//   LOGPOSE_DESKTOP_LOGIN_PATH  1이면 항상, 0이면 안 함: 로그인 셸의 PATH 읽기 (기본은 터미널 없이 시작됐을 때만)
import { fork } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_USAGE, AppUsage, configPath, readConfig, resolveApp, saveConfig } from '../src/appconfig.js';
import { autoInstall, packedInfo } from '../src/install.js';
import { otherProgram, probe } from '../src/probe.js';
import { NO_DISPLAY, NO_WEBVIEW, noDisplay, webviewInstalled, WINDOWS_SERVER } from '../src/up.js';
import { showError } from './dialog.js';
import { claimInstance, instanceAddress } from './instance.js';
import { loginShellPath, mergePath } from './login-path.js';
import { createTunnel, freePort } from './tunnel.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const log = (line) => console.log(`logpose: ${line}`);

/** 사용자에게 보일 시작 오류 (종료 코드 1) */
class AppError extends Error {}

function wantsLoginPath(env) {
  if (process.platform === 'win32' || env.LOGPOSE_DESKTOP_LOGIN_PATH === '0') return false;
  return env.LOGPOSE_DESKTOP_LOGIN_PATH === '1' || (!process.stdin.isTTY && !process.stdout.isTTY);
}

/** 로컬 모드: 응답하는 서버가 있으면 그대로 쓰고, 없으면 이 프로세스에서 띄운다 → 자기 서버 또는 null */
async function localServer(port, env) {
  const check = async () => {
    const r = await probe(port);
    if (r.state === 'other') throw new AppError(otherProgram(port, r.reason));
    return r.state === 'logpose';
  };
  if (await check()) {
    log(`떠 있는 서버를 씀: http://127.0.0.1:${port} (창을 닫아도 끄지 않음)`);
    return null;
  }
  if (process.platform === 'win32') throw new AppError(WINDOWS_SERVER);
  // serve와 같은 규칙. 포장 앱은 실행 폴더가 정해지지 않으므로(Finder면 /) 홈 아래를 기본으로 한다
  const dataDir = path.resolve(env.LOGPOSE_DATA || (packedInfo(ROOT) ? path.join(os.homedir(), '.logpose', 'data') : 'data'));
  const { startServer } = await import('../src/server.js');
  try {
    const srv = await startServer({ dataDir, port });
    log(`${srv.url} (데이터 폴더 ${dataDir}, 창을 닫으면 서버도 끔)`);
    return srv;
  } catch (e) {
    if (e.code === 'EADDRINUSE' && (await check())) return null; // 확인과 시작 사이에 다른 서버가 떴다
    throw new AppError(`서버를 띄울 수 없음: ${e.message}`);
  }
}

/** 창을 띄우고 닫힐 때까지 기다린다 → 오류 문장 또는 null */
function runWindow(url, env, { onChild, onShown }) {
  return new Promise((resolve) => {
    const child = fork(env.LOGPOSE_DESKTOP_WINDOW || path.join(here, 'window.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env });
    let error = null;
    child.on('message', (m) => {
      if (m?.type === 'error') error = String(m.message);
      if (m?.type === 'shown') onShown();
    });
    child.on('error', (e) => resolve(`창을 띄울 수 없음: ${e.message}`));
    child.on('exit', (code, signal) => {
      if (error) return resolve(error);
      const closed = code === 0 || ['SIGTERM', 'SIGINT', 'SIGHUP'].includes(signal);
      return resolve(closed ? null : `창 프로세스가 비정상으로 끝남 (${signal || `종료 코드 ${code}`})`);
    });
    child.send({ type: 'open', url, title: 'logpose' }, () => {}); // 바로 끝난 창은 exit가 알린다
    onChild(child);
  });
}

/** 앱을 끝까지 돌린다 → 종료 코드 */
export async function runApp(argv, { env = process.env } = {}) {
  if (argv.some((a) => a === '--help' || a === '-h')) {
    console.log(APP_USAGE);
    return 0;
  }
  process.stdout.on('error', () => {}); // 출력을 받던 쪽이 먼저 끝나도 창은 유지한다
  let o;
  try {
    const file = configPath(env);
    o = resolveApp(argv, readConfig(file));
    if (o.save) {
      saveConfig(file, o.save);
      log(`설정 저장: ${file}`);
    }
  } catch (e) {
    if (e instanceof AppUsage) {
      await showError(e.message, { env });
      return 2;
    }
    await showError(`설정 파일을 쓸 수 없음: ${e.message}`, { env });
    return 1;
  }

  let child = null;
  let tunnel = null;
  let srv = null;
  let stopping = false;
  const closeWindow = () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 2000).unref();
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      if (stopping) process.exit(1);
      stopping = true;
      tunnel?.stop();
      closeWindow();
    });
  }
  process.on('exit', () => tunnel?.killNow()); // 어떤 길로 끝나도 ssh를 남기지 않는다

  let ready = false; // logpose up에 알릴 상태: 창이 열렸거나, 창과 상관없이 도는 남의 서버를 쓴다
  const instance = await claimInstance(instanceAddress(o), () => child?.connected && child.send({ type: 'focus' }), { isReady: () => ready });
  if (!instance) {
    log('이미 실행 중 — 그 창을 앞으로 가져옴');
    return 0;
  }
  let failure = null;
  try {
    if (!webviewInstalled(ROOT, env)) throw new AppError(NO_WEBVIEW);
    if (!env.LOGPOSE_DESKTOP_WINDOW && noDisplay(env)) throw new AppError(NO_DISPLAY);
    if (wantsLoginPath(env)) {
      const p = await loginShellPath({ env });
      if (p) env.PATH = mergePath(p, env.PATH);
    }
    let port = o.port;
    if (o.mode === 'local') {
      srv = await localServer(port, env);
      ready = !srv;
    } else {
      port ||= await freePort();
      tunnel = createTunnel({ target: o.remote, remotePort: o.remotePort, localPort: port, env, log });
      log(`${o.remote}에 SSH 터널 여는 중 (127.0.0.1:${port} → ${o.remote}의 127.0.0.1:${o.remotePort})`);
      try {
        if (!stopping) await tunnel.open({ timeoutMs: o.timeoutMs });
      } catch (e) {
        throw new AppError(e.message);
      }
    }
    if (!stopping) {
      setImmediate(() => autoInstall({ root: ROOT, log }));
      const error = await runWindow(`http://127.0.0.1:${port}/`, env, { onChild: (c) => (child = c), onShown: () => (ready = true) });
      if (error && !stopping) throw new AppError(error);
    }
  } catch (e) {
    failure = e instanceof AppError ? e.message : e.stack || String(e);
  }
  // 오류 대화 상자를 기다리기 전에 모두 놓는다: 그동안 다시 실행하면 새로 시작할 수 있어야 한다.
  // 소켓은 마지막에 놓는다: 소켓이 없는데 이 앱의 서버가 응답하는 순간이 없어야 logpose up이 속지 않는다.
  if (srv) ready = false;
  const gone = tunnel ? await tunnel.stop() : true;
  await srv?.close();
  instance.close();
  if (!gone) log('ssh 프로세스가 사라진 것을 확인하지 못함');
  if (failure) await showError(failure, { env });
  return failure || !gone ? 1 : 0;
}
