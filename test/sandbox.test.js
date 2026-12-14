// 실행 경계 설정의 OS별 모양 (어느 OS에서나 돈다). 실제 경계 적용은 m2.test.js의 [OS 경계] 시험이 확인한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bwrapArgs, kindOf, profile, rules, wrap } from '../src/sandbox.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('Linux 경계: 거부 → 허용 → 허용 안 거부 → 읽기 거부 순으로 묶고, 없는 폴더는 만들어 두며 없는 키 파일은 건너뛴다', () => {
  const root = tmp('todo-sb-');
  const repo = path.join(root, 'repo');
  const data = path.join(root, 'data');
  const ws = path.join(data, 'ws', 't1');
  const ref = path.join(ws, '.git', 'refs', 'logpose');
  const key = path.join(data, '.lease-key');
  fs.mkdirSync(repo);
  fs.mkdirSync(data);
  fs.writeFileSync(key, 'secret');
  const a = bwrapArgs({ deny: [repo, data], allow: [ws], denyInAllow: [ref], denyRead: [key, path.join(data, 'missing-key')] });
  assert.deepEqual(a.slice(0, 3), ['--dev-bind', '/', '/']);
  assert.equal(a.at(-1), '--');
  const pairs = [];
  for (let i = 3; i < a.length - 1; i += 3) pairs.push([a[i], a[i + 2]]);
  assert.deepEqual(
    pairs.map(([o, p]) => `${o} ${p}`),
    [`--ro-bind ${repo}`, `--ro-bind ${data}`, `--bind ${ws}`, `--ro-bind ${ref}`, `--ro-bind ${key}`],
    '뒤에 묶은 것이 우선이므로 순서가 규칙이다',
  );
  assert.ok(fs.statSync(ws).isDirectory() && fs.statSync(ref).isDirectory(), '없는 폴더는 만들어 둔다 (경계 안에서 새로 만들지 못하게)');
  const blank = a[a.indexOf(key) - 1];
  assert.equal(fs.statSync(blank).size, 0, '키는 빈 파일로 가린다');
  assert.equal(fs.statSync(blank).mode & 0o777, 0, '가림 파일은 권한 000');
});

test('경계 설정은 OS별 모양으로 만들고, wrap은 그 모양대로 명령을 감싼다', () => {
  assert.equal(kindOf('darwin'), 'seatbelt');
  assert.equal(kindOf('linux'), 'bwrap');
  assert.equal(kindOf('win32'), null);
  const d = tmp('todo-sb-');
  const spec = { deny: [d], allow: [], denyInAllow: [], denyRead: [] };
  assert.deepEqual(rules(spec, 'seatbelt'), { profile: profile(spec) });
  assert.deepEqual(rules(spec, 'bwrap').args, ['--dev-bind', '/', '/', '--ro-bind', d, d, '--']);
  assert.throws(() => rules(spec, null), /지원하지 않는 실행 경계/);
  assert.deepEqual(wrap({ bin: '/x/sandbox-exec', profile: 'P' }, '/bin/sh', ['-c', 'a']), ['/x/sandbox-exec', ['-p', 'P', '/bin/sh', '-c', 'a']]);
  assert.deepEqual(wrap({ bin: '/x/bwrap', args: ['--dev-bind', '/', '/', '--'] }, '/bin/sh', ['-c', 'a']), ['/x/bwrap', ['--dev-bind', '/', '/', '--', '/bin/sh', '-c', 'a']]);
  assert.deepEqual(wrap(null, '/bin/sh', ['-c', 'a']), ['/bin/sh', ['-c', 'a']]);
});
