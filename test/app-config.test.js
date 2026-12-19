// A1 완료 조건 5: 설정 파일과 명령줄 우선순위, --save, 오류
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AppUsage, configPath, readConfig, resolveApp, saveConfig } from '../src/appconfig.js';
import { appEnv, MAIN, readJson, start } from './app-helpers.js';
import { BIN, tmpdir } from './helpers.js';

test('5: 설정 파일 위치는 ~/.logpose/app.json, LOGPOSE_APP_CONFIG로 바꾼다. 없으면 빈 설정', () => {
  assert.equal(configPath({}, '/h'), path.join('/h', '.logpose', 'app.json'));
  assert.equal(configPath({ LOGPOSE_APP_CONFIG: '/x/a.json' }, '/h'), path.resolve('/x/a.json'));
  assert.deepEqual(readConfig(path.join(tmpdir(), 'none.json')), {});
});

test('5: 명령줄 > 설정 > 기본값', () => {
  assert.deepEqual(resolveApp([], {}), { mode: 'local', port: 4777, timeoutMs: 30_000, save: null });
  assert.deepEqual(resolveApp([], { remote: 'box' }), { mode: 'remote', remote: 'box', remotePort: 4777, port: 0, timeoutMs: 30_000, save: null });
  const cfg = { remote: 'box', remotePort: 5000, port: 6000 };
  assert.deepEqual(resolveApp([], cfg), { mode: 'remote', remote: 'box', remotePort: 5000, port: 6000, timeoutMs: 30_000, save: null });
  assert.deepEqual(resolveApp(['--remote', 'me@b2', '--remote-port=7000', '--port', '0', '--timeout', '5'], cfg), {
    mode: 'remote', remote: 'me@b2', remotePort: 7000, port: 0, timeoutMs: 5000, save: null,
  });
  // --local은 설정의 remote를 무시한다. 설정의 port 0은 로컬 모드에서 기본 포트
  assert.equal(resolveApp(['--local'], cfg).mode, 'local');
  assert.equal(resolveApp(['--local'], { remote: 'box', port: 0 }).port, 4777);
  assert.equal(resolveApp(['--local', '--port', '4999'], cfg).port, 4999);
});

test('5: --save는 기존 설정 위에 명령줄로 준 값만 덮어쓴다', () => {
  const o = resolveApp(['--remote', 'b2', '--save'], { remote: 'b1', remotePort: 5000 });
  assert.deepEqual(o.save, { remote: 'b2', remotePort: 5000 });
  assert.equal(o.remotePort, 5000, '지금 시작하는 값도 다음 실행과 같다');
  const file = path.join(tmpdir(), 'deep', 'app.json');
  saveConfig(file, o.save);
  assert.deepEqual(readConfig(file), { remote: 'b2', remotePort: 5000 });
});

test('5: 사용법 오류와 위험한 ssh 대상', () => {
  for (const argv of [
    ['--nope'], ['--remote'], ['--remote', '-oProxyCommand=x'], ['--remote', 'a b'], ['--remote', ''], ['--local', '--remote', 'b'], ['--save'],
    ['--port', 'x'], ['--port', '65536'], ['--local', '--port', '0'], ['--remote', 'b', '--remote-port', '0'], ['--timeout', '0'], ['extra'],
  ]) {
    assert.throws(() => resolveApp(argv, {}), AppUsage, argv.join(' '));
  }
});

test('5: 깨진 설정 파일은 경로와 필드를 알리고 종료 코드 2, 창도 터널도 만들지 않는다', async (t) => {
  const s = appEnv(t);
  fs.mkdirSync(path.dirname(s.config), { recursive: true });
  for (const [text, field] of [
    ['{ nope', /JSON/], ['[]', /객체/], ['{"remote": 3}', /remote/], ['{"remote": "-x"}', /remote/],
    ['{"remotePort": "4777"}', /remotePort/], ['{"port": 70000}', /port/],
  ]) {
    fs.writeFileSync(s.config, text);
    const r = await start(t, MAIN, [], { env: s.env }).done;
    assert.equal(r.code, 2, `${text}\n${r.out}${r.err}`);
    assert.ok(r.err.includes(s.config), r.err);
    assert.match(r.err, field);
  }
  // 깨진 파일은 --save로도 덮어쓰지 않는다
  const r = await start(t, BIN, ['app', '--remote', 'box', '--save'], { env: s.env }).done;
  assert.equal(r.code, 2);
  assert.equal(fs.readFileSync(s.config, 'utf8'), '{"port": 70000}');
  assert.equal(s.window(), null);
  assert.deepEqual(s.sshRuns(), []);
  assert.equal(readJson(s.config).port, 70000);
});
