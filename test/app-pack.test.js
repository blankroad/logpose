// A1 완료 조건 9: 포장 (--system-node, 네트워크 없음). 설치 상태와 상관없게 저장소 사본과 가짜 웹뷰 패키지로 만든다
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { decodePng } from '../desktop/png.js';
import { windowsLauncher } from '../desktop/pack.js';
import { appEnv, freePort, ROOT, start } from './app-helpers.js';
import { tmpdir } from './helpers.js';

const { platform, arch } = process;

function checkout({ webview = true } = {}) {
  const dir = tmpdir();
  for (const d of ['bin', 'src', 'ui', 'desktop', 'skills', 'package.json', 'README.md']) fs.cpSync(path.join(ROOT, d), path.join(dir, d), { recursive: true });
  if (webview) {
    const natives = { [`webview-${platform}-${arch}`]: { os: [platform], cpu: [arch] }, 'webview-other-cpu': { os: ['other'], cpu: ['cpu'] } };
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

const pack = (dir, ...args) => spawnSync(process.execPath, [path.join(dir, 'desktop', 'pack.js'), ...args], { encoding: 'utf8' });

test('9: --system-node 묶음의 구조와 packed.json, 포장 앱 실행(자동 install, 데이터 폴더)', async (t) => {
  const out = path.join(tmpdir(), 'out');
  const r = pack(checkout(), '--system-node', '--out', out);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const mac = platform === 'darwin';
  const bundle = path.join(out, mac ? 'logpose.app' : `logpose-${platform}-${arch}`);
  const app = mac ? path.join(bundle, 'Contents', 'Resources', 'app') : path.join(bundle, 'app');
  for (const f of ['bin/logpose.js', 'src/server.js', 'ui/index.html', 'desktop/main.js', 'desktop/window.js', 'desktop/icon/logpose-256.png', 'skills/logpose/SKILL.md', 'package.json']) {
    assert.ok(fs.existsSync(path.join(app, f)), f);
  }
  assert.equal(fs.existsSync(path.join(app, 'desktop', 'pack.js')), false);
  assert.deepEqual(fs.readdirSync(path.join(app, 'node_modules')), ['@webviewjs']);
  assert.deepEqual(fs.readdirSync(path.join(app, 'node_modules', '@webviewjs')).sort(), ['webview', `webview-${platform}-${arch}`].sort(), '이 플랫폼 것만');
  const packed = JSON.parse(fs.readFileSync(path.join(app, 'packed.json'), 'utf8'));
  assert.equal(packed.platform, platform);
  const launcher = path.resolve(app, packed.launcher);
  assert.ok(fs.statSync(launcher).isFile(), launcher);
  assert.equal(fs.existsSync(path.join(path.dirname(launcher), 'node')), false, '런타임 없음');
  if (mac) {
    const plist = fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8');
    assert.match(plist, /<key>CFBundleExecutable<\/key><string>logpose<\/string>/);
    assert.ok(fs.existsSync(path.join(bundle, 'Contents', 'Resources', 'logpose.icns')));
  }
  if (platform === 'win32') return;

  // 실행기로 띄운다: 임시 HOME에 install, 데이터는 ~/.logpose/data
  const s = appEnv(t);
  delete s.env.LOGPOSE_DATA;
  fs.mkdirSync(path.join(s.home, '.claude'));
  const sh = path.join(s.dir, 'run.mjs');
  fs.writeFileSync(sh, `import{spawn}from'node:child_process';const p=spawn(${JSON.stringify(launcher)},process.argv.slice(2),{stdio:'inherit'});p.on('exit',c=>process.exit(c??1));`);
  const env = { ...s.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` };
  const run = start(t, sh, ['--local', '--port', String(await freePort())], { env, cwd: s.dir });
  const w = await s.opened();
  assert.equal(w.status, 200);
  process.kill(w.pid, 'SIGTERM');
  const done = await run.done;
  assert.equal(done.code, 0, done.out + done.err);
  assert.ok(done.out.includes(path.join(s.home, '.logpose', 'data')), done.out);
  assert.equal(fs.existsSync(path.join(s.dir, 'data')), false);
  assert.ok(fs.readFileSync(path.join(s.home, '.local', 'bin', 'logpose'), 'utf8').includes(app));
  assert.equal(fs.realpathSync(path.join(s.home, '.claude', 'skills', 'logpose')), fs.realpathSync(path.join(app, 'skills', 'logpose')));
});

test('9: 체크아웃에서 앱을 띄우면 install을 하지 않는다', async (t) => {
  const s = appEnv(t);
  fs.mkdirSync(path.join(s.home, '.claude'));
  const app = start(t, path.join(ROOT, 'desktop', 'main.js'), ['--port', String(await freePort())], { env: s.env });
  const w = await s.opened();
  process.kill(w.pid, 'SIGTERM');
  assert.equal((await app.done).code, 0);
  assert.deepEqual(fs.readdirSync(s.home), ['.claude']);
  assert.deepEqual(fs.readdirSync(path.join(s.home, '.claude')), []);
});

test('9: 웹뷰가 없으면 만들지 않고, 인수 오류를 알린다', () => {
  const out = path.join(tmpdir(), 'out');
  const r = pack(checkout({ webview: false }), '--system-node', '--out', out);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /창 모듈이 설치되지 않았습니다/);
  assert.equal(fs.existsSync(out), false);
  assert.notEqual(pack(ROOT, '--system-node', '--node', 'x').status, 0);
  assert.notEqual(pack(ROOT, '--wat').status, 0);
});

test('9: Windows 실행기는 콘솔 창 없이(창 모드 0) 묶인 node 또는 PATH의 node로 띄우고 인수를 넘긴다', () => {
  const text = windowsLauncher();
  assert.match(text, /\.Run\(?.*, 0, False/);
  assert.match(text, /node\.exe/);
  assert.match(text, /app\\desktop\\main\.js/);
  assert.match(text, /WScript\.Arguments/);
  assert.ok(/^[\x00-\x7f]*$/.test(text), 'ANSI로 읽혀도 깨지지 않게 ASCII만');
});

test('2·9: 아이콘은 투명 모서리의 256px PNG, dist/는 git에서 제외', () => {
  const { width, height, rgba } = decodePng(fs.readFileSync(path.join(ROOT, 'desktop', 'icon', 'logpose-256.png')));
  assert.deepEqual([width, height, rgba.length], [256, 256, 256 * 256 * 4]);
  assert.equal(rgba[3], 0);
  assert.match(fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'), /^dist\/$/m);
});
