// Finder·런처에서 시작한 앱은 PATH가 짧아 Homebrew나 버전 관리자로 설치한 claude·codex·git·ssh를 찾지 못한다.
// 시작할 때 한 번 로그인 셸의 PATH를 읽는다. 실패하면 지금 PATH를 그대로 쓴다.
import { spawn } from 'node:child_process';
import os from 'node:os';

const BEGIN = '__LOGPOSE_PATH_BEGIN__';
const END = '__LOGPOSE_PATH_END__';

/** 표시 사이의 PATH. 셸 시작 파일이 찍는 다른 글은 무시한다 */
export const parseMarkedPath = (text) => new RegExp(`${BEGIN}([^\\n]+?)${END}`).exec(text)?.[1] ?? null;

export const mergePath = (first, current) => [...new Set(`${first}:${current ?? ''}`.split(':').filter(Boolean))].join(':');

/** → PATH 또는 null. 던지지 않는다 */
export function loginShellPath({ env = process.env, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const shell = env.SHELL || os.userInfo().shell;
    if (!shell) return resolve(null);
    // detached: 대화형 셸이 앱을 띄운 터미널을 가져가지 못하게
    const p = spawn(shell, ['-ilc', `printf '%s%s%s' '${BEGIN}' "$PATH" '${END}'`], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const done = () => {
      clearTimeout(timer);
      p.stdout?.destroy();
      resolve(parseMarkedPath(out));
    };
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      done();
    }, timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.on('error', done);
    p.on('close', done);
  });
}
