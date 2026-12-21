// 완료 조건 2: 작업 생성과 격리 사본
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTask } from '../src/engine.js';
import { load, workDir } from '../src/store.js';
import { git, makeRepo, taskFile, tmpdir } from './helpers.js';

test('원본 HEAD를 기준으로, 미커밋 변경을 포함한 작업 트리로 격리 사본을 만든다', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const data = path.join(root, 'data');
  fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n'); // 미커밋 수정
  fs.writeFileSync(path.join(repo, 'staged.txt'), 'staged\n');
  git(repo, 'add', 'staged.txt'); // 스테이징만
  fs.mkdirSync(path.join(repo, 'ignored'));
  fs.writeFileSync(path.join(repo, 'ignored', 'x'), 'secret');
  const before = { head: git(repo, 'rev-parse', 'HEAD'), index: git(repo, 'ls-files', '-s'), status: git(repo, 'status', '--porcelain') };

  const { id } = createTask(taskFile(repo), { dataDir: data });
  assert.equal(id, 'T-0001');
  assert.equal(createTask(taskFile(repo), { dataDir: data }).id, 'T-0002');

  // 원본 불변
  assert.equal(git(repo, 'rev-parse', 'HEAD'), before.head);
  assert.equal(git(repo, 'ls-files', '-s'), before.index);
  assert.equal(git(repo, 'status', '--porcelain'), before.status);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'changed\n');

  // 격리 사본
  const ws = workDir(data, id);
  assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), 'changed\n');
  assert.equal(fs.readFileSync(path.join(ws, 'staged.txt'), 'utf8'), 'staged\n');
  assert.equal(fs.existsSync(path.join(ws, 'ignored', 'x')), false);
  assert.equal(git(ws, 'rev-parse', 'HEAD'), before.head);
  assert.equal(git(ws, 'remote'), '');

  // 상태 파일
  const st = load(data, id);
  assert.equal(st.status, 'RUNNING');
  assert.equal(st.base.commit, before.head);
  assert.match(st.base.startTree, /^[0-9a-f]{40,64}$/);
  assert.notEqual(st.base.startTree, st.base.baseTree);
  assert.equal(st.base.origin.head, before.head);
  assert.equal(st.base.origin.branch, 'refs/heads/main');
  assert.ok(st.base.origin.index && st.base.origin.tree);
  assert.equal(st.base.origin.tree, st.base.startTree);
  assert.equal(st.workspace, ws);
  assert.equal(st.origin, repo);
  assert.deepEqual(st.rounds, []);
  assert.deepEqual(st.calls, []);
  assert.equal(st.task.title, '시험 작업');
});

test('데이터 폴더가 원본 안에 있으면 지문에서 뺀다', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const data = path.join(repo, 'lpdata');
  const { id } = createTask(taskFile(repo), { dataDir: data });
  const st = load(data, id);
  assert.deepEqual(st.exclude, ['lpdata']);
  assert.equal(fs.existsSync(path.join(workDir(data, id), 'lpdata')), false);
});

test('C5: 데이터 폴더가 원본 안에 있고 .gitignore로 무시돼도 작업 만들기가 성공하고, 시작 상태·격리 사본에 들어가지 않는다', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n/data\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'ignore data');
  fs.writeFileSync(path.join(repo, 'wip.txt'), 'wip\n'); // 시작 상태에 들어갈 미추적 파일
  const data = path.join(repo, 'data');
  const a = createTask(taskFile(repo), { dataDir: data });
  // 데이터 폴더에 이미 작업이 있는 두 번째 만들기도 성공한다
  const b = createTask(taskFile(repo), { dataDir: data });
  for (const { id } of [a, b]) {
    const st = load(data, id);
    const ws = workDir(data, id);
    assert.equal(fs.existsSync(path.join(ws, 'data')), false);
    assert.equal(fs.readFileSync(path.join(ws, 'wip.txt'), 'utf8'), 'wip\n');
    const files = git(ws, 'ls-tree', '-r', '--name-only', st.base.startTree).split('\n');
    assert.ok(files.includes('wip.txt'));
    assert.ok(!files.some((f) => f === 'data' || f.startsWith('data/')), files.join(','));
  }
});

test('C5: 무시되지 않는 데이터 폴더도 시작 상태에 들어가지 않는다 (강제로 올린 파일이 있어도)', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const data = path.join(repo, 'ignored', 'lp');
  const { id } = createTask(taskFile(repo), { dataDir: data });
  const st = load(data, id);
  const files = git(workDir(data, id), 'ls-tree', '-r', '--name-only', st.base.startTree).split('\n');
  assert.ok(!files.some((f) => f.startsWith('ignored/')), files.join(','));
});

test('C5(F4): 데이터 폴더의 새 파일을 내용 A로 스테이징하고 작업 트리를 B로 바꿔도 작업 만들기가 성공하고, 원본 index·작업 트리는 A·B 그대로', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const data = path.join(repo, 'lpdata');
  fs.mkdirSync(data);
  const f = path.join(data, 'note.txt');
  fs.writeFileSync(f, 'A\n');
  git(repo, 'add', 'lpdata/note.txt'); // HEAD에 없고 index는 A
  fs.writeFileSync(f, 'B\n'); // 작업 트리는 B: index 내용이 HEAD·작업 트리 모두와 다르다
  const indexBefore = git(repo, 'ls-files', '-s');
  const { id } = createTask(taskFile(repo), { dataDir: data });
  const st = load(data, id);
  const ws = workDir(data, id);
  const files = git(ws, 'ls-tree', '-r', '--name-only', st.base.startTree).split('\n');
  assert.ok(!files.some((x) => x.startsWith('lpdata')), files.join(','));
  assert.equal(fs.existsSync(path.join(ws, 'lpdata')), false);
  assert.equal(git(repo, 'ls-files', '-s'), indexBefore, '원본 index 그대로');
  assert.equal(git(repo, 'show', ':lpdata/note.txt'), 'A', '원본 index의 내용은 A');
  assert.equal(fs.readFileSync(f, 'utf8'), 'B\n', '원본 작업 트리의 내용은 B');
});
