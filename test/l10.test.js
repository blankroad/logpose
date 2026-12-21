// L10 계획 단계와 한도 제안: 구현 전 계획 → 사용자 승인 → 시작. 에이전트는 가짜(test/fake-agent.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readOnlyBoundary } from '../src/agents.js';
import * as E from '../src/engine.js';
import { approveLimits, suggestLimits } from '../src/limits.js';
import { buildPrompt, validateResult } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { load } from '../src/store.js';
import { validateTask } from '../src/taskfile.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { allMet, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const LP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'logpose', 'scripts', 'lp.mjs');
const H = { 'x-todo-client': '1', 'content-type': 'application/json' };

const planOk = (over = {}) => ({
  approach: '설계 A: 파일 c1.txt를 더한다',
  alternatives: [{ shape: '설계 B: 한 파일에 몰기', whyNot: '조건별로 나누기 어려움' }],
  files: [{ path: 'c1.txt', why: 'C1 결과' }],
  steps: [
    { conditions: ['C1', 'C2'], change: 'c1.txt를 쓴다', verify: '파일을 읽는다' },
    { conditions: ['C3', 'C4'], change: '시험', verify: 'npm test' },
  ],
  risks: ['경로가 겹칠 수 있음'],
  questions: [],
  size: 'small',
  rounds: 2,
  split: null,
  ...over,
});

const ready = (plan = planOk()) => ({
  plan: { result: plan },
  impl: { result: implOk('구현'), write: { 'c1.txt': '1' } },
  rev1: { result: allMet() },
  rev2: { result: allMet() },
  med: { result: medNone() },
});

const PLAN_ROLE = { kind: 'claude', model: 'claude-opus-5-5', effort: 'low' };
/** 계획 단계가 있는 작업 파일: 호출 시간만 고정, 회차·비용은 계획 뒤 제안 */
const planTask = (repo, over = {}) => {
  const base = taskFile(repo);
  return taskFile(repo, { roles: { ...base.roles, plan: PLAN_ROLE }, limits: { callTimeoutMin: 1 }, ...over });
};

const readArgs = (env) => (fs.existsSync(env.FAKE_ARGS) ? fs.readFileSync(env.FAKE_ARGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

function setup(scenario) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  return { root, repo, env, dataDir: env.LOGPOSE_DATA };
}

// ── C1: 작업 파일 ──
test('C1: roles.plan·plan 필드 검증 — 있으면 계획 단계, plan:false·roles.plan 없음이면 지금과 같음, 적은 한도는 고정', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  let r = validateTask(planTask(repo));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.task.plan, true);
  assert.deepEqual(r.task.roles.plan, PLAN_ROLE);
  assert.deepEqual(r.task.limitsFixed, ['callTimeoutMin']);
  assert.deepEqual(r.task.limits, { maxRounds: 3, maxUsd: 5, callTimeoutMin: 1 });

  r = validateTask(planTask(repo, { plan: false }));
  assert.equal(r.ok, true);
  assert.equal(Object.hasOwn(r.task, 'plan'), false);
  assert.equal(Object.hasOwn(r.task, 'limitsFixed'), false);

  r = validateTask(taskFile(repo));
  assert.equal(r.ok, true);
  assert.equal(Object.hasOwn(r.task, 'plan'), false);
  assert.equal(Object.hasOwn(r.task.roles, 'plan'), false);

  r = validateTask(planTask(repo, { plan: 'yes' }));
  assert.deepEqual(r.errors.map((e) => e.field), ['plan']);
  const bad = planTask(repo);
  bad.roles.plan = { kind: 'gpt', model: '' };
  r = validateTask(bad);
  assert.deepEqual(r.errors.map((e) => e.field).sort(), ['roles.plan.kind', 'roles.plan.model']);
});

// ── C2·C8(a): 계획 호출 → PLANNED ──
test('C8(a)·C2: roles.plan 있음 → 읽기 전용 계획 호출 하나 → PLANNED, 구현 호출 없음, 프로세스 없음', async () => {
  const s = setup(ready(planOk({ questions: ['어느 경로를 쓸까?'] })));
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  assert.deepEqual(st.calls.map((c) => [c.role, c.round, c.status]), [['plan', 0, 'ok']]);
  assert.equal(st.rounds.length, 0);
  assert.equal(st.runner, null);
  assert.equal(st.plan.call, 1);
  assert.equal(st.plan.approvedAt, null);
  assert.deepEqual(st.plan.result.questions, ['어느 경로를 쓸까?']);
  // 제안: 회차는 계획의 rounds, 호출 시간은 작업 파일에 고정
  assert.deepEqual(st.plan.suggestion.maxRounds, { value: 2, fixed: false, basis: '계획의 예상 회차 2 (규모 small)' });
  assert.deepEqual(st.plan.suggestion.callTimeoutMin, { value: 1, fixed: true, basis: '작업 파일에 고정' });
  assert.equal(st.plan.suggestion.maxUsd.fixed, false);

  const args = readArgs(s.env);
  assert.deepEqual(args.map((a) => a.role), ['plan']);
  const a = args[0];
  // claude: 검증과 같은 도구 묶음(읽기 전용) + git 쓰기 거부
  assert.equal(a.argv[a.argv.indexOf('--tools') + 1], 'Read,Bash,Glob,Grep');
  assert.ok(a.argv.includes('--disallowedTools'));
  assert.ok(!a.argv.join(' ').includes('Edit'));
  assert.equal(a.argv[a.argv.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(a.cwd, fs.realpathSync(st.workspace));
  // 지시문: 목적·완료 조건·비범위·소유 대상, 구현하지 않음, 사소하면 짧게, 반환 필드
  assert.match(a.prompt, /^\[logpose role=plan round=0 attempt=1\]/);
  for (const re of [/목적: 시험/, /- C1 \[review\] c1 파일/, /비범위: /, /소유 대상/, /## 할 일 \(계획\)/, /구현하지 않는다/, /사소한 작업이면/, /alternatives/, /split/]) assert.match(a.prompt, re);
});

test('C2: codex 계획 호출은 read-only 샌드박스', async () => {
  const s = setup(ready());
  const raw = planTask(s.repo);
  raw.roles.plan = { kind: 'codex', model: 'sol' };
  const { id } = E.createTask(raw, { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  const a = readArgs(s.env)[0];
  assert.equal(a.kind, 'codex');
  assert.equal(a.argv[a.argv.indexOf('-s') + 1], 'read-only');
});

test('C2: 계획 반환 검증 — 없는 조건 id·빠진 조건·회차 범위·빈 대안은 형식 오류', () => {
  const task = { conditions: ['C1', 'C2'].map((id) => ({ id, text: id, verify: 'review' })) };
  const ok = planOk({ steps: [{ conditions: ['C1', 'C2'], change: 'x', verify: 'y' }] });
  assert.equal(validateResult('plan', ok, { task }).ok, true);
  const errs = (o) => validateResult('plan', o, { task }).errors?.join('\n') ?? '';
  assert.match(errs({ ...ok, steps: [{ conditions: ['C1'], change: 'x', verify: 'y' }] }), /조건 C2를 다루는 단계가 없음/);
  assert.match(errs({ ...ok, steps: [{ conditions: ['C1', 'C2', 'C9'], change: 'x', verify: 'y' }] }), /없는 조건 id \("C9"\)/);
  assert.match(errs({ ...ok, rounds: 7 }), /rounds: 1~6/);
  assert.match(errs({ ...ok, rounds: 1.5 }), /rounds: integer/);
  assert.match(errs({ ...ok, alternatives: [] }), /alternatives: 버린 대안이 하나 이상/);
  assert.match(errs({ ...ok, size: 'huge' }), /size: small \| medium \| large/);
  assert.match(errs({ ...ok, extra: 1 }), /extra: 스키마에 없는 필드/);
});

// ── C8(e): 형식 오류 다시 → BLOCKED, 다시 시도 ──
test('C8(e): 계획 반환이 조건을 빠뜨리면 형식 오류로 한 번 다시, 또 틀리면 BLOCKED(형식 오류) — 다시 시도는 계획부터', async () => {
  const missing = planOk({ steps: [{ conditions: ['C1', 'C2', 'C3'], change: 'x', verify: 'y' }] });
  const s = setup({ ...ready(), plan: { result: missing } });
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  let st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.equal(st.blocked.role, 'plan');
  assert.match(st.blocked.reason, /조건 C4를 다루는 단계가 없음/);
  assert.deepEqual(st.calls.map((c) => [c.role, c.attempt, c.status]), [['plan', 1, 'invalid'], ['plan', 2, 'invalid']]);
  const args = readArgs(s.env);
  assert.match(args[1].prompt, /## 직전 반환의 형식 오류[\s\S]*조건 C4/);
  assert.ok(!args.some((a) => a.role === 'impl'));

  fs.writeFileSync(process.env.FAKE_SCENARIO, JSON.stringify(ready()));
  st = await E.retryTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  assert.equal(st.plan.call, 3);
});

// ── C4·C5·C8(b): 승인 → 확정 한도로 구현, 지시문에 계획 ──
test('C8(b)·C4·C5: approve(한도 수정) → 확정 한도를 기록하고 구현 시작, 구현 지시문에 계획, 검증 지시문에 계획 파일 목록', async () => {
  const s = setup(ready());
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  await E.runTask(id, { dataDir: s.dataDir });
  const ap = E.approveTask(id, { limits: { maxRounds: 4, maxUsd: 3.5 } }, { dataDir: s.dataDir });
  assert.equal(ap.status, 'RUNNING');
  assert.deepEqual(ap.task.limits, { maxRounds: 4, maxUsd: 3.5, callTimeoutMin: 1 });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(st.task.limits, { maxRounds: 4, maxUsd: 3.5, callTimeoutMin: 1 });
  assert.deepEqual(st.plan.limits, st.task.limits);
  assert.ok(Date.parse(st.plan.approvedAt) > 0);
  assert.deepEqual(st.calls.map((c) => c.role), ['plan', 'impl', 'check', ...st.calls.slice(3, 5).map((c) => c.role), 'med']);

  const args = readArgs(s.env);
  const impl = args.find((a) => a.role === 'impl').prompt;
  assert.match(impl, /## 승인된 계획/);
  assert.match(impl, /설계 A: 파일 c1\.txt를 더한다/);
  assert.match(impl, /"path": "c1\.txt"/);
  assert.match(impl, /c1\.txt를 쓴다/);
  assert.match(impl, /경로가 겹칠 수 있음/);
  assert.doesNotMatch(impl, /설계 B/, '버린 대안은 구현 지시문에 넣지 않는다');
  for (const role of ['rev1', 'rev2']) {
    const p = args.find((a) => a.role === role).prompt;
    assert.match(p, /## 승인된 계획의 바꿀 파일\n- c1\.txt — C1 결과\n이 목록에 없는 파일이 바뀌었으면 그 파일과 이유를 지적\(findings\)으로 낸다/);
  }
  assert.doesNotMatch(args.find((a) => a.role === 'med').prompt, /승인된 계획/);
  // 수정 지시문에도 계획이 들어간다
  const fix = buildPrompt('fix', { task: st.task, round: 2, fixes: [], plan: st.plan.result });
  assert.match(fix, /## 승인된 계획[\s\S]*설계 A/);
});

test('C4: 승인 본문 없이 approve하면 제안값, 고정 항목은 작업 파일 값', async () => {
  const s = setup(ready());
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const pl = await E.runTask(id, { dataDir: s.dataDir });
  const st = E.approveTask(id, {}, { dataDir: s.dataDir });
  assert.deepEqual(st.task.limits, { maxRounds: 2, maxUsd: pl.plan.suggestion.maxUsd.value, callTimeoutMin: 1 });
});

// ── C8(c): 계획 단계 없는 작업 ──
test('C8(c): plan:false·roles.plan 없음 → 바로 구현, 지시문은 계획 단계 없는 작업과 같다', async () => {
  const s = setup(ready());
  const a = E.createTask(planTask(s.repo, { plan: false, limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 1 } }), { dataDir: s.dataDir });
  const st1 = await E.runTask(a.id, { dataDir: s.dataDir });
  const b = E.createTask(taskFile(s.repo), { dataDir: s.dataDir });
  const st2 = await E.runTask(b.id, { dataDir: s.dataDir });
  for (const st of [st1, st2]) {
    assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
    assert.equal(st.calls[0].role, 'impl');
    assert.equal(st.plan, undefined);
    assert.equal(V.taskDetail(st).plan, null);
    assert.equal(V.listItem(st).phase, null);
  }
  const args = readArgs(s.env);
  assert.ok(!args.some((x) => x.role === 'plan'));
  const impls = args.filter((x) => x.role === 'impl').map((x) => x.prompt);
  assert.equal(impls.length, 2);
  assert.equal(impls[0], impls[1]);
  assert.doesNotMatch(impls[0], /승인된 계획/);
  for (const x of args.filter((y) => y.role === 'rev1' || y.role === 'rev2')) assert.doesNotMatch(x.prompt, /승인된 계획/);
});

// ── C8(f)·C3: 한도 제안 순수 함수 ──
const T0 = Date.parse('2026-12-01T00:00:00Z');
const call = (role, kind, model, usd, round, min = 1) => ({ role, kind, model, usd, round, status: 'ok', startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + min * 60_000).toISOString() });
const TASK = {
  roles: {
    plan: { kind: 'claude', model: 'claude-opus-5-5' },
    impl: { kind: 'claude', model: 'claude-opus-5-5' },
    rev1: { kind: 'claude', model: 'claude-opus-5-5' },
    rev2: { kind: 'codex', model: 'sol' },
    med: { kind: 'codex', model: 'sol' },
  },
  limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 20 },
  limitsFixed: [],
};

test('C8(f)·C3: 한도 제안 — 기록 있음: 역할별 같은 모델 평균 × 회차당 호출 × 회차 × 1.5 (+ 계획 비용), 최장 호출 × 2 올림', () => {
  const history = {
    tasks: [
      {
        id: 'T-0001',
        calls: [
          call('impl', 'claude', 'claude-opus-5-5', 1.0, 1, 3),
          call('fix', 'claude', 'claude-opus-5-5', 2.0, 2, 12.2),
          call('fix', 'claude', 'claude-opus-5-5', null, 2), // 비용 없음: 평균에서 뺀다(회차당 호출 수에는 센다)
          call('rev1', 'claude', 'claude-opus-5-5', 0.5, 1),
          call('rev1', 'claude', 'claude-opus-5-5', 0.5, 2),
          call('rev1', 'claude', 'claude-sonnet-5-5', 9, 1), // 다른 모델: 빼다
          call('rev2', 'codex', 'sol', null, 1, 8),
          call('check', 'shell', null, 0, 1, 50), // 셸 호출은 시간 기준에 넣지 않는다
        ],
      },
    ],
    broken: 0,
  };
  const s = suggestLimits({ task: TASK, plan: { rounds: 3, size: 'medium' }, history, spent: 0.2 });
  assert.deepEqual(s.maxRounds, { value: 3, fixed: false, basis: '계획의 예상 회차 3 (규모 medium)' });
  // 구현: 평균 1.5 × (3호출/2회차=1.5) × 3 × 1.5 = 10.125, 검증1: 0.5 × 1 × 3 × 1.5 = 2.25, 계획 0.2 → 12.575 → 12.58
  assert.equal(s.maxUsd.value, 12.58);
  assert.equal(s.maxUsd.fixed, false);
  assert.equal(
    s.maxUsd.basis,
    '지난 2건 claude-opus-5-5 구현 호출 평균 $1.50 × 1.5회/회차 × 3회차 × 1.5 (비용 없는 호출 1건 뺌) + 지난 2건 claude-opus-5-5 검증1 호출 평균 $0.50 × 1회/회차 × 3회차 × 1.5 · 계획 호출 $0.20 · codex 역할(검증2·중재) 비용은 알 수 없어 빠짐',
  );
  // 같은 모델(claude-opus-5-5, sol)의 최장 12.2분 × 2 = 24.4 → 25
  assert.deepEqual(s.callTimeoutMin, { value: 25, fixed: false, basis: '같은 모델 지난 6건 중 최장 12.2분(claude-opus-5-5) × 2 올림, 최소 20분' });
  // 최장이 짧으면 최소 20분
  const short = suggestLimits({ task: TASK, plan: { rounds: 1 }, history: { tasks: [{ id: 'T-1', calls: [call('impl', 'claude', 'claude-opus-5-5', 1, 1, 2)] }] } });
  assert.equal(short.callTimeoutMin.value, 20);
  assert.equal(short.maxUsd.value, 1.5);
  assert.match(short.maxUsd.basis, /검증1\(claude-opus-5-5\) 지난 기록 없음 — 근거 없음, 몫 뺌/);
});

test('C8(f)·C3: 한도 제안 — 기록 없음은 기본값과 근거 없음, 읽을 수 없는 기록은 근거에', () => {
  const s = suggestLimits({ task: TASK, plan: { rounds: 4, size: 'large' }, history: { tasks: [], broken: 2 } });
  assert.equal(s.maxRounds.value, 4);
  assert.deepEqual(s.maxUsd, { value: 5, fixed: false, basis: '지난 기록 없음 — 기본 구현 예산 $5.00 + 계획 호출 $0.00 · 구현(claude-opus-5-5) 지난 기록 없음 — 근거 없음, 몫 뺌 · 검증1(claude-opus-5-5) 지난 기록 없음 — 근거 없음, 몫 뺌 · codex 역할(검증2·중재) 비용은 알 수 없어 빠짐 · 읽을 수 없는 기록 2건 뺌' });
  assert.deepEqual(s.callTimeoutMin, { value: 20, fixed: false, basis: '같은 모델의 지난 호출 기록 없음 — 기본값 20분 · 읽을 수 없는 기록 2건 뺌' });
  const codexOnly = suggestLimits({ task: { ...TASK, roles: { impl: TASK.roles.rev2, rev1: TASK.roles.rev2, rev2: TASK.roles.rev2, med: TASK.roles.med } }, plan: { rounds: 1 } });
  assert.match(codexOnly.maxUsd.basis, /^claude 역할 없음 — 기본 구현 예산 \$5\.00 \+ 계획 호출 \$0\.00 · codex 역할\(구현·검증1·검증2·중재\) 비용은 알 수 없어 빠짐$/);
});

test('C8(f)·C3: 한도 제안 — 작업 파일에 적은 항목은 제안하지 않고 고정. 고정 회차로 비용을 계산', () => {
  const task = { ...TASK, limits: { maxRounds: 2, maxUsd: 1.25, callTimeoutMin: 20 }, limitsFixed: ['maxRounds', 'maxUsd'] };
  const history = { tasks: [{ id: 'T-1', calls: [call('impl', 'claude', 'claude-opus-5-5', 1, 1, 30)] }] };
  const s = suggestLimits({ task, plan: { rounds: 5 }, history });
  assert.deepEqual(s.maxRounds, { value: 2, fixed: true, basis: '작업 파일에 고정' });
  assert.deepEqual(s.maxUsd, { value: 1.25, fixed: true, basis: '작업 파일에 고정' });
  assert.deepEqual(s.callTimeoutMin, { value: 60, fixed: false, basis: '같은 모델 지난 1건 중 최장 30분(claude-opus-5-5) × 2 올림, 최소 20분' });
  const t2 = { ...TASK, limits: { maxRounds: 2, maxUsd: 5, callTimeoutMin: 20 }, limitsFixed: ['maxRounds'] };
  assert.match(suggestLimits({ task: t2, plan: { rounds: 5 }, history }).maxUsd.basis, /× 2회차 ×/);

  // 승인 본문: 적지 않은 항목은 제안값, 고정 항목을 다른 값으로 바꾸면 오류, 같은 값은 그대로
  assert.deepEqual(approveLimits(task, s, undefined), { ok: true, limits: { maxRounds: 2, maxUsd: 1.25, callTimeoutMin: 60 } });
  assert.deepEqual(approveLimits(task, s, { maxRounds: 2, callTimeoutMin: 9 }), { ok: true, limits: { maxRounds: 2, maxUsd: 1.25, callTimeoutMin: 9 } });
  assert.match(approveLimits(task, s, { maxUsd: 3 }).error, /limits\.maxUsd: 작업 파일에 고정된 한도라 바꿀 수 없음 \(1\.25\)/);
  assert.match(approveLimits(task, s, { callTimeoutMin: 0 }).error, /양수/);
  assert.match(approveLimits({ ...task, limitsFixed: [] }, s, { maxRounds: 1.5 }).error, /양수 정수/);
  assert.match(approveLimits(task, s, { foo: 1 }).error, /알 수 없는 한도/);
  assert.match(approveLimits(task, s, [1]).error, /객체/);
});

// ── C4·C8(d)(g): 서버 ──
async function api(base, p, { method = 'GET', body } = {}) {
  const r = await fetch(base + p, { method, headers: method === 'POST' ? H : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
async function until(base, id, pred, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await api(base, `/api/tasks/${id}`);
    if (r.status === 200 && pred(r.json)) return r.json;
    if (Date.now() > end) throw new Error(`대기 시간 초과: ${id} ${r.json?.status}`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

test('C8(d)·C4: approve — 고정 한도 변경·잘못된 값은 400, PLANNED가 아니면 409, 승인하면 202 뒤 확정 한도로 진행', async (t) => {
  const s = setup(ready());
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  let r = await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) });
  assert.equal(r.status, 201);
  const id = r.json.id;
  let d = await until(srv.url, id, (j) => j.status === 'PLANNED');
  assert.equal(d.statusText, '계획 승인 대기');
  assert.equal(d.phase, 'plan');
  assert.deepEqual(d.actions.map((a) => a.op), ['approve', 'abort']);
  assert.equal(d.plan.result.approach, planOk().approach);
  assert.deepEqual(d.plan.fixed, ['callTimeoutMin']);

  r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: { limits: { callTimeoutMin: 5 } } });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /고정된 한도라 바꿀 수 없음/);
  for (const body of [{ limits: { maxRounds: 0 } }, { limits: { maxUsd: '3' } }, { limits: { other: 1 } }, { limits: 3 }, [1]]) {
    r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(load(s.dataDir, id).status, 'PLANNED', '거부된 승인은 상태를 바꾸지 않는다');

  r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: { limits: { maxRounds: 2, maxUsd: 4 } } });
  assert.equal(r.status, 202);
  assert.deepEqual(r.json, { id, status: 'RUNNING', limits: { maxRounds: 2, maxUsd: 4, callTimeoutMin: 1 } });
  d = await until(srv.url, id, (j) => j.status === 'READY');
  assert.equal(d.maxRounds, 2);
  assert.ok(d.plan.approvedAt);
  r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: {} });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /READY 상태라 승인할 수 없음 \(PLANNED만\)/);
  r = await api(srv.url, '/api/tasks/T-0099/approve', { method: 'POST', body: {} });
  assert.equal(r.status, 404);

  // 계획 단계가 없는 작업도 409
  r = await api(srv.url, '/api/tasks', { method: 'POST', body: taskFile(s.repo) });
  await until(srv.url, r.json.id, (j) => j.status === 'READY');
  assert.equal((await api(srv.url, `/api/tasks/${r.json.id}/approve`, { method: 'POST', body: {} })).status, 409);
});

test('C8(g)·C4: 서버를 다시 띄워도 PLANNED로 남고(프로세스 없음), PLANNED에서 중단하면 ABORTED', async () => {
  const s = setup(ready());
  let srv = await startServer({ dataDir: s.dataDir, port: 0 });
  const r = await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) });
  const id = r.json.id;
  await until(srv.url, id, (j) => j.status === 'PLANNED');
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(srv.runs.size, 0, '계획 뒤 실행이 남지 않는다');
  await srv.close();

  srv = await startServer({ dataDir: s.dataDir, port: 0 });
  try {
    const list = await api(srv.url, '/api/tasks');
    assert.deepEqual(list.json.tasks.map((x) => [x.id, x.status, x.statusText, x.phase]), [[id, 'PLANNED', '계획 승인 대기', 'plan']]);
    const st = load(s.dataDir, id);
    assert.equal(st.status, 'PLANNED');
    assert.equal(st.runner, null);
    assert.equal(st.calls.filter((c) => c.status === 'running').length, 0);
    const ab = await api(srv.url, `/api/tasks/${id}/abort`, { method: 'POST', body: {} });
    assert.equal(ab.status, 200);
    assert.equal(ab.json.status, 'ABORTED');
    assert.equal((await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: {} })).status, 409);
  } finally {
    await srv.close();
  }
});

// ── C6·C8(h): 화면 ──
async function plannedState(planOver = {}) {
  const s = setup(ready(planOk(planOver)));
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  return { s, id, st };
}
const text = (h) => h.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

test('C8(h)·C6: PLANNED 화면 — 계획 전체, 질문 강조, 나누기 제안, 한도 입력(제안값)과 근거, 고정 항목, 승인하고 시작·중단, 단계 띠·목록의 계획', async () => {
  const { st } = await plannedState({ questions: ['기존 파일을 지워도 되나?'], split: 'C3·C4는 따로 하는 게 낫다', size: 'medium', rounds: 3 });
  const d = V.taskDetail(st);
  const main = R.dashboardParts(d, { open: new Set() }).join('\n');
  const t = text(main);
  assert.match(main, /class="planq"[^>]*>.*계획의 질문 1건/);
  assert.match(t, /기존 파일을 지워도 되나\?/);
  assert.match(t, /나누기 제안C3·C4는 따로 하는 게 낫다/);
  assert.match(t, /규모보통 · 예상 3회차/);
  assert.match(t, /고른 설계설계 A: 파일 c1\.txt를 더한다/);
  assert.match(t, /버린 대안설계 B: 한 파일에 몰기— 조건별로 나누기 어려움/);
  assert.match(t, /바꿀 파일 1개c1\.txt — C1 결과/);
  assert.match(t, /조건별 단계/);
  assert.match(t, /C1 C2c1\.txt를 쓴다파일을 읽는다/);
  assert.match(t, /C3 C4시험npm test/);
  assert.match(t, /위험경로가 겹칠 수 있음/);
  // 단계 띠: 계획 끝 · 승인 대기
  const strip = R.stageStrip(d);
  assert.match(strip, /<span class="r">계획<\/span><span class="chip done">계획[^<]*<\/span><span class="chip live">승인 대기<\/span>/);
  assert.equal(R.layoutClass(d), '', '한도 칸이 있는 오른쪽 열을 접지 않는다');
  assert.match(R.header(d), /계획 승인 대기<\/span> · 계획 · 경과/);

  const side = R.aside(d, { open: new Set() });
  assert.match(side, /<input id="lim-maxRounds" type="number"[^>]*data-limit="maxRounds"[^>]*value="3">/);
  assert.match(side, new RegExp(`data-limit="maxUsd"[^>]*value="${d.plan.suggestion.maxUsd.value}"`));
  assert.match(text(side), /계획의 예상 회차 3 \(규모 medium\)/);
  assert.match(text(side), /지난 기록 없음 — 기본 구현 예산 \$5\.00 \+ 계획 호출 \$0\.01/);
  assert.doesNotMatch(side, /data-limit="callTimeoutMin"/, '고정 항목은 입력이 없다');
  assert.match(text(side), /호출 시간1분작업 파일에 고정/);
  assert.match(side, /<button type="button" class="primary" data-act="approve">승인하고 시작<\/button>/);
  assert.match(side, /data-act="action" data-op="abort">중단<\/button>/);
  assert.match(text(side), /계획claude · claude-opus-5-5 · low/, '작업 정보에 계획 역할');

  // 목록: 계획 승인 대기 · 계획
  assert.match(text(R.taskList([V.listItem(st)], st.id)), /계획 승인 대기 · 계획/);
  // 질문이 없으면 강조 칸이 없다
  const { st: st2 } = await plannedState();
  assert.doesNotMatch(R.dashboard(V.taskDetail(st2)), /planq|나누기 제안/);
});

test('C6: 계획 호출이 도는 동안은 기존 호출 칸과 같은 모양, 승인 뒤 상세에는 계획이 접힌 칸으로 남는다, 계획 단계 없는 작업은 그대로', async () => {
  const { s, id, st } = await plannedState();
  // 진행 중인 계획 호출 (기록을 되돌려 만든다)
  const running = structuredClone(st);
  Object.assign(running, { status: 'RUNNING', plan: undefined });
  Object.assign(running.calls[0], { status: 'running', endedAt: null, result: null });
  const d = V.taskDetail(running, { live: { 1: { activity: { started: true, steps: [], feed: [], counts: { read: 1, search: 0, edit: 0, run: 0 }, lastAt: null, memo: null } } } });
  const now = R.nowBox(d);
  assert.match(now, /<section class="callbox" aria-label="지금 계획"><div class="ch"><span class="who">계획 중<\/span>/);
  assert.match(R.stageStrip(d), /<span class="r">계획<\/span><span class="chip live">계획 중 /);
  assert.match(d.headline.waiting, /계획이 반환 대기/);
  assert.match(d.headline.next, /계획 → 사용자가 계획·한도 승인 → 1회차 구현/);

  E.approveTask(id, { limits: { maxRounds: 2 } }, { dataDir: s.dataDir });
  const done = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(done.status, 'READY');
  const dd = V.taskDetail(done);
  const html = R.dashboard(dd, { open: new Set() });
  assert.match(html, /<details class="fold" data-key="plan"><summary>승인된 계획 <span class="small sub">[^<]* 승인 · 한도 2회차 · \$[\d.]+ · 1분<\/span><\/summary>/);
  assert.match(text(html), /고른 설계설계 A/);
  assert.equal(R.planBody(dd).includes('승인하고 시작'), false);
  // 계획 단계 없는 작업: 계획 칸·계획 칩 없음
  const plain = structuredClone(done);
  delete plain.task.plan;
  delete plain.plan;
  plain.calls = plain.calls.filter((c) => c.role !== 'plan');
  const ph = R.dashboard(V.taskDetail(plain), { open: new Set() });
  assert.doesNotMatch(ph, /data-key="plan"|승인된 계획/);
});

// ── C7: lp ──
function lp(port, ...argv) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [LP, '--port', String(port), ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (x) => (out += x));
    p.stderr.on('data', (x) => (err += x));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('C7: lp wait은 PLANNED에서 멈추고 status가 계획 전체와 한도 제안을 보인다, lp approve로 승인', async (t) => {
  const s = setup(ready(planOk({ questions: ['포트를 바꿔도 되나?'] })));
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const file = path.join(s.root, 'task.json');
  fs.writeFileSync(file, JSON.stringify(planTask(s.repo)));
  let r = await lp(srv.port, 'create', file);
  assert.equal(r.code, 0, r.err);
  r = await lp(srv.port, 'wait', 'T-0001', '--interval', '0.05', '--timeout', '30');
  assert.equal(r.code, 0, r.err);
  const out = r.out;
  assert.match(out, /^T-0001 · 계획 승인 대기 · 시험 작업/m);
  assert.match(out, /저장소: .* · 계획 · 비용/);
  assert.match(out, /계획 \(호출 #1\) — 규모 작음 · 예상 2회차/);
  assert.match(out, /질문 1건 \(승인 전에 사용자에게 묻는다\)\n- 포트를 바꿔도 되나\?/);
  assert.match(out, /고른 설계:\n설계 A: 파일 c1\.txt를 더한다/);
  assert.match(out, /버린 대안:\n- 설계 B: 한 파일에 몰기 — 조건별로 나누기 어려움/);
  assert.match(out, /바꿀 파일 \(1\):\n- c1\.txt — C1 결과/);
  assert.match(out, /- \[C1, C2\] 바꿀 것: c1\.txt를 쓴다\n {2}확인: 파일을 읽는다/);
  assert.match(out, /위험:\n- 경로가 겹칠 수 있음/);
  assert.match(out, /한도 제안\n한도\s+값\s+근거\n회차\s+2회차\s+계획의 예상 회차 2 \(규모 small\)\n비용\s+\$5\.01\s+지난 기록 없음 — 기본 구현 예산 \$5\.00 \+ 계획 호출 \$0\.01/);
  assert.match(out, /호출 시간\s+1분 \(고정\)\s+작업 파일에 고정/);
  assert.match(out, /할 수 있는 동작 \(사용자 확인 뒤\): lp approve T-0001 \[--rounds n\] \[--usd x\] \[--min m\] \| lp abort T-0001/);

  r = await lp(srv.port, 'status');
  assert.match(r.out, /T-0001\s+계획 승인 대기\s+계획\s/);

  r = await lp(srv.port, 'approve', 'T-0001', '--min', '5');
  assert.equal(r.code, 1);
  assert.match(r.err, /거부됨 \(400\)[\s\S]*고정된 한도라 바꿀 수 없음/);
  r = await lp(srv.port, 'approve', 'T-0001', '--rounds', 'x');
  assert.equal(r.code, 1);
  assert.match(r.err, /--rounds은 숫자여야 함/);

  r = await lp(srv.port, 'approve', 'T-0001', '--rounds', '2', '--usd', '3');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^T-0001 승인 — 한도 2회차 · \$3 · 1분, 1회차 구현 시작 \(RUNNING\) — lp wait T-0001/);
  r = await lp(srv.port, 'wait', 'T-0001', '--interval', '0.05', '--timeout', '30');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^T-0001 · 통합 준비됨/m);
  assert.match(r.out, /계획: \S+ 승인 — 한도 2회차 · \$3 · 1분 \(호출 #1\)/);
});

test('C7: README와 SKILL이 계획 단계를 적는다', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(root, 'skills', 'logpose', 'SKILL.md'), 'utf8');
  assert.match(readme, /\| `plan` \|/);
  assert.match(readme, /`roles`[^\n]*`plan`/);
  assert.match(readme, /\| `PLANNED` \| 계획 승인 대기/);
  assert.match(readme, /\| `POST \/api\/tasks\/:id\/approve`/);
  assert.match(skill, /"plan": \{ "kind"/);
  assert.match(skill, /`lp approve <id>/);
  assert.match(skill, /\| `PLANNED` 계획 승인 대기 \|/);
});

// ───────────── 수정 1차 ─────────────
// F1: claude 계획은 검증과 같은 도구(Bash 포함)를 쓰되, Bash와 그 하위 프로세스의 격리 사본 쓰기는 읽기 전용 경계가 막는다
test('F1·C2: 계획 호출이 격리 사본에 쓰려 해도(직접·하위 셸) 승인 전과 구현 시작 시점에 사본이 그대로', async () => {
  const s0 = setup({});
  const outside = path.join(s0.root, 'outside.txt'); // 사본 밖 쓰기는 막지 않는다: 가짜가 실제로 셸을 돌렸다는 증거
  const sc = ready();
  sc.plan = { result: planOk(), tryWrite: { 'plan-wrote.txt': 'x', 'src/x.txt': 'y' }, tryShell: `echo y > shell-wrote.txt; mkdir made-dir; rm -f README.md; echo z > "${outside}"` };
  sc.impl = { ...sc.impl, ls: true };
  fs.writeFileSync(process.env.FAKE_SCENARIO, JSON.stringify(sc));
  const { id } = E.createTask(planTask(s0.repo), { dataDir: s0.dataDir });
  const before = fs.readdirSync(load(s0.dataDir, id).workspace).sort();
  let st = await E.runTask(id, { dataDir: s0.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  const plan = readArgs(s0.env)[0];
  assert.equal(plan.argv[plan.argv.indexOf('--tools') + 1], 'Read,Bash,Glob,Grep', '검증과 같은 도구 묶음');
  assert.equal(fs.readFileSync(outside, 'utf8').trim(), 'z', '하위 셸이 실제로 돌았다');
  assert.deepEqual(fs.readdirSync(st.workspace).sort(), before, '승인 전: 사본 변경 없음');
  E.approveTask(id, {}, { dataDir: s0.dataDir });
  st = await E.runTask(id, { dataDir: s0.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const impl = readArgs(s0.env).find((a) => a.role === 'impl');
  assert.deepEqual(impl.ls, before, '구현 시작 시점: 사본 변경 없음');
});

test('F1·C2: 읽기 전용 경계를 준비할 수 없으면 계획 호출은 BLOCKED, 다시 시도로 이어 간다', async () => {
  const s = setup(ready());
  const keep = { a: process.env.LOGPOSE_SANDBOX_EXEC, b: process.env.LOGPOSE_BWRAP };
  process.env.LOGPOSE_SANDBOX_EXEC = path.join(s.root, 'no-sandbox-exec');
  process.env.LOGPOSE_BWRAP = path.join(s.root, 'no-bwrap');
  let st;
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  try {
    st = await E.runTask(id, { dataDir: s.dataDir });
  } finally {
    for (const [k, v] of [['LOGPOSE_SANDBOX_EXEC', keep.a], ['LOGPOSE_BWRAP', keep.b]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'agent');
  assert.equal(st.blocked.role, 'plan');
  assert.match(st.blocked.reason, /읽기 전용 경계를 준비할 수 없음/);
  assert.deepEqual(readArgs(s.env), [], '경계 없이 에이전트를 띄우지 않는다');
  st = await E.retryTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
});

// F2: 손상된 과거 상태 기록이 정상 작업의 목록·재시작·승인·중단을 막지 않는다
test('F2·C4: 손상된 상태 파일이 있어도 목록·재시작 뒤 PLANNED 유지·승인·중단이 되고, 그 작업 직접 조회는 오류', async () => {
  const s = setup(ready());
  fs.mkdirSync(path.join(s.dataDir, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(s.dataDir, 'tasks', 'T-0050.json'), '{ 깨진');
  let srv = await startServer({ dataDir: s.dataDir, port: 0 });
  const a = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  const b = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  await until(srv.url, a, (j) => j.status === 'PLANNED');
  await until(srv.url, b, (j) => j.status === 'PLANNED');
  assert.match(load(s.dataDir, a).plan.suggestion.maxUsd.basis, /읽을 수 없는 기록 1건 뺌/);
  await new Promise((res) => setTimeout(res, 100));
  await srv.close();

  srv = await startServer({ dataDir: s.dataDir, port: 0 });
  try {
    const list = await api(srv.url, '/api/tasks');
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.tasks.map((x) => [x.id, x.status]), [[b, 'PLANNED'], [a, 'PLANNED']]);
    assert.equal((await api(srv.url, '/api/tasks/T-0050')).status, 500, '대상 작업의 직접 조회 오류는 그대로');
    const ab = await api(srv.url, `/api/tasks/${b}/abort`, { method: 'POST', body: {} });
    assert.equal(ab.status, 200, JSON.stringify(ab.json));
    assert.equal(ab.json.status, 'ABORTED');
    const ap = await api(srv.url, `/api/tasks/${a}/approve`, { method: 'POST', body: {} });
    assert.equal(ap.status, 202, JSON.stringify(ap.json));
    assert.equal((await until(srv.url, a, (j) => j.status === 'READY')).status, 'READY');
  } finally {
    await srv.close();
  }
  assert.deepEqual(await E.recover({ dataDir: s.dataDir }), []);
});

// F3: 기록이 없을 때 비용 제안 = 기본 구현 예산 + 이미 쓴 계획 비용. 첫 구현의 비용 검사를 통과할 수 없는 승인은 400
test('F3·C3·C4: 기록 없이 계획에 $6을 쓰면 제안 $11로 첫 구현이 불리고, 모자란 수정값·고정값 승인은 거부되어 PLANNED 유지', async (t) => {
  const s = setup({ ...ready(), plan: { result: planOk(), usd: 6 } });
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  let st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED');
  assert.deepEqual(st.plan.suggestion.maxUsd, {
    value: 11,
    fixed: false,
    basis: '지난 기록 없음 — 기본 구현 예산 $5.00 + 계획 호출 $6.00 · 구현(claude-opus-5-5) 지난 기록 없음 — 근거 없음, 몫 뺌 · 검증1(claude-opus-5-5) 지난 기록 없음 — 근거 없음, 몫 뺌 · codex 역할(검증2·중재) 비용은 알 수 없어 빠짐',
  });
  // 모자란 수정값: 거부, 상태 그대로
  assert.throws(() => E.approveTask(id, { limits: { maxUsd: 5 } }, { dataDir: s.dataDir }), (e) => e instanceof E.ApproveError && /비용 한도 \$5\.00가 이미 쓴 계획 비용 \$6\.00보다 작아/.test(e.message));
  assert.equal(load(s.dataDir, id).status, 'PLANNED');
  assert.equal(load(s.dataDir, id).plan.approvedAt, null);
  // 제안값 그대로 승인 → 첫 구현 호출
  E.approveTask(id, {}, { dataDir: s.dataDir });
  st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.task.limits.maxUsd, 11);
  assert.ok(readArgs(s.env).some((a) => a.role === 'impl'), '첫 구현이 불린다');
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));

  // 서버: 모자란 수정값·고정값 → 400, RUNNING이 기록되지 않는다
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const fixedTask = planTask(s.repo, { limits: { maxUsd: 5, callTimeoutMin: 1 } });
  for (const [body, re] of [[planTask(s.repo), /이미 쓴 계획 비용/], [fixedTask, /작업 파일에 고정된 비용 한도 \$5\.00/]]) {
    const r = await api(srv.url, '/api/tasks', { method: 'POST', body });
    const tid = r.json.id;
    await until(srv.url, tid, (j) => j.status === 'PLANNED');
    const ap = await api(srv.url, `/api/tasks/${tid}/approve`, { method: 'POST', body: body === fixedTask ? {} : { limits: { maxUsd: 5.99 } } });
    assert.equal(ap.status, 400, JSON.stringify(ap.json));
    assert.match(ap.json.error, re);
    const after = load(s.dataDir, tid);
    assert.equal(after.status, 'PLANNED');
    assert.equal(after.runner, null);
    assert.equal(after.plan.approvedAt, null);
    assert.equal(srv.runs.has(tid), false);
  }
});

// F4: 오른쪽 열을 다시 그려도(작업 정보 펼침, 자동 갱신) 고친 한도가 남고, 승인 요청도 그 값을 쓴다
test('F4·C6: 회차를 2→4로 고치고 작업 정보를 펼친 뒤 다시 그려도 화면과 승인 요청이 4, 다른 작업·승인 뒤에는 따라오지 않는다', async () => {
  const { st } = await plannedState();
  const d = V.taskDetail(st);
  assert.match(R.aside(d, { open: new Set() }), /data-limit="maxRounds"[^>]*value="2"/);
  const edits = R.editLimit(null, d.id, 'maxRounds', '4');
  // 작업 정보를 펼친 뒤 자동 갱신(새로 받은 상세로 다시 그림)
  const again = V.taskDetail(load(process.env.LOGPOSE_DATA, st.id));
  const side = R.aside(again, { open: new Set(['info']), edits });
  assert.match(side, /data-limit="maxRounds"[^>]*value="4"/);
  assert.match(side, /data-key="info" open/);
  assert.deepEqual(R.approveBody(again, edits), { ok: true, limits: { maxRounds: 4, maxUsd: d.plan.suggestion.maxUsd.value } });
  // 다른 작업의 입력은 적용되지 않는다
  const other = { ...again, id: 'T-0999' };
  assert.match(R.aside(other, { open: new Set(), edits }), /data-limit="maxRounds"[^>]*value="2"/);
  assert.deepEqual(R.approveBody(other, edits).limits.maxRounds, 2);
  assert.deepEqual(R.editLimit(edits, 'T-0999', 'maxUsd', '3'), { id: 'T-0999', values: { maxUsd: '3' } });
  assert.match(R.approveBody(again, R.editLimit(edits, d.id, 'maxUsd', ' ')).error, /비용: 숫자를 넣는다/);
  // 입력 칸 초점도 다시 그린 같은 칸으로 돌아간다
  assert.equal(R.focusKey('INPUT', { limit: 'maxRounds' }), 'input[data-limit="maxRounds"]');
  // app.js: 입력을 작업 id와 함께 기억해 그리기·승인에 쓰고, 작업을 바꾸거나 승인하면 버린다
  const app = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'app.js'), 'utf8');
  assert.match(app, /R\.aside\(S\.detail, \{ open: S\.open, edits: S\.limitEdits \}\)/);
  assert.match(app, /S\.limitEdits = R\.editLimit\(S\.limitEdits, S\.detail\.id, el\.dataset\.limit, el\.value\)/);
  assert.match(app, /const body = R\.approveBody\(S\.detail, S\.limitEdits\)/);
  assert.match(app, /body: \{ limits: body\.limits \} \}\);\n\s+S\.limitEdits = R\.afterApprove\(S\.limitEdits, id\);/);
  assert.match(app, /S\.detail = null;\n\s+S\.limitEdits = null;/);
  assert.doesNotMatch(app, /querySelectorAll\('#aside \[data-limit\]'\)/, '승인 값을 DOM에서 다시 읽지 않는다');
});

// F5: 비용이 모두 없는 호출과 기록 없음을 구별, 끊긴 호출의 복구 시각은 시간 계산에서 뺀다
test('F5·C3: 같은 역할·모델 기록이 모두 비용 없음이면 그 건수를 적고, 복구 시각으로 끝난 interrupted 호출은 시간 계산에서 뺀다', () => {
  const allNull = { tasks: [{ id: 'T-1', calls: [call('impl', 'claude', 'claude-opus-5-5', null, 1), call('fix', 'claude', 'claude-opus-5-5', null, 2)] }] };
  const s = suggestLimits({ task: TASK, plan: { rounds: 2 }, history: allNull });
  assert.match(s.maxUsd.basis, /구현\(claude-opus-5-5\) 지난 호출 2건 모두 비용 없음 — 근거 없음, 몫 뺌 \(비용 없는 호출 2건 뺌\)/);
  assert.match(s.maxUsd.basis, /검증1\(claude-opus-5-5\) 지난 기록 없음 — 근거 없음, 몫 뺌/);
  assert.doesNotMatch(s.maxUsd.basis, /구현\(claude-opus-5-5\) 지난 기록 없음/);

  const cut = { ...call('impl', 'claude', 'claude-opus-5-5', 1, 1, 14 * 60), status: 'interrupted' };
  const h = { tasks: [{ id: 'T-1', calls: [call('impl', 'claude', 'claude-opus-5-5', 1, 1, 10), cut] }] };
  const t = suggestLimits({ task: TASK, plan: { rounds: 1 }, history: h });
  assert.deepEqual(t.callTimeoutMin, { value: 20, fixed: false, basis: '같은 모델 지난 1건 중 최장 10분(claude-opus-5-5) × 2 올림, 최소 20분 · 끊긴 호출 1건 뺌(종료 시각이 복구 시각)' });
});

// ───────────── 수정 2차 ─────────────
/** 쓰기를 막지 않는 가짜 경계 도구: 경계 인수(-p 프로필 / bwrap의 -- 앞)를 버리고 명령을 그대로 실행한다 */
function leakySandbox(root) {
  const p = path.join(root, 'leaky-sandbox');
  fs.writeFileSync(p, '#!/bin/sh\nif [ "$1" = "-p" ]; then shift 2; else while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done; shift; fi\nexec "$@"\n');
  fs.chmodSync(p, 0o755);
  return p;
}
async function withSandboxEnv(tool, fn) {
  const keep = { a: process.env.LOGPOSE_SANDBOX_EXEC, b: process.env.LOGPOSE_BWRAP };
  process.env.LOGPOSE_SANDBOX_EXEC = tool;
  process.env.LOGPOSE_BWRAP = tool;
  try {
    return await fn();
  } finally {
    for (const [k, v] of [['LOGPOSE_SANDBOX_EXEC', keep.a], ['LOGPOSE_BWRAP', keep.b]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// F6: 시험 쓰기는 실행마다 새로 만든 디렉터리 안에서 하고, 기존 파일은 건드리지 않는다
test('F6·C2: 이전 확인용 이름의 파일이 있어도 경계가 준비되고 그 파일 내용이 보존되며, 검사 디렉터리는 남지 않는다', () => {
  const root = tmpdir();
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  const old = path.join(ws, `.logpose-ro-probe-${process.pid}`);
  fs.writeFileSync(old, '사용자 파일');
  fs.mkdirSync(path.join(ws, '.logpose-ro-probe-keep'));
  fs.writeFileSync(path.join(ws, '.logpose-ro-probe-keep', 'probe'), '그대로');
  const before = fs.readdirSync(ws).sort();
  const b = readOnlyBoundary(ws);
  assert.equal(b.error, undefined, b.error);
  assert.equal(typeof b.wrap, 'function');
  assert.equal(fs.readFileSync(old, 'utf8'), '사용자 파일');
  assert.equal(fs.readFileSync(path.join(ws, '.logpose-ro-probe-keep', 'probe'), 'utf8'), '그대로');
  assert.deepEqual(fs.readdirSync(ws).sort(), before, '이번 검사가 만든 디렉터리만 지운다');
});

test('F6·C2: 경계가 쓰기를 막지 못하면 오류(만든 디렉터리만 지움), 계획 호출은 BLOCKED, 다시 시도로 이어 간다', async () => {
  const s = setup(ready());
  const tool = leakySandbox(s.root);
  const ws = path.join(s.root, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(ws, `.logpose-ro-probe-${process.pid}`), '사용자 파일');
  const before = fs.readdirSync(ws).sort();
  const b = await withSandboxEnv(tool, () => readOnlyBoundary(ws));
  assert.match(b.error, /격리 사본 쓰기를 막지 못함/);
  assert.equal(fs.readFileSync(path.join(ws, `.logpose-ro-probe-${process.pid}`), 'utf8'), '사용자 파일');
  assert.deepEqual(fs.readdirSync(ws).sort(), before);

  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  let st = await withSandboxEnv(tool, () => E.runTask(id, { dataDir: s.dataDir }));
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.role, 'plan');
  assert.match(st.blocked.reason, /읽기 전용 경계를 준비할 수 없음: .*막지 못함/);
  assert.deepEqual(readArgs(s.env), [], '경계 없이 에이전트를 띄우지 않는다');
  st = await E.retryTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
});

// F7: A 승인 응답이 늦게 와도 그 사이 B에서 고친 값은 남는다
test('F7·C6: A 승인 응답을 기다리는 사이 B로 옮겨 회차를 6으로 고치면, A 응답 뒤에도 B의 화면과 승인 요청이 6', async () => {
  const { st } = await plannedState();
  const a = V.taskDetail(st);
  const b = { ...a, id: 'T-0999' };
  // A에서 4로 고치고 승인 요청을 보낸다(요청 id는 A)
  let edits = R.editLimit(null, a.id, 'maxRounds', '4');
  const sentA = { id: a.id, body: R.approveBody(a, edits) };
  assert.equal(sentA.body.limits.maxRounds, 4);
  // 응답 전에 B로 이동(app.js: 작업을 바꾸면 입력을 버림) → B에서 6
  edits = null;
  edits = R.editLimit(edits, b.id, 'maxRounds', '6');
  // A 응답 도착
  edits = R.afterApprove(edits, sentA.id);
  assert.deepEqual(edits, { id: b.id, values: { maxRounds: '6' } });
  assert.match(R.aside(b, { open: new Set(), edits }), /data-limit="maxRounds"[^>]*value="6"/);
  assert.equal(R.approveBody(b, edits).limits.maxRounds, 6);
  // B 자신의 승인이 성공하면 B의 입력을 버린다
  assert.equal(R.afterApprove(edits, b.id), null);
  assert.equal(R.afterApprove(null, b.id), null);
  // app.js: 승인 함수는 요청 id로만 입력을 지운다
  const app = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'app.js'), 'utf8');
  const fn = app.slice(app.indexOf('async function approve('), app.indexOf('\n}\n', app.indexOf('async function approve(')));
  assert.match(fn, /await req\(`\/api\/tasks\/\$\{id\}\/approve`/);
  assert.match(fn, /S\.limitEdits = R\.afterApprove\(S\.limitEdits, id\);/);
  assert.doesNotMatch(fn, /S\.limitEdits = null/);
  assert.doesNotMatch(fn, /^\s+id = /m, '요청 뒤 id를 바꾸지 않는다');
});

// F8: 값이 빠진 한도 옵션은 사용법 오류, 요청을 보내지 않는다
test('F8·C7: lp approve의 --rounds·--usd·--min 뒤에 값이 없으면 사용법 오류(1)로 끝나고 승인 요청이 없다, 옵션 생략은 허용', async (t) => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (x) => (body += x));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'RUNNING', limits: { maxRounds: 2, maxUsd: 3, callTimeoutMin: 20 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  for (const argv of [['--rounds'], ['--usd'], ['--min'], ['--rounds', '--usd', '3'], ['--usd', '3', '--rounds'], ['--min', '--rounds', '2'], ['--rounds', '2', '--usd', '--min', '5']]) {
    const r = await lp(port, 'approve', 'T-0001', ...argv);
    assert.equal(r.code, 1, `${argv.join(' ')}: ${r.out}`);
    assert.match(r.err, /--(rounds|usd|min) 뒤에 값이 없음\n사용법: lp approve <id> \[--rounds n\] \[--usd x\] \[--min m\]/, argv.join(' '));
    assert.deepEqual(seen, [], `${argv.join(' ')}: 승인 요청을 보내지 않는다`);
  }
  let r = await lp(port, 'approve', 'T-0001');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(seen.map((x) => [x.method, x.url, JSON.parse(x.body)]), [['POST', '/api/tasks/T-0001/approve', { limits: {} }]]);
  r = await lp(port, 'approve', 'T-0001', '--usd', '3', '--rounds', '2');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(seen[1].body), { limits: { maxRounds: 2, maxUsd: 3 } });
});
