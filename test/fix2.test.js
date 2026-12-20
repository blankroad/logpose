// 수정 2차 (V1-orch.md "중재 2차" #1·#4) 재현 시험. #5는 test/demo.test.js 12(마)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as E from '../src/engine.js';
import { validateResult } from '../src/prompts.js';
import { workDir } from '../src/store.js';
import { allMet, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

// #1
test('수정2 #1: 상속 속성 이름(toString·constructor·__proto__)도 스키마에 없는 필드로 거부', () => {
  const ctx = { task: taskFile('/x'), round: 1, reviewer: 1, findings: [{ id: 'R1-1-1' }] };
  const parse = (o, extra) => JSON.parse(JSON.stringify(o).replace(/^\{/, `{${extra},`));
  for (const k of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    const extra = `"${k}":1`;
    let r = validateResult('impl', parse(implOk(), extra), ctx);
    assert.equal(r.ok, false, `impl ${k}`);
    assert.match(r.errors.join('\n'), new RegExp(`${k}: 스키마에 없는 필드`));
    r = validateResult('rev1', { ...allMet(), findings: [parse(finding('a', 'C1'), extra)] }, ctx);
    assert.equal(r.ok, false, `finding ${k}`);
    r = validateResult('med', parse({ brief: '', decisions: [{ finding: 'R1-1-1', decision: 'record', criterion: null, brief: '', reason: '' }], fixes: [], summary: '' }, extra), ctx);
    assert.equal(r.ok, false, `med ${k}`);
  }
  assert.equal(validateResult('impl', implOk(), ctx).ok, true);
});

// #4
test('수정2 #4: assume-unchanged 추적 파일의 실제 내용이 격리 사본과 patch 직전 대조에 들어간다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const readme = path.join(repo, 'README.md');
  git(repo, 'update-index', '--assume-unchanged', 'README.md');
  fs.writeFileSync(readme, 'changed\n');
  const { LOGPOSE_DATA: dataDir } = setupFake(root, { impl: { result: implOk(), write: { 'new.txt': 'n\n' } }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  const { id } = E.createTask(taskFile(repo), { dataDir });
  assert.equal(fs.readFileSync(path.join(workDir(dataDir, id), 'README.md'), 'utf8'), 'changed\n', '격리 사본에 실제 작업 트리 내용');
  fs.writeFileSync(readme, 'later\n');
  const st = await E.runTask(id, { dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  await assert.rejects(E.importTask(id, 'patch', { dataDir }), (e) => e instanceof E.ImportError && /M README\.md/.test(e.message));
  assert.equal(fs.existsSync(path.join(repo, 'new.txt')), false, '거부하면 원본은 그대로');
  // 시작 때 내용으로 돌아오면 적용된다
  fs.writeFileSync(readme, 'changed\n');
  assert.equal((await E.importTask(id, 'patch', { dataDir })).status, 'DONE');
  assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'n\n');
  assert.match(git(repo, 'ls-files', '-v', 'README.md'), /^h /, '원본의 assume-unchanged 표시 유지');
  assert.equal(git(repo, 'show', ':README.md'), 'hello', '원본 index 유지');
});
