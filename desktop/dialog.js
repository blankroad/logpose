// 시작 오류 알리기: 항상 표준 오류, Windows에서 터미널 없이 시작됐으면(앱 묶음 더블클릭) 대화 상자로도.
// 창 모듈이 없어도 되게 OS에 있는 도구를 쓴다. 문장은 스크립트에 넣지 않고 환경 변수로 넘긴다.
import { execFile } from 'node:child_process';

export const wantsDialog = (env, streams = [process.stdin, process.stdout, process.stderr]) =>
  env.LOGPOSE_DESKTOP_DIALOG !== '0' && !streams.some((s) => s.isTTY);

export async function showError(message, { env = process.env, platform = process.platform, streams, write = (s) => process.stderr.write(s) } = {}) {
  write(`logpose: ${message}\n`);
  if (platform !== 'win32' || !wantsDialog(env, streams)) return;
  const script = 'Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show($env:LOGPOSE_DIALOG_TEXT, "logpose", "OK", "Error")';
  const options = { env: { ...env, LOGPOSE_DIALOG_TEXT: message }, windowsHide: true };
  await new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], options, () => resolve()));
}
