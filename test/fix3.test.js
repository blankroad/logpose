// 수정 3차 (V1-orch.md "중재 3차" #1~#3) 재현 시험
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as E from '../src/engine.js';
import * as G from '../src/git.js';
import { load, workDir } from '../src/store.js';
import { allMet, git, implOk, makeRepo, medNone, setupFake, sleep, taskFile, tmpdir } from './helpers.js';

const ok = { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };
const sec = (ms) => Math.floor(ms / 1000);

/** 다음 초 경계 바로 뒤까지 기다린다 */
async function nextSecond() {
  await sleep(1000 - (Date.now() % 1000) + 30);
}

// #1
test('수정3 #1: 스테이징 바로 뒤(같은 초) 같은 크기로 바뀐 내용도, 초 경계를 넘긴 스냅숏에 들어간다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.mkdirSync(path.join(repo, 'ignored'));
  const keep = path.join(repo, 'ignored', 'keep.txt');
  const readme = path.join(repo, 'README.md');
  const indexFile = path.join(repo, '.git', 'index');
  // 같은 초 안에: v1 스테이징 → 같은 크기의 v2로 바꿈 (초 경계에 걸리면 다시)
  for (let i = 0; ; i++) {
    await nextSecond();
    fs.writeFileSync(keep, 'v1\n');
    fs.writeFileSync(readme, 'aaaa\n');
    git(repo, 'add', '-f', 'ignored/keep.txt', 'README.md');
    fs.writeFileSync(keep, 'v2\n');
    fs.writeFileSync(readme, 'bbbb\n');
    const s = [indexFile, keep, readme].map((f) => sec(fs.statSync(f).mtimeMs));
    if (s.every((x) => x === s[0])) break;
    assert.ok(i < 5, '같은 초 안에 준비하지 못함');
  }
  await nextSecond(); // 스냅숏(index 사본)은 다음 초에
  const env = setupFake(root, ok);
  const { id } = E.createTask(taskFile(repo), { dataDir: env.LOGPOSE_DATA });
  const st = load(env.LOGPOSE_DATA, id);
  const ws = workDir(env.LOGPOSE_DATA, id);
  assert.equal(fs.readFileSync(path.join(ws, 'ignored', 'keep.txt'), 'utf8'), 'v2\n', '강제 스테이징한 무시 경로의 바뀐 내용');
  assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), 'bbbb\n', '추적 파일의 바뀐 내용');
  assert.equal(git(repo, 'show', `${st.base.origin.tree}:README.md`), 'bbbb', '원본 지문의 작업 트리');
  assert.equal(git(repo, 'show', ':ignored/keep.txt'), 'v1', '원본 index 유지');
  assert.equal(git(repo, 'show', ':README.md'), 'aaaa');
  // 같은 초에 바뀐 원본 작업 트리 변경을 지문 비교가 잡는다
  const a = G.state(repo);
  await nextSecond();
  fs.writeFileSync(readme, 'cccc\n');
  fs.utimesSync(readme, fs.statSync(readme).atime, new Date(fs.statSync(indexFile).mtimeMs));
  await nextSecond();
  assert.deepEqual(G.stateDiff(repo, a, G.state(repo)).files, ['M README.md']);
});

// #2
test('수정3 #2: 비용 합은 입력 소수 그대로 정확히 비교한다 (호출별 반올림 없음)', async () => {
  assert.equal(E.overBudget([0.1, 0.2], 0.3), false);
  assert.equal(E.overBudget([0.1000001, 0.2000001], 0.3), true, '실제 초과를 없애지 않음');
  assert.equal(E.overBudget([0.1000006, 0.2000006], 0.3000012), false, '초과를 만들지 않음');
  assert.equal(E.overBudget([1e-7, 2e-7], 3e-7), false);
  assert.equal(E.overBudget([1e-7, 2.1e-7], 3e-7), true);
  assert.equal(E.overBudget([], 5), false);
  assert.equal(E.overBudget([5], 5), false);
  assert.equal(E.overBudget([5.000000000001], 5), true);
  // 엔진에서
  for (const [usds, max, blocked] of [
    [[0.1000001, 0.2000001], 0.3, true],
    [[0.1000006, 0.2000006], 0.3000012, false],
    [[0.1, 0.2], 0.3, false],
  ]) {
    const root = tmpdir();
    const repo = makeRepo(path.join(root, 'repo'));
    const env = setupFake(root, { ...ok, impl: { result: implOk(), usd: usds[0] }, rev1: { result: allMet(), usd: usds[1] } });
    const { id } = E.createTask(taskFile(repo, { limits: { maxUsd: max } }), { dataDir: env.LOGPOSE_DATA });
    const st = await E.runTask(id, { dataDir: env.LOGPOSE_DATA });
    assert.equal(st.blocked?.code === 'budget', blocked, `${usds} / ${max}: ${st.status}`);
  }
});

/** 이름이 name인 파일이 병합 충돌 상태인 저장소 */
function conflicted(repo, name) {
  const f = path.join(repo, name);
  fs.writeFileSync(f, 'base\n');
  git(repo, 'add', '--', name);
  git(repo, 'commit', '-q', '-m', 'f');
  git(repo, 'checkout', '-q', '-b', 'other');
  fs.writeFileSync(f, 'other\n');
  git(repo, 'commit', '-q', '-am', 'other');
  git(repo, 'checkout', '-q', 'main');
  fs.writeFileSync(f, 'main\n');
  git(repo, 'commit', '-q', '-am', 'main');
  try {
    git(repo, 'merge', '-q', 'other');
  } catch {}
}

// #3
test('수정3 #3: 충돌 경로 이름이 __proto__·constructor여도 상태 파일에 남고, 해소된 경로가 기록된다', async () => {
  for (const name of ['__proto__', 'constructor']) {
    const repo = makeRepo(path.join(tmpdir(), 'r'));
    conflicted(repo, name);
    const a = G.state(repo);
    const saved = JSON.parse(JSON.stringify(a)); // 상태 파일 왕복
    assert.match(JSON.stringify(saved.indexUnmerged), new RegExp(name), `${name}: 직렬화에 보존`);
    git(repo, 'add', '--', name);
    assert.deepEqual(G.stateDiff(repo, saved, G.state(repo)).files, [`U ${name} (index)`], name);
  }
  // 엔진: 상태 파일의 시작 지문에 남고, 검사 중 해소하면 BLOCKED(원본 변경 감지)에 경로
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  conflicted(repo, '__proto__');
  const env = setupFake(root, ok);
  const { id } = E.createTask(taskFile(repo, { check: `git -C '${repo}' add -- __proto__` }), { dataDir: env.LOGPOSE_DATA });
  assert.match(JSON.stringify(load(env.LOGPOSE_DATA, id).base.origin.indexUnmerged), /__proto__/);
  const st = await E.runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.blocked?.code, 'origin');
  assert.deepEqual(st.blocked.files, ['U __proto__ (index)']);
});
