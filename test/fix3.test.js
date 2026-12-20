// 수정 3차 (V1-orch.md "중재 3차" #1) 재현 시험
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
  assert.deepEqual(G.stateDiff(repo, a, G.state(repo)), ['작업 트리가 바뀜: M README.md']);
});
