// 완료 조건 12: 시연 시험. 가짜 claude·codex(test/fake-agent.js)로 처음부터 끝까지 돌린다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as D from '../src/derive.js';
import * as E from '../src/engine.js';
import { alive, allMet, BIN, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir, waitFor } from './helpers.js';

async function demo(scenario, over = {}, during) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const sc = typeof scenario === 'function' ? scenario({ root, repo }) : scenario;
  const env = setupFake(root, sc);
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo, over), { dataDir });
  const p = E.runTask(id, { dataDir });
  if (during) await during({ root, id, dataDir });
  const st = await p;
  const args = fs.existsSync(env.FAKE_ARGS) ? fs.readFileSync(env.FAKE_ARGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  // 실제 모델 CLI를 부르지 않았다: 에이전트 호출 수 = 가짜가 받은 호출 수
  assert.equal(args.length, st.calls.filter((c) => c.kind !== 'shell').length);
  return { root, repo, env, dataDir, id, st };
}
const stat = (rows) => Object.fromEntries(rows.map((r) => [r.id, r.status]));
const count = (rows, s) => rows.filter((r) => r.status === s).length;

const rev2C2 = (r) => ({
  result: {
    verdict: 'changes',
    conditions: [{ id: 'C1', status: 'met', evidence: 'c1.txt' }, { id: 'C2', status: 'unmet', evidence: 'c2.txt 없음' }, { id: 'C3', status: 'met', evidence: '' }],
    findings: [{ ...finding(`n${r}`, 'C2', 'blocking', 'C2 누락'), file: 'c2.txt', line: null }],
  },
});
const medFix = (r) => ({
  result: {
    decisions: [{ finding: `R2-${r}-1`, decision: 'fix', criterion: 'a', reason: 'C2 미충족' }],
    fixes: [{ id: 'F1', findings: [`R2-${r}-1`], condition: 'C2', instruction: 'c2.txt를 만든다' }],
    summary: 'C2 수정',
  },
});

test('12(가): 1회차 검증2가 C2 누락 차단 → 2회차 수정 → READY, 조건 스냅숏과 지적의 일생', async () => {
  const sc = {
    impl: { result: implOk('c1 구현'), write: { 'c1.txt': '1\n' } },
    'rev1:1': { result: { verdict: 'changes', conditions: [{ id: 'C1', status: 'met', evidence: '' }, { id: 'C2', status: 'met', evidence: '' }, { id: 'C3', status: 'unmet', evidence: '근거 부족' }], findings: [] } },
    rev1: { result: allMet() },
    'rev2:1': rev2C2(1),
    rev2: { result: allMet() },
    'med:1': medFix(1),
    med: { result: medNone() },
    fix: { result: implOk('c2 추가'), write: { 'c2.txt': '2\n' } },
  };
  const { st, dataDir, id, env } = await demo(sc);
  assert.equal(st.status, 'READY');
  const [s1, s2] = st.rounds.map((r) => r.snapshot);
  assert.deepEqual([count(s1, 'met'), count(s1, 'unmet')], [2, 2]);
  assert.deepEqual(stat(s1), { C1: 'met', C2: 'unmet', C3: 'unmet', C4: 'met' });
  assert.deepEqual(stat(s2), { C1: 'met', C2: 'met', C3: 'met', C4: 'met' });
  const life = D.findingLives(st).find((l) => l.id === 'R2-1-1');
  assert.equal(life.source, 'rev2');
  assert.equal(life.decision.decision, 'fix');
  assert.equal(life.fix.id, 'F1');
  assert.deepEqual(life.followUp.judges, { check: 'met', rev1: 'met', rev2: 'met' });
  assert.equal(life.now, 'resolved');
  const [, b] = D.roundSummaries(st);
  assert.deepEqual(b.aimed.conditions, ['C2']);
  assert.deepEqual(b.result.changes, [{ id: 'C2', from: 'unmet', to: 'met' }, { id: 'C3', from: 'unmet', to: 'met' }]);
  assert.deepEqual(D.remaining(st).toReady, { waiting: [], openFixes: [] });
  // CLI show도 같은 계산을 보여 준다
  const r = spawnSync(process.execPath, [BIN, 'show', id], { env: { ...process.env, ...env, LOGPOSE_DATA: dataDir }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /C2\s+review\s+unmet\s+met\s+met\s+3\/3/);
  assert.match(r.stdout, /R2-1-1.*resolved/);
});

test('12(나): 매 회차 차단이 남아 LIMIT', async () => {
  const sc = { impl: { result: implOk() }, fix: { result: implOk('수정') }, rev1: { result: allMet() }, 'rev2:1': rev2C2(1), 'rev2:2': rev2C2(2), 'med:1': medFix(1), 'med:2': medFix(2) };
  const { st } = await demo(sc, { limits: { maxRounds: 2 } });
  assert.equal(st.status, 'LIMIT');
  assert.deepEqual(st.rounds.map((r) => r.outcome), ['next', 'LIMIT']);
  const L = Object.fromEntries(D.findingLives(st).map((l) => [l.id, l.now]));
  assert.deepEqual(L, { 'R2-1-1': 'unresolved', 'R2-2-1': 'open' });
  assert.deepEqual(D.remaining(st).toReady.openFixes.map((l) => l.id), ['R2-2-1']);
});

test('12(다): 형식 오류 1회 후 재호출 성공, 2회 연속이면 BLOCKED', async () => {
  const base = { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };
  let { st } = await demo({ ...base, 'impl:1:1': { result: { summary: '반쪽' } } });
  assert.equal(st.status, 'READY');
  assert.deepEqual(st.calls.filter((c) => c.role === 'impl').map((c) => c.status), ['invalid', 'ok']);
  ({ st } = await demo({ ...base, rev1: { result: { verdict: 'pass', conditions: [], findings: [] } } }));
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.label, '형식 오류');
  assert.deepEqual(st.calls.filter((c) => c.role === 'rev1').map((c) => c.status), ['invalid', 'invalid']);
});

test('12(라): 가짜 에이전트가 원본에 파일을 쓰면 BLOCKED(원본 변경 감지)', async () => {
  const { st, repo } = await demo(({ repo }) => ({ impl: { result: implOk(), writeAbs: { [path.join(repo, 'oops.txt')]: '!' } } }));
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.label, '원본 변경 감지');
  assert.deepEqual(st.blocked.files, ['A oops.txt']);
  assert.ok(fs.existsSync(path.join(repo, 'oops.txt')));
});

test('12(마): 진행 중 중단 → 자식 프로세스까지 사라진 뒤 ABORTED', async () => {
  const { st } = await demo(
    // 검증2 가짜는 늦게 시작한다(수정 2차 #5 재현 조건). 두 검증 모두 시작(호출 기록·자식 생성)한 것을 확인한 뒤 중단한다
    ({ root }) => ({
      impl: { result: implOk() },
      rev1: { result: allMet(), sleepMs: 30000, child: path.join(root, 'p1.json') },
      rev2: { result: allMet(), sleepMs: 30000, delayStartMs: 800, child: path.join(root, 'p2.json') },
    }),
    {},
    async ({ root, id, dataDir }) => {
      const files = ['p1.json', 'p2.json'].map((f) => path.join(root, f));
      await waitFor(() => files.every((f) => fs.existsSync(f)));
      const pids = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
      const ab = await E.abortTask(id, { dataDir });
      assert.equal(ab.status, 'ABORTED');
      for (const p of pids) {
        assert.equal(alive(p.leader), false, '중단이 끝났다고 알린 시점에 이미 사라짐');
        assert.equal(alive(p.child), false);
      }
    },
  );
  assert.equal(st.status, 'ABORTED');
  assert.deepEqual(st.calls.filter((c) => c.role.startsWith('rev')).map((c) => c.status).sort(), ['aborted', 'aborted']);
});

test('12(바): patch·branch 가져오기, 원본이 바뀌면 patch 거부', async () => {
  const sc = { impl: { result: implOk('구현'), write: { 'src.txt': 'new\n' } }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };
  // patch
  let d = await demo(sc);
  let st = await E.importTask(d.id, 'patch', { dataDir: d.dataDir });
  assert.equal(st.status, 'DONE');
  assert.equal(fs.readFileSync(path.join(d.repo, 'src.txt'), 'utf8'), 'new\n');
  assert.equal(git(d.repo, 'ls-files', 'src.txt'), '', 'index는 그대로');
  // branch
  d = await demo(sc);
  const head = git(d.repo, 'rev-parse', 'HEAD');
  st = await E.importTask(d.id, 'branch', { dataDir: d.dataDir });
  assert.equal(st.status, 'DONE');
  assert.equal(git(d.repo, 'show', `logpose/${d.id}:src.txt`), 'new');
  assert.equal(git(d.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.existsSync(path.join(d.repo, 'src.txt')), false);
  // 원본이 바뀐 경우 patch 거부
  d = await demo(sc);
  fs.writeFileSync(path.join(d.repo, 'README.md'), '사용자 수정\n');
  await assert.rejects(E.importTask(d.id, 'patch', { dataDir: d.dataDir }), E.ImportError);
  assert.equal(fs.readFileSync(path.join(d.repo, 'README.md'), 'utf8'), '사용자 수정\n');
  assert.equal(fs.existsSync(path.join(d.repo, 'src.txt')), false);
});
