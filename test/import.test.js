// 완료 조건 10: 가져오기 (patch | branch)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as E from '../src/engine.js';
import { load } from '../src/store.js';
import { allMet, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

// 2회차에 걸쳐 바뀌는 작업: 1회차 c1.txt·README 수정, 2회차 c2.txt
const twoRounds = {
  impl: { result: implOk('1회차 구현'), write: { 'c1.txt': 'one\n', 'README.md': 'hello\nworld\n' } },
  rev1: { result: allMet() },
  'rev2:1': { result: { ...allMet(), verdict: 'changes', findings: [finding('x', 'C2')] } },
  rev2: { result: allMet() },
  'med:1': { result: { decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: '' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: 'c2' }], summary: '' } },
  med: { result: medNone() },
  fix: { result: implOk('2회차 수정'), write: { 'c2.txt': 'two\n' } },
};

async function ready({ dirty = false, over = {} } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  if (dirty) fs.writeFileSync(path.join(repo, 'notes.txt'), '미커밋 메모\n');
  const env = setupFake(root, twoRounds);
  const { id } = E.createTask(taskFile(repo, over), { dataDir: env.LOGPOSE_DATA });
  const st = await E.runTask(id, { dataDir: env.LOGPOSE_DATA });
  const snap = () => ({ head: git(repo, 'rev-parse', 'HEAD'), branch: git(repo, 'symbolic-ref', 'HEAD'), index: git(repo, 'ls-files', '-s'), status: git(repo, 'status', '--porcelain') });
  return { root, repo, dataDir: env.LOGPOSE_DATA, id, st, snap };
}

test('10: patch — 원본이 시작 때와 같으면 시작 트리 대비 변경을 작업 트리에만 적용, DONE', async () => {
  const r = await ready({ dirty: true });
  assert.equal(r.st.status, 'READY');
  const before = r.snap();
  const st = await E.importTask(r.id, 'patch', { dataDir: r.dataDir });
  assert.equal(st.status, 'DONE');
  assert.equal(st.imported.mode, 'patch');
  assert.equal(fs.readFileSync(path.join(r.repo, 'c1.txt'), 'utf8'), 'one\n');
  assert.equal(fs.readFileSync(path.join(r.repo, 'c2.txt'), 'utf8'), 'two\n');
  assert.equal(fs.readFileSync(path.join(r.repo, 'README.md'), 'utf8'), 'hello\nworld\n');
  assert.equal(fs.readFileSync(path.join(r.repo, 'notes.txt'), 'utf8'), '미커밋 메모\n');
  const after = r.snap();
  assert.equal(after.head, before.head);
  assert.equal(after.index, before.index);
  assert.equal(load(r.dataDir, r.id).status, 'DONE');
});

test('10: patch — 원본이 바뀌었으면 거부하고 원본은 그대로', async () => {
  const r = await ready();
  fs.writeFileSync(path.join(r.repo, 'other.txt'), '사용자가 그 사이 만든 파일\n');
  const before = r.snap();
  await assert.rejects(E.importTask(r.id, 'patch', { dataDir: r.dataDir }), (e) => e instanceof E.ImportError && /원본/.test(e.message) && /other\.txt/.test(e.message));
  assert.deepEqual(r.snap(), before);
  assert.equal(fs.existsSync(path.join(r.repo, 'c1.txt')), false);
  assert.equal(load(r.dataDir, r.id).status, 'READY');
});

test('10: branch — logpose/<id>에 회차별 커밋, 원본 작업 트리·HEAD·index 불변, DONE', async () => {
  const r = await ready({ dirty: true });
  fs.writeFileSync(path.join(r.repo, 'later.txt'), 'x'); // branch는 원본이 바뀌어도 된다
  const before = r.snap();
  const st = await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  assert.equal(st.status, 'DONE');
  assert.equal(st.imported.branch, `logpose/${r.id}`);
  assert.deepEqual(r.snap(), before);
  const ref = `refs/heads/logpose/${r.id}`;
  const subjects = git(r.repo, 'log', '--format=%s', `${before.head}..${ref}`).split('\n');
  assert.deepEqual(subjects, [`logpose ${r.id} 2회차: 2회차 수정`, `logpose ${r.id} 1회차: 1회차 구현`, `logpose ${r.id} 시작 상태`]);
  assert.equal(git(r.repo, 'show', `${ref}:c2.txt`), 'two');
  assert.equal(git(r.repo, 'show', `${ref}:notes.txt`), '미커밋 메모');
  assert.equal(git(r.repo, 'show', `${ref}~2:notes.txt`), '미커밋 메모', '시작 커밋은 원본의 미커밋 상태');
  assert.equal(fs.existsSync(path.join(r.repo, 'c1.txt')), false, '원본 작업 트리 불변');
});

test('10: branch — 회차별 커밋 내용', async () => {
  const r = await ready();
  const before = r.snap();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const ref = `refs/heads/logpose/${r.id}`;
  const subjects = git(r.repo, 'log', '--format=%s', `${before.head}..${ref}`).split('\n');
  assert.deepEqual(subjects, [`logpose ${r.id} 2회차: 2회차 수정`, `logpose ${r.id} 1회차: 1회차 구현`], '시작 상태가 기준과 같으면 시작 커밋 없음');
  assert.equal(git(r.repo, 'show', `${ref}:c2.txt`), 'two');
  assert.equal(git(r.repo, 'ls-tree', '--name-only', `${ref}~1`).includes('c2.txt'), false);
  assert.equal(git(r.repo, 'show', `${ref}~1:c1.txt`), 'one');
  assert.deepEqual(r.snap(), before);
  await assert.rejects(E.importTask(r.id, 'branch', { dataDir: r.dataDir }), E.UserError, 'DONE은 다시 가져올 수 없음');
});

test('10: READY·LIMIT만, 모드는 patch|branch, 같은 이름 브랜치가 있으면 거부', async () => {
  const r = await ready({ over: { limits: { maxRounds: 1 } } });
  assert.equal(r.st.status, 'LIMIT');
  await assert.rejects(E.importTask(r.id, 'merge', { dataDir: r.dataDir }), E.UserError);
  git(r.repo, 'branch', `logpose/${r.id}`);
  await assert.rejects(E.importTask(r.id, 'branch', { dataDir: r.dataDir }), (e) => e instanceof E.ImportError && /이미 있음/.test(e.message));
  const st = await E.importTask(r.id, 'patch', { dataDir: r.dataDir });
  assert.equal(st.status, 'DONE');
  assert.ok(fs.existsSync(path.join(r.repo, 'c1.txt')));
  await assert.rejects(E.importTask('T-9999', 'patch', { dataDir: r.dataDir }), E.UserError);
});
