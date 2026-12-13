// M1b 수정 1차 (중재 1차 채택 1–9) 재현 시험. 실제 node --test·임시 git 저장소·가짜 에이전트로 돌린다.
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { configErrors } from '../src/checks.js';
import { Runner } from '../src/runner.js';
import { Store } from '../src/store.js';
import { caseCommand, classifyCases, classifyFailures, fileCommand, parseJUnit, resolveProbe, testFlags, withNodeReport } from '../src/testreport.js';
import { TEST_SANDBOX } from './support/boundary.js';

const templatesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'docs');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const HEAD = "import { describe, test, before, beforeEach } from 'node:test';\nimport assert from 'node:assert/strict';\n";

// ───────────── 단위: 실제 node --test ─────────────

const udir = fs.realpathSync(tmp('logpose-m1bf-'));
const put = (f, c) => {
  fs.mkdirSync(path.dirname(path.join(udir, f)), { recursive: true });
  fs.writeFileSync(path.join(udir, f), c);
};
function run(cmd) {
  const file = path.join(tmp('logpose-m1bf-r-'), 'r.junit.xml');
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const p = spawnSync('/bin/sh', ['-c', withNodeReport(cmd, file)], { cwd: udir, env, encoding: 'utf8' });
  let report = null;
  try {
    report = parseJUnit(fs.readFileSync(file, 'utf8'), udir);
  } catch {}
  return { report, code: p.status, tail: `${p.stdout}${p.stderr}` };
}
/** 앱과 같은 순서: 이름 패턴 실행 → 확인이 필요한 파일만 패턴 없이 다시 실행 */
function classify(cmd, targets) {
  const r = run(caseCommand(cmd, targets));
  let cases = classifyCases({ report: r.report, targets, exit: r.code, tail: r.tail, root: udir });
  for (const f of new Set(cases.filter((c) => c.ambiguous).map((c) => c.file))) {
    const p = run(fileCommand(cmd, [f]));
    cases = cases.map((c) => (c.ambiguous && c.file === f ? resolveProbe(c, p.report, udir) : c));
  }
  return Object.fromEntries(cases.map((c) => [c.name, c]));
}

test('수정1-1: before·beforeEach 훅의 단언 실패와 메시지에 ERR_ASSERTION이 든 TypeError는 실행 오류다. 본문의 단언 예외만 단언 실패 (실제 node --test)', () => {
  put('state', 'bad');
  put(
    'test/hook.test.js',
    `${HEAD}import { readFileSync } from 'node:fs';\nbefore(() => assert.equal(readFileSync('state', 'utf8'), 'ok'));\ntest('other', () => {});\n`,
  );
  put('test/each.test.js', `${HEAD}describe('s', () => {\n  beforeEach(() => assert.equal(1, 2));\n  test('x', () => {});\n});\n`);
  put(
    'test/body.test.js',
    `${HEAD}test('te', () => {\n  throw new TypeError('source produced ERR_ASSERTION unexpectedly');\n});\ntest('as', () => {\n  assert.equal(1, 2);\n});\ntest('ok false', () => {\n  assert.ok(false, 'AssertionError in message only');\n});\n`,
  );
  const r1 = classify('node --test', [{ file: 'test/hook.test.js', name: 'other' }]);
  assert.equal(r1.other.status, 'error', 'before 훅 실패는 본문이 실행되지 않은 실행 오류');
  assert.match(r1.other.why, /훅/);
  const r2 = classify('node --test', [{ file: 'test/each.test.js', name: 's > x' }]);
  assert.equal(r2['s > x'].status, 'error', 'beforeEach 훅의 단언도 본문 단언이 아님');
  const r3 = classify('node --test', [
    { file: 'test/body.test.js', name: 'te' },
    { file: 'test/body.test.js', name: 'as' },
    { file: 'test/body.test.js', name: 'ok false' },
  ]);
  assert.equal(r3.te.status, 'error', '메시지에 ERR_ASSERTION이 들어간 TypeError');
  assert.match(r3.te.why, /TypeError/);
  assert.equal(r3.as.status, 'fail');
  assert.equal(r3['ok false'].status, 'fail');
  assert.equal(r3.as.diag.line, 7);
  // 시작 기준의 전체 실행 분류도 같은 기준
  const full = run('node --test test/hook.test.js test/body.test.js');
  const by = Object.fromEntries(classifyFailures(full.report, udir, full.tail).map((c) => [c.name, c.status]));
  assert.deepEqual(by, { other: 'error', te: 'error', as: 'fail', 'ok false': 'fail' });
});

test('수정1-2: t.test()로 등록하는 동적 하위 테스트는 부모를 실행해 파일·전체 계층이 같은 케이스로 판정하고, 이웃 케이스는 세지 않는다 (실제 node --test)', () => {
  put(
    'test/dyn.test.js',
    `${HEAD}test('parent', async (t) => {\n  await t.test('child', () => {});\n  await t.test('other', () => assert.equal(1, 2));\n  await t.test('deep', async (t) => {\n    await t.test('leaf', () => assert.equal('a', 'b'));\n  });\n});\ntest('sib', () => assert.equal(1, 2));\ndescribe('s', () => {\n  test('x', () => {});\n  test('y', () => assert.equal(1, 2));\n});\n`,
  );
  const r = classify('node --test', [
    { file: 'test/dyn.test.js', name: 'parent > child' },
    { file: 'test/dyn.test.js', name: 'parent > deep > leaf' },
    { file: 'test/dyn.test.js', name: 'parent > nope' },
    { file: 'test/dyn.test.js', name: 's > x' },
  ]);
  assert.equal(r['parent > child'].status, 'pass', '동적 하위 케이스가 통과로 보고됨 (이웃 other의 실패는 세지 않음)');
  assert.equal(r['parent > deep > leaf'].status, 'fail', '두 단계 아래 동적 케이스의 단언 실패');
  assert.equal(r['parent > deep > leaf'].diag.line, 7);
  assert.equal(r['parent > nope'].status, 'none');
  assert.match(r['parent > nope'].why, /parent > child/);
  assert.equal(r['s > x'].status, 'pass', 'describe 아래 케이스는 이름 패턴 실행에서 바로 (이웃 y의 실패는 세지 않음)');
  // 동적 케이스만 지정한 파일도
  const only = classify('node --test', [{ file: 'test/dyn.test.js', name: 'parent > child' }]);
  assert.equal(only['parent > child'].status, 'pass');
});

test('수정1-3: 승인한 테스트 명령의 띄어 쓴 옵션 값(--import ./setup.mjs, -r ./x.cjs)을 케이스 실행과 확인 실행에 보존한다', () => {
  put('setup.mjs', 'globalThis.READY = 1;\n');
  put('setup.cjs', 'globalThis.READY_CJS = 1;\n');
  put('test/setup.test.mjs', `${HEAD}test('works', () => {\n  assert.equal(globalThis.READY, 1);\n  assert.equal(globalThis.READY_CJS, 1);\n});\n`);
  const cmd = 'node --test --import ./setup.mjs -r ./setup.cjs --test-concurrency 1 test/';
  assert.deepEqual(configErrors({ profile: 'node', testAll: cmd, lint: 'x' }), []);
  assert.deepEqual(testFlags(cmd), ['--import', './setup.mjs', '-r', './setup.cjs', '--test-concurrency', '1']);
  const c = caseCommand(cmd, [{ file: 'test/setup.test.mjs', name: 'works' }]);
  assert.equal(c, "node --test '--import' './setup.mjs' '-r' './setup.cjs' '--test-concurrency' '1' '--test-name-pattern=^works$' 'test/setup.test.mjs'");
  const r = classify(cmd, [{ file: 'test/setup.test.mjs', name: 'works' }]);
  assert.equal(r.works.status, 'pass', '승인한 옵션 값으로 실행됨 (예전: --import requires an argument, exit 9)');
  assert.equal(fileCommand(cmd, ['test/setup.test.mjs']), "node --test '--import' './setup.mjs' '-r' './setup.cjs' '--test-concurrency' '1' 'test/setup.test.mjs'");
  // 값이 빠진 옵션은 승인 단계에서 거절한다 (같은 기준을 오류 문구에 밝힌다)
  assert.match(configErrors({ profile: 'node', testAll: 'node --test --import', lint: 'x' }).join('\n'), /--import.*값이 없음/);
});

// ───────────── 흐름: 가짜 에이전트 ─────────────

function makeRepo(files) {
  const dir = tmp('todo-m1bf-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return fs.realpathSync(dir);
}
class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id, prompt: call.prompt, resume: call.resume });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = await (typeof next === 'function' ? next(call) : next);
    return { ok: true, output, sessionId: call.resume || `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}
/** 루트와 test/의 .js에서 `var `를 찾는 린트 (eslint unix 형식 + 해결법) */
const LINT = `const fs = require('node:fs');
let bad = 0;
const files = [...fs.readdirSync('.').filter((f) => f.endsWith('.js')), ...(fs.existsSync('test') ? fs.readdirSync('test').filter((f) => f.endsWith('.js')).map((f) => 'test/' + f) : [])];
for (const f of files) {
  fs.readFileSync(f, 'utf8').split('\\n').forEach((l, i) => {
    const c = l.indexOf('var ');
    if (c >= 0) {
      bad++;
      console.log(\`\${f}:\${i + 1}:\${c + 1}: Unexpected var, use let or const instead. [no-var]\`);
      console.log('  help: var 대신 const를 쓴다');
    }
  });
}
process.exit(bad ? 1 : 0);
`;
/** 승인한 자동 수정: 루트와 test/의 .js에서 `var `를 `const `로 */
const FIX = `const fs = require('node:fs');
const files = [...fs.readdirSync('.').filter((f) => f.endsWith('.js')), ...(fs.existsSync('test') ? fs.readdirSync('test').filter((f) => f.endsWith('.js')).map((f) => 'test/' + f) : [])];
for (const f of files) fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll('var ', 'const '));
`;
const CHECK = 'process.exit(0);\n';
const BASE = { 'lint.cjs': LINT, 'check.cjs': CHECK, 'README.md': 'x\n' };
const NODE = { profile: 'node', testAll: 'node --test', lint: 'node lint.cjs', testDir: 'test/' };
const SLUG_TEST = `${HEAD}describe('slugify', () => {
  test('lowercases and joins words', async () => {
    const m = await import('../slugify.js').catch(() => ({}));
    assert.equal(typeof m.slugify, 'function', 'slugify가 없음');
    assert.equal(m.slugify('Hello World'), 'hello-world');
  });
});
`;
const SLUG_TEST_VAR = SLUG_TEST.replace('const m =', 'var m =');
const SLUG_TEST_TRIVIAL = `${HEAD}describe('slugify', () => {\n  test('lowercases and joins words', () => {\n    assert.ok(true);\n  });\n});\n`;
const SLUG = "export function slugify(s) {\n  return s.toLowerCase().trim().replace(/\\s+/g, '-');\n}\n";
const SLUG_BUG = "export function slugify(s) {\n  return s.trim().replace(/\\s+/g, '-');\n}\n";
const CASE = { file: 'test/slugify.test.js', name: 'slugify > lowercases and joins words' };
const CASE_ID = 'test/slugify.test.js › slugify › lowercases and joins words';
/** state 파일이 ok인지 단언하는 다른 테스트 (cwd = 저장소 루트) */
const STATE_TEST = `${HEAD}import { readFileSync } from 'node:fs';\ntest('other', () => {\n  assert.equal(readFileSync('state', 'utf8'), 'ok');\n});\n`;
const KEEP_TEST = `${HEAD}test('keep', () => {});\n`;

function setup(files, script, config = {}, extra = {}) {
  const repo = makeRepo(files);
  const store = new Store(tmp('todo-data-'));
  const agent = new FakeAgent(script);
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'x', config: { ...NODE, ...config }, approveProfile: true, ...extra });
  return { ws: t.workspace.path, store, agent, runner, t };
}
const write = (dir, f, c) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), c);
};
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const intentOut = () => ({ restatement: 'x', reqs: [{ id: 'REQ-1', text: 'slugify' }], assumptions: [], questions: [] });
const item = (over = {}) => ({
  id: 'T1',
  title: 'slugify 구현',
  kind: 'feature',
  reqs: ['REQ-1'],
  acceptance: 'a',
  verify: '',
  tests: [],
  testFiles: [],
  testCases: [CASE],
  allowProtected: [],
  ...over,
});
const cfgItem = (over = {}) => item({ kind: 'config', title: '설정', testCases: [], verify: 'node check.cjs', ...over });
const done = (over = {}) => ({ summary: '함', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '', ...over });
const edit = (fn, over) => (call) => {
  fn(call.cwd, call);
  return done(over);
};
const fixed = (fn) => (call) => {
  fn(call.cwd, call);
  return { summary: '고침' };
};
async function toRunning(runner, t) {
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', JSON.stringify(t.pendingPlan?.errors || t.events.slice(-3)));
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.kick(t.id);
}
const events = (t, pred) => t.events.filter(pred);
const dump = (t) => JSON.stringify(t.events.slice(-8).map((e) => [e.type, e.stage, e.status, e.summary, (e.detail || '').slice(0, 300)]), null, 1);

test('수정1-1: 훅 실패로 본문이 실행되지 않은 케이스는 실패 재현으로 인정하지 않는다 (fix 흐름)', async () => {
  const HOOK = `${HEAD}import { readFileSync } from 'node:fs';\nbefore(() => assert.equal(readFileSync('state', 'utf8'), 'ok'));\ntest('other', () => {});\n`;
  const { runner, t, agent } = setup(
    { ...BASE, state: 'bad', 'test/hook.test.js': HOOK },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix', testCases: [{ file: 'test/hook.test.js', name: 'other' }] })], notes: '' }],
      prepare: [edit(() => {})],
      implement: [edit((r) => write(r, 'state', 'ok'))],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.notEqual(t.phase, 'accept_review', dump(t));
  assert.equal(agent.calls.filter((c) => c.stage === 'implement').length, 0, '재현되지 않았으니 구현하지 않음');
  const [first] = events(t, (e) => e.type === 'cases' && e.stage === 'red');
  assert.equal(first.cases[0].status, 'error');
  assert.equal(t.items[0].red, undefined);
});

test('수정1-4: 승인한 기존 실패 예외는 그 케이스가 해당 항목 시작 때도 실패한 경우만 적용한다 — 고쳐진 뒤 린트 자동 수정으로 재발하면 프로젝트 재검증이 막는다', async () => {
  // fix.cjs: T2 표시가 있으면 state를 bad로 되돌린다 (린트 자동 수정이 만든 회귀)
  const LINTFIX = "const fs = require('node:fs');\nif (fs.existsSync('t2.marker')) fs.writeFileSync('state', 'bad');\n";
  const { runner, t } = setup(
    { ...BASE, 'fix.cjs': LINTFIX, state: 'bad', 'test/other.test.js': STATE_TEST, 'test/keep.test.js': KEEP_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [cfgItem({ id: 'T1' }), cfgItem({ id: 'T2', title: '두 번째' })], notes: '' }],
      implement: [edit((r) => write(r, 'state', 'ok')), edit((r) => write(r, 't2.marker', '1'))],
      replan: [{ reason: 'r', items: [cfgItem({ id: 'T2', title: '두 번째' })], notes: '' }],
    },
    { lintFix: 'node fix.cjs', maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.blockKind, 'prefail', dump(t));
  runner.act(t.id, 'prefail-waive', { text: '나중에 고침' });
  await runner.kick(t.id);
  assert.equal(t.items[0].stage, 'done', dump(t));
  assert.equal(t.items[1].baseline.failedCases.length, 0, 'T2 시작 때 other는 통과');
  assert.notEqual(t.phase, 'accept_review', '고쳐진 케이스의 재발을 예전 예외로 통과시키지 않음');
  assert.notEqual(t.items[1].stage, 'done');
  const full = events(t, (e) => e.type === 'gate' && e.item === 'T2' && e.stage === 'reverify' && e.cmd === 'node --test');
  assert.equal(full.at(-1).status, 'fail', dump(t));
  assert.match(t.replan.history.at(-1).message, /test\/other\.test\.js › other/);
});

test('수정1-5: 같은 id로 재계획하면 이어받은 시작 기준의 실패를 새 항목 기준으로 다시 분류한다 — 이전 fix 대상이 config에서 기존 실패가 되면 구현 전에 막는다', async () => {
  const SLUG_TEST_STATIC_OK = SLUG_TEST;
  const { runner, t, agent } = setup(
    { ...BASE, 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST_STATIC_OK },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix' })], notes: '' }],
      implement: [done({ needsReplan: true, replanReason: '설정부터' }), edit((r) => write(r, 'slugify.js', SLUG))],
      replan: [{ reason: '설정 항목으로', items: [cfgItem({ id: 'T1' })], notes: '' }],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.items[0].red.source, 'start', '처음 계획: slugify 케이스는 대상 (실패 재현 후보)');
  assert.equal(t.phase, 'plan_review', dump(t));
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.kick(t.id);
  assert.equal(t.phase, 'blocked', dump(t));
  assert.equal(t.blockKind, 'prefail');
  assert.match(t.blockReason, new RegExp(CASE_ID.replace(/[.›]/g, '.')));
  assert.equal(agent.calls.filter((c) => c.stage === 'implement').length, 1, '새 항목의 구현 호출 전에 막음');
});

test('수정1-6: 프로젝트 재검증(전체 테스트)에서만 드러난 실패의 케이스 분류·위치·규칙을 실패 기록·이벤트·다음 구현 프롬프트에 전달한다', async () => {
  const { runner, t, agent } = setup(
    { ...BASE, state: 'ok', 'test/other.test.js': STATE_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [cfgItem()], notes: '' }],
      implement: [edit((r) => write(r, 'state', 'bad')), edit((r) => write(r, 'state', 'ok'))],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  const h = t.items[0].history.find((x) => x.stage === 'reverify');
  assert.ok(h, '프로젝트 재검증 실패 기록');
  const c = h.cases?.find((x) => x.id === 'test/other.test.js › other');
  assert.ok(c, JSON.stringify(h));
  assert.equal(c.status, 'fail');
  assert.equal(c.diag.line, 5);
  assert.equal(c.diag.rule, 'ERR_ASSERTION');
  const ev = events(t, (e) => e.type === 'gate' && e.stage === 'reverify' && e.cmd === 'node --test' && e.status === 'fail')[0];
  assert.ok(ev.failedCases?.some((x) => x.id === 'test/other.test.js › other' && x.diag?.line === 5), '화면 이벤트에도 케이스 분류');
  const second = agent.calls.filter((x) => x.stage === 'implement')[1];
  assert.match(second.prompt, /test\/other\.test\.js › other — 단언 실패/);
  assert.match(second.prompt, /test\/other\.test\.js:5:\d+ · ERR_ASSERTION/);
});

test('수정1-8a: 준비한 테스트를 승인한 린트 자동 수정이 고치면 실패 재현을 다시 확인한 뒤 잠근다 (되돌림·반복 구현 없음)', async () => {
  const { runner, t, ws, agent } = setup(
    { ...BASE, 'fix.cjs': FIX },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      prepare: [edit((r) => write(r, 'test/slugify.test.js', SLUG_TEST_VAR))],
      implement: [edit((r) => write(r, 'slugify.js', SLUG))],
    },
    { lintFix: 'node fix.cjs' },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.deepEqual(agent.calls.map((c) => c.stage), ['intent', 'plan', 'prepare', 'implement']);
  assert.equal(t.violations, undefined, '잠긴 테스트 되돌림 없음');
  assert.equal(read(ws, 'test/slugify.test.js'), SLUG_TEST, '자동 수정된 테스트가 남음');
  const reds = events(t, (e) => e.type === 'cases' && e.stage === 'red');
  assert.ok(reds.length >= 2, '자동 수정 뒤 실패 재현을 다시 확인');
  assert.equal(reds.at(-1).status, 'ok');
  assert.match(reds.at(-1).summary, /린트 자동 수정/);
  assert.equal(t.items[0].evidence.type, 'fail-to-pass');
});

test('수정1-8b: 잠금 뒤 린트가 잠긴 테스트를 가리키면 린트 수정 호출이 고칠 수 있고, 구현을 뺀 코드에서 실패 재현을 다시 확인해 다시 잠근다', async () => {
  const { runner, t, ws, agent } = setup(
    { ...BASE },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      prepare: [edit((r) => write(r, 'test/slugify.test.js', SLUG_TEST_VAR))],
      implement: [edit((r) => write(r, 'slugify.js', SLUG))],
      'lint-fix': [fixed((r) => write(r, 'test/slugify.test.js', SLUG_TEST))],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.deepEqual(agent.calls.map((c) => c.stage), ['intent', 'plan', 'prepare', 'implement', 'lint-fix']);
  const lf = agent.calls.find((c) => c.stage === 'lint-fix');
  assert.match(lf.prompt, /test\/slugify\.test\.js:5:\d+ · no-var/);
  assert.match(lf.prompt, /잠긴 테스트/, '잠긴 테스트를 고칠 수 있는 조건을 알린다');
  assert.equal(t.violations, undefined);
  assert.equal(read(ws, 'test/slugify.test.js'), SLUG_TEST);
  assert.equal(read(ws, 'slugify.js'), SLUG, '다시 확인한 뒤 구현을 되살림');
  const re = events(t, (e) => e.type === 'cases' && e.stage === 'red').at(-1);
  assert.equal(re.status, 'ok');
  assert.match(re.summary, /구현 제외/);
  assert.equal(re.cases[0].status, 'fail', '구현을 뺀 코드에서 단언 실패');
  assert.equal(t.items[0].evidence.red[0].status, 'fail');
  assert.equal(t.items[0].evidence.green[0].status, 'pass');
});

test('수정1-8c: 린트 수정이 잠긴 테스트를 구현 없이도 통과하게 바꾸면 실패 재현으로 기록하지 않고 되돌린다', async () => {
  const { runner, t, ws } = setup(
    { ...BASE },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      prepare: [edit((r) => write(r, 'test/slugify.test.js', SLUG_TEST_VAR))],
      implement: [edit((r) => write(r, 'slugify.js', SLUG))],
      'lint-fix': [fixed((r) => write(r, 'test/slugify.test.js', SLUG_TEST_TRIVIAL))],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.notEqual(t.phase, 'accept_review', dump(t));
  assert.equal(read(ws, 'test/slugify.test.js'), SLUG_TEST_VAR, '잠긴 내용으로 되돌림');
  assert.ok(t.violations.some((v) => v.list.some((x) => x.kind === 'test-locked')));
  const re = events(t, (e) => e.type === 'cases' && e.stage === 'red').at(-1);
  assert.equal(re.status, 'fail');
  assert.equal(re.cases[0].status, 'pass', '구현을 뺀 코드에서도 통과 → 실패 재현 아님');
  assert.equal(t.items[0].red.cases[0].status, 'fail', '기록한 실패 재현은 그대로');
});

test('수정1-9: 이미 충족(satisfied) 항목이 린트에서 실패하면 구현으로 가지 않고 기존 결과를 다시 확인한다', async () => {
  const SAT_TEST = `${HEAD}import { slugify } from '../slugify.js';\ndescribe('slugify', () => {\n  test('lowercases and joins words', () => assert.equal(slugify('Hello World'), 'hello-world'));\n});\n`;
  const { runner, t, agent } = setup(
    { ...BASE, 'slugify.js': SLUG, 'util.js': 'var x = 1;\nexport default x;\n', 'test/slugify.test.js': SAT_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'satisfied' })], notes: '' }],
      'lint-fix': [fixed(() => {}), fixed(() => {}), fixed(() => {}), fixed(() => {})],
      replan: [{ reason: 'r', items: [item({ kind: 'satisfied' })], notes: '' }],
    },
    { maxFailures: 2 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review', dump(t));
  assert.equal(agent.calls.filter((c) => c.stage === 'implement').length, 0, '구현 호출 없음');
  const fails = events(t, (e) => e.type === 'fail' && e.item === 'T1');
  assert.equal(fails.length, 2);
  assert.match(fails[0].summary, /→ 실패 재현/);
  assert.equal(events(t, (e) => e.type === 'cases' && e.stage === 'red').length, 2, '기존 결과를 다시 확인함');
});

// ───────────── 수정 2차 (중재 2차 차단 1–3) ─────────────

const SLUG_TEST_VAR_START = SLUG_TEST_VAR; // 시작 코드(SLUG_BUG)에서 단언 실패, `var` 때문에 린트 실패

test('수정2-1: 잠긴 테스트 재확인 전후로 격리 공간 index를 그대로 둔다 — git diff --check를 쓰는 린트가 구현의 공백 오류를 계속 막는다', async () => {
  const SLUG_WS = "export function slugify(s) {   \n  return s.toLowerCase().trim().replace(/\\s+/g, '-');\n}\n";
  const { runner, t, ws } = setup(
    { ...BASE, 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST_VAR_START },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix' })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG_WS))],
      'lint-fix': [fixed((r) => write(r, 'test/slugify.test.js', SLUG_TEST)), fixed(() => {}), fixed(() => {})],
      replan: [{ reason: 'r', items: [item({ kind: 'fix' })], notes: '' }],
    },
    { lint: 'node lint.cjs && git diff --check', maxFailures: 1 },
  );
  const idx = () => spawnSync('git', ['ls-files', '-s'], { cwd: ws, encoding: 'utf8' }).stdout;
  const before = idx();
  await toRunning(runner, t);
  assert.notEqual(t.phase, 'accept_review', dump(t));
  const re = events(t, (e) => e.type === 'cases' && e.stage === 'red').at(-1);
  assert.equal(re.status, 'ok', '잠긴 테스트 재확인은 성공');
  assert.match(re.summary, /구현 제외/);
  assert.equal(idx(), before, '격리 공간 index가 그대로 (구현·테스트를 스테이징하지 않음)');
  assert.equal(spawnSync('git', ['diff', '--check'], { cwd: ws }).status, 2, '공백 오류는 여전히 작업 트리 변경으로 보임');
  assert.equal(spawnSync('git', ['diff', '--cached', '--check'], { cwd: ws }).status, 0);
  const lints = events(t, (e) => e.type === 'gate' && e.stage === 'lint' && e.cmd === 'node lint.cjs && git diff --check');
  assert.equal(lints.at(-1).status, 'fail', '재확인 뒤에도 린트가 공백 오류로 실패');
  assert.match(lints.at(-1).detail, /trailing whitespace/);
  assert.equal(read(ws, 'slugify.js'), SLUG_WS, '구현 내용은 그대로');
});

test('수정2-2: 같은 린트 수정이 승인된 보조 테스트 파일을 함께 바꾸면 케이스 파일과 함께 구현 제외 코드에서 재확인한다', async () => {
  const SAMPLES = "export const sample = 'Hello World';\n";
  const SAMPLES2 = "export const example = 'Hello World';\n";
  const T = (name, kw) => `${HEAD}import { ${name} } from './samples.mjs';\ndescribe('slugify', () => {\n  test('lowercases and joins words', async () => {\n    ${kw} m = await import('../slugify.js');\n    assert.equal(m.slugify(${name}), 'hello-world');\n  });\n});\n`;
  const { runner, t, ws, agent } = setup(
    { ...BASE, 'slugify.js': SLUG_BUG, 'test/samples.mjs': SAMPLES, 'test/slugify.test.js': T('sample', 'var') },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix', tests: ['test/samples.mjs'] })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG))],
      'lint-fix': [fixed((r) => (write(r, 'test/samples.mjs', SAMPLES2), write(r, 'test/slugify.test.js', T('example', 'const'))))],
      replan: [{ reason: 'r', items: [item({ kind: 'fix' })], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.deepEqual(agent.calls.map((c) => c.stage), ['intent', 'plan', 'implement', 'lint-fix']);
  const re = events(t, (e) => e.type === 'cases' && e.stage === 'red').at(-1);
  assert.equal(re.status, 'ok');
  assert.equal(re.cases[0].status, 'fail', '보조 파일까지 얹은 구현 제외 코드에서 단언 실패');
  assert.equal(read(ws, 'test/samples.mjs'), SAMPLES2);
  assert.equal(read(ws, 'test/slugify.test.js'), T('example', 'const'));
  assert.equal(read(ws, 'slugify.js'), SLUG, '구현은 재확인에서 빠졌다가 되살아남');
  assert.equal(t.violations, undefined);
  assert.equal(t.items[0].stage, 'done');
});

test('수정2-3: 보호 파일인 잠긴 테스트를 허용 없이 린트 수정하면 보호 검사가 되돌리고, 잠금 기준은 그 변경으로 갱신하지 않는다', async () => {
  const ORIG = SLUG_TEST_VAR_START;
  const { runner, t, ws } = setup(
    { ...BASE, 'slugify.js': SLUG_BUG, 'test/setupTests.js': ORIG },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix', testCases: [{ file: 'test/setupTests.js', name: CASE.name }] })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG))],
      'lint-fix': [fixed((r) => write(r, 'test/setupTests.js', SLUG_TEST))],
      replan: [{ reason: 'r', items: [item({ kind: 'fix' })], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review', dump(t));
  assert.equal(read(ws, 'test/setupTests.js'), ORIG, '보호 파일 변경은 실제로 되돌려짐');
  const kinds = t.violations.flatMap((v) => v.list.map((x) => `${x.kind}:${x.file}`));
  assert.ok(kinds.includes('protected:test/setupTests.js'), JSON.stringify(kinds));
  assert.equal(t.items[0].red.relocked, undefined, '보호 검사를 통과하지 못한 변경으로 잠금을 갱신하지 않음');
  assert.equal(events(t, (e) => e.type === 'cases' && e.stage === 'red' && /구현 제외/.test(e.summary)).length, 0);
});

// ───────────── 수정 3차 (중재 3차 차단 1–3) ─────────────

const lsIndex = (ws) => spawnSync('git', ['ls-files', '-s'], { cwd: ws, encoding: 'utf8' }).stdout;
const SUPPRESSED = SLUG_TEST.replace('    const m =', '    // eslint-disable-next-line no-var\n    const m =');

test('수정3-1a: 린트 수정 호출이 잠긴 테스트에 우회 주석을 넣으면 다시 잠그지 않고 잠근 내용으로 되돌려, 다음 린트 수정이 정상으로 고친다', async () => {
  const { runner, t, ws, agent } = setup(
    { ...BASE },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      prepare: [edit((r) => write(r, 'test/slugify.test.js', SLUG_TEST_VAR))],
      implement: [edit((r) => write(r, 'slugify.js', SLUG)), edit(() => {})],
      'lint-fix': [fixed((r) => write(r, 'test/slugify.test.js', SUPPRESSED)), fixed((r) => write(r, 'test/slugify.test.js', SLUG_TEST))],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(read(ws, 'test/slugify.test.js'), SLUG_TEST, '우회 주석 없이 정상 수정된 테스트');
  assert.equal(agent.calls.filter((c) => c.stage === 'lint-fix').length, 2);
  const kinds = t.violations.flatMap((v) => v.list.map((x) => x.kind));
  assert.ok(kinds.includes('suppression'), '우회 표시 위반 기록');
  assert.ok(kinds.includes('test-locked'), '잠긴 파일을 잠근 내용으로 되돌린 기록');
  assert.equal(t.items[0].red.relocked.length, 1, '정상 수정으로만 한 번 다시 잠금');
  assert.equal(events(t, (e) => e.type === 'cases' && e.stage === 'red' && /구현 제외/.test(e.summary)).length, 1, '위반이 남은 변경은 재확인하지 않음');
});

test('수정3-1b: 승인한 린트 자동 수정이 잠긴 테스트에 우회 주석을 넣어도 다시 잠그지 않고, 다음 자동 수정의 정상 결과로 다시 잠근다', async () => {
  // 첫 실행만 우회 주석을 넣는 자동 수정기 (fixcount 표시 파일)
  const FIX_ONCE = `const fs = require('node:fs');
const f = 'test/slugify.test.js';
const first = !fs.existsSync('fixcount');
fs.writeFileSync('fixcount', '1');
fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('    var m =', first ? '    // eslint-disable-next-line no-var\\n    const m =' : '    const m ='));
`;
  const { runner, t, ws } = setup(
    { ...BASE, 'fix.cjs': FIX_ONCE, 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST_VAR },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix' })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG)), edit(() => {})],
    },
    { lintFix: 'node fix.cjs' },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(read(ws, 'test/slugify.test.js'), SLUG_TEST);
  const kinds = t.violations.flatMap((v) => v.list.map((x) => x.kind));
  assert.ok(kinds.includes('suppression') && kinds.includes('test-locked'), JSON.stringify(kinds));
  assert.equal(t.items[0].red.relocked.length, 1);
});

test('수정3-2: 잠긴 테스트 재확인 중 일반 중단(abort)하면 재확인이 바꾼 파일을 되돌린 뒤 미완료 패치를 남긴다 (구현 변경은 패치에 남음, index 그대로)', async () => {
  // 린트 수정한 테스트: 구현 전 코드로 돌면 상태 파일을 바꾸고 오래 기다린다 (재확인 중 중단할 틈)
  const PROBE_TEST = `${HEAD}import { writeFileSync } from 'node:fs';
describe('slugify', () => {
  test('lowercases and joins words', async () => {
    const m = await import('../slugify.js');
    if (m.slugify('Hello World') !== 'hello-world') {
      writeFileSync('test-state.txt', 'during-probe');
      await new Promise((r) => setTimeout(r, 20000));
    }
    assert.equal(m.slugify('Hello World'), 'hello-world');
  });
});
`;
  const { runner, t, ws } = setup(
    { ...BASE, 'test-state.txt': 'original', 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST_VAR },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix' })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG))],
      'lint-fix': [fixed((r) => write(r, 'test/slugify.test.js', PROBE_TEST))],
    },
  );
  const idx = lsIndex(ws);
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  const running = runner.kick(t.id);
  const t0 = Date.now();
  while (!(fs.existsSync(path.join(ws, 'test-state.txt')) && read(ws, 'test-state.txt') === 'during-probe')) {
    assert.ok(Date.now() - t0 < 30000, `재확인이 시작되지 않음: ${dump(t)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(read(ws, 'slugify.js'), SLUG_BUG, '재확인 중에는 구현을 뺀 코드');
  runner.act(t.id, 'abort');
  await running;
  await runner.settled(t.id);
  assert.equal(t.phase, 'aborted', dump(t));
  assert.equal(read(ws, 'test-state.txt'), 'original', '재확인이 바꾼 파일을 되돌림');
  assert.equal(read(ws, 'slugify.js'), SLUG, '구현을 되살림');
  assert.equal(read(ws, 'test/slugify.test.js'), PROBE_TEST);
  assert.equal(lsIndex(ws), idx, '격리 공간 index 그대로');
  const p = t.partials.at(-1);
  assert.equal(p.reason, 'abort');
  const files = p.files.map((f) => f.path);
  assert.ok(files.includes('slugify.js'), `구현 변경은 미완료 패치에: ${files}`);
  assert.ok(!files.includes('test-state.txt'), `재확인용 임시 변경은 패치에 없음: ${files}`);
  const patch = fs.readFileSync(runner.patchFile(t, 'partial', p.n), 'utf8');
  assert.doesNotMatch(patch, /^diff --git a\/test-state\.txt/m, '패치에 재확인용 임시 변경 없음');
  assert.match(patch, /\+  return s\.toLowerCase\(\)/, '패치에 원래 구현 변경');
});

test('수정3-3: 구현이 파일↔디렉터리를 바꿔도(config ↔ config/default.cjs) 잠긴 테스트 재확인이 작업 트리를 왕복하고 index를 보존해 수락 대기까지 간다', async () => {
  for (const [start, after] of [
    [{ config: 'x\n' }, (r) => (fs.rmSync(path.join(r, 'config')), write(r, 'config/default.cjs', 'module.exports = 1;\n'))],
    [{ 'config/default.cjs': 'module.exports = 1;\n' }, (r) => (fs.rmSync(path.join(r, 'config'), { recursive: true }), write(r, 'config', 'x\n'))],
  ]) {
    const { runner, t, ws } = setup(
      { ...BASE, ...start, 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST_VAR },
      {
        intent: [intentOut()],
        plan: [{ items: [item({ kind: 'fix' })], notes: '' }],
        implement: [edit((r) => (write(r, 'slugify.js', SLUG), after(r)))],
        'lint-fix': [fixed((r) => write(r, 'test/slugify.test.js', SLUG_TEST))],
      },
    );
    const idx = lsIndex(ws);
    await toRunning(runner, t);
    const dir = 'config' in start ? 'config/default.cjs' : 'config';
    assert.equal(t.phase, 'accept_review', `${dir}: ${dump(t)}`);
    assert.equal(events(t, (e) => e.type === 'cases' && e.stage === 'red' && /구현 제외/.test(e.summary)).at(-1).status, 'ok');
    assert.ok(fs.statSync(path.join(ws, dir)).isFile(), `${dir}가 구현대로 남음`);
    assert.equal(read(ws, 'slugify.js'), SLUG);
    assert.equal(lsIndex(ws), idx, '격리 공간 index 그대로');
  }
});

// ───────────── 수정 4차 (중재 4차 차단 1–2) ─────────────

const SAMPLES_T = (name, kw) => `${HEAD}import { ${name} } from './samples.mjs';\ndescribe('slugify', () => {\n  test('lowercases and joins words', async () => {\n    ${kw} m = await import('../slugify.js');\n    assert.equal(m.slugify(${name}), 'hello-world');\n  });\n});\n`;

test('수정4-1: 린트 수정이 함께 바꾼 승인 보조 파일에 위반이 남아 거절하면 케이스와 보조 파일을 함께 원복해, 다음 린트 수정이 일관되게 다시 고친다', async () => {
  const SAMPLES = "export const sample = 'Hello World';\n";
  const SAMPLES_BAD = "// eslint-disable-next-line no-unused-vars\nexport const example = 'Hello World';\n";
  const SAMPLES_OK = "export const example = 'Hello World';\n";
  const { runner, t, ws, agent } = setup(
    { ...BASE, 'slugify.js': SLUG_BUG, 'test/samples.mjs': SAMPLES, 'test/slugify.test.js': SAMPLES_T('sample', 'var') },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix', tests: ['test/samples.mjs'] })], notes: '' }],
      implement: [
        edit((r) => write(r, 'slugify.js', SLUG)),
        // 지적된 우회 주석을 지우는 구현 호출 (남아 있으면)
        edit((r) => write(r, 'test/samples.mjs', read(r, 'test/samples.mjs').replace('// eslint-disable-next-line no-unused-vars\n', ''))),
      ],
      'lint-fix': [
        fixed((r) => (write(r, 'test/samples.mjs', SAMPLES_BAD), write(r, 'test/slugify.test.js', SAMPLES_T('example', 'const')))),
        fixed((r) => (write(r, 'test/samples.mjs', SAMPLES_OK), write(r, 'test/slugify.test.js', SAMPLES_T('example', 'const')))),
      ],
      replan: [{ reason: 'r', items: [item({ kind: 'fix' })], notes: '' }],
    },
    { maxFailures: 2 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.deepEqual(agent.calls.map((c) => c.stage), ['intent', 'plan', 'implement', 'lint-fix', 'implement', 'lint-fix']);
  const kinds = t.violations.flatMap((v) => v.list.map((x) => `${x.kind}:${x.file}`));
  assert.ok(kinds.includes('suppression:test/samples.mjs'), JSON.stringify(kinds));
  assert.ok(kinds.includes('test-locked:test/slugify.test.js'), JSON.stringify(kinds));
  assert.equal(read(ws, 'test/samples.mjs'), SAMPLES_OK);
  assert.equal(read(ws, 'test/slugify.test.js'), SAMPLES_T('example', 'const'));
  assert.equal(read(ws, 'slugify.js'), SLUG);
  assert.equal(t.items[0].red.relocked.length, 1);
});

test('수정4-2: 잠긴 테스트 재확인이 파일↔디렉터리를 왕복할 때 전환에 걸리는 무시된 로컬 파일(config/local.env)을 보존했다가 되살린다', async () => {
  const { runner, t, ws } = setup(
    { ...BASE, '.gitignore': 'config/local.env\n', config: 'x\n', 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST_VAR },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix' })], notes: '' }],
      implement: [
        edit((r) => {
          write(r, 'slugify.js', SLUG);
          fs.rmSync(path.join(r, 'config'));
          write(r, 'config/default.cjs', 'module.exports = 1;\n');
          write(r, 'config/local.env', 'SECRET=local\n');
        }),
      ],
      'lint-fix': [fixed((r) => write(r, 'test/slugify.test.js', SLUG_TEST))],
    },
  );
  const idx = lsIndex(ws);
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(events(t, (e) => e.type === 'cases' && e.stage === 'red' && /구현 제외/.test(e.summary)).at(-1).status, 'ok');
  assert.equal(read(ws, 'config/local.env'), 'SECRET=local\n', '무시된 로컬 파일 보존');
  assert.equal(read(ws, 'config/default.cjs'), 'module.exports = 1;\n');
  assert.equal(lsIndex(ws), idx);
});

test('수정4-3: 거절 원복이 파일↔디렉터리 전환을 요구하고 무시된 로컬 파일이 걸리면 전환하지 않고 사유와 함께 막는다', async () => {
  const FIX_BAD = "// eslint-disable-next-line\nexport default [];\n";
  const { runner, t, ws } = setup(
    {
      ...BASE,
      '.gitignore': 'test/fixtures/local.json\n',
      'test/fixtures': 'old\n',
      'slugify.js': SLUG_BUG,
      'test/slugify.test.js': SLUG_TEST_VAR,
    },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix', tests: ['test/fixtures', 'test/fixtures/**'] })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG))],
      'lint-fix': [
        fixed((r) => {
          fs.rmSync(path.join(r, 'test/fixtures'));
          write(r, 'test/fixtures/index.mjs', FIX_BAD);
          write(r, 'test/fixtures/local.json', '{"mine":1}\n');
          write(r, 'test/slugify.test.js', SLUG_TEST);
        }),
      ],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked', dump(t));
  assert.match(t.blockReason, /무시된 로컬 파일/);
  assert.match(t.blockReason, /test\/fixtures\/local\.json/);
  assert.equal(read(ws, 'test/fixtures/local.json'), '{"mine":1}\n', '무시된 로컬 파일 그대로');
});

// ───────────── 메인 수정 (중재 5차 차단 1–2) ─────────────

test('메인1: 보호 검사가 같은 린트 수정의 케이스 변경을 되돌리면, 함께 바꾼 승인 보조 파일도 호출 전 내용으로 되돌려 검증이 import 오류로 깨지지 않는다', async () => {
  const SAMPLES = "export const sample = 'Hello World';\n";
  const SAMPLES_EX = "export const example = 'Hello World';\n";
  const CASE_P = { file: 'test/setupTests.js', name: CASE.name };
  const { runner, t, ws, agent } = setup(
    { ...BASE, 'slugify.js': SLUG_BUG, 'test/samples.mjs': SAMPLES, 'test/setupTests.js': SAMPLES_T('sample', 'var') },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix', testCases: [CASE_P], tests: ['test/samples.mjs'] })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG)), edit(() => {}), edit(() => {})],
      'lint-fix': [
        fixed((r) => (write(r, 'test/samples.mjs', SAMPLES_EX), write(r, 'test/setupTests.js', SAMPLES_T('example', 'const')))),
        fixed(() => {}),
        fixed(() => {}),
      ],
      replan: [{ reason: 'r', items: [item({ kind: 'fix' })], notes: '' }],
    },
    { maxFailures: 2, maxLintFixes: 1 },
  );
  await toRunning(runner, t);
  const kinds = t.violations.flatMap((v) => v.list.map((x) => `${x.kind}:${x.file}`));
  assert.ok(kinds.includes('protected:test/setupTests.js'), JSON.stringify(kinds));
  assert.equal(read(ws, 'test/setupTests.js'), SAMPLES_T('sample', 'var'), '보호 파일 변경은 되돌려짐');
  assert.equal(read(ws, 'test/samples.mjs'), SAMPLES, '같은 호출이 바꾼 보조 파일도 호출 전 내용');
  const verifies = events(t, (e) => e.stage === 'verify' && e.status === 'fail');
  assert.ok(!verifies.some((e) => /does not provide an export/.test(`${e.summary}\n${e.detail || ''}`)), dump(t));
  // 다음 구현 뒤 검증이 통과해 린트 단계로 다시 간다 (두 번째 린트 수정 호출에 도달)
  assert.ok(agent.calls.filter((c) => c.stage === 'lint-fix').length >= 2, JSON.stringify(agent.calls.map((c) => c.stage)));
  assert.ok(/함께 바꾼 승인 테스트도 호출 전 내용으로 되돌림/.test(JSON.stringify(t)), dump(t));
});

test('메인1b: 보호 케이스와 일반 케이스를 함께 지정했을 때 보호 검사가 그중 하나만 되돌려도, 같은 호출의 나머지 케이스·보조 파일 변경을 함께 되돌린다', async () => {
  const SAMPLES = "export const sample = 'Hello World';\n";
  const SAMPLES_EX = "export const example = 'Hello World';\n";
  const CASE_P = { file: 'test/setupTests.js', name: CASE.name };
  const { runner, t, ws, agent } = setup(
    {
      ...BASE,
      'slugify.js': SLUG_BUG,
      'test/samples.mjs': SAMPLES,
      'test/setupTests.js': SAMPLES_T('sample', 'var'),
      'test/slugify.test.js': SAMPLES_T('sample', 'var'),
    },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'fix', testCases: [CASE_P, CASE], tests: ['test/samples.mjs'] })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG)), edit(() => {}), edit(() => {})],
      'lint-fix': [
        fixed(
          (r) => (
            write(r, 'test/samples.mjs', SAMPLES_EX),
            write(r, 'test/setupTests.js', SAMPLES_T('example', 'const')),
            write(r, 'test/slugify.test.js', SAMPLES_T('example', 'const'))
          ),
        ),
        fixed(() => {}),
        fixed(() => {}),
      ],
      replan: [{ reason: 'r', items: [item({ kind: 'fix' })], notes: '' }],
    },
    { maxFailures: 2, maxLintFixes: 1 },
  );
  await toRunning(runner, t);
  assert.equal(read(ws, 'test/setupTests.js'), SAMPLES_T('sample', 'var'), '보호 케이스 되돌림');
  assert.equal(read(ws, 'test/slugify.test.js'), SAMPLES_T('sample', 'var'), '일반 케이스도 잠근 내용으로 함께 되돌림');
  assert.equal(read(ws, 'test/samples.mjs'), SAMPLES, '보조 파일도 호출 전 내용');
  assert.equal(t.items[0].red.relocked, undefined, '일부가 되돌려진 호출로 다시 잠그지 않음');
  const fails = events(t, (e) => e.status === 'fail');
  assert.ok(!fails.some((e) => /does not provide an export|undefined/.test(`${e.summary}\n${e.detail || ''}`)), dump(t));
  assert.ok(agent.calls.filter((c) => c.stage === 'lint-fix').length >= 2, JSON.stringify(agent.calls.map((c) => c.stage)));
});
