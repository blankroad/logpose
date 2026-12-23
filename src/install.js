// logpose install: `logpose` 명령과 에이전트 전역 스킬 링크를 만든다.
//   실행기     macOS·Linux: ~/.local/bin/logpose (sh)   Windows: %USERPROFILE%\.local\bin\logpose.cmd. PATH에 없으면 안내만
//   스킬 링크  ~/.claude/skills/logpose, ~/.codex/skills/logpose → <root>/skills/logpose (Windows는 관리자 권한이 필요 없는 junction)
// 이미 있는 파일·폴더·링크는 덮어쓰지 않고 건너뛴다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envGet, samePath } from './platform.js';

const quoteSh = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/** node가 사라졌으면(버전 관리자·Homebrew 갱신) PATH의 node를 쓴다 */
export const shShim = (node, root) =>
  `#!/bin/sh\nnode=${quoteSh(node)}\n[ -x "$node" ] || node=node\nexec "$node" ${quoteSh(path.join(root, 'bin', 'logpose.js'))} "$@"\n`;

/** 배치 파일의 set "x=값" 안에 쓸 값: %는 %%로 (따옴표 안이라 & | < > ^는 그대로) */
const batchValue = (s) => s.replaceAll('%', '%%');

/**
 * Windows 실행기(.cmd): node가 사라졌으면 PATH의 node, 인수(%*)를 그대로 넘기고 종료 코드를 돌려준다.
 * 경로에 ASCII가 아닌 글자(한글 폴더 등)가 있으면 그 줄을 읽기 전에 코드 페이지를 UTF-8(65001)로 바꾸고, node를 띄우기 전에 되돌린다
 * (cmd.exe는 배치 파일을 줄마다 지금 코드 페이지로 읽는다. 파일은 UTF-8로 쓴다)
 */
export function cmdShim(node, root, pathImpl = path) {
  const script = pathImpl.join(root, 'bin', 'logpose.js');
  const wide = /[^\x00-\x7f]/.test(node + script);
  const lines = ['@echo off', 'setlocal'];
  if (wide) lines.push('for /f "tokens=2 delims=:." %%c in (\'chcp\') do set /a "_lp_cp=%%c" >nul 2>&1', 'chcp 65001 >nul');
  lines.push(`set "_lp_node=${batchValue(node)}"`, `set "_lp_js=${batchValue(script)}"`);
  if (wide) lines.push('if defined _lp_cp chcp %_lp_cp% >nul');
  lines.push('if not exist "%_lp_node%" set "_lp_node=node"', '"%_lp_node%" "%_lp_js%" %*', 'exit /b %errorlevel%');
  return `${lines.join('\r\n')}\r\n`;
}

const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });

/** → { code, lines }. 건너뛴 것이 있으면 code 1. platform: 결과물 꼴(win32면 .cmd 실행기·junction 링크·; PATH) */
export function install({ root, node = process.execPath, home = os.homedir(), env = process.env, platform = process.platform }) {
  const win = platform === 'win32';
  const lines = [];
  let code = 0;
  /** file이 없으면 만들고, 있으면 원하는 그대로인지(same)만 본다 */
  const put = (file, same, make) => {
    if (!lstat(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      make();
      lines.push(`만듦: ${file}`);
    } else if (same()) lines.push(`이미 최신: ${file}`);
    else {
      lines.push(`건너뜀: ${file}: 이미 다른 것이 있음 (바꾸려면 지우고 다시 실행)`);
      code = 1;
    }
  };

  const bin = path.join(home, '.local', 'bin');
  if (win) {
    // Windows에는 실행 권한 비트가 없다: 내용이 같으면 최신
    const shim = path.join(bin, 'logpose.cmd');
    const text = cmdShim(node, path.resolve(root));
    put(shim, () => lstat(shim).isFile() && fs.readFileSync(shim, 'utf8') === text, () => fs.writeFileSync(shim, text));
  } else {
    const shim = path.join(bin, 'logpose');
    const text = shShim(node, path.resolve(root));
    const runnable = (st) => st.isFile() && (st.mode & 0o100) !== 0;
    put(shim, () => runnable(lstat(shim)) && fs.readFileSync(shim, 'utf8') === text, () => fs.writeFileSync(shim, text, { mode: 0o755 }));
  }

  const target = path.resolve(root, 'skills', 'logpose');
  for (const a of ['.claude', '.codex']) {
    const link = path.join(home, a, 'skills', 'logpose');
    if (!fs.existsSync(path.join(home, a))) lines.push(`링크 안 함: ${link} (${path.join(home, a)} 폴더 없음)`);
    else put(link, () => fs.existsSync(link) && samePath(fs.realpathSync(link), fs.realpathSync(target), platform), () => fs.symlinkSync(target, link, win ? 'junction' : 'dir'));
  }

  if (win) {
    const dirs = String(envGet(env, 'PATH', 'win32') ?? '').split(';').map((e) => e.trim().replace(/^"(.*)"$/, '$1'));
    if (!dirs.some((e) => samePath(e, bin, 'win32'))) {
      lines.push(`${bin}가 PATH에 없습니다. PowerShell에서 사용자 PATH에 더한 뒤 새 터미널을 여세요: [Environment]::SetEnvironmentVariable('Path', '${bin.replaceAll("'", "''")};' + [Environment]::GetEnvironmentVariable('Path', 'User'), 'User')`);
    }
  } else if (!(env.PATH ?? '').split(':').some((e) => e.replace(/\/+$/, '') === bin)) lines.push(`${bin}가 PATH에 없습니다. 셸 설정에 더하세요: export PATH="${bin}:$PATH"`);
  return { code, lines };
}
