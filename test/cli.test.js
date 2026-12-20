// CLI: serve·app·install·도움말만 받는다. 작업을 만들고 다루는 일은 lp가 서버를 거쳐 한다
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BIN, tmpdir } from './helpers.js';

function cli(...args) {
  const data = path.join(tmpdir(), 'data');
  const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, LOGPOSE_DATA: data }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr, data };
}

test('CLI: 도움말은 serve·app·install만 안내한다. 명령이 없으면 같은 글과 2', () => {
  for (const a of ['help', '--help', '-h']) {
    const r = cli(a);
    assert.equal(r.code, 0, a);
    assert.deepEqual([...new Set([...r.out.matchAll(/^ {2}logpose (\S+)/gm)].map((m) => m[1]))], ['serve', 'app', 'install']);
  }
  assert.equal(cli().code, 2);
});

test('CLI: 없어진 명령과 모르는 명령은 2, 데이터 폴더를 만들지 않는다', () => {
  for (const cmd of ['create', 'list', 'show', 'abort', 'retry', 'import', 'up', 'uninstall', 'frobnicate']) {
    const r = cli(cmd, 'T-0001');
    assert.equal(r.code, 2, cmd);
    assert.match(r.err, new RegExp(`알 수 없는 명령: ${cmd}`));
    assert.equal(fs.existsSync(r.data), false, cmd);
  }
});
