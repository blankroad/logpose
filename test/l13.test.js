// L13 계획 단계 실사용 다듬기: 한국어 계획, 질문에 답하기, 막힌 비용 한도 올리기. 에이전트는 가짜(test/fake-agent.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as E from '../src/engine.js';
import { buildPrompt, NO_ANSWER, PLAN_LANG } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { load } from '../src/store.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { allMet, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LP = path.join(ROOT, 'skills', 'logpose', 'scripts', 'lp.mjs');
const H = { 'x-todo-client': '1', 'content-type': 'application/json' };

const QS = ['GPIO 핀 번호를 바꿔도 되나?', 'UART 속도는 115200으로 두나?', '로그를 남기나?'];
const planOk = (over = {}) => ({
  goal: 'Ubuntu 서버의 임베디드 C 저장소 작업이 계획대로 끝난다',
  direction: ['실제 흐름부터', '작게 만든다'],
  notGoals: ['드문 입력 방어'],
  approach: '설계 A',
  alternatives: [{ shape: '설계 B', whyNot: '크다' }],
  files: [{ path: 'c1.txt', why: 'C1' }],
  steps: [{ conditions: ['C1', 'C2', 'C3', 'C4'], change: 'c1.txt를 쓴다', verify: 'npm test' }],
  risks: [],
  questions: QS,
  size: 'small',
  rounds: 2,
  split: null,
  ...over,
});
const ready = (plan = planOk(), extra = {}) => ({
  plan: { result: plan },
  impl: { result: implOk('구현'), write: { 'c1.txt': '1' } },
  rev1: { result: allMet() },
  rev2: { result: allMet() },
  med: { result: medNone() },
  ...extra,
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
async function planned(scenario = ready()) {
  const s = setup(scenario);
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  return { ...s, id };
}
async function api(base, p, { method = 'GET', body, raw } = {}) {
  const r = await fetch(base + p, { method, headers: method === 'POST' ? H : {}, body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body) });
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
/** 요청을 기록하는 가짜 서버 (lp가 보낸 본문 확인용) */
async function fakeServer(t, reply) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (x) => (body += x));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply(req)));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { port: srv.address().port, seen };
}
const TASK = { title: 't', purpose: '목적', nonScope: [], owned: ['**'], check: 'true', conditions: ['C1', 'C2', 'C3', 'C4'].map((id) => ({ id, text: id, verify: id === 'C4' ? 'check' : 'review' })) };

// ───────────── C1 ─────────────
test('C1: 계획 지시문에만 사람이 읽는 글을 한국어로 쓰라는 지시(코드·경로·식별자는 원문), 다른 역할 지시문은 그대로', () => {
  const p = buildPrompt('plan', { task: TASK, round: 0 });
  assert.ok(p.includes(PLAN_LANG));
  assert.match(PLAN_LANG, /사람이 읽는 글\(goal, direction, notGoals, approach, alternatives, files\.why, steps, risks, questions, split\)은 한국어로 쓴다/);
  assert.match(PLAN_LANG, /코드·파일 경로·식별자·명령은 원문 그대로/);
  const base = { task: TASK, round: 2, fixes: [], check: { exit: 0, pass: true, tail: '' }, work: { summary: 's' }, reviews: { rev1: allMet(), rev2: allMet() }, plan: planOk() };
  for (const role of ['impl', 'fix', 'rev1', 'rev2', 'med']) assert.doesNotMatch(buildPrompt(role, base), /사람이 읽는 글/, role);
});

// ───────────── C2 ─────────────
test('C2: 승인 answers — 정상이면 plan.answers 기록, 길이 다름·문자열 아님·배열 아님은 ApproveError로 PLANNED 유지, 생략하면 모두 답 없음', async () => {
  const { dataDir, id } = await planned();
  for (const answers of [['a'], ['a', 'b', 'c', 'd'], [], ['a', 2, 'c'], ['a', null, 'c'], 'abc', null, { 0: 'a' }]) {
    assert.throws(() => E.approveTask(id, { answers }, { dataDir }), E.ApproveError, JSON.stringify(answers));
    const st = load(dataDir, id);
    assert.equal(st.status, 'PLANNED');
    assert.equal(st.plan.approvedAt, null);
    assert.equal(st.plan.answers, undefined);
  }
  const st = E.approveTask(id, { answers: ['  핀은 그대로 ', '', '남긴다'] }, { dataDir });
  assert.deepEqual(st.plan.answers, ['핀은 그대로', '', '남긴다']);
  assert.deepEqual(load(dataDir, id).plan.answers, ['핀은 그대로', '', '남긴다']);
  assert.deepEqual(V.taskDetail(load(dataDir, id)).plan.answers, ['핀은 그대로', '', '남긴다']);

  const b = await planned();
  assert.deepEqual(E.approveTask(b.id, {}, { dataDir: b.dataDir }).plan.answers, ['', '', '']);
});

test('C2: 구현·수정 지시문의 계획 부분에 질문과 답이 짝으로, 빈 답은 "답 없음 — 계획의 기본안". 중재도 받고, 질문 없는 계획·검증 지시문은 지금과 같다', async () => {
  const { env, dataDir, id } = await planned();
  E.approveTask(id, { answers: ['핀은 그대로', '', '남긴다'] }, { dataDir });
  const st = await E.runTask(id, { dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const args = readArgs(env);
  const impl = args.find((a) => a.role === 'impl').prompt;
  assert.ok(impl.includes(`## 계획의 질문과 사용자 답
계획이 남긴 질문에 사용자가 승인 때 답했다. 답을 따른다. 답이 없는 질문은 계획의 기본안대로 한다.
1. 질문: ${QS[0]}
   답: 핀은 그대로
2. 질문: ${QS[1]}
   답: ${NO_ANSWER}
3. 질문: ${QS[2]}
   답: 남긴다`));
  assert.equal(NO_ANSWER, '답 없음 — 계획의 기본안');
  assert.ok(impl.indexOf('## 승인된 계획') < impl.indexOf('## 계획의 질문과 사용자 답'));
  for (const role of ['rev1', 'rev2', 'plan']) assert.doesNotMatch(args.find((a) => a.role === role).prompt, /계획의 질문과 사용자 답/, role);
  // 중재도 사용자가 정한 답을 받는다 (답을 뒤집는 지적을 가려낸다)
  assert.match(args.find((a) => a.role === 'med').prompt, /계획의 질문과 사용자 답[^]*답: 핀은 그대로/);
  // 수정 지시문도 같은 절
  const fix = buildPrompt('fix', { task: TASK, round: 2, fixes: [], plan: { ...planOk(), answers: ['a', '', ''] } });
  assert.match(fix, /1\. 질문: GPIO 핀 번호를 바꿔도 되나\?\n {3}답: a\n2\. 질문: UART 속도는 115200으로 두나\?\n {3}답: 답 없음 — 계획의 기본안/);
  // 질문이 없는 계획: 절이 없고 지시문은 지금과 같다 (answers 유무와 관계없이)
  const noQ = { ...planOk({ questions: [] }) };
  const p1 = buildPrompt('impl', { task: TASK, round: 1, plan: noQ });
  assert.doesNotMatch(p1, /계획의 질문/);
  assert.equal(buildPrompt('impl', { task: TASK, round: 1, plan: { ...noQ, answers: [] } }), p1);
  // 답을 기록하지 않은 이전 승인 기록: 모두 답 없음
  assert.match(buildPrompt('impl', { task: TASK, round: 1, plan: planOk() }), /3\. 질문: 로그를 남기나\?\n {3}답: 답 없음 — 계획의 기본안/);
});

test('C2·C4: POST approve — answers 길이 다름·비문자열·goal null은 400(PLANNED 유지), 정상 answers는 202와 응답·plan.answers, 답 없이 보내면 응답은 지금과 같다', async (t) => {
  const s = setup(ready());
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const id = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  let d = await until(srv.url, id, (j) => j.status === 'PLANNED');
  assert.deepEqual(d.plan.result.questions, QS);
  assert.equal(d.plan.answers, null);
  for (const body of [{ answers: ['a'] }, { answers: ['a', 'b', 3] }, { answers: 'a' }, { goal: null }, { goal: null, answers: ['', '', ''] }]) {
    const r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, body.goal === null ? /goal/ : /answers/);
    const st = load(s.dataDir, id);
    assert.equal(st.status, 'PLANNED', JSON.stringify(body));
    assert.equal(st.plan.approvedAt, null);
  }
  const r = await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: { answers: ['핀은 그대로', '', ''] } });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.deepEqual(r.json.answers, ['핀은 그대로', '', '']);
  d = await until(srv.url, id, (j) => j.status === 'READY');
  assert.deepEqual(d.plan.answers, ['핀은 그대로', '', '']);
  assert.match(readArgs(s.env).find((a) => a.role === 'impl').prompt, /1\. 질문: GPIO 핀 번호를 바꿔도 되나\?\n {3}답: 핀은 그대로/);

  // 답 없이 승인: 응답에 answers 키가 없다(지금과 같다)
  const id2 = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  await until(srv.url, id2, (j) => j.status === 'PLANNED');
  const r2 = await api(srv.url, `/api/tasks/${id2}/approve`, { method: 'POST', body: {} });
  assert.equal(r2.status, 202);
  assert.deepEqual(Object.keys(r2.json).sort(), ['goal', 'id', 'limits', 'status']);
  await until(srv.url, id2, (j) => j.status === 'READY');
});

test('C2: PLANNED 화면 — 질문마다 답 입력칸, 고친 답은 다시 그려도 남고 승인 본문 answers와 같다. 승인 뒤 계획 칸에 답', async () => {
  const { dataDir, id } = await planned(ready(planOk({ questions: ['포트 <b>&?', '둘째'] })));
  const d = V.taskDetail(load(dataDir, id));
  const html = R.planBody(d, {});
  const boxes = [...html.matchAll(/<textarea data-answer="(\d+)"[^>]*>([^<]*)<\/textarea>/g)];
  assert.deepEqual(boxes.map((m) => [m[1], m[2]]), [['0', ''], ['1', '']]);
  assert.match(html, /포트 &lt;b&gt;&amp;\?/);
  assert.match(html, /placeholder="답 없음 — 계획의 기본안"/);
  // 답을 고치지 않으면 빈 답(답 없음)을 질문 수만큼 보낸다
  assert.deepEqual(R.approveBody(d, null).answers, ['', '']);
  // 고친 답: 목표·한도와 같은 기억. 다시 그려도 칸에 남고 보내는 값과 같다
  let edits = R.editLimit(null, d.id, 'maxRounds', '4');
  edits = R.editAnswer(edits, d.id, '1', '  둘째 답 <i>\n');
  edits = R.editGoal(edits, d.id, '고친 목표');
  const again = R.dashboardParts(V.taskDetail(load(dataDir, id)), { open: new Set(), edits }).join('\n');
  assert.match(again, /<textarea data-answer="1"[^>]*>  둘째 답 &lt;i&gt;\n<\/textarea>/);
  assert.match(again, /data-goal rows="3">고친 목표<\/textarea>/);
  const body = R.approveBody(d, edits);
  assert.equal(body.ok, true);
  assert.deepEqual(body.answers, ['', '둘째 답 <i>']);
  assert.equal(body.limits.maxRounds, 4);
  assert.equal(body.goal, '고친 목표');
  // 다른 작업의 답은 따라오지 않는다
  assert.deepEqual(R.approveBody({ ...d, id: 'T-0999' }, edits).answers, ['', '']);
  // 질문이 없는 계획은 본문에 answers가 없다(지금과 같다)
  const noQ = { ...d, plan: { ...d.plan, result: { ...d.plan.result, questions: [] } } };
  assert.equal(Object.hasOwn(R.approveBody(noQ, edits), 'answers'), false);
  assert.doesNotMatch(R.planBody(noQ, {}), /data-answer/);
  // 초점 복원
  assert.equal(R.focusKey('TEXTAREA', { answer: '1' }), 'textarea[data-answer="1"]');
  // app.js: 답 입력을 기억하고, 승인 요청에 answers를 보낸다
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  assert.match(app, /S\.limitEdits = R\.editAnswer\(S\.limitEdits, S\.detail\.id, el\.dataset\.answer, el\.value\)/);
  assert.match(app, /body: \{ limits: body\.limits, goal: body\.goal, answers: body\.answers(, teams: body\.teams)? \}/);
  // 승인 화면 한도 칸 아래 안내 한 줄
  assert.match(R.aside(d, {}), /비용 한도에 막혀도 올려 다시 시도할 수 있음/);

  // 승인 뒤: 접힌 계획 칸에 질문과 답(빈 답은 답 없음), 입력칸은 없다
  E.approveTask(id, { answers: ['포트는 그대로', ''] }, { dataDir });
  const st = await E.runTask(id, { dataDir });
  const fold = R.planFold(V.taskDetail(st), { open: new Set(['plan']) });
  assert.match(fold, /답: 포트는 그대로/);
  assert.match(fold, /답: 답 없음 — 계획의 기본안/);
  assert.doesNotMatch(fold, /data-answer/);
});

test('C2: lp approve --answer — 반복하면 순서대로 answers, 빈 글은 답 없음, 값이 없으면 사용법 오류(1)·요청 없음. lp status의 PLANNED 질문에 번호', async (t) => {
  const f = await fakeServer(t, () => ({ status: 'RUNNING', limits: { maxRounds: 2, maxUsd: 3, callTimeoutMin: 20 }, goal: 'g' }));
  // 값이 없는 것은 --answer 뒤에 인수가 없을 때뿐이다(마지막 인수). 다른 옵션의 값 검사는 그대로
  for (const argv of [['--answer'], ['--rounds', '2', '--answer']]) {
    const r = await lp(f.port, 'approve', 'T-0001', ...argv);
    assert.equal(r.code, 1, JSON.stringify(argv));
    assert.match(r.err, /--answer 뒤에 값이 없음\n사용법: lp approve <id> \[--rounds n\] \[--usd x\] \[--min m\] \[--goal "…"\] \[--answer "…"\]…/);
  }
  let r = await lp(f.port, 'approve', 'T-0001', '--rounds', '--answer', 'x');
  assert.equal(r.code, 1);
  assert.match(r.err, /--rounds 뒤에 값이 없음/);
  assert.deepEqual(f.seen, []);
  r = await lp(f.port, 'approve', 'T-0001', '--answer', '핀은 그대로', '--answer', '', '--rounds', '2', '--answer', '남긴다');
  assert.equal(r.code, 0, r.err);
  r = await lp(f.port, 'approve', 'T-0001');
  assert.equal(r.code, 0, r.err);
  // 빌드 옵션처럼 보이는 답(--로 시작)도 접두사와 관계없이 답으로 그대로, 입력 순서대로
  r = await lp(f.port, 'approve', 'T-0001', '--answer', '--specs=nano.specs로 링크', '--answer', '', '--answer', '--rounds', '--usd', '4');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(f.seen.map((x) => JSON.parse(x.body)), [
    { limits: { maxRounds: 2 }, answers: ['핀은 그대로', '', '남긴다'] },
    { limits: {} },
    { limits: { maxUsd: 4 }, answers: ['--specs=nano.specs로 링크', '', '--rounds'] },
  ]);

  // 실제 서버: 질문 번호와 --answer 안내, 개수가 다르면 서버의 거부 사유 그대로
  const s = setup(ready());
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const id = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  await until(srv.url, id, (j) => j.status === 'PLANNED');
  r = await lp(srv.port, 'status', id);
  assert.match(r.out, /질문 3건 \(승인 전에 사용자에게 묻는다\. 답은 lp approve --answer "…"를 이 순서대로\)\n1\. GPIO 핀 번호를 바꿔도 되나\?\n2\. UART 속도는 115200으로 두나\?\n3\. 로그를 남기나\?/);
  assert.match(r.out, /\[--answer "…"\]/);
  r = await lp(srv.port, 'approve', id, '--answer', '하나만');
  assert.equal(r.code, 1);
  assert.match(r.err, /거부됨 \(400\)[\s\S]*answers는 계획의 질문 수\(3\)와 같은 길이여야 함 \(받은 1개\)/);
  assert.equal(load(s.dataDir, id).status, 'PLANNED');
  r = await lp(srv.port, 'approve', id, '--answer', '그대로', '--answer', '', '--answer', '남긴다');
  assert.equal(r.code, 0, r.err);
  await until(srv.url, id, (j) => j.status === 'READY');
  assert.deepEqual(load(s.dataDir, id).plan.answers, ['그대로', '', '남긴다']);
});

// ───────────── C3 ─────────────
/** 계획 usd 0.5 → 승인 한도 $1 → 구현 1차 형식 오류(usd 1) → 2차 전에 비용 한도로 BLOCKED(구현 단계) */
const budgetScenario = () => ready(planOk(), { plan: { result: planOk(), usd: 0.5 }, impl: { raw: 'JSON 아님', usd: 1 } });

test('C3: 비용 한도 BLOCKED → POST retry { limits: { maxUsd } } → 202, 올린 한도·기록, 막힌 구현부터 이어 READY. 같거나 낮은 값·쓴 비용 미만·maxRounds는 400(BLOCKED 유지)', async (t) => {
  const s = setup(budgetScenario());
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const id = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  await until(srv.url, id, (j) => j.status === 'PLANNED');
  assert.equal((await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: { limits: { maxUsd: 1 } } })).status, 202);
  let d = await until(srv.url, id, (j) => j.status === 'BLOCKED');
  assert.equal(d.blocked.code, 'budget');
  assert.equal(load(s.dataDir, id).blocked.role, 'impl');
  assert.match(d.headline.next, /lp retry T-\d+ --usd x — 지금 한도 \$1보다 크고 쓴 비용 이상/);

  for (const [limits, re] of [
    [{ maxUsd: 1 }, /limits\.maxUsd: 지금 값 \$1보다 커야 함/],
    [{ maxUsd: 0.5 }, /지금 값 \$1보다 커야 함/],
    [{ maxUsd: 1.2 }, /이미 쓴 비용 \$1\.5보다 작아/],
    [{ maxRounds: 5 }, /회차 한도는 다시 시도에서 바꾸지 않음/],
    [{ maxUsd: 'x' }, /양수여야 함/],
    [{ callTimeoutMin: 1 }, /지금 값 1분보다 커야 함/],
    [{ foo: 1 }, /알 수 없는 한도/],
    [[3], /객체여야 함/],
  ]) {
    const r = await api(srv.url, `/api/tasks/${id}/retry`, { method: 'POST', body: { limits } });
    assert.equal(r.status, 400, JSON.stringify(limits));
    assert.match(r.json.error, re);
    const st = load(s.dataDir, id);
    assert.equal(st.status, 'BLOCKED');
    assert.equal(st.task.limits.maxUsd, 1);
    assert.equal(st.limitChanges, undefined);
  }

  fs.writeFileSync(process.env.FAKE_SCENARIO, JSON.stringify(ready()));
  const r = await api(srv.url, `/api/tasks/${id}/retry`, { method: 'POST', body: { limits: { maxUsd: 4, callTimeoutMin: 3 } } });
  assert.equal(r.status, 202, JSON.stringify(r.json));
  assert.deepEqual(r.json, { id, status: 'RUNNING', limits: { maxRounds: 2, maxUsd: 4, callTimeoutMin: 3 } });
  d = await until(srv.url, id, (j) => j.status === 'READY');
  const st = load(s.dataDir, id);
  assert.deepEqual(st.task.limits, { maxRounds: 2, maxUsd: 4, callTimeoutMin: 3 });
  assert.equal(st.limitChanges.length, 1);
  assert.deepEqual(st.limitChanges[0].from, { maxUsd: 1, callTimeoutMin: 1 });
  assert.deepEqual(st.limitChanges[0].to, { maxUsd: 4, callTimeoutMin: 3 });
  assert.ok(Number.isFinite(Date.parse(st.limitChanges[0].at)));
  assert.deepEqual(d.limitChanges, st.limitChanges);
  // 같은 작업에서 이어 감: 계획은 다시 부르지 않고 막힌 구현부터
  assert.deepEqual(st.calls.map((c) => [c.role, c.status]).slice(0, 4), [['plan', 'ok'], ['impl', 'invalid'], ['impl', 'ok'], ['check', 'ok']]);
  assert.equal(st.rounds.length, 1);
  assert.equal(st.plan.limits.maxUsd, 1, '승인 때 확정 한도 기록은 그대로');
});

test('C3: 한도 없는 retry는 지금처럼(응답 그대로, 비용 한도면 다시 막힘), 엔진 retryTask(limits)·raiseLimits — BLOCKED가 아니면 UserError(서버 409)', async (t) => {
  const s = setup(budgetScenario());
  const srv = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv.close());
  const id = (await api(srv.url, '/api/tasks', { method: 'POST', body: planTask(s.repo) })).json.id;
  await until(srv.url, id, (j) => j.status === 'PLANNED');
  await api(srv.url, `/api/tasks/${id}/approve`, { method: 'POST', body: { limits: { maxUsd: 1 } } });
  await until(srv.url, id, (j) => j.status === 'BLOCKED');
  for (const raw of [undefined, '{}']) {
    const r = await api(srv.url, `/api/tasks/${id}/retry`, { method: 'POST', raw });
    assert.equal(r.status, 202);
    assert.deepEqual(r.json, { id, status: 'RUNNING' });
    const d = await until(srv.url, id, (j) => j.status === 'BLOCKED');
    assert.equal(d.blocked.code, 'budget', '한도를 올리지 않으면 다시 막힌다');
  }
  assert.equal(load(s.dataDir, id).limitChanges, undefined);
  await srv.close();

  fs.writeFileSync(process.env.FAKE_SCENARIO, JSON.stringify(ready()));
  const st = await E.retryTask(id, { dataDir: s.dataDir, limits: { maxUsd: 9 } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.task.limits.maxUsd, 9);
  assert.throws(() => E.raiseLimits(id, { maxUsd: 20 }, { dataDir: s.dataDir }), E.UserError);
  const srv2 = await startServer({ dataDir: s.dataDir, port: 0 });
  t.after(() => srv2.close());
  assert.equal((await api(srv2.url, `/api/tasks/${id}/retry`, { method: 'POST', body: { limits: { maxUsd: 20 } } })).status, 409);
  assert.equal(load(s.dataDir, id).task.limits.maxUsd, 9);
});

test('C3: 비용 한도로 막힌 화면 — 지금 쓴 비용/한도, 비용 입력칸(쓴 비용보다 높은 기본값, 다시 그려도 입력 유지), 한도 올려 다시 시도 버튼. 다른 막힘엔 없음', async () => {
  const s = setup(budgetScenario());
  const { id } = E.createTask(planTask(s.repo), { dataDir: s.dataDir });
  await E.runTask(id, { dataDir: s.dataDir });
  E.approveTask(id, { limits: { maxUsd: 1 } }, { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  const d = V.taskDetail(st);
  assert.equal(d.blocked.code, 'budget');
  const box = R.nowBox(d, {});
  assert.match(box, /지금 쓴 비용 \$1\.50 \/ 한도 \$1/);
  assert.match(box, /<input id="raise-usd" type="number"[^>]* data-retry="maxUsd" value="2\.25">/);
  assert.match(box, /<button type="button" data-act="raise">한도 올려 다시 시도<\/button>/);
  assert.deepEqual(R.retryBody(d, null), { ok: true, limits: { maxUsd: 2.25 } });
  // 고친 값: 다시 그려도 남고 보내는 값과 같다. 다른 작업 값은 따라오지 않는다
  const edits = R.editRetry(null, d.id, 'maxUsd', '7.5');
  const main = R.dashboardParts(V.taskDetail(load(s.dataDir, id)), { open: new Set(), edits }).join('\n');
  assert.match(main, /data-retry="maxUsd" value="7\.5"/);
  assert.deepEqual(R.retryBody(d, edits), { ok: true, limits: { maxUsd: 7.5 } });
  assert.deepEqual(R.retryBody({ ...d, id: 'T-0999' }, edits), { ok: true, limits: { maxUsd: 2.25 } });
  assert.equal(R.retryBody(d, R.editRetry(null, d.id, 'maxUsd', ' ')).ok, false);
  assert.equal(R.focusKey('INPUT', { retry: 'maxUsd' }), 'input[data-retry="maxUsd"]');
  // 다른 사유로 막힘·끝난 상태에는 없다
  assert.doesNotMatch(R.nowBox({ ...d, blocked: { ...d.blocked, code: 'format' } }, {}), /data-retry|data-act="raise"/);
  assert.doesNotMatch(R.nowBox({ ...d, status: 'READY' }, {}), /data-retry/);
  // app.js: 입력 기억과 retry 본문의 limits
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  assert.match(app, /S\.limitEdits = R\.editRetry\(S\.limitEdits, S\.detail\.id, el\.dataset\.retry, el\.value\)/);
  assert.match(app, /req\(`\/api\/tasks\/\$\{id\}\/retry`, \{ method: 'POST', body: \{ limits: body\.limits \} \}\)/);
  assert.match(app, /case 'raise':\n\s+return raise\(\);/);
});

test('C3: lp retry [--usd x] [--min m] — 본문 limits, 없으면 지금처럼 본문 없이, 값이 없거나 숫자가 아니면 사용법 오류(1)·요청 없음', async (t) => {
  const f = await fakeServer(t, () => ({ id: 'T-0001', status: 'RUNNING', limits: { maxRounds: 2, maxUsd: 30, callTimeoutMin: 40 } }));
  for (const argv of [['--usd'], ['--usd', '--min', '3'], ['--usd', 'x'], ['--min', '']]) {
    const r = await lp(f.port, 'retry', 'T-0001', ...argv);
    assert.equal(r.code, 1, JSON.stringify(argv));
    assert.match(r.err, /사용법: lp retry <id> \[--usd x\] \[--min m\]/);
  }
  assert.deepEqual(f.seen, []);
  let r = await lp(f.port, 'retry', 'T-0001', '--usd', '30', '--min', '40');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /T-0001 다시 시도 \(RUNNING\) — 한도 \$30 · 40분로 올림 — lp wait T-0001/);
  r = await lp(f.port, 'retry', 'T-0001');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'T-0001 다시 시도 (RUNNING) — lp wait T-0001\n');
  assert.deepEqual(f.seen.map((x) => [x.method, x.url, x.body]), [
    ['POST', '/api/tasks/T-0001/retry', JSON.stringify({ limits: { maxUsd: 30, callTimeoutMin: 40 } })],
    ['POST', '/api/tasks/T-0001/retry', ''],
  ]);
  // 다른 명령의 위치 인수는 그대로 (--usd를 떼지 않는다)
  r = await lp(f.port, 'url', '--usd');
  assert.match(r.out, /#\/--usd/);
});

// ───────────── C4 ─────────────
test('C4: README·SKILL — approve answers·goal null 400, retry limits, lp --answer·retry --usd, SKILL의 비용 한도 대처', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'logpose', 'SKILL.md'), 'utf8');
  const row = (p) => readme.split('\n').find((l) => l.startsWith(`| \`${p}`));
  assert.match(row('POST /api/tasks/:id/approve'), /answers\?/);
  assert.match(row('POST /api/tasks/:id/approve'), /빈 글·`null`·문자열이 아닌 goal/);
  assert.match(row('POST /api/tasks/:id/retry'), /\{limits\?: \{maxUsd\?, callTimeoutMin\?\}\}/);
  assert.match(row('GET /api/tasks/:id'), /`\{text, direction, notGoals\}` \\\| `null`/);
  assert.match(readme, /`plan\.answers`/);
  assert.match(readme, /`limitChanges: \[\{at, from, to\}\]`/);
  assert.match(skill, /lp retry <id> \[--usd x\] \[--min m\]/);
  assert.match(skill, /\[--answer "…"\]…/);
  assert.doesNotMatch(skill, /기존 작업의 한도는 바꿀 수 없다/);
  assert.match(skill, /\| 비용 한도 \|[^\n]*lp retry <id> --usd x/);
});
