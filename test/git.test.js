import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as git from '../src/git.js';

function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-git-')));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored/\n');
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return dir;
}
const sh = (cwd, c) => execSync(c, { cwd, encoding: 'utf8' });

test('snapshot은 사용자의 index와 HEAD를 건드리지 않는다', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'staged.txt'), 's\n');
  sh(dir, 'git add staged.txt');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'u\n');
  const head = sh(dir, 'git rev-parse HEAD');
  const cachedBefore = sh(dir, 'git diff --cached --name-only');
  git.snapshot(dir);
  assert.equal(sh(dir, 'git diff --cached --name-only'), cachedBefore);
  assert.equal(sh(dir, 'git rev-parse HEAD'), head);
  assert.match(sh(dir, 'git status --porcelain'), /\?\? untracked\.txt/);
});

test('변경 목록·추가된 줄·복구 (수정, 새 파일, 삭제, 한글 파일명, ignore)', () => {
  const dir = repo();
  const base = git.snapshot(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\nb\n');
  fs.writeFileSync(path.join(dir, '새파일.txt'), '+++ 줄\n');
  fs.mkdirSync(path.join(dir, 'ignored'));
  fs.writeFileSync(path.join(dir, 'ignored', 'x.txt'), 'x\n');
  const after = git.snapshot(dir);
  const ch = git.changes(dir, base, after).map((c) => `${c.status} ${c.path}`).sort();
  assert.deepEqual(ch, ['A 새파일.txt', 'M a.txt']);
  const added = git.addedLines(dir, base, after);
  assert.deepEqual(added.find((x) => x.file === 'a.txt'), { file: 'a.txt', line: 2, text: 'b' });
  assert.deepEqual(added.find((x) => x.file === '새파일.txt'), { file: '새파일.txt', line: 1, text: '+++ 줄' }, '"+++"로 시작하는 내용 줄을 헤더로 오해하지 않음');

  git.restoreFile(dir, base, 'a.txt');
  git.restoreFile(dir, base, '새파일.txt');
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a\n');
  assert.ok(!fs.existsSync(path.join(dir, '새파일.txt')));

  fs.rmSync(path.join(dir, 'a.txt'));
  const del = git.snapshot(dir);
  assert.deepEqual(git.changes(dir, base, del), [{ status: 'D', path: 'a.txt' }]);
  git.restoreFile(dir, base, 'a.txt');
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a\n');
});
