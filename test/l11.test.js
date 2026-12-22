// L11 계획 단계 마무리: 계획 역할에서 Bash 빼기(샌드박스 걷어냄, 사본 변경 확인), L10 남은 지적(한도 기록·승인 본문·화면 경합·lp 옵션).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as A from '../src/agents.js';
import * as E from '../src/engine.js';
import { approveLimits, suggestLimits, usableCall } from '../src/limits.js';
import { buildPrompt } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { load } from '../src/store.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { allMet, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LP = path.join(ROOT, 'skills', 'logpose', 'scripts', 'lp.mjs');
const H = { 'x-todo-client': '1', 'content-type': 'application/json' };

const planOk = (over = {}) => ({
  goal: '시험 저장소에 c1.txt를 더해 조건을 채운다',
  direction: ['조건을 채운다', '작게 만든다'],
  notGoals: ['드문 입력 방어'],
  approach: '설계 A: 파일 c1.txt를 더한다',
  alternatives: [{ shape: '설계 B', whyNot: '나누기 어려움' }],
  files: [{ path: 'c1.txt', why: 'C1 결과' }],
  steps: [{ conditions: ['C1', 'C2', 'C3', 'C4'], change: 'c1.txt를 쓴다', verify: 'npm test' }],
  risks: [],
  questions: [],
  size: 'small',
  rounds: 2,
  split: null,
  ...over,
});
const ready = (plan = {}) => ({
  plan: { result: planOk(), ...plan },
  impl: { result: implOk('구현'), write: { 'c1.txt': '1' } },
  rev1: { result: allMet() },
  rev2: { result: allMet() },
  med: { result: medNone() },
});
const planTask = (repo, role = { kind: 'claude', model: 'claude-opus-5-5', effort: 'low' }) => {
  const base = taskFile(repo);
  return taskFile(repo, { roles: { ...base.roles, plan: role }, limits: { callTimeoutMin: 1 } });
};
const readArgs = (env) => (fs.existsSync(env.FAKE_ARGS) ? fs.readFileSync(env.FAKE_ARGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
function setup(scenario) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  return { root, repo, env, dataDir: env.LOGPOSE_DATA };
}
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

// ───────────── C1: 계획 역할에서 Bash 빼기, 샌드박스 걷어냄, 사본 변경 확인 ─────────────
test('L11 C1: claude 계획 인수는 Read·Glob·Grep(Bash·git 거부 없음), 감싸기 없이 claude를 바로 띄운다', async () => {
  const args = A.claudeArgs({ role: 'plan', model: 'm', schema: {} });
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.deepEqual(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--allowedTools') + 4), ['Read', 'Glob', 'Grep']);
  assert.ok(!args.some((a) => /Bash|Edit|Write/.test(a)), args.join(' '));
  assert.ok(!args.includes('--disallowedTools'));
  // 중재와 같은 묶음, 검증은 그대로 Bash 포함
  const med = A.claudeArgs({ role: 'med', model: 'm', schema: {} });
  assert.equal(med[med.indexOf('--tools') + 1], 'Read,Glob,Grep');
  const rev = A.claudeArgs({ role: 'rev1', model: 'm', schema: {} });
  assert.equal(rev[rev.indexOf('--tools') + 1], 'Read,Bash,Glob,Grep');
  // 샌드박스 코드가 없다
  assert.equal(A.readOnlyBoundary, undefined);
  const src = fs.readFileSync(path.join(ROOT, 'src', 'agents.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'src', 'engine.js'), 'utf8');
  for (const w of ['sandbox-exec', 'bwrap', 'readOnly', 'LOGPOSE_SANDBOX_EXEC', 'LOGPOSE_BWRAP', 'ro-probe']) assert.ok(!src.includes(w), w);
  for (const f of [path.join(ROOT, 'README.md'), path.join(ROOT, 'skills', 'logpose', 'SKILL.md')]) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /bwrap|sandbox-exec|샌드박스/, f);

  // 실제 계획 호출: 가짜 claude가 바로(감싸기 없이) 같은 인수로 불린다
  const s = setup(ready());
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  const a = readArgs(s.env)[0];
  assert.equal(a.argv[0], '-p', '감싸기 도구의 인수가 앞에 붙지 않는다');
  assert.equal(a.argv[a.argv.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(!a.argv.some((x) => /Bash/.test(x)));
});

test('L11 C1: 계획 지시문은 읽기 도구만 쓰고 셸을 실행하지 않는다고 안내한다', () => {
  const task = { title: 't', purpose: 'p', conditions: [{ id: 'C1', text: 'x', verify: 'review' }], nonScope: [], owned: ['src/**'], check: 'npm test' };
  const p = buildPrompt('plan', { task, round: 0 });
  assert.match(p, /도구: 파일 읽기·찾기\(Read·Glob·Grep\)만 쓴다\. 셸 명령·시험을 실행하지 않는다\./);
  assert.match(p, /격리 사본이 계획 전과 다르면 이 호출은 실패로 처리되고 작업이 멈춘다/);
});

test('L11 C1: 가짜 계획 에이전트가 사본에 파일을 쓰면 그 호출은 실패, BLOCKED(에이전트 진행 불가, 바뀐 파일), 계획 채택·구현 호출·승인 없음', async (t) => {
  const s = setup(ready({ write: { 'plan-wrote.txt': 'x', 'README.md': '바꿈\n' } }));
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'agent');
  assert.equal(st.blocked.label, '에이전트 진행 불가');
  assert.equal(st.blocked.role, 'plan');
  assert.match(st.blocked.reason, /계획 호출이 격리 사본을 바꿈: .*plan-wrote\.txt/);
  assert.match(st.blocked.reason, /M README\.md/);
  assert.deepEqual(st.calls.map((c) => [c.role, c.attempt, c.status]), [['plan', 1, 'failed']], '형식 다시 하기 없이 실패');
  assert.match(st.calls[0].error, /plan-wrote\.txt/);
  assert.ok(st.plan == null || st.plan.call == null, '계획을 채택하지 않는다');
  assert.deepEqual(readArgs(s.env).map((a) => a.role), ['plan'], '구현 호출 없음');
  // 승인으로 넘어가지 않는다
  assert.throws(() => E.approveTask(id, {}, { dataDir: s.dataDir }), (e) => e instanceof E.UserError && /BLOCKED 상태라 승인할 수 없음/.test(e.message));
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  assert.equal((await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: {} })).status, 409);
  assert.equal(load(s.dataDir, id).status, 'BLOCKED');
  assert.ok(!readArgs(s.env).some((a) => a.role === 'impl'));
});

test('L11 C1: codex 계획도 사본을 바꾸면 BLOCKED, 안 쓰면 PLANNED(-s read-only)', async () => {
  const s = setup(ready({ write: { 'x.txt': '1' } }));
  const { id } = E.createTask(planTask(s.repo, { kind: 'codex', model: 'sol' }), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.match(st.blocked.reason, /A x\.txt/);
  const a = readArgs(s.env)[0];
  assert.equal(a.argv[a.argv.indexOf('-s') + 1], 'read-only');

  const s2 = setup(ready());
  const b = E.createTask(planTask(s2.repo, { kind: 'codex', model: 'sol' }), { dataDir: s2.dataDir });
  assert.equal((await E.runTask(b.id, { dataDir: s2.dataDir })).status, 'PLANNED');
});

test('L11 C1: 계획이 사본을 안 쓰면 PLANNED, 승인 뒤 구현', async () => {
  const s = setup(ready());
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  let st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  assert.equal(st.calls[0].status, 'ok');
  E.approveTask(id, {}, { dataDir: s.dataDir });
  st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
});

test('L11 C1 F1: 계획이 사본에 쓰고 비정상 종료하면 변경 파일이 사유에 든 BLOCKED(에이전트), 승인 대기·구현 없음', async () => {
  for (const [kind, role] of [['claude', undefined], ['codex', { kind: 'codex', model: 'sol' }]]) {
    const s = setup(ready({ write: { 'bad-exit.txt': 'x' }, exit: 2 }));
    const { id } = E.createTask(planTask(s.repo, role), { dataDir: s.dataDir });
    const st = await E.runTask(id, { dataDir: s.dataDir });
    assert.equal(st.status, 'BLOCKED', kind);
    assert.equal(st.blocked.code, 'agent', kind);
    assert.equal(st.blocked.role, 'plan');
    assert.match(st.blocked.reason, /계획 호출이 격리 사본을 바꿈: .*A bad-exit\.txt/, kind);
    assert.match(st.blocked.reason, /호출도 실패: \w+ 비정상 종료 \(exit 2\)/, kind);
    assert.deepEqual(st.calls.map((c) => [c.role, c.status]), [['plan', 'failed']], kind);
    assert.match(st.calls[0].error, /bad-exit\.txt/);
    assert.ok(st.plan == null || st.plan.call == null);
    assert.throws(() => E.approveTask(id, {}, { dataDir: s.dataDir }), E.UserError);
    assert.deepEqual(readArgs(s.env).map((a) => a.role), ['plan'], `${kind}: 구현 호출 없음`);
  }
  // 사본을 안 바꾼 비정상 종료는 기존 처리 그대로 (에이전트 진행 불가, 프로세스 실패 사유)
  const s = setup(ready({ exit: 2 }));
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.blocked.code, 'agent');
  assert.match(st.blocked.reason, /^claude 비정상 종료 \(exit 2\)/);
  assert.doesNotMatch(st.blocked.reason, /격리 사본/);
});

test('L11 C1 F1: 계획이 사본에 쓰고 시간을 넘기면 시간 초과보다 사본 변경 BLOCKED(에이전트)가 우선, 안 쓰면 시간 초과 그대로', async () => {
  const timed = (repo, role) => {
    const t = planTask(repo, role);
    return { ...t, limits: { ...t.limits, callTimeoutMin: 0.02 } };
  };
  const s = setup(ready({ write: { 'slow.txt': 'x' }, sleepMs: 20000 }));
  const { id } = E.createTask(timed(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'agent');
  assert.match(st.blocked.reason, /계획 호출이 격리 사본을 바꿈: .*A slow\.txt/);
  assert.match(st.blocked.reason, /호출은 0\.02분을 넘겨 끝남/);
  assert.deepEqual(st.calls.map((c) => [c.role, c.status]), [['plan', 'failed']]);
  assert.deepEqual(readArgs(s.env).map((a) => a.role), ['plan']);

  const s2 = setup(ready({ sleepMs: 20000 }));
  const b = E.createTask(timed(s2.repo), { dataDir: s2.dataDir });
  const st2 = await E.runTask(b.id, { dataDir: s2.dataDir });
  assert.equal(st2.blocked.code, 'timeout');
  assert.equal(st2.calls[0].status, 'timeout');
});

test('L11 C1 F2: 첫 계획만 사본에 쓰고 다음 계획은 유효해도, 변경이 남은 동안 다시 시도는 BLOCKED(바뀐 파일) — 되돌리면 PLANNED·승인 뒤 구현', async () => {
  const s = setup(ready({ write: { 'left.txt': 'x', 'README.md': '바꿈\n' } }));
  const readme = fs.readFileSync(path.join(s.repo, 'README.md'), 'utf8');
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  let st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.match(st.blocked.reason, /left\.txt/);
  // 이제부터 계획은 쓰지 않고 유효한 결과를 낸다
  fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(ready()));
  for (let i = 0; i < 2; i++) {
    st = await E.retryTask(id, { dataDir: s.dataDir });
    assert.equal(st.status, 'BLOCKED', `다시 시도 ${i + 1}`);
    assert.equal(st.blocked.code, 'agent');
    assert.equal(st.blocked.role, 'plan');
    assert.match(st.blocked.reason, /앞선 계획 호출이 바꾼 격리 사본이 그대로 남음: .*A left\.txt/);
    assert.match(st.blocked.reason, /M README\.md/);
    assert.ok(st.plan == null || st.plan.call == null, '계획을 채택하지 않는다');
    assert.throws(() => E.approveTask(id, {}, { dataDir: s.dataDir }), E.UserError);
  }
  // 앱은 사본의 파일을 되돌리거나 지우지 않는다
  const ws = st.workspace;
  assert.equal(fs.readFileSync(path.join(ws, 'left.txt'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(ws, 'README.md'), 'utf8'), '바꿈\n');
  assert.ok(!readArgs(s.env).some((a) => a.role === 'impl'), '구현 호출 없음');
  // 변경을 해소하면 정상 다시 시도: PLANNED, 승인 뒤 구현
  fs.rmSync(path.join(ws, 'left.txt'));
  fs.writeFileSync(path.join(ws, 'README.md'), readme);
  st = await E.retryTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  assert.equal(st.planBase, undefined, '채택 뒤 비교 기준을 지운다');
  E.approveTask(id, {}, { dataDir: s.dataDir });
  st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
});

test('L11 C1 F6: 계획이 Git이 무시하는 파일만 만들거나 덮어쓰거나 지워도 실패 기록, 사유에 경로, 승인 불가, 구현 호출 0건 — 다시 시도에도 첫 기준 유지', async () => {
  const cases = [
    ['만듦', {}, { 'ignored/new.txt': 'x' }, /계획 호출이 격리 사본을 바꿈: .*A ignored\/new\.txt/],
    ['덮어씀', { 'ignored/cache.txt': '처음\n' }, { 'ignored/cache.txt': '바꿈\n' }, /계획 호출이 격리 사본을 바꿈: .*M ignored\/cache\.txt/],
  ];
  for (const [what, pre, write, re] of cases) {
    const s = setup(ready({ write }));
    const { id, state } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
    const ws = state.workspace;
    for (const [p, c] of Object.entries(pre)) {
      fs.mkdirSync(path.dirname(path.join(ws, p)), { recursive: true });
      fs.writeFileSync(path.join(ws, p), c);
    }
    let st = await E.runTask(id, { dataDir: s.dataDir });
    assert.equal(st.status, 'BLOCKED', what);
    assert.equal(st.blocked.code, 'agent', what);
    assert.equal(st.blocked.role, 'plan', what);
    assert.match(st.blocked.reason, re, what);
    assert.deepEqual(st.calls.map((c) => [c.role, c.status]), [['plan', 'failed']], what);
    assert.match(st.calls[0].error, /ignored\//, what);
    assert.ok(st.plan == null || st.plan.call == null, what);
    assert.throws(() => E.approveTask(id, {}, { dataDir: s.dataDir }), E.UserError, what);
    // 다음 계획은 쓰지 않아도, 무시된 파일의 변경이 남아 있으면 첫 기준으로 비교해 BLOCKED
    fs.writeFileSync(s.env.FAKE_SCENARIO, JSON.stringify(ready()));
    st = await E.retryTask(id, { dataDir: s.dataDir });
    assert.equal(st.status, 'BLOCKED', what);
    assert.match(st.blocked.reason, /앞선 계획 호출이 바꾼 격리 사본이 그대로 남음: .*ignored\//, what);
    assert.throws(() => E.approveTask(id, {}, { dataDir: s.dataDir }), E.UserError, what);
    assert.deepEqual(readArgs(s.env).map((a) => a.role), ['plan'], `${what}: 구현 호출 0건`);
  }
  // 지움: 계획 전에 있던 무시된 파일이 없어지면 D
  const s = setup(ready({ tryShell: 'rm -f ignored/old.txt' }));
  const { id, state } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  fs.mkdirSync(path.join(state.workspace, 'ignored'));
  fs.writeFileSync(path.join(state.workspace, 'ignored', 'old.txt'), 'o');
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.match(st.blocked.reason, /D ignored\/old\.txt/);
  assert.deepEqual(readArgs(s.env).map((a) => a.role), ['plan']);
  // 무시된 파일이 그대로면 PLANNED (계획 전부터 있던 무시된 파일은 변경이 아니다)
  const s2 = setup(ready());
  const b = E.createTask(planTask(s2.repo), { dataDir: s2.dataDir });
  fs.mkdirSync(path.join(b.state.workspace, 'ignored'));
  fs.writeFileSync(path.join(b.state.workspace, 'ignored', 'keep.txt'), 'k');
  assert.equal((await E.runTask(b.id, { dataDir: s2.dataDir })).status, 'PLANNED');
});

// ───────────── C2: 깨진 호출 항목 ─────────────
const T0 = Date.parse('2026-12-01T00:00:00Z');
const call = (role, usd, round, min = 1, model = 'claude-opus-5-5') => ({ role, kind: 'claude', model, usd, round, status: 'ok', startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + min * 60_000).toISOString() });
const TASK = {
  roles: { impl: { kind: 'claude', model: 'claude-opus-5-5' }, rev1: { kind: 'codex', model: 'sol' }, rev2: { kind: 'codex', model: 'sol' }, med: { kind: 'codex', model: 'sol' } },
  limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 20 },
  limitsFixed: [],
};

test('L11 C2: 한도 제안 — null·배열·필드 타입이 다른 호출 항목은 빼고, 같은 기록의 유효한 호출로 비용·시간을 계산, 뺀 건수를 근거에', () => {
  const good = [call('impl', 1, 1, 15), call('fix', 2, 2)];
  const bad = [null, 3, 'x', [call('impl', 9, 1)], { ...call('impl', 9, 1), usd: '9' }, { ...call('impl', 9, 1), role: 7 }, { ...call('impl', 9, 1), model: {} }, { ...call('impl', 9, 1, 99), startedAt: 5 }, { ...call('impl', 9, 1), round: 'x' }];
  const clean = suggestLimits({ task: TASK, plan: { rounds: 2 }, history: { tasks: [{ id: 'T-1', calls: good }] } });
  const mixed = suggestLimits({ task: TASK, plan: { rounds: 2 }, history: { tasks: [{ id: 'T-1', calls: [bad[0], good[0], ...bad.slice(1), good[1]] }] } });
  assert.equal(mixed.maxUsd.value, clean.maxUsd.value);
  assert.equal(mixed.callTimeoutMin.value, clean.callTimeoutMin.value);
  assert.equal(mixed.callTimeoutMin.value, 30, '유효한 15분 호출이 계산에 쓰인다');
  assert.equal(mixed.maxUsd.basis, `${clean.maxUsd.basis} · 깨진 호출 항목 ${bad.length}건 뺌`);
  assert.equal(mixed.callTimeoutMin.basis, `${clean.callTimeoutMin.basis} · 깨진 호출 항목 ${bad.length}건 뺌`);
  assert.match(clean.maxUsd.basis, /지난 2건 claude-opus-5-5 구현 호출 평균 \$1\.50/);
  assert.doesNotMatch(clean.maxUsd.basis, /깨진/);
  for (const b of bad) assert.equal(usableCall(b), false, JSON.stringify(b));
  for (const g of [...good, { role: 'check', kind: 'shell', model: null, usd: 0, round: 1, status: 'ok', startedAt: null, endedAt: null }]) assert.equal(usableCall(g), true);
  // calls가 배열이 아닌 기록·null 기록도 던지지 않는다
  assert.doesNotThrow(() => suggestLimits({ task: TASK, plan: { rounds: 1 }, history: { tasks: [null, { id: 'T-2', calls: null }, { id: 'T-3', calls: { a: 1 } }] } }));
});

test('L11 C2: 데이터 폴더의 지난 기록에 null 호출이 섞여 있어도 계획 작업이 PLANNED, 근거에 뺀 건수', async () => {
  const s = setup(ready());
  fs.mkdirSync(path.join(s.dataDir, 'tasks'), { recursive: true });
  const past = { id: 'T-0050', status: 'READY', calls: [null, call('impl', 2, 1, 15), { ...call('fix', 1, 2), usd: 'x' }] };
  fs.writeFileSync(path.join(s.dataDir, 'tasks', 'T-0050.json'), JSON.stringify(past));
  assert.deepEqual(E.limitHistory(s.dataDir, 'T-9999').tasks[0].calls[0], null);
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  assert.match(st.plan.suggestion.maxUsd.basis, /지난 1건 claude-opus-5-5 구현 호출 평균 \$2\.00/);
  assert.match(st.plan.suggestion.maxUsd.basis, /깨진 호출 항목 2건 뺌/);
});

test('L11 C2 F3: 유한하지 않은 비용(1e400)의 장시간 호출은 비용·호출 수·시간 계산에서 빼고 제외 1건 — 유효한 호출만의 $6·20분 유지', () => {
  const inf = JSON.parse('1e400');
  assert.equal(inf, Infinity);
  const good = [call('impl', 2, 1, 5)];
  const huge = { ...call('impl', 0, 1, 300), usd: inf };
  assert.equal(usableCall(huge), false);
  assert.equal(usableCall({ ...huge, usd: -inf }), false);
  assert.equal(usableCall({ ...huge, usd: NaN }), false);
  // 비용 미집계 표현(없음·null)은 그대로 허용
  assert.equal(usableCall({ ...huge, usd: null }), true);
  assert.equal(usableCall({ ...huge, usd: undefined }), true);
  const clean = suggestLimits({ task: TASK, plan: { rounds: 2 }, history: { tasks: [{ id: 'T-1', calls: good }] } });
  assert.equal(clean.maxUsd.value, 6);
  assert.equal(clean.callTimeoutMin.value, 20);
  const mixed = suggestLimits({ task: TASK, plan: { rounds: 2 }, history: { tasks: [{ id: 'T-1', calls: [huge, ...good] }] } });
  assert.equal(mixed.maxUsd.value, 6);
  assert.equal(mixed.callTimeoutMin.value, 20);
  assert.equal(mixed.maxUsd.basis, `${clean.maxUsd.basis} · 깨진 호출 항목 1건 뺌`);
  assert.equal(mixed.callTimeoutMin.basis, `${clean.callTimeoutMin.basis} · 깨진 호출 항목 1건 뺌`);
  assert.match(mixed.maxUsd.basis, /지난 1건 claude-opus-5-5 구현 호출 평균 \$2\.00 × 1회\/회차/);

  // 데이터 폴더의 기록 글에 1e400이 그대로 있어도 같다
  const dir = tmpdir();
  fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
  const text = JSON.stringify({ id: 'T-0050', status: 'READY', calls: [{ ...huge, usd: 0 }, ...good] }).replace('"usd":0', '"usd":1e400');
  fs.writeFileSync(path.join(dir, 'tasks', 'T-0050.json'), text);
  const history = E.limitHistory(dir, 'T-9999');
  assert.equal(history.tasks[0].calls[0].usd, Infinity);
  const fromDisk = suggestLimits({ task: TASK, plan: { rounds: 2 }, history });
  assert.equal(fromDisk.maxUsd.value, 6);
  assert.equal(fromDisk.callTimeoutMin.value, 20);
  assert.match(fromDisk.maxUsd.basis, /깨진 호출 항목 1건 뺌/);
});

// ───────────── C3: 승인 본문 ─────────────
test('L11 C3: approve — limits 없음·빈 객체는 허용, null·객체 아님·개별 값 null은 400이고 PLANNED 그대로, 구현 호출 없음', async (t) => {
  assert.equal(approveLimits(TASK, null, undefined).ok, true);
  assert.equal(approveLimits(TASK, null, {}).ok, true);
  assert.match(approveLimits(TASK, null, null).error, /limits는 객체여야 함 \(null\)/);
  assert.match(approveLimits(TASK, null, { maxRounds: null }).error, /limits\.maxRounds: 양수 정수여야 함 \(null\)/);

  const s = setup(ready());
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const r = await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) });
    ids.push(r.json.id);
    await until(srv.url, r.json.id, (j) => j.status === 'PLANNED');
  }
  for (const body of [{ limits: null }, { limits: 'x' }, { limits: [] }, { limits: 2 }, { limits: { maxRounds: null } }, { limits: { maxUsd: null } }, { limits: { callTimeoutMin: null, maxRounds: 2 } }]) {
    const r = await api(srv.url, `/api/tasks/${ids[0]}/approve`, { method: 'POST', body });
    assert.equal(r.status, 400, JSON.stringify(body));
    const st = load(s.dataDir, ids[0]);
    assert.equal(st.status, 'PLANNED', JSON.stringify(body));
    assert.equal(st.plan.approvedAt, null);
    assert.equal(srv.runs.has(ids[0]), false);
  }
  assert.ok(!readArgs(s.env).some((a) => a.role === 'impl'), '400 뒤 구현 호출 없음');
  assert.throws(() => E.approveTask(ids[0], { limits: null }, { dataDir: s.dataDir }), E.ApproveError);
  // 빈 객체 · 키 없음은 제안값으로 승인
  assert.equal((await api(srv.url, `/api/tasks/${ids[0]}/approve`, { method: 'POST', body: { limits: {} } })).status, 202);
  assert.equal((await api(srv.url, `/api/tasks/${ids[1]}/approve`, { method: 'POST', body: {} })).status, 202);
  for (const id of ids) await until(srv.url, id, (j) => j.status === 'READY');
});

// ───────────── C4: 화면 — 늦은 상세 응답, 승인 대상 ─────────────
/** 아주 작은 가짜 DOM으로 ui/app.js를 띄운다. fetch는 시험이 정한다. 반환: { el(선택자), fire(종류, ev), flush, done() } */
async function bootApp({ hash, fetchImpl }) {
  class El {
    constructor() {
      this._html = '';
      this.children = [];
      this.dataset = {};
      this.textContent = '';
      this.className = '';
      this.hidden = false;
      this.scrollTop = 0;
      this.ls = {};
    }
    get innerHTML() {
      return this._html;
    }
    set innerHTML(h) {
      this._html = h;
      this.children = Array.from({ length: (h.match(/<div class="part"><\/div>/g) || []).length }, () => new El());
    }
    get html() {
      return this.children.length ? this.children.map((c) => c.innerHTML).join('') : this._html;
    }
    contains() {
      return false;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    addEventListener(type, fn) {
      (this.ls[type] ||= []).push(fn);
    }
    focus() {}
    closest() {
      return null;
    }
  }
  const els = new Map();
  const el = (s) => els.get(s) || (els.set(s, new El()), els.get(s));
  const doc = new El();
  doc.querySelector = el;
  doc.activeElement = null;
  doc.body = new El();
  const win = new El();
  const keep = {};
  const G = {
    document: doc,
    window: win,
    location: { hash, host: 'test' },
    history: { replaceState: () => {} },
    fetch: fetchImpl,
    requestAnimationFrame: () => 0,
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  for (const [k, v] of Object.entries(G)) {
    keep[k] = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  const done = () => {
    for (const [k, d] of Object.entries(keep)) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const fire = (type, ev) => {
    for (const fn of (type === 'hashchange' ? win : doc).ls[type] || []) fn(ev);
  };
  await import(`../ui/app.js?boot=${Date.now()}-${Math.random()}`);
  return { el, fire, flush, done, doc };
}

test('L11 C4: A 상세 응답을 늦추고 B를 먼저 그린 뒤 한도를 고치면, A 응답이 와도 B의 상세·고친 값이 남고 승인은 B에만 간다', async (t) => {
  const s = setup(ready());
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED');
  const mk = (tid, title, rounds) => {
    const x = structuredClone(st);
    Object.assign(x, { id: tid, title });
    x.task.title = title;
    x.plan.suggestion.maxRounds.value = rounds;
    return x;
  };
  const sa = mk('T-0001', '가 작업', 2);
  const sb = mk('T-0002', '나 작업', 3);
  const detail = { 'T-0001': V.taskDetail(sa), 'T-0002': V.taskDetail(sb) };
  const list = { tasks: [V.listItem(sb), V.listItem(sa)] };
  let releaseA = null;
  let holdA = true;
  const posts = [];
  const res = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      posts.push({ url, body: JSON.parse(opts.body) });
      return res({ id: url.split('/')[3], status: 'RUNNING', limits: { maxRounds: 5, maxUsd: 1, callTimeoutMin: 1 } }, 202);
    }
    if (url === '/api/tasks') return res(list);
    const m = /^\/api\/tasks\/(T-\d+)$/.exec(url);
    if (m && m[1] === 'T-0001' && holdA) {
      holdA = false;
      return new Promise((r) => (releaseA = () => r(res(detail['T-0001']))));
    }
    if (m) return res(detail[m[1]]);
    return res({}, 404);
  };
  const app = await bootApp({ hash: '#/T-0001', fetchImpl });
  t.after(app.done);
  await app.flush();
  assert.equal(typeof releaseA, 'function', 'A 상세 요청이 대기 중');
  // B로 옮긴다 → B 상세가 먼저 와서 그려진다
  globalThis.location.hash = '#/T-0002';
  app.fire('hashchange');
  await app.flush();
  const aside = () => app.el('#aside').innerHTML;
  const main = () => app.el('#main').html;
  assert.match(main(), /나 작업/);
  assert.match(aside(), /data-limit="maxRounds"[^>]*value="3"/);
  // B의 회차를 5로 고친다 (브라우저처럼 입력 칸의 값이 먼저 바뀌고, 앱이 그린 글 기록을 맞춘다)
  app.el('#aside').innerHTML = aside().replace(/(data-limit="maxRounds"[^>]*value=)"3"/, '$1"5"');
  app.fire('input', { target: { dataset: { limit: 'maxRounds' }, value: '5', closest: (q) => (q === '#aside' ? {} : null) } });
  assert.match(aside(), /data-limit="maxRounds"[^>]*value="5"/);
  // 늦은 A 응답 도착: 버린다
  releaseA();
  await app.flush();
  assert.match(main(), /나 작업/, 'B 상세 유지');
  assert.doesNotMatch(main(), /가 작업/);
  assert.match(aside(), /data-limit="maxRounds"[^>]*value="5"/, 'B의 고친 값 유지');
  // 승인하고 시작 → B에만, 고친 값으로
  app.fire('click', { target: { closest: () => ({ dataset: { act: 'approve' } }) }, preventDefault() {} });
  await app.flush();
  assert.deepEqual(posts.map((p) => p.url), ['/api/tasks/T-0002/approve']);
  assert.equal(posts[0].body.limits.maxRounds, 5);

  // A로 옮겼는데 A 상세가 아직 그려지지 않았으면(화면은 B) 승인 요청을 보내지 않는다
  holdA = true;
  releaseA = null;
  globalThis.location.hash = '#/T-0001';
  app.fire('hashchange');
  await app.flush();
  assert.equal(typeof releaseA, 'function');
  app.fire('click', { target: { closest: () => ({ dataset: { act: 'approve' } }) }, preventDefault() {} });
  await app.flush();
  assert.equal(posts.length, 1, '그려진 상세와 고른 작업이 다르면 요청 없음');
  releaseA();
  await app.flush();
  assert.match(main(), /가 작업/, '고른 작업의 응답은 반영');
});

test('L11 C4: keepDetail·canApprove — 요청 id·그린 id·고른 id가 다르면 반영·승인하지 않는다, app.js가 이를 쓴다', () => {
  assert.equal(R.keepDetail('T-1', 'T-1'), true);
  assert.equal(R.keepDetail('T-1', 'T-2'), false);
  assert.equal(R.keepDetail('T-1', null), false);
  assert.equal(R.canApprove('T-1', 'T-1', 'T-1'), true);
  assert.equal(R.canApprove('T-1', 'T-2', 'T-2'), false, '그린 상세가 다른 작업');
  assert.equal(R.canApprove('T-2', 'T-1', 'T-2'), false, '고른 작업이 다름');
  assert.equal(R.canApprove(null, 'T-1', 'T-1'), false, '아직 그리지 않음');
  assert.equal(R.canApprove('T-1', 'T-1', undefined), false);
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  assert.match(app, /if \(R\.keepDetail\(id, S\.id\)\) \{\n\s+S\.detail = d;/);
  assert.match(app, /if \(!R\.canApprove\(S\.drawnId, S\.id, id\)\) return toast\(/);
  assert.match(app, /S\.drawnId = S\.detail\.id;/);
});

// ───────────── C5: lp approve 옵션 ─────────────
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

test('L11 C5: lp approve — 한도 옵션의 모든 등장에 값이 있어야 하고(원래 순서), 빠졌거나 다음이 다른 옵션이면 사용법 오류(1)·요청 없음', async (t) => {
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
  const P = String(port);
  const cases = [
    [['--rounds', '2', '--rounds'], '--rounds'],
    [['--usd', '3', '--usd'], '--usd'],
    [['--min', '5', '--rounds', '2', '--min'], '--min'],
    [['--rounds', '--port', P], '--rounds'],
    [['--usd', '--port', P, '--rounds', '2'], '--usd'],
    [['--min', '--timeout', '30'], '--min'],
    [['--rounds', '--interval', '1', '--usd', '3'], '--rounds'],
    [['--rounds', '2', '--usd', '3', '--rounds', '--min', '4'], '--rounds'],
  ];
  for (const [argv, flag] of cases) {
    const r = await lp(port, 'approve', 'T-0001', ...argv);
    assert.equal(r.code, 1, `${argv.join(' ')}: ${r.out}`);
    assert.equal(r.err, `${flag} 뒤에 값이 없음\n사용법: lp approve <id> [--rounds n] [--usd x] [--min m] [--goal "…"] [--answer "…"]…\n`, argv.join(' '));
    assert.deepEqual(seen, [], `${argv.join(' ')}: 승인 요청을 보내지 않는다`);
  }
  // 값이 모두 있으면 보낸다 (같은 옵션이 여러 번이면 마지막 값, --port는 어디 있어도 된다)
  let r = await lp(port, 'approve', 'T-0001', '--rounds', '2', '--usd', '3', '--rounds', '4', '--port', P);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(seen[0].body), { limits: { maxRounds: 4, maxUsd: 3 } });
  r = await lp(port, 'approve', 'T-0001', '--min', '7');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(seen[1].body), { limits: { callTimeoutMin: 7 } });
});

test('L11 C5 F4: lp approve — 빈 값을 준 뒤 같은 옵션에 정상 값을 줘도 사용법 오류(1)·요청 없음', async (t) => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(202, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'RUNNING', limits: { maxRounds: 2, maxUsd: 3, callTimeoutMin: 20 } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  const cases = [
    [['--rounds', '', '--rounds', '3'], '--rounds'],
    [['--usd', '', '--usd', '3'], '--usd'],
    [['--min', '', '--min', '4'], '--min'],
    [['--rounds', '2', '--usd', '', '--usd', '3', '--min', '4'], '--usd'],
    [['--min', '4', '--rounds', '', '--rounds', '2', '--port', String(port)], '--rounds'],
  ];
  for (const [argv, flag] of cases) {
    const r = await lp(port, 'approve', 'T-0001', ...argv);
    assert.equal(r.code, 1, `${JSON.stringify(argv)}: ${r.out}`);
    assert.equal(r.err, `${flag} 뒤에 값이 없음\n사용법: lp approve <id> [--rounds n] [--usd x] [--min m] [--goal "…"] [--answer "…"]…\n`, JSON.stringify(argv));
    assert.deepEqual(seen, [], `${JSON.stringify(argv)}: 요청 0건`);
  }
});

test('L11 C5 F5: 한도 옵션은 등록한 이름만 — cleanup --done constructor는 저장소 경로로 목록을 조회해 정상 종료, 다른 명령의 위치 인수는 그대로', async (t) => {
  const cwd = tmpdir();
  const repo = path.join(cwd, 'constructor');
  fs.mkdirSync(repo);
  const real = fs.realpathSync(repo);
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/api/tasks') res.end(JSON.stringify({ tasks: [{ id: 'T-0001', repo: real, status: 'DONE', cleaned: false }, { id: 'T-0002', repo: '/else', status: 'DONE', cleaned: false }] }));
    else if (req.url.endsWith('/cleanup')) res.end(JSON.stringify({ cleaned: { workspace: true, branches: [] } }));
    else res.end(JSON.stringify({ files: [], add: 0, del: 0, diff: '' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  const run = (...argv) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [LP, '--port', String(port), ...argv], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (x) => (out += x));
      p.stderr.on('data', (x) => (err += x));
      p.on('close', (code) => resolve({ code, out, err }));
    });
  let r = await run('cleanup', '--done', 'constructor');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.deepEqual(seen, ['GET /api/tasks', 'POST /api/tasks/T-0001/cleanup']);
  assert.match(r.out, /T-0001 정리함/);
  // 다른 이름(toString·__proto__)도 옵션이 아니다
  seen.length = 0;
  r = await run('cleanup', '--done', 'toString');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /정리할 끝난 작업 없음: toString/);
  assert.deepEqual(seen, ['GET /api/tasks']);
  // approve가 아닌 명령: 한도 옵션 모양의 위치 인수를 떼지 않는다
  seen.length = 0;
  r = await run('diff', 'T-0001', '--rounds');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(seen, [`GET /api/tasks/T-0001/diff?file=${encodeURIComponent('--rounds')}`]);
});
