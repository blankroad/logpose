#!/usr/bin/env node
// Windows 앱 묶음을 만든다 (Windows에서만): npm run app:pack [-- --out <폴더, 기본 dist>]
//   dist/logpose-win32-<arch>/  logpose.vbs(실행기), node.exe(지금 node), app/(앱 파일과 웹뷰)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppUsage, parseFlags } from '../src/appconfig.js';
import { NO_WEBVIEW } from './webview2.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { platform, arch } = process;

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

function copyApp(app, packages) {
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
}

/** 콘솔 창 없이(창 모드 0) 띄우는 실행기. 파일은 ANSI로 읽히므로 ASCII만 쓴다 */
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

function main(argv) {
  const flags = parseFlags(argv, { out: 'value' });
  if (platform !== 'win32') throw new Error('앱 묶음은 Windows에서만 만듭니다. 이 기기에서는 npm run app을 쓰세요.');
  const packages = productionPackages();
  const bundle = path.join(path.resolve(flags.out ?? path.join(root, 'dist')), `logpose-${platform}-${arch}`);
  const app = path.join(bundle, 'app');
  fs.rmSync(bundle, { recursive: true, force: true });
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(bundle, 'logpose.vbs'), windowsLauncher());
  fs.copyFileSync(path.join(root, 'desktop', 'icon', 'logpose.ico'), path.join(bundle, 'logpose.ico'));
  fs.copyFileSync(process.execPath, path.join(bundle, 'node.exe'));
  copyApp(app, packages);
  console.log(`pack: ${bundle} (node ${process.execPath})`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`pack: ${e.message}`);
    process.exit(e instanceof AppUsage ? 2 : 1);
  }
}
