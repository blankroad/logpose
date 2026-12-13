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
import { TEST_SANDBOX } from './support/boundary.js';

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

/** 단계별 응답을 순서대로 돌려주는 가짜 에이전트. 응답이 함수면 (call) => output 로 실행한다 (Promise면 기다린다: 지연 응답). */
class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id, prompt: call.prompt, tools: call.tools, resume: call.resume, maxBudgetUsd: call.maxBudgetUsd, system: call.system });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = await (typeof next === 'function' ? next(call) : next);
    return { ok: true, output, sessionId: `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}

function setup(files, script, config = {}) {
  const repo = makeRepo(files);
  const store = new Store(tmp('todo-data-'));
  const agent = new FakeAgent(script);
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: '덧셈 함수 add를 만든다', config });
  // M2: 모든 항목(과 문서)을 통과하면 작업은 사용자 수락 대기(accept_review)로 간다 (예전 done 자리).
  // M2: 에이전트·관문은 격리 공간에서 돈다. 예전 시험의 repo(작업 트리 검사 대상)는 격리 공간, origin은 원본 저장소다.
  return { repo: t.workspace.path, origin: repo, store, agent, runner, t };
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
// M1a부터 항목에 유형(kind)·testFiles·allowProtected가 있다. 예전 흐름 테스트는 testFiles가 필요 없는 유형(chore)으로 둔다.
const item = (over = {}) => ({
  id: 'T1',
  title: 'add 구현',
  kind: 'chore',
  reqs: ['REQ-1'],
  acceptance: 'add(2,3)=5',
  verify: "grep -q 'return a + b' add.js",
  tests: [],
  testFiles: [],
  allowProtected: [],
  ...over,
});
const impl = (fn) => (call) => {
  fn(call.cwd, call);
  return { summary: '구현함', changedFiles: [], needsReplan: false, replanReason: '' };
};
/** 화면에서 본 초안 버전으로 요구를 승인한다. */
const approve = (runner, t) => runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
/** 화면에서 본 초안 번호로 요구 체크를 바꾼다. */
const toggle = (runner, id, req, on) => runner.act(id, 'req-toggle', { id: req, on, rev: runner.store.get(id).reqs.draft.rev });
/** 화면에서 본 초안 번호와 수정안 표로 변경을 채택·거절한다. */
const adopt = (runner, id, req, yes) => {
  const d = runner.store.get(id).reqs.draft;
  return runner.act(id, 'req-adopt', { id: req, adopt: yes, rev: d.rev, token: d.pending?.token });
};
/** 화면에서 본 초안 번호로 요구 변경을 취소한다. */
const cancelChange = (runner, id) => runner.act(id, 'req-change-cancel', { rev: runner.store.get(id).reqs.draft?.rev });
/** 화면에서 본 계획안 식별자로 계획을 승인한다. */
const planApprove = (runner, id) => runner.act(id, 'plan-approve', { plan: runner.store.get(id).pendingPlan?.id });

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
  assert.equal(t.reqs.draft.items[0].id, 'REQ-1');
  assert.deepEqual(agent.calls[0].tools, ['Read', 'Grep', 'Glob'], '의도 확인은 읽기 전용');

  runner.act(t.id, 'feedback', { text: '함수 이름은 add로' });
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  assert.match(agent.calls[1].prompt, /함수 이름은 add로/, '사용자 피드백이 다음 호출에 들어감');
  assert.equal(agent.calls[1].resume, 's-intent-task', '요구를 그대로 승인하면 의도 확인 세션을 이어 씀');
  assert.equal(t.reqs.approved[0].version, 1);

  planApprove(runner, t.id);
  await runner.kick(t.id);

  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-5), null, 1));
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
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);

  assert.equal(fs.readFileSync(path.join(repo, 'tests/add.test.js'), 'utf8'), original, '테스트 파일이 원래대로 복구됨');
  assert.equal(t.items[0].fails.implement, 1);
  assert.equal(t.phase, 'accept_review');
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
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);

  assert.equal(t.phase, 'plan_review');
  assert.equal(t.pendingPlan.kind, 'replan');
  assert.match(t.pendingPlan.trigger.reason, /2회 실패/);
  assert.match(agent.calls.find((c) => c.stage === 'replan').prompt, /검증 실패/, '실패 이력이 재계획 프롬프트에 들어감');

  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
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
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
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
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(agent.calls.filter((c) => c.stage === 'plan').length, 3);
  assert.match(agent.calls[2].prompt, /REQ-2: 이 요구사항을 다루는 항목이 없음/);
  assert.equal(t.phase, 'plan_review');
  assert.throws(() => planApprove(runner, t.id), /승인할 수 없음/);
  runner.act(t.id, 'plan-reject', { text: 'REQ-2도 넣어줘', plan: t.pendingPlan.id });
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
          write(call.cwd, 'docs/add.md', '# 개요\n덧셈\n');
          write(call.cwd, 'NOTES.md', '계획 메모\n');
          return { summary: '일부만 씀' };
        },
        (call) => {
          const tpl = fs.readFileSync(path.join(templatesDir, 'tech-note.md'), 'utf8');
          write(call.cwd, 'docs/add.md', tpl);
          return { summary: '전부 씀' };
        },
      ],
    },
    { docTemplate: 'tech-note.md', docOutput: 'docs/add.md' },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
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
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'x' });
  await runner.kick(t.id);
  assert.equal(t.phase, 'blocked');
  assert.match(t.blockReason, /네트워크 오류/);
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
});

test('같은 저장소에 끝나지 않은 작업이 있으면 새 작업을 만들 수 없다', async () => {
  const { runner, origin: repo, repo: ws, t } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await runner.kick(t.id);
  assert.throws(() => runner.create({ repo, request: 'y' }), /끝나지 않은 작업/);
  assert.throws(() => runner.create({ repo: ws, request: 'y' }), /격리 공간은 대상 저장소로 쓸 수 없음/);
  runner.act(t.id, 'abort');
  assert.doesNotThrow(() => runner.create({ repo, request: 'y' }));
});

// ───────────── 요구 합의본 (M0) ─────────────

const R3 = [
  { id: 'REQ-1', text: 'add(a,b)는 a+b를 돌려준다  — "따옴표"와 공백  포함' },
  { id: 'REQ-2', text: '인자가 숫자가 아니면 TypeError를 던진다' },
  { id: 'REQ-3', text: '(추정) 결과를 로그로 남긴다' },
];
const stagesOf = (agent, stage) => agent.calls.filter((c) => c.stage === stage);

test('요구 체크 해제: 승인본에서 빠지고 남은 문구는 그대로, 승인 글은 피드백으로 새지 않는다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      plan: [
        { items: [item({ reqs: ['REQ-1', 'REQ-2', 'REQ-3'] })], notes: '' },
        { items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' },
      ],
    },
  );
  await runner.kick(t.id);
  assert.deepEqual(t.reqs.draft.items.map((r) => r.on), [true, true, true], '처음엔 모두 체크');
  const rev0 = t.reqs.draft.rev;
  toggle(runner, t.id, 'REQ-2', false);
  assert.ok(t.reqs.draft.rev > rev0, '체크 해제하면 초안 번호가 오름');
  assert.throws(() => runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev, text: 'REQ-2는 빼도 됨' }), /글을 붙일 수 없음/);
  assert.equal(t.feedback.length, 0, '승인 화면의 글이 피드백으로 넘어가지 않음');

  approve(runner, t);
  assert.deepEqual(t.reqs.approved[0].items, [R3[0], R3[2]], '남은 REQ 문구가 바이트 단위로 같음');
  assert.deepEqual(
    t.reqs.approved[0].diff.map((c) => `${c.id}:${c.kind}`),
    ['REQ-1:add', 'REQ-3:add'],
  );
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const plans = stagesOf(agent, 'plan');
  assert.equal(plans.length, 2);
  for (const c of plans) assert.doesNotMatch(c.prompt, /REQ-2|TypeError/, '재시도 프롬프트에도 삭제한 요구가 없음');
  assert.equal(plans[0].resume, null, '승인본이 에이전트가 본 목록과 다르면 계획 세션을 새로 시작');
  const chk = t.events.find((e) => e.type === 'check' && e.stage === 'plan');
  assert.match(chk.detail, /없는 요구사항 REQ-2/, '삭제한 요구를 쓰는 계획은 검사에서 거절');
  assert.deepEqual(t.pendingPlan.errors, []);
});

test('자연어 수정: 수정안을 ID별로 비교해 모두 미채택으로 보이고, 채택한 변경만 반영한다', async () => {
  const box = {};
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      'intent-revise': [
        (call) => {
          // 수정안을 만드는 동안에는 승인도, 체크 변경도 안 된다
          assert.throws(() => runner.act(call.task.id, 'intent-approve', { rev: call.task.reqs.draft.rev }), /만드는 중/);
          assert.throws(() => runner.act(call.task.id, 'req-toggle', { id: 'REQ-1' }), /할 수 없음/);
          box.prompt = call.prompt;
          return {
            reqs: [
              { id: 'REQ-1', text: 'add(a,b)는 a와 b의 합을 돌려준다' }, // 요청하지 않은 문장 변경
              { id: 'REQ-2', text: '음수 입력도 처리한다' }, // 체크 해제된 REQ-2와 ID가 겹치는 새 요구
            ],
            notes: 'REQ-3을 빼고 음수 처리를 추가함',
          };
        },
      ],
      plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-4'] })], notes: '' }],
    },
  );
  await runner.kick(t.id);
  toggle(runner, t.id, 'REQ-2', false);
  assert.throws(() => runner.act(t.id, 'req-revise', { text: '' }), /적어야 함/);
  runner.act(t.id, 'req-revise', { text: 'REQ-3 로그 요구는 빼고, 음수 입력 처리를 추가해 줘' });
  assert.equal(t.phase, 'intent_revise');
  await runner.kick(t.id);

  assert.equal(t.phase, 'intent_review');
  const rv = stagesOf(agent, 'intent-revise')[0];
  assert.deepEqual(rv.tools, ['Read', 'Grep', 'Glob'], '수정안 호출은 읽기 전용');
  assert.match(box.prompt, /음수 입력 처리를 추가해 줘/);
  assert.doesNotMatch(box.prompt, /TypeError/, '체크 해제한 요구는 수정안 입력에 없음');
  const p = t.reqs.draft.pending;
  assert.deepEqual(
    p.changes.map((c) => [c.id, c.kind, c.decision]),
    [
      ['REQ-1', 'edit', null],
      ['REQ-3', 'remove', null],
      ['REQ-4', 'add', null],
    ],
    '겹치는 새 ID는 새 번호로, 모든 변경은 미채택',
  );
  assert.deepEqual(t.reqs.draft.items.map((r) => r.text), R3.map((r) => r.text), '채택 전에는 초안이 그대로');

  assert.throws(() => approve(runner, t), /채택\/거절하지 않은 변경/);
  assert.throws(() => runner.act(t.id, 'req-revise', { text: '또' }), /먼저 채택하거나 거절/);
  adopt(runner, t.id, 'REQ-3', true);
  adopt(runner, t.id, 'REQ-4', true);
  adopt(runner, t.id, 'REQ-1', true);
  assert.equal(t.reqs.draft.items[0].text, 'add(a,b)는 a와 b의 합을 돌려준다');
  adopt(runner, t.id, 'REQ-1', false);
  assert.equal(t.reqs.draft.items[0].text, R3[0].text, '거절로 바꾸면 원문으로 돌아감');
  assert.equal(t.reqs.draft.items.find((r) => r.id === 'REQ-2').on, false, '체크 해제 상태 유지');
  assert.equal(stagesOf(agent, 'plan').length, 0, '승인 전 계획 호출 없음');

  approve(runner, t);
  assert.deepEqual(t.reqs.approved[0].items, [R3[0], { id: 'REQ-4', text: '음수 입력도 처리한다' }]);
  assert.deepEqual(t.reqs.approved[0].revisions[0].adopted, ['REQ-3:remove', 'REQ-4:add']);
  assert.deepEqual(t.reqs.approved[0].revisions[0].rejected, ['REQ-1:edit']);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  assert.deepEqual(t.pendingPlan.errors, []);
});

test('오래된 초안 번호나 번호 없는 승인은 거부하고 계획을 부르지 않는다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut(R3.slice(0, 2))], plan: [{ items: [item()], notes: '' }] },
  );
  await runner.kick(t.id);
  const seen = t.reqs.draft.rev;
  toggle(runner, t.id, 'REQ-2', false); // 다른 화면에서 바뀜
  assert.throws(() => runner.act(t.id, 'intent-approve', { rev: seen }), /최신 초안/);
  assert.throws(() => runner.act(t.id, 'intent-approve', {}), /최신 초안/);
  toggle(runner, t.id, 'REQ-1', false);
  assert.throws(() => approve(runner, t), /남은 요구가 없음/);
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
  assert.equal(stagesOf(agent, 'plan').length, 0);
  toggle(runner, t.id, 'REQ-1', true);
  approve(runner, t);
  assert.deepEqual(t.reqs.approved[0].items, [R3[0]]);
});

test('승인 뒤 계획·재계획·구현·린트 수정·문서 프롬프트 어디에도 삭제한 요구가 없다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' }],
      implement: [
        impl((r) => write(r, 'add.js', 'a\n')),
        impl((r) => write(r, 'add.js', 'function add(a, b) { var x = 0; return a + b }\n')),
      ],
      replan: [{ reason: '다시 나눔', items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' }],
      'lint-fix': [impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n'))],
      docs: [
        (call) => {
          write(call.cwd, 'docs/add.md', fs.readFileSync(path.join(templatesDir, 'tech-note.md'), 'utf8'));
          return { summary: '씀' };
        },
      ],
    },
    { maxFailures: 1, lint: "! grep -n 'var ' add.js", docTemplate: 'tech-note.md', docOutput: 'docs/add.md' },
  );
  await runner.kick(t.id);
  toggle(runner, t.id, 'REQ-2', false);
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', '실패 1회로 재계획');
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-5), null, 1));

  const after = agent.calls.slice(1);
  assert.deepEqual([...new Set(after.map((c) => c.stage))].sort(), ['docs', 'implement', 'lint-fix', 'plan', 'replan']);
  for (const c of after) {
    assert.doesNotMatch(c.prompt, /REQ-2|TypeError/, `${c.stage} 프롬프트에 삭제한 요구가 들어감`);
    assert.match(c.prompt, /REQ-1: add\(a,b\)/, `${c.stage} 프롬프트가 승인본을 읽지 않음`);
  }
});

test('요구 버전 이력은 서버 재시작 뒤에도 남고, 예전 작업 JSON은 새 구조로 읽힌다', async () => {
  const { runner, store, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' }],
      replan: [{ reason: 'REQ-3 빠짐', items: [item({ reqs: ['REQ-1'] })], notes: '' }],
    },
  );
  await runner.kick(t.id);
  toggle(runner, t.id, 'REQ-2', false);
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  runner.act(t.id, 'req-change'); // 계획 확인 중: 바로 요구 확인으로
  assert.equal(t.phase, 'intent_review');
  assert.equal(t.pendingPlan, null);
  toggle(runner, t.id, 'REQ-3', false);
  approve(runner, t);
  assert.equal(t.phase, 'replanning', '요구 변경으로 연 초안을 승인하면 재계획');
  await runner.kick(t.id);

  // 예전 형식(t.intent.reqs) 작업 두 개를 같은 data 폴더에 넣는다
  const legacy = (id, phase) => ({
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    phase,
    paused: phase === 'running',
    intent: { restatement: 'r', reqs: [{ id: 'REQ-1', text: 'a' }, { id: 'REQ-2', text: 'b' }], assumptions: [], questions: [] },
    plan: { version: phase === 'running' ? 1 : 0, history: [] },
    items: [],
    feedback: [],
    events: [],
  });
  for (const [id, phase] of [['legacy-run', 'running'], ['legacy-review', 'intent_review']]) {
    fs.writeFileSync(path.join(store.tasksDir, `${id}.json`), JSON.stringify(legacy(id, phase)));
  }

  const store2 = new Store(store.dir);
  const t2 = store2.get(t.id);
  assert.deepEqual(t2.reqs.approved.map((v) => v.version), [1, 2]);
  assert.deepEqual(t2.reqs.approved[0].items, [R3[0], R3[2]]);
  assert.deepEqual(t2.reqs.approved[1].items, [R3[0]]);
  assert.deepEqual(t2.reqs.approved[1].diff.map((c) => `${c.id}:${c.kind}`), ['REQ-3:remove']);
  assert.ok(t2.reqs.approved[1].at);

  const run = store2.get('legacy-run');
  assert.equal(run.intent.reqs, undefined);
  assert.deepEqual(run.reqs.approved[0].items, [{ id: 'REQ-1', text: 'a' }, { id: 'REQ-2', text: 'b' }]);
  const rev = store2.get('legacy-review');
  assert.deepEqual(rev.reqs.approved, []);
  assert.deepEqual(rev.reqs.draft.items.map((r) => `${r.id}:${r.on}`), ['REQ-1:true', 'REQ-2:true']);
  const runner2 = new Runner({ store: store2, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  assert.throws(() => runner2.act('legacy-review', 'intent-approve', { rev: rev.reqs.draft.rev - 1 }), /최신 초안/);
  toggle(runner2, 'legacy-review', 'REQ-2', false);
  assert.equal(rev.reqs.draft.items[1].on, false);
});

test('실행 중 요구 변경: 단계 경계에서 요구 확인 → 재승인 → 재계획 승인 → 계속, 영향받은 완료 항목만 고정 해제', async () => {
  const box = {};
  const reqs = [
    { id: 'REQ-1', text: 'add 함수' },
    { id: 'REQ-2', text: 'sub 함수' },
    { id: 'REQ-3', text: 'mul 함수' },
  ];
  const step = (id, f, word, r) => item({ id, title: word, reqs: [r], verify: `grep -q '${word}' ${f}` });
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(reqs)],
      plan: [{ items: [step('T1', 'f1.js', 'add v1', 'REQ-1'), step('T2', 'f2.js', 'sub', 'REQ-2'), step('T3', 'f3.js', 'mul', 'REQ-3')], notes: '' }],
      implement: [
        impl((r) => write(r, 'f1.js', 'add v1\n')),
        impl((r) => write(r, 'f2.js', 'sub\n')),
        impl((r, call) => {
          write(r, 'f3.js', 'mul\n');
          runner.act(call.task.id, 'req-change'); // 사용자가 구현 도중 "요구 변경"을 누름
          box.phaseDuring = call.task.phase;
          assert.throws(() => runner.act(call.task.id, 'req-change'), /이미 요구 변경/);
        }),
        impl((r) => write(r, 'f1.js', 'add v2\n')),
      ],
      'intent-revise': [
        () => ({ reqs: [{ id: 'REQ-1', text: 'add 함수 (정수만)' }, reqs[1], reqs[2]], notes: 'REQ-1 문구 변경' }),
      ],
      replan: [{ reason: 'REQ-1이 바뀌고 REQ-3이 빠짐', items: [step('T1', 'f1.js', 'add v2', 'REQ-1')], notes: '' }],
    },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);

  assert.equal(box.phaseDuring, 'running', '진행 중인 단계는 끝까지 돈다');
  assert.equal(t.phase, 'intent_review');
  assert.equal(t.items.find((i) => i.id === 'T3').stage, 'verify', 'T3 구현 호출은 끝난 뒤 멈춤');
  assert.deepEqual(t.reqs.draft.items, reqs.map((r) => ({ ...r, on: true })), '현재 승인본을 초안으로 엶');
  const t2DoneAt = t.items.find((i) => i.id === 'T2').doneAt;

  runner.act(t.id, 'req-revise', { text: 'REQ-1은 정수만 받게' });
  await runner.kick(t.id);
  adopt(runner, t.id, 'REQ-1', true);
  toggle(runner, t.id, 'REQ-3', false);
  await runner.kick(t.id);
  assert.equal(stagesOf(agent, 'replan').length, 0, '요구 승인 전 재계획 호출 없음');
  approve(runner, t);
  assert.equal(t.phase, 'replanning');
  assert.equal(t.reqs.approved.at(-1).version, 2);
  assert.equal(t.items.find((i) => i.id === 'T1').stage, 'pending', '바뀐 REQ-1에 연결된 완료 항목은 고정 해제');
  assert.equal(t.items.find((i) => i.id === 'T2').stage, 'done', '연결 안 된 완료 항목은 유지');

  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', '재계획도 사용자 승인을 기다림');
  const rp = stagesOf(agent, 'replan')[0].prompt;
  const frozen = rp.split('## 완료된 항목')[1].split('\n## ')[0];
  assert.match(frozen, /T2/);
  assert.doesNotMatch(frozen, /T1/);
  assert.doesNotMatch(rp, /REQ-3|mul 함수/);
  assert.match(rp, /add 함수 \(정수만\)/);

  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-5), null, 1));
  assert.deepEqual(t.items.map((i) => i.id), ['T2', 'T1']);
  assert.equal(t.items[0].doneAt, t2DoneAt);
  const t1Impl = agent.calls.filter((c) => c.stage === 'implement' && c.item === 'T1');
  assert.equal(t1Impl.length, 2, 'T1은 다시 구현됨');
  assert.equal(t1Impl[1].resume, null, '바뀐 요구에 연결된 항목은 이전 세션을 이어 쓰지 않음');
  assert.equal(t.plan.version, 2);
});

// ───────────── M0 검토 수정 1차 재현 테스트 ─────────────

const DELETED = /REQ-2|TypeError/;

test('수정1: 재진술·계획 재시도 프롬프트에 삭제한 요구가 다시 들어가지 않는다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [{ ...intentOut(R3), restatement: '덧셈 함수를 만든다. REQ-2: 숫자가 아니면 TypeError를 던진다' }],
      plan: [
        { items: [item({ title: 'REQ-2 TypeError 처리 포함', reqs: ['REQ-1', 'REQ-2', 'REQ-3'] })], notes: '' },
        { items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' },
      ],
    },
  );
  await runner.kick(t.id);
  toggle(runner, t.id, 'REQ-2', false);
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const after = agent.calls.slice(1);
  assert.equal(after.length, 2);
  for (const c of after) assert.doesNotMatch(c.prompt, DELETED, `${c.stage} 프롬프트에 삭제한 요구`);
  assert.match(after[1].prompt, /승인본에 없는 요구 ID/, '재시도 이유는 삭제 ID 없이 전달');
  const chk = t.events.find((e) => e.type === 'check' && e.stage === 'plan');
  assert.match(chk.detail, /없는 요구사항 REQ-2/, '사용자에게 보이는 검사 오류는 그대로');
});

test('수정1: 요구 변경 뒤 재계획 문맥에 삭제한 요구에 연결된 항목 내용이 남지 않는다', async () => {
  const reqs = [
    { id: 'REQ-1', text: 'add 함수' },
    { id: 'REQ-2', text: '숫자가 아니면 TypeError' },
  ];
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(reqs)],
      plan: [
        {
          items: [
            item({ id: 'T1', title: 'add', reqs: ['REQ-1'], verify: "grep -q add f1.js" }),
            item({ id: 'T2', title: 'REQ-2 TypeError 검사', reqs: ['REQ-2'], verify: 'grep -q TypeError f2.js' }),
          ],
          notes: '',
        },
      ],
      implement: [
        impl((r) => write(r, 'f1.js', 'add\n')),
        impl((r, call) => {
          write(r, 'f2.js', 'x\n');
          runner.act(call.task.id, 'req-change');
        }),
      ],
      replan: [{ reason: 'REQ 정리', items: [], notes: '' }],
    },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
  toggle(runner, t.id, 'REQ-2', false);
  const mark = agent.calls.length;
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const after = agent.calls.slice(mark);
  assert.deepEqual(after.map((c) => c.stage), ['replan']);
  for (const c of after) assert.doesNotMatch(c.prompt, DELETED, `${c.stage} 프롬프트에 삭제한 요구`);
});

test('수정1: 수정안으로 삭제를 제안받아 전부 채택해도 삭제 전 대화가 담긴 세션은 이어 쓰지 않는다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      'intent-revise': [() => ({ reqs: [R3[0], R3[2]], notes: 'REQ-2 뺌' })],
      plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' }],
    },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'req-revise', { text: 'REQ-2 빼줘' });
  await runner.kick(t.id);
  adopt(runner, t.id, 'REQ-2', true);
  approve(runner, t);
  await runner.kick(t.id);
  const plan = stagesOf(agent, 'plan')[0];
  assert.equal(plan.resume, null, '삭제된 요구를 본 세션을 이어 쓰지 않음');
  for (const c of agent.calls.slice(2)) assert.doesNotMatch(c.prompt, DELETED);
});

test('수정3: 첫 계획 승인 대기에서 요구를 바꾸면 보류한 계획을 문맥으로 재계획하고, 새 계획 승인 전 구현하지 않는다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      plan: [
        {
          items: [
            item({ id: 'T1', title: 'add 보류안', reqs: ['REQ-1', 'REQ-2'] }),
            item({ id: 'T2', title: '결과 기록 보류안', reqs: ['REQ-3'], verify: 'true' }),
          ],
          notes: '',
        },
      ],
      replan: [{ reason: 'REQ-3 빠짐', items: [item({ id: 'T1', reqs: ['REQ-1', 'REQ-2'] })], notes: '' }],
      implement: [impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n'))],
    },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  runner.act(t.id, 'req-change');
  toggle(runner, t.id, 'REQ-3', false);
  approve(runner, t);
  assert.equal(t.phase, 'replanning');
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  assert.equal(t.pendingPlan.kind, 'replan');
  assert.equal(stagesOf(agent, 'plan').length, 1, '초기 계획을 다시 부르지 않음');
  const rp = stagesOf(agent, 'replan')[0].prompt;
  assert.match(rp, /보류한 계획안/);
  assert.match(rp, /add 보류안/, '보류한 첫 계획이 재계획 문맥에 들어감');
  assert.doesNotMatch(rp, /REQ-3|결과 기록|로그로 남긴다/, '삭제된 요구에 연결된 보류 항목 내용은 빠짐');
  assert.equal(stagesOf(agent, 'implement').length, 0, '새 계획 승인 전 구현 0회');
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
});

/** T1(REQ-1), T2(REQ-2) 두 항목. T2 구현 도중 사용자가 요구 변경을 누른다. */
function changeMidRun(extra = {}) {
  const reqs = [
    { id: 'REQ-1', text: 'add 함수' },
    { id: 'REQ-2', text: 'sub 함수' },
  ];
  const box = {};
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(reqs)],
      plan: [
        {
          items: [
            item({ id: 'T1', title: 'add', reqs: ['REQ-1'], verify: 'grep -q add f1.js' }),
            item({ id: 'T2', title: 'sub', reqs: ['REQ-2'], verify: 'grep -q sub f2.js' }),
          ],
          notes: '',
        },
      ],
      implement: [
        impl((r) => write(r, 'f1.js', 'add\n')),
        impl((r, call) => {
          write(r, 'f2.js', 'sub\n');
          box.runner.act(call.task.id, 'req-change');
        }),
        impl((r) => write(r, 'f2.js', 'sub\n')),
      ],
      ...extra,
    },
  );
  box.runner = s.runner;
  return { ...s, reqs };
}

test('수정4: 같은 내용으로 승인해도 승인 이력과 거절 결정이 남고, 재계획 승인을 거쳐야 실행이 이어진다', async () => {
  const { runner, agent, t, reqs } = changeMidRun({
    'intent-revise': [() => ({ reqs: [{ id: 'REQ-1', text: 'add 함수 (정수)' }, reqs[1]], notes: '' })],
    replan: [{ reason: '같음', items: [item({ id: 'T2', title: 'sub', reqs: ['REQ-2'], verify: 'grep -q sub f2.js' })], notes: '' }],
  });
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
  runner.act(t.id, 'req-revise', { text: 'REQ-1 정수만' });
  await runner.kick(t.id);
  adopt(runner, t.id, 'REQ-1', false);
  const impls = stagesOf(agent, 'implement').length;
  approve(runner, t);
  assert.equal(t.reqs.approved.length, 2, '같은 내용도 승인 기록을 남김');
  const v2 = t.reqs.approved[1];
  assert.equal(v2.version, 2);
  assert.ok(v2.at);
  assert.deepEqual(v2.diff, []);
  assert.deepEqual(v2.items, reqs);
  assert.deepEqual(v2.revisions[0].rejected, ['REQ-1:edit']);
  assert.equal(t.phase, 'replanning', '바로 실행으로 돌아가지 않음');
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  assert.equal(stagesOf(agent, 'implement').length, impls, '계획 재승인 전 구현 없음');
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
});

test('수정4: "요구 변경 취소"는 버전을 만들지 않고 하던 단계로 돌아간다', async () => {
  const { runner, agent, t } = changeMidRun();
  await runner.kick(t.id);
  assert.throws(() => cancelChange(runner, t.id), /요구 변경으로 연 초안이 아님/);
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
  toggle(runner, t.id, 'REQ-2', false);
  cancelChange(runner, t.id);
  assert.equal(t.reqs.draft, null);
  assert.equal(t.reqs.approved.length, 1, '취소하면 새 버전 없음');
  assert.equal(t.phase, 'running');
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
  assert.equal(stagesOf(agent, 'replan').length, 0);
  assert.ok(t.events.some((e) => /요구 변경 취소/.test(e.summary)));
});

test('수정4: 계획 확인 중 요구 변경을 취소하면 보류한 계획안이 그대로 돌아온다', async () => {
  const { runner, t } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [{ items: [item()], notes: '메모' }] });
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  const held = t.pendingPlan;
  runner.act(t.id, 'req-change');
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
  assert.deepEqual(t.pendingPlan, held);
});

test('수정5: 의도 응답의 중복 ID는 겹치지 않는 ID로 바꾸고, 행마다 따로 삭제·비교된다', async () => {
  const dup = [
    { id: 'REQ-1', text: 'a' },
    { id: 'REQ-2', text: 'b' },
    { id: 'REQ-2', text: 'c' },
    { id: 'REQ-3', text: 'd' },
  ];
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(dup)],
      'intent-revise': [() => ({ reqs: [{ id: 'REQ-1', text: 'a' }, { id: 'REQ-4', text: 'c2' }, { id: 'REQ-3', text: 'd' }], notes: '' })],
      plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-3', 'REQ-4'] })], notes: '' }],
    },
  );
  await runner.kick(t.id);
  const ids = t.reqs.draft.items.map((r) => r.id);
  assert.equal(new Set(ids).size, 4, `ID가 겹침: ${ids}`);
  const third = t.reqs.draft.items[2];
  assert.equal(third.text, 'c');
  toggle(runner, t.id, 'REQ-2', false);
  assert.deepEqual(t.reqs.draft.items.map((r) => r.on), [true, false, true, true], '둘째 행만 해제됨');
  runner.act(t.id, 'req-revise', { text: 'c를 c2로' });
  await runner.kick(t.id);
  assert.deepEqual(
    t.reqs.draft.pending.changes.map((c) => `${c.id}:${c.kind}`),
    ['REQ-1:same', `${third.id}:edit`, 'REQ-3:same'],
    '해제한 행은 비교에서 빠지고 셋째 행만 문장 변경',
  );
  adopt(runner, t.id, third.id, true);
  approve(runner, t);
  assert.deepEqual(t.reqs.approved[0].items, [{ id: 'REQ-1', text: 'a' }, { id: third.id, text: 'c2' }, { id: 'REQ-3', text: 'd' }]);
  assert.ok(stagesOf(agent, 'intent-revise').length === 1);
});

test('수정7: 예전 형식의 빈 의도 초안도 재시작 뒤 편집 가능한 초안이 되고, 수정 요청으로 요구를 추가할 수 있다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const dir = tmp('todo-data-');
  fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'tasks', 'legacy-empty.json'),
    JSON.stringify({
      id: 'legacy-empty',
      createdAt: '2026-01-01T00:00:00.000Z',
      repo,
      request: '덧셈',
      config: {},
      phase: 'intent_review',
      paused: false,
      intent: { restatement: 'r', reqs: [], assumptions: [], questions: [] },
      plan: { version: 0, history: [] },
      items: [],
      feedback: [],
      events: [],
    }),
  );
  const store = new Store(dir);
  const t = store.get('legacy-empty');
  assert.ok(t.reqs.draft, '빈 목록도 초안');
  assert.deepEqual(t.reqs.draft.items, []);
  const agent = new FakeAgent({ 'intent-revise': [() => ({ reqs: [{ id: 'REQ-1', text: '새 요구' }], notes: '' })] });
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  runner.act(t.id, 'req-revise', { text: '덧셈 요구를 추가해 줘' });
  await runner.kick(t.id);
  assert.deepEqual(t.reqs.draft.pending.changes.map((c) => `${c.id}:${c.kind}`), ['REQ-1:add']);
  adopt(runner, t.id, 'REQ-1', true);
  approve(runner, t);
  assert.deepEqual(t.reqs.approved[0].items, [{ id: 'REQ-1', text: '새 요구' }]);
});

// ───────────── M0 재검토 1차 수정 (수정 2차) 재현 테스트 ─────────────

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const flush = () => new Promise((r) => setImmediate(r));

test('수정2차-2: 요구 버전이 바뀌면 이전 재계획 사유·실패 이력·보류안은 에이전트에 보내지 않고, 사용자 기록에는 남긴다', async () => {
  const reqs = [
    { id: 'REQ-1', text: 'add 함수' },
    { id: 'REQ-2', text: '숫자가 아니면 TypeError' },
  ];
  const t2 = (over) => item({ id: 'T2', title: 'TypeError 검사', reqs: ['REQ-2'], verify: "echo 'REQ-2 TypeError 미구현'; false", ...over });
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(reqs)],
      plan: [{ items: [item({ id: 'T1', title: 'add', reqs: ['REQ-1'], verify: 'grep -q add f1.js' }), t2()], notes: '' }],
      implement: [impl((r) => write(r, 'f1.js', 'add\n')), impl((r) => write(r, 'f2.js', 'x\n'))],
      replan: [
        { reason: 'REQ-2 TypeError 검사가 계속 실패', items: [t2({ title: 'REQ-2 TypeError 다시' })], notes: '' },
        { reason: '정리', items: [], notes: '' },
      ],
    },
    { maxFailures: 1 },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', 'T2 실패 → 재계획 승인 대기');
  assert.match(JSON.stringify(t.replan.history), /REQ-2 TypeError 미구현/);

  runner.act(t.id, 'req-change');
  toggle(runner, t.id, 'REQ-2', false);
  const mark = agent.calls.length;
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const after = agent.calls.slice(mark);
  assert.deepEqual(after.map((c) => c.stage), ['replan']);
  for (const c of after) {
    assert.doesNotMatch(c.prompt, /REQ-2|TypeError/, '폐기한 요구의 ID·문구·검사 명령·실패 출력이 없어야 함');
    assert.match(c.prompt, /REQ-1: add 함수/);
  }
  // 사용자용 원본 기록은 보존
  assert.match(t.replan.prior.reason, /T2/);
  assert.match(JSON.stringify(t.replan.prior.history), /REQ-2 TypeError 미구현/);
  assert.ok(t.events.some((e) => /T2가 1회 실패함/.test(e.summary)));
});

test('수정2차-2: 문장이 바뀐 요구에 연결된 보류안 항목은 이전 제목·검사 명령 없이 새 문구 기준으로 재계획한다', async () => {
  const reqs = [
    { id: 'REQ-1', text: 'add 함수' },
    { id: 'REQ-2', text: '문자열 입력 허용' },
  ];
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(reqs)],
      plan: [
        {
          items: [
            item({ id: 'T1', title: 'add 구현', reqs: ['REQ-1'], verify: 'grep -q add add.js' }),
            item({ id: 'T2', title: '문자열 허용 처리', reqs: ['REQ-2'], verify: 'grep -q 허용 add.js' }),
          ],
          notes: '',
        },
      ],
      'intent-revise': [() => ({ reqs: [reqs[0], { id: 'REQ-2', text: '문자열 입력 거부' }], notes: '' })],
      replan: [{ reason: 'REQ-2 바뀜', items: [item({ id: 'T1', reqs: ['REQ-1', 'REQ-2'] })], notes: '' }],
    },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  runner.act(t.id, 'req-change');
  runner.act(t.id, 'req-revise', { text: '문자열은 거부로' });
  await runner.kick(t.id);
  adopt(runner, t.id, 'REQ-2', true);
  approve(runner, t);
  await runner.kick(t.id);
  const rp = stagesOf(agent, 'replan')[0].prompt;
  assert.match(rp, /REQ-2: 문자열 입력 거부/);
  assert.match(rp, /add 구현/, '바뀌지 않은 요구의 보류 항목은 그대로 참고');
  assert.doesNotMatch(rp, /허용/, '바뀌기 전 문구에 맞춘 제목·검사 명령이 없어야 함');
});

test('수정2차-3: 예전 JSON을 옮길 때 계획 세션을 끊어, 삭제 뒤 계획이 새 세션에서 시작한다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const dir = tmp('todo-data-');
  fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
  const legacy = (id, phase) => ({
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    repo,
    request: '덧셈',
    config: {},
    phase,
    paused: true,
    planSession: 'legacy',
    intent: { restatement: 'r', reqs: [{ id: 'REQ-1', text: 'add 함수' }, { id: 'REQ-2', text: 'TypeError 던짐' }], assumptions: [], questions: [] },
    plan: { version: phase === 'running' ? 1 : 0, history: [] },
    items: [],
    feedback: [],
    events: [],
  });
  fs.writeFileSync(path.join(dir, 'tasks', 'lg-review.json'), JSON.stringify(legacy('lg-review', 'intent_review')));
  fs.writeFileSync(path.join(dir, 'tasks', 'lg-run.json'), JSON.stringify(legacy('lg-run', 'running')));
  const store = new Store(dir);
  assert.equal(store.get('lg-run').planSession, null);
  const t = store.get('lg-review');
  const agent = new FakeAgent({ plan: [{ items: [item({ reqs: ['REQ-1'] })], notes: '' }] });
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  toggle(runner, t.id, 'REQ-2', false);
  approve(runner, t);
  t.paused = false;
  await runner.kick(t.id);
  const plan = stagesOf(agent, 'plan')[0];
  assert.equal(plan.resume, null, '예전 의도 확인 세션을 이어 쓰지 않음');
  assert.doesNotMatch(plan.prompt, /REQ-2|TypeError/);
});

test('수정2차-4: 수정안 호출은 계획 세션과 다른 자기 세션을 쓰고, 취소 뒤 늦게 온 성공 응답은 상태를 바꾸지 않는다', async () => {
  const gate = deferred();
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-2', 'REQ-3'] })], notes: '' }],
      'intent-revise': [() => gate.promise],
    },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const held = structuredClone(t.pendingPlan);
  const planSession = t.planSession;
  runner.act(t.id, 'req-change');
  runner.act(t.id, 'req-revise', { text: 'REQ-1 문구를 바꿔' });
  const k = runner.kick(t.id);
  await flush();
  assert.equal(stagesOf(agent, 'intent-revise').length, 1, '수정안 호출이 진행 중');
  assert.notEqual(stagesOf(agent, 'intent-revise')[0].resume, planSession, '계획 세션을 이어 쓰지 않음');
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
  gate.resolve({ reqs: [{ id: 'REQ-1', text: '취소된 제안 문구' }], notes: '' });
  await k;
  assert.equal(t.phase, 'plan_review');
  assert.equal(t.reqs.draft, null);
  assert.deepEqual(t.pendingPlan, held);
  assert.equal(t.planSession, planSession, '계획 세션은 그대로');
  assert.doesNotMatch(JSON.stringify(t.reqs), /취소된 제안 문구/, '취소된 응답이 요구 상태에 남지 않음');
  assert.equal(t.reqs.approved.length, 1);
});

test('수정2차-4: 취소 뒤 늦게 온 실패 응답은 복원된 단계의 오류 횟수·차단 상태를 바꾸지 않는다 (두 번 반복)', async () => {
  const gates = [deferred(), deferred()];
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [{ items: [item()], notes: '' }],
      'intent-revise': gates.map((g) => () => g.promise),
    },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  const held = structuredClone(t.pendingPlan);
  for (const g of gates) {
    runner.act(t.id, 'req-change');
    runner.act(t.id, 'req-revise', { text: '바꿔' });
    const k = runner.kick(t.id);
    await flush();
    cancelChange(runner, t.id);
    g.reject(new Error('네트워크 오류'));
    await k;
    assert.equal(t.phase, 'plan_review');
    assert.equal(t.blockReason ?? null, null);
    assert.equal(t.agentErrors || 0, 0);
    assert.deepEqual(t.pendingPlan, held);
  }
  assert.equal(stagesOf(agent, 'intent-revise').length, 2);
});

test('수정2차-5: 큰 숫자 ID도 문자열 집합에서 비어 있는 번호를 골라 고유하게 만든다 (의도 응답·수정안)', async () => {
  const big = 'REQ-9007199254740992';
  const next = 'REQ-9007199254740993';
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut([{ id: big, text: 'a' }, { id: big, text: 'b' }])],
      'intent-revise': [
        () => ({
          reqs: [
            { id: big, text: 'a' },
            { id: next, text: 'c' },
            { id: next, text: 'd' },
          ],
          notes: '',
        }),
      ],
    },
  );
  await runner.kick(t.id);
  const ids = t.reqs.draft.items.map((r) => r.id);
  assert.equal(new Set(ids).size, 2, `의도 응답 ID가 겹침: ${ids}`);
  runner.act(t.id, 'req-revise', { text: 'c, d 추가' });
  await runner.kick(t.id);
  const pids = t.reqs.draft.pending.proposal.map((r) => r.id);
  assert.equal(new Set(pids).size, 3, `수정안 ID가 겹침: ${pids}`);
  for (const id of pids.slice(1)) assert.ok(!ids.includes(id), `새 요구가 초안 ID ${id}를 재사용`);
});

// ───────── 수정 3차 ─────────

test('수정3차-1: 다른 화면이 본 이전 수정안의 채택 요청은 거부되고, 지금 수정안의 변경은 미채택으로 남는다', async () => {
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut([{ id: 'REQ-1', text: '숫자 입력을 받는다' }])],
      'intent-revise': [
        { reqs: [{ id: 'REQ-1', text: '정수만 허용' }], notes: '' },
        { reqs: [{ id: 'REQ-1', text: '문자열만 허용' }], notes: '' },
      ],
    },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'req-revise', { text: '정수만' });
  await runner.kick(t.id);
  // 화면 A: 첫 수정안("정수만 허용")을 열어 둔다
  const screenA = { rev: t.reqs.draft.rev, token: t.reqs.draft.pending.token };
  // 화면 B: 거절하고 같은 REQ-1에 다른 수정안을 받는다
  adopt(runner, t.id, 'REQ-1', false);
  runner.act(t.id, 'req-revise', { text: '문자열만' });
  await runner.kick(t.id);
  assert.equal(t.reqs.draft.pending.changes[0].after, '문자열만 허용');
  const cur = { rev: t.reqs.draft.rev, token: t.reqs.draft.pending.token };
  // 화면 A의 채택 요청이 늦게 도착
  assert.throws(() => runner.act(t.id, 'req-adopt', { id: 'REQ-1', adopt: true, ...screenA }), /수정안|초안/);
  assert.throws(() => runner.act(t.id, 'req-adopt', { id: 'REQ-1', adopt: true, rev: cur.rev, token: screenA.token }), /수정안/, '번호만 맞고 표가 다르면 거부');
  assert.throws(() => runner.act(t.id, 'req-adopt', { id: 'REQ-1', adopt: true }), /초안/, '번호 없는 요청 거부');
  assert.equal(t.reqs.draft.items[0].text, '숫자 입력을 받는다', '보지 않은 변경이 초안에 들어가지 않음');
  assert.equal(t.reqs.draft.pending.changes[0].decision, null);
  // 지금 화면에서 본 번호·표로는 결정할 수 있다
  runner.act(t.id, 'req-adopt', { id: 'REQ-1', adopt: true, ...cur });
  assert.equal(t.reqs.draft.items[0].text, '문자열만 허용');
});

test('수정3차-1: 체크 해제도 화면이 본 초안 번호가 최신일 때만 받는다 (정수만)', async () => {
  const { runner, t } = setup({ 'README.md': 'x\n' }, { intent: [intentOut(R3)] });
  await runner.kick(t.id);
  const seen = t.reqs.draft.rev;
  toggle(runner, t.id, 'REQ-1', false); // 다른 화면
  assert.throws(() => runner.act(t.id, 'req-toggle', { id: 'REQ-2', on: false, rev: seen }), /초안/);
  assert.throws(() => runner.act(t.id, 'req-toggle', { id: 'REQ-2', on: false }), /초안/);
  assert.throws(() => runner.act(t.id, 'req-toggle', { id: 'REQ-2', on: false, rev: String(t.reqs.draft.rev) }), /초안/);
  assert.equal(t.reqs.draft.items.find((r) => r.id === 'REQ-2').on, true);
  toggle(runner, t.id, 'REQ-2', false);
  assert.equal(t.reqs.draft.items.find((r) => r.id === 'REQ-2').on, false);
});

test('수정3차-2: 이전 계획안을 본 화면의 승인은 새 재계획안을 승인하지 않고, 새 안은 승인 대기로 남는다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      plan: [{ items: [item({ id: 'T1', title: '첫 계획', reqs: ['REQ-1', 'REQ-2', 'REQ-3'] })], notes: '' }],
      replan: [{ reason: 'REQ-3 삭제', items: [item({ id: 'T1', title: '새 계획', reqs: ['REQ-1', 'REQ-2'] })], notes: '' }],
      implement: [impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n'))],
    },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const screenA = t.pendingPlan.id; // 화면 A가 첫 계획을 보고 있다
  assert.ok(screenA, '계획안마다 식별자가 있음');
  // 화면 B: 요구 삭제 → 재승인 → 새 재계획안
  runner.act(t.id, 'req-change');
  toggle(runner, t.id, 'REQ-3', false);
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  assert.equal(t.pendingPlan.kind, 'replan');
  assert.notEqual(t.pendingPlan.id, screenA, '새 계획안은 다른 식별자');
  // 화면 A의 승인 요청이 늦게 도착
  assert.throws(() => runner.act(t.id, 'plan-approve', { text: '', plan: screenA }), /계획안/);
  assert.throws(() => runner.act(t.id, 'plan-approve', { text: '' }), /계획안/, '식별자 없는 승인 거부');
  assert.equal(t.phase, 'plan_review', '새 안은 승인 대기 그대로');
  assert.equal(t.pendingPlan.kind, 'replan');
  assert.equal(t.plan.version, 0);
  assert.equal(stagesOf(agent, 'implement').length, 0);
  // 같은 이유로 이전 화면의 계획 반려도 새 안을 버리지 않는다
  assert.throws(() => runner.act(t.id, 'plan-reject', { text: '고쳐', plan: screenA }), /계획안/);
  assert.equal(t.phase, 'plan_review');
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
  assert.equal(t.plan.history[0].items[0].title, '새 계획');
});

test('수정3차-2: 식별자가 없는 예전 계획안도 읽을 때 식별자를 받아 승인할 수 있다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const dir = tmp('todo-data-');
  fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
  const old = {
    id: 'old-plan',
    createdAt: '2026-01-01T00:00:00.000Z',
    repo,
    request: '덧셈',
    config: {},
    phase: 'plan_review',
    paused: true,
    reqs: { rev: 3, seen: [], draft: null, approved: [{ version: 1, at: '2026-01-01T00:00:00.000Z', items: [{ id: 'REQ-1', text: 'add' }], diff: [], revisions: [] }] },
    pendingPlan: { kind: 'plan', items: [item()], errors: [], notes: '', reason: '', trigger: null },
    plan: { version: 0, history: [] },
    items: [],
    feedback: [],
    events: [],
  };
  fs.writeFileSync(path.join(dir, 'tasks', 'old-plan.json'), JSON.stringify(old));
  const store = new Store(dir);
  const t = store.get('old-plan');
  assert.ok(t.pendingPlan.id, '읽을 때 계획안 식별자를 붙임');
  const runner = new Runner({ store, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  planApprove(runner, t.id);
  assert.equal(t.phase, 'running');
});

test('수정3차-3: 승인 전에 대기하던 피드백 중 폐기된 요구를 가리키는 글은 에이전트에 보내지 않고 기록에 남기며, 나머지는 전달한다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut(R3)], plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' }] },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'feedback', { text: 'REQ-2의 오류 예시도 작성' });
  runner.act(t.id, 'feedback', { text: 'README에 사용법 추가' });
  toggle(runner, t.id, 'REQ-2', false);
  approve(runner, t);
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const p = stagesOf(agent, 'plan')[0].prompt;
  assert.doesNotMatch(p, /REQ-2|오류 예시/, '폐기된 요구를 가리키는 피드백이 계획에 들어가지 않음');
  assert.match(p, /README에 사용법 추가/, '유효한 피드백은 전달');
  const dropped = t.feedback.find((f) => f.text === 'REQ-2의 오류 예시도 작성');
  assert.ok(dropped, '사용자 기록에는 원문 그대로 남음');
  assert.equal(dropped.consumed, false);
  assert.ok(dropped.excluded, '제외 표시');
  assert.ok(t.events.some((e) => /피드백/.test(e.summary) && /REQ-2/.test(`${e.summary} ${e.detail || ''}`)), '제외했다는 기록');
  // 승인 뒤 승인본에 없는 요구를 가리키는 새 피드백은 받지 않는다 (요구 변경을 쓰도록)
  assert.throws(() => runner.act(t.id, 'feedback', { text: 'REQ-2도 다시 넣어' }), /요구 변경/);
  runner.act(t.id, 'feedback', { text: 'REQ-3 결과는 표로' });
  assert.equal(t.feedback.at(-1).text, 'REQ-3 결과는 표로');
});

test('수정3차-권고1: 수정안 호출은 대기 중인 피드백을 소모하지 않고, 피드백은 다음 계획 호출로 간다', async () => {
  const { runner, agent, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut(R3)],
      'intent-revise': [{ reqs: [...R3.slice(0, 1), { id: 'REQ-2', text: '음수도 더한다' }, R3[2]], notes: '' }],
      plan: [{ items: [item({ reqs: ['REQ-1', 'REQ-2', 'REQ-3'] })], notes: '' }],
    },
  );
  await runner.kick(t.id);
  runner.act(t.id, 'feedback', { text: '함수 이름은 add로' });
  runner.act(t.id, 'req-revise', { text: 'REQ-2 문구 수정' });
  await runner.kick(t.id);
  assert.doesNotMatch(stagesOf(agent, 'intent-revise')[0].prompt, /함수 이름은 add로/);
  assert.equal(t.feedback[0].consumed, false);
  adopt(runner, t.id, 'REQ-2', true);
  approve(runner, t);
  await runner.kick(t.id);
  assert.match(stagesOf(agent, 'plan')[0].prompt, /함수 이름은 add로/);
  assert.equal(t.feedback[0].consumedBy, 'plan');
});

test('수정3차-권고2: 수정안 호출이 연속 실패해 막혀도 요구 변경을 취소하고 하던 단계로 돌아갈 수 있다', async () => {
  const fail = () => Promise.reject(new Error('네트워크 오류'));
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [{ items: [item()], notes: '' }], 'intent-revise': [fail, fail] },
  );
  await runner.kick(t.id);
  approve(runner, t);
  await runner.kick(t.id);
  const held = structuredClone(t.pendingPlan);
  runner.act(t.id, 'req-change');
  runner.act(t.id, 'req-revise', { text: '바꿔' });
  await runner.kick(t.id);
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockedFrom, 'intent_revise');
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
  assert.deepEqual(t.pendingPlan, held);
  assert.equal(t.reqs.draft, null);
  assert.equal(t.blockReason ?? null, null);
  assert.equal(t.agentErrors || 0, 0);
  assert.equal(t.reqs.approved.length, 1, '새 버전 없음');
});

test('수정3차-권고4: 승인의 초안 번호는 정수만 받는다', async () => {
  const { runner, agent, t } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await runner.kick(t.id);
  const rev = t.reqs.draft.rev;
  for (const bad of [String(rev), [rev], rev + 0.5, ...(rev === 1 ? [true] : [])]) {
    assert.throws(() => runner.act(t.id, 'intent-approve', { rev: bad }), /초안/, `rev=${JSON.stringify(bad)}`);
  }
  assert.equal(t.phase, 'intent_review');
  assert.equal(stagesOf(agent, 'plan').length, 0);
});

test('수정3차-권고9: 피드백 머리말은 요구 목록을 바꾸지 않으며 요구 변경은 화면에서 한다고 알린다', async () => {
  const { runner, agent, t } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [{ items: [item()], notes: '' }] });
  await runner.kick(t.id);
  runner.act(t.id, 'feedback', { text: 'REQ-1은 빼도 됨' });
  approve(runner, t);
  await runner.kick(t.id);
  const p = stagesOf(agent, 'plan')[0].prompt;
  assert.match(p, /요구 목록은 바꾸지 않는다/);
  assert.match(p, /요구 변경은 화면에서/);
  assert.ok(t.reqs.approved.at(-1).items.some((r) => r.id === 'REQ-1'), '피드백으로 승인본이 바뀌지 않음');
});

// ───────── 수정 4차 ─────────

const GONE = /REQ-2|TypeError|오류 예시/;
const goodPlan = () => ({ items: [item({ reqs: ['REQ-1', 'REQ-3'] })], notes: '' });
const addImpl = () => impl((r) => write(r, 'add.js', 'function add(a, b) { return a + b }\n'));

/** REQ-2를 뺀 v1(REQ-1, REQ-3)을 승인하고 첫 계획 승인 대기까지 간다. */
async function withoutReq2(script) {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut(R3)], plan: [goodPlan()], ...script });
  await s.runner.kick(s.t.id);
  toggle(s.runner, s.t.id, 'REQ-2', false);
  approve(s.runner, s.t);
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'plan_review');
  return s;
}

test('수정4차-1: 요구 변경 화면에서 적은 피드백도 취소로 기존 승인본을 복원할 때 대조해, 삭제된 요구를 가리키는 글은 빼고 유효한 글만 전달한다 (astra·fable 재현)', async () => {
  const { runner, agent, t } = await withoutReq2({ plan: [goodPlan(), goodPlan()], implement: [addImpl()] });
  // 승인 뒤에는 거부되는 글이
  assert.throws(() => runner.act(t.id, 'feedback', { text: 'REQ-2의 오류 예시도 작성' }), /요구 변경/);
  runner.act(t.id, 'req-change');
  assert.equal(t.phase, 'intent_review');
  // 요구 변경 화면(초안 단계)에서는 받아들여진다
  runner.act(t.id, 'feedback', { text: 'REQ-2의 오류 예시도 작성' });
  runner.act(t.id, 'feedback', { text: 'README에 사용법 추가' });
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
  const before = agent.calls.length;
  // astra 경로: 복원된 계획에 수정 요청 → 다음 계획 호출
  runner.act(t.id, 'plan-reject', { text: '계획을 더 잘게 나눠', plan: t.pendingPlan.id });
  await runner.kick(t.id);
  // fable 경로: 승인 → 구현 호출
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  const after = agent.calls.slice(before);
  assert.deepEqual([...new Set(after.map((c) => c.stage))], ['plan', 'implement']);
  for (const c of after) assert.doesNotMatch(c.prompt, GONE, `${c.stage} 프롬프트에 삭제한 요구가 다시 들어감`);
  assert.match(after[0].prompt, /README에 사용법 추가/, '유효한 피드백은 전달');
  assert.match(after[0].prompt, /계획을 더 잘게 나눠/);
  const dropped = t.feedback.find((f) => f.text === 'REQ-2의 오류 예시도 작성');
  assert.equal(dropped.consumed, false, '원문은 미전달로 기록에 남음');
  assert.ok(dropped.excluded, '제외 표시');
  assert.ok(t.events.some((e) => /피드백 1건/.test(e.summary) && /취소/.test(e.summary)), '취소 때 뺐다는 기록');
});

test('수정4차-1: 요구 변경 중 "다시 이해시키기"로 의도 단계에 있는 동안 받은 피드백도 취소 때 걸러진다 (fable 재현)', async () => {
  const gate = deferred();
  const { runner, agent, t } = await withoutReq2({
    plan: [goodPlan()],
    implement: [addImpl()],
  });
  agent.script.intent = [() => gate.promise];
  runner.act(t.id, 'req-change');
  runner.act(t.id, 'intent-reject', { text: '처음부터 다시' });
  const k = runner.kick(t.id);
  await flush();
  assert.equal(t.phase, 'intent', '의도 확인 호출 중');
  runner.act(t.id, 'feedback', { text: 'REQ-2의 오류 예시도 작성' });
  runner.act(t.id, 'feedback', { text: 'README에 사용법 추가' });
  gate.resolve(intentOut(R3));
  await k;
  assert.equal(t.phase, 'intent_review');
  assert.ok(t.reqs.draft.resume, '요구 변경 초안 그대로');
  const before = agent.calls.length;
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
  planApprove(runner, t.id);
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review');
  const after = agent.calls.slice(before);
  assert.deepEqual(after.map((c) => c.stage), ['implement']);
  assert.doesNotMatch(after[0].prompt, GONE);
  assert.match(after[0].prompt, /README에 사용법 추가/);
  assert.ok(t.feedback.find((f) => f.text === 'REQ-2의 오류 예시도 작성').excluded);
});

test('수정4차-2: 오래된 화면의 "요구 변경 취소"는 거부되고, 다른 화면이 연 초안과 채택 결정은 그대로 남는다 (astra 재현)', async () => {
  const { runner, t } = await withoutReq2({
    'intent-revise': [{ reqs: [{ id: 'REQ-1', text: '정수 두 개를 더한다' }, R3[2]], notes: '' }],
  });
  runner.act(t.id, 'req-change');
  const screenA = t.reqs.draft.rev; // 화면 A: 변경 초안을 보고 있음
  // 화면 B: 취소 → 새 요구 변경 → 문장 수정 채택
  cancelChange(runner, t.id);
  runner.act(t.id, 'req-change');
  await runner.kick(t.id); // 단계 경계에서 새 변경 초안이 열림
  assert.equal(t.phase, 'intent_review');
  runner.act(t.id, 'req-revise', { text: 'REQ-1을 정수로' });
  await runner.kick(t.id);
  adopt(runner, t.id, 'REQ-1', true);
  const draftB = structuredClone(t.reqs.draft);
  assert.equal(draftB.items[0].text, '정수 두 개를 더한다');
  assert.notEqual(draftB.rev, screenA);
  // 화면 A의 취소가 늦게 도착
  assert.throws(() => runner.act(t.id, 'req-change-cancel', { rev: screenA }), /초안/);
  assert.throws(() => runner.act(t.id, 'req-change-cancel', {}), /초안/, '번호 없는 취소 거부');
  assert.throws(() => runner.act(t.id, 'req-change-cancel', { rev: String(draftB.rev) }), /초안/, '정수만');
  assert.equal(t.phase, 'intent_review');
  assert.deepEqual(t.reqs.draft, draftB, 'B의 초안·채택 결정이 그대로');
  // 최신 화면에서는 취소할 수 있다
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
  assert.equal(t.reqs.draft, null);
});

test('수정4차-2: 수정안 실패로 막힌 화면의 취소도 초안 번호를 대조한다', async () => {
  const fail = () => Promise.reject(new Error('네트워크 오류'));
  const { runner, t } = await withoutReq2({ 'intent-revise': [fail, fail] });
  runner.act(t.id, 'req-change');
  const old = t.reqs.draft.rev;
  runner.act(t.id, 'req-revise', { text: '바꿔' });
  await runner.kick(t.id);
  assert.equal(t.phase, 'blocked');
  assert.notEqual(t.reqs.draft.rev, old);
  assert.throws(() => runner.act(t.id, 'req-change-cancel', { rev: old }), /초안/);
  assert.throws(() => runner.act(t.id, 'req-change-cancel', {}), /초안/);
  assert.equal(t.phase, 'blocked', '막힘 그대로');
  assert.ok(t.reqs.draft);
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
});

test('수정5차: 요구 변경 중 "다시 이해시키기"로 받은 재진술은 취소하면 버려지고, 다음 계획 입력에 취소한 재진술·삭제 ID가 없다 (astra 재현)', async () => {
  const { runner, agent, t } = await withoutReq2({ plan: [goodPlan(), goodPlan()] });
  const before = structuredClone(t.intent);
  // 변경 중 의도 응답: 요구는 승인본 그대로(REQ-1, REQ-3)인데 재진술에 삭제한 요구를 담는다
  agent.script.intent = [
    { restatement: '두 수를 더하고 REQ-2의 오류 예시도 작성한다', reqs: [R3[0], R3[2]], assumptions: [], questions: [] },
  ];
  runner.act(t.id, 'req-change');
  runner.act(t.id, 'intent-reject', { text: '처음부터 다시' });
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
  assert.ok(t.reqs.draft.resume, '요구 변경 초안');
  const changeSession = stagesOf(agent, 'intent').at(-1) && t.planSession;
  cancelChange(runner, t.id);
  assert.equal(t.phase, 'plan_review');
  const restored = structuredClone(t.intent);
  const n = agent.calls.length;
  runner.act(t.id, 'plan-reject', { text: '더 잘게 나눠', plan: t.pendingPlan.id });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review');
  const next = agent.calls.slice(n);
  assert.deepEqual(next.map((c) => c.stage), ['plan']);
  assert.doesNotMatch(next[0].prompt, /두 수를 더하고|오류 예시|REQ-2|TypeError/, '취소한 재진술·삭제 요구가 계획 입력에 없음');
  assert.match(next[0].prompt, /더 잘게 나눠/);
  assert.notEqual(next[0].resume, changeSession, '취소한 재진술이 담긴 세션을 이어 쓰지 않음');
  assert.deepEqual(restored, before, '취소하면 변경 전 의도로 돌아감');
  assert.equal(t.reqs.approved.length, 1, '새 버전 없음');
});

test('수정4차-권고2: 승인본에 없는 ID를 가리키는 피드백 거부 문구는 ID 없이 내용으로 적으라고 안내한다', async () => {
  const { runner, t } = await withoutReq2({});
  assert.throws(() => runner.act(t.id, 'feedback', { text: 'REQ-2 때문에 넣은 코드는 지워' }), /ID 없이 내용으로/);
  assert.throws(() => runner.act(t.id, 'plan-reject', { text: 'REQ-2 코드 지워', plan: t.pendingPlan.id }), /ID 없이 내용으로/);
});
