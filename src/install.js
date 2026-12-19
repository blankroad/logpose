// logpose install / uninstall: `logpose` 명령과 에이전트 전역 스킬 링크를 만든다 (Loom src/install.mjs 방식).
//   실행 파일  macOS·Linux: ~/.local/bin/logpose (sh). Windows: %LOCALAPPDATA%\logpose\bin\logpose.cmd와 Git Bash용 logpose
//   스킬 링크  ~/.claude/skills/logpose, ~/.codex/skills/logpose → <root>/skills/logpose (Windows는 정션)
//   PATH       Windows만 사용자 Path(HKCU\Environment)에 더한다. 그 밖에는 안내만
// 자기 표시가 있는 실행 파일과, install이 만들었다고 기록한(~/.logpose/skill-links.json) 링크만 바꾸거나 지운다.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SHIM_MARKER = 'logpose-cli-shim v1';
const PATH_MARKER = '.logpose-path-added';
const AGENT_HOMES = ['.claude', '.codex'];

const quoteSh = (s) => `'${s.replaceAll("'", "'\\''")}'`;
// cmd.exe의 큰따옴표 안에서는 %만 확장된다 (배치 파일에서는 두 번 쓴다)
const quoteCmd = (s) => `"${s.replaceAll('%', '%%')}"`;

/** sh 실행 파일. node가 사라졌으면(버전 관리자·Homebrew 갱신) PATH의 node를 쓴다 */
export function shShim(node, root, platform = process.platform) {
  const win = platform === 'win32';
  const p = (s) => quoteSh(win ? s.replaceAll('\\', '/') : s);
  const cli = (win ? path.win32 : path.posix).join(root, 'bin', 'logpose.js');
  return `#!/bin/sh\n# ${SHIM_MARKER}\nnode=${p(node)}\n[ -x "$node" ] || node=node\nexec "$node" ${p(cli)} "$@"\n`;
}

export const cmdShim = (node, root) => `@rem ${SHIM_MARKER}\r\n@${quoteCmd(node)} ${quoteCmd(path.win32.join(root, 'bin', 'logpose.js'))} %*\r\n`;

const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
const oursShim = (text) => text.split(/\r?\n/, 2).some((l) => l.includes(SHIM_MARKER));

// ───────────── Windows 사용자 Path ─────────────
const normal = (e) => e.trim().replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const expand = (e, env) =>
  e.replace(/%([^%;]+)%/g, (whole, name) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key === undefined ? whole : env[key];
  });

/** bin을 더하거나 뺀 사용자 Path. 바뀌지 않으면 null. 다른 항목은 글자 그대로 둔다 */
export function userPathUpdate(current, bin, action, env = {}) {
  const list = (current ?? '').split(';').filter(Boolean);
  const want = normal(bin);
  if (action === 'add') return list.some((e) => normal(expand(e, env)) === want) ? null : [...list, bin].join(';');
  const rest = list.filter((e) => normal(e) !== want);
  return rest.length === list.length ? null : rest.join(';');
}

function powershell(lines) {
  const script = ["$ErrorActionPreference = 'Stop'", ...lines].join('\n');
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    throw new Error(`powershell: ${String(e.stderr ?? '').trim().split(/\r?\n/)[0] || e.code || `exit ${e.status}`}`);
  }
}
const quotePs = (s) => `'${s.replaceAll("'", "''")}'`;

/** 실제 사용자 Path. %VAR%를 펼치지 않고 읽고, 같은 레지스트리 형식으로 되쓴다 */
export const windowsUserPath = {
  get() {
    const r = JSON.parse(
      powershell([
        'try {',
        '  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        "  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')",
        '  $kind = $null; $value = $null',
        "  if ($key -ne $null -and $key.GetValue('Path') -ne $null) {",
        "    $kind = [string]$key.GetValueKind('Path')",
        "    $value = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
        '  }',
        '  [pscustomobject]@{ kind = $kind; value = $value } | ConvertTo-Json -Compress',
        '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
      ]),
    );
    return { value: r.value ?? '', kind: r.kind ?? null };
  },
  set(value, kind) {
    if (kind !== 'ExpandString') {
      powershell([`try { [Environment]::SetEnvironmentVariable('Path', ${quotePs(value)}, 'User') }`, 'catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }']);
      return;
    }
    // SetEnvironmentVariable은 REG_SZ로 바꿔 쓰므로 레지스트리에 직접 쓰고, 환경이 바뀐 것을 알린다
    powershell([
      'try {',
      "  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
      `  $key.SetValue('Path', ${quotePs(value)}, [Microsoft.Win32.RegistryValueKind]::ExpandString)`,
      '  $key.Close()',
      '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
      'try {',
      "  Add-Type -Namespace LogposeInstall -Name Native -MemberDefinition '[DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);'",
      '  $result = [UIntPtr]::Zero',
      "  [void][LogposeInstall.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)",
      '} catch { }',
    ]);
  },
};

// ───────────── install / uninstall ─────────────
export function defaultBin({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'win32') return path.win32.join(env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local'), 'logpose', 'bin');
  return path.join(home, '.local', 'bin');
}

function shims(platform, bin, node, root) {
  const sh = { file: path.join(bin, 'logpose'), text: shShim(node, root, platform) };
  return platform === 'win32' ? [{ file: path.join(bin, 'logpose.cmd'), text: cmdShim(node, root) }, sh] : [sh];
}

const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

function linkTarget(link) {
  const t = fs.readlinkSync(link);
  return path.resolve(path.dirname(link), t.startsWith('\\\\?\\') ? t.slice(4) : t);
}

// install이 만든 링크의 기록 { 홈 기준 링크 경로: 대상 }. 링크 자체에는 표시를 남길 수 없어 따로 적는다.
// 기록이 있고 지금도 그 대상을 가리키는 링크만 자기 것이다. 손으로 만들었거나 바꾼 링크는 대상이 logpose여도 남의 것으로 본다.
// 키에 홈 경로를 넣지 않는다: 같은 홈을 다른 경로(심볼릭 링크, macOS의 /var와 /private/var)로 불러도 같은 기록을 찾아야 한다.
const linkKey = (agentHome) => `${agentHome}/skills/logpose`;
const linksFile = (home) => path.join(home, '.logpose', 'skill-links.json');

function readLinks(home) {
  try {
    const v = JSON.parse(fs.readFileSync(linksFile(home), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writeLinks(home, links) {
  const file = linksFile(home);
  if (!Object.keys(links).length) return fs.rmSync(file, { force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(links, null, 2)}\n`);
  return fs.renameSync(tmp, file);
}

const oursLink = (link, recorded) => typeof recorded === 'string' && linkTarget(link) === path.resolve(recorded);

function onPath(bin, env, platform) {
  const win = platform === 'win32';
  const norm = win ? normal : (e) => e.replace(/\/+$/, '');
  return (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').some((e) => norm(e) === norm(bin));
}

/** 건너뛴 것(남의 것·실패)이 있으면 code 1 */
function report() {
  const r = { code: 0, lines: [] };
  r.skip = (what, why) => {
    r.lines.push(`건너뜀: ${what}: ${why}`);
    r.code = 1;
  };
  return r;
}

/** → { code, lines } */
export function install({ root, node = process.execPath, platform = process.platform, home = os.homedir(), env = process.env, bin, skills = true, path: setPath = true, userPath = windowsUserPath }) {
  const r = report();
  const win = platform === 'win32';
  const dir = path.resolve(bin ?? defaultBin({ platform, home, env }));
  fs.mkdirSync(dir, { recursive: true });
  for (const { file, text } of shims(platform, dir, node, path.resolve(root))) {
    const st = lstat(file);
    const old = st?.isFile() ? fs.readFileSync(file, 'utf8') : null;
    if (st && (old === null || !oursShim(old))) {
      r.skip(file, 'logpose가 만든 파일이 아님');
      continue;
    }
    if (old === text && (win || st.mode & 0o100)) {
      r.lines.push(`이미 최신: ${file}`);
      continue;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, file);
    r.lines.push(`${st ? '바꿈' : '만듦'}: ${file}`);
  }

  if (skills) {
    const target = path.resolve(root, 'skills', 'logpose');
    const links = readLinks(home);
    for (const a of AGENT_HOMES) {
      const link = path.join(home, a, 'skills', 'logpose');
      if (!fs.existsSync(path.join(home, a))) {
        r.lines.push(`링크 안 함: ${link} (${path.join(home, a)} 폴더 없음)`);
        continue;
      }
      const st = lstat(link);
      if (st && !st.isSymbolicLink()) {
        r.skip(link, '실제 파일·폴더가 있음');
        continue;
      }
      if (st && realpath(link) === fs.realpathSync(target)) {
        r.lines.push(`이미 최신: ${link}`);
        continue;
      }
      if (st && !oursLink(link, links[linkKey(a)])) {
        r.skip(link, `install이 만들지 않은 링크가 다른 곳을 가리킴 (${linkTarget(link)})`);
        continue;
      }
      links[linkKey(a)] = target;
      writeLinks(home, links); // 링크보다 먼저: 중간에 끊겨도 만든 링크의 기록이 빠지지 않는다
      fs.mkdirSync(path.dirname(link), { recursive: true });
      if (st) fs.unlinkSync(link);
      fs.symlinkSync(target, link, win ? 'junction' : 'dir');
      r.lines.push(`${st ? '바꿈' : '만듦'}: ${link} -> ${target}`);
    }
  }

  if (win && setPath) {
    try {
      const { value, kind } = userPath.get();
      // %VAR%는 REG_EXPAND_SZ Path에서만 펼쳐진다
      const next = userPathUpdate(value, dir, 'add', kind === 'ExpandString' ? env : {});
      if (next === null) r.lines.push(`이미 최신: 사용자 Path (${dir})`);
      else {
        userPath.set(next, kind);
        fs.writeFileSync(path.join(dir, PATH_MARKER), `${dir}\n`);
        r.lines.push(`사용자 Path에 더함: ${dir} (새 터미널부터 logpose를 쓸 수 있음)`);
      }
    } catch (e) {
      r.skip('사용자 Path', e.message.split('\n')[0]);
    }
  } else if (!onPath(dir, env, platform)) {
    r.lines.push(`${dir}가 PATH에 없습니다. ${win ? '직접 더하거나 --no-path 없이 설치하세요' : `셸 설정에 더하세요: export PATH="${dir}:$PATH"`}`);
  }
  return { code: r.code, lines: r.lines };
}

/** install이 만든 것만 지운다 → { code, lines } */
export function uninstall({ platform = process.platform, home = os.homedir(), env = process.env, bin, path: setPath = true, userPath = windowsUserPath } = {}) {
  const r = report();
  const dir = path.resolve(bin ?? defaultBin({ platform, home, env }));
  for (const { file } of shims(platform, dir, '', '')) {
    const st = lstat(file);
    if (!st) continue;
    if (!st.isFile() || !oursShim(fs.readFileSync(file, 'utf8'))) {
      r.skip(file, 'logpose가 만든 파일이 아님');
      continue;
    }
    fs.rmSync(file);
    r.lines.push(`지움: ${file}`);
  }
  const links = readLinks(home);
  const recorded = Object.keys(links).length > 0;
  for (const a of AGENT_HOMES) {
    const link = path.join(home, a, 'skills', 'logpose');
    const st = lstat(link);
    if (st && (!st.isSymbolicLink() || !oursLink(link, links[linkKey(a)]))) r.skip(link, 'install이 만든 링크가 아님');
    else if (st) {
      fs.unlinkSync(link);
      r.lines.push(`지움: ${link}`);
    }
    delete links[linkKey(a)];
  }
  if (recorded) writeLinks(home, links);
  const marker = path.join(dir, PATH_MARKER);
  if (platform === 'win32' && setPath && fs.existsSync(marker)) {
    try {
      const { value, kind } = userPath.get();
      const next = userPathUpdate(value, dir, 'remove');
      if (next !== null) {
        userPath.set(next, kind);
        r.lines.push(`사용자 Path에서 뺌: ${dir}`);
      }
      fs.rmSync(marker);
    } catch (e) {
      r.skip('사용자 Path', e.message.split('\n')[0]);
    }
  }
  if (!r.lines.length) r.lines.push('지울 것 없음');
  return { code: r.code, lines: r.lines };
}

// ───────────── 포장 앱 ─────────────
/** <root>/packed.json ({platform, launcher}, desktop/pack.js가 씀). 체크아웃이면 null */
export function packedInfo(root) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(root, 'packed.json'), 'utf8'));
    return typeof v?.platform === 'string' && typeof v.launcher === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** 포장 앱은 시작마다 조용히 install을 돌린다. 문제는 로그만 남긴다. 체크아웃은 하지 않는다(null) */
export function autoInstall({ root, log = () => {}, run = install }) {
  if (!packedInfo(root)) return null;
  try {
    const r = run({ root });
    for (const l of r.lines) if (!l.startsWith('이미 최신')) log(`install: ${l}`);
    return r;
  } catch (e) {
    log(`install 실패: ${e.message}`);
    return { code: 1, lines: [] };
  }
}
