// 데스크톱 앱 본체. 떠 있는 서버(로컬 모드)를 확인하거나 ssh 터널(원격 모드)을 열고, 창은 자식 프로세스(window.js)로 띄운다.
// 창의 네이티브 루프가 터널 I/O를 막지 않게 하려는 것이다. 주소는 IPC로 넘긴다.
//
//   LOGPOSE_DESKTOP_WINDOW      창 스크립트 바꾸기 (시험용 대역). {type:'open', url}을 받는다
//   LOGPOSE_DESKTOP_DIALOG=0    시작 오류를 표준 오류로만
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_USAGE, AppUsage, configPath, readConfig, resolveApp, saveConfig } from '../src/appconfig.js';
import { otherProgram, probe } from '../src/probe.js';
import { showError } from './dialog.js';
import { createTunnel, freePort } from './tunnel.js';
import { NO_WEBVIEW, webviewInstalled } from './webview2.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const log = (line) => console.log(`logpose: ${line}`);

/** 사용자에게 보일 시작 오류 (종료 코드 1) */
class AppError extends Error {}

const noDisplay = (env) => process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;

/** 로컬 모드: 이미 떠 있는 서버만 쓴다. 없으면 던진다 */
async function checkLocalServer(port) {
  const r = await probe(port);
  if (r.state === 'other') throw new AppError(otherProgram(port, r.reason));
  if (r.state === 'absent') {
    throw new AppError(`127.0.0.1:${port}에 logpose 서버가 없습니다. \`logpose serve\`를 먼저 띄우거나, 원격 서버면 \`--remote <ssh대상>\`으로 여세요.`);
  }
  log(`떠 있는 서버를 씀: http://127.0.0.1:${port} (창을 닫아도 끄지 않음)`);
}

/** 창을 띄우고 닫힐 때까지 기다린다 → 오류 문장 또는 null */
function runWindow(url, env, onChild) {
  return new Promise((resolve) => {
    const child = fork(env.LOGPOSE_DESKTOP_WINDOW || path.join(here, 'window.js'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env });
    let error = null;
    child.on('message', (m) => {
      if (m?.type === 'error') error = String(m.message);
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

  let failure = null;
  try {
    if (!webviewInstalled(ROOT, env)) throw new AppError(NO_WEBVIEW);
    if (!env.LOGPOSE_DESKTOP_WINDOW && noDisplay(env)) throw new AppError('화면이 없어 앱을 띄울 수 없습니다.');
    let port = o.port;
    if (o.mode === 'local') await checkLocalServer(port);
    else {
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
      const error = await runWindow(`http://127.0.0.1:${port}/`, env, (c) => (child = c));
      if (error && !stopping) throw new AppError(error);
    }
  } catch (e) {
    failure = e instanceof AppError ? e.message : e.stack || String(e);
  }
  // 오류 대화 상자를 기다리기 전에 터널을 놓는다: 그동안 다시 실행해도 같은 로컬 포트를 쓸 수 있어야 한다
  const gone = tunnel ? await tunnel.stop() : true;
  if (!gone) log('ssh 프로세스가 사라진 것을 확인하지 못함');
  if (failure) await showError(failure, { env });
  return failure || !gone ? 1 : 0;
}
