// logpose up (에이전트용): 서버가 떠 있으면 그대로, 없으면 로컬 모드 데스크톱 앱을 터미널과 떼어 띄우고 응답을 기다린다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askInstance, instanceAddress } from '../desktop/instance.js';
import { DEFAULT_PORT, intFlag, parseFlags } from './appconfig.js';
import { packedInfo } from './install.js';
import { otherProgram, probe } from './probe.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const NO_WEBVIEW = '창 모듈이 설치되지 않았습니다: logpose 폴더에서 npm ci(선택 의존성 포함, Node 24 이상)를 실행하세요.';
export const NO_DISPLAY = '화면이 없어 앱을 띄울 수 없습니다.';
export const WINDOWS_SERVER = 'Windows에서는 logpose 서버를 띄울 수 없습니다. WSL에서 `logpose serve`를 띄우거나 `logpose app --remote <ssh대상>`을 쓰세요.';

/** 창 모듈이 설치돼 있나 (불러오지 않고 폴더만 본다). 창 대역을 쓰면 필요 없다 */
export function webviewInstalled(root, env = process.env) {
  if (env.LOGPOSE_DESKTOP_WINDOW) return true;
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules', '@webviewjs', 'webview', 'package.json'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

export const noDisplay = (env, platform = process.platform) => platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;

/** 띄울 앱: 포장 앱이면 그 실행기(Windows는 묶인 node로 바로), 아니면 node desktop/main.js */
export function launchPlan({ root, port, execPath = process.execPath, platform = process.platform, packed = packedInfo(root) }) {
  const args = ['--local', '--port', String(port)];
  if (packed && platform !== 'win32') return { program: path.resolve(root, packed.launcher), args };
  return { program: execPath, args: [path.join(root, 'desktop', 'main.js'), ...args] };
}

/**
 * 포트의 상태 → { state: 'ready' | 'starting' | 'absent' | 'other', reason }
 * 앱이 띄운 서버는 창이 열리기 전에도 응답하고, 창이 실패하면 곧 꺼진다. 그래서 그 포트의 앱에 창이 열렸는지 함께 묻는다.
 */
async function serverState(port, env, timeoutMs) {
  const r = await probe(port, { timeoutMs });
  if (r.state === 'other') return r;
  const app = await askInstance(instanceAddress({ mode: 'local', port }, { env }), 'status', Math.min(1500, timeoutMs));
  if (app === 'starting' || (app === 'ready' && r.state === 'absent')) return { state: 'starting' };
  if (app === 'ready') return { state: 'ready' };
  // 앱이 없다(serve가 띄운 서버). 방금 끝난 앱의 서버였을 수도 있으니 한 번 더 본다
  return r.state === 'logpose' && (await probe(port, { timeoutMs })).state === 'logpose' ? { state: 'ready' } : { state: 'absent' };
}

/** → 종료 코드. 인수 오류는 AppUsage를 던진다 */
export async function up(argv, { env = process.env, platform = process.platform, root = ROOT, out = console.log, err = console.error, launch = spawn } = {}) {
  const f = parseFlags(argv, { port: 'value', timeout: 'value' });
  const port = intFlag(f, 'port', 1, 65535) ?? DEFAULT_PORT;
  const timeoutSec = intFlag(f, 'timeout', 1, 86_400) ?? 30;
  const url = `http://127.0.0.1:${port}`;
  const fail = (msg) => {
    err(msg);
    return 1;
  };

  const end = Date.now() + timeoutSec * 1000;
  const look = (max) => serverState(port, env, Math.max(1, Math.min(max, end - Date.now())));
  const late = (what) => fail(`${what}이 ${timeoutSec}초 안에 열리지 않음: ${url}`);

  let now = await look(5000);
  while (now.state === 'starting') {
    if (Date.now() >= end) return late('먼저 시작한 앱의 창');
    await sleep(150);
    now = await look(5000);
  }
  if (now.state === 'ready') {
    out(`logpose running: ${url}`);
    return 0;
  }
  if (now.state === 'other') return fail(otherProgram(port, now.reason));
  if (platform === 'win32') return fail(WINDOWS_SERVER);
  const serve = `Herdr 패인에서 \`logpose serve --port ${port}\`를 띄우세요.`;
  if (noDisplay(env, platform)) return fail(`${NO_DISPLAY} ${serve}`);
  if (!webviewInstalled(root, env)) return fail(`${NO_WEBVIEW} 또는 ${serve}`);

  // 앱 출력은 임시 파일로 받아 실패했을 때만 보인다
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logpose-up-'));
  const logFile = path.join(dir, 'app.log');
  const tail = () => fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-10).join('\n');
  const fd = fs.openSync(logFile, 'a');
  const plan = launchPlan({ root, port, platform });
  let failed = null;
  let handedOver = false; // 우리가 띄운 앱이 먼저 뜬 앱에 넘기고 0으로 끝났다: 실패가 아니라 그 앱을 기다린다
  let child;
  try {
    // 실패는 여기서 알리므로 앱의 대화 상자는 끈다. 데이터 폴더 규칙은 serve와 같게 부른 폴더를 그대로 쓴다
    child = launch(plan.program, plan.args, { env: { LOGPOSE_DESKTOP_DIALOG: '0', ...env }, detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
    child.once('error', (e) => (failed ??= `앱을 띄울 수 없음: ${e.message}`));
    child.once('exit', (code, signal) => {
      if (code === 0) handedOver = true;
      else failed ??= `앱이 시작하지 못하고 끝남 (${signal || `종료 코드 ${code}`})`;
    });
    err(`logpose: 앱 시작 (pid ${child.pid})`);
    for (;;) {
      const noApp = handedOver; // 상태를 보기 전에 이미 끝났나
      const { state } = await look(2000);
      if (state === 'ready') {
        out(`logpose ${handedOver || failed ? 'running' : 'started'}: ${url}`);
        return 0;
      }
      if (failed) return fail(`${failed}\n${tail()}`.trim());
      if (noApp && state !== 'starting') return fail(`먼저 시작한 앱이 창을 열지 못하고 끝남: ${url}\n${tail()}`.trim());
      if (Date.now() >= end) return late(`앱(pid ${child.pid}, 그대로 둠)의 창`);
      await sleep(150);
    }
  } finally {
    child?.unref();
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
