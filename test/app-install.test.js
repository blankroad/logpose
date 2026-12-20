// logpose install: 실행기 하나와 스킬 링크 둘. 모두 임시 HOME
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shShim } from '../src/install.js';
import { asPlatform, ROOT } from './app-helpers.js';
import { BIN, tmpdir } from './helpers.js';

const SKILL = path.join(ROOT, 'skills', 'logpose');

function home(...agents) {
  const h = tmpdir('logpose-home-');
  for (const a of agents) fs.mkdirSync(path.join(h, a));
  return h;
}

function cli(args, h, nodeArgs = []) {
  const r = spawnSync(process.execPath, [...nodeArgs, BIN, ...args], { cwd: h, env: { ...process.env, HOME: h, USERPROFILE: h }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('install: 실행기와 스킬 링크를 만들고, 다시 부르면 이미 최신', () => {
  const h = home('.claude', '.codex');
  let r = cli(['install'], h);
  assert.equal(r.code, 0, r.out + r.err);
  const shim = path.join(h, '.local', 'bin', 'logpose');
  const run = spawnSync(shim, ['help'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /logpose app/);
  for (const a of ['.claude', '.codex']) assert.equal(fs.realpathSync(path.join(h, a, 'skills', 'logpose')), fs.realpathSync(SKILL));
  assert.match(r.out, /PATH에 없/, 'PATH 안내');
  assert.deepEqual(fs.readdirSync(h).sort(), ['.claude', '.codex', '.local'], '셸 설정이나 기록 파일을 만들지 않는다');

  const before = fs.statSync(shim).mtimeMs;
  r = cli(['install'], h);
  assert.equal(r.code, 0);
  assert.equal(r.out.match(/이미 최신/g).length, 3, r.out);
  assert.equal(fs.statSync(shim).mtimeMs, before);
});

test('install: 에이전트 홈이 없으면 건너뛰고 만들지 않는다', () => {
  const h = home('.claude');
  const r = cli(['install'], h);
  assert.equal(r.code, 0);
  assert.ok(fs.existsSync(path.join(h, '.claude', 'skills', 'logpose')));
  assert.equal(fs.existsSync(path.join(h, '.codex')), false);
});

test('install: 이미 있는 파일·폴더·링크(끊어진 것 포함)는 덮어쓰지 않고 "건너뜀"과 종료 코드 1', () => {
  const h = home('.claude', '.codex');
  const shim = path.join(h, '.local', 'bin', 'logpose');
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, '#!/bin/sh\necho mine\n');
  const claude = path.join(h, '.claude', 'skills', 'logpose');
  fs.mkdirSync(claude, { recursive: true });
  fs.writeFileSync(path.join(claude, 'SKILL.md'), 'mine');
  const codex = path.join(h, '.codex', 'skills', 'logpose');
  fs.mkdirSync(path.dirname(codex));
  const gone = path.join(h, 'gone', 'skills', 'logpose');
  const theirs = path.join(h, 'other', 'skills', 'logpose');
  fs.mkdirSync(theirs, { recursive: true });
  for (const target of [gone, theirs]) {
    fs.rmSync(codex, { force: true });
    fs.symlinkSync(target, codex);
    const r = cli(['install'], h);
    assert.equal(r.code, 1);
    assert.equal(r.out.match(/건너뜀/g).length, 3, r.out + r.err);
    for (const p of [shim, claude, codex]) assert.ok(r.out.includes(p), r.out);
    assert.equal(fs.readFileSync(shim, 'utf8'), '#!/bin/sh\necho mine\n');
    assert.equal(fs.readFileSync(path.join(claude, 'SKILL.md'), 'utf8'), 'mine');
    assert.equal(fs.readlinkSync(codex), target);
  }
});

test('install: 내용이 같아도 실행 권한이 없는 실행기는 최신이 아니다 — 그대로 두고 "건너뜀"과 1', () => {
  const h = home();
  const shim = path.join(h, '.local', 'bin', 'logpose');
  assert.equal(cli(['install'], h).code, 0);
  const text = fs.readFileSync(shim, 'utf8');
  fs.chmodSync(shim, 0o644);
  const r = cli(['install'], h);
  assert.equal(r.code, 1, r.out + r.err);
  assert.ok(r.out.includes(`건너뜀: ${shim}`), r.out);
  assert.equal(fs.readFileSync(shim, 'utf8'), text);
  assert.equal(fs.statSync(shim).mode & 0o777, 0o644);
});

test('install: 없어진 옵션과 uninstall은 사용법 오류 2, 아무것도 만들지 않는다', () => {
  const h = home('.claude');
  for (const args of [['install', '--bin', 'x'], ['install', '--no-path'], ['install', '--no-skills'], ['uninstall']]) assert.equal(cli(args, h).code, 2, args.join(' '));
  assert.deepEqual(fs.readdirSync(h), ['.claude']);
  assert.deepEqual(fs.readdirSync(path.join(h, '.claude')), []);
});

test('install: Windows에서는 앱 묶음을 쓰라는 한 줄 오류', () => {
  const h = home('.claude');
  const r = cli(['install'], h, asPlatform('win32'));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /^[^\n]*Windows[^\n]*앱 묶음[^\n]*\n$/);
  assert.equal(r.out, '');
  assert.deepEqual(fs.readdirSync(h), ['.claude']);
});

test('install: 실행기는 공백·따옴표가 든 경로와 인수를 그대로 넘긴다', () => {
  const root = path.join(tmpdir(), "it's a root");
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'logpose.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const file = path.join(root, 'logpose');
  fs.writeFileSync(file, shShim(process.execPath, root), { mode: 0o755 });
  const r = spawnSync(file, ['a b', "c'd", '$HOME'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout), ['a b', "c'd", '$HOME']);
});
