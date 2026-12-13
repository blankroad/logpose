// M1b: 같은 테스트의 실패와 통과 확인. 실제 git 저장소(임시)·실제 node --test·가짜 에이전트로 돌린다.
// 예제는 BRIEF의 slugify 사례(소문자 + 공백을 -로)를 쓴다.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Runner, VERIFY_LIMIT, evidenceTally, limitText } from '../src/runner.js';
import { Store } from '../src/store.js';
import { TEST_SANDBOX } from './support/boundary.js';

const templatesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'docs');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeRepo(files) {
  const dir = tmp('todo-m1b-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return fs.realpathSync(dir);
}

/** 단계별 응답을 순서대로 돌려준다. 호출마다 비용 $0.01, 세션은 단계·항목별 이름 */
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

// ───────────── slugify 예제 ─────────────

const LINT = `const fs = require('node:fs');
let bad = 0;
for (const f of fs.readdirSync('.').filter((f) => f.endsWith('.js'))) {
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
const BASE_FILES = { 'lint.cjs': LINT, 'README.md': 'slugify\n' };
const HEAD = "import { describe, test } from 'node:test';\nimport assert from 'node:assert/strict';\n";
/** 구현 파일이 없어도 단언 실패가 되도록 테스트 안에서 동적 import 후 확인한다 */
const SLUG_TEST = `${HEAD}describe('slugify', () => {
  test('lowercases and joins words', async () => {
    const m = await import('../slugify.js').catch(() => ({}));
    assert.equal(typeof m.slugify, 'function', 'slugify가 없음');
    assert.equal(m.slugify('Hello World'), 'hello-world');
  });
});
`;
/** 정적 import: 구현 파일이 없으면 테스트 파일을 불러오지 못한다 (실행 오류) */
const SLUG_TEST_STATIC = `${HEAD}import { slugify } from '../slugify.js';\ndescribe('slugify', () => {\n  test('lowercases and joins words', () => assert.equal(slugify('Hello World'), 'hello-world'));\n});\n`;
const SLUG_TEST_WEAK = SLUG_TEST.replace("'hello-world'", "m.slugify('Hello World')");
const SLUG = "export function slugify(s) {\n  return s.toLowerCase().trim().replace(/\\s+/g, '-');\n}\n";
const SLUG_VAR = "export function slugify(s) {\n  var x = s.toLowerCase();\n  return x.trim().replace(/\\s+/g, '-');\n}\n";
const SLUG_NOLOWER = "export function slugify(s) {\n  const x = s;\n  return x.trim().replace(/\\s+/g, '-');\n}\n";
const SLUG_BUG = "export function slugify(s) {\n  return s.trim().replace(/\\s+/g, '-');\n}\n";
const CASE = { file: 'test/slugify.test.js', name: 'slugify > lowercases and joins words' };
const CASE_ID = 'test/slugify.test.js › slugify › lowercases and joins words';

const NODE = { profile: 'node', testAll: 'node --test', lint: 'node lint.cjs', testDir: 'test/' };

function setup(files, script, config = {}, extra = {}) {
  const repo = makeRepo(files);
  const store = new Store(tmp('todo-data-'));
  const agent = new FakeAgent(script);
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'slugify를 만든다', config: { ...NODE, ...config }, approveProfile: true, ...extra });
  return { ws: t.workspace.path, origin: repo, store, agent, runner, t };
}

const write = (dir, f, c) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), c);
};
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const intentOut = (reqs = [{ id: 'REQ-1', text: 'slugify는 소문자로 바꾸고 공백을 -로 잇는다' }]) => ({ restatement: 'slugify', reqs, assumptions: [], questions: [] });
const item = (over = {}) => ({
  id: 'T1',
  title: 'slugify 구현',
  kind: 'feature',
  reqs: ['REQ-1'],
  acceptance: "slugify('Hello World') = 'hello-world'",
  verify: '',
  tests: [],
  testFiles: [],
  testCases: [CASE],
  allowProtected: [],
  ...over,
});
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
const caseEvents = (t, stage) => events(t, (e) => e.type === 'cases' && (!stage || e.stage === stage));
const dump = (t) => JSON.stringify(t.events.slice(-6).map((e) => [e.type, e.stage, e.status, e.summary, (e.detail || '').slice(0, 300)]), null, 1);

// ───────────── 조건 4: 실패 → 통과 ─────────────

test('M1b-4·2·9: feature — 준비 호출은 승인된 테스트 파일만 쓰고, 단언 실패로 재현된 같은 케이스가 구현 뒤 통과해야 완료된다', async () => {
  const { runner, agent, t, ws } = setup(
    BASE_FILES,
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      prepare: [
        // ① 구현 파일까지 써서 "실패"를 만들려 함 → 범위 밖이라 되돌리고 실패
        edit((r) => (write(r, 'slugify.js', 'export const slugify = () => "";\n'), write(r, 'test/slugify.test.js', SLUG_TEST))),
        // ② 정적 import → 테스트 파일을 불러오지 못함 (실행 오류: 실패 재현으로 인정하지 않음)
        edit((r) => write(r, 'test/slugify.test.js', SLUG_TEST_STATIC)),
        // ③ 동적 import + 단언 → 단언 실패로 재현
        edit((r) => write(r, 'test/slugify.test.js', SLUG_TEST)),
      ],
      implement: [
        // 테스트를 약하게 바꿔 통과시키려 함 → 재현 때 내용으로 되돌리고 실패
        edit((r) => (write(r, 'slugify.js', SLUG), write(r, 'test/slugify.test.js', SLUG_TEST_WEAK))),
        edit((r) => write(r, 'slugify.js', SLUG)),
      ],
    },
    { maxFailures: 5 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  const it = t.items[0];
  assert.deepEqual(
    agent.calls.map((c) => c.stage),
    ['intent', 'plan', 'prepare', 'prepare', 'prepare', 'implement', 'implement'],
  );
  // 같은 세션: 준비 호출이 만든 세션을 구현이 이어 쓴다
  assert.equal(agent.calls[3].resume, 's-prepare-T1');
  assert.equal(agent.calls[5].resume, 's-prepare-T1');
  // ① 범위 밖 파일은 되돌림
  const out = events(t, (e) => e.type === 'check' && e.stage === 'prepare' && /범위|고칠 수 없는/.test(e.detail || ''));
  assert.equal(out.length, 1, dump(t));
  assert.ok(!fs.existsSync(path.join(ws, 'slugify.js')) || read(ws, 'slugify.js') === SLUG, '준비 호출이 쓴 구현 파일은 남지 않음');
  // ② 실행 오류는 실패 재현이 아님
  const red = caseEvents(t, 'red');
  assert.ok(red.some((e) => e.cases.some((c) => c.status === 'error')), '정적 import는 실행 오류로 분류');
  assert.equal(it.fails.red, 2, '범위 밖 1 + 실행 오류 1');
  const histRed = it.history.filter((h) => h.stage === 'red');
  assert.match(histRed[1].message, /단언 실패만[\s\S]*실행 오류: 테스트 파일을 불러오지 못함[\s\S]*ERR_MODULE_NOT_FOUND/);
  assert.match(agent.calls[4].prompt, /실행 오류/, '다음 준비 호출에 분류와 사유를 알림');
  // ③ 실패 재현
  assert.equal(it.red.source, 'prepare');
  assert.deepEqual(it.red.cases.map((c) => [c.id, c.status]), [[CASE_ID, 'fail']]);
  assert.match(it.red.cases[0].diag.hint || '', /expected/, '단언의 기대값·실제값');
  // 잠금: 구현이 바꾼 테스트를 재현 때 내용으로 되돌림
  assert.equal(read(ws, 'test/slugify.test.js'), SLUG_TEST);
  assert.ok((t.violations || []).some((v) => v.list.some((x) => x.kind === 'test-locked' && x.file === 'test/slugify.test.js')));
  assert.match(agent.calls[6].prompt, /재현 뒤 잠긴 테스트/, '다음 구현 프롬프트에 되돌린 사유');
  // 같은 케이스가 통과 (검증, 재검증)
  assert.equal(it.evidence.type, 'fail-to-pass');
  assert.deepEqual(it.evidence.red.map((c) => c.id), [CASE_ID]);
  assert.deepEqual(it.evidence.green.map((c) => [c.id, c.status]), [[CASE_ID, 'pass']]);
  assert.deepEqual(it.evidence.recheck.map((c) => [c.id, c.status]), [[CASE_ID, 'pass']]);
  // 실행 인수는 앱이 만든다
  const runs = events(t, (e) => e.type === 'gate' && e.stage === 'verify');
  assert.match(runs.at(-1).cmd, /^node --test '--test-name-pattern=\^slugify lowercases and joins words\$' 'test\/slugify\.test\.js'$/);
  // 조건 9: 케이스 판정이 적용된 작업은 검증 제한이 없다
  assert.equal(limitText(t), null);
  assert.doesNotMatch(events(t, (e) => /수락 대기/.test(e.summary)).at(-1).summary, /검증 제한/);
  assert.deepEqual(evidenceTally(t), { 'fail-to-pass': 1, 'same-before-after': 0, 'check-command': 0, 'existing-result': 0, 'no-case': 0, limits: 0 });
  assert.equal(events(t, (e) => /원인 미분류/.test(`${e.summary}${e.detail || ''}`)).length, 0);
});

test('M1b-4: fix — 항목 시작 때 이미 단언 실패하는 기존 케이스는 준비 호출 없이 실패 재현으로 인정한다', async () => {
  const { runner, agent, t } = setup(
    { ...BASE_FILES, 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST },
    { intent: [intentOut()], plan: [{ items: [item({ kind: 'fix' })], notes: '' }], implement: [edit((r) => write(r, 'slugify.js', SLUG))] },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.deepEqual(agent.calls.map((c) => c.stage), ['intent', 'plan', 'implement']);
  assert.equal(t.items[0].red.source, 'start');
  assert.equal(t.items[0].evidence.type, 'fail-to-pass');
  // 시작 기준에서 실패하던 대상 케이스는 기존 실패가 아니다 (막지 않음)
  assert.equal(events(t, (e) => e.type === 'phase' && /막힘/.test(e.summary)).length, 0);
});

test('M1b-4: refactor는 같은 케이스가 변경 전후 통과해야 하고, 변경 전에 통과하지 않으면 재계획한다', async () => {
  const ok = setup(
    { ...BASE_FILES, 'slugify.js': SLUG, 'test/slugify.test.js': SLUG_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ kind: 'refactor', title: '정리' })], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', "export const slugify = (s) => s.toLowerCase().trim().replace(/\\s+/g, '-');\n"))],
    },
  );
  await toRunning(ok.runner, ok.t);
  assert.equal(ok.t.phase, 'accept_review', dump(ok.t));
  const ev = ok.t.items[0].evidence;
  assert.equal(ev.type, 'same-before-after');
  assert.deepEqual(ev.before.map((c) => [c.id, c.status]), [[CASE_ID, 'pass']]);
  assert.deepEqual(ev.green.map((c) => [c.id, c.status]), [[CASE_ID, 'pass']]);
  assert.ok(!ok.agent.calls.some((c) => c.stage === 'prepare'), 'refactor는 준비 호출이 없다');

  const bad = setup(
    { ...BASE_FILES, 'slugify.js': SLUG_BUG, 'test/slugify.test.js': SLUG_TEST },
    { intent: [intentOut()], plan: [{ items: [item({ kind: 'refactor' })], notes: '' }], replan: [{ reason: 'r', items: [item({ kind: 'fix' })], notes: '' }] },
  );
  await toRunning(bad.runner, bad.t);
  assert.equal(bad.t.phase, 'plan_review');
  assert.match(bad.t.replan.reason, /변경 전에 통과하지 않음[\s\S]*단언 실패/);
  assert.ok(!bad.agent.calls.some((c) => c.stage === 'implement'));
});

test('M1b-4: config는 재현 가능한 검사 명령, 이미 충족된 요구(satisfied)는 기존 케이스 통과를 연결해 구현 호출 없이 끝내고 유형별로 따로 센다', async () => {
  const reqs = [
    { id: 'REQ-1', text: 'slugify는 소문자로 바꾸고 공백을 -로 잇는다' },
    { id: 'REQ-2', text: '설정 파일에 기본 구분자가 있다' },
  ];
  const { runner, agent, t } = setup(
    { ...BASE_FILES, 'slugify.js': SLUG, 'test/slugify.test.js': SLUG_TEST, 'check-config.cjs': "process.exit(require('node:fs').existsSync('slug.json') ? 0 : 1);\n" },
    {
      intent: [intentOut(reqs)],
      plan: [
        {
          items: [
            item({ id: 'T1', kind: 'satisfied', title: '이미 됨' }),
            item({ id: 'T2', kind: 'config', reqs: ['REQ-2'], title: '설정', testCases: [], verify: 'node check-config.cjs' }),
          ],
          notes: '',
        },
      ],
      implement: [edit((r) => write(r, 'slug.json', '{"sep":"-"}\n'))],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.deepEqual(agent.calls.filter((c) => c.stage === 'implement').map((c) => c.item), ['T2'], 'satisfied는 구현 호출 없음');
  const [a, b] = t.items;
  assert.equal(a.evidence.type, 'existing-result');
  assert.deepEqual(a.evidence.cases.map((c) => [c.id, c.status]), [[CASE_ID, 'pass']]);
  assert.deepEqual([a.marks.implement, a.marks.verify], ['skip', 'skip']);
  assert.equal(b.evidence.type, 'check-command');
  assert.equal(b.evidence.cmd, 'node check-config.cjs');
  assert.equal(b.evidence.code, 0);
  assert.deepEqual(evidenceTally(t), { 'fail-to-pass': 0, 'same-before-after': 0, 'check-command': 1, 'existing-result': 1, 'no-case': 0, limits: 0 });
});

// ───────────── 조건 5: 린트 회귀 ─────────────

test('M1b-5: 린트 수정이 slugify를 깨뜨리면 항목 재검증(같은 케이스)과 프로젝트 재검증에서 완료가 막힌다', async () => {
  const { runner, t } = setup(
    { ...BASE_FILES, 'test/slugify.test.js': SLUG_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [edit((r) => write(r, 'slugify.js', SLUG_VAR))],
      'lint-fix': [fixed((r) => write(r, 'slugify.js', SLUG_NOLOWER))],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review', dump(t));
  assert.notEqual(t.items[0].stage, 'done');
  assert.equal(t.items[0].fails.reverify, 1);
  const [lintFail] = events(t, (e) => e.type === 'gate' && e.stage === 'lint' && e.status === 'fail');
  assert.ok(lintFail, '린트가 먼저 실패했다');
  // 항목 재검증: 같은 케이스가 단언 실패
  const [recheck] = caseEvents(t, 'reverify');
  assert.equal(recheck.status, 'fail');
  assert.deepEqual(recheck.cases.map((c) => [c.id, c.status]), [[CASE_ID, 'fail']]);
  // 프로젝트 재검증: 전체 테스트도 실패
  const full = events(t, (e) => e.type === 'gate' && e.stage === 'reverify' && e.cmd === 'node --test');
  assert.equal(full.length, 1);
  assert.equal(full[0].status, 'fail');
  assert.match(t.replan.history.at(-1).message, /항목 재검증[\s\S]*단언 실패[\s\S]*프로젝트 재검증/);
});

test('M1b-5: 린트 수정이 항목 케이스 밖(다른 모듈)을 깨뜨리면 프로젝트 재검증이 막는다', async () => {
  const UTIL = 'export const join = (a, b) => `${a}-${b}`;\n';
  const UTIL_VAR = 'export function join(a, b) { var s = `${a}-${b}`; return s; }\n';
  const UTIL_BROKEN = 'export function join(a, b) { const s = `${a}${b}`; return s; }\n';
  const UTIL_TEST = `${HEAD}import { join } from '../util.js';\ntest('join', () => assert.equal(join('a', 'b'), 'a-b'));\n`;
  const { runner, t } = setup(
    { ...BASE_FILES, 'util.js': UTIL, 'test/util.test.js': UTIL_TEST, 'test/slugify.test.js': SLUG_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [edit((r) => (write(r, 'slugify.js', SLUG), write(r, 'util.js', UTIL_VAR)))],
      'lint-fix': [fixed((r) => write(r, 'util.js', UTIL_BROKEN))],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review', dump(t));
  const [recheck] = caseEvents(t, 'reverify');
  assert.equal(recheck.status, 'ok', '항목 케이스는 그대로 통과');
  const full = events(t, (e) => e.type === 'gate' && e.stage === 'reverify' && e.cmd === 'node --test');
  assert.equal(full[0].status, 'fail');
  assert.match(full[0].detail, /test\/util\.test\.js › join/);
  assert.match(t.replan.history.at(-1).message, /프로젝트 재검증[\s\S]*test\/util\.test\.js › join/);
});

// ───────────── 조건 6: 기본 차단과 검증 제한 ─────────────

const OTHER_BROKEN = `${HEAD}test('other', () => {\n  assert.equal(1 + 1, 3);\n});\n`;

test('M1b-6: 항목 시작 때 이미 실패하던 케이스는 케이스 단위로 분류해 막고, 사유를 적어 승인하면 검증 제한으로 기록하고 진행한다', async () => {
  const { runner, t, store } = setup(
    { ...BASE_FILES, 'test/other.test.js': OTHER_BROKEN, 'test/slugify.test.js': SLUG_TEST },
    { intent: [intentOut()], plan: [{ items: [item()], notes: '' }], implement: [edit((r) => write(r, 'slugify.js', SLUG))] },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked', dump(t));
  assert.equal(t.blockKind, 'prefail');
  assert.match(t.blockReason, /test\/other\.test\.js › other · 단언 실패 · test\/other\.test\.js:4/);
  const [b] = events(t, (e) => e.type === 'baseline');
  assert.doesNotMatch(`${b.summary}${b.detail}`, /원인 미분류/, '원인 미분류 대신 케이스 단위 분류');
  assert.match(b.summary, /기존 실패 1건 \(단언 실패 1\)/);
  assert.deepEqual(
    t.items[0].baseline.failedCases.map((c) => [c.id, c.status, c.target]),
    [
      ['test/other.test.js › other', 'fail', false],
      [CASE_ID, 'fail', true], // 이 항목의 대상 케이스: 기존 실패가 아니라 실패 재현 후보
    ],
  );
  // 다시 측정(그대로 재시도): 같은 결과면 다시 막힘
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(t.blockKind, 'prefail');
  assert.equal(events(t, (e) => e.type === 'baseline').length, 2, '다시 잼');
  assert.throws(() => runner.act(t.id, 'prefail-waive', { text: ' ' }), /사유/);
  runner.act(t.id, 'prefail-waive', { text: 'other는 다른 팀 소관, 이번 작업과 무관' });
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(t.items[0].evidence.type, 'fail-to-pass');
  assert.deepEqual(t.limits.map((l) => [l.kind, l.cases, l.reason]), [['prefail', ['test/other.test.js › other'], 'other는 다른 팀 소관, 이번 작업과 무관']]);
  assert.match(limitText(t), /검증 제한[\s\S]*test\/other\.test\.js › other[\s\S]*다른 팀 소관/);
  assert.match(events(t, (e) => /수락 대기/.test(e.summary)).at(-1).summary, /검증 제한/);
  assert.ok(store.approvals(t.id).some((a) => a.action === 'prefail-waive' && a.cases[0] === 'test/other.test.js › other'));
  // 승인한 기존 실패는 프로젝트 재검증에서 허용, 표시
  const full = events(t, (e) => e.type === 'gate' && e.stage === 'reverify' && e.cmd === 'node --test').at(-1);
  assert.equal(full.status, 'ok');
  assert.match(full.summary, /승인한 기존 실패 1건/);
  assert.equal(evidenceTally(t).limits, 1);
  runner.act(t.id, 'accept');
  assert.match(t.acceptance.limit, /test\/other\.test\.js › other/);
});

test('M1b-6·1: 필수 검사 누락은 작업을 만들지 않고, 사유를 적은 예외만 검증 제한으로 기록한다. 프로필은 승인해야 만든다', () => {
  const repo = makeRepo(BASE_FILES);
  const store = new Store(tmp('todo-data-'));
  const runner = new Runner({ store, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  assert.throws(() => runner.create({ repo, request: 'x', config: { ...NODE, lint: '' }, approveProfile: true }), /린트 명령이 필요함/);
  assert.throws(() => runner.create({ repo, request: 'x', config: NODE }), /프로필.*승인/);
  assert.throws(() => runner.create({ repo, request: 'x', config: { ...NODE, typecheckOn: true }, approveProfile: true }), /타입 검사 명령이 필요함/);
  const t = runner.create({ repo, request: 'x', config: { ...NODE, lint: '' }, approveProfile: true, waivers: [{ check: 'lint', reason: '린트 도입 전 저장소' }] });
  assert.deepEqual(t.limits.map((l) => [l.kind, l.check, l.reason]), [['missing-check', 'lint', '린트 도입 전 저장소']]);
  assert.match(limitText(t), /린트 없음.*린트 도입 전 저장소/);
  assert.equal(t.profileApproval.testAll, 'node --test');
  assert.ok(store.approvals(t.id).some((a) => a.action === 'profile-approve' && a.waivers[0].check === 'lint'));
  // 저장소 설정에 프로필이 남아 다음 작업에 채워진다
  assert.deepEqual(
    ['profile', 'testAll', 'lint', 'testDir', 'typecheck', 'typecheckOn'].map((k) => store.repoConfig(repo)[k]),
    ['node', 'node --test', '', 'test/', '', false],
  );
  // 프로필 없는 작업은 예전처럼 (종료 코드, 검증 제한 표시)
  const legacy = runner.create({ repo: makeRepo(BASE_FILES), request: 'x', config: { profile: '' } });
  assert.equal(limitText(legacy), VERIFY_LIMIT);
});

test('M1b-1: 예전 저장소 설정·작업의 testReport: node는 읽을 때 node 프로필로 바꾼다', async () => {
  const repo = makeRepo(BASE_FILES);
  const dataDir = tmp('todo-data-');
  const store = new Store(dataDir);
  const runner = new Runner({ store, agent: new FakeAgent({ intent: [intentOut()] }), templatesDir, sandbox: TEST_SANDBOX });
  fs.writeFileSync(path.join(store.dir, 'repos.json'), JSON.stringify({ [repo]: { testAll: 'node --test', testReport: 'node' } }));
  assert.equal(store.repoConfig(repo).profile, 'node');
  assert.equal(store.repoConfig(repo).testReport, undefined);
  const t = runner.create({ repo, request: 'x', config: { profile: '' } });
  await runner.kick(t.id);
  runner.act(t.id, 'abort');
  await runner.settled(t.id);
  const file = path.join(store.dir, 'tasks', `${t.id}.json`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete raw.config.profile;
  raw.config.testReport = 'node';
  fs.writeFileSync(file, JSON.stringify(raw));
  const again = new Store(dataDir).get(t.id);
  assert.equal(again.config.profile, 'node');
  assert.equal(again.config.testReport, undefined);
  assert.match(limitText(again), /예전 설정/);
});

// ───────────── 조건 7·8: 오류 안내, 이전 실패 보존, 시작 기준 재측정 ─────────────

const TYPECHECK = `const fs = require('node:fs');
const src = fs.readFileSync('slugify.js', 'utf8');
if (!src.includes('@param')) {
  console.log("slugify.js(1,25): error TS7006: Parameter 's' implicitly has an 'any' type.");
  process.exit(2);
}
`;

test('M1b-7·8: 단언 실패·린트·타입 검사 오류의 위치·규칙·해결법을 기록과 다음 구현 프롬프트에 보이고, 이전 실패 세부 정보를 남긴다', async () => {
  const SLUG_DOC = `/** @param {string} s */\n${SLUG}`;
  const SLUG_VAR_DOC = `/** @param {string} s */\n${SLUG_VAR}`;
  const { runner, agent, t } = setup(
    { ...BASE_FILES, 'typecheck.cjs': TYPECHECK, 'test/slugify.test.js': SLUG_TEST },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [
        edit((r) => write(r, 'slugify.js', SLUG_BUG)), // 단언 실패
        edit((r) => write(r, 'slugify.js', SLUG_VAR)), // 통과, 그러나 린트(no-var)
        edit((r) => write(r, 'slugify.js', SLUG_DOC)), // 타입 검사 통과
      ],
      'lint-fix': [fixed((r) => write(r, 'slugify.js', SLUG))], // 린트 통과, 타입 검사 실패 (@param 없음)
    },
    { typecheckOn: true, typecheck: 'node typecheck.cjs', maxFailures: 5 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  const it = t.items[0];
  const implCalls = agent.calls.filter((c) => c.stage === 'implement');
  // ① 단언 실패: 위치(테스트 파일:줄)와 기대값·실제값
  assert.match(implCalls[1].prompt, /단언 실패[\s\S]*test\/slugify\.test\.js:7:\d+ · ERR_ASSERTION/);
  assert.match(implCalls[1].prompt, /expected: 'hello-world'[\s\S]*actual: 'Hello-World'|actual: 'Hello-World'[\s\S]*expected: 'hello-world'/);
  const [verifyFail] = caseEvents(t, 'verify');
  assert.equal(verifyFail.status, 'fail');
  assert.equal(verifyFail.cases[0].diag.file, 'test/slugify.test.js');
  assert.equal(verifyFail.cases[0].diag.line, 7);
  // ② 린트: 규칙·위치·도구 안내를 린트 수정 프롬프트와 기록에
  const lintCall = agent.calls.find((c) => c.stage === 'lint-fix');
  assert.match(lintCall.prompt, /slugify\.js:2:3 · no-var · Unexpected var/);
  assert.match(lintCall.prompt, /해결법: var 대신 const를 쓴다/);
  const lintGate = events(t, (e) => e.type === 'gate' && e.stage === 'lint' && e.status === 'fail')[0];
  assert.deepEqual(lintGate.diags.map((d) => [d.file, d.line, d.rule]), [['slugify.js', 2, 'no-var']]);
  // ③ 타입 검사: 프로젝트 재검증에서 실패 → 다음 구현 프롬프트에 위치·규칙
  assert.match(implCalls[2].prompt, /slugify\.js:1:25 · TS7006/);
  const tc = events(t, (e) => e.type === 'gate' && e.stage === 'reverify' && e.cmd === 'node typecheck.cjs');
  assert.equal(tc[0].status, 'fail');
  assert.equal(tc[0].diags[0].rule, 'TS7006');
  // 이전 실패 세부 정보 보존: 실패마다 메시지 전문·분류·진단이 이력에 남는다
  assert.equal(it.history.length, 2);
  assert.deepEqual(it.history.map((h) => h.stage), ['verify', 'reverify']);
  assert.equal(it.history[0].cases[0].status, 'fail');
  assert.equal(it.history[0].diags[0].line, 7);
  assert.equal(it.history[1].diags[0].rule, 'TS7006');
  assert.ok(it.history[0].message.length > 200, '앞부분만 자르지 않음');
});

test('M1b-8: 시작 기준을 잴 수 없으면(시간 초과로 보고 없음) 막고, 다시 시도하면 시작 기준을 다시 잰다', async () => {
  // 환경 문제를 흉내 낸다: 표시 파일(저장소 밖)이 있으면 테스트 파일이 끝나지 않아 시간 초과
  const mark = path.join(tmp('todo-m1b-mark-'), 'slow');
  fs.writeFileSync(mark, '1');
  const ENV = `import fs from 'node:fs';\n${HEAD}if (fs.existsSync(${JSON.stringify(mark)})) await new Promise((r) => setTimeout(r, 60000));\ntest('env', () => {});\n`;
  const { runner, t } = setup(
    { ...BASE_FILES, 'test/env.test.js': ENV, 'test/slugify.test.js': SLUG_TEST },
    { intent: [intentOut()], plan: [{ items: [item()], notes: '' }], implement: [edit((r) => write(r, 'slugify.js', SLUG))] },
    { gateTimeoutSec: 4 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked', dump(t));
  assert.equal(t.blockKind, 'baseline');
  assert.match(t.blockReason, /시작 기준을 잴 수 없음[\s\S]*시간 초과/);
  assert.ok(t.items[0].baseline.error);
  // 원인을 없앤 뒤 다시 시도 → 다시 잰다
  fs.rmSync(mark);
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(events(t, (e) => e.type === 'baseline').length, 2);
  assert.equal(t.items[0].baseline.error, undefined);
  assert.equal(t.phase, 'accept_review', dump(t));
});
