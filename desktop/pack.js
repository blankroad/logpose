#!/usr/bin/env node
// 지금 플랫폼용 앱 묶음을 만든다: npm run app:pack [-- --system-node | --node <경로>] [--out <폴더, 기본 dist>]
//   macOS           dist/logpose.app
//   Linux·Windows   dist/logpose-<platform>-<arch>/ (실행기 logpose / logpose.vbs)
// 기본은 지금 node를 넣는다. OS 밖의 공유 라이브러리를 쓰는 node(Homebrew·배포판)는 혼자 돌지 못하므로
// 같은 버전의 공식 빌드를 nodejs.org에서 받아 SHASUMS256.txt로 확인한다. 서명·공증은 하지 않는다.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppUsage, parseFlags } from '../src/appconfig.js';
import { NO_WEBVIEW } from '../src/up.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { platform, arch } = process;

// ───────────── Node 런타임 ─────────────
/** node가 쓰는 OS 밖의 공유 라이브러리. 확인 도구가 없으면 공식 빌드로 본다 */
function foreignLibraries(node) {
  const lines = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').map((l) => l.trim());
    } catch {
      return [];
    }
  };
  if (platform === 'darwin') return lines('otool', ['-L', node]).slice(1).map((l) => l.split(' (')[0]).filter((l) => l && !/^\/(usr\/lib|System)\//.test(l));
  if (platform === 'linux') return lines('ldd', [node]).map((l) => l.split(' ')[0]).filter((l) => /^lib(node|uv|ssl|crypto|icu|nghttp|cares|brotli)/.test(l));
  return [];
}

async function download(url) {
  console.log(`pack: 받는 중 ${url}`);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`내려받기 실패: ${url} (${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}

async function officialNode(cache) {
  const name = `node-${process.version}-${platform}-${arch}`;
  const file = path.join(cache, name, 'bin', 'node');
  if (fs.existsSync(file)) return file;
  const base = `https://nodejs.org/dist/${process.version}/`;
  const sums = (await download(`${base}SHASUMS256.txt`)).toString('utf8');
  const want = sums.split('\n').map((l) => l.trim().split(/\s+/)).find(([, f]) => f === `${name}.tar.gz`)?.[0];
  if (!want) throw new Error(`${name}.tar.gz의 체크섬이 없음`);
  const archive = await download(`${base}${name}.tar.gz`);
  if (createHash('sha256').update(archive).digest('hex') !== want) throw new Error(`${name}.tar.gz의 체크섬이 다름`);
  fs.mkdirSync(cache, { recursive: true });
  const tgz = path.join(cache, `${name}.tar.gz`);
  fs.writeFileSync(tgz, archive);
  execFileSync('tar', ['-xzf', tgz, '-C', cache, `${name}/bin/node`]);
  fs.rmSync(tgz);
  return file;
}

async function resolveNode(flags, out) {
  if (flags['system-node']) return null;
  const node = flags.node ? path.resolve(flags.node) : process.execPath;
  if (!fs.existsSync(node)) throw new Error(`node가 없음: ${node}`);
  const foreign = foreignLibraries(node);
  if (!foreign.length) return node;
  if (flags.node) throw new Error(`${node}는 ${foreign[0]}에 기대므로 혼자 돌지 못함`);
  console.log(`pack: 지금 node는 OS 밖의 라이브러리(${path.basename(foreign[0])} 등)를 써서 공식 빌드를 씀`);
  return officialNode(path.join(out, '.cache'));
}

// ───────────── 앱 파일 ─────────────
/** 설치된 운영 의존성 중 이 플랫폼 것의 폴더 (root 기준) */
function productionPackages() {
  const found = new Map();
  const visit = (pkg, from) => {
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      for (let dir = from; ; dir = path.dirname(dir)) {
        const at = path.join(dir, 'node_modules', name);
        if (fs.existsSync(path.join(at, 'package.json'))) {
          const p = JSON.parse(fs.readFileSync(path.join(at, 'package.json'), 'utf8'));
          const here = (!p.os || p.os.includes(platform)) && (!p.cpu || p.cpu.includes(arch));
          if (here && !found.has(at)) {
            found.set(at, p);
            visit(p, at);
          }
          break;
        }
        if (dir === root || dir === path.dirname(dir)) break;
      }
    }
  };
  visit(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')), root);
  const names = [...found.values()].map((p) => p.name);
  // 본체와 이 플랫폼의 네이티브 모듈이 모두 있어야 창이 뜬다
  if (!names.includes('@webviewjs/webview') || !names.some((n) => n.startsWith('@webviewjs/webview-'))) throw new Error(NO_WEBVIEW);
  return [...found.keys()].map((d) => path.relative(root, d));
}

function copyApp(app, packages, launcher) {
  for (const d of ['bin', 'src', 'ui', 'desktop', 'skills', 'README.md']) {
    fs.cpSync(path.join(root, d), path.join(app, d), { recursive: true, filter: (f) => path.relative(root, f) !== path.join('desktop', 'pack.js') });
  }
  const { scripts, ...pkg } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(app, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  for (const p of packages) {
    const from = path.join(root, p);
    // 문서·타입 선언과 중첩된 node_modules(따로 복사)는 뺀다
    fs.cpSync(from, path.join(app, p), { recursive: true, filter: (f) => !/^(docs|node_modules)($|[\\/])|\.d\.ts$/.test(path.relative(from, f)) });
  }
  // 포장 표시: 시작할 때 install을 돌리고, logpose up이 launcher(앱 폴더 기준)를 띄운다
  fs.writeFileSync(path.join(app, 'packed.json'), `${JSON.stringify({ platform, launcher: path.relative(app, launcher) })}\n`);
}

// ───────────── 실행기 ─────────────
const posixLauncher = (app) => String.raw`#!/bin/sh
# logpose 앱 실행기: 묶인 node, 없으면(--system-node) PATH나 로그인 셸의 Node 20 이상
here=$(cd "$(dirname "$0")" && pwd -P)
main="$here/${app}/desktop/main.js"
[ -x "$here/node" ] && exec "$here/node" "$main" "$@"
ok() { [ -n "$1" ] && "$1" -e 'process.exit(parseInt(process.versions.node) >= 20 ? 0 : 1)' 2>/dev/null; }
node=$(command -v node 2>/dev/null)
ok "$node" || node=$("$${'{'}SHELL:-/bin/sh}" -ilc 'command -v node' </dev/null 2>/dev/null | tail -n 1)
ok "$node" && exec "$node" "$main" "$@"
message="Node.js 20 이상이 로그인 셸의 PATH에 있어야 합니다."
echo "logpose: $message" >&2
if [ ! -t 2 ] && [ "$LOGPOSE_DESKTOP_DIALOG" != 0 ]; then
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'display alert "logpose" message (item 1 of argv) as critical' -e 'end run' "$message" >/dev/null 2>&1
  elif command -v zenity >/dev/null 2>&1; then zenity --error --title logpose --text "$message"
  fi
fi
exit 1
`;

/** 콘솔 창 없이(창 모드 0) 띄우는 Windows 실행기. 파일은 ANSI로 읽히므로 ASCII만 쓴다 */
export const windowsLauncher = () =>
  [
    "' logpose launcher: runs the bundled node.exe (or node on PATH) without a console window",
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'here = fso.GetParentFolderName(WScript.ScriptFullName)',
    'node = here & "\\node.exe"',
    'If Not fso.FileExists(node) Then node = "node"',
    'command = """" & node & """ """ & here & "\\app\\desktop\\main.js"""',
    'For Each arg In WScript.Arguments',
    '  command = command & " """ & arg & """"',
    'Next',
    'On Error Resume Next',
    'CreateObject("WScript.Shell").Run command, 0, False',
    'If Err.Number <> 0 Then MsgBox "Node.js 20 or later is required on PATH.", 16, "logpose"',
    '',
  ].join('\r\n');

const infoPlist = (version) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>logpose</string>
  <key>CFBundleDisplayName</key><string>logpose</string>
  <key>CFBundleIdentifier</key><string>local.logpose.app</string>
  <key>CFBundleExecutable</key><string>logpose</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>CFBundleIconFile</key><string>logpose</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;

async function main(argv) {
  const flags = parseFlags(argv, { 'system-node': 'flag', node: 'value', out: 'value' });
  if (flags['system-node'] && flags.node) throw new AppUsage('--system-node와 --node는 함께 쓸 수 없음');
  const out = path.resolve(flags.out ?? path.join(root, 'dist'));
  const packages = productionPackages();
  const node = await resolveNode(flags, out);
  const icon = (name, to) => fs.cpSync(path.join(root, 'desktop', 'icon', name), to);

  const mac = platform === 'darwin';
  const bundle = path.join(out, mac ? 'logpose.app' : `logpose-${platform}-${arch}`);
  fs.rmSync(bundle, { recursive: true, force: true });
  // macOS에서 node를 Contents/MacOS에 두면 창 프로세스가 logpose.app의 것으로 보인다(이름, Dock)
  const exeDir = mac ? path.join(bundle, 'Contents', 'MacOS') : bundle;
  const app = mac ? path.join(bundle, 'Contents', 'Resources', 'app') : path.join(bundle, 'app');
  fs.mkdirSync(exeDir, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  const launcher = path.join(exeDir, platform === 'win32' ? 'logpose.vbs' : 'logpose');
  if (platform === 'win32') {
    fs.writeFileSync(launcher, windowsLauncher());
    icon('logpose.ico', path.join(bundle, 'logpose.ico'));
  } else {
    fs.writeFileSync(launcher, posixLauncher(mac ? '../Resources/app' : 'app'), { mode: 0o755 });
    if (mac) {
      fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), infoPlist(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version));
      icon('logpose.icns', path.join(bundle, 'Contents', 'Resources', 'logpose.icns'));
    } else icon('logpose-256.png', path.join(bundle, 'logpose.png'));
  }
  copyApp(app, packages, launcher);
  if (node) {
    const to = path.join(exeDir, platform === 'win32' ? 'node.exe' : 'node');
    fs.copyFileSync(node, to);
    fs.chmodSync(to, 0o755);
  }
  console.log(`pack: ${bundle} (${node ? `node ${node}` : '로그인 셸의 node 사용'})`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`pack: ${e.message}`);
    process.exit(e instanceof AppUsage ? 2 : 1);
  });
}
