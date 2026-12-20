// Windows 앱 묶음 (네트워크 없음). 설치 상태와 상관없게 저장소 사본과 가짜 웹뷰 패키지로, 자식 node의 platform만 바꿔 만든다
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { windowsLauncher } from '../desktop/pack.js';
import { asPlatform, ROOT } from './app-helpers.js';
import { tmpdir } from './helpers.js';

const { arch } = process;

function checkout({ webview = true } = {}) {
  const dir = tmpdir();
  for (const d of ['bin', 'src', 'ui', 'desktop', 'skills', 'package.json', 'README.md']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  if (webview) {
    const natives = { [`webview-win32-${arch}`]: { os: ['win32'], cpu: [arch] }, 'webview-other-cpu': { os: ['other'], cpu: ['cpu'] } };
    const put = (name, extra) => {
      const d = path.join(dir, 'node_modules', '@webviewjs', name);
      fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: `@webviewjs/${name}`, version: '0.6.0', ...extra }));
      fs.writeFileSync(path.join(d, 'index.js'), '');
      fs.writeFileSync(path.join(d, 'LICENSE'), 'MIT');
      fs.writeFileSync(path.join(d, 'docs', 'x.md'), '');
    };
    put('webview', { optionalDependencies: Object.fromEntries(Object.keys(natives).map((n) => [`@webviewjs/${n}`, '0.6.0'])) });
    for (const [n, extra] of Object.entries(natives)) put(n, extra);
    fs.mkdirSync(path.join(dir, 'node_modules', 'stray'));
    fs.writeFileSync(path.join(dir, 'node_modules', 'stray', 'package.json'), '{"name":"stray"}');
  }
  return dir;
}

const pack = (platform, dir, ...args) => spawnSync(process.execPath, [...asPlatform(platform), path.join(dir, 'desktop', 'pack.js'), ...args], { encoding: 'utf8' });

test('포장: Windows 묶음은 실행기·node.exe·아이콘과 앱 파일·이 플랫폼의 웹뷰', () => {
  const out = path.join(tmpdir(), 'out');
  const r = pack('win32', checkout(), '--out', out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const bundle = path.join(out, `logpose-win32-${arch}`);
  assert.deepEqual(fs.readdirSync(bundle).sort(), ['app', 'logpose.ico', 'logpose.vbs', 'node.exe']);
  assert.equal(fs.readFileSync(path.join(bundle, 'logpose.vbs'), 'utf8'), windowsLauncher());
  assert.equal(fs.statSync(path.join(bundle, 'node.exe')).size, fs.statSync(process.execPath).size, '지금 node를 넣는다');
  const app = path.join(bundle, 'app');
  for (const f of ['bin/logpose.js', 'src/server.js', 'ui/index.html', 'desktop/main.js', 'desktop/window.js', 'skills/logpose/SKILL.md', 'package.json']) {
    assert.ok(fs.existsSync(path.join(app, f)), f);
  }
  assert.equal(fs.existsSync(path.join(app, 'desktop', 'pack.js')), false);
  assert.deepEqual(fs.readdirSync(path.join(app, 'node_modules')), ['@webviewjs']);
  assert.deepEqual(fs.readdirSync(path.join(app, 'node_modules', '@webviewjs')).sort(), ['webview', `webview-win32-${arch}`], '이 플랫폼 것만');
});

test('포장: Windows가 아니면 "Windows에서만" 오류로 끝나고 아무것도 만들지 않는다', () => {
  const out = path.join(tmpdir(), 'out');
  for (const platform of ['darwin', 'linux']) {
    const r = pack(platform, checkout(), '--out', out);
    assert.equal(r.status, 1, platform);
    assert.match(r.stderr, /Windows에서만/);
    assert.equal(fs.existsSync(out), false);
  }
});

test('포장: 웹뷰가 없으면 만들지 않고, 인수 오류를 알린다', () => {
  const out = path.join(tmpdir(), 'out');
  const r = pack('win32', checkout({ webview: false }), '--out', out);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /창 모듈이 설치되지 않았습니다/);
  assert.equal(fs.existsSync(out), false);
  assert.equal(pack('win32', ROOT, '--wat').status, 2);
});

test('포장: Windows 실행기는 콘솔 창 없이(창 모드 0) 묶인 node 또는 PATH의 node로 띄우고 인수를 넘긴다', () => {
  const text = windowsLauncher();
  assert.match(text, /\.Run\(?.*, 0, False/);
  assert.match(text, /node\.exe/);
  assert.match(text, /app\\desktop\\main\.js/);
  assert.match(text, /WScript\.Arguments/);
  assert.ok(/^[\x00-\x7f]*$/.test(text), 'ANSI로 읽혀도 깨지지 않게 ASCII만');
});

test('포장: dist/는 git에서 제외', () => {
  assert.match(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'), /^dist\/$/m);
});
