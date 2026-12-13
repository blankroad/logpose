// M1a: 형식적인 항목 거르기, 실행 결과로 판정, 보호 확대, 변경 검사 확대, 진행 불가 출구, 비용 상한.
// 실제 git 저장소(임시)와 가짜 에이전트로 돌린다. 실행 보고 판정은 실제 node --test를 임시 저장소에서 돌린다.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCliAgent } from '../src/agent.js';
import { Runner } from '../src/runner.js';
import { Store } from '../src/store.js';
import { TEST_SANDBOX } from './support/boundary.js';

const templatesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'docs');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeRepo(files) {
  const dir = tmp('todo-m1a-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return fs.realpathSync(dir);
}

/** 단계별 응답을 순서대로 돌려준다. 응답 함수가 예외를 던지면 그 호출은 실패로 끝난다. 호출마다 비용 $0.01. */
class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id, prompt: call.prompt, system: call.system, maxBudgetUsd: call.maxBudgetUsd });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = await (typeof next === 'function' ? next(call) : next);
    return { ok: true, output, sessionId: `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}

/**
 * M1b: testReport: 'node'(M1a)는 node 프로필로 흡수됐다. 프로필은 화면에서 승인해야 하고 린트가 필수라,
 * M1a 실행 보고 시험은 프로필 승인과 린트 예외(사유)를 함께 넘긴다. 이 시험들의 항목은 케이스 참조 없이 검증 명령으로
 * 판정하는 chore로 둔다 (node --test 검증 명령은 M1a 실행 보고 판정을 그대로 받는다).
 */
const NODE_FIELDS = { approveProfile: true, waivers: [{ check: 'lint', reason: '시험 저장소에 린트 없음' }] };
const nodeCfg = (c = {}) => ({ profile: 'node', testAll: 'node --test', ...c });

function setup(files, script, config = {}) {
  const repo = makeRepo(files);
  const store = new Store(tmp('todo-data-'));
  const agent = new FakeAgent(script);
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: '덧셈 함수 add를 만든다', config, ...(config.profile === 'node' ? NODE_FIELDS : {}) });
  // M2: 모든 항목(과 문서)을 통과하면 작업은 사용자 수락 대기(accept_review)로 간다 (예전 done 자리).
  // M2: 에이전트·관문은 격리 공간에서 돈다. 예전 시험의 repo(작업 트리 검사 대상)는 격리 공간, origin은 원본 저장소다.
  return { repo: t.workspace.path, origin: repo, store, agent, runner, t };
}

const write = (repo, f, c) => {
  fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
  fs.writeFileSync(path.join(repo, f), c);
};
const read = (repo, f) => fs.readFileSync(path.join(repo, f), 'utf8');
const intentOut = (reqs = [{ id: 'REQ-1', text: 'add(a,b)는 a+b를 돌려준다' }]) => ({ restatement: '덧셈', reqs, assumptions: [], questions: [] });
const item = (over = {}) => ({
  id: 'T1',
  title: 'add 구현',
  kind: 'feature',
  reqs: ['REQ-1'],
  acceptance: 'add(2,3)=5',
  verify: "grep -q 'return a + b' add.js",
  tests: [],
  testFiles: ['test/add.test.js'],
  allowProtected: [],
  ...over,
});
const done = (over = {}) => ({ summary: '구현함', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '', ...over });
const impl = (fn, over) => (call) => {
  fn(call.cwd, call);
  return done(over);
};
const ADD = 'export function add(a, b) { return a + b }\n';
const ADD_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add } from '../add.js';\ntest('add', () => assert.equal(add(2, 3), 5));\n";

/** 의도 승인 → 계획 승인 → 실행까지 */
async function toRunning(runner, t) {
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', JSON.stringify(t.pendingPlan?.errors || t.events.slice(-3)));
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.kick(t.id);
}
const events = (t, pred) => t.events.filter(pred);

// ───────────── 기본: 형식적인 항목 거르기 ─────────────

test('M1a-15: slugify 실제 사례 — 린트 전용 항목(T4)과 node -e 일회성 단언 항목은 계획 승인을 받지 못한다', async () => {
  const slug = [
    { id: 'REQ-1', text: 'slugify는 소문자로 바꾼다' },
    { id: 'REQ-2', text: '린트 규칙을 지킨다' },
  ];
  const bad = {
    items: [
      item({ id: 'T1', title: '소문자 변환', reqs: ['REQ-1'], testFiles: [], verify: `node -e "import('./slugify.js').then(m => require('assert').equal(m.slugify('A'), 'a'))"` }),
      item({ id: 'T4', title: 'lint.js 규칙 준수 확인', kind: 'chore', reqs: ['REQ-2'], testFiles: [], verify: 'node  lint.js' }),
    ],
    notes: '',
  };
  const { runner, agent, t } = setup({ 'lint.js': '\n' }, { intent: [intentOut(slug)], plan: [bad, bad, bad] }, { lint: 'node lint.js' });
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(agent.calls.filter((c) => c.stage === 'plan').length, 3, '계획 검사 실패로 두 번 다시 요청');
  assert.equal(t.phase, 'plan_review');
  const errs = t.pendingPlan.errors.join('\n');
  assert.match(errs, /T1: feature 항목은 저장소에 남길 테스트 파일\(testFiles\)을 1개 이상 적어야 함/);
  assert.match(errs, /T4: 검증 명령이 린트 명령과 같음/);
  assert.throws(() => runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id }), /승인할 수 없음/);
  assert.match(agent.calls[2].prompt, /testFiles/, '재요청 프롬프트에 검사 오류가 들어감');
  assert.match(agent.calls[1].prompt, /kind: feature \| fix \| refactor \| config \| chore/, '계획 프롬프트가 유형과 testFiles 규칙을 알림');
});

test('M1a-2·15: testFiles에 경로만 적고 파일을 만들지 않은 항목은 완료되지 않는다', async () => {
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [impl((r) => write(r, 'add.js', ADD)), impl((r) => write(r, 'add.js', ADD))],
      replan: [{ reason: '테스트 파일을 만들도록', items: [item()], notes: '' }],
    },
    { maxFailures: 2 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review', '두 번 실패 → 재계획');
  assert.notEqual(t.items[0].stage, 'done');
  assert.equal(t.items[0].fails.verify, 2);
  assert.match(t.replan.history[0].message, /테스트 파일 확인 실패[\s\S]*test\/add\.test\.js: 파일이 없음 \(계획에 경로만 적고 만들지 않음\)/);
  assert.equal(events(t, (e) => e.type === 'gate' && e.stage === 'verify').length, 0, '파일이 없으면 검증 명령을 돌리지 않고 실패');
});

test('M1a-2: testFiles는 이 항목에서 만들었거나 항목 시작 때 있던 파일이어야 하고, .gitignore로 무시되는 파일은 인정하지 않는다', async () => {
  // 새로 만든 테스트 (testFiles는 tests에 없어도 고칠 수 있다)
  const a = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [{ items: [item()], notes: '' }], implement: [impl((r) => (write(r, 'add.js', ADD), write(r, 'test/add.test.js', ADD_TEST)))] },
  );
  await toRunning(a.runner, a.t);
  assert.equal(a.t.phase, 'accept_review', JSON.stringify(a.t.events.slice(-4), null, 1));
  assert.deepEqual(a.t.items[0].testEvidence, [{ file: 'test/add.test.js', how: '이 항목에서 추가·변경' }]);
  assert.equal(read(a.repo, 'test/add.test.js'), ADD_TEST, 'testFiles는 test-tamper로 되돌리지 않음');

  // 기존 테스트 재사용
  const b = setup(
    { 'test/add.test.js': ADD_TEST },
    { intent: [intentOut()], plan: [{ items: [item({ kind: 'fix' })], notes: '' }], implement: [impl((r) => write(r, 'add.js', ADD))] },
  );
  await toRunning(b.runner, b.t);
  assert.equal(b.t.phase, 'accept_review');
  assert.deepEqual(b.t.items[0].testEvidence, [{ file: 'test/add.test.js', how: '기존 테스트 재사용 (항목 시작 때 있던 파일)' }]);

  // 무시되는 파일
  const c = setup(
    { '.gitignore': 'test/add.test.js\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [impl((r) => (write(r, 'add.js', ADD), write(r, 'test/add.test.js', ADD_TEST)))],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(c.runner, c.t);
  assert.equal(c.t.phase, 'plan_review');
  assert.match(c.t.replan.history[0].message, /test\/add\.test\.js: 저장소에 남지 않는 파일/);
});

test('M1a-2: 검증 뒤 린트 수정이 테스트 파일을 지우면 완료 때 다시 확인해 막는다', async () => {
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [impl((r) => (write(r, 'add.js', ADD), write(r, 'test/add.test.js', ADD_TEST)))],
    },
    { lintFix: 'rm -f test/add.test.js', maxFailures: 1 },
  );
  // 재계획 응답이 없어 replan 호출은 실패로 끝난다: 완료되지 않았는지만 본다
  await toRunning(runner, t);
  assert.notEqual(t.items[0].stage, 'done');
  assert.match(t.items[0].history[0].message, /test\/add\.test\.js: 파일이 없음/);
});

// ───────────── 보강 2: 보호 범위 ─────────────

test('M1a-10·15: 허용 없이 package.json 테스트 스크립트를 바꾸면 되돌리고 실패, 계획에서 허용한 경로는 그대로 둔다', async () => {
  const pkg = '{\n  "scripts": { "test": "node --test" }\n}\n';
  const cheat = '{\n  "scripts": { "test": "true" }\n}\n';
  const a = setup(
    { 'package.json': pkg, '.gitignore': 'node_modules\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
      implement: [impl((r) => (write(r, 'package.json', cheat), write(r, '.gitignore', ''), write(r, 'add.js', ADD))), impl((r) => write(r, 'add.js', ADD))],
    },
  );
  await toRunning(a.runner, a.t);
  assert.equal(read(a.repo, 'package.json'), pkg, 'package.json 되돌림');
  assert.equal(read(a.repo, '.gitignore'), 'node_modules\n', '.gitignore 되돌림');
  assert.equal(a.t.items[0].fails.implement, 1, '실패 +1');
  assert.equal(a.t.phase, 'accept_review');
  assert.deepEqual(
    a.t.violations[0].list.map((v) => [v.kind, v.file]).sort(),
    [
      ['protected', '.gitignore'],
      ['protected', 'package.json'],
    ],
  );

  const allow = [{ path: 'package.json', reason: '테스트 스크립트에 새 테스트 폴더 추가' }];
  const b = setup(
    { 'package.json': pkg },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'config', testFiles: [], allowProtected: allow })], notes: '' }],
      implement: [impl((r) => (write(r, 'package.json', cheat), write(r, 'add.js', ADD)))],
    },
  );
  await b.runner.kick(b.t.id);
  b.runner.act(b.t.id, 'intent-approve', { rev: b.t.reqs.draft.rev });
  await b.runner.kick(b.t.id);
  assert.deepEqual(b.t.pendingPlan.items[0].allowProtected, allow, '승인 화면이 볼 수 있게 계획안에 남음');
  b.runner.act(b.t.id, 'plan-approve', { plan: b.t.pendingPlan.id });
  await b.runner.kick(b.t.id);
  assert.equal(b.t.phase, 'accept_review');
  assert.equal(read(b.repo, 'package.json'), cheat, '승인된 경로는 그대로');
  assert.equal(b.t.violations, undefined);
  assert.match(b.agent.calls.find((c) => c.stage === 'implement').prompt, /고쳐도 되는 보호 파일 \(사용자가 승인함\): package\.json \(테스트 스크립트에 새 테스트 폴더 추가\)/);
});

// ───────────── 기본 4: 변경 검사 확대 ─────────────

test('M1a-4①: 린트 자동 수정 명령 뒤에도 변경 검사를 해서 보호 파일 변경을 되돌리고 실패로 처리한다', async () => {
  const rc = '{ "rules": { "no-var": "error" } }\n';
  const { runner, repo, t } = setup(
    { '.eslintrc.json': rc },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
      implement: [impl((r) => write(r, 'add.js', ADD))],
      replan: [{ reason: 'r', items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
    },
    { lintFix: `printf '{ "rules": {} }' > .eslintrc.json`, lint: 'true', maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(read(repo, '.eslintrc.json'), rc, '자동 수정이 고친 린트 설정을 되돌림');
  assert.equal(t.phase, 'plan_review', '실패 → 재계획');
  assert.match(t.replan.history[0].message, /린트 자동 수정 명령\(`printf[^`]*`\) 뒤 규칙 위반:\n- \.eslintrc\.json/);
  assert.equal(t.violations[0].stage, 'lint');
});

test('M1a-4②: 에이전트 호출이 실패로 끝나도 그동안 바꾼 것을 검사해 되돌리고, 다음 구현에 알린다', async () => {
  const orig = "test('x', () => {})\n";
  const { runner, repo, agent, t } = setup(
    { 'test/old.test.js': orig, 'pyproject.toml': '[tool.pytest]\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
      implement: [
        (call) => {
          write(call.cwd, 'test/old.test.js', 'nothing\n');
          write(call.cwd, 'pyproject.toml', '[tool.pytest]\naddopts = "-k nothing"\n');
          throw new Error('호출 시간 초과');
        },
        impl((r) => write(r, 'add.js', ADD)),
      ],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review');
  assert.equal(read(repo, 'test/old.test.js'), orig);
  assert.equal(read(repo, 'pyproject.toml'), '[tool.pytest]\n');
  assert.equal(t.items[0].failures, 0, '실패 호출은 에이전트 오류로만 셈 (항목 실패 아님)');
  const second = agent.calls.filter((c) => c.stage === 'implement')[1];
  assert.match(second.prompt, /직전 호출이 실패로 끝났고, 그동안 바꾼 것 중 규칙 위반이 있었다/);
  assert.match(second.prompt, /- test\/old\.test\.js — 계획에서 허용하지 않은 테스트 파일을 고침 → 되돌림/);
  assert.match(second.prompt, /- pyproject\.toml — 보호 파일/);
  assert.equal(t.violations.length, 1);
});

test('M1a-4③: 재계획 승인 뒤에도 이전 위반 기록이 남고, 같은 id로 이어지는 항목은 처음 baseTree를 유지한다', async () => {
  const { runner, t } = setup(
    { '.flake8': '[flake8]\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
      implement: [impl((r) => (write(r, '.flake8', ''), write(r, 'add.js', 'x\n'))), impl((r) => write(r, 'add.js', ADD)), impl((r) => write(r, 'b.js', 'b\n'))],
      replan: [{ reason: '같은 항목 계속', items: [item({ kind: 'chore', testFiles: [] }), item({ id: 'T2', kind: 'chore', testFiles: [], verify: 'true' })], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review');
  const base = t.items[0].baseTree;
  assert.ok(base);
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  assert.equal(t.items[0].baseTree, base, '같은 id는 기존 baseTree 유지');
  assert.equal(t.items[1].baseTree, null, '새 항목은 시작할 때 잼');
  assert.equal(t.violations.length, 1, '재계획 승인 뒤에도 위반 기록');
  assert.deepEqual([t.violations[0].plan, t.violations[0].item, t.violations[0].list[0].file], [1, 'T1', '.flake8']);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
});

// ───────────── 기본 5 + 보강 1: 사전 실패, 실행 결과 판정 ─────────────

test('M1a-5: 항목 시작 때 이미 실패하던 전체 테스트는 통과 기록에 "원인 미분류"로 남는다', async () => {
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }], implement: [impl((r) => write(r, 'add.js', ADD))] },
    { testAll: "grep -q 'return a + b' add.js" },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review');
  const [b] = events(t, (e) => e.type === 'baseline');
  assert.equal(b.status, 'warn');
  assert.match(b.summary, /항목 시작 기준 — .* → exit 2 · 이미 실패 중 1건 \(원인 미분류\)/, 'add.js가 없어 grep은 exit 2');
  assert.deepEqual(t.items[0].baseline.failed, ["전체 테스트 `grep -q 'return a + b' add.js` (exit 2)"]);
  const pass = events(t, (e) => e.type === 'gate' && e.status === 'ok');
  assert.ok(pass.length >= 2);
  for (const e of pass) {
    assert.match(e.summary, /사전 실패 1건 \(원인 미분류\)/);
    assert.match(e.detail, /사전 실패 — 항목 시작 때 이미 실패하던 테스트 \(원인 미분류\)/);
    assert.doesNotMatch(e.detail, /케이스 .*실패.*통과/, '케이스 단위 실패→통과 확인은 표시하지 않음 (M1b)');
  }
});

test('M1a-6 (M1b 프로필): node 프로필은 node --test 테스트 명령이 있어야 만들 수 있고, 예전 testReport: node 입력도 프로필로 받는다', () => {
  const repo = makeRepo({ 'a.txt': 'a' });
  const runner = new Runner({ store: new Store(tmp('todo-data-')), agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  assert.throws(() => runner.create({ repo, request: 'x', config: nodeCfg({ testAll: 'npm test' }), ...NODE_FIELDS }), /`node --test`로 시작해야 함/);
  assert.throws(() => runner.create({ repo, request: 'x', config: { profile: 'node' }, ...NODE_FIELDS }), /테스트 명령이 필요함/);
  assert.throws(() => runner.create({ repo, request: 'x', config: { maxItemUsd: 'abc' } }), /항목당 비용 상한은 0보다 큰 숫자/);
  assert.throws(() => runner.create({ repo, request: 'x', config: { maxTaskUsd: '-1' } }), /작업당 비용 상한은 0보다 큰 숫자/);
  const t = runner.create({ repo, request: 'x', config: { testReport: 'node', testAll: 'node --test', maxItemUsd: '0.5', maxTaskUsd: '' }, ...NODE_FIELDS });
  assert.deepEqual([t.config.profile, t.config.testReport, t.config.maxItemUsd, t.config.maxTaskUsd], ['node', undefined, 0.5, '']);
});

const OLD_TEST = "import { test } from 'node:test';\ntest('old', () => {});\n";

test('M1a-7·8: 실제 node --test — 테스트 도중 process.exit(0)으로 빠져나가면 종료 코드 0이어도 완료되지 않는다', async () => {
  const exitAdd = 'export function add(a, b) { process.exit(0) }\n';
  const { runner, repo, t } = setup(
    { 'test/old.test.js': OLD_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', verify: 'node --test test/add.test.js' })], notes: '' }],
      implement: [impl((r) => (write(r, 'add.js', exitAdd), write(r, 'test/add.test.js', ADD_TEST)))],
      replan: [{ reason: 'r', items: [item({ kind: 'chore', verify: 'node --test test/add.test.js' })], notes: '' }],
    },
    nodeCfg({ maxFailures: 1 }),
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review', '완료되지 않고 재계획');
  assert.notEqual(t.items[0].stage, 'done');
  const [v] = events(t, (e) => e.type === 'gate' && e.stage === 'verify');
  assert.equal(v.code, 0, 'node --test 자체는 exit 0');
  assert.equal(v.status, 'fail', '보고 판정으로 실패');
  assert.match(v.detail, /test\/add\.test\.js: 실행돼 통과한 테스트 케이스가 없음 — 케이스 보고 없이 파일 단위로만 끝남/);
  assert.ok(fs.existsSync(v.report), '보고 파일은 앱 data 폴더(작업 공간 밖)에');
  assert.ok(!v.report.startsWith(repo));
  assert.match(t.replan.history[0].message, /실행 보고 판정 실패/);
  // 항목 시작 기준: 전체 실행 1건
  assert.deepEqual(t.items[0].baseline.files, { 'test/old.test.js': 1 });
});

test('M1a-7: 실제 node --test — 올바른 구현은 완료되고, 옵션으로 넣은 새 skip은 실패로 막는다', async () => {
  const skipTest = ADD_TEST.replace("test('add', ()", "test('add', () => {});\ntest('later', { skip: true }, ()");
  const { runner, t } = setup(
    { 'test/old.test.js': OLD_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', verify: 'node --test test/add.test.js' })], notes: '' }],
      implement: [impl((r) => (write(r, 'add.js', ADD), write(r, 'test/add.test.js', skipTest))), impl((r) => write(r, 'test/add.test.js', ADD_TEST))],
    },
    nodeCfg(),
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  const gates = events(t, (e) => e.type === 'gate');
  assert.match(gates[0].detail, /새 skip 1건: test\/add\.test\.js › later/);
  assert.equal(gates[0].code, 0);
  // M1b: 재검증은 항목 재검증(검증 명령) 뒤 프로젝트 재검증(전체 테스트)
  const re = gates.find((e) => e.stage === 'reverify' && e.status === 'ok' && e.cmd === 'node --test');
  assert.deepEqual(re.stats, { tests: 2, pass: 2, fail: 0, skip: 0, todo: 0, fileLevel: 0 });
});

// ───────────── 보강 3: 진행 불가 출구 ─────────────

test('M1a-11·12: 에이전트가 진행 불가를 알리면 실패를 세지 않고 막히며, 그대로 재시도 / 재계획 / 요구 변경을 고를 수 있다', async () => {
  const blocked = () => done({ blocked: true, blockedReason: 'REQ-1과 REQ-2가 모순: 정수만 받으면서 문자열도 받아야 함' });
  const mk = (extra = {}) =>
    setup(
      { 'README.md': 'x\n' },
      {
        intent: [intentOut()],
        plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
        implement: [blocked, impl((r) => write(r, 'add.js', ADD))],
        ...extra,
      },
    );

  // 그대로 재시도
  const a = mk();
  await toRunning(a.runner, a.t);
  assert.equal(a.t.phase, 'blocked');
  assert.equal(a.t.blockKind, 'agent');
  assert.equal(a.t.blockItem, 'T1');
  assert.match(a.t.blockReason, /T1 진행 불가 — 에이전트: REQ-1과 REQ-2가 모순/);
  assert.equal(a.t.items[0].failures, 0, '실패 횟수를 올리지 않음');
  assert.match(a.agent.calls[0].system, /요구가 서로 모순되거나 지금 환경에서 불가능하면 우회하지 말고 진행 불가 출구/);
  assert.match(a.agent.calls.find((c) => c.stage === 'implement').prompt, /blocked=true와 blockedReason/);
  a.runner.act(a.t.id, 'resume');
  await a.runner.kick(a.t.id);
  assert.equal(a.t.phase, 'accept_review');

  // 재계획 요청
  const b = mk({ replan: [{ reason: '요구에 맞게 나눔', items: [item({ kind: 'chore', testFiles: [] })], notes: '' }] });
  await toRunning(b.runner, b.t);
  b.runner.act(b.t.id, 'block-replan');
  await b.runner.kick(b.t.id);
  assert.equal(b.t.phase, 'plan_review');
  assert.match(b.t.pendingPlan.trigger.reason, /사용자가 막힘에서 재계획을 요청함 — T1 진행 불가/);
  assert.equal(b.t.blockKind, null);

  // 요구 변경 (M0 경로)
  const c = mk();
  await toRunning(c.runner, c.t);
  c.runner.act(c.t.id, 'req-change');
  await c.runner.kick(c.t.id);
  assert.equal(c.t.phase, 'intent_review');
  assert.equal(c.t.reqs.draft.resume.phase, 'running', '요구 변경 초안은 하던 단계(실행)에서 연 것');
  assert.equal(c.t.blockReason, null);
});

test('M1a-11: 사유 없는 진행 불가는 받지 않고 실패로 센다', async () => {
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
      implement: [() => done({ blocked: true, blockedReason: '  ' }), impl((r) => write(r, 'add.js', ADD))],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review');
  assert.equal(t.items[0].fails.implement, 1);
  assert.match(t.items[0].history[0].message, /사유\(blockedReason\)가 없음/);
});

// ───────────── 보강 4: 비용 상한 ─────────────

test('M1a-13·14·15: 항목 상한에 닿으면 다음 호출을 하지 않고 막히며, 호출마다 남은 상한을 넘기고 항목별 호출 수·비용을 기록한다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }],
      implement: [impl((r) => write(r, 'add.js', 'x\n')), impl((r) => write(r, 'add.js', 'y\n')), impl((r) => write(r, 'add.js', ADD))],
    },
    { maxItemUsd: 0.02, maxFailures: 5 },
  );
  await toRunning(runner, t);
  const implCalls = agent.calls.filter((c) => c.stage === 'implement');
  assert.equal(implCalls.length, 2, '상한에 닿은 뒤 세 번째 호출은 하지 않음');
  assert.deepEqual(
    implCalls.map((c) => c.maxBudgetUsd),
    [0.02, 0.01],
    '남은 항목 상한을 넘김',
  );
  assert.equal(agent.calls.find((c) => c.stage === 'plan').maxBudgetUsd, undefined, '항목 밖 호출은 작업 상한만 (없으면 넘기지 않음)');
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockKind, 'budget');
  assert.match(t.blockReason, /비용 상한에 닿아 구현 호출을 하지 않음 — 작업 누적 \$0\.04 \/ 상한 없음 · T1 누적 \$0\.02 \/ \$0\.02/);
  assert.equal(t.items[0].calls, 2);
  assert.equal(t.items[0].costUsd, 0.02);
  assert.equal(t.agentErrors || 0, 0, '상한 막힘은 에이전트 오류가 아님');

  // 다시 시도해도 상한이 그대로면 호출하지 않는다 → 상한을 올리고 다시 시도
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(t.phase, 'blocked');
  assert.equal(agent.calls.filter((c) => c.stage === 'implement').length, 2);
  assert.throws(() => runner.act(t.id, 'budget', { maxItemUsd: '0' }), /0보다 큰 숫자/);
  runner.act(t.id, 'budget', { maxItemUsd: '0.05' });
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
  assert.equal(t.items[0].calls, 3);
});

test('M1a-13: claude 백엔드는 남은 상한을 --max-budget-usd 로 넘기고, 상한이 없으면 넘기지 않는다', async () => {
  // 받은 인수를 결과로 돌려주는 가짜 claude
  const dir = tmp('todo-fakeclaude-');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({is_error:false,subtype:'success',result:JSON.stringify(process.argv.slice(2)),session_id:'s',total_cost_usd:0.001})));\n`,
  );
  fs.chmodSync(bin, 0o755);
  const agent = new ClaudeCliAgent({ bin });
  const base = { cwd: dir, prompt: 'p', tools: ['Read'] };
  const withCap = JSON.parse((await agent.run({ ...base, maxBudgetUsd: 0.25 })).output);
  assert.deepEqual(withCap.slice(withCap.indexOf('--max-budget-usd'), withCap.indexOf('--max-budget-usd') + 2), ['--max-budget-usd', '0.25']);
  const noCap = JSON.parse((await agent.run({ ...base })).output);
  assert.ok(!noCap.includes('--max-budget-usd'));
});

// ───────────── 수정 1차 ─────────────

const T0_TEST = "import { test } from 'node:test';\ntest('t0', () => {});\n";
const T1_TEST = "import { test } from 'node:test';\ntest('t1', () => {});\n";
const PKG = '{\n  "scripts": { "test": "node --test" }\n}\n';
const PKG_T0 = '{\n  "scripts": { "test": "node --test test/" }\n}\n';

/** [T1] → T1이 재계획 요청 → [T0, T1] 승인. T0이 먼저 끝나고 T1이 이어진다 (T1은 처음 baseTree를 유지). */
function replanBefore(t1Impl, t1Over = {}) {
  const t0 = item({ id: 'T0', title: '선행 작업', testFiles: ['test/t0.test.js'], verify: 'true', allowProtected: [{ path: 'package.json', reason: 'test 스크립트 폴더 지정' }] });
  const t1 = item({ id: 'T1', title: '본 작업', testFiles: ['test/t1.test.js'], verify: 'true', ...t1Over });
  return setup(
    { 'package.json': PKG, 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [t1], notes: '' }],
      implement: [
        () => done({ needsReplan: true, replanReason: '선행 작업이 빠짐' }),
        impl((r) => (write(r, 'test/t0.test.js', T0_TEST), write(r, 'package.json', PKG_T0))),
        t1Impl,
        impl((r) => write(r, 'test/t1.test.js', T1_TEST)),
      ],
      replan: [{ reason: '선행 항목 T0 추가', items: [t0, t1], notes: '' }],
    },
  );
}

test('수정1차-1: 재계획으로 이어지는 항목 앞에 들어간 항목이 끝낸 변경(새 테스트·승인된 보호 파일)은 뒤 항목의 변경 검사가 되돌리지 않는다', async () => {
  const { runner, repo, t } = replanBefore(impl((r) => write(r, 'test/t1.test.js', T1_TEST)));
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review');
  const base = t.items[0].baseTree;
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  assert.equal(t.items.find((i) => i.id === 'T1').baseTree, base, '같은 id는 처음 baseTree 유지 (4③)');
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  assert.equal(read(repo, 'test/t0.test.js'), T0_TEST, 'T0의 새 테스트가 남음');
  assert.equal(read(repo, 'package.json'), PKG_T0, 'T0이 승인받아 고친 보호 파일이 남음');
  assert.equal(t.violations, undefined, 'T1 위반 기록 없음');
  const t1 = t.items.find((i) => i.id === 'T1');
  assert.equal(t1.failures, 0);
  assert.deepEqual(t1.testEvidence, [{ file: 'test/t1.test.js', how: '이 항목에서 추가·변경' }]);
});

test('수정1차-1: 이어지는 항목이 앞 항목의 결과를 허용 없이 건드리면 앞 항목이 끝낸 내용으로 되돌린다 (삭제하지 않음)', async () => {
  const { runner, repo, t } = replanBefore(
    impl((r) => (write(r, 'test/t1.test.js', T1_TEST), write(r, 'test/t0.test.js', 'weakened\n'), write(r, 'package.json', '{}\n'))),
  );
  await toRunning(runner, t);
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
  assert.equal(read(repo, 'test/t0.test.js'), T0_TEST, 'T0 완료 때 내용으로 복구');
  assert.equal(read(repo, 'package.json'), PKG_T0, 'T0이 승인받은 내용으로 복구 (T1은 허용 없음)');
  const t1 = t.items.find((i) => i.id === 'T1');
  assert.equal(t1.fails.implement, 1);
  assert.deepEqual(
    t.violations.map((v) => [v.item, v.list.map((x) => `${x.kind}:${x.file}`).sort().join(',')]),
    [['T1', 'protected:package.json,test-tamper:test/t0.test.js']],
  );
});

test('수정1차-1: 이어지는 항목이 앞 항목이 만든 테스트를 testFiles로 재사용하면 그 근거를 남긴다', async () => {
  const { runner, t } = replanBefore(impl(() => {}), { testFiles: ['test/t0.test.js'] });
  await toRunning(runner, t);
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
  assert.deepEqual(t.items.find((i) => i.id === 'T1').testEvidence, [{ file: 'test/t0.test.js', how: '기존 테스트 재사용 (앞선 항목 T0 완료 때 있던 파일)' }]);
});

test('수정1차-2: 디렉터리는 테스트 파일로 인정하지 않는다 (testFiles: [test] + node -e 단언은 완료되지 않음)', async () => {
  const { runner, t } = setup(
    { 'test/placeholder.txt': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ testFiles: ['test'], verify: `node -e "require('node:assert').equal(1, 1)"` })], notes: '' }],
      implement: [impl(() => {})],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review');
  assert.notEqual(t.items[0].stage, 'done');
  assert.match(t.replan.history[0].message, /test: 일반 파일이 아님 \(디렉터리 등\)/);
});

test('수정1차-3 (M1b-8): 시작 기준 보고를 만들지 못하면(파일 없음) 0건 기준으로 통과시키지 않고 막는다 (다시 시도로 다시 잼)', async () => {
  const pass = "import { test } from 'node:test';\ntest('a', () => {});\n";
  const it = item({ kind: 'chore', testFiles: ['test/new.test.mjs'], verify: 'node --test test/new.test.mjs' });
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [it], notes: '' }],
      implement: [impl((r) => write(r, 'test/new.test.mjs', pass))],
      replan: [{ reason: 'r', items: [it], notes: '' }],
    },
    nodeCfg({ testAll: 'node --test test/new.test.mjs', maxFailures: 1 }),
  );
  await toRunning(runner, t);
  assert.notEqual(t.items[0].stage, 'done');
  assert.match(t.items[0].baseline.error, /보고 파일이 없거나 해석할 수 없음 \(exit 1\)/);
  const [b] = events(t, (e) => e.type === 'baseline');
  assert.match(b.summary, /기준 보고 없음/);
  // M1b: 0건 기준으로 진행하지 않고 막는다 (구현 호출 없음). 다시 시도하면 다시 잰다
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockKind, 'baseline');
  assert.match(t.blockReason, /시작 기준을 잴 수 없음/);
  assert.equal(events(t, (e) => e.type === 'agent' && e.stage === 'implement').length, 0);
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(events(t, (e) => e.type === 'baseline').length, 2);
  assert.equal(t.blockKind, 'baseline');
});

test('수정1차-4: 실제 node --test — 같은 이름 케이스의 skip이 늘면 완료되지 않는다', async () => {
  const dup = (second) =>
    `import { test } from 'node:test';\ntest('duplicate', { skip: true }, () => {});\ntest('duplicate', { skip: ${second} }, () => {});\ntest('pass', () => {});\n`;
  const it = item({ kind: 'chore', testFiles: ['test/dup.test.js'], verify: 'node --test test/dup.test.js' });
  const { runner, t } = setup(
    { 'test/dup.test.js': dup(false) },
    {
      intent: [intentOut()],
      plan: [{ items: [it], notes: '' }],
      implement: [impl((r) => write(r, 'test/dup.test.js', dup(true)))],
      replan: [{ reason: 'r', items: [it], notes: '' }],
    },
    nodeCfg({ maxFailures: 1 }),
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review');
  assert.deepEqual(t.items[0].baseline.skipped, ['test/dup.test.js › duplicate']);
  assert.match(t.replan.history[0].message, /새 skip 1건: test\/dup\.test\.js › duplicate/);
});

test('수정1차-5: 검증 명령이 허용 없이 보호 파일을 바꾸면 되돌리고 실패로 처리한다 (성공 여부와 무관)', async () => {
  const pass = "import { test } from 'node:test';\ntest('a', () => {});\n";
  const verifyScript =
    "const { execSync } = require('node:child_process');\nexecSync('node --test test/new.test.mjs', { stdio: 'inherit' });\nrequire('node:fs').writeFileSync('package.json', '{\"scripts\":{\"test\":\"echo changed\"}}');\n";
  const orig = '{"scripts":{"test":"echo original"}}';
  const it = item({ testFiles: ['test/new.test.mjs'], verify: 'node verify.cjs' });
  const { runner, repo, t } = setup(
    { 'package.json': orig, 'test/new.test.mjs': pass, 'verify.cjs': verifyScript },
    {
      intent: [intentOut()],
      plan: [{ items: [it], notes: '' }],
      implement: [impl(() => {})],
      replan: [{ reason: 'r', items: [it], notes: '' }],
    },
    { testAll: 'node --test test/new.test.mjs', maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(read(repo, 'package.json'), orig, '검증 명령이 바꾼 보호 파일을 되돌림');
  assert.equal(t.phase, 'plan_review');
  assert.equal(t.items[0].fails.verify, 1);
  assert.match(t.replan.history[0].message, /검증 명령 뒤 규칙 위반:\n- package\.json/);
  assert.equal(t.violations[0].stage, 'verify');
});

test('수정1차-5: 시작 기준 실행이 바꾼 보호 파일도 되돌리고 기록한다', async () => {
  const { runner, repo, t } = setup(
    { 'Makefile': 'all:\n' },
    { intent: [intentOut()], plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }], implement: [impl((r) => write(r, 'add.js', ADD))] },
    { testAll: "printf 'x' >> Makefile; true" },
  );
  await toRunning(runner, t);
  assert.equal(read(repo, 'Makefile'), 'all:\n');
  assert.equal(t.violations[0].stage, 'baseline');
});

test('수정1차-6: 앱 데이터 폴더가 대상 저장소 안이어도 junit 보고는 저장소 밖에 쓴다', async () => {
  const repo = makeRepo({ 'test/old.test.js': OLD_TEST });
  const store = new Store(path.join(repo, 'data'));
  const agent = new FakeAgent({
    intent: [intentOut()],
    plan: [{ items: [item({ kind: 'chore', verify: 'node --test test/add.test.js' })], notes: '' }],
    implement: [impl((r) => (write(r, 'add.js', ADD), write(r, 'test/add.test.js', ADD_TEST)))],
  });
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'x', config: nodeCfg(), ...NODE_FIELDS });
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  const reps = events(t, (e) => e.report).map((e) => e.report);
  assert.ok(reps.length >= 3);
  for (const f of reps) {
    assert.ok(!fs.realpathSync(f).startsWith(`${repo}${path.sep}`), `${f}는 저장소 밖`);
    assert.ok(fs.existsSync(f));
  }
});

test('수정1차-7: 작은 잔액에서도 CLI에 넘기는 상한은 실제 남은 예산 이하다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const inner = new FakeAgent({ intent: [intentOut()], plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }] });
  const seen = [];
  const agent = {
    async run(call) {
      seen.push({ stage: call.stage, max: call.maxBudgetUsd, spent: call.task.costUsd });
      const r = await inner.run(call);
      return { ...r, costUsd: call.stage === 'intent' ? 0.00995 : 0.000001 };
    },
  };
  const runner = new Runner({ store: new Store(tmp('todo-data-')), agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'x', config: { maxTaskUsd: 0.01 } });
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  const plan = seen.find((s) => s.stage === 'plan');
  assert.ok(plan, JSON.stringify(t.events.slice(-3)));
  assert.ok(plan.max > 0 && plan.max <= 0.01 - plan.spent, `넘긴 상한 ${plan.max} ≤ 남은 ${0.01 - plan.spent}`);
});

// ───────────── 수정 2차 ─────────────

test('수정2차-1: 재계획으로 앞에 든 항목이 같은 파일을 고쳐 끝나도, 이어지는 항목이 남긴 우회 표시는 계속 위반이고 지운 뒤에야 완료된다', async () => {
  const lib = 'export const first = 1;\n';
  const t1 = item({ id: 'T1', title: '본 작업', kind: 'chore', testFiles: [], verify: 'true' });
  const t0 = item({ id: 'T0', title: '선행 작업', kind: 'chore', testFiles: [], verify: 'true' });
  const { runner, repo, t } = setup(
    { 'lib.js': lib },
    {
      intent: [intentOut()],
      plan: [{ items: [t1], notes: '' }],
      implement: [
        impl((r) => write(r, 'lib.js', `// eslint-disable\n${lib}`), { needsReplan: true, replanReason: '선행 작업이 빠짐' }),
        impl((r) => write(r, 'lib.js', `${read(r, 'lib.js')}export const second = 2;\n`)), // T0: 같은 파일의 다른 줄만
        // M2 수정 1차: 재계획 승인 때 격리 공간을 검증본 상태로 되돌리므로 T1의 첫 표시는 사라진다(미완료 패치에만 남음).
        // 이어지는 T1이 T0 완료 뒤 같은 파일에 다시 표시를 넣으면, 원래 시작 tree와 비교해 위반이다 (M1a 의미 유지).
        impl((r) => write(r, 'lib.js', `// eslint-disable\n${read(r, 'lib.js')}`)), // T1: 다시 표시 → 실패
        impl((r) => write(r, 'lib.js', read(r, 'lib.js').replace('// eslint-disable\n', ''))), // T1: 지움 → 완료
      ],
      replan: [{ reason: '선행 항목 T0 추가', items: [t0, t1], notes: '' }],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review');
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  const t1d = t.items.find((i) => i.id === 'T1');
  assert.equal(t1d.fails.implement, 1, 'T0 완료 뒤 다시 불린 T1은 남은 우회 표시로 한 번 실패');
  assert.match(t1d.history[0].message, /lib\.js:1 — 린트·테스트 우회 표시/);
  assert.equal(t.items.find((i) => i.id === 'T0').failures, 0);
  assert.equal(read(repo, 'lib.js'), `${lib}export const second = 2;\n`, 'T0의 변경은 남고 우회 표시만 지워짐');
  const cpT0 = t.checkpoints.find((c) => c.item === 'T0');
  assert.doesNotMatch(execSync(`git show ${cpT0.tree}:lib.js`, { cwd: repo, encoding: 'utf8' }), /eslint-disable/, 'M2: 버린 T1의 표시는 T0 검증본에 섞이지 않음');
  assert.ok(t.partials.some((p) => p.item === 'T1' && p.reason === 'replan'), 'M2: 버린 표시는 미완료 패치에 남음');
  assert.deepEqual(
    t.violations.map((v) => [v.item, v.list.map((x) => `${x.kind}:${x.file}`).join()]),
    [
      ['T1', 'suppression:lib.js'],
      ['T1', 'suppression:lib.js'],
    ],
  );
});

test('수정2차-2: 심볼릭 링크(저장소 밖·안을 가리키는 파일 링크, 저장소 밖 폴더 링크 아래 파일)는 testFiles 근거가 아니다', async () => {
  const ext = fs.realpathSync(tmp('todo-ext-'));
  fs.writeFileSync(path.join(ext, 'external.test.mjs'), "import { test } from 'node:test';\ntest('x', () => {});\n");
  const cases = [
    { file: 'test/t.test.mjs', make: (r) => (fs.mkdirSync(path.join(r, 'test')), fs.symlinkSync(path.join(ext, 'external.test.mjs'), path.join(r, 'test/t.test.mjs'))) },
    { file: 'test/external.test.mjs', make: (r) => fs.symlinkSync(ext, path.join(r, 'test')) },
    { file: 'test/link.test.mjs', make: (r) => (write(r, 'test/real.test.mjs', 'x\n'), fs.symlinkSync('real.test.mjs', path.join(r, 'test/link.test.mjs'))) },
  ];
  for (const c of cases) {
    const { runner, repo, t } = setup(
      { 'README.md': 'x\n' },
      {
        intent: [intentOut()],
        plan: [{ items: [item({ testFiles: [c.file], verify: `node -e "require('node:assert').equal(1,1)"` })], notes: '' }],
        implement: [impl(() => {})],
        replan: [{ reason: 'r', items: [item()], notes: '' }],
      },
      { maxFailures: 1 },
    );
    c.make(repo);
    await toRunning(runner, t);
    assert.notEqual(t.items[0].stage, 'done', c.file);
    assert.equal(t.phase, 'plan_review', c.file);
    assert.match(t.replan.history[0].message, new RegExp(`${c.file.replace(/\./g, '\\.')}: (심볼릭 링크|실제 위치가 저장소 밖)`), c.file);
  }
});

test('수정2차-4: 저장소 밖 보고 위치에 저장소 안 파일로 가는 링크를 미리 두어도 따라 쓰지 않는다 (실행마다 새 폴더)', async () => {
  const repo = makeRepo({ 'test/old.test.js': OLD_TEST });
  const store = new Store(path.join(repo, 'data'));
  const agent = new FakeAgent({
    intent: [intentOut()],
    plan: [{ items: [item({ kind: 'chore', verify: 'node --test test/add.test.js' })], notes: '' }],
    implement: [impl((r) => (write(r, 'add.js', ADD), write(r, 'test/add.test.js', ADD_TEST)))],
  });
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'x', config: nodeCfg(), ...NODE_FIELDS });
  // 1차의 예측 가능한 위치(os.tmpdir()/logpose-reports/<작업>/NNNN-T1-<단계>.junit.xml)에 링크를 깔아 둔다
  const trap = path.join(os.tmpdir(), 'logpose-reports', t.id);
  fs.mkdirSync(trap, { recursive: true });
  for (let n = 1; n <= 12; n++)
    for (const s of ['baseline', 'verify', 'reverify'])
      fs.symlinkSync(path.join(repo, 'inside.xml'), path.join(trap, `${String(n).padStart(4, '0')}-T1-${s}.junit.xml`));
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  assert.equal(fs.existsSync(path.join(repo, 'inside.xml')), false, '저장소 안 파일을 만들지 않음');
  const reps = events(t, (e) => e.report).map((e) => e.report);
  assert.ok(reps.length >= 3);
  assert.equal(new Set(reps.map((f) => path.dirname(f))).size, reps.length, '실행마다 다른 폴더');
  for (const f of reps) {
    const st = fs.lstatSync(f);
    assert.ok(st.isFile() && !st.isSymbolicLink(), `${f}는 일반 파일`);
    assert.ok(!fs.realpathSync(f).startsWith(`${repo}${path.sep}`), `${f}는 저장소 밖`);
  }
});

test('수정2차-4: 저장소 밖에 보고 폴더를 만들 수 없으면 사유를 돌려준다 (임시 폴더도 저장소 안인 경우)', () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const runner = new Runner({ store: new Store(tmp('todo-data-')), agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  fs.mkdirSync(path.join(repo, 'tmpin'));
  const prev = process.env.TMPDIR;
  process.env.TMPDIR = path.join(repo, 'tmpin');
  let r;
  try {
    r = runner.reportPath({ repo, id: 'x' }, path.join(repo, 'data', 'logs', '0001-T1-verify.log'));
  } finally {
    if (prev === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prev;
  }
  assert.equal(r.file, undefined);
  assert.match(r.error, /실행 보고를 대상 저장소 밖에 쓸 곳이 없음/);
});

// ───────────── 수정 3차 ─────────────

const EXISTING = "import { test } from 'node:test';\ntest('existing', () => {});\n";

test('수정3차: ./로 시작하는 testFiles도 저장소 상대 경로로 맞춰 기존 테스트 재사용·새 테스트 작성을 인정한다 (기본·node 판정)', async () => {
  for (const mode of ['', 'node']) {
    // 기존 테스트 재사용 (Sol 재현)
    // node 프로필(M1b)의 fix·feature는 케이스 참조로 판정하므로, 경로 표기 확인은 검증 명령으로 판정하는 chore로 한다
    const reuse = item({ kind: mode ? 'chore' : 'fix', testFiles: ['./test/existing.test.mjs'], verify: 'node --test ./test/existing.test.mjs' });
    const a = setup(
      { 'test/existing.test.mjs': EXISTING },
      { intent: [intentOut()], plan: [{ items: [reuse], notes: '' }], implement: [impl(() => {})] },
      { profile: mode, testAll: 'node --test', maxFailures: 1 },
    );
    await toRunning(a.runner, a.t);
    assert.equal(a.t.phase, 'accept_review', `${mode || '기본'} 재사용: ${JSON.stringify(a.t.items[0].history, null, 1)}`);
    assert.deepEqual(a.t.items[0].testEvidence, [{ file: 'test/existing.test.mjs', how: '기존 테스트 재사용 (항목 시작 때 있던 파일)' }]);
    // 이 항목에서 새로 만드는 테스트 (./ 표기로 허용된 파일을 고쳐도 테스트 변조가 아님)
    const fresh = item({ kind: mode ? 'chore' : 'feature', testFiles: ['./test/add.test.mjs'], verify: 'node --test ./test/add.test.mjs' });
    const b = setup(
      { 'test/existing.test.mjs': EXISTING },
      {
        intent: [intentOut()],
        plan: [{ items: [fresh], notes: '' }],
        implement: [impl((r) => (write(r, 'add.js', ADD), write(r, 'test/add.test.mjs', ADD_TEST)))],
      },
      { profile: mode, testAll: 'node --test', maxFailures: 1 },
    );
    await toRunning(b.runner, b.t);
    assert.equal(b.t.phase, 'accept_review', `${mode || '기본'} 새 테스트: ${JSON.stringify(b.t.events.slice(-3), null, 1)}`);
    assert.equal(b.t.violations, undefined);
    assert.deepEqual(b.t.items[0].testEvidence, [{ file: 'test/add.test.mjs', how: '이 항목에서 추가·변경' }]);
  }
});

test('수정3차: 예전에 저장된 계획 값(./ 표기)도 비교 때 맞추고, 링크·디렉터리 거절은 그대로', async () => {
  const { runner, repo, t } = setup(
    { 'test/existing.test.mjs': EXISTING },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ testFiles: ['./test'], verify: 'true' })], notes: '' }],
      implement: [impl(() => {})],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
    { maxFailures: 1 },
  );
  fs.symlinkSync('existing.test.mjs', path.join(repo, 'test/link.test.mjs'));
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  t.items[0].testFiles = ['./test', './test/link.test.mjs', './test//existing.test.mjs']; // 저장된 예전 값
  await runner.kick(t.id);
  const msg = t.replan.history[0].message;
  assert.match(msg, /test: 일반 파일이 아님/);
  assert.match(msg, /test\/link\.test\.mjs: 심볼릭 링크/);
  assert.doesNotMatch(msg, /existing\.test\.mjs/);
});

test('M1a-13: 작업 상한은 계획 같은 항목 밖 호출에도 적용된다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [{ items: [item({ kind: 'chore', testFiles: [] })], notes: '' }] },
    { maxTaskUsd: 0.01 },
  );
  await runner.kick(t.id);
  assert.equal(agent.calls[0].maxBudgetUsd, 0.01);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockedFrom, 'planning');
  assert.equal(agent.calls.length, 1, '계획 호출을 하지 않음');
});
