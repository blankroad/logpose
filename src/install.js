// logpose install (macOS·Linux): `logpose` 명령과 에이전트 전역 스킬 링크를 만든다.
//   실행기     ~/.local/bin/logpose (sh). PATH에 없으면 안내만
//   스킬 링크  ~/.claude/skills/logpose, ~/.codex/skills/logpose → <root>/skills/logpose
// 이미 있는 파일·폴더·링크는 덮어쓰지 않고 건너뛴다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const quoteSh = (s) => `'${s.replaceAll("'", "'\\''")}'`;

/** node가 사라졌으면(버전 관리자·Homebrew 갱신) PATH의 node를 쓴다 */
export const shShim = (node, root) =>
  `#!/bin/sh\nnode=${quoteSh(node)}\n[ -x "$node" ] || node=node\nexec "$node" ${quoteSh(path.join(root, 'bin', 'logpose.js'))} "$@"\n`;

const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });

/** → { code, lines }. 건너뛴 것이 있으면 code 1 */
export function install({ root, node = process.execPath, home = os.homedir(), env = process.env }) {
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
  const shim = path.join(bin, 'logpose');
  const text = shShim(node, path.resolve(root));
  const runnable = (st) => st.isFile() && (st.mode & 0o100) !== 0;
  put(shim, () => runnable(lstat(shim)) && fs.readFileSync(shim, 'utf8') === text, () => fs.writeFileSync(shim, text, { mode: 0o755 }));

  const target = path.resolve(root, 'skills', 'logpose');
  for (const a of ['.claude', '.codex']) {
    const link = path.join(home, a, 'skills', 'logpose');
    if (!fs.existsSync(path.join(home, a))) lines.push(`링크 안 함: ${link} (${path.join(home, a)} 폴더 없음)`);
    else put(link, () => fs.existsSync(link) && fs.realpathSync(link) === fs.realpathSync(target), () => fs.symlinkSync(target, link, 'dir'));
  }

  if (!(env.PATH ?? '').split(':').some((e) => e.replace(/\/+$/, '') === bin)) lines.push(`${bin}가 PATH에 없습니다. 셸 설정에 더하세요: export PATH="${bin}:$PATH"`);
  return { code, lines };
}
