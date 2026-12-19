// 수정 2차 (V1-orch.md "중재 2차" #1~#4) 재현 시험. #5는 test/demo.test.js 12(마)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as E from '../src/engine.js';
import * as G from '../src/git.js';
import { validateResult } from '../src/prompts.js';
import { load, workDir } from '../src/store.js';
import { allMet, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const ok = { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };

function setup(scenario, over = {}, prep) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  if (prep) prep(repo);
  const env = setupFake(root, typeof scenario === 'function' ? scenario({ root, repo }) : scenario);
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo, typeof over === 'function' ? over({ root, repo }) : over), { dataDir });
  return { root, repo, env, dataDir, id, run: () => E.runTask(id, { dataDir }) };
}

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

// #2
test('수정2 #2: 소수 비용 합이 한도와 같으면(0.1+0.2 = 0.3) 허용, 넘으면 차단', async () => {
  let s = setup({ ...ok, impl: { result: implOk(), usd: 0.1 }, rev1: { result: allMet(), usd: 0.2 } }, { limits: { maxUsd: 0.3 } });
  let st = await s.run();
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  s = setup({ ...ok, impl: { result: implOk(), usd: 0.1 }, rev1: { result: allMet(), usd: 0.21 } }, { limits: { maxUsd: 0.3 } });
  st = await s.run();
  assert.equal(st.blocked?.code, 'budget');
});

/** 병합 충돌 상태의 저장소: f.txt가 index에 단계 1·2·3으로, 작업 트리에는 충돌 표시 */
function conflicted(repo) {
  fs.writeFileSync(path.join(repo, 'f.txt'), 'base\n');
  git(repo, 'add', 'f.txt');
  git(repo, 'commit', '-q', '-m', 'f');
  git(repo, 'checkout', '-q', '-b', 'other');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'other\n');
  git(repo, 'commit', '-q', '-am', 'other');
  git(repo, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'main\n');
  git(repo, 'commit', '-q', '-am', 'main');
  try {
    git(repo, 'merge', '-q', 'other');
  } catch {}
  assert.match(git(repo, 'ls-files', '-u'), /f\.txt/);
}

// #3
test('수정2 #3: 충돌 index를 작업 트리 변경 없이 스테이징하면 경로가 기록된다', async () => {
  // 단위: 지문 차이
  const repo = makeRepo(path.join(tmpdir(), 'r'));
  conflicted(repo);
  fs.writeFileSync(path.join(repo, 'g.txt'), 'g\n');
  git(repo, 'add', 'g.txt');
  const a = G.state(repo);
  git(repo, 'add', 'f.txt');
  const d = G.stateDiff(repo, a, G.state(repo));
  assert.deepEqual(d.files, ['U f.txt (index)']);
  // 일반 index 변경은 그대로
  const b = G.state(repo);
  fs.writeFileSync(path.join(repo, 'h.txt'), 'h\n');
  const c0 = G.state(repo);
  git(repo, 'add', 'h.txt');
  assert.deepEqual(G.stateDiff(repo, c0, G.state(repo)).files, ['A h.txt (index)']);
  assert.ok(b.indexTree);
  // 엔진: 검사 중 스테이징 → BLOCKED(원본 변경 감지)에 경로
  const s = setup(ok, ({ repo }) => ({ check: `git -C '${repo}' add f.txt` }), conflicted);
  const st = await s.run();
  assert.equal(st.blocked?.code, 'origin');
  assert.deepEqual(st.blocked.files, ['U f.txt (index)']);
  assert.equal(git(s.repo, 'ls-files', '-u'), '', '스테이징은 되돌리지 않음');
});

// #4
test('수정2 #4: assume-unchanged 추적 파일의 실제 변경도 격리 사본과 원본 지문에 반영', async () => {
  const prep = (repo) => {
    git(repo, 'update-index', '--assume-unchanged', 'README.md');
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n');
    fs.mkdirSync(path.join(repo, 'ignored'));
    fs.writeFileSync(path.join(repo, 'ignored', 'keep.txt'), 'v1\n');
    git(repo, 'add', '-f', 'ignored/keep.txt');
  };
  const s = setup(({ repo }) => ({ ...ok, impl: { result: implOk(), writeAbs: { [path.join(repo, 'README.md')]: 'agent\n' } } }), {}, prep);
  const ws = workDir(s.dataDir, s.id);
  assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), 'changed\n', '격리 사본에 실제 작업 트리 내용');
  assert.equal(fs.readFileSync(path.join(ws, 'ignored', 'keep.txt'), 'utf8'), 'v1\n', '강제 스테이징한 무시 파일 유지');
  const st0 = load(s.dataDir, s.id);
  assert.equal(git(s.repo, 'show', `${st0.base.startTree}:README.md`), 'changed');
  const st = await s.run();
  assert.equal(st.blocked?.code, 'origin', 'assume-unchanged 파일을 고쳐도 원본 변경 감지');
  assert.deepEqual(st.blocked.files, ['M README.md']);
  assert.match(git(s.repo, 'ls-files', '-v', 'README.md'), /^h /, '원본의 assume-unchanged 표시 유지');
  assert.equal(git(s.repo, 'show', ':README.md'), 'hello', '원본 index 유지');
});
