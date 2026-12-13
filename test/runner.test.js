// 실제 git 저장소(임시)와 가짜 에이전트로 전체 흐름을 돌린다.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Runner } from '../src/runner.js';
import { Store } from '../src/store.js';

const templatesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'docs');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRepo(files) {
  const dir = tmp('todo-repo-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return fs.realpathSync(dir);
}

/** 단계별 응답을 순서대로 돌려주는 가짜 에이전트. 응답이 함수면 (call) => output 로 실행한다. */
class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id, prompt: call.prompt, tools: call.tools, resume: call.resume });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = typeof next === 'function' ? next(call) : next;
    return { ok: true, output, sessionId: `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}

function setup(files, script, config = {}) {
  const repo = makeRepo(files);
  const store = new Store(tmp('todo-data-'));
  const agent = new FakeAgent(script);
  const runner = new Runner({ store, agent, templatesDir });
  const t = runner.create({ repo, request: '덧셈 함수 add를 만든다', config });
  return { repo, store, agent, runner, t };
}

const write = (repo, f, c) => {
  fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
  fs.writeFileSync(path.join(repo, f), c);
};
const intentOut = (reqs = [{ id: 'REQ-1', text: 'add(a,b)는 a+b를 돌려준다' }]) => ({
  restatement: '덧셈 함수를 만든다',
  reqs,
  assumptions: [],
  questions: [],
});
const item = (over = {}) => ({
  id: 'T1',
  title: 'add 구현',
  reqs: ['REQ-1'],
  acceptance: 'add(2,3)=5',
  verify: "grep -q 'return a + b' add.js",
  tests: [],
  ...over,
});
const impl = (fn) => (call) => {
  fn(call.task.repo, call);
  return { summary: '구현함', changedFiles: [], needsReplan: false, replanReason: '' };
};

test('전체 흐름: 의도 확인 → 계획 승인 → 검증 실패 후 재구현 → 린트 수정 → 재검증 → 완료', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [
        impl((r) => write(r, 'add.js', 'function add(a, b) { return a - b }\n')),
        impl((r) => write(r, 'add.js', 'function add(a, b) { var x = 0; return a + b }\n')),
      ],
      'lint-fix': [impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n'))],
    },
    { lint: "! grep -n 'var ' add.js", testAll: "grep -q 'return a + b' add.js" },
  );

  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
  assert.equal(t.intent.reqs[0].id, 'REQ-1');
  assert.deepEqual(agent.calls[0].tools, ['Read', 'Grep', 'Glob'], '의도 확인은 읽기 전용');

  runner.act(t.id, 'intent-approve', { text: '함수 이름은 add로' });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  assert.match(agent.calls[1].prompt, /함수 이름은 add로/, '사용자 피드백이 다음 호출에 들어감');

  runner.act(t.id, 'plan-approve');
  await runner.kick(t.id);

  assert.equal(t.phase, 'done', JSON.stringify(t.events.slice(-5), null, 1));
  const it = t.items[0];
  assert.equal(it.stage, 'done');
  assert.equal(it.fails.verify, 1);
  assert.equal(it.failures, 1);
  const implCalls = agent.calls.filter((c) => c.stage === 'implement');
  assert.match(implCalls[1].prompt, /검증 실패/, '실패 내용이 재구현 프롬프트에 들어감');
  assert.equal(implCalls[1].resume, 's-implement-T1', '같은 항목은 세션을 이어 씀');
  const gates = t.events.filter((e) => e.type === 'gate').map((e) => `${e.stage}:${e.status}`);
  assert.deepEqual(gates, ['verify:fail', 'verify:ok', 'lint:fail', 'lint:ok', 'reverify:ok']);
});

test('허용되지 않은 테스트 수정은 되돌리고, 우회 표시는 실패로 처리한다', async () => {
  const original = 'test("add", () => expect(add(2,3)).toBe(5))\n';
  const { runner, repo, t } = setup(
    { 'tests/add.test.js': original, 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [
        impl((r) => {
          write(r, 'tests/add.test.js', 'test.skip("add", () => {})\n');
          write(r, 'add.js', '// eslint-disable-next-line\nfunction add(a, b) { return a + b }\n');
        }),
        impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n')),
      ],
    },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve');
  await runner.kick(t.id);
  runner.act(t.id, 'plan-approve');
  await runner.kick(t.id);

  assert.equal(fs.readFileSync(path.join(repo, 'tests/add.test.js'), 'utf8'), original, '테스트 파일이 원래대로 복구됨');
  assert.equal(t.items[0].fails.implement, 1);
  assert.equal(t.phase, 'done');
  const check = t.events.find((e) => e.type === 'check' && e.status === 'fail');
  assert.match(check.detail, /tests\/add\.test\.js/);
  assert.match(check.detail, /eslint-disable/);
});

test('같은 항목이 maxFailures번 실패하면 재계획 → 사용자 재승인 → 계속', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item({ verify: 'false' })], notes: '' }],
      implement: [
        impl((r) => write(r, 'add.js', 'a\n')),
        impl((r) => write(r, 'add.js', 'b\n')),
        impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n')),
      ],
      replan: [{ reason: '검증 명령이 항상 실패했음', items: [item({ id: 'T1' })], notes: '' }],
    },
    { maxFailures: 2 },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve');
  await runner.kick(t.id);
  runner.act(t.id, 'plan-approve');
  await runner.kick(t.id);

  assert.equal(t.phase, 'plan_review');
  assert.equal(t.pendingPlan.kind, 'replan');
  assert.match(t.pendingPlan.trigger.reason, /2회 실패/);
  assert.match(agent.calls.find((c) => c.stage === 'replan').prompt, /검증 실패/, '실패 이력이 재계획 프롬프트에 들어감');

  runner.act(t.id, 'plan-approve');
  await runner.kick(t.id);
  assert.equal(t.phase, 'done');
  assert.equal(t.plan.version, 2);
  assert.equal(t.plan.history[1].reason, '검증 명령이 항상 실패했음');
  assert.equal(t.items[0].failures, 0, '재계획된 항목은 실패 횟수를 새로 셈');
});

test('에이전트가 직접 재계획을 요청할 수 있다', async () => {
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [() => ({ summary: '', changedFiles: [], needsReplan: true, replanReason: '선행 작업이 빠졌음' })],
      replan: [{ reason: 'r', items: [item()], notes: '' }],
    },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve');
  await runner.kick(t.id);
  runner.act(t.id, 'plan-approve');
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  assert.match(t.pendingPlan.trigger.reason, /선행 작업이 빠졌음/);
});

test('요구사항을 덮지 못한 계획은 다시 요청하고, 끝내 못 고치면 승인할 수 없다', async () => {
  const bad = { items: [item({ reqs: ['REQ-1'] })], notes: '' };
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut([{ id: 'REQ-1', text: 'a' }, { id: 'REQ-2', text: 'b' }])],
      plan: [bad, bad, bad],
    },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve');
  await runner.kick(t.id);
  assert.equal(agent.calls.filter((c) => c.stage === 'plan').length, 3);
  assert.match(agent.calls[2].prompt, /REQ-2: 이 요구사항을 다루는 항목이 없음/);
  assert.equal(t.phase, 'plan_review');
  assert.throws(() => runner.act(t.id, 'plan-approve'), /승인할 수 없음/);
  runner.act(t.id, 'plan-reject', { text: 'REQ-2도 넣어줘' });
  assert.equal(t.phase, 'planning');
});

test('문서화: 지정 파일만 남기고, 템플릿 제목이 빠지면 다시 시킨다', async () => {
  const { runner, repo, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      implement: [impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n'))],
      docs: [
        (call) => {
          write(call.task.repo, 'docs/add.md', '# 개요\n덧셈\n');
          write(call.task.repo, 'NOTES.md', '계획 메모\n');
          return { summary: '일부만 씀' };
        },
        (call) => {
          const tpl = fs.readFileSync(path.join(templatesDir, 'tech-note.md'), 'utf8');
          write(call.task.repo, 'docs/add.md', tpl);
          return { summary: '전부 씀' };
        },
      ],
    },
    { docTemplate: 'tech-note.md', docOutput: 'docs/add.md' },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve');
  await runner.kick(t.id);
  runner.act(t.id, 'plan-approve');
  await runner.kick(t.id);
  assert.equal(t.phase, 'done');
  assert.ok(!fs.existsSync(path.join(repo, 'NOTES.md')), '문서 단계에서 지정 밖 파일은 지워짐');
  assert.ok(t.events.some((e) => e.stage === 'docs' && e.status === 'fail' && /템플릿 제목 누락/.test(e.summary)));
});

test('에이전트 호출이 연속 실패하면 막힘 상태가 되고, 재개하면 이어서 돈다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const store = new Store(tmp('todo-data-'));
  let fails = 2;
  const agent = {
    async run(call) {
      if (fails-- > 0) return { ok: false, error: '네트워크 오류' };
      return new FakeAgent({ intent: [intentOut()] }).run(call);
    },
  };
  const runner = new Runner({ store, agent, templatesDir });
  const t = runner.create({ repo, request: 'x' });
  await runner.kick(t.id);
  assert.equal(t.phase, 'blocked');
  assert.match(t.blockReason, /네트워크 오류/);
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
});

test('같은 저장소에 끝나지 않은 작업이 있으면 새 작업을 만들 수 없다', async () => {
  const { runner, repo, t } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await runner.kick(t.id);
  assert.throws(() => runner.create({ repo, request: 'y' }), /끝나지 않은 작업/);
  runner.act(t.id, 'abort');
  assert.doesNotThrow(() => runner.create({ repo, request: 'y' }));
});
