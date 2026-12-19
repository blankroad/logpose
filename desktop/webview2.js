// Windows의 WebView2 시작 (Loom desktop/webview2.mjs 방식). 데이터 폴더를 정하지 않으면 node.exe 옆에 만들려 해서
// Program Files에서는 실패하고, 방금 닫은 창이 폴더를 잠깐 쥐고 있으면 다시 시작이 실패한다.
// 그래서 자기 폴더를 쓰고 몇 번 다시 시도하며, 마지막에는 임시 폴더로 연다.
import os from 'node:os';
import path from 'node:path';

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
