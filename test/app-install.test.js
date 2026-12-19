// A1 완료 조건 7: install / uninstall. 모두 임시 HOME, Windows 사용자 Path는 대역
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { autoInstall, cmdShim, install, SHIM_MARKER, shShim, uninstall, userPathUpdate } from '../src/install.js';
import { ROOT } from './app-helpers.js';
import { BIN, tmpdir } from './helpers.js';

const SKILL = path.join(ROOT, 'skills', 'logpose');

function home(...agents) {
  const h = tmpdir('logpose-home-');
  for (const a of agents) fs.mkdirSync(path.join(h, a));
  return h;
}

function cli(args, h) {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, HOME: h, USERPROFILE: h }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const same = (a, b) => fs.realpathSync(a) === fs.realpathSync(b);

test('7: 만들기 → 이미 최신 → 지우기 (macOS·Linux)', () => {
  const h = home('.claude', '.codex');
  let r = cli(['install'], h);
  assert.equal(r.code, 0, r.out + r.err);
  const shim = path.join(h, '.local', 'bin', 'logpose');
  assert.ok(fs.readFileSync(shim, 'utf8').includes(SHIM_MARKER));
  const run = spawnSync(shim, ['help'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /logpose app/);
  for (const a of ['.claude', '.codex']) assert.ok(same(path.join(h, a, 'skills', 'logpose'), SKILL));
  assert.match(r.out, /PATH에 없/, 'PATH 안내');
  assert.deepEqual(fs.readdirSync(h).sort(), ['.claude', '.codex', '.local', '.logpose'], '셸 설정 파일을 만들지 않는다 (.logpose는 만든 링크 기록)');

  const before = fs.statSync(shim).mtimeMs;
  r = cli(['install'], h);
  assert.equal(r.code, 0);
  assert.equal(r.out.match(/이미 최신/g).length, 3, r.out);
  assert.equal(fs.statSync(shim).mtimeMs, before);

  r = cli(['uninstall'], h);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(shim), false);
  for (const a of ['.claude', '.codex']) assert.deepEqual(fs.readdirSync(path.join(h, a, 'skills')), []);
  assert.ok(fs.existsSync(path.join(SKILL, 'SKILL.md')), '링크만 지웠다');
});

test('7: 에이전트 홈이 없으면 건너뛰고 만들지 않는다. --bin, --no-skills', () => {
  const h = home('.claude');
  let r = cli(['install'], h);
  assert.equal(r.code, 0);
  assert.equal(fs.existsSync(path.join(h, '.codex')), false);
  const h2 = home('.claude');
  const bin = path.join(h2, 'tools');
  r = cli(['install', '--bin', bin, '--no-skills'], h2);
  assert.equal(r.code, 0);
  assert.ok(fs.existsSync(path.join(bin, 'logpose')));
  assert.equal(fs.existsSync(path.join(h2, '.claude', 'skills')), false);
  assert.equal(fs.existsSync(path.join(h2, '.local')), false);
  assert.equal(cli(['uninstall', `--bin=${bin}`], h2).code, 0);
  assert.deepEqual(fs.readdirSync(bin), []);
  assert.equal(cli(['install', '--what'], h2).code, 2);
  assert.equal(cli(['install', '--bin'], h2).code, 2);
});

test('7: 남의 파일·링크·폴더는 건드리지 않고 "건너뜀"과 종료 코드 1', () => {
  const h = home('.claude', '.codex');
  const shim = path.join(h, '.local', 'bin', 'logpose');
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, '#!/bin/sh\necho mine\n');
  const claude = path.join(h, '.claude', 'skills', 'logpose');
  fs.mkdirSync(claude, { recursive: true });
  fs.writeFileSync(path.join(claude, 'SKILL.md'), 'mine');
  // 이름만 같은 다른 사람의 skills/logpose
  const theirs = path.join(h, 'other', 'skills', 'logpose');
  fs.mkdirSync(theirs, { recursive: true });
  const codex = path.join(h, '.codex', 'skills', 'logpose');
  fs.mkdirSync(path.dirname(codex));
  fs.symlinkSync(theirs, codex);

  for (const cmd of ['install', 'uninstall']) {
    const r = cli([cmd], h);
    assert.equal(r.code, 1, cmd);
    assert.equal((r.out + r.err).match(/건너뜀/g).length, 3, r.out + r.err);
    assert.equal(fs.readFileSync(shim, 'utf8'), '#!/bin/sh\necho mine\n');
    assert.equal(fs.readFileSync(path.join(claude, 'SKILL.md'), 'utf8'), 'mine');
    assert.equal(fs.readlinkSync(codex), theirs);
  }
});

/** 다른 자리의 logpose 저장소(또는 포장 앱) 사본 */
function otherLogpose(dir) {
  fs.mkdirSync(path.join(dir, 'skills', 'logpose'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skills', 'logpose', 'SKILL.md'), 'x');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"logpose"}');
  return dir;
}

test('7: install이 만든 링크는 저장소·앱을 옮겨 끊어져도 새 자리로 바꾸고 uninstall이 지운다', () => {
  const h = home('.claude', '.codex');
  const links = ['.claude', '.codex'].map((a) => path.join(h, a, 'skills', 'logpose'));
  const old = otherLogpose(path.join(h, 'old'));
  assert.equal(install({ root: old, home: h, env: {} }).code, 0);
  // 하나는 살아 있는 다른 자리에서, 하나는 끊어진 상태에서 옮긴다
  let r = install({ root: ROOT, home: h, env: {} });
  assert.equal(r.code, 0, r.lines.join('\n'));
  for (const l of links) assert.ok(same(l, SKILL));
  assert.ok(!fs.readFileSync(path.join(h, '.local', 'bin', 'logpose'), 'utf8').includes(old));

  assert.equal(install({ root: old, home: h, env: {} }).code, 0);
  fs.renameSync(old, path.join(h, 'moved'));
  r = install({ root: path.join(h, 'moved'), home: h, env: {} });
  assert.equal(r.code, 0, r.lines.join('\n'));
  for (const l of links) assert.ok(same(l, path.join(h, 'moved', 'skills', 'logpose')));
  // 끊어진 채로도 지울 수 있다
  fs.renameSync(path.join(h, 'moved'), path.join(h, 'gone'));
  assert.equal(uninstall({ home: h, env: {} }).code, 0);
  for (const l of links) assert.equal(fs.lstatSync(l, { throwIfNoEntry: false }), undefined);
});

test('수정 1차 #1: 손으로 만든 링크는 바꾸거나 지우지 않는다 — 끊어진 것, 다른 logpose, 같은 대상', () => {
  const h = home('.claude', '.codex');
  const claude = path.join(h, '.claude', 'skills', 'logpose');
  const codex = path.join(h, '.codex', 'skills', 'logpose');
  for (const l of [claude, codex]) fs.mkdirSync(path.dirname(l));
  const gone = path.join(h, 'gone', 'skills', 'logpose'); // 끊어진 남의 링크
  const other = path.join(otherLogpose(path.join(h, 'other')), 'skills', 'logpose');
  fs.symlinkSync(gone, claude);
  fs.symlinkSync(other, codex);
  for (const run of [() => install({ root: ROOT, home: h, env: {} }), () => uninstall({ home: h, env: {} })]) {
    const r = run();
    assert.equal(r.code, 1, r.lines.join('\n'));
    for (const l of [claude, codex]) assert.ok(r.lines.some((x) => x.startsWith('건너뜀') && x.includes(l)), r.lines.join('\n'));
    assert.equal(fs.readlinkSync(claude), gone);
    assert.equal(fs.readlinkSync(codex), other);
  }

  // 같은 대상: install은 이미 최신, uninstall은 남긴다
  for (const l of [claude, codex]) {
    fs.unlinkSync(l);
    fs.symlinkSync(SKILL, l);
  }
  const r = install({ root: ROOT, home: h, env: {} });
  assert.equal(r.code, 0, r.lines.join('\n'));
  for (const l of [claude, codex]) assert.ok(r.lines.some((x) => x.startsWith('이미 최신') && x.includes(l)), r.lines.join('\n'));
  uninstall({ home: h, env: {} });
  for (const l of [claude, codex]) assert.equal(fs.readlinkSync(l), SKILL);
});

test('수정 1차 #1: install이 만든 뒤 손으로 다른 대상으로 바꾼 링크도 남긴다', () => {
  const h = home('.claude', '.codex');
  const claude = path.join(h, '.claude', 'skills', 'logpose');
  const codex = path.join(h, '.codex', 'skills', 'logpose');
  assert.equal(install({ root: ROOT, home: h, env: {} }).code, 0);
  const other = path.join(otherLogpose(path.join(h, 'other')), 'skills', 'logpose');
  fs.unlinkSync(claude);
  fs.symlinkSync(other, claude);
  let r = install({ root: ROOT, home: h, env: {} });
  assert.equal(r.code, 1, r.lines.join('\n'));
  assert.equal(fs.readlinkSync(claude), other);
  r = uninstall({ home: h, env: {} });
  assert.equal(r.code, 1, r.lines.join('\n'));
  assert.equal(fs.readlinkSync(claude), other);
  assert.equal(fs.existsSync(codex), false, '그대로인 링크는 지운다');
});

/** 같은 HOME을 가리키는 다른 경로 (심볼릭 링크) */
function homeAlias(h) {
  const alias = path.join(tmpdir('logpose-alias-'), 'home');
  fs.symlinkSync(h, alias);
  return alias;
}

test('수정 2차 #1: 같은 HOME을 다른 경로로 불러도 install이 만든 링크를 알아보고 지운다', () => {
  const real = fs.realpathSync(home('.claude', '.codex'));
  const alias = homeAlias(real);
  const links = ['.claude', '.codex'].map((a) => path.join(real, a, 'skills', 'logpose'));
  const old = otherLogpose(path.join(real, 'old'));
  for (const [a, b] of [[real, alias], [alias, real]]) {
    // 명령으로 만들고 지우기
    let r = cli(['install'], a);
    assert.equal(r.code, 0, r.out + r.err);
    r = cli(['uninstall'], b);
    assert.equal(r.code, 0, r.out + r.err);
    for (const l of links) assert.equal(fs.lstatSync(l, { throwIfNoEntry: false }), undefined, l);
    assert.equal(fs.existsSync(path.join(real, '.logpose', 'skill-links.json')), false, '기록도 남지 않는다');
    // 다른 경로로 다시 설치하면 새 자리로 바꾼다
    assert.equal(install({ root: old, home: a, env: {} }).code, 0);
    const moved = install({ root: ROOT, home: b, env: {} });
    assert.equal(moved.code, 0, moved.lines.join('\n'));
    for (const l of links) assert.ok(same(l, SKILL));
    assert.equal(uninstall({ home: a, env: {} }).code, 0);
  }
});

test('수정 2차 #1: 다른 경로로 불러도 손으로 만든 링크와 손으로 바꾼 링크는 남긴다', () => {
  const real = fs.realpathSync(home('.claude', '.codex'));
  const alias = homeAlias(real);
  const claude = path.join(real, '.claude', 'skills', 'logpose');
  const codex = path.join(real, '.codex', 'skills', 'logpose');
  const other = path.join(otherLogpose(path.join(real, 'other')), 'skills', 'logpose');
  // claude는 손으로 만든 같은 대상, codex는 install이 만든 뒤 손으로 바꾼 것
  fs.mkdirSync(path.dirname(claude));
  fs.symlinkSync(SKILL, claude);
  assert.equal(install({ root: ROOT, home: real, env: {} }).code, 0);
  fs.unlinkSync(codex);
  fs.symlinkSync(other, codex);
  const r = uninstall({ home: alias, env: {} });
  assert.equal(r.code, 1, r.lines.join('\n'));
  assert.equal(r.lines.filter((l) => l.startsWith('건너뜀')).length, 2, r.lines.join('\n'));
  assert.equal(fs.readlinkSync(claude), SKILL);
  assert.equal(fs.readlinkSync(codex), other);
});

test('7: 실행 파일 내용 — 공백·따옴표 경로, Windows cmd와 Git Bash', () => {
  const root = path.join(tmpdir(), "it's a root");
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'logpose.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const file = path.join(root, 'logpose');
  fs.writeFileSync(file, shShim(process.execPath, root), { mode: 0o755 });
  const r = spawnSync(file, ['a b', "c'd", '$HOME'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout), ['a b', "c'd", '$HOME']);
  assert.equal(
    cmdShim('C:\\Program Files\\nodejs\\node.exe', 'C:\\R&D\\100%\\logpose'),
    `@rem ${SHIM_MARKER}\r\n@"C:\\Program Files\\nodejs\\node.exe" "C:\\R&D\\100%%\\logpose\\bin\\logpose.js" %*\r\n`,
  );
  const git = shShim('C:\\Program Files\\nodejs\\node.exe', 'C:\\logpose', 'win32');
  assert.ok(git.includes("'C:/Program Files/nodejs/node.exe'") && git.includes("'C:/logpose/bin/logpose.js'"), git);
});

test('7: Windows — cmd와 sh 두 파일, 사용자 Path는 한 번만 더하고 uninstall은 install이 더한 것만 뺀다', () => {
  const h = home();
  const local = path.join(h, 'AppData', 'Local');
  const bin = path.join(local, 'logpose', 'bin');
  let stored = { value: '%USERPROFILE%\\go\\bin;C:\\Tools', kind: 'ExpandString' };
  const writes = [];
  const userPath = { get: () => stored, set: (value, kind) => writes.push((stored = { value, kind })) };
  const o = { root: ROOT, platform: 'win32', home: h, env: { LOCALAPPDATA: local }, bin, userPath };
  assert.equal(install(o).code, 0);
  assert.deepEqual(fs.readdirSync(bin).filter((f) => !f.startsWith('.')).sort(), ['logpose', 'logpose.cmd']);
  assert.deepEqual(stored, { value: `%USERPROFILE%\\go\\bin;C:\\Tools;${bin}`, kind: 'ExpandString' });
  assert.equal(install(o).code, 0);
  assert.equal(writes.length, 1);
  assert.equal(uninstall(o).code, 0);
  assert.deepEqual(stored, { value: '%USERPROFILE%\\go\\bin;C:\\Tools', kind: 'ExpandString' });
  assert.deepEqual(fs.readdirSync(bin), []);

  // --no-path, 그리고 사용자가 직접 더한 항목은 uninstall이 남긴다
  install({ ...o, path: false });
  assert.equal(writes.length, 2);
  stored = { value: bin, kind: 'String' };
  install(o);
  uninstall(o);
  assert.equal(stored.value, bin);

  // 쓰기 실패는 종료 코드 1
  const r = install({ ...o, userPath: { get: () => ({ value: '', kind: null }), set: () => { throw new Error('denied'); } } });
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => /건너뜀.*denied/.test(l)), r.lines.join('\n'));
});

test('7: 사용자 Path 갱신 — 다른 항목은 글자 그대로, 대소문자·끝 슬래시는 같은 항목', () => {
  const bin = 'C:\\Users\\u\\AppData\\Local\\logpose\\bin';
  assert.equal(userPathUpdate(null, bin, 'add'), bin);
  assert.equal(userPathUpdate(`C:\\a;${bin.toUpperCase()}\\`, bin, 'add'), null);
  assert.equal(userPathUpdate('%LocalAppData%\\logpose\\bin', bin, 'add', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }), null);
  assert.equal(userPathUpdate(`C:\\a;${bin};C:\\b`, bin, 'remove'), 'C:\\a;C:\\b');
  assert.equal(userPathUpdate('C:\\a', bin, 'remove'), null);
});

test('9: autoInstall은 packed.json이 있을 때만 돌고, 실패해도 던지지 않는다', () => {
  const root = tmpdir();
  let runs = 0;
  const run = () => {
    runs += 1;
    throw new Error('nope');
  };
  const lines = [];
  assert.equal(autoInstall({ root, run, log: (l) => lines.push(l) }), null);
  assert.equal(runs, 0);
  fs.writeFileSync(path.join(root, 'packed.json'), '{"platform":"linux","launcher":"../logpose"}');
  autoInstall({ root, run, log: (l) => lines.push(l) });
  assert.equal(runs, 1);
  assert.match(lines.join('\n'), /nope/);
});
