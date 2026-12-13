// M3: 요구별 진척·증거·공유 기록. 실제 git 저장소(임시)·가짜 에이전트(필요하면 실제 node --test)로 돌린다.
//  1 요구별 진척 · 2 버전 묶음(시도별 요구·계획·검사 코드·로그·요약, 새로고침·재시작 뒤에도) · 3 결과 구분과 집계
//  4 항목 피드백·후속 제안 · 5 수락 기록(전체 수락 / 예외만 확인) · 6 F8 집계 · 7 시연
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptExceptions, f8Tally, itemOutcome, reqProgress, resultTally } from '../src/ledger.js';
import { Runner } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { TEST_SANDBOX } from './support/boundary.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatesDir = path.join(root, 'templates', 'docs');
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

function makeRepo(files) {
  const dir = tmp('todo-m3-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return dir;
}

class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id, prompt: call.prompt });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = await (typeof next === 'function' ? next(call) : next);
    return { ok: true, output, sessionId: `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}

const write = (dir, f, c) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), c);
};
const intentOut = (reqs = [{ id: 'REQ-1', text: 'add(a,b)는 a+b를 돌려준다' }]) => ({ restatement: '설명', reqs, assumptions: [], questions: [] });
const item = (over = {}) => ({
  id: 'T1',
  title: '항목',
  kind: 'chore',
  reqs: ['REQ-1'],
  acceptance: '-',
  verify: 'true',
  tests: [],
  testFiles: [],
  allowProtected: [],
  ...over,
});
const done = (over = {}) => ({ summary: '구현함', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '', followups: [], ...over });
const impl = (fn, over) => (call) => {
  fn(call.cwd, call);
  return done(over);
};
const plan = (items) => ({ items, notes: '' });

/** 저장소 하나에 작업 여럿 (F8 집계는 data 폴더의 모든 작업을 센다) */
function makeEnv(dataDir = tmp('todo-m3-data-')) {
  const store = new Store(dataDir);
  return { dataDir, store };
}
function setup(files, script, config = {}, { env = makeEnv(), extra = {} } = {}) {
  const repo = makeRepo(files);
  const agent = new FakeAgent(script);
  const runner = new Runner({ store: env.store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: '작업', config, ...extra });
  return { repo, ...env, agent, runner, t, ws: t.workspace.path };
}

async function toPlanReview(runner, t) {
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', JSON.stringify(t.pendingPlan?.errors || t.events.slice(-3)));
}
async function toRunning(runner, t) {
  await toPlanReview(runner, t);
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  return runner.kick(t.id);
}
const dump = (t) => JSON.stringify(t.events.slice(-6).map((e) => [e.type, e.stage, e.status, e.summary]), null, 1);

// node 프로필 예제 (린트 있음 → 기록된 검증 제한 없음): 실패 재현 → 같은 케이스 통과
const LINT = "const fs = require('node:fs');\nlet bad = 0;\nfor (const f of fs.readdirSync('.').filter((f) => f.endsWith('.js'))) if (fs.readFileSync(f, 'utf8').includes('var ')) bad++;\nprocess.exit(bad ? 1 : 0);\n";
const SLUG_TEST = `import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
describe('slugify', () => {
  test('lowercases and joins words', async () => {
    const m = await import('../slugify.js').catch(() => ({}));
    assert.equal(typeof m.slugify, 'function', 'slugify가 없음');
    assert.equal(m.slugify('Hello World'), 'hello-world');
  });
});
`;
const SLUG = "export function slugify(s) {\n  return s.toLowerCase().trim().replace(/\\s+/g, '-');\n}\n";
const NODE_FILES = { 'lint.cjs': LINT, 'README.md': 'slug\n', 'test/slugify.test.js': SLUG_TEST };
const NODE = { profile: 'node', testAll: 'node --test', lint: 'node lint.cjs', testDir: 'test/' };
const CASE = { file: 'test/slugify.test.js', name: 'slugify > lowercases and joins words' };
const slugItem = (over = {}) => item({ id: 'T1', title: 'slugify 구현', kind: 'feature', verify: '', testCases: [CASE], ...over });
/** node 프로필 작업: 시작 상태에서 지정 케이스가 이미 단언 실패 → 구현 뒤 통과 (예외 없는 일반 작업) */
const nodeTask = (env, config = {}, script = {}) =>
  setup(
    NODE_FILES,
    { intent: [intentOut([{ id: 'REQ-1', text: 'slugify는 소문자로 바꾸고 공백을 -로 잇는다' }])], plan: [plan([slugItem()])], implement: [impl((d) => write(d, 'slugify.js', SLUG))], ...script },
    { ...NODE, ...config },
    { env, extra: { approveProfile: true } },
  );

// ───────────── 단위: 요구 상태·항목 결과·집계 ─────────────

/** 합성 작업: 승인 요구 REQ-1·REQ-2, 항목은 over로 */
const fakeTask = (items, over = {}) => ({
  id: 'x',
  phase: 'running',
  config: { profile: 'node', maxFailures: 3 },
  limits: [],
  reqs: { approved: [{ version: 1, items: [{ id: 'REQ-1', text: 'a' }, { id: 'REQ-2', text: 'b' }] }] },
  items,
  checkpoints: [],
  ...over,
});
const fakeItem = (over) => ({ id: 'T1', title: 't', kind: 'feature', reqs: ['REQ-1'], stage: 'pending', marks: {}, fails: {}, failures: 0, calls: 0, costUsd: 0, ...over });

test('M3-1 단위: 요구 상태 — 미착수·진행·통과·검증 제한·수락·반려', () => {
  const pending = fakeTask([fakeItem({ id: 'T1', reqs: ['REQ-1'] }), fakeItem({ id: 'T2', reqs: ['REQ-2'] })]);
  assert.deepEqual(reqProgress(pending).map((r) => r.status), ['todo', 'todo']);
  assert.deepEqual(reqProgress(pending).map((r) => r.statusKo), ['미착수', '미착수']);

  const f2p = { type: 'fail-to-pass', source: 'start', red: [{ id: 'c1', status: 'fail' }], green: [{ id: 'c1', status: 'pass' }], recheck: [] };
  const t = fakeTask(
    [
      fakeItem({ id: 'T1', reqs: ['REQ-1'], stage: 'done', marks: { red: 'ok' }, evidence: f2p, calls: 2, costUsd: 0.02 }),
      fakeItem({ id: 'T2', reqs: ['REQ-2'], stage: 'implement', marks: { red: 'skip' }, kind: 'chore' }),
    ],
    { checkpoints: [{ n: 1, item: 'T1', tree: 'aaa', commit: 'ccc', at: '2026-12-14T00:00:00Z' }] },
  );
  const p = reqProgress(t);
  assert.equal(p[0].status, 'pass');
  assert.equal(p[0].statusKo, '통과');
  assert.equal(p[0].version, 1);
  assert.deepEqual(p[0].items[0].checkpoint, { n: 1, tree: 'aaa', commit: 'ccc', at: '2026-12-14T00:00:00Z', current: true });
  assert.equal(p[0].items[0].evidence.type, 'fail-to-pass');
  assert.deepEqual(p[0].items[0].cases.green, ['c1'], '케이스 증거(M1b)');
  assert.equal(p[1].status, 'active');
  assert.equal(p[1].statusKo, '진행');

  // 연결 항목 하나라도 검증 제한(케이스 확인 없음·승인한 기존 실패)이면 검증 제한
  const lim = fakeTask([fakeItem({ id: 'T1', stage: 'done', kind: 'chore', evidence: { type: 'no-case', cmd: 'x', code: 0 } }), fakeItem({ id: 'T2', reqs: ['REQ-2'], stage: 'done', kind: 'config', evidence: { type: 'check-command' } })], {
    limits: [{ kind: 'no-case', item: 'T1', reason: 'r' }],
  });
  assert.deepEqual(reqProgress(lim).map((r) => r.status), ['limited', 'pass']);
  // 프로필 없는 작업은 작업 전체가 검증 제한 (종료 코드 판정)
  const noProfile = fakeTask([fakeItem({ stage: 'done', kind: 'chore', evidence: { type: 'no-case' } }), fakeItem({ id: 'T2', reqs: ['REQ-2'], stage: 'done', kind: 'chore', evidence: { type: 'check-command' } })], { config: {} });
  assert.deepEqual(reqProgress(noProfile).map((r) => r.statusKo), ['검증 제한', '검증 제한']);
  // 사용자 수락·반려가 마지막 판정
  const acc = { ...t, items: t.items.map((i) => ({ ...i, stage: 'done', evidence: i.evidence || { type: 'check-command' } })), phase: 'done', acceptance: { decision: 'accept', at: 'z' } };
  assert.deepEqual(reqProgress(acc).map((r) => r.statusKo), ['수락', '수락']);
  assert.deepEqual(reqProgress({ ...acc, phase: 'rejected', acceptance: { decision: 'reject', text: '아님' } }).map((r) => r.statusKo), ['반려', '반려']);
  // 자동 완료(예외만 확인): 통과로 두고 사용자 미확인 표시
  const auto = reqProgress({ ...acc, acceptance: { decision: 'auto', unconfirmed: true } });
  assert.deepEqual(auto.map((r) => [r.statusKo, r.unconfirmed]), [['통과', true], ['통과', true]]);
  // 연결 항목이 없는 요구는 미착수
  assert.equal(reqProgress(fakeTask([fakeItem({ reqs: ['REQ-1'] })]))[1].items.length, 0);
});

test('M3-3 단위: 결과 구분 — 실패·통과·생략·검증 제한·유형별 예외를 따로 세고 호출 수·비용을 함께', () => {
  const t = fakeTask(
    [
      fakeItem({ id: 'F', kind: 'feature', stage: 'done', marks: { red: 'ok' }, evidence: { type: 'fail-to-pass' }, failures: 1, fails: { verify: 1 }, calls: 3, costUsd: 0.3 }),
      fakeItem({ id: 'R', kind: 'refactor', stage: 'done', evidence: { type: 'same-before-after' }, calls: 1, costUsd: 0.1 }),
      fakeItem({ id: 'C', kind: 'config', stage: 'done', marks: { red: 'skip' }, evidence: { type: 'check-command' }, calls: 1, costUsd: 0.1 }),
      fakeItem({ id: 'H', kind: 'chore', stage: 'done', marks: { red: 'skip' }, evidence: { type: 'check-command' } }),
      fakeItem({ id: 'S', kind: 'satisfied', stage: 'done', marks: { implement: 'skip' }, evidence: { type: 'existing-result' } }),
      fakeItem({ id: 'L', kind: 'feature', stage: 'done', marks: { red: 'skip', lint: 'skip' }, evidence: { type: 'no-case' } }),
      fakeItem({ id: 'X', kind: 'fix', stage: 'implement', marks: { red: 'ok', verify: 'fail' }, failures: 2, fails: { verify: 2 }, lastFailure: { stage: 'verify', message: 'm' }, calls: 2, costUsd: 0.2 }),
      fakeItem({ id: 'P', kind: 'fix', stage: 'pending' }),
    ],
    { limits: [{ kind: 'no-case', item: 'L', reason: 'r' }] },
  );
  const o = Object.fromEntries(t.items.map((i) => [i.id, itemOutcome(t, i).key]));
  assert.deepEqual(o, { F: 'pass', R: 'refactor', C: 'config', H: 'config', S: 'satisfied', L: 'limited', X: 'fail', P: 'pending' });
  assert.equal(itemOutcome(t, t.items[2]).ko, '예외 · 설정(config·chore)');
  const r = resultTally(t);
  assert.equal(r.pass, 1);
  assert.equal(r.limited, 1);
  assert.deepEqual(r.exceptions, { refactor: 1, config: 2, satisfied: 1 });
  assert.equal(r.failingNow, 1, '지금 실패 중인 항목');
  assert.equal(r.failures, 3, '누적 실패 (항목 이력 합)');
  assert.equal(r.skipped, 5, '생략한 단계 (red·implement·lint)');
  assert.equal(r.pending, 1);
  assert.equal(r.calls, 7);
  assert.equal(Number(r.costUsd.toFixed(2)), 0.7);
  // 프로필 없는 작업: 케이스 확인 없이 끝난 항목은 기록된 제한이 없어도 검증 제한
  const np = fakeTask([fakeItem({ kind: 'chore', stage: 'done', evidence: { type: 'no-case' } })], { config: {} });
  assert.equal(itemOutcome(np, np.items[0]).key, 'limited');
});

test('M3-5 단위: 수락 보류 예외 — 요구 변경·검증 제한·미결정 후속 제안·에이전트 이견', () => {
  const base = fakeTask([fakeItem({ stage: 'done', evidence: { type: 'fail-to-pass' } })]);
  assert.deepEqual(acceptExceptions(base), []);
  const kinds = (t) => acceptExceptions(t).map((e) => e.kind);
  assert.deepEqual(kinds({ ...base, reqs: { approved: [{ version: 1, items: [] }, { version: 2, items: [] }] } }), ['req-change']);
  assert.deepEqual(kinds({ ...base, config: {} }), ['limit']);
  assert.deepEqual(kinds({ ...base, followups: [{ id: 'F-1', status: 'proposed', text: 'x' }] }), ['followup']);
  assert.deepEqual(kinds({ ...base, followups: [{ id: 'F-1', status: 'dismissed', text: 'x' }] }), []);
  assert.deepEqual(kinds({ ...base, dissents: [{ kind: 'replan', item: 'T1', reason: '계획이 틀림' }] }), ['dissent']);
});

// ───────────── 1·3: 요구별 진척과 결과 구분 (실제 흐름) ─────────────

test('M3-1·3: 실제 흐름 — 요구마다 연결 항목·항목 상태·마지막 통과 검증본·케이스 증거, 결과 집계', async () => {
  const env = makeEnv();
  const a = setup(
    NODE_FILES,
    {
      intent: [intentOut([{ id: 'REQ-1', text: 'slugify는 소문자로 바꾸고 공백을 -로 잇는다' }, { id: 'REQ-2', text: '설정 파일 cfg.json이 있다' }])],
      plan: [plan([slugItem(), item({ id: 'T2', kind: 'config', reqs: ['REQ-2'], verify: 'test -f cfg.json' })])],
      implement: [impl((d) => write(d, 'slugify.js', SLUG)), impl((d) => write(d, 'cfg.json', '{}\n'))],
    },
    NODE,
    { env, extra: { approveProfile: true } },
  );
  await toPlanReview(a.runner, a.t);
  assert.deepEqual(reqProgress(a.t).map((r) => r.statusKo), ['미착수', '미착수'], '계획 승인 전');
  a.runner.act(a.t.id, 'plan-approve', { plan: a.t.pendingPlan.id });
  await a.runner.kick(a.t.id);
  assert.equal(a.t.phase, 'accept_review', dump(a.t));
  const p = reqProgress(a.t);
  assert.deepEqual(p.map((r) => [r.id, r.statusKo]), [['REQ-1', '통과'], ['REQ-2', '통과']]);
  const t1 = p[0].items[0];
  assert.equal(t1.id, 'T1');
  assert.equal(t1.stage, 'done');
  assert.equal(t1.checkpoint.n, 1);
  assert.equal(t1.checkpoint.commit, a.t.checkpoints[0].commit);
  assert.equal(t1.checkpoint.tree, a.t.checkpoints[0].tree);
  assert.deepEqual(t1.cases.red, ['test/slugify.test.js › slugify › lowercases and joins words']);
  assert.deepEqual(t1.cases.green, t1.cases.red, '같은 케이스가 실패→통과');
  assert.equal(p[1].items[0].checkpoint.n, 2);
  assert.equal(p[1].items[0].outcome.key, 'config');
  // 화면용 상세 (서버 detail)에 같은 값이 들어간다
  const r = resultTally(a.t);
  assert.equal(r.pass, 1);
  assert.equal(r.exceptions.config, 1);
  assert.equal(r.calls, 2);
  a.runner.act(a.t.id, 'accept', {});
  assert.deepEqual(reqProgress(a.t).map((x) => x.statusKo), ['수락', '수락']);
});

// ───────────── 2: 버전 묶음 (여러 번 실행한 작업을 새로고침·재시작 뒤에 연다) ─────────────

test('M3-2: 재계획·재시도한 작업의 시도마다 요구 버전·계획 버전·검사한 코드(tree/커밋)·로그·요약이 남고, 재시작 뒤 API로 연다', async () => {
  const env = makeEnv();
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ verify: 'test -f a.js && grep -q ok a.js' })])],
      // 계획 v1: 두 번 실패 → 재계획 (maxFailures 2)
      implement: [impl((d) => write(d, 'a.js', 'no\n')), impl((d) => write(d, 'a.js', 'still no\n')), impl((d) => write(d, 'a.js', 'ok\n'), { summary: 'a.js에 ok를 씀' })],
      replan: [{ reason: '검증 명령을 고침', items: [item({ verify: 'grep -q ok a.js' })], notes: '' }],
    },
    { maxFailures: 2 },
    { env },
  );
  await toRunning(s.runner, s.t);
  assert.equal(s.t.phase, 'plan_review', dump(s.t));
  assert.equal(s.t.pendingPlan.kind, 'replan');
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));

  const runs = s.t.runs;
  // 시도: 작업 생성(계획 전) → 계획 v1 승인 → 재계획(실패 누적) → 계획 v2 승인
  const v1 = runs.find((r) => r.planVersion === 1 && /계획 v1 승인/.test(r.why));
  const v2 = runs.find((r) => r.planVersion === 2 && /계획 v2 승인/.test(r.why));
  const rp = runs.find((r) => /재계획/.test(r.why) && r.planVersion === 1 && r !== v1);
  assert.ok(v1 && v2 && rp, JSON.stringify(runs.map((r) => [r.attempt, r.why, r.planVersion]), null, 1));
  assert.equal(new Set(runs.map((r) => r.attempt)).size, runs.length, '시도마다 따로');
  assert.equal(v1.reqVersion, 1);
  assert.equal(v2.reqVersion, 1);
  // 계획 v1 시도: 검증 실패 2번의 로그와 검사한 코드(tree), 구현 요약
  const v1Gates = v1.logs.filter((l) => l.kind === 'gate' && l.stage === 'verify');
  assert.equal(v1Gates.length, 2);
  assert.ok(v1Gates.every((l) => l.status === 'fail' && /^[0-9a-f]{40}$/.test(l.tree)), JSON.stringify(v1Gates));
  assert.notEqual(v1Gates[0].tree, v1Gates[1].tree, '시도마다 검사한 코드가 다름');
  assert.equal(v1.checkpoints.length, 0, '계획 v1에서는 통과한 검증본 없음');
  assert.ok(v1.logs.some((l) => l.kind === 'agent' && l.stage === 'implement'), '에이전트 호출 로그');
  assert.equal(v1.calls, 2);
  // 계획 v2 시도: 통과 → 검증본(tree/커밋), 요약
  assert.deepEqual(v2.checkpoints.map((c) => c.n), [1]);
  assert.equal(v2.checkpoints[0].commit, s.t.checkpoints[0].commit);
  assert.equal(v2.checkpoints[0].tree, s.t.checkpoints[0].tree);
  assert.ok(v2.summaries.some((x) => x.text === 'a.js에 ok를 씀' && x.item === 'T1'), JSON.stringify(v2.summaries));
  assert.ok(v2.logs.some((l) => l.kind === 'gate' && l.stage === 'verify' && l.status === 'ok'));
  // 기록(이벤트)에도 시도 번호가 붙는다
  assert.ok(s.t.events.every((e) => Number.isInteger(e.attempt)));

  // 새로고침·재시작: 새 Store·Runner로 같은 data를 읽고 HTTP로 연다
  const store2 = new Store(env.dataDir);
  const runner2 = new Runner({ store: store2, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  const server = createServer({ store: store2, runner: runner2, uiDir: path.join(root, 'ui'), templatesDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (p) =>
    new Promise((resolve, reject) =>
      http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: b }));
      }).on('error', reject),
    );
  try {
    const d = JSON.parse((await get(`/api/tasks/${s.t.id}`)).body);
    assert.equal(d.runs.length, runs.length);
    const dv2 = d.runs.find((r) => r.attempt === v2.attempt);
    assert.equal(dv2.checkpoints[0].commit, s.t.checkpoints[0].commit);
    assert.deepEqual(d.reqProgress.map((r) => r.statusKo), ['검증 제한'], '프로필 없음 → 검증 제한');
    assert.equal(d.results.exceptions.config, 1, JSON.stringify(d.results));
    // 시도의 로그 파일을 연다: 관문 출력, 에이전트 호출(프롬프트·응답)
    const gl = v1Gates[0].log;
    const g = await get(`/api/tasks/${s.t.id}/logs/${encodeURIComponent(gl)}`);
    assert.equal(g.status, 200);
    assert.match(g.type, /text\/plain/);
    const al = v1.logs.find((l) => l.kind === 'agent').log;
    const ag = await get(`/api/tasks/${s.t.id}/logs/${encodeURIComponent(al)}`);
    assert.equal(ag.status, 200);
    assert.match(ag.body, /## 작업 항목 T1/, '프롬프트');
    assert.match(ag.body, /구현함/, '응답');
    // 로그 폴더 밖은 열지 않는다
    assert.equal((await get(`/api/tasks/${s.t.id}/logs/${encodeURIComponent('../lease.json')}`)).status, 404);
    assert.equal((await get(`/api/tasks/${s.t.id}/logs/${encodeURIComponent('없는-로그.log')}`)).status, 404);
  } finally {
    server.close();
  }
});

test('M3-2: 요구 변경으로 다시 실행한 작업은 시도마다 그때의 요구 버전을 남긴다', async () => {
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut([{ id: 'REQ-1', text: '첫 요구' }])],
      plan: [plan([item({ id: 'T1', verify: 'test -f a.js' })])],
      'intent-revise': [{ reqs: [{ id: 'REQ-1', text: '첫 요구' }, { id: 'REQ-2', text: '둘째 요구' }], notes: '' }],
      replan: [{ reason: 'REQ-2 추가', items: [item({ id: 'T2', reqs: ['REQ-2'], verify: 'test -f b.js' })], notes: '' }],
      implement: [impl((d) => write(d, 'a.js', 'a\n')), impl((d) => write(d, 'b.js', 'b\n'))],
    },
  );
  await toRunning(s.runner, s.t);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  s.runner.act(s.t.id, 'req-change');
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'intent_review');
  s.runner.act(s.t.id, 'req-revise', { text: 'REQ-2 추가' });
  await s.runner.kick(s.t.id);
  const d = s.t.reqs.draft;
  s.runner.act(s.t.id, 'req-adopt', { id: 'REQ-2', adopt: true, rev: d.rev, token: d.pending.token });
  s.runner.act(s.t.id, 'intent-approve', { rev: s.t.reqs.draft.rev });
  await s.runner.kick(s.t.id);
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  const byPlan = (v) => s.t.runs.find((r) => r.planVersion === v && /승인/.test(r.why));
  assert.equal(byPlan(1).reqVersion, 1);
  assert.equal(byPlan(2).reqVersion, 2);
  assert.ok(s.t.runs.some((r) => /요구 변경/.test(r.why)), JSON.stringify(s.t.runs.map((r) => r.why)));
  assert.deepEqual(byPlan(2).checkpoints.map((c) => c.item), ['T2']);
});

// ───────────── 4: 항목 피드백·후속 제안 ─────────────

test('M3-4: 항목에 단 의견은 그 항목의 다음 호출에만, 작업 전체 피드백은 다음 호출에 전달된다', async () => {
  let gate = null;
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1', verify: 'test -f a.js' }), item({ id: 'T2', verify: 'test -f b.js' })])],
      implement: [
        async (call) => {
          // T1 구현 중에 사용자가 T2 의견과 작업 전체 의견을 남긴다
          await new Promise((r) => (gate = r));
          write(call.cwd, 'a.js', 'a\n');
          return done();
        },
        impl((d) => write(d, 'b.js', 'b\n')),
      ],
    },
  );
  await toPlanReview(s.runner, s.t);
  assert.throws(() => s.runner.act(s.t.id, 'feedback', { text: 'x', item: 'T9' }), /계획에 없는 항목/);
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  const p = s.runner.kick(s.t.id);
  for (let i = 0; i < 100 && !gate; i++) await new Promise((r) => setTimeout(r, 10));
  s.runner.act(s.t.id, 'feedback', { text: 'T2는 b.js에 주석을 단다', item: 'T2' });
  s.runner.act(s.t.id, 'feedback', { text: '변수 이름은 짧게', item: '' });
  gate();
  await p;
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  const calls = s.agent.calls.filter((c) => c.stage === 'implement');
  assert.doesNotMatch(calls[0].prompt, /T2는 b\.js/, 'T1 호출에는 T2 의견이 없음');
  assert.match(calls[1].prompt, /항목 T2에 대한 사용자 피드백[\s\S]*T2는 b\.js에 주석을 단다/);
  assert.match(calls[1].prompt, /변수 이름은 짧게/, '작업 전체 피드백은 다음 호출에');
  assert.doesNotMatch(calls[1].prompt.split('항목 T2에 대한')[1] || '', /변수 이름은 짧게/, '작업 전체 피드백은 항목 블록과 구분');
  const fi = s.t.feedback.find((f) => f.item === 'T2');
  assert.equal(fi.consumedBy, 'implement');
  assert.equal(fi.consumedItem, 'T2');
  assert.equal(s.t.feedback.find((f) => !f.item).consumedItem, 'T2');
});

test('M3-4: 항목 의견은 다른 항목·계획 호출에 새지 않고, 그 항목이 실패해 다시 호출될 때 한 번만 전달된다', async () => {
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1', verify: 'test -f a.js' }), item({ id: 'T2', verify: 'test -f b.js' })])],
      implement: [impl(() => {}), impl((d) => write(d, 'a.js', 'a\n')), impl((d) => write(d, 'b.js', 'b\n'))],
    },
  );
  await s.runner.kick(s.t.id);
  s.runner.act(s.t.id, 'intent-approve', { rev: s.t.reqs.draft.rev });
  // 계획 전에는 항목이 없어 항목 의견을 받지 않는다 (계획 확인 중에는 계획안의 항목에 달 수 있다)
  assert.throws(() => s.runner.act(s.t.id, 'feedback', { text: 'x', item: 'T1' }), /계획에 없는 항목/);
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'plan_review');
  s.runner.act(s.t.id, 'feedback', { text: 'T1은 a.js에 쓴다', item: 'T1' });
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  const impls = s.agent.calls.filter((c) => c.stage === 'implement');
  assert.equal(impls.length, 3);
  assert.match(impls[0].prompt, /T1은 a\.js에 쓴다/);
  assert.doesNotMatch(impls[1].prompt, /T1은 a\.js에 쓴다/, '한 번 전달하면 끝');
  assert.doesNotMatch(impls[2].prompt, /T1은 a\.js에 쓴다/, '다른 항목에는 가지 않음');
});

test('M3-4: 후속 제안(범위 확대)은 기록만 되고, 채택 → 요구 재승인 → 계획 재승인을 거쳐야 활성화된다', async () => {
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1', verify: 'test -f a.js' })])],
      implement: [
        impl((d) => write(d, 'a.js', 'a\n'), { followups: ['결과를 캐시한다', '로그를 남긴다'] }),
        impl((d) => write(d, 'cache.js', 'c\n')),
      ],
      replan: [{ reason: '캐시 추가', items: [item({ id: 'T2', reqs: ['REQ-2'], verify: 'test -f cache.js' })], notes: '' }],
    },
  );
  await toRunning(s.runner, s.t);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  const fs1 = s.t.followups;
  assert.deepEqual(fs1.map((f) => [f.id, f.text, f.status, f.item, f.stage]), [
    ['F-1', '결과를 캐시한다', 'proposed', 'T1', 'implement'],
    ['F-2', '로그를 남긴다', 'proposed', 'T1', 'implement'],
  ]);
  // 기록만: 요구·계획에 들어가지 않고, 미결정 제안은 수락 보류 예외
  assert.equal(s.t.reqs.approved.length, 1);
  assert.ok(acceptExceptions(s.t).some((e) => e.kind === 'followup'));
  assert.deepEqual(s.t.acceptCheck.exceptions.map((e) => e.kind).sort(), ['followup', 'limit']);

  s.runner.act(s.t.id, 'followup-dismiss', { id: 'F-2' });
  assert.equal(fs1[1].status, 'dismissed');
  s.runner.act(s.t.id, 'followup-adopt', { id: 'F-1' });
  assert.ok(s.store.approvals(s.t.id).some((r) => r.action === 'followup-adopt' && r.id === 'F-1'));
  await s.runner.kick(s.t.id);
  // 채택하면 요구 변경으로 간다 (단계 경계에서 요구 확인)
  assert.equal(s.t.phase, 'intent_review');
  const added = s.t.reqs.draft.items.find((r) => r.text === '결과를 캐시한다');
  assert.ok(added, JSON.stringify(s.t.reqs.draft.items));
  assert.equal(added.id, 'REQ-2');
  assert.equal(fs1[0].status, 'drafted');
  assert.equal(fs1[0].reqId, 'REQ-2');
  assert.doesNotMatch(s.agent.calls.map((c) => c.prompt).join('\n'), /결과를 캐시한다/, '요구 승인 전에는 어떤 호출에도 들어가지 않음');
  s.runner.act(s.t.id, 'intent-approve', { rev: s.t.reqs.draft.rev });
  assert.equal(fs1[0].status, 'approved');
  assert.equal(fs1[0].reqVersion, 2);
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'plan_review');
  assert.match(s.agent.calls.at(-1).prompt, /REQ-2: 결과를 캐시한다/, '승인된 요구로 재계획');
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  assert.equal(fs1[0].status, 'active');
  assert.equal(fs1[0].planVersion, 2);
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  assert.deepEqual(s.t.acceptCheck.exceptions.map((e) => e.kind).sort(), ['limit', 'req-change']);
  assert.throws(() => s.runner.act(s.t.id, 'followup-adopt', { id: 'F-2' }), /채택할 수 없음/);
});

test('M3-4: 후속 제안을 담은 요구 변경을 취소하면 제안은 다시 미결정으로, 체크 해제하고 승인하면 제외로 남는다', async () => {
  const mk = () =>
    setup(
      { 'README.md': 'x\n' },
      { intent: [intentOut()], plan: [plan([item({ id: 'T1', verify: 'test -f a.js' })])], implement: [impl((d) => write(d, 'a.js', 'a\n'), { followups: ['결과를 캐시한다'] })], replan: [{ reason: '-', items: [], notes: '' }] },
    );
  const a = mk();
  await toRunning(a.runner, a.t);
  a.runner.act(a.t.id, 'followup-adopt', { id: 'F-1' });
  await a.runner.kick(a.t.id);
  a.runner.act(a.t.id, 'req-change-cancel', { rev: a.t.reqs.draft.rev });
  assert.equal(a.t.phase, 'accept_review');
  assert.equal(a.t.followups[0].status, 'proposed');
  assert.equal(a.t.followups[0].reqId, undefined);

  const b = mk();
  await toRunning(b.runner, b.t);
  b.runner.act(b.t.id, 'followup-adopt', { id: 'F-1' });
  await b.runner.kick(b.t.id);
  b.runner.act(b.t.id, 'req-toggle', { id: 'REQ-2', on: false, rev: b.t.reqs.draft.rev });
  b.runner.act(b.t.id, 'intent-approve', { rev: b.t.reqs.draft.rev });
  assert.equal(b.t.followups[0].status, 'dropped');
});

// ───────────── 5·6·7: 수락 기록과 F8 집계 (시연) ─────────────

test('M3-7 시연: 전체 수락(기본) — 예외 없는 작업도 사용자가 수락·반려하고, F8 집계는 예외 없음 작업의 수락·반려·연속 수락·수동 확인에서만 발견한 문제를 보인다', async () => {
  const env = makeEnv();
  // 작업 1: 예외 없음 → 수락 대기 (자동 완료 없음) → 수락
  const a = nodeTask(env);
  await toRunning(a.runner, a.t);
  assert.equal(a.t.config.acceptMode, 'all', '기본은 전체 수락');
  assert.equal(a.t.phase, 'accept_review', dump(a.t));
  assert.deepEqual(a.t.acceptCheck.exceptions, []);
  assert.equal(a.t.acceptCheck.mode, 'all');
  a.runner.act(a.t.id, 'accept', { text: '좋음' });
  assert.equal(a.t.acceptance.decision, 'accept');
  assert.equal(a.t.acceptance.mode, 'all');
  assert.deepEqual(a.t.acceptance.exceptions, []);
  // 작업 2: 예외 없음 → 반려 (수동 확인에서만 발견한 문제)
  const b = nodeTask(env);
  await toRunning(b.runner, b.t);
  b.runner.act(b.t.id, 'reject', { text: '공백 여러 개를 한 -로 합치지 않음 (검사가 놓침)' });
  // 작업 3: 예외 없음 → 수락
  const c = nodeTask(env);
  await toRunning(c.runner, c.t);
  c.runner.act(c.t.id, 'accept', {});
  // 작업 4: 예외 있음(프로필 없음 → 검증 제한) → 반려: F8의 "예외 없음" 집계에 넣지 않는다
  const d = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item()])], implement: [impl((w) => write(w, 'a.js', 'a\n'))] }, {}, { env });
  await toRunning(d.runner, d.t);
  assert.deepEqual(d.t.acceptCheck.exceptions.map((e) => e.kind), ['limit']);
  d.runner.act(d.t.id, 'reject', { text: '검증 제한 작업 반려' });

  const f = f8Tally(env.store.list());
  assert.equal(f.noException.accepted, 2);
  assert.equal(f.noException.rejected, 1);
  assert.equal(f.noException.unconfirmed, 0);
  assert.equal(f.noException.streak, 1, '마지막 반려 뒤 연속 수락 1');
  assert.deepEqual(f.manualFindings.map((m) => [m.task, m.reason]), [[b.t.id, '공백 여러 개를 한 -로 합치지 않음 (검사가 놓침)']]);
  assert.equal(f.withException.rejected, 1);
  assert.equal(f.threshold, 20);
  assert.equal(f.autoSwitch, false, '자동 전환하지 않음');
  assert.equal(f.suggest, false);
  assert.ok(env.store.list().every((t) => t.config.acceptMode === 'all'), '집계가 설정을 바꾸지 않음');
  // 승인 기록
  assert.ok(env.store.approvals(b.t.id).some((r) => r.action === 'reject' && r.exceptions?.length === 0));
});

test('M3-7 시연: 예외만 확인 — 예외 없는 작업은 자동 완료(사용자 미확인), 예외(요구 변경·검증 제한)는 설정과 무관하게 보류, F8 집계', async () => {
  const env = makeEnv();
  const EX = { acceptMode: 'exceptions' };
  // 작업 1: 예외 없음 → 자동 완료, 사용자 미확인
  const a = nodeTask(env, EX);
  await toRunning(a.runner, a.t);
  assert.equal(a.t.phase, 'done', dump(a.t));
  assert.equal(a.t.acceptance.decision, 'auto');
  assert.equal(a.t.acceptance.unconfirmed, true);
  assert.match(a.t.events.at(-1).summary, /사용자 미확인/);
  assert.ok(env.store.approvals(a.t.id).some((r) => r.action === 'auto-complete'));
  assert.deepEqual(reqProgress(a.t).map((r) => [r.statusKo, r.unconfirmed]), [['통과', true]]);
  // 나중에 사용자가 확인해 수락 → 사용자 수락으로 바뀜 (확인 시각 기록)
  a.runner.act(a.t.id, 'accept', { text: '나중에 봄' });
  assert.equal(a.t.acceptance.decision, 'accept');
  assert.equal(a.t.acceptance.late, true);
  assert.equal(a.t.phase, 'done');
  // 작업 2: 예외 없음 → 자동 완료 → 나중에 반려 (수동 확인에서만 발견)
  const b = nodeTask(env, EX);
  await toRunning(b.runner, b.t);
  assert.equal(b.t.acceptance.decision, 'auto');
  b.runner.act(b.t.id, 'reject', { text: '대문자 약어 처리 누락' });
  assert.equal(b.t.phase, 'rejected');
  assert.equal(b.t.acceptance.decision, 'reject');
  // 작업 3: 예외 없음 → 자동 완료 상태로 둔다 (사용자 미확인)
  const c = nodeTask(env, EX);
  await toRunning(c.runner, c.t);
  assert.equal(c.t.acceptance.decision, 'auto');
  // 작업 4: 요구 변경 → 예외: 설정과 무관하게 사용자 판단까지 보류
  const d = nodeTask(env, EX, { 'intent-revise': [{ reqs: [{ id: 'REQ-1', text: 'slugify는 소문자로 바꾸고 공백을 -로 잇는다 (앞뒤 공백 제거)' }], notes: '' }], replan: [{ reason: '문장 변경', items: [slugItem()], notes: '' }], implement: [impl((w) => write(w, 'slugify.js', SLUG)), impl((w) => write(w, 'slugify.js', SLUG))] });
  await toPlanReview(d.runner, d.t);
  d.runner.act(d.t.id, 'req-change');
  await d.runner.kick(d.t.id);
  d.runner.act(d.t.id, 'req-revise', { text: '앞뒤 공백 제거도' });
  await d.runner.kick(d.t.id);
  const dr = d.t.reqs.draft;
  d.runner.act(d.t.id, 'req-adopt', { id: 'REQ-1', adopt: true, rev: dr.rev, token: dr.pending.token });
  d.runner.act(d.t.id, 'intent-approve', { rev: d.t.reqs.draft.rev });
  await d.runner.kick(d.t.id);
  d.runner.act(d.t.id, 'plan-approve', { plan: d.t.pendingPlan.id });
  await d.runner.kick(d.t.id);
  assert.equal(d.t.phase, 'accept_review', dump(d.t));
  assert.deepEqual(d.t.acceptCheck.exceptions.map((e) => e.kind), ['req-change']);
  assert.match(d.t.events.at(-1).detail || '', /보류/);
  d.runner.act(d.t.id, 'accept', {});
  // 작업 5: 검증 제한(프로필 없음) → 보류
  const e = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item()])], implement: [impl((w) => write(w, 'a.js', 'a\n'))] }, EX, { env });
  await toRunning(e.runner, e.t);
  assert.equal(e.t.phase, 'accept_review');
  assert.deepEqual(e.t.acceptCheck.exceptions.map((x) => x.kind), ['limit']);

  const f = f8Tally(env.store.list());
  assert.equal(f.noException.total, 3);
  assert.equal(f.noException.accepted, 1, '사용자가 나중에 수락');
  assert.equal(f.noException.rejected, 1);
  assert.equal(f.noException.unconfirmed, 1, '자동 완료 뒤 확인하지 않음');
  assert.deepEqual(f.manualFindings.map((m) => m.reason), ['대문자 약어 처리 누락']);
  assert.equal(f.withException.accepted, 1);
  assert.equal(f.withException.pending, 1);
  assert.equal(f.autoSwitch, false);
});

test('M3-5: 예외만 확인에서 자동 완료되지 않은 작업만 사용자가 판단하고, 자동 완료가 아닌 끝난 작업은 다시 판정할 수 없다', async () => {
  const env = makeEnv();
  const a = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item()])], implement: [impl((w) => write(w, 'a.js', 'a\n'))] }, {}, { env });
  await toRunning(a.runner, a.t);
  a.runner.act(a.t.id, 'accept', {});
  assert.throws(() => a.runner.act(a.t.id, 'reject', { text: 'x' }), /지금 단계/);
  assert.throws(() => a.runner.create({ repo: a.repo, request: 'y', config: { acceptMode: 'sometimes' } }), /acceptMode/);
});

test('M3-6: F8 연속 수락 수는 판정 시각 순서로 센다 (마지막 반려 뒤의 수락, 사용자 미확인은 세지도 끊지도 않음)', () => {
  const mk = (id, decision, at, ex = []) => ({ id, title: id, repo: '/r', acceptCheck: { mode: 'exceptions', exceptions: ex }, acceptance: { decision, at, text: decision === 'reject' ? `${id} 사유` : '' } });
  const list = [
    mk('a', 'accept', '2026-12-01T00:00:00Z'),
    mk('b', 'reject', '2026-12-02T00:00:00Z'),
    mk('c', 'accept', '2026-12-03T00:00:00Z'),
    mk('d', 'auto', '2026-12-04T00:00:00Z'),
    mk('e', 'accept', '2026-12-05T00:00:00Z'),
    mk('f', 'reject', '2026-12-06T00:00:00Z', [{ kind: 'limit', text: 'x' }]),
    { id: 'g', title: 'g', acceptCheck: null },
  ];
  const f = f8Tally(list);
  assert.equal(f.noException.streak, 2);
  assert.equal(f.noException.accepted, 3);
  assert.equal(f.noException.unconfirmed, 1);
  assert.deepEqual(f.manualFindings.map((m) => m.task), ['b']);
  assert.equal(f.suggest, false);
  const many = Array.from({ length: 20 }, (_, k) => mk(`t${k}`, 'accept', `2026-12-${String(k + 1).padStart(2, '0')}T00:00:00Z`));
  assert.equal(f8Tally(many).suggest, true, '20건 연속 수락: 전환 검토를 안내만 함');
  assert.equal(f8Tally(many).autoSwitch, false);
});

// ───────────── 수정 1차 (중재 1차) 재현 시험 ─────────────

test('수정1-1: 계획 확인 중 항목에 단 의견은, 계획 수정으로 같은 ID가 다른 요구에 연결되면 어느 호출에도 전달되지 않고 보류로 남는다', async () => {
  const reqs = [
    { id: 'REQ-1', text: 'a.js를 만든다' },
    { id: 'REQ-2', text: 'b.js를 만든다' },
  ];
  const v1 = [item({ id: 'T1', reqs: ['REQ-1'], verify: 'test -f a.js' }), item({ id: 'T2', reqs: ['REQ-2'], verify: 'test -f b.js' })];
  // 수정된 계획: 같은 ID, 요구 연결이 뒤바뀜 (둘 다 계획 검사를 통과)
  const v2 = [item({ id: 'T1', reqs: ['REQ-2'], verify: 'test -f b.js' }), item({ id: 'T2', reqs: ['REQ-1'], verify: 'test -f a.js' })];
  const s = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut(reqs)], plan: [plan(v1), plan(v2)], implement: [impl((d) => write(d, 'b.js', 'b\n')), impl((d) => write(d, 'a.js', 'a\n'))] },
  );
  await toPlanReview(s.runner, s.t);
  s.runner.act(s.t.id, 'feedback', { text: 'b.js 결과는 표로 쓴다', item: 'T2' });
  const f = s.t.feedback[0];
  assert.deepEqual(f.target.reqs, ['REQ-2'], '계획안에서 고른 항목의 요구 연결을 함께 기록');
  s.runner.act(s.t.id, 'plan-reject', { text: '순서를 바꿔', plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'plan_review');
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  assert.match(f.held?.reason || '', /다른 요구/, JSON.stringify(f));
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  const impls = s.agent.calls.filter((c) => c.stage === 'implement');
  assert.equal(impls.length, 2);
  for (const c of impls) assert.doesNotMatch(c.prompt, /b\.js 결과는 표로/, `${c.item} 호출에 전달되지 않음`);
  assert.equal(f.consumed, false);
  assert.equal(f.text, 'b.js 결과는 표로 쓴다', '의견 기록은 그대로');
  assert.ok(s.t.events.some((e) => /전달 보류/.test(e.summary)));
});

test('수정1-1: 계획 확인 중 항목에 단 의견은 그 계획안을 승인하면 같은 항목의 첫 호출에 전달된다', async () => {
  const reqs = [
    { id: 'REQ-1', text: 'a.js를 만든다' },
    { id: 'REQ-2', text: 'b.js를 만든다' },
  ];
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(reqs)],
      plan: [plan([item({ id: 'T1', reqs: ['REQ-1'], verify: 'test -f a.js' }), item({ id: 'T2', reqs: ['REQ-2'], verify: 'test -f b.js' })])],
      implement: [impl((d) => write(d, 'a.js', 'a\n')), impl((d) => write(d, 'b.js', 'b\n'))],
    },
  );
  await toPlanReview(s.runner, s.t);
  s.runner.act(s.t.id, 'feedback', { text: 'b.js 결과는 표로 쓴다', item: 'T2' });
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  const impls = s.agent.calls.filter((c) => c.stage === 'implement');
  assert.doesNotMatch(impls[0].prompt, /b\.js 결과는 표로/);
  assert.match(impls[1].prompt, /항목 T2에 대한 사용자 피드백[\s\S]*b\.js 결과는 표로 쓴다/);
  assert.equal(s.t.feedback[0].held, undefined);
  assert.equal(s.t.feedback[0].consumedItem, 'T2');
});

test('수정1-2: 시도 로그마다 그 호출·검사 때의 요구·계획 버전 — 첫 계획(요구 v1)과 요구 변경 뒤 재계획(요구 v2 → 계획안 v2)을 재시작 뒤에도 구분한다', async () => {
  const env = makeEnv();
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut([{ id: 'REQ-1', text: '첫 요구' }])],
      plan: [plan([item({ id: 'T1', verify: 'test -f a.js' })])],
      'intent-revise': [{ reqs: [{ id: 'REQ-1', text: '첫 요구' }, { id: 'REQ-2', text: '둘째 요구' }], notes: '' }],
      replan: [{ reason: 'REQ-2 추가', items: [item({ id: 'T2', reqs: ['REQ-2'], verify: 'test -f b.js' })], notes: '' }],
      implement: [impl((d) => write(d, 'a.js', 'a\n')), impl((d) => write(d, 'b.js', 'b\n'))],
    },
    {},
    { env },
  );
  await toRunning(s.runner, s.t);
  s.runner.act(s.t.id, 'req-change');
  await s.runner.kick(s.t.id);
  s.runner.act(s.t.id, 'req-revise', { text: 'REQ-2 추가' });
  await s.runner.kick(s.t.id);
  const d = s.t.reqs.draft;
  s.runner.act(s.t.id, 'req-adopt', { id: 'REQ-2', adopt: true, rev: d.rev, token: d.pending.token });
  s.runner.act(s.t.id, 'intent-approve', { rev: s.t.reqs.draft.rev });
  await s.runner.kick(s.t.id);
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));

  // 새로고침·재시작: 같은 data를 새 Store로 읽는다
  const t2 = new Store(env.dataDir).get(s.t.id);
  const logs = t2.runs.flatMap((r) => r.logs.map((l) => ({ ...l, run: r })));
  const planLog = logs.find((l) => l.kind === 'agent' && l.stage === 'plan');
  assert.equal(planLog.run.reqVersion, 0, '시도는 요구 승인 전에 열림 (시작 때 버전 유지)');
  assert.equal(planLog.reqVersion, 1, '계획 호출은 요구 v1로');
  assert.equal(planLog.planVersion, 0);
  assert.equal(planLog.planFor, 1, '계획안 v1을 만드는 호출');
  const replanLog = logs.find((l) => l.kind === 'agent' && l.stage === 'replan');
  assert.equal(replanLog.run.reqVersion, 1, '요구 변경 시도는 v1에서 열림');
  assert.equal(replanLog.reqVersion, 2, '재계획 호출은 요구 v2로');
  assert.equal(replanLog.planVersion, 1);
  assert.equal(replanLog.planFor, 2, '계획안 v2를 만드는 호출');
  const g1 = logs.find((l) => l.kind === 'gate' && l.item === 'T1');
  const g2 = logs.find((l) => l.kind === 'gate' && l.item === 'T2');
  assert.deepEqual([g1.reqVersion, g1.planVersion], [1, 1]);
  assert.deepEqual([g2.reqVersion, g2.planVersion], [2, 2]);
  // 시도 번호와 구현 이력은 그대로
  assert.equal(new Set(t2.runs.map((r) => r.attempt)).size, t2.runs.length);
  assert.ok(t2.runs.some((r) => r.summaries.some((x) => x.item === 'T2' && x.reqVersion === 2)));
});

test('수정1-3: 린트 예외를 승인한 node 작업 — 결과 집계가 작업 전체 검증 제한(린트 없음)을 따로 보이고, 생략·항목 제한·유형별 예외 집계는 그대로', async () => {
  const env = makeEnv();
  const repo = makeRepo(NODE_FILES);
  const agent = new FakeAgent({ intent: [intentOut([{ id: 'REQ-1', text: 'slugify' }])], plan: [plan([slugItem()])], implement: [impl((d) => write(d, 'slugify.js', SLUG))] });
  const runner = new Runner({ store: env.store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 's', config: { ...NODE, lint: '' }, approveProfile: true, waivers: [{ check: 'lint', reason: '린트 도입 전' }] });
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  const r = resultTally(t);
  assert.equal(r.pass, 1, '항목 판정은 실패→통과');
  assert.equal(r.limited, 0, '항목별 제한은 없음');
  assert.equal(r.skipped, 1, '린트 단계 생략');
  assert.equal(r.taskLimit.limited, true);
  assert.match(r.taskLimit.text, /린트 없음/);
  assert.equal(r.taskLimit.items, 1, '작업 전체 제한이 걸린 완료 항목 수');
  assert.deepEqual(reqProgress(t).map((x) => x.status), ['limited']);
  assert.deepEqual(acceptExceptions(t).map((e) => e.kind), ['limit']);
  // 제한 없는 node 작업은 작업 전체 제한 없음
  const ok = resultTally(fakeTask([fakeItem({ stage: 'done', evidence: { type: 'fail-to-pass' } })]));
  assert.deepEqual(ok.taskLimit, { limited: false, text: '', items: 0 });
});

// ───────────── 수정 2차 (중재 2차) 재현 시험: 같은 요구·유형의 다른 항목 ─────────────

/** 계획 확인 중 T2에 의견 → 계획 반려 → v2 승인. v2가 어떤 계획이든 끝까지 돌리고 구현 호출 프롬프트를 돌려준다 */
async function feedbackThenReplan(v1, v2) {
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut([{ id: 'REQ-1', text: '파일을 만든다' }])],
      plan: [plan(v1), plan(v2)],
      implement: v2.map((it) =>
        impl((d) => {
          write(d, it.verify.replace('test -f ', ''), 'x\n');
          for (const f of it.testFiles || []) write(d, f, 'x\n');
        }),
      ),
    },
  );
  await toPlanReview(s.runner, s.t);
  s.runner.act(s.t.id, 'feedback', { text: 'b.js 첫 줄에 주석을 단다', item: 'T2' });
  s.runner.act(s.t.id, 'plan-reject', { text: '다시', plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'plan_review');
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', s.t.events.map((e) => `${e.stage || e.type} ${e.item || ''} ${e.status} ${e.summary}`).join('\n'));
  return { s, f: s.t.feedback.find((x) => x.item === 'T2'), impls: s.agent.calls.filter((c) => c.stage === 'implement') };
}
const aItem = (id) => item({ id, title: 'a.js 작성', acceptance: 'a.js가 있다', verify: 'test -f a.js' });
const bItem = (id) => item({ id, title: 'b.js 작성', acceptance: 'b.js가 있다', verify: 'test -f b.js' });
const FB = /b\.js 첫 줄에 주석을 단다/;

test('수정2-1: 같은 요구·유형의 두 항목이 계획 수정으로 ID를 맞바꾸면 의견은 어느 호출에도 가지 않고 보류된다', async () => {
  const { f, impls } = await feedbackThenReplan([aItem('T1'), bItem('T2')], [bItem('T1'), aItem('T2')]);
  assert.equal(impls.length, 2);
  for (const c of impls) assert.doesNotMatch(c.prompt, FB, `${c.item} 호출에 전달되지 않음`);
  assert.equal(f.consumed, false);
  assert.match(f.held?.reason || '', /내용/, JSON.stringify(f));
  assert.equal(f.text, 'b.js 첫 줄에 주석을 단다', '원문 유지');
  assert.equal(f.target.title, 'b.js 작성');
  assert.equal(f.target.content.verify, 'test -f b.js', '고른 항목의 작업 내용을 기록');
});

test('수정2-1: 제목이 같아도 작업 내용(완료 조건·검증 명령)이 다른 항목이 되면 보류된다', async () => {
  const other = item({ id: 'T2', title: 'b.js 작성', acceptance: 'c.js가 있다', verify: 'test -f c.js' });
  const { f, impls } = await feedbackThenReplan([aItem('T1'), bItem('T2')], [aItem('T1'), other]);
  for (const c of impls) assert.doesNotMatch(c.prompt, FB);
  assert.match(f.held?.reason || '', /내용/);
});

test('수정2-1: 바뀐 계획에서도 대상 항목의 내용이 그대로면 그 항목의 다음 호출에만 전달된다', async () => {
  const t1 = item({ id: 'T1', title: 'a.js 작성 (수정)', acceptance: 'a.js와 README', verify: 'test -f a.js' });
  const { f, impls } = await feedbackThenReplan([aItem('T1'), bItem('T2')], [t1, bItem('T2')]);
  assert.equal(f.held, undefined);
  assert.doesNotMatch(impls.find((c) => c.item === 'T1').prompt, FB);
  assert.match(impls.find((c) => c.item === 'T2').prompt, /항목 T2에 대한 사용자 피드백[\s\S]*b\.js 첫 줄에 주석을 단다/);
  assert.equal(f.consumedItem, 'T2');
});

// ───────────── 수정 3차 (중재 3차) 재현 시험: 순서 없는 목록의 순서만 바뀐 계획 ─────────────

const bWith = (tests, testFiles) => item({ id: 'T2', title: 'b.js 작성', acceptance: 'b.js가 있다', verify: 'test -f b.js', tests, testFiles });

test('수정3-1: 계획 수정으로 대상 항목의 테스트 범위·테스트 파일 목록 순서만 바뀌면 같은 항목 — 그 항목의 호출에 전달된다', async () => {
  const v1 = [aItem('T1'), bWith(['test/a.test.js', 'test/b.test.js'], ['test/a.test.js', 'test/b.test.js'])];
  const v2 = [aItem('T1'), bWith(['test/b.test.js', 'test/a.test.js'], ['test/b.test.js', 'test/a.test.js'])];
  const { s, f, impls } = await feedbackThenReplan(v1, v2);
  assert.equal(f.held, undefined, JSON.stringify(f.held));
  assert.match(impls.find((c) => c.item === 'T2').prompt, /항목 T2에 대한 사용자 피드백[\s\S]*b\.js 첫 줄에 주석을 단다/);
  assert.doesNotMatch(impls.find((c) => c.item === 'T1').prompt, FB);
  assert.equal(f.consumedItem, 'T2');
  // 저장값·계획·실행 순서는 그대로 (비교할 때만 같은 기준으로 정렬)
  assert.deepEqual(f.target.content.tests, ['test/a.test.js', 'test/b.test.js'], '의견에 저장된 값은 계획안 v1 순서');
  const t2 = s.t.items.find((i) => i.id === 'T2');
  assert.deepEqual(t2.tests, ['test/b.test.js', 'test/a.test.js'], '승인 계획 순서 보존');
  assert.deepEqual(t2.testFiles, ['test/b.test.js', 'test/a.test.js']);
});

test('수정3-1: 테스트 범위의 실제 경로가 바뀌면(순서 무관) 여전히 보류된다', async () => {
  const v1 = [aItem('T1'), bWith(['test/a.test.js', 'test/b.test.js'], [])];
  const v2 = [aItem('T1'), bWith(['test/c.test.js', 'test/a.test.js'], [])];
  const { f, impls } = await feedbackThenReplan(v1, v2);
  for (const c of impls) assert.doesNotMatch(c.prompt, FB);
  assert.match(f.held?.reason || '', /작업 내용으로 바뀜 \(테스트\)/, JSON.stringify(f.held));
});

test('수정3-1: 이미 저장된 의견(순서가 다른 목록)도 같은 기준으로 대조 — 케이스 목록 순서만 다르면 보류하지 않고, 케이스가 바뀌면 보류', () => {
  const s = setup({ 'README.md': 'x\n' }, {});
  const it = { ...item({ id: 'T2', testCases: [{ file: 't/x.test.js', name: 'b' }, { file: 't/x.test.js', name: 'a' }], tests: ['t/x.test.js'] }), stage: 'implement' };
  const t = { ...s.t, phase: 'running', items: [it], feedback: [], events: [] };
  const target = s.runner.itemTarget(t, it);
  const reorder = (c) => ({ ...c, testCases: [...c.testCases].reverse() });
  // 수정 2차 때 저장된 그대로의 모양(정렬하지 않은 목록)
  t.feedback.push({ at: 'x', text: '같음', item: 'T2', consumed: false, target: { ...target, content: reorder(target.content) } });
  t.feedback.push({ at: 'x', text: '다름', item: 'T2', consumed: false, target: { ...target, content: { ...target.content, testCases: [{ file: 't/x.test.js', name: 'c' }, { file: 't/x.test.js', name: 'a' }] } } });
  s.runner.save = () => {};
  s.runner.event = () => {};
  const held = s.runner.holdItemFeedback(t, '시험');
  assert.deepEqual(held.map((f) => f.text), ['다름']);
  assert.match(held[0].held.reason, /테스트 케이스/);
  assert.equal(t.feedback[0].held, undefined);
});
