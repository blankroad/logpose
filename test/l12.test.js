// L12 목표로 방향 잡기: 계획이 목표·방향·하지 않을 것을 세우고, 승인한 목표를 모든 역할이 기준으로 쓴다. 에이전트는 가짜(test/fake-agent.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { goalOf } from '../src/derive.js';
import * as E from '../src/engine.js';
import { buildPrompt, schemaFor, validateResult } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { load } from '../src/store.js';
import { validateTask } from '../src/taskfile.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { allMet, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LP = path.join(ROOT, 'skills', 'logpose', 'scripts', 'lp.mjs');
const H = { 'x-todo-client': '1', 'content-type': 'application/json' };

const GOAL = 'Ubuntu 서버에서 임베디드 C 저장소 작업이 사용자가 승인한 목표 쪽으로 끝난다';
const planOk = (over = {}) => ({
  goal: GOAL,
  direction: ['실제 사용 흐름을 먼저', '작게 만든다'],
  notGoals: ['드문 입력 방어', 'OS 샌드박스'],
  approach: '설계 A',
  alternatives: [{ shape: '설계 B', whyNot: '크다' }],
  files: [{ path: 'c1.txt', why: 'C1' }],
  steps: [{ conditions: ['C1', 'C2', 'C3', 'C4'], change: 'c1.txt를 쓴다', verify: 'npm test' }],
  risks: [],
  questions: [],
  size: 'small',
  rounds: 2,
  split: null,
  teams: [{ name: 'main', conditions: ['C1', 'C2', 'C3'], files: [], why: '나누지 않음' }],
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
const text = (h) => h.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** 목표 영향이 있는 검증 지적 */
const gf = (id, { severity = 'blocking', criterion = 'a', goalImpact = 'breaks', goalWhy = '실제 사용에서 일어남', condition = 'C1' } = {}) => ({
  id, condition, severity, criterion, file: 'x.txt', line: 1, brief: id, text: id, reason: '이유', repro: '재현', goalImpact, goalWhy,
});
const review = (findings) => ({ ...allMet(), verdict: findings.some((f) => f.severity === 'blocking') ? 'changes' : 'pass', findings, rechecks: [] });
const TASK = { conditions: ['C1', 'C2', 'C3', 'C4'].map((id) => ({ id, text: id, verify: id === 'C4' ? 'check' : 'review' })) };
const G = { text: GOAL, direction: ['실제 사용 흐름을 먼저'], notGoals: ['드문 입력 방어'] };

// ───────────── C1 ─────────────
test('C1: 작업 파일의 선택 필드 goal — 있으면 다듬어 task.goal, 빈 글·문자열이 아니면 필드 오류(서버 400), 없으면 지금과 같다', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  let r = validateTask(taskFile(repo, { goal: `  ${GOAL}\n` }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.task.goal, GOAL);
  r = validateTask(taskFile(repo));
  assert.equal(Object.hasOwn(r.task, 'goal'), false);
  for (const goal of ['', '   ', 3, null, ['x']]) {
    r = validateTask(taskFile(repo, { goal }));
    assert.deepEqual(r.errors.map((e) => e.field), ['goal'], JSON.stringify(goal));
  }
  const env = setupFake(root, ready());
  const srv = await startServer({ dataDir: env.LOGPOSE_DATA, port: 0 });
  t.after(() => srv.close());
  const res = await fetch(`${srv.url}/api/tasks`, { method: 'POST', headers: H, body: JSON.stringify(taskFile(repo, { goal: '' })) });
  assert.equal(res.status, 400);
  assert.deepEqual((await res.json()).errors.map((e) => e.field), ['goal']);
});

test('C1: 계획 반환의 goal·direction·notGoals — 빠짐·빈 목표·방향 1개·6개·빈 하지 않을 것은 형식 오류, 맞으면 정규화 값에 셋', () => {
  const errs = (o) => validateResult('plan', o, { task: TASK }).errors?.join('\n') ?? '';
  const ok = validateResult('plan', planOk({ goal: `  ${GOAL} ` }), { task: TASK });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value.goal, GOAL);
  assert.deepEqual(ok.value.direction, planOk().direction);
  assert.deepEqual(ok.value.notGoals, planOk().notGoals);
  const { goal, ...noGoal } = planOk();
  assert.match(errs(noGoal), /goal: 필수 필드가 없음/);
  assert.match(errs({ ...planOk(), notGoals: undefined }), /notGoals/);
  assert.match(errs(planOk({ goal: '  ' })), /goal: 목표가 비어 있음/);
  assert.match(errs(planOk({ direction: ['하나'] })), /direction: 우선할 것은 2~5개여야 함 \(받은 개수 1\)/);
  assert.match(errs(planOk({ direction: ['1', '2', '3', '4', '5', '6'] })), /받은 개수 6/);
  assert.match(errs(planOk({ direction: ['1', ' '] })), /direction\[1\]: 비어 있음/);
  assert.match(errs(planOk({ notGoals: [] })), /notGoals: 이번에 좇지 않을 것이 하나 이상/);
  assert.match(errs(planOk({ notGoals: [''] })), /notGoals\[0\]: 비어 있음/);
  assert.equal(validateResult('plan', planOk({ direction: ['1', '2', '3', '4', '5'] }), { task: TASK }).ok, true);
});

test('C1: 계획 지시문 — 작업 파일 goal이 있으면 그것을 보이고 바탕으로, 없으면 목적에서 세운다. 반환에 goal·direction·notGoals', () => {
  const task = { ...TASK, title: 't', purpose: '목적', nonScope: [], owned: ['**'], check: 'true' };
  const withGoal = buildPrompt('plan', { task: { ...task, goal: GOAL }, round: 0 });
  assert.match(withGoal, new RegExp(`작업 파일의 목표: ${GOAL}`));
  assert.match(withGoal, /goal\(다듬은 목표 한두 문장 — 왜 하는지, 성공하면 어떤 모습인지, 실제 사용 환경\. 위 작업 파일의 목표를 바탕으로\)/);
  assert.match(withGoal, /direction\(우선할 것 2~5개\), notGoals\(이번에 좇지 않을 것 1개 이상 — 드문 입력/);
  assert.match(withGoal, /반환: goal, direction, notGoals, approach/);
  assert.doesNotMatch(withGoal, /## 목표 \(사용자가 승인한 기준\)/, '계획 지시문에는 확정 목표 절이 없다');
  const without = buildPrompt('plan', { task, round: 0 });
  assert.doesNotMatch(without, /작업 파일의 목표/);
  assert.match(without, /목적에서 세운다/);
});

// ───────────── C2 ─────────────
test('C2: 승인 goal — 주면 확정 목표, 빼면 계획의 goal. 방향·하지 않을 것은 계획 그대로 plan에 기록. 빈 글·문자열이 아니면 ApproveError로 PLANNED 유지', async () => {
  const s = setup(ready());
  const a = E.createTask(planTask(s.repo), { dataDir: s.dataDir }).id;
  const b = E.createTask(planTask(s.repo), { dataDir: s.dataDir }).id;
  for (const id of [a, b]) assert.equal((await E.runTask(id, { dataDir: s.dataDir })).status, 'PLANNED');
  assert.equal(goalOf(load(s.dataDir, a)), null, '승인 전에는 확정 목표가 없다');
  for (const goal of ['', '  ', 3, {}, ['x']]) {
    assert.throws(() => E.approveTask(a, { goal }, { dataDir: s.dataDir }), E.ApproveError, JSON.stringify(goal));
    const st = load(s.dataDir, a);
    assert.equal(st.status, 'PLANNED');
    assert.equal(st.plan.approvedAt, null);
    assert.equal(st.plan.goal, undefined);
  }
  let st = E.approveTask(a, { goal: '  고친 목표: 실제 보드에서 돈다 ' }, { dataDir: s.dataDir });
  assert.equal(st.plan.goal, '고친 목표: 실제 보드에서 돈다');
  assert.deepEqual(st.plan.direction, planOk().direction);
  assert.deepEqual(st.plan.notGoals, planOk().notGoals);
  assert.deepEqual(goalOf(st), { text: '고친 목표: 실제 보드에서 돈다', direction: planOk().direction, notGoals: planOk().notGoals });
  // L13 C4: goal: null은 오류(생략만 계획의 목표)
  assert.throws(() => E.approveTask(b, { goal: null }, { dataDir: s.dataDir }), E.ApproveError);
  assert.equal(load(s.dataDir, b).status, 'PLANNED');
  st = E.approveTask(b, {}, { dataDir: s.dataDir });
  assert.equal(st.plan.goal, GOAL);
  assert.equal(load(s.dataDir, b).plan.goal, GOAL, '상태 기록에 남는다');
});

test('C2: 목표 없는 이전 계획은 goal 없이 승인하면 목표 없음, 계획 단계 없는 작업은 작업 파일 goal이 확정 목표(없으면 null)', () => {
  const planned = { task: { plan: true, conditions: [] }, plan: { result: planOk({ goal: undefined }), approvedAt: null } };
  assert.equal(goalOf(planned), null);
  assert.equal(goalOf({ ...planned, plan: { ...planned.plan, approvedAt: 'x' } }), null, '이전 기록: 승인됐지만 plan.goal이 없다');
  assert.deepEqual(goalOf({ task: { goal: GOAL } }), { text: GOAL, direction: [], notGoals: [] });
  assert.equal(goalOf({ task: {} }), null);
  // 계획 단계 작업은 작업 파일 goal이 있어도 승인 전엔 확정 목표가 아니다
  assert.equal(goalOf({ task: { plan: true, goal: GOAL }, plan: { approvedAt: null } }), null);
});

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

test('C2: POST approve의 goal — 빈 글·문자열이 아니면 400(PLANNED 유지), 주면 응답·plan.goal·상세 goal이 그 글', async (t) => {
  const s = setup(ready());
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const id = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  let d = await until(srv.url, id, (j) => j.status === 'PLANNED');
  assert.equal(d.plan.result.goal, GOAL);
  assert.equal(d.goal, null);
  for (const goal of [' ', 7, false]) {
    const r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: { goal } });
    assert.equal(r.status, 400, JSON.stringify(goal));
    assert.match(r.json.error, /goal/);
    assert.equal(load(s.dataDir, id).status, 'PLANNED');
  }
  const r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: { goal: '서버로 고친 목표' } });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.equal(r.json.goal, '서버로 고친 목표');
  d = await until(srv.url, id, (j) => j.status === 'READY');
  assert.equal(load(s.dataDir, id).plan.goal, '서버로 고친 목표');
  assert.deepEqual(d.goal, { text: '서버로 고친 목표', direction: planOk().direction, notGoals: planOk().notGoals });
  assert.equal(d.plan.goal, '서버로 고친 목표');
});

test('C2: PLANNED 화면 맨 위의 목표 입력칸(계획 goal로 채움)·방향·하지 않을 것, 고친 목표는 다시 그려도 남고 승인 본문에 간다', async () => {
  const s = setup(ready(planOk({ goal: '목표 <b>&' })));
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  const d = V.taskDetail(st);
  const main = R.dashboardParts(d, { open: new Set() }).join('\n');
  assert.match(main, /<textarea id="plan-goal" data-goal rows="3">목표 &lt;b&gt;&amp;<\/textarea>/);
  const t = text(main);
  assert.match(t, /방향실제 사용 흐름을 먼저작게 만든다/);
  assert.match(t, /하지 않을 것드문 입력 방어OS 샌드박스/);
  // 맨 위: 목표 칸이 계획 본문(질문·규모·고른 설계)보다 앞
  assert.ok(main.indexOf('data-goal') < main.indexOf('고른 설계'));
  assert.ok(main.indexOf('data-goal') < main.indexOf('규모'));
  // 고치지 않으면 계획의 goal을 보낸다
  assert.equal(R.approveBody(d, null).goal, '목표 <b>&');
  // 고친 글: 다시 그려도 칸과 승인 본문이 같은 글
  const edits = R.editGoal(R.editLimit(null, d.id, 'maxRounds', '4'), d.id, '고친 목표');
  const again = R.dashboardParts(V.taskDetail(load(s.dataDir, id)), { open: new Set(), edits }).join('\n');
  assert.match(again, /data-goal rows="3">고친 목표<\/textarea>/);
  assert.deepEqual(R.approveBody(d, edits), { ok: true, limits: { maxRounds: 4, maxUsd: d.plan.suggestion.maxUsd.value }, goal: '고친 목표' });
  // 앞뒤 공백은 다듬어 보낸다
  assert.equal(R.approveBody(d, R.editGoal(null, d.id, '  다듬을 목표\n')).goal, '다듬을 목표');
  // 계획에 목표가 있는데 칸을 비우거나 공백만 남기면 보내지 않고 목표를 입력하라는 오류
  for (const blank of ['', '   ', '\n\t ']) {
    assert.deepEqual(R.approveBody(d, R.editGoal(R.editLimit(null, d.id, 'maxRounds', '4'), d.id, blank)), { ok: false, error: '목표: 비어 있음 — 목표를 입력한다 (계획의 목표로 되돌리려면 계획의 글을 다시 넣는다)' }, JSON.stringify(blank));
  }
  // 목표가 없는 이전 계획은 빈 칸으로 승인할 수 있다(goal을 빼고 보낸다 — 목표 없이 승인)
  const old = { ...d, plan: { ...d.plan, result: (({ goal, ...rest }) => rest)(d.plan.result) } };
  for (const e of [null, R.editGoal(null, d.id, '  ')]) {
    const b = R.approveBody(old, e);
    assert.equal(b.ok, true);
    assert.equal(Object.hasOwn(b, 'goal'), false);
  }
  assert.equal(R.approveBody(old, R.editGoal(null, d.id, '새 목표')).goal, '새 목표');
  // 다른 작업의 글은 따라오지 않는다
  assert.equal(R.approveBody({ ...d, id: 'T-0999' }, edits).goal, '목표 <b>&');
  assert.equal(R.focusKey('TEXTAREA', { goal: '' }), 'textarea[data-goal]');
  // app.js: 목표 입력을 같은 기억에 두고 본문 칸을 맞춰 두며, 승인 요청에 goal을 보낸다
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  assert.match(app, /S\.limitEdits = R\.editGoal\(S\.limitEdits, S\.detail\.id, el\.value\)/);
  assert.match(app, /R\.dashboardParts\(S\.detail, \{ open: S\.open, logs: S\.logs, edits: S\.limitEdits \}\)/);
  assert.match(app, /body: \{ limits: body\.limits, goal: body\.goal(, answers: body\.answers)?(, teams: body\.teams)? \}/);
  // 본문 오류(빈 목표)는 승인 요청을 보내기 전에 알린다
  assert.match(app, /const body = R\.approveBody\(S\.detail, S\.limitEdits\);\n\s+if \(!body\.ok\) return toast\(body\.error, true\);\n\s+try \{\n\s+const r = await req\(`\/api\/tasks\/\$\{id\}\/approve`/);
});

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

test('C2: lp approve --goal — 본문에 goal, 값이 없거나 빈 글이면 사용법 오류(1)·요청 없음, 생략하면 goal 없이', async (t) => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (x) => (body += x));
    req.on('end', () => {
      seen.push(JSON.parse(body));
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'RUNNING', limits: { maxRounds: 2, maxUsd: 3, callTimeoutMin: 20 }, goal: 'g' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  for (const argv of [['--goal'], ['--goal', ''], ['--goal', '--rounds', '2'], ['--goal', '  ']]) {
    const r = await lp(port, 'approve', 'T-0001', ...argv);
    assert.equal(r.code, 1, JSON.stringify(argv));
    assert.match(r.err, /--goal( 뒤에 값이 없음|이 비어 있음)\n사용법: lp approve <id> \[--rounds n\] \[--usd x\] \[--min m\] \[--goal "…"\]/);
    assert.deepEqual(seen, [], JSON.stringify(argv));
  }
  let r = await lp(port, 'approve', 'T-0001', '--goal', '보드에서 돈다', '--rounds', '2');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\n목표: g/);
  r = await lp(port, 'approve', 'T-0001');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(seen, [{ limits: { maxRounds: 2 }, goal: '보드에서 돈다' }, { limits: {} }]);
});

// ───────────── C3 ─────────────
test('C3: 확정 목표가 있으면 구현·수정·검증·중재 지시문 맨 앞(머리 줄 바로 뒤)에 목표·방향·하지 않을 것과 역할별 규칙, 없으면 지금과 같다', () => {
  const task = { ...TASK, title: 't', purpose: '목적', nonScope: [], owned: ['**'], check: 'true' };
  const base = { task, round: 2, fixes: [], check: { exit: 0, pass: true, tail: '' }, work: { summary: 's' }, reviews: { rev1: review([]), rev2: review([]) } };
  const rules = {
    impl: /목표에 필요하지 않은 방어·일반화는 하지 않는다/,
    fix: /목표에 필요하지 않은 방어·일반화는 하지 않는다/,
    rev1: /차단 기준 \(a\)·\(b\)로 내는 차단 지적은 goalImpact가 breaks여야 한다[\s\S]*\(c\) 검사 실패·\(d\) 이번 회차 회귀는 목표 영향과 관계없이/,
    rev2: /goalImpact: breaks\(목표의 실제 사용에서 일어나 목표를 깨뜨림\) \| minor\(실제로 일어나지만 목표를 깨지 않음\) \| none\(드문 입력·하지 않을 것에 해당\)/,
    med: /fix로 판정할 수 있는 지적은 goalImpact가 breaks이거나 판정 기준\(criterion\)이 c·d인 것뿐이다\. goalImpact가 minor면 record 또는 hold, none이면 record/,
  };
  for (const [role, rule] of Object.entries(rules)) {
    const p = buildPrompt(role, { ...base, goal: G });
    const lines = p.split('\n');
    assert.match(lines[0], new RegExp(`^\\[logpose role=${role} `));
    assert.equal(lines[1], '## 목표 (사용자가 승인한 기준)', role);
    assert.equal(lines[2], `목표: ${GOAL}`);
    assert.match(p, /방향\(우선할 것\):\n- 실제 사용 흐름을 먼저\n하지 않을 것:\n- 드문 입력 방어/);
    assert.match(p, rule, role);
    const none = buildPrompt(role, base);
    assert.doesNotMatch(none, /## 목표|goalImpact|방어·일반화/, role);
    assert.match(none.split('\n')[1], /^# 작업: t$/, `${role}: 목표가 없으면 머리 줄 다음이 바로 작업`);
    // 목표 없는 지시문은 goal 키가 없는 것과 같다
    assert.equal(buildPrompt(role, { ...base, goal: null }), none);
  }
  // 목표 없는 중재 지시문: 검증 반환의 빈 목표 영향 칸(null)을 넣지 않는다
  const f = { ...gf('R1-1-1'), goalImpact: null, goalWhy: null };
  const med = buildPrompt('med', { ...base, reviews: { rev1: review([f]), rev2: review([]) } });
  assert.doesNotMatch(med, /goalImpact|goalWhy/);
  const medG = buildPrompt('med', { ...base, goal: G, reviews: { rev1: review([gf('R1-1-1', { goalImpact: 'minor' })]), rev2: review([]) } });
  assert.match(medG, /"goalImpact": "minor"/);
});

test('C3: 엔진 — 작업 파일 goal이 있는 작업은 모든 지시문에 목표 절, 승인한 계획 작업은 고친 목표, 목표 없는 작업은 목표 절 없음', async () => {
  const s = setup(ready());
  const a = E.createTask(taskFile(s.repo, { goal: GOAL }), { dataDir: s.dataDir }).id;
  assert.equal((await E.runTask(a, { dataDir: s.dataDir })).status, 'READY');
  let args = readArgs(s.env);
  for (const role of ['impl', 'rev1', 'rev2', 'med']) {
    const p = args.find((x) => x.role === role).prompt;
    assert.match(p, new RegExp(`^\\[logpose role=${role} round=1 attempt=1\\]\\n## 목표 \\(사용자가 승인한 기준\\)\\n목표: ${GOAL}\\n방향\\(우선할 것\\):\\n\\(없음\\)`), role);
  }
  fs.rmSync(s.env.FAKE_ARGS);
  const b = E.createTask(taskFile(s.repo), { dataDir: s.dataDir }).id;
  assert.equal((await E.runTask(b, { dataDir: s.dataDir })).status, 'READY');
  args = readArgs(s.env);
  for (const x of args) assert.doesNotMatch(x.prompt, /## 목표/, x.role);
  fs.rmSync(s.env.FAKE_ARGS);
  const c = E.createTask(planTask(s.repo), { dataDir: s.dataDir }).id;
  await E.runTask(c, { dataDir: s.dataDir });
  E.approveTask(c, { goal: '고친 목표' }, { dataDir: s.dataDir });
  assert.equal((await E.runTask(c, { dataDir: s.dataDir })).status, 'READY');
  args = readArgs(s.env);
  assert.doesNotMatch(args.find((x) => x.role === 'plan').prompt, /## 목표 \(사용자가 승인한 기준\)/);
  for (const role of ['impl', 'rev1', 'rev2', 'med']) {
    assert.match(args.find((x) => x.role === role).prompt, /\n## 목표 \(사용자가 승인한 기준\)\n목표: 고친 목표\n방향\(우선할 것\):\n- 실제 사용 흐름을 먼저\n- 작게 만든다\n하지 않을 것:\n- 드문 입력 방어\n- OS 샌드박스/, role);
  }
});

// ───────────── C4 ─────────────
test('C4: 목표 있는 작업의 검증 반환 — (a)·(b)·기준 없음 차단은 breaks여야, (c)·(d)는 관계없이, goalImpact·goalWhy 빈 값은 형식 오류', () => {
  const v = (findings, goal = G) => validateResult('rev1', review(findings), { task: TASK, round: 1, reviewer: 1, goal });
  const errs = (fs, goal) => v(fs, goal).errors?.join('\n') ?? '';
  for (const goalImpact of ['minor', 'none']) {
    assert.match(errs([gf('a', { goalImpact })]), new RegExp(`findings\\[0\\]\\.goalImpact: 차단 기준 \\(a\\)로 낸 차단 지적은 goalImpact가 breaks여야 함 \\(받은 값 "${goalImpact}"\\)`));
    assert.match(errs([gf('b', { criterion: 'b', goalImpact })]), /차단 기준 \(b\)로 낸 차단 지적은 goalImpact가 breaks여야 함/);
  }
  assert.match(errs([gf('n', { criterion: null, goalImpact: 'minor' })]), /차단 기준 \(a\)·\(b\)로 낸 차단 지적은 goalImpact가 breaks여야 함/);
  assert.equal(v([gf('a')]).ok, true);
  assert.equal(v([gf('c', { criterion: 'c', goalImpact: 'none' })]).ok, true);
  assert.equal(v([gf('d', { criterion: 'd', goalImpact: 'minor' })]).ok, true);
  assert.equal(v([gf('nb', { severity: 'nonblocking', criterion: null, goalImpact: 'none' })]).ok, true);
  assert.match(errs([gf('x', { goalImpact: null })]), /findings\[0\]\.goalImpact: 목표가 있는 작업이라 breaks \| minor \| none 중 하나를 쓴다/);
  assert.match(errs([gf('x', { severity: 'nonblocking', criterion: null, goalWhy: ' ' })]), /findings\[0\]\.goalWhy: 목표 영향의 이유 한 줄이 없음/);
  assert.match(errs([gf('x', { severity: 'nonblocking', criterion: null, goalWhy: null })]), /goalWhy/);
  assert.match(errs([gf('x', { goalImpact: 'big' })]), /goalImpact: breaks \| minor \| none \| null 중 하나여야 함/);
  const ok = v([gf('a', { goalWhy: '보드에서 실제로 난다' })]);
  assert.deepEqual([ok.value.findings[0].goalImpact, ok.value.findings[0].goalWhy], ['breaks', '보드에서 실제로 난다']);
  // 목표 있는 작업의 스키마: 지적마다 goalImpact·goalWhy 필수 (codex strict)
  const { goalImpact, goalWhy, ...noField } = gf('a');
  assert.match(errs([noField]), /findings\[0\]\.goalImpact: 필수 필드가 없음/);
  assert.match(errs([noField]), /findings\[0\]\.goalWhy: 필수 필드가 없음/);
  // 목표 없는 작업: 지금 스키마·규칙 그대로 — 두 필드가 없는 기존 반환이 통과(목표 영향 null로 기록), 있으면 스키마에 없는 필드
  const plain = v([noField], null);
  assert.equal(plain.ok, true, plain.errors?.join('\n'));
  assert.deepEqual([plain.value.findings[0].goalImpact, plain.value.findings[0].goalWhy], [null, null]);
  assert.match(errs([gf('a', { goalImpact: 'minor' })], null), /findings\[0\]\.goalImpact: 스키마에 없는 필드/);
});

test('C7: 검증 반환 스키마는 확정 목표 유무로 고른다 — 에이전트에 넘기는 스키마와 앱의 검사가 같다', async () => {
  assert.deepEqual(Object.keys(schemaFor('rev1').properties.findings.items.properties).filter((k) => k.startsWith('goal')), []);
  assert.deepEqual(schemaFor('rev2', {}), schemaFor('rev2'));
  const gs = schemaFor('rev1', { goal: G }).properties.findings.items;
  assert.ok(gs.required.includes('goalImpact') && gs.required.includes('goalWhy'));
  assert.deepEqual(gs.properties.goalImpact.enum, ['breaks', 'minor', 'none', null]);
  // 엔진: 목표 없는 작업은 지금 스키마, 목표 있는 작업은 목표 스키마를 에이전트에 넘긴다
  for (const goal of [null, GOAL]) {
    const s = setup(ready());
    const { id } = E.createTask(taskFile(s.repo, goal ? { goal } : {}), { dataDir: s.dataDir });
    const st = await E.runTask(id, { dataDir: s.dataDir });
    assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
    for (const role of ['rev1', 'rev2']) {
      const { argv, kind } = readArgs(s.env).find((a) => a.role === role);
      const at = (flag) => argv[argv.indexOf(flag) + 1];
      const sent = JSON.parse(kind === 'codex' ? fs.readFileSync(at('--output-schema'), 'utf8') : at('--json-schema'));
      assert.deepEqual(sent, schemaFor(role, goal ? { goal: { text: goal } } : {}), `${role} goal=${!!goal}`);
    }
  }
});

test('C4: 엔진 — 목표 있는 작업에서 검증이 (a) 차단을 minor로 두 번 내면 BLOCKED(형식 오류), 사유에 규칙', async () => {
  const bad = { result: review([gf('x', { goalImpact: 'minor' })]) };
  const s = setup({ ...ready(), rev1: bad });
  const { id } = E.createTask(taskFile(s.repo, { goal: GOAL }), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.equal(st.blocked.role, 'rev1');
  assert.match(st.blocked.reason, /형식 오류 2회 연속 \(rev1\): findings\[0\]\.goalImpact: 차단 기준 \(a\)로 낸 차단 지적은 goalImpact가 breaks여야 함/);
  assert.deepEqual(st.calls.filter((c) => c.role === 'rev1').map((c) => c.status), ['invalid', 'invalid']);
  const retry = readArgs(s.env).find((a) => a.role === 'rev1' && a.attempt === 2).prompt;
  assert.match(retry, /## 직전 반환의 형식 오류\n[^\n]*\n- findings\[0\]\.goalImpact: 차단 기준 \(a\)/);
  // 목표 영향 필드가 없는 같은 지적(기존 형식)은 목표 없는 작업에서 통과한다 (가짜 에이전트는 두 필드를 채우지 않는다)
  const { goalImpact, goalWhy, ...plainFinding } = gf('x', { goalImpact: 'minor' });
  const s2 = setup({ ...ready(), rev1: { result: review([plainFinding]) }, med: { result: { brief: 'b', decisions: [{ finding: 'R1-1-1', decision: 'record', criterion: null, brief: 'b', reason: 'r' }], fixes: [], summary: 's' } } });
  const b = E.createTask(taskFile(s2.repo), { dataDir: s2.dataDir }).id;
  const st2 = await E.runTask(b, { dataDir: s2.dataDir });
  assert.equal(st2.status, 'READY', JSON.stringify(st2.blocked));
  assert.deepEqual(V.taskDetail(st2).findings.map((f) => [f.goalImpact, f.goalWhy]), [[null, null]]);
});

// ───────────── C5 ─────────────
test('C5: 목표 있는 작업의 중재 — fix는 breaks 또는 기준 c·d만, minor는 record·hold, none은 record. 목표 없는 작업은 지금 규칙', () => {
  const findings = [
    { id: 'B', goalImpact: 'breaks' },
    { id: 'M', goalImpact: 'minor' },
    { id: 'N', goalImpact: 'none' },
  ];
  const med = (finding, decision, criterion = 'a') => ({
    brief: 'b',
    decisions: findings.map((f) => (f.id === finding ? { finding, decision, criterion, brief: 'b', reason: 'r' } : { finding: f.id, decision: 'record', criterion: null, brief: 'b', reason: 'r' })),
    fixes: decision === 'fix' ? [{ id: 'F1', findings: [finding], condition: 'C1', brief: 'b', instruction: '고친다' }] : [],
    summary: 's',
  });
  const v = (o, goal = G) => validateResult('med', o, { task: TASK, round: 1, findings, goal });
  const errs = (o, goal) => v(o, goal).errors?.join('\n') ?? '';
  assert.match(errs(med('M', 'fix')), /decisions\[1\]\.decision: M의 goalImpact가 minor이라 fix로 할 수 없음 — fix는 goalImpact가 breaks이거나 기준\(criterion\)이 c·d인 지적만/);
  assert.match(errs(med('N', 'fix')), /N의 goalImpact가 none이라 fix로 할 수 없음/);
  assert.match(errs(med('N', 'fix', null)), /N의 goalImpact가 none이라 fix로 할 수 없음/);
  assert.match(errs(med('N', 'hold', null)), /decisions\[2\]\.decision: N의 goalImpact가 none\(목표 밖\)이라 record로 한다/);
  assert.equal(v(med('B', 'fix')).ok, true);
  assert.equal(v(med('M', 'fix', 'c')).ok, true);
  assert.equal(v(med('N', 'fix', 'd')).ok, true);
  assert.equal(v(med('M', 'hold', null)).ok, true);
  assert.equal(v(med('M', 'record', null)).ok, true);
  assert.equal(v(med('N', 'record', null)).ok, true);
  // 목표 없는 작업: fix on minor·none도 통과(지금 규칙)
  for (const id of ['M', 'N']) assert.equal(v(med(id, 'fix'), null).ok, true, id);
  assert.equal(v(med('N', 'hold', null), null).ok, true);
});

test('C5: 목표 있는 작업의 수정 항목은 fix 판정 지적을 하나 이상 연결해야 한다 — 목표 밖을 record로 두고 빈 연결로 내면 형식 오류', async () => {
  const findings = [{ id: 'N', goalImpact: 'none' }];
  const out = {
    brief: 'b',
    decisions: [{ finding: 'N', decision: 'record', criterion: null, brief: 'b', reason: 'r' }],
    fixes: [{ id: 'F1', findings: [], condition: 'C1', brief: 'b', instruction: '드문 입력도 막는다' }],
    summary: 's',
  };
  const r = validateResult('med', out, { task: TASK, round: 1, findings, goal: G });
  assert.equal(r.ok, false);
  assert.match(r.errors.join('\n'), /fixes\[0\]\.findings: 목표가 있는 작업이라 수정 항목마다 fix 판정을 받은 지적을 하나 이상 연결한다/);
  // 연결된 지적이 fix가 아니면 기존 검사도 함께
  assert.match(validateResult('med', { ...out, fixes: [{ ...out.fixes[0], findings: ['N'] }] }, { task: TASK, round: 1, findings, goal: G }).errors.join('\n'), /fixes\[0\]\.findings: N는 fix 판정이 아님/);
  // 목표 없는 작업은 지금 규칙(빈 연결 허용)
  assert.equal(validateResult('med', out, { task: TASK, round: 1, findings }).ok, true);
  assert.match(buildPrompt('med', { task: { ...TASK, title: 't', purpose: 'p', nonScope: [], owned: ['x'], check: 'c' }, round: 1, goal: G, reviews: { rev1: review([]), rev2: review([]) } }), /수정 항목\(fixes\)마다 findings에 fix 판정을 받은 지적을 하나 이상 연결한다/);

  // 엔진: 두 번 연속이면 기존 형식 오류 경로로 BLOCKED
  const rev = { result: review([gf('x', { severity: 'outOfScope', criterion: null, condition: null, goalImpact: 'none' })]) };
  const med = { result: { ...out, decisions: [{ ...out.decisions[0], finding: 'R1-1-1' }] } };
  const s = setup({ ...ready(), rev1: rev, med });
  const { id } = E.createTask(taskFile(s.repo, { goal: GOAL }), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.equal(st.blocked.role, 'med');
  assert.deepEqual(st.calls.filter((c) => c.role === 'med').map((c) => c.status), ['invalid', 'invalid']);
  assert.match(st.blocked.reason, /fixes\[0\]\.findings: 목표가 있는 작업이라/);
});

test('C5: 엔진 — 목표 있는 작업에서 중재가 minor 지적을 fix로 두 번 내면 BLOCKED(형식 오류), breaks는 fix로 다음 회차 수정', async () => {
  const rev = { result: review([gf('x', { severity: 'nonblocking', criterion: null, goalImpact: 'minor' })]) };
  const fixMinor = { result: { brief: 'b', decisions: [{ finding: 'R1-1-1', decision: 'fix', criterion: 'a', brief: 'b', reason: 'r' }], fixes: [{ id: 'F1', findings: ['R1-1-1'], condition: 'C1', brief: 'b', instruction: '고친다' }], summary: 's' } };
  const s = setup({ ...ready(), rev1: rev, med: fixMinor });
  const { id } = E.createTask(taskFile(s.repo, { goal: GOAL }), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.equal(st.blocked.role, 'med');
  assert.match(st.blocked.reason, /R1-1-1의 goalImpact가 minor이라 fix로 할 수 없음/);
  assert.match(readArgs(s.env).find((a) => a.role === 'med').prompt, /"goalImpact": "minor"/, '중재는 검증의 목표 영향을 본다');

  // breaks 차단 → fix 통과 → 2회차 수정
  const s2 = setup({
    ...ready(),
    'rev1:1': { result: review([gf('y')]) },
    'med:1': fixMinor,
    fix: { result: implOk('수정') },
  });
  const b = E.createTask(taskFile(s2.repo, { goal: GOAL }), { dataDir: s2.dataDir }).id;
  const st2 = await E.runTask(b, { dataDir: s2.dataDir });
  assert.equal(st2.status, 'READY', JSON.stringify(st2.blocked));
  assert.equal(st2.rounds.length, 2);
});

// ───────────── C6 ─────────────
/** 목표 있는 작업을 지적(작음·목표 밖, 기록만)과 함께 READY까지 */
async function goalReady(goal = GOAL) {
  // 목표 없는 작업의 검증 반환은 목표 영향 필드가 없다(기존 형식)
  const g = (f) => (goal ? f : (({ goalImpact, goalWhy, ...rest }) => rest)(f));
  const findings = [g(gf('m', { severity: 'nonblocking', criterion: null, goalImpact: 'minor', goalWhy: '실제로 나지만 작다' })), g(gf('n', { severity: 'outOfScope', criterion: null, condition: null, goalImpact: 'none', goalWhy: '드문 입력' }))];
  const rec = (f) => ({ finding: f, decision: 'record', criterion: null, brief: 'b', reason: 'r' });
  const s = setup({ ...ready(), rev1: { result: review(findings) }, med: { result: { brief: 'b', decisions: [rec('R1-1-1'), rec('R1-1-2')], fixes: [], summary: 's' } } });
  const { id } = E.createTask(taskFile(s.repo, goal ? { goal } : {}), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  return { s, id, st };
}

test('C6: 상세 머리에 확정 목표 한 줄(전체는 호버·펼침), 지적 표에 목표 영향 칸 — 목표가 없으면 둘 다 없다', async () => {
  const { st } = await goalReady(`${GOAL}\n둘째 줄`);
  const d = V.taskDetail(st);
  assert.deepEqual(d.goal, { text: `${GOAL}\n둘째 줄`, direction: [], notGoals: [] });
  const head = R.header(d);
  assert.match(head, new RegExp(`<details class="goalline small" data-key="goal"><summary title="목표: ${GOAL}\n둘째 줄"><span class="k">목표</span> ${GOAL} 둘째 줄</summary>`));
  assert.match(R.header(d, { open: new Set(['goal']) }), /data-key="goal" open/);
  assert.deepEqual(d.findings.map((f) => [f.goalImpact, f.goalImpactLabel, f.goalWhy]), [['minor', '작음', '실제로 나지만 작다'], ['none', '목표 밖', '드문 입력']]);
  const list = R.findingList(d, { open: new Set() });
  assert.match(list, /<th style="width:10%">목표 영향<\/th>/);
  assert.match(list, /<td title="실제로 나지만 작다"><span class="s none">작음<\/span><\/td>/);
  assert.match(list, /<span class="s none">목표 밖<\/span>/);
  assert.match(R.findingPanel(d, 'R1-1-1'), /목표 영향 <span class="s none">작음<\/span> <span class="sub">실제로 나지만 작다<\/span>/);
  // breaks 라벨
  assert.match(R.findingList({ ...d, findings: [{ ...d.findings[0], goalImpact: 'breaks', goalImpactLabel: '목표를 깨뜨림' }] }, { open: new Set() }), /<span class="s bad">목표를 깨뜨림<\/span>/);
  // 계획 단계 작업은 승인 뒤의 방향·하지 않을 것이 호버 글에
  const withPlan = { ...d, goal: { text: 'g', direction: ['d1', 'd2'], notGoals: ['n1'] } };
  assert.match(R.header(withPlan), /title="목표: g\n\n방향\(우선할 것\):\n- d1\n- d2\n\n하지 않을 것:\n- n1"/);

  const { st: plain } = await goalReady(null);
  const pd = V.taskDetail(plain);
  assert.equal(pd.goal, null);
  assert.doesNotMatch(R.header(pd), /goalline/);
  assert.doesNotMatch(R.findingList(pd, { open: new Set() }), /목표 영향/);
});

test('C6: lp status — 목표 한 줄, 지적 표의 목표 영향 칸과 원문의 목표 영향 줄, PLANNED는 목표·방향·하지 않을 것을 계획 맨 앞에', async (t) => {
  const { s } = await goalReady();
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  let r = await lp(srv.port, 'status', 'T-0001');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`\\n목적: 시험\\n목표: ${GOAL}\\n`));
  assert.match(r.out, /지적\s+조건\s+위치\s+출처\s+심각도\s+목표 영향\s+중재\s+지금\s+내용/);
  assert.match(r.out, /R1-1-1\s+C1\s+x\.txt:1\s+1회차 검증1\s+비차단\s+작음\s+기록/);
  assert.match(r.out, /R1-1-2\s+-\s+x\.txt:1\s+1회차 검증1\s+범위 밖\s+목표 밖\s+기록/);
  assert.match(r.out, /\n {2}목표 영향: 작음 — 실제로 나지만 작다\n/);

  // 계획 승인 대기: 목표 절이 계획 맨 앞
  const id = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  await until(srv.url, id, (j) => j.status === 'PLANNED');
  r = await lp(srv.port, 'status', id);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`계획 \\(호출 #\\d+\\) — 규모 작음 · 예상 2회차\\n\\n목표 \\(승인 때 --goal로 고칠 수 있다\\):\\n${GOAL}\\n\\n방향 \\(우선할 것\\):\\n- 실제 사용 흐름을 먼저\\n- 작게 만든다\\n\\n하지 않을 것:\\n- 드문 입력 방어\\n- OS 샌드박스\\n\\n고른 설계:`));
  assert.doesNotMatch(r.out, /\n목표: /, '승인 전에는 확정 목표 줄이 없다');
  assert.match(r.out, new RegExp(`lp approve ${id} \\[--rounds n\\] \\[--usd x\\] \\[--min m\\] \\[--goal "…"\\]`));
  // 목표 없는 작업: 목표 줄·목표 영향 칸 없음
  const { s: s2 } = await goalReady(null);
  const srv2 = await startServer({ dataDir: s2.dataDir, port: 0 });
  t.after(() => srv2.close());
  r = await lp(srv2.port, 'status', 'T-0001');
  assert.doesNotMatch(r.out, /\n목표: |목표 영향/);
});

test('C6: README·SKILL — 작업 파일 goal, 계획 반환 goal·direction·notGoals, 승인 goal·--goal, goalImpact 규칙, plan.goal', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'logpose', 'SKILL.md'), 'utf8');
  assert.match(readme, /\| `goal` \|/);
  assert.match(readme, /\{goal\(다듬은 목표 한두 문장\), direction\(우선할 것 2~5개\), notGoals\(이번에 좇지 않을 것 1개 이상\)/);
  assert.match(readme, /`plan\.direction`·`plan\.notGoals`/);
  assert.match(readme, /goalImpact/);
  assert.match(readme, /`plan\.goal`/);
  assert.match(readme, /--goal/);
  assert.match(readme, /\| `POST \/api\/tasks\/:id\/approve` `\{limits\?: [^`]*, goal\?\}` \| PLANNED → 202 `\{id, status: "RUNNING", limits, goal\}`/);
  assert.match(skill, /"goal": "/);
  assert.match(skill, /--goal "…"/);
  assert.match(skill, /목표·방향/);
  assert.match(skill, /goalImpact/);
});
