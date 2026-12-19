// 창 프로세스: desktop/app.js의 자식. OS 웹뷰(WKWebView·WebView2·WebKitGTK)로 현황판을 보인다.
// 주소는 IPC로 받는다. 창을 닫으면 끝나고, 부모가 사라지면 같이 끝난다. 웹뷰 모듈을 불러오는 곳은 이 파일뿐이다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NO_WEBVIEW } from '../src/up.js';
import { confirmPreload } from './confirm.js';
import { decodePng } from './png.js';
import { appOrigin, externalOpenCommand, navigationDecision } from './policy.js';
import { createWithRetry, webviewDataDir } from './webview2.js';

const isMac = process.platform === 'darwin';
const ICON = path.join(path.dirname(fileURLToPath(import.meta.url)), 'icon', 'logpose-256.png');

const report = (m) => new Promise((resolve) => (process.connected ? process.send(m, () => resolve()) : resolve()));

async function fail(message) {
  await report({ type: 'error', message });
  process.exit(2);
}

function openExternal(url) {
  const cmd = externalOpenCommand(url);
  if (!cmd) return;
  const p = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true });
  p.on('error', () => {});
  p.unref();
}

function menu() {
  const sep = { role: 'separator' };
  const edit = { label: '편집', submenu: { items: [{ role: 'undo' }, { role: 'redo' }, sep, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectall' }] } };
  const view = { label: '보기', submenu: { items: [{ label: '새로 고침', id: 'reload', accelerator: 'CmdOrCtrl+R' }, { role: 'fullscreen' }] } };
  const win = { label: '창', submenu: { items: [{ role: 'minimize' }, { role: 'maximize' }] } };
  const app = { label: 'logpose', submenu: { items: [{ role: 'about' }, sep, { role: 'hide' }, { role: 'hideothers' }, { role: 'showall' }, sep, { role: 'quit' }] } };
  return { items: isMac ? [app, edit, view, win] : [edit, view, win] };
}

async function open({ url, title }) {
  const origin = appOrigin(url);
  let webviewjs;
  try {
    webviewjs = await import('@webviewjs/webview');
  } catch (e) {
    return fail(`${NO_WEBVIEW} (${e.message.split('\n')[0]})`);
  }

  const app = new webviewjs.Application();
  app.setMenu(menu());
  const win = app.createBrowserWindow({ title, width: 1280, height: 860, logical: true });
  let webview = null;
  let closing = false;
  const quit = () => {
    if (closing) return;
    closing = true;
    // 네이티브 콜백 안에서 불리므로 그 밖에서 끝낸다
    setImmediate(() => {
      clearInterval(pump);
      try {
        app.exit();
      } catch {}
      process.exit(0);
    });
  };
  // app.run()과 같은 일을 하되, 앱이 끝나면 프로세스도 끝낸다
  const pump = setInterval(() => {
    if (!closing && !app.pumpEvents()) quit();
  }, 16);
  app.on('window-close-requested', quit);
  app.on('application-close-requested', quit);
  win.on('close', quit);
  app.on('custom-menu-click', (e) => e?.customMenuEvent?.id === 'reload' && webview?.reload());
  process.on('message', (m) => {
    if (m?.type !== 'focus') return;
    win.setVisible(true);
    win.setMinimized?.(false);
    win.focus();
  });

  const allow = (target) => {
    const d = navigationDecision(target, origin);
    if (d === 'external') openExternal(target);
    return d === 'allow';
  };
  const create = (dataDirectory) => {
    if (dataDirectory) fs.mkdirSync(dataDirectory, { recursive: true });
    return win.createWebview({
      url,
      preload: isMac ? confirmPreload : undefined,
      webContext: dataDirectory ? app.createWebContext({ dataDirectory }) : undefined,
      navigationHandler: allow,
      // 두 번째 창은 만들지 않는다: 같은 주소는 이 창에서, 다른 사이트는 브라우저로
      newWindowHandler: (e) => {
        if (allow(e?.url)) webview?.loadUrl(e.url);
        return false;
      },
    });
  };
  try {
    webview = await createWithRetry(create, { dataDir: webviewDataDir(), fallbackDir: path.join(os.tmpdir(), `logpose-webview2-${process.pid}`) });
  } catch (e) {
    return fail(`창을 열 수 없음: ${e.message}${process.platform === 'win32' ? ' (Microsoft Edge WebView2 Runtime이 설치돼 있는지 확인)' : ''}`);
  }

  try {
    const png = fs.readFileSync(ICON);
    // 포장 앱은 번들 아이콘을 쓴다. 체크아웃에서는 Dock에 node 아이콘이 보이므로 바꾼다
    if (isMac && !process.execPath.includes('.app/Contents/MacOS/')) app.setDockIcon(png);
    const { width, height, rgba } = decodePng(png);
    win.setWindowIcon(rgba, width, height);
  } catch {} // 아이콘은 없어도 된다
  webview.once('page-load-finished', () => {
    win.focus();
    report({ type: 'shown' });
  });
}

process.on('disconnect', () => process.exit(0));
process.once('message', (m) => open(m).catch((e) => fail(`창을 열 수 없음: ${e.message}`)));
