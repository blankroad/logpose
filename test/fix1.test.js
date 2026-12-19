// 수정 1차 (V1-orch.md "중재 1차" #1~#8) 재현 시험
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as D from '../src/derive.js';
import * as E from '../src/engine.js';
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
test('수정1 #1: 구현이 진행 불가를 반환하면 채택하지 않고, 다시 시도 때 같은 역할을 다시 부른다', async () => {
  const s = setup({ ...ok, impl: { result: { ...implOk(), blocked: true, blockedReason: '설정 파일 없음' } } });
  let st = await s.run();
  assert.equal(st.blocked?.code, 'agent');
  assert.match(st.blocked.reason, /설정 파일 없음/);
  assert.equal(st.rounds[0].work, null, '진행 불가 반환은 work로 채택하지 않음');
  assert.equal(st.calls[0].status, 'blocked');
  assert.equal(st.calls[0].result.blockedReason, '설정 파일 없음', '반환은 기록으로 보존');
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(ok));
  st = await E.retryTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY');
  assert.deepEqual(st.calls.filter((c) => c.role === 'impl').map((c) => c.status), ['blocked', 'ok']);
  assert.equal(st.rounds[0].work, st.calls.find((c) => c.role === 'impl' && c.status === 'ok').n);
});

test('수정1 #1: 수정(fix) 역할도 같다, 원본 변경과 함께 온 진행 불가도 채택하지 않는다', async () => {
  const med = { result: { decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: '' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: 'x' }], summary: '' } };
  const sc = { ...ok, 'rev2:1': { result: { ...allMet(), verdict: 'changes', findings: [finding('a', 'C2')] } }, 'med:1': med, fix: { result: { ...implOk(), blocked: true, blockedReason: '막힘' } } };
  const s = setup(sc);
  let st = await s.run();
  assert.equal(st.blocked?.code, 'agent');
  assert.equal(st.rounds[1].work, null);
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify({ ...sc, fix: { result: implOk() } }));
  st = await E.retryTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY');
  assert.deepEqual(st.calls.filter((c) => c.role === 'fix').map((c) => c.status), ['blocked', 'ok']);

  const s2 = setup(({ repo }) => ({ ...ok, impl: { result: { ...implOk(), blocked: true, blockedReason: '막힘' }, writeAbs: { [path.join(repo, 'w.txt')]: 'x' } } }));
  st = await s2.run();
  assert.equal(st.blocked?.code, 'origin');
  assert.equal(st.rounds[0].work, null, '원본 변경 분기에서도 진행 불가는 채택하지 않음');
});

// #2
test('수정1 #2: 배열이 아닌 필드는 예외 없이 형식 오류로 기록되고 한 번 다시 부른다', async () => {
  const task = taskFile('/x');
  const ctx = { task, round: 1, reviewer: 2, findings: [] };
  for (const [role, o] of [
    ['rev2', { verdict: 'pass', conditions: {}, findings: [] }],
    ['rev2', { verdict: 'pass', conditions: allMet().conditions, findings: 'none' }],
    ['med', { brief: '', decisions: {}, fixes: [], summary: '' }],
    ['med', { brief: '', decisions: [], fixes: 'x', summary: '' }],
    ['impl', { ...implOk(), tests: {} }],
  ]) {
    let r;
    assert.doesNotThrow(() => (r = validateResult(role, o, ctx)), `${role} ${JSON.stringify(o)}`);
    assert.equal(r.ok, false);
  }
  const s = setup({ ...ok, 'rev2:1:1': { result: { verdict: 'pass', conditions: {}, findings: [] } }, 'med:1:1': { result: { decisions: {}, fixes: [], summary: '' } } });
  const st = await s.run();
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  for (const role of ['rev2', 'med']) {
    const cs = st.calls.filter((c) => c.role === role);
    assert.deepEqual(cs.map((c) => c.status), ['invalid', 'ok']);
    assert.ok(cs[0].endedAt);
    assert.match(cs[0].error, role === 'rev2' ? /conditions/ : /decisions/);
  }
});

// #3
test('수정1 #3: 선언 스키마의 필수 필드·타입·추가 속성을 검사한다', () => {
  const task = taskFile('/x');
  const ctx = { task, round: 1, reviewer: 1, findings: [{ id: 'R1-1-1' }] };
  const bad = (role, o, re) => {
    const r = validateResult(role, o, ctx);
    assert.equal(r.ok, false, JSON.stringify(o));
    assert.match(r.errors.join('\n'), re);
  };
  const { blockedReason, ...noReason } = implOk();
  bad('impl', noReason, /blockedReason/);
  bad('impl', { ...implOk(), summary: 3 }, /summary/);
  bad('impl', { ...implOk(), extra: 1 }, /extra/);
  bad('impl', { ...implOk(), tests: [{ condition: 'C1', file: 'a' }] }, /tests\[0\]\.name/);
  const f = finding('a', 'C1');
  const { line, ...noLine } = f;
  bad('rev1', { ...allMet(), findings: [noLine] }, /line/);
  const { criterion, ...noCrit } = f;
  bad('rev1', { ...allMet(), findings: [noCrit] }, /criterion/);
  bad('rev1', { ...allMet(), findings: [{ ...f, line: 1.5 }] }, /line/);
  bad('rev1', { ...allMet(), conditions: [{ id: 'C1', status: 'met', brief: '' }, ...allMet().conditions.slice(1)] }, /evidence/);
  bad('rev1', { ...allMet(), extra: true }, /extra/);
  bad('med', { brief: '', decisions: [{ finding: 'R1-1-1', decision: 'record', brief: '', reason: '' }], fixes: [], summary: '' }, /criterion/);
  bad('med', { brief: '', decisions: [{ finding: 'R1-1-1', decision: 'record', criterion: null, brief: '', reason: '' }], fixes: [] }, /summary/);
  bad('med', { brief: '', decisions: [{ finding: 'R1-1-1', decision: 'fix', criterion: 'a', brief: '', reason: '' }], fixes: [{ id: 'F1', findings: ['R1-1-1'], brief: '', instruction: 'x' }], summary: '' }, /condition/);
  // 맞는 반환은 그대로 통과
  assert.equal(validateResult('impl', implOk(), ctx).ok, true);
  assert.equal(validateResult('rev1', { ...allMet(), findings: [f] }, ctx).ok, true);
});

// #4
test('수정1 #4: 비용이 한도와 같으면 다음 호출을 허용, 넘으면 차단', async () => {
  let s = setup({ ...ok, impl: { result: implOk(), usd: 2.5 }, rev1: { result: allMet(), usd: 2.5 } }, { limits: { maxUsd: 5 } });
  let st = await s.run();
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.ok(st.calls.some((c) => c.role === 'med'));
  s = setup({ ...ok, impl: { result: implOk(), usd: 2.5 }, rev1: { result: allMet(), usd: 2.6 } }, { limits: { maxUsd: 5 } });
  st = await s.run();
  assert.equal(st.blocked?.code, 'budget');
});

// #5
test('수정1 #5: 무시 규칙에 걸리지만 index에 올린 새 경로도 격리 사본에 (작업 트리 내용으로)', async () => {
  const s = setup(ok, {}, (repo) => {
    fs.mkdirSync(path.join(repo, 'ignored'));
    fs.writeFileSync(path.join(repo, 'ignored', 'keep.txt'), 'v1\n');
    git(repo, 'add', '-f', 'ignored/keep.txt');
    fs.writeFileSync(path.join(repo, 'ignored', 'keep.txt'), 'v2\n');
  });
  const st = load(s.dataDir, s.id);
  assert.equal(fs.readFileSync(path.join(workDir(s.dataDir, s.id), 'ignored', 'keep.txt'), 'utf8'), 'v2\n');
  assert.equal(git(s.repo, 'show', ':ignored/keep.txt'), 'v1', '원본 index 유지');
  assert.equal(fs.readFileSync(path.join(s.repo, 'ignored', 'keep.txt'), 'utf8'), 'v2\n', '원본 작업 트리 유지');
  assert.equal(git(s.repo, 'ls-tree', '--name-only', '-r', st.base.startTree).split('\n').includes('ignored/keep.txt'), true);
});

// #6
test('수정1 #6: index만 바뀌어도 BLOCKED(원본 변경 감지)에 파일 목록이 남고 원본은 그대로', async () => {
  const s = setup(ok, ({ repo }) => ({ check: `git -C '${repo}' add README.md` }), (repo) => fs.writeFileSync(path.join(repo, 'README.md'), 'edited\n'));
  const st = await s.run();
  assert.equal(st.blocked?.code, 'origin');
  assert.equal(st.blocked.role, 'check');
  assert.deepEqual(st.blocked.files, ['M README.md (index)']);
  assert.equal(git(s.repo, 'diff', '--cached', '--name-only'), 'README.md', 'index 변경은 되돌리지 않음');
});

// #7
test('수정1 #7: 검사 명령이 만든 파일도 검증이 본 회차 트리로 patch·branch에 들어간다', async () => {
  for (const mode of ['patch', 'branch']) {
    const s = setup(ok, { check: 'echo gen > gen.txt' });
    const st = await s.run();
    assert.equal(st.status, 'READY');
    await E.importTask(s.id, mode, { dataDir: s.dataDir });
    if (mode === 'patch') assert.equal(fs.readFileSync(path.join(s.repo, 'gen.txt'), 'utf8'), 'gen\n');
    else assert.equal(git(s.repo, 'show', `logpose/${s.id}:gen.txt`), 'gen');
  }
});

// #8
test('수정1 #8: 이미 unmet인 조건도 대기 중인 판정이 있으면 waiting에 나온다', () => {
  const t = taskFile('/x');
  const st = {
    status: 'RUNNING',
    task: t,
    rounds: [{ n: 1, work: 1, check: 2, rev1: 3, rev2: null, med: null }],
    calls: [
      { n: 1, round: 1, role: 'impl', status: 'ok', result: implOk() },
      { n: 2, round: 1, role: 'check', status: 'ok', result: { exit: 0, pass: true, tail: '' } },
      { n: 3, round: 1, role: 'rev1', status: 'ok', result: { verdict: 'changes', conditions: [{ id: 'C1', status: 'met' }, { id: 'C2', status: 'unmet' }, { id: 'C3', status: 'met' }], findings: [] } },
      { n: 4, round: 1, role: 'rev2', status: 'running', result: null },
    ],
  };
  const w = Object.fromEntries(D.remaining(st).toReady.waiting.map((x) => [x.id, x.missing]));
  assert.deepEqual(w, { C1: ['rev2'], C2: ['rev2'], C3: ['rev2'] }, 'C4(check)는 대기 없음');
});
