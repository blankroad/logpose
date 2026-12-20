// 창 모듈 확인과 Windows의 WebView2 시작 (Loom desktop/webview2.mjs 방식). 데이터 폴더를 정하지 않으면 node.exe 옆에
// 만들려 해서 Program Files에서는 실패하고, 방금 닫은 창이 폴더를 잠깐 쥐고 있으면 다시 시작이 실패한다.
// 그래서 자기 폴더를 쓰고 몇 번 다시 시도하며, 마지막에는 임시 폴더로 연다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NO_WEBVIEW = '창 모듈이 설치되지 않았습니다: logpose 폴더에서 npm ci(선택 의존성 포함, Node 24 이상)를 실행하세요.';

/** 창 모듈이 설치돼 있나 (불러오지 않고 폴더만 본다). 창 대역을 쓰면 필요 없다 */
export function webviewInstalled(root, env = process.env) {
  if (env.LOGPOSE_DESKTOP_WINDOW) return true;
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules', '@webviewjs', 'webview', 'package.json'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

/** Windows의 데이터 폴더. 다른 OS의 웹뷰에는 필요 없어 null */
export function webviewDataDir({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (platform !== 'win32') return null;
  return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'logpose', 'WebView2');
}

/** create(데이터 폴더)를 될 때까지 부른다. 데이터 폴더가 없으면(Windows가 아니면) 한 번만 */
export async function createWithRetry(create, { dataDir, fallbackDir, delays = [300, 800, 1500], wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!dataDir) return create(null);
  for (const ms of delays) {
    try {
      return create(dataDir);
    } catch {
      await wait(ms);
    }
  }
  try {
    return create(dataDir);
  } catch {
    return create(fallbackDir);
  }
}
