// 시작 오류 알리기: 항상 표준 오류, 터미널 없이 시작됐으면(포장 앱 더블클릭) OS 대화 상자로도.
// 창 모듈이 없어도 되게 OS에 있는 도구를 쓴다. 문장은 스크립트에 넣지 않고 인수·환경 변수로 넘긴다.
import { execFile } from 'node:child_process';

export const wantsDialog = (env, streams = [process.stdin, process.stdout, process.stderr]) =>
  env.LOGPOSE_DESKTOP_DIALOG !== '0' && !streams.some((s) => s.isTTY);

/** 도구가 있어서 실행됐으면 true */
const run = (cmd, args, env) => new Promise((resolve) => execFile(cmd, args, { env, windowsHide: true }, (e) => resolve(e?.code !== 'ENOENT')));

export async function showError(message, { env = process.env, platform = process.platform, streams, write = (s) => process.stderr.write(s) } = {}) {
  write(`logpose: ${message}\n`);
  if (!wantsDialog(env, streams)) return;
  const title = 'logpose';
  if (platform === 'darwin') {
    const script = ['on run argv', 'display alert (item 1 of argv) message (item 2 of argv) as critical', 'end run'];
    await run('osascript', [...script.flatMap((l) => ['-e', l]), title, message], env);
  } else if (platform === 'win32') {
    const script = 'Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show($env:LOGPOSE_DIALOG_TEXT, "logpose", "OK", "Error")';
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { ...env, LOGPOSE_DIALOG_TEXT: message });
  } else {
    (await run('zenity', ['--error', '--no-markup', '--title', title, '--text', message], env)) ||
      (await run('kdialog', ['--title', title, '--error', message], env)) ||
      (await run('notify-send', [title, message], env));
  }
}
