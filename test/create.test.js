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
