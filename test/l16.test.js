// L16 한 작업을 여러 팀이 병렬로: 계획이 나누고 팀마다 구현·검증·수정, 앱이 합쳐 전체 검증. 에이전트는 가짜(test/fake-agent.js) — 실제 LLM을 부르지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentCommand, claudeArgs, codexArgs } from '../src/agents.js';
import * as D from '../src/derive.js';
import * as E from '../src/engine.js';
import * as G from '../src/git.js';
import { suggestLimits } from '../src/limits.js';
import { descendants } from '../src/proc.js';
import { buildPrompt, validateResult } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { load, save, teamDir } from '../src/store.js';
import { validateTask } from '../src/taskfile.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { alive, allMet, FAKE, finding, git, implOk, makeRepo, medNone, setupFake, sleep, taskFile, tmpdir, waitFor } from './helpers.js';
import { runScenario } from './v2-fixture.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LP = path.join(ROOT, 'skills', 'logpose', 'scripts', 'lp.mjs');

const COND = [
  { id: 'C1', text: 'a 기능', verify: 'review' },
  { id: 'C2', text: 'b 기능', verify: 'review' },
  { id: 'C3', text: '검사 통과', verify: 'check' },
];
const PLAN_ROLE = { kind: 'claude', model: 'claude-opus-5-5', effort: 'low' };
const teamTask = (repo, over = {}) => {
  const b = taskFile(repo);
  return taskFile(repo, { conditions: COND, roles: { ...b.roles, plan: PLAN_ROLE }, limits: { callTimeoutMin: 1 }, ...over });
};
const TEAMS = [
  { name: 'a', conditions: ['C1'], files: ['a.txt'], why: 'a는 b와 따로 구현할 수 있다' },
  { name: 'b', conditions: ['C2'], files: ['b.txt'], why: 'b는 a와 따로 구현할 수 있다' },
];
const planOk = (over = {}) => ({
  goal: '두 기능을 동시에 만들어 기다리는 시간을 줄인다',
  direction: ['팀마다 따로', '합친 결과로 판정'],
  notGoals: ['드문 입력 방어'],
  approach: 'a와 b를 두 팀으로',
  alternatives: [{ shape: '한 팀', whyNot: '느리다' }],
  files: [{ path: 'a.txt', why: 'C1' }, { path: 'b.txt', why: 'C2' }],
  steps: [{ conditions: ['C1', 'C2', 'C3'], change: 'a.txt·b.txt를 쓴다', verify: '검사' }],
  risks: [],
  questions: [],
  size: 'medium',
  rounds: 2,
  split: '둘로 나눈다',
  teams: TEAMS,
  ...over,
});
const met = (ids) => ({ result: allMet(ids) });
/** 두 팀이 따로 구현하고 전체 검증이 통과하는 시나리오 */
const scenario = (extra = {}) => ({
  plan: { result: planOk() },
  'impl:a': { result: implOk('a 구현'), write: { 'a.txt': 'a\n' }, sleepMs: 700 },
  'impl:b': { result: implOk('b 구현'), write: { 'b.txt': 'b\n' }, sleepMs: 700 },
  'rev1:a': met(['C1', 'C3']),
  'rev2:a': met(['C1', 'C3']),
  'rev1:b': met(['C2', 'C3']),
  'rev2:b': met(['C2', 'C3']),
  rev1: met(['C1', 'C2', 'C3']),
  rev2: met(['C1', 'C2', 'C3']),
  med: { result: medNone() },
  ...extra,
});
const readArgs = (env) => (fs.existsSync(env.FAKE_ARGS) ? fs.readFileSync(env.FAKE_ARGS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const readTimes = (env) => (fs.existsSync(`${env.FAKE_ARGS}.times`) ? fs.readFileSync(`${env.FAKE_ARGS}.times`, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function setup(sc, repoSetup) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  if (repoSetup) {
    repoSetup(repo);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
  }
  const env = setupFake(root, sc);
  return { root, repo, env, dataDir: env.LOGPOSE_DATA };
}
async function planned(sc = scenario(), { task = {}, repoSetup } = {}) {
  const s = setup(sc, repoSetup);
  const { id } = E.createTask(teamTask(s.repo, task), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'PLANNED', JSON.stringify(st.blocked));
  return { ...s, id };
}
/** 계획 → 승인(팀대로) → 실행 */
async function ran(sc = scenario(), { approve = {}, task = {}, repoSetup } = {}) {
  const s = await planned(sc, { task, repoSetup });
  E.approveTask(s.id, approve, { dataDir: s.dataDir });
  const st = await E.runTask(s.id, { dataDir: s.dataDir });
  return { ...s, st };
}
const rewrite = (env, sc) => fs.writeFileSync(env.FAKE_SCENARIO, JSON.stringify(sc));
const teamCalls = (st, name) => st.calls.filter((c) => c.team === name);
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

// ───────────── C1 ─────────────
test('C1: 계획 반환의 teams — 올바르면 채택, 조건 누락·두 팀 중복·check 조건·파일 겹침·팀 수 초과·이름 중복은 형식 오류', () => {
  const task = { conditions: COND };
  const ok = validateResult('plan', planOk(), { task });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.value.teams, TEAMS);
  const errs = (teams, t = task) => validateResult('plan', planOk({ teams }), { task: t }).errors?.join('\n') ?? '';
  assert.match(errs([TEAMS[0]]), /review 조건 C2를 맡은 팀이 없음/);
  assert.match(errs([{ ...TEAMS[0], conditions: ['C1', 'C2'] }, TEAMS[1]]), /C2가 두 팀\(a, b\)에 있음/);
  assert.match(errs([{ ...TEAMS[0], conditions: ['C1', 'C3'] }, TEAMS[1]]), /C3는 check 조건이라 팀에 넣지 않음/);
  assert.match(errs([{ ...TEAMS[0], conditions: ['C1', 'C9'] }, TEAMS[1]]), /없는 조건 id \("C9"\)/);
  assert.match(errs([{ ...TEAMS[0], files: ['src'] }, { ...TEAMS[1], files: ['./src/x.js'] }]), /팀 a과 b의 파일이 겹침 \(src · src\/x\.js\)/);
  assert.match(errs([{ ...TEAMS[0], files: ['x.js'] }, { ...TEAMS[1], files: ['x.js/'] }]), /파일이 겹침/);
  assert.match(errs([TEAMS[0], { ...TEAMS[1], name: 'a' }]), /팀 이름 중복 \(a\)/);
  assert.match(errs([{ ...TEAMS[0], name: '팀 a' }, TEAMS[1]]), /name: 비어 있지 않은 짧은 이름/);
  assert.match(errs([]), /teams: 팀이 하나 이상/);
  const four = { conditions: ['C1', 'C2', 'C4', 'C5'].map((id) => ({ id, text: id, verify: 'review' })) };
  const t4 = ['C1', 'C2', 'C4', 'C5'].map((id, i) => ({ name: `t${i}`, conditions: [id], files: [`${id}.txt`], why: '' }));
  assert.match(errs(t4, four), /팀은 3개 이하여야 함 \(받은 개수 4\)/);
  assert.equal(validateResult('plan', planOk({ teams: t4, steps: [{ conditions: ['C1', 'C2', 'C4', 'C5'], change: 'x', verify: 'y' }] }), { task: { ...four, maxTeams: 4 } }).ok, true);
  assert.match(errs(TEAMS, { ...task, maxTeams: 1 }), /팀은 1개 이하여야 함 \(받은 개수 2\)/);
  // 한 팀(나누지 않음)은 모든 review 조건을 한 팀에
  assert.equal(validateResult('plan', planOk({ teams: [{ name: 'main', conditions: ['C1', 'C2'], files: [], why: '나누지 않음' }] }), { task }).ok, true);
});

test('C1: 작업 파일 maxTeams — 양의 정수만, 적으면 작업에 기록하고 계획 지시문의 상한이 된다. 지시문은 따로 구현할 수 있을 때만 나누고 아니면 한 팀', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  for (const bad of [0, -1, 1.5, '2', null]) {
    const v = validateTask(teamTask(repo, { maxTeams: bad }));
    assert.equal(v.ok, false, String(bad));
    assert.deepEqual(v.errors.map((e) => e.field), ['maxTeams']);
  }
  assert.equal(validateTask(teamTask(repo, { maxTeams: 2 })).task.maxTeams, 2);
  assert.equal(validateTask(teamTask(repo)).task.maxTeams, undefined, '적지 않으면 기록하지 않는다(기본 3)');
  const p = buildPrompt('plan', { task: { ...validateTask(teamTask(repo, { maxTeams: 2 })).task, nonScope: [] }, round: 0 });
  assert.match(p, /서로 기다리지 않고 따로 구현할 수 있을 때만 나눈다/);
  assert.match(p, /아니면 한 팀으로 둔다: 팀 하나에 모든 review 조건\..* 팀은 2개 이하/);
  assert.match(p, /teams\(\[\{name, conditions, files, why\}\]\)/);
  assert.match(buildPrompt('plan', { task: { ...validateTask(teamTask(repo)).task, nonScope: [] }, round: 0 }), /팀은 3개 이하/);
  // 직접 적은 maxTeams(2 이상)는 나누라는 뜻: 작은 작업이라고 한 팀으로 두지 않게 (Luna가 요청을 maxTeams로만 옮겼을 때 계획이 한 팀으로 뒀다)
  const told = (n) => /나눠서 동시에 하기를 원한다는 뜻/.test(buildPrompt('plan', { task: { ...validateTask(teamTask(repo, n ? { maxTeams: n } : {})).task, nonScope: [] }, round: 0 }));
  assert.deepEqual([told(2), told(1), told(null)], [true, false, false]);
});

test('C1: 계획의 팀 나누기가 틀리면 형식 오류로 한 번 다시, 두 번 연속이면 BLOCKED(형식 오류)', async () => {
  const bad = planOk({ teams: [{ ...TEAMS[0], files: ['x'] }, { ...TEAMS[1], files: ['x'] }] });
  const s = setup(scenario({ plan: { result: bad } }));
  const { id } = E.createTask(teamTask(s.repo), { dataDir: s.dataDir });
  const st = await E.runTask(id, { dataDir: s.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.match(st.blocked.reason, /파일이 겹침/);
  assert.deepEqual(st.calls.map((c) => [c.role, c.status]), [['plan', 'invalid'], ['plan', 'invalid']]);
  const second = readArgs(s.env).filter((a) => a.role === 'plan')[1].prompt;
  assert.match(second, /## 직전 반환의 형식 오류\n.*\n.*파일이 겹침/);
  // 고친 계획으로 다시 시도하면 채택
  rewrite(s.env, scenario());
  const again = await E.retryTask(id, { dataDir: s.dataDir });
  assert.equal(again.status, 'PLANNED');
  assert.deepEqual(again.plan.result.teams, TEAMS);
});

// ───────────── C2 ─────────────
test('C2: 한도 제안이 팀 수와 합친 뒤 전체 검증을 반영해 근거에 적고, 한 팀 제안도 함께 — 한 팀 계획은 지금과 같다', () => {
  const task = { roles: { impl: { kind: 'claude', model: 'm' }, rev1: { kind: 'claude', model: 'm' } }, limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 20 }, limitsFixed: [] };
  const history = { tasks: [{ id: 'T-1', calls: [{ role: 'impl', kind: 'claude', model: 'm', usd: 1, round: 1 }, { role: 'rev1', kind: 'claude', model: 'm', usd: 0.5, round: 1 }] }] };
  const one = suggestLimits({ task, plan: { rounds: 2 }, history });
  const two = suggestLimits({ task, plan: { rounds: 2, teams: TEAMS }, history });
  assert.equal(one.maxUsd.value, 4.5); // (1 + 0.5) × 2회차 × 1.5
  assert.equal(two.maxUsd.value, 13.5); // × (2팀 + 전체 검증 1)
  assert.match(two.maxUsd.basis, /× \(팀 2개 \+ 합친 뒤 전체 검증 1\)/);
  assert.match(two.maxRounds.basis, /팀마다와 합친 뒤 전체 검증에서 따로 센다/);
  assert.deepEqual(suggestLimits({ task, plan: { rounds: 2, teams: TEAMS }, history, teams: 1 }), one);
  assert.deepEqual(suggestLimits({ task, plan: { rounds: 2, teams: [TEAMS[0]] }, history }), one, '한 팀 계획은 지금과 같다');
  const none = suggestLimits({ task, plan: { rounds: 2, teams: TEAMS } });
  assert.equal(none.maxUsd.value, 15);
  assert.match(none.maxUsd.basis, /기본 구현 예산 \$5\.00 × \(팀 2개 \+ 합친 뒤 전체 검증 1\)/);
});

test('C2: 승인 — 그대로(plan)면 팀 둘, 한 팀으로(one)면 팀 없이 한 팀 제안의 한도, 잘못된 값은 거부', async () => {
  const s = await planned();
  let st = load(s.dataDir, s.id);
  assert.ok(st.plan.suggestionOne, '한 팀 제안');
  assert.ok(st.plan.suggestion.maxUsd.value > st.plan.suggestionOne.maxUsd.value);
  assert.match(st.plan.suggestion.maxUsd.basis, /팀 2개/);
  assert.throws(() => E.approveTask(s.id, { teams: 'two' }, { dataDir: s.dataDir }), E.ApproveError);
  assert.equal(load(s.dataDir, s.id).status, 'PLANNED');
  st = E.approveTask(s.id, { teams: 'one' }, { dataDir: s.dataDir });
  assert.equal(st.teams, undefined);
  assert.equal(st.plan.teams, 'one');
  assert.equal(st.task.limits.maxUsd, st.plan.suggestionOne.maxUsd.value);

  const b = await planned();
  st = E.approveTask(b.id, {}, { dataDir: b.dataDir });
  assert.equal(st.plan.teams, 'plan');
  assert.deepEqual(st.teams.map((t) => [t.name, t.conditions, t.files, t.workspace]), [
    ['a', ['C1'], ['a.txt'], teamDir(b.dataDir, b.id, 1)],
    ['b', ['C2'], ['b.txt'], teamDir(b.dataDir, b.id, 2)],
  ]);
  assert.equal(st.task.limits.maxUsd, st.plan.suggestion.maxUsd.value);
});

test('C2·C8: 한 팀으로 승인한 작업은 지금 흐름 그대로 — 팀 머리·팀 절 없는 구현 하나로 READY', async () => {
  const { st, env } = await ran(scenario({ impl: { result: implOk('한 팀'), write: { 'a.txt': 'a\n', 'b.txt': 'b\n' } } }), { approve: { teams: 'one' } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.teams, undefined);
  assert.equal(st.calls.some((c) => c.team || c.role === 'merge'), false);
  const impl = readArgs(env).find((a) => a.role === 'impl');
  assert.match(impl.prompt, /^\[logpose role=impl round=1 attempt=1\]\n/);
  assert.doesNotMatch(impl.prompt, /## 팀 /);
});

test('C2: 승인 화면 — 팀 표와 팀대로/한 팀으로 선택, 고르면 한도 칸이 그 제안으로 바뀌고 승인 본문에 teams', async () => {
  const s = await planned();
  const d = V.taskDetail(load(s.dataDir, s.id));
  assert.deepEqual(d.plan.teams, TEAMS);
  assert.equal(d.plan.teamsChoice, null);
  const html = R.dashboard(d, {});
  assert.match(html, /팀 나누기 · 팀 2개/);
  assert.match(html, /<tr data-team="a">[\s\S]*a\.txt[\s\S]*a는 b와 따로 구현할 수 있다/);
  const aside = R.aside(d, {});
  assert.match(aside, /data-teams="plan" checked/);
  assert.match(aside, /data-teams="one">/);
  assert.match(aside, /비용은 팀 수만큼 는다/);
  assert.match(aside, /팀 2개 \+ 합친 뒤 전체 검증 1/);
  const body = R.approveBody(d, null);
  assert.equal(body.teams, 'plan');
  assert.equal(body.limits.maxUsd, d.plan.suggestion.maxUsd.value);
  const one = R.editTeams(null, d.id, 'one');
  assert.match(R.aside(d, { edits: one }), /data-teams="one" checked/);
  const b1 = R.approveBody(d, one);
  assert.equal(b1.teams, 'one');
  assert.equal(b1.limits.maxUsd, d.plan.suggestionOne.maxUsd.value);
  // 다른 작업의 선택은 따라오지 않는다
  assert.equal(R.approveBody(d, R.editTeams(null, 'T-9999', 'one')).teams, 'plan');
});

test('C2: lp status는 팀 표와 한 팀 제안·--one-team을, lp approve --one-team은 한 팀으로, 서버 승인 응답에 teams', async () => {
  const sc = scenario({ impl: { result: implOk('한 팀'), write: { 'a.txt': 'a\n', 'b.txt': 'b\n' } } });
  const s = await planned(sc);
  const other = E.createTask(teamTask(s.repo), { dataDir: s.dataDir }).id;
  assert.equal((await E.runTask(other, { dataDir: s.dataDir })).status, 'PLANNED');
  const srv = await startServer({ port: 0, dataDir: s.dataDir });
  try {
    const { port } = srv;
    const a = await lp(port, 'status', s.id);
    assert.equal(a.code, 0, a.err);
    assert.match(a.out, /팀 2개로 나눔/);
    assert.match(a.out, /팀\s+조건\s+파일\s+이유/);
    assert.match(a.out, /\na\s+C1\s+a\.txt\s+a는 b와 따로/);
    assert.match(a.out, /한도 제안 \(팀 2개대로\)/);
    assert.match(a.out, /한도 제안 \(한 팀으로: --one-team\)/);
    assert.match(a.out, /\[--one-team\]/);
    const ap = await lp(port, 'approve', s.id, '--one-team');
    assert.equal(ap.code, 0, ap.err);
    await waitFor(() => load(s.dataDir, s.id).status !== 'RUNNING', 20000);
    const st = load(s.dataDir, s.id);
    assert.equal(st.plan.teams, 'one');
    assert.equal(st.teams, undefined);
    assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
    // 서버 승인(팀대로): 응답에 팀
    const r = await fetch(`http://127.0.0.1:${port}/api/tasks/${other}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-todo-client': '1' }, body: '{}' });
    assert.equal(r.status, 202);
    const j = await r.json();
    assert.equal(j.teams, 'plan');
    assert.equal(j.teamCount, 2);
    await waitFor(() => load(s.dataDir, other).status !== 'RUNNING', 20000);
    assert.equal(load(s.dataDir, other).teams.length, 2);
  } finally {
    srv.close();
  }
});

// ───────────── C8 ─────────────
test('C8: 계획 없는 작업은 지금과 같다 — 팀·합치기 없음, 화면·lp에 팀 칸 없음', async () => {
  const { st, dataDir, id } = await runScenario();
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.teams, undefined);
  assert.equal(st.merge, undefined);
  assert.equal(D.mainView(st), st);
  assert.equal(D.teamPhase(st), null);
  assert.equal(st.calls.some((c) => 'team' in c && c.team != null), false);
  const d = V.taskDetail(st);
  assert.equal(d.teams, null);
  assert.equal(d.merge, null);
  assert.equal(d.phase, null);
  assert.equal(d.calls.every((c) => c.team === null), true);
  const html = R.dashboard(d, {});
  assert.doesNotMatch(html, /class="teams"|팀 단계|합치기|전체 검증/);
  assert.doesNotMatch(R.stageStrip(d), /팀 단계|전체 검증/);
  const srv = await startServer({ port: 0, dataDir });
  try {
    const a = await lp(srv.port, 'status', id);
    assert.equal(a.code, 0, a.err);
    assert.doesNotMatch(a.out, /팀 \d+개|합치기|전체 검증|맡은 조건/);
  } finally {
    srv.close();
  }
});

test('C8: 팀 필드가 없는 이전 계획 기록 — 승인하면 팀 없이 지금 흐름, 화면에 팀 선택 없음', async () => {
  const s = await planned(scenario({ impl: { result: implOk('한 팀'), write: { 'a.txt': 'a\n', 'b.txt': 'b\n' } } }));
  const old = load(s.dataDir, s.id);
  delete old.plan.result.teams;
  delete old.plan.suggestionOne;
  save(s.dataDir, old);
  const d = V.taskDetail(load(s.dataDir, s.id));
  assert.equal(d.plan.teams, null);
  assert.doesNotMatch(R.aside(d, {}), /data-teams/);
  assert.doesNotMatch(R.dashboard(d, {}), /팀 나누기/);
  assert.equal('teams' in R.approveBody(d, null), false);
  const st = E.approveTask(s.id, {}, { dataDir: s.dataDir });
  assert.equal(st.teams, undefined);
  assert.equal(st.plan.teams, undefined);
  const done = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(done.status, 'READY', JSON.stringify(done.blocked));
  assert.equal(done.calls.some((c) => c.team || c.role === 'merge'), false);
});

// ───────────── C9 ─────────────
test('C9: README·SKILL.md가 팀 나누는 때, 승인 때 고르기, 합치기와 전체 검증, 팀 수만큼 느는 비용, 막혔을 때를 설명', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const sec = readme.slice(readme.indexOf('### 팀으로 나누기'), readme.indexOf('## 흐름'));
  assert.ok(sec.length > 100);
  for (const k of ['**언제 나누나**', '**승인 때 고르기**', '**합치기**', '**전체 검증**', '**비용**', '**막혔을 때**', 'maxTeams', '--one-team', '비용이 팀 수만큼 는다']) assert.ok(sec.includes(k), k);
  assert.match(readme, /\| `maxTeams` \| 선택/);
  assert.match(readme, /`team` 팀들이 서로 다른 사유로 막힘/);
  const skill = fs.readFileSync(path.join(ROOT, 'skills', 'logpose', 'SKILL.md'), 'utf8');
  for (const k of ['팀 나누기(계획을 쓸 때)', '따로 구현할 수 있을 때만 나누고', '--one-team', '**합친다**', '**전체 검증**', '비용은 팀 수만큼 는다', '| 팀 막힘 |', '막힌 팀만 이어 가고']) assert.ok(skill.includes(k), k);
});

// ───────────── C3·C6 ─────────────
test('C3: 승인하면 두 팀이 같은 시작 상태의 자기 사본에서 동시에 돈다 — 구현 호출 시간이 겹치고, 지시문은 자기 조건만·다른 팀 절, 합친 뒤 READY', async () => {
  const { st, env, dataDir, id } = await ran();
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  // 동시 실행: 두 팀 구현 호출의 [시작, 끝] 구간이 겹친다 (가짜 에이전트가 기록한 실제 시각)
  const times = readTimes(env);
  const ia = times.find((x) => x.role === 'impl' && x.team === 'a');
  const ib = times.find((x) => x.role === 'impl' && x.team === 'b');
  assert.ok(ia && ib);
  assert.ok(Math.max(ia.start, ib.start) < Math.min(ia.end, ib.end), `겹침: a ${ia.start}-${ia.end}, b ${ib.start}-${ib.end}`);
  // 팀마다 자기 사본
  const args = readArgs(env);
  const cwd = (team, role) => fs.realpathSync(args.find((a) => a.team === team && a.role === role).cwd);
  assert.equal(cwd('a', 'impl'), fs.realpathSync(teamDir(dataDir, id, 1)));
  assert.equal(cwd('b', 'impl'), fs.realpathSync(teamDir(dataDir, id, 2)));
  assert.equal(cwd('a', 'rev1'), cwd('a', 'impl'));
  assert.notEqual(cwd('a', 'impl'), cwd('b', 'impl'));
  // 같은 시작 상태: 팀 사본의 시작 ref가 격리 사본의 시작 커밋
  assert.equal(git(teamDir(dataDir, id, 1), 'rev-parse', 'refs/logpose/start'), st.base.startCommit);
  // 지시문: 머리 team=, 자기 조건만, 다른 팀이 맡은 조건·파일
  const pa = args.find((a) => a.team === 'a' && a.role === 'impl').prompt;
  assert.match(pa, /^\[logpose role=impl round=1 attempt=1 team=a\]/);
  assert.match(pa, /- C1 \[review\] a 기능/);
  assert.match(pa, /- C3 \[check\] 검사 통과/);
  assert.doesNotMatch(pa, /- C2 \[review\]/);
  assert.match(pa, /## 팀 a \(팀 2개가 동시에 일한다\)/);
  assert.match(pa, /이 팀이 바꿀 파일: a\.txt/);
  assert.match(pa, /- 팀 b: 조건 C2 b 기능 · 파일 b\.txt/);
  for (const role of ['rev1', 'rev2', 'med']) assert.match(args.find((a) => a.team === 'b' && a.role === role).prompt, /## 팀 b \(팀 2개가 동시에 일한다\)[\s\S]*- 팀 a: 조건 C1 a 기능/, role);
  // 팀의 검증은 자기 조건만 판정하면 된다 (C2를 빼고 반환해도 형식 오류가 아님)
  assert.equal(teamCalls(st, 'a').filter((c) => c.status === 'invalid').length, 0);
  // 팀 기록: 팀마다 READY, 회차 칸·호출에 팀 이름
  assert.deepEqual(st.teams.map((t) => [t.name, t.outcome, t.rounds.length]), [['a', 'READY', 1], ['b', 'READY', 1]]);
  assert.deepEqual(teamCalls(st, 'a').map((c) => c.role), ['impl', 'check', 'rev1', 'rev2', 'med']);
  // 합친 뒤 전체 검증: 합치기 → 검사 → 검증1·2 → 중재 (팀 없는 호출)
  assert.deepEqual(st.calls.filter((c) => !c.team && c.role !== 'plan').map((c) => c.role).sort(), ['check', 'med', 'merge', 'rev1', 'rev2'].sort());
  assert.equal(st.rounds[0].work, st.merge.call);
  const full = args.find((a) => !a.team && a.role === 'rev1').prompt;
  assert.match(full, /^\[logpose role=rev1 round=1 attempt=1\]/);
  assert.match(full, /- C1 \[review\][\s\S]*- C2 \[review\]/);
  assert.match(full, /A a\.txt[\s\S]*A b\.txt|A b\.txt[\s\S]*A a\.txt/);
  assert.equal(fs.readFileSync(path.join(st.workspace, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(fs.readFileSync(path.join(st.workspace, 'b.txt'), 'utf8'), 'b\n');
  // 팀별 비용의 합 = 전체
  const costs = D.teamCosts(st);
  assert.equal(Number((costs.teams.reduce((x, t) => x + t.usd, 0) + costs.rest).toFixed(6)), Number(D.spentUsd(st).toFixed(6)));
  assert.equal(Number(costs.teams[0].usd.toFixed(6)), 0.02, '팀 a: claude 구현·검증1 0.01씩 (codex 검증2·중재는 비용 미상)');
});

test('C6: 비용 한도는 모든 팀 합에 — 합이 넘은 뒤 어느 팀도 새 호출을 시작하지 않고 BLOCKED(비용 한도), 팀별 비용, 한도를 올리면 이어 간다', async () => {
  const sc = scenario({ 'impl:a': { result: implOk('a 구현'), write: { 'a.txt': 'a\n' }, usd: 0.5 }, 'impl:b': { result: implOk('b 구현'), write: { 'b.txt': 'b\n' }, usd: 0.01, sleepMs: 800 } });
  const { st, dataDir, id } = await ran(sc, { approve: { limits: { maxUsd: 0.3 } } });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'budget', st.blocked.reason);
  assert.deepEqual(st.teams.map((t) => t.blocked?.code), ['budget', 'budget']);
  assert.match(st.blocked.reason, /팀 a, b 막힘/);
  // 합이 넘은 시각(팀 a 구현이 끝난 때) 뒤에 시작한 에이전트 호출이 없다 (검사 명령은 비용이 없는 셸)
  const over = Date.parse(st.calls.find((c) => c.team === 'a' && c.role === 'impl').endedAt);
  const late = st.calls.filter((c) => c.kind !== 'shell' && Date.parse(c.startedAt) > over);
  assert.deepEqual(late.map((c) => `${c.team}:${c.role}`), []);
  assert.deepEqual(st.calls.filter((c) => c.kind !== 'shell').map((c) => `${c.team ?? '-'}:${c.role}`), ['-:plan', 'a:impl', 'b:impl']);
  const costs = D.teamCosts(st);
  assert.deepEqual(costs.teams.map((t) => [t.name, Number(t.usd.toFixed(4))]), [['a', 0.5], ['b', 0.01]]);
  assert.equal(Number(costs.total.toFixed(4)), 0.52);
  const d = V.taskDetail(st);
  assert.deepEqual(d.teams.map((t) => [t.name, Number(t.usd.toFixed(4)), t.status]), [['a', 0.5, 'BLOCKED'], ['b', 0.01, 'BLOCKED']]);
  // 한도 올려 다시 시도: 같은 규칙으로 이어 가 합친 뒤 READY
  const again = await E.retryTask(id, { dataDir, limits: { maxUsd: 5 } });
  assert.equal(again.status, 'READY', JSON.stringify(again.blocked));
  assert.equal(again.calls.filter((c) => c.role === 'impl').length, 2, '구현은 다시 부르지 않는다');
});

// ───────────── C4 ─────────────
const FIVE = 'l1\nl2\nl3\nl4\nl5\n';
const withShared = (repo) => fs.writeFileSync(path.join(repo, 'shared.txt'), FIVE);

test('C4: 두 팀이 같은 파일의 다른 줄을 바꾸면 충돌 없이 합쳐지고, 합치기 호출이 전체 1회차의 work, 충돌 해결은 부르지 않는다', async () => {
  const sc = scenario({
    'impl:a': { result: implOk('a 구현'), write: { 'a.txt': 'a\n', 'shared.txt': 'L1\nl2\nl3\nl4\nl5\n' } },
    'impl:b': { result: implOk('b 구현'), write: { 'b.txt': 'b\n', 'shared.txt': 'l1\nl2\nl3\nl4\nL5\n' } },
  });
  const { st } = await ran(sc, { repoSetup: withShared });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(fs.readFileSync(path.join(st.workspace, 'shared.txt'), 'utf8'), 'L1\nl2\nl3\nl4\nL5\n');
  const m = st.calls.find((c) => c.role === 'merge');
  assert.equal(m.kind, 'app');
  assert.deepEqual(m.result.conflicts, []);
  assert.deepEqual(m.result.changedFiles, ['a.txt', 'b.txt', 'shared.txt']);
  assert.equal(st.calls.some((c) => c.role === 'resolve'), false);
  assert.equal(st.rounds[0].work, m.n);
  assert.equal(V.callBrief(m), '파일 3 · 충돌 없음');
});

test('C4: 같은 줄을 다르게 바꾸면 충돌 해결(구현 설정)이 양쪽 요약·충돌 파일을 받고, 표식이 남으면 한 번 다시, 전체 검증 뒤 READY — 가져오기는 한 번에 두 팀 변경', async () => {
  const sc = scenario({
    'impl:a': { result: implOk('a는 첫 줄을 A로'), write: { 'a.txt': 'a\n', 'shared.txt': 'A\nl2\nl3\nl4\nl5\n' } },
    'impl:b': { result: implOk('b는 첫 줄을 B로'), write: { 'b.txt': 'b\n', 'shared.txt': 'B\nl2\nl3\nl4\nl5\n' } },
    'resolve:1:1': { result: implOk('표식을 남김') },
    'resolve:1:2': { result: implOk('A와 B를 함께 살림'), write: { 'shared.txt': 'A B\nl2\nl3\nl4\nl5\n' } },
  });
  const { st, env, repo, dataDir, id } = await ran(sc, { repoSetup: withShared });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const m = st.calls.find((c) => c.role === 'merge');
  assert.deepEqual(m.result.conflicts, [{ path: 'shared.txt', kind: 'content', teams: ['a', 'b'] }]);
  const rs = st.calls.filter((c) => c.role === 'resolve');
  assert.deepEqual(rs.map((c) => [c.status, c.kind, c.model]), [['invalid', 'claude', 'claude-opus-5-5'], ['ok', 'claude', 'claude-opus-5-5']]);
  assert.match(rs[0].error, /충돌 표식.*shared\.txt/);
  assert.equal(st.rounds[0].work, rs[1].n);
  const p = readArgs(env).find((a) => a.role === 'resolve').prompt;
  assert.match(p, /^\[logpose role=resolve round=1 attempt=1\]/);
  assert.match(p, /## 할 일 \(합치기 충돌 해결\)/);
  assert.match(p, /- shared\.txt — 같은 곳을 다르게 바꿈 \(팀 a, b\)/);
  assert.match(p, /- 팀 a \(조건 C1\): a는 첫 줄을 A로/);
  assert.match(p, /- 팀 b \(조건 C2\): b는 첫 줄을 B로/);
  assert.match(p, /양쪽 팀의 의도를 함께 살리도록/);
  const shared = fs.readFileSync(path.join(st.workspace, 'shared.txt'), 'utf8');
  assert.equal(shared, 'A B\nl2\nl3\nl4\nl5\n');
  assert.doesNotMatch(shared, /<<<<<<<|>>>>>>>/);
  // 전체 검증은 합친(해결한) 결과로: 검사 → 검증1·2 → 중재
  assert.deepEqual(st.calls.filter((c) => !c.team && !['plan', 'merge', 'resolve'].includes(c.role)).map((c) => c.role).sort(), ['check', 'med', 'rev1', 'rev2']);
  // 가져오기는 한 번, 결과는 하나
  const done = await E.importTask(id, 'patch', { dataDir });
  assert.equal(done.status, 'DONE');
  assert.deepEqual(done.imported.files.sort(), ['A a.txt', 'A b.txt', 'M shared.txt']);
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'A B\nl2\nl3\nl4\nl5\n');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'b\n');
});

test('C4: mergeTrees — 한쪽만 바꾼 파일은 그대로, 지움 대 수정·바이너리는 충돌, 같은 변경은 하나로', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'r'));
  fs.writeFileSync(path.join(repo, 'x.txt'), FIVE);
  fs.writeFileSync(path.join(repo, 'del.txt'), 'd\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'b');
  const base = G.snapshot(repo);
  const tree = (files, rm = []) => {
    for (const [p, c] of Object.entries(files)) fs.writeFileSync(path.join(repo, p), c);
    for (const p of rm) fs.rmSync(path.join(repo, p));
    const t = G.snapshot(repo);
    git(repo, 'checkout', '-q', '--', '.');
    git(repo, 'clean', '-qfd');
    return t;
  };
  const ta = tree({ 'x.txt': 'X\nl2\nl3\nl4\nl5\n', 'same.txt': 's\n', 'bin.dat': Buffer.from([0, 1, 2]) }, ['del.txt']);
  const tb = tree({ 'same.txt': 's\n', 'del.txt': 'changed\n', 'bin.dat': Buffer.from([0, 9, 9]) });
  const m = G.mergeTrees(repo, base, [{ name: 'a', tree: ta }, { name: 'b', tree: tb }]);
  assert.deepEqual(m.conflicts, [
    { path: 'bin.dat', kind: 'binary', teams: ['a', 'b'] },
    { path: 'del.txt', kind: 'delete', teams: ['a', 'b'] },
  ]);
  assert.equal(fs.readFileSync(path.join(repo, 'x.txt'), 'utf8'), 'X\nl2\nl3\nl4\nl5\n');
  assert.equal(fs.readFileSync(path.join(repo, 'same.txt'), 'utf8'), 's\n');
  assert.equal(fs.readFileSync(path.join(repo, 'del.txt'), 'utf8'), 'changed\n', '지움 대 수정은 바꾼 쪽을 두고 충돌로');
  assert.deepEqual(G.conflictMarked(repo, { base, trees: [ta, tb], paths: ['bin.dat', 'del.txt'] }), []);
});

test('C4: 회차 한도에 닿은 팀의 남은 수정은 전체 1회차 검증의 재확인 대상과 중재 지시문으로 넘어간다', async () => {
  const f = { ...finding('f1', 'C1'), goalImpact: 'breaks', goalWhy: '목표를 깨뜨림' };
  const sc = scenario({
    'rev1:a': { result: { ...allMet(['C1', 'C3']), verdict: 'changes', findings: [f] } },
    'med:a': {
      result: {
        brief: '고칠 것 1',
        decisions: [{ finding: 'a:R1-1-1', decision: 'fix', criterion: 'a', brief: '고친다', reason: '누락' }],
        fixes: [{ id: 'F1', findings: ['a:R1-1-1'], condition: 'C1', brief: 'a 고침', instruction: 'a.txt에 줄을 더한다' }],
        summary: '고칠 것 1',
      },
    },
  });
  sc.rev1.result.rechecks = [{ fix: 'a:F1', status: 'fixed', evidence: 'a.txt에 있다' }];
  sc.rev2.result.rechecks = [{ fix: 'a:F1', status: 'fixed', evidence: 'a.txt에 있다' }];
  const { st, env } = await ran(sc, { approve: { limits: { maxRounds: 1 } } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(st.teams.map((t) => t.outcome), ['LIMIT', 'READY']);
  const args = readArgs(env);
  // 팀 지적 id에는 팀 이름이 붙는다
  assert.equal(teamCalls(st, 'a').find((c) => c.role === 'rev1').result.findings[0].id, 'a:R1-1-1');
  for (const role of ['rev1', 'rev2']) {
    const p = args.find((a) => !a.team && a.role === role).prompt;
    assert.match(p, /## 지난 회차 수정 재확인 \(팀 단계에서 남은 수정 항목 1건\)/, role);
    assert.match(p, /"id": "a:F1"/, role);
  }
  const rv = st.calls.find((c) => !c.team && c.role === 'rev1').result;
  assert.deepEqual(rv.rechecks.map((x) => x.fix), ['a:F1']);
  const med = args.find((a) => !a.team && a.role === 'med').prompt;
  assert.match(med, /## 팀 단계에서 남은 수정 1건 \(회차 한도에 닿은 팀\)[\s\S]*"id": "a:F1"[\s\S]*a\.txt에 줄을 더한다/);
  // 작업의 판정은 합친 결과(전체 검증)로만: 팀 a가 LIMIT이어도 전체가 통과하면 READY
  assert.equal(st.rounds.at(-1).outcome, 'READY');
});

// ───────────── C5 ─────────────
test('C5: 한 팀이 막혀도 다른 팀은 끝까지, 작업은 막힘(어느 팀이 왜) — 다시 시도는 막힌 팀만, 끝난 팀은 다시 돌지 않고 합치기까지', async () => {
  const sc = scenario({ 'impl:b': { result: { ...implOk('막힘'), blocked: true, blockedReason: 'b는 라이브러리가 없어 진행할 수 없음' } } });
  const { st, env, dataDir, id } = await ran(sc);
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'agent');
  assert.match(st.blocked.reason, /팀 b 막힘 — b: \[에이전트 진행 불가\] .*라이브러리가 없어/);
  assert.match(st.blocked.reason, /끝난 팀 a은 다시 돌지 않음/);
  assert.deepEqual(st.blocked.teams.map((t) => [t.name, t.code, t.round, t.role]), [['b', 'agent', 1, 'impl']]);
  assert.deepEqual(st.teams.map((t) => [t.name, t.outcome, t.blocked?.code ?? null]), [['a', 'READY', null], ['b', null, 'agent']]);
  assert.equal(st.merge, undefined, '막힌 팀이 있으면 합치지 않는다');
  const aCalls = teamCalls(st, 'a').length;
  assert.equal(aCalls, 5, '팀 a는 자기 회차를 끝까지');
  // 화면·lp: 어느 팀이 왜
  const d = V.taskDetail(st);
  assert.deepEqual(d.teams.map((t) => [t.name, t.status]), [['a', 'READY'], ['b', 'BLOCKED']]);
  assert.match(d.headline.end.full, /팀 b 막힘/);
  // 시나리오를 고쳐 다시 시도: 팀 b만 이어 가고 팀 a 호출 수는 그대로, 이어서 합치기·전체 검증
  rewrite(env, scenario());
  const again = await E.retryTask(id, { dataDir });
  assert.equal(again.status, 'READY', JSON.stringify(again.blocked));
  assert.equal(teamCalls(again, 'a').length, aCalls);
  assert.deepEqual(teamCalls(again, 'b').map((c) => `${c.role}:${c.status}`), ['impl:blocked', 'impl:ok', 'check:ok', 'rev1:ok', 'rev2:ok', 'med:ok']);
  assert.ok(again.merge);
  assert.deepEqual(again.teams.map((t) => t.outcome), ['READY', 'READY']);
});

test('C5: 중단은 모든 팀의 프로세스를 끝내고 ABORTED, 정리는 팀 사본도 지운다', async () => {
  const s = await planned(scenario());
  const pidA = path.join(s.root, 'a.pid');
  const pidB = path.join(s.root, 'b.pid');
  rewrite(s.env, scenario({ 'impl:a': { result: implOk('a'), sleepMs: 30000, child: pidA }, 'impl:b': { result: implOk('b'), sleepMs: 30000, child: pidB } }));
  E.approveTask(s.id, {}, { dataDir: s.dataDir });
  const run = E.runTask(s.id, { dataDir: s.dataDir });
  await waitFor(() => fs.existsSync(pidA) && fs.existsSync(pidB) && load(s.dataDir, s.id).calls.filter((c) => c.status === 'running' && c.pgid).length === 2, 15000);
  const procs = [pidA, pidB].map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  for (const p of procs) assert.ok(alive(p.leader) && alive(p.child));
  const st = await E.abortTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'ABORTED');
  await run;
  await waitFor(() => procs.every((p) => !alive(p.leader) && !alive(p.child)), 5000);
  assert.deepEqual(load(s.dataDir, s.id).calls.filter((c) => c.team).map((c) => c.status), ['aborted', 'aborted']);
  // 정리: 격리 사본과 팀 사본
  for (const k of [1, 2]) assert.ok(fs.existsSync(teamDir(s.dataDir, s.id, k)));
  const pv = await E.cleanupPreview(s.id, { dataDir: s.dataDir });
  assert.deepEqual(pv.remove.map((x) => x.what.replace(/ \/.*$/, '')).sort(), ['격리 사본', '팀 a 사본', '팀 b 사본']);
  const cl = await E.cleanupTask(s.id, { dataDir: s.dataDir });
  for (const k of [1, 2]) assert.equal(fs.existsSync(teamDir(s.dataDir, s.id, k)), false);
  assert.equal(cl.cleaned.removed.filter((x) => x.startsWith('팀 ')).length, 2);
});

test('C5: 서버 재시작(엔진이 끊김) 뒤 recover가 끊긴 팀 호출을 interrupted·그 팀 막힘으로 — 다시 시도하면 그 팀만 이어 READY', async () => {
  const sc = scenario({ 'impl:b': { result: { ...implOk('막힘'), blocked: true, blockedReason: '잠시 막힘' } } });
  const { st, env, dataDir, id } = await ran(sc);
  assert.equal(st.status, 'BLOCKED');
  // 엔진이 팀 b의 수정 호출 도중 죽은 것처럼: 진행 중 호출 하나와 죽은 실행 프로세스
  const cur = load(dataDir, id);
  cur.status = 'RUNNING';
  cur.blocked = null;
  cur.teams[1].blocked = null;
  cur.runner = { pid: 99_999_999, startedAt: new Date().toISOString() };
  cur.calls.push({ n: cur.calls.length + 1, round: 1, role: 'impl', kind: 'claude', model: 'claude-opus-5-5', attempt: 1, startedAt: new Date().toISOString(), endedAt: null, status: 'running', pgid: null, team: 'b', result: null });
  save(dataDir, cur);
  assert.deepEqual(await E.recover({ dataDir }), [id]);
  const rec = load(dataDir, id);
  assert.equal(rec.status, 'BLOCKED');
  assert.equal(rec.blocked.code, 'restart');
  assert.match(rec.blocked.reason, /팀 b/);
  assert.equal(rec.calls.at(-1).status, 'interrupted');
  assert.deepEqual(rec.teams.map((t) => t.blocked?.code ?? null), [null, 'restart']);
  assert.deepEqual(rec.blocked.teams.map((t) => t.name), ['b']);
  const aCalls = teamCalls(rec, 'a').length;
  rewrite(env, scenario());
  const again = await E.retryTask(id, { dataDir });
  assert.equal(again.status, 'READY', JSON.stringify(again.blocked));
  assert.equal(teamCalls(again, 'a').length, aCalls);
});

test('C5: 서버 종료(beginShutdown)는 모든 팀의 진행 중 호출을 끝내고 BLOCKED(재시작으로 끊김)', async () => {
  const s = await planned(scenario());
  rewrite(s.env, scenario({ 'impl:a': { result: implOk('a'), sleepMs: 30000 }, 'impl:b': { result: implOk('b'), sleepMs: 30000 } }));
  E.approveTask(s.id, {}, { dataDir: s.dataDir });
  const life = E.lifecycle();
  const run = E.runTask(s.id, { dataDir: s.dataDir, life });
  await waitFor(() => load(s.dataDir, s.id).calls.filter((c) => c.status === 'running' && c.pgid).length === 2, 15000);
  E.beginShutdown(life);
  const st = await run;
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'restart');
  assert.deepEqual(st.teams.map((t) => t.blocked?.code), ['restart', 'restart']);
  assert.deepEqual(st.calls.filter((c) => c.team).map((c) => c.status), ['interrupted', 'interrupted']);
  assert.equal(st.calls.filter((c) => c.status === 'running').length, 0);
});

// ───────────── C7 ─────────────
test('C7: 진행 중 화면 — 팀마다 이름·회차와 단계·지금 하는 일(요약)·맡은 조건 충족 수를 나란히, 합치기·전체 검증 단계를 구별, 지적·호출·조건에 팀', async () => {
  // 팀 a는 READY로 끝났고 팀 b는 2회차 수정 중인 상태
  const f = { ...finding('f1', 'C2'), goalImpact: 'breaks', goalWhy: '깨뜨림' };
  const sc = scenario({
    'rev1:b:1': { result: { ...allMet(['C2', 'C3']), verdict: 'changes', findings: [f] } },
    'med:b:1': {
      result: {
        brief: '고칠 것',
        decisions: [{ finding: 'b:R1-1-1', decision: 'fix', criterion: 'a', brief: '고친다', reason: '누락' }],
        fixes: [{ id: 'F1', findings: ['b:R1-1-1'], condition: 'C2', brief: 'b 고침', instruction: 'b.txt를 고친다' }],
        summary: '고칠 것',
      },
    },
    'fix:b': { result: implOk('b 수정'), sleepMs: 30000 },
  });
  const s = await planned(sc);
  E.approveTask(s.id, {}, { dataDir: s.dataDir });
  const run = E.runTask(s.id, { dataDir: s.dataDir });
  await waitFor(() => {
    const x = load(s.dataDir, s.id);
    return x.teams[0].outcome === 'READY' && x.calls.some((c) => c.team === 'b' && c.role === 'fix' && c.status === 'running' && c.pgid);
  }, 20000);
  const st = load(s.dataDir, s.id);
  st.calls.find((c) => c.role === 'fix' && c.status === 'running').summary = { at: new Date().toISOString(), upto: 0, now: 'b 파일의 빠진 줄을 채우는 중', why: '검증이 지적', done: [], conditions: [] };
  const d = V.taskDetail(st);
  assert.equal(d.phase, 'teams');
  assert.deepEqual(
    d.teams.map((t) => [t.name, t.status, t.round, t.stage, t.met, t.total, t.summary]),
    [
      ['a', 'READY', 1, '1회차', 1, 1, null],
      ['b', 'RUNNING', 2, '2회차 수정', 0, 1, 'b 파일의 빠진 줄을 채우는 중'],
    ],
  );
  assert.match(d.headline.waiting, /팀 a 통합 준비됨 · 팀 b 2회차 수정 중/);
  assert.equal(d.headline.live[0].team, 'b');
  assert.match(d.headline.live[0].text, /^팀 b · 수정 중/);
  // 지적·호출·조건의 팀
  assert.deepEqual(d.findings.map((x) => [x.id, x.team]), [['b:R1-1-1', 'b']]);
  assert.match(d.findings[0].sourceLabel, /^팀 b 1회차 검증1/);
  assert.equal(d.calls.find((c) => c.role === 'fix').team, 'b');
  assert.deepEqual(d.conditions.map((c) => [c.id, c.team]), [['C1', 'a'], ['C2', 'b'], ['C3', null]]);
  assert.equal(d.calls.find((c) => c.role === 'fix').root, teamDir(s.dataDir, s.id, 2));
  // 화면: 팀 카드 나란히, 단계 띠의 팀 단계
  const html = R.dashboard(d, {});
  assert.match(html, /<div class="teams"[^>]*>[\s\S]*data-team="a"[\s\S]*data-team="b"/);
  assert.match(html, /b 파일의 빠진 줄을 채우는 중/);
  assert.match(html, /조건 충족 1 \/ 1/);
  assert.match(R.stageStrip(d), /팀 단계/);
  assert.match(R.stageStrip(d), /합치기/);
  assert.match(R.stageStrip(d), /전체 검증/);
  assert.match(R.findingList(d, {}), /팀 b/);
  assert.match(R.historyFold(d, {}), /팀 b/);
  E.requestAbort(s.id, { dataDir: s.dataDir });
  await run;
});

test('C7: 합친 뒤에는 단계가 merge·all로 바뀌고 화면·lp가 합치기와 전체 검증을 구별, lp status·wait에 팀 표', async () => {
  const { st, dataDir, id } = await ran();
  const d = V.taskDetail(st);
  assert.equal(d.phase, 'all');
  assert.equal(d.merge.call, st.merge.call);
  assert.deepEqual(d.teams.map((t) => [t.name, t.status, t.met, t.total]), [['a', 'READY', 1, 1], ['b', 'READY', 1, 1]]);
  // 합치기 단계(전체 1회차 work 전)
  const mid = structuredClone(st);
  mid.status = 'RUNNING';
  mid.rounds = [{ n: 1, work: null, check: null, rev1: null, rev2: null, med: null }];
  assert.equal(V.taskDetail(mid).phase, 'merge');
  assert.match(V.taskDetail(mid).headline.waiting, /팀 결과 합치는 중/);
  const run = structuredClone(st);
  run.status = 'RUNNING';
  run.rounds[0].med = null;
  run.rounds[0].outcome = null;
  const rd = V.taskDetail(run);
  assert.equal(rd.phase, 'all');
  assert.match(R.stageStrip(rd), /전체 검증 1회차/);
  assert.match(R.stageStrip(rd), /합치기/);

  const srv = await startServer({ port: 0, dataDir });
  try {
    const { port } = srv;
    const a = await lp(port, 'status', id);
    assert.equal(a.code, 0, a.err);
    assert.match(a.out, /전체 검증 1\/2회차/);
    assert.match(a.out, /팀 2개 — 팀 결과를 합친 뒤 전체 검증/);
    assert.match(a.out, /팀\s+상태\s+회차\s+지금\s+조건 충족\s+비용\s+맡은 조건/);
    assert.match(a.out, /\na\s+통합 준비됨\s+1\s+통합 준비됨\s+1\/1\s+\$0\.02\s+C1/);
    assert.match(a.out, /\nb\s+통합 준비됨\s+1\s+통합 준비됨\s+1\/1\s+\$0\.02\s+C2/);
    assert.match(a.out, /합치기: 호출 #\d+ · 충돌 없음/);
    const w = await lp(port, 'wait', id, '--interval', '0.1');
    assert.equal(w.code, 0, w.err);
    assert.match(w.out, /팀 2개 —[\s\S]*\na\s+통합 준비됨/);
    const list = await lp(port, 'status');
    assert.match(list.out, new RegExp(`${id}\\s+통합 준비됨\\s+1/2`));
  } finally {
    srv.close();
  }
});

// ───────────── 수정 1차 ─────────────

test('F1·C8: review 조건이 없는(검사 조건만) 작업 — conditions가 빈 한 팀만 받고, 둘 이상이거나 review 조건이 있는 작업의 빈 팀은 형식 오류', () => {
  const only = { conditions: [{ id: 'C1', text: '검사 통과', verify: 'check' }] };
  const steps = [{ conditions: ['C1'], change: 'x', verify: 'y' }];
  const one = [{ name: 'main', conditions: [], files: [], why: '검사 조건만' }];
  const ok = validateResult('plan', planOk({ steps, teams: one }), { task: only });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.value.teams, one);
  const two = validateResult('plan', planOk({ steps, teams: [one[0], { ...one[0], name: 'x' }] }), { task: only });
  assert.match(two.errors.join('\n'), /review 조건이 없는 작업은 conditions가 빈 팀 하나로 둔다 \(받은 팀 2개\)/);
  assert.match(validateResult('plan', planOk({ steps, teams: [{ ...one[0], conditions: ['C1'] }] }), { task: only }).errors.join('\n'), /C1는 check 조건이라 팀에 넣지 않음/);
  // review 조건이 있는 작업은 지금 규칙 그대로
  const e = validateResult('plan', planOk({ teams: [{ ...TEAMS[0], conditions: [] }, { ...TEAMS[1], conditions: ['C1', 'C2'] }] }), { task: { conditions: COND } }).errors.join('\n');
  assert.match(e, /teams\[0\]\.conditions: 맡을 review 조건이 하나 이상 있어야 함/);
  const repo = makeRepo(path.join(tmpdir(), 'repo'));
  const t = validateTask(teamTask(repo, { conditions: only.conditions })).task;
  assert.match(buildPrompt('plan', { task: { ...t, nonScope: [] }, round: 0 }), /review 조건이 하나도 없으면\(검사 조건만\) 나누지 않고 conditions가 빈 팀 하나로 둔다/);
});

test('F1·C8: 검사 조건만 있는 작업이 PLANNED에 닿고, 승인하면 팀 없이 지금 흐름으로 전체 검사까지 돌아 READY', async () => {
  const only = [{ id: 'C1', text: '검사 통과', verify: 'check' }];
  const sc = {
    plan: { result: planOk({ files: [{ path: 'a.txt', why: 'C1' }], steps: [{ conditions: ['C1'], change: 'a.txt', verify: '검사' }], split: null, teams: [{ name: 'main', conditions: [], files: [], why: '검사 조건만이라 나누지 않음' }] }) },
    impl: { result: implOk('a 구현'), write: { 'a.txt': 'a\n' } },
    rev1: met(['C1']),
    rev2: met(['C1']),
    med: { result: medNone() },
  };
  const s = await planned(sc, { task: { conditions: only } });
  const p0 = load(s.dataDir, s.id);
  assert.deepEqual(p0.plan.result.teams.map((t) => t.conditions), [[]]);
  assert.equal(p0.plan.suggestionOne, undefined);
  assert.equal(V.taskDetail(p0).plan.teams, null, '승인 화면에 팀 칸 없음');
  const ap = E.approveTask(s.id, {}, { dataDir: s.dataDir });
  assert.equal(ap.teams, undefined);
  const st = await E.runTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.teams, undefined);
  assert.deepEqual(st.calls.map((c) => c.role), ['plan', 'impl', 'check', 'rev1', 'rev2', 'med']);
  assert.equal(st.calls.some((c) => c.team), false);
  const chk = st.calls.find((c) => c.role === 'check');
  assert.equal(chk.result.pass, true);
  assert.match(readArgs(s.env).find((a) => a.role === 'impl').prompt, /^\[logpose role=impl round=1 attempt=1\]\n/);
});

test('F2·C4: 충돌 해결(resolve)은 구현과 같은 쓰기 권한 — claude는 Edit·Write 도구, codex는 workspace-write', () => {
  const schema = { type: 'object' };
  const tools = (args) => args[args.indexOf('--tools') + 1].split(',');
  const impl = claudeArgs({ role: 'impl', model: 'm', schema, platform: 'linux' });
  const res = claudeArgs({ role: 'resolve', model: 'm', schema, platform: 'linux' });
  assert.deepEqual(tools(res), tools(impl));
  for (const t of ['Edit', 'Write']) {
    assert.ok(tools(res).includes(t), t);
    assert.ok(res.slice(res.indexOf('--allowedTools')).includes(t), `allowed ${t}`);
  }
  assert.deepEqual(res, impl, '인수가 구현과 같다');
  const cx = (role) => codexArgs({ role, model: 'm', cwd: '/w', schemaFile: '/s', outFile: '/o' });
  assert.equal(cx('resolve')[cx('resolve').indexOf('-s') + 1], 'workspace-write');
  assert.equal(cx('rev1')[cx('rev1').indexOf('-s') + 1], 'read-only');
  // 실제로 띄울 명령(agentCommand)도 같다
  const env = { LOGPOSE_CLAUDE_BIN: 'claude', LOGPOSE_CODEX_BIN: 'codex' };
  const a = agentCommand({ kind: 'claude', role: 'resolve', model: 'm', schema, platform: 'linux', env });
  assert.ok(tools(a.args).includes('Edit') && tools(a.args).includes('Write'));
  const b = agentCommand({ kind: 'codex', role: 'resolve', model: 'm', cwd: '/w', schema, files: { schema: '/s', out: '/o' }, platform: 'linux', env });
  assert.equal(b.args[b.args.indexOf('-s') + 1], 'workspace-write');
});

const withConfig = (repo) => {
  fs.mkdirSync(path.join(repo, 'config'));
  fs.writeFileSync(path.join(repo, 'config', 'default.json'), '{}\n');
  fs.writeFileSync(path.join(repo, 'ui.txt'), 'ui\n');
};

test('F3·C4: 한 팀이 폴더(config/)를 파일(config)로 바꾸고 다른 팀이 ui.txt를 바꾸면 두 결과가 모두 남고 전체 검증으로 넘어간다', async () => {
  const teams = [
    { name: 'a', conditions: ['C1'], files: ['config'], why: '설정' },
    { name: 'b', conditions: ['C2'], files: ['ui.txt'], why: '화면' },
  ];
  const sc = scenario({
    plan: { result: planOk({ teams }) },
    'impl:a': { result: implOk('config를 파일로'), tryShell: 'rm -r config && printf "mode=file\\n" > config' },
    'impl:b': { result: implOk('ui 수정'), write: { 'ui.txt': 'UI\n' } },
  });
  const { st, env, repo, dataDir, id } = await ran(sc, { repoSetup: withConfig });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const m = st.calls.find((c) => c.role === 'merge');
  assert.equal(m.status, 'ok', m.error);
  assert.deepEqual(m.result.conflicts, []);
  assert.deepEqual(m.result.changedFiles, ['config', 'config/default.json', 'ui.txt']);
  assert.equal(fs.readFileSync(path.join(st.workspace, 'config'), 'utf8'), 'mode=file\n');
  assert.equal(fs.readFileSync(path.join(st.workspace, 'ui.txt'), 'utf8'), 'UI\n');
  assert.equal(st.calls.some((c) => c.role === 'resolve'), false);
  // 전체 검증으로 넘어감: 합친 결과의 변경 목록을 받는다
  assert.deepEqual(st.calls.filter((c) => !c.team && !['plan', 'merge'].includes(c.role)).map((c) => c.role).sort(), ['check', 'med', 'rev1', 'rev2']);
  const full = readArgs(env).find((a) => !a.team && a.role === 'rev1').prompt;
  assert.match(full, /A config\b/);
  assert.match(full, /D config\/default\.json/);
  assert.match(full, /M ui\.txt/);
  const done = await E.importTask(id, 'patch', { dataDir });
  assert.equal(done.status, 'DONE');
  assert.equal(fs.readFileSync(path.join(repo, 'config'), 'utf8'), 'mode=file\n');
  assert.equal(fs.readFileSync(path.join(repo, 'ui.txt'), 'utf8'), 'UI\n');
});

test('F3·C4: mergeTrees — 폴더를 파일로 바꿨는데 다른 팀이 그 아래를 바꾸면 재귀로 지우지 않고 폴더 쪽을 둔 채 충돌(dir)로', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'r'));
  withConfig(repo);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'b');
  const base = G.snapshot(repo);
  const tree = (fn) => {
    fn();
    const t = G.snapshot(repo);
    git(repo, 'reset', '-q', '--hard');
    git(repo, 'clean', '-qfd');
    return t;
  };
  const toFile = () => {
    fs.rmSync(path.join(repo, 'config'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'config'), 'f\n');
  };
  const ta = tree(toFile);
  const tb = tree(() => fs.writeFileSync(path.join(repo, 'config', 'default.json'), '{"b":1}\n'));
  const m = G.mergeTrees(repo, base, [{ name: 'a', tree: ta }, { name: 'b', tree: tb }]);
  assert.deepEqual(m.conflicts, [
    { path: 'config', kind: 'dir', teams: ['a', 'b'] },
    { path: 'config/default.json', kind: 'delete', teams: ['a', 'b'] },
  ]);
  assert.equal(fs.readFileSync(path.join(repo, 'config', 'default.json'), 'utf8'), '{"b":1}\n', '다른 팀이 바꾼 자식은 남는다');
  assert.match(buildPrompt('resolve', { task: { ...teamTask(repo), nonScope: [] }, round: 1, attempt: 1, merge: { conflicts: m.conflicts, teams: [{ name: 'a', conditions: ['C1'], summary: 's', files: [] }] } }), /- config — 한 팀은 파일로, 다른 팀은 그 아래 경로를 둔 폴더로 씀/);
  // 같은 팀의 폴더 → 파일(다른 팀은 다른 파일)은 충돌 없이
  const r2 = makeRepo(path.join(root, 'r2'));
  withConfig(r2);
  git(r2, 'add', '-A');
  git(r2, 'commit', '-q', '-m', 'b');
  const b2 = G.snapshot(r2);
  fs.rmSync(path.join(r2, 'config'), { recursive: true });
  fs.writeFileSync(path.join(r2, 'config'), 'f\n');
  const t2 = G.snapshot(r2);
  git(r2, 'reset', '-q', '--hard');
  assert.ok(fs.statSync(path.join(r2, 'config')).isDirectory());
  const m2 = G.mergeTrees(r2, b2, [{ name: 'a', tree: t2 }]);
  assert.deepEqual(m2.conflicts, []);
  assert.equal(fs.readFileSync(path.join(r2, 'config'), 'utf8'), 'f\n');
});

test('F4·C5: 두 팀이 도는 실제 서버 프로세스에 SIGTERM — 두 팀의 프로세스 그룹을 끝낸 뒤 서버가 끝나고, 다시 시도로 이어 간다', { skip: process.platform === 'win32' }, async () => {
  const s = await planned(scenario());
  const pidA = path.join(s.root, 'a.pid');
  const pidB = path.join(s.root, 'b.pid');
  rewrite(s.env, scenario({ 'impl:a': { result: implOk('a'), sleepMs: 60_000, child: pidA }, 'impl:b': { result: implOk('b'), sleepMs: 60_000, child: pidB } }));
  const srv = spawn(process.execPath, [path.join(ROOT, 'bin', 'logpose.js'), 'serve', '--port', '0'], { env: { ...process.env, ...s.env }, stdio: ['ignore', 'pipe', 'inherit'] });
  let procs = [];
  try {
    let out = '';
    srv.stdout.on('data', (b) => (out += b));
    const url = await waitFor(() => /logpose: (http\S+)/.exec(out)?.[1]);
    const r = await fetch(`${url}/api/tasks/${s.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-todo-client': '1' }, body: '{}' });
    assert.equal(r.status, 202, await r.clone().text());
    await waitFor(() => fs.existsSync(pidA) && fs.existsSync(pidB) && load(s.dataDir, s.id).calls.filter((c) => c.team && c.status === 'running' && c.pgid).length === 2, 15000);
    procs = [pidA, pidB].map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
    for (const p of procs) assert.ok(alive(p.leader) && alive(p.child));
    srv.kill('SIGTERM');
    await waitFor(() => srv.exitCode !== null || srv.signalCode !== null, 15_000);
    assert.equal(srv.exitCode, 0, '종료 처리를 거쳐 끝난다');
    // 서버가 끝났을 때 두 팀의 리더·자식이 이미 없다
    for (const p of procs) assert.ok(!alive(p.leader) && !alive(p.child), JSON.stringify(p));
    const st = load(s.dataDir, s.id);
    assert.equal(st.status, 'BLOCKED');
    assert.equal(st.blocked.code, 'restart');
    assert.deepEqual(st.teams.map((t) => t.blocked?.code), ['restart', 'restart']);
    assert.deepEqual(st.calls.filter((c) => c.team).map((c) => c.status), ['interrupted', 'interrupted']);
    // 재시작에 필요한 상태가 남아 다시 시도로 이어 간다
    rewrite(s.env, scenario());
    const again = await E.retryTask(s.id, { dataDir: s.dataDir });
    assert.equal(again.status, 'READY', JSON.stringify(again.blocked));
  } finally {
    srv.kill('SIGKILL');
    for (const p of procs) {
      for (const pid of [p.leader, p.child]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
  }
});

/** 이 기기의 프로세스 목록을 Windows 목록 꼴로: [{ pid, ppid, start }] */
function psList() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (r.status !== 0) return null;
  return r.stdout
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), start: Date.parse(m[3]) }));
}

/**
 * 가짜 Windows ops: 목록은 실제 ps, taskkill은 실제 SIGKILL(그 pid와 자손). 단 stuck(st)이 고른 호출의 리더 아래에는 끝낼 수 없는 가짜 자손을 목록에 남긴다
 * (그 팀의 프로세스 트리만 남은 것처럼)
 */
function oneStuckOps(pick) {
  const phantoms = new Map();
  return {
    platform: 'win32',
    reapMs: 800,
    closeWaitMs: 500,
    phantoms,
    async list() {
      const procs = psList();
      if (!procs) return null;
      const leader = pick();
      const me = leader && procs.find((p) => p.pid === leader);
      if (me && !phantoms.has(leader)) phantoms.set(leader, { pid: 4_000_000 + leader, ppid: leader, start: me.start });
      return [...procs, ...phantoms.values()];
    },
    async killTree(pid) {
      if ([...phantoms.values()].some((f) => f.pid === pid)) return false;
      const procs = psList() || [];
      const me = procs.find((p) => p.pid === pid);
      for (const p of [...(me ? descendants(procs, pid, me.start) : []), { pid }]) {
        try {
          process.kill(p.pid, 'SIGKILL');
        } catch {}
      }
      return true;
    },
  };
}

test('F5·C5: 중단 때 한 팀만 끝나고 다른 팀의 프로세스 트리가 남으면 작업과 중단 응답이 모두 BLOCKED(reap) — 남은 팀과 사유를 남긴다', async () => {
  const s = await planned(scenario());
  rewrite(s.env, scenario({ 'impl:a': { result: implOk('a'), sleepMs: 60_000 }, 'impl:b': { result: implOk('b'), sleepMs: 60_000 } }));
  const comspec = path.join(s.root, 'cmd.exe');
  fs.writeFileSync(comspec, `#!${process.execPath}\nconst c = process.argv[5].replace(/^"/, '').replace(/"$/, '');\nprocess.exit(require('child_process').spawnSync('/bin/sh', ['-c', c], { stdio: 'inherit' }).status ?? 1);\n`);
  fs.chmodSync(comspec, 0o755);
  const env = { PATH: process.env.PATH, LOGPOSE_CLAUDE_BIN: FAKE, LOGPOSE_CODEX_BIN: FAKE, CLAUDE_CODE_GIT_BASH_PATH: '/bin/sh', ComSpec: comspec };
  const bLeader = () => load(s.dataDir, s.id).calls.find((c) => c.team === 'b' && c.role === 'impl' && c.status === 'running')?.pgid ?? null;
  const ops = oneStuckOps(bLeader);
  E.approveTask(s.id, {}, { dataDir: s.dataDir });
  const run = E.runTask(s.id, { dataDir: s.dataDir, platform: 'win32', env, ops });
  await waitFor(() => load(s.dataDir, s.id).calls.filter((c) => c.team && c.status === 'running' && c.startFrom === 'os').length === 2 && ops.phantoms.size === 1, 15000);
  const leaders = load(s.dataDir, s.id).calls.filter((c) => c.team).map((c) => c.pgid);
  const res = await E.abortTask(s.id, { dataDir: s.dataDir, platform: 'win32', ops });
  const st = await run;
  assert.equal(res.status, 'BLOCKED', '중단 응답');
  assert.equal(res.blocked.code, 'reap', res.blocked.reason);
  assert.match(res.blocked.reason, /중단했지만 팀 b의 프로세스 정리를 확인하지 못함 — b: \[중단 정리 실패\]/);
  assert.deepEqual(res.blocked.teams.map((t) => [t.name, t.code]), [['b', 'reap']]);
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'reap');
  assert.deepEqual(st.teams.map((t) => t.blocked?.code ?? null), [null, 'reap']);
  const calls = st.calls.filter((c) => c.team).sort((x, y) => (x.team < y.team ? -1 : 1));
  assert.deepEqual(calls.map((c) => [c.team, c.status, !!c.unreaped]), [['a', 'aborted', false], ['b', 'aborted', true]]);
  // 서버 응답(목록 항목)에도 막힌 팀
  assert.deepEqual(V.listItem(st).blocked.teams.map((t) => t.name), ['b']);
  // 남은 트리가 있는 동안 다시 중단해도 ABORTED가 되지 않는다
  await assert.rejects(E.abortTask(s.id, { dataDir: s.dataDir, platform: 'win32', ops }), E.UserError);
  assert.equal(load(s.dataDir, s.id).status, 'BLOCKED');
  for (const pid of leaders) assert.equal(alive(pid), false, '실제 프로세스는 끝났다');
});

// ───────────── 수정 2차 (F6·F7·F8) ─────────────
const treeFile = (ws, tree, p) => {
  const r = spawnSync('git', ['cat-file', '-p', `${tree}:${p}`], { cwd: ws, encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
};

test('F6·C4: 한 팀이 만든 새 파일을 다른 팀이 무시 규칙에 넣어도 합친 결과·전체 검증·이후 수정과 삭제·다시 시도·가져오기에 그대로 반영된다', async () => {
  const fA = { ...finding('f1', 'C1'), goalImpact: 'breaks', goalWhy: '목표를 깨뜨림' };
  const full = {
    // 전체 검증 1회차: 고칠 것 하나 → 2회차 수정이 팀 a의 새 파일을 고치고 하나를 지운다
    'rev1:1': { result: { ...allMet(['C1', 'C2', 'C3']), verdict: 'changes', findings: [fA] } },
    'med:a': { result: medNone() },
    'med:b': { result: medNone() },
    'med:1': {
      result: {
        brief: '고칠 것 1',
        decisions: [{ finding: 'R1-1-1', decision: 'fix', criterion: 'a', brief: '고친다', reason: '누락' }],
        fixes: [{ id: 'F1', findings: ['R1-1-1'], condition: 'C1', brief: 'n1 고침', instruction: 'notes/n1.txt를 고치고 n2를 지운다' }],
        summary: '고칠 것 1',
      },
    },
  };
  const sc = scenario({
    'impl:a': { result: implOk('a는 notes를 만듦'), write: { 'notes/n1.txt': 'n1\n', 'notes/n2.txt': 'n2\n' } },
    'impl:b': { result: implOk('b는 notes/를 무시 규칙에'), write: { '.gitignore': '*.log\nnotes/\n' } },
    ...full,
    'fix:2': { result: { ...implOk('막힘'), blocked: true, blockedReason: '잠시 막힘' } },
  });
  const check = 'if [ -f notes/n1.txt ]; then echo "saw:$(cat notes/n1.txt)"; fi; echo x > build.log';
  const repoSetup = (repo) => fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
  const { st, env, repo, dataDir, id } = await ran(sc, { task: { check }, repoSetup });
  // 수정에서 한 번 막혔다가 다시 시도로 이어 간다 (합친 결과의 기준은 그대로 남아야 한다)
  assert.equal(st.status, 'BLOCKED', JSON.stringify(st.blocked));
  const merged = st.rounds[0].tree;
  assert.equal(treeFile(st.workspace, merged, 'notes/n1.txt'), 'n1\n', '합친 회차의 저장 트리에 팀 a의 새 파일');
  assert.equal(treeFile(st.workspace, merged, 'notes/n2.txt'), 'n2\n');
  assert.equal(treeFile(st.workspace, merged, '.gitignore'), '*.log\nnotes/\n');
  assert.equal(treeFile(st.workspace, merged, 'build.log'), null, '무시된 작업 산출물은 담지 않는다');
  const chk = st.calls.find((c) => !c.team && c.role === 'check' && c.round === 1);
  assert.match(chk.result.tail, /saw:n1/, '전체 검사가 그 파일을 봤다');
  rewrite(env, scenario({ ...sc, 'fix:2': { result: implOk('n1을 고치고 n2를 지움'), write: { 'notes/n1.txt': 'n1 v2\n' }, tryShell: 'rm notes/n2.txt' } }));
  const again = await E.retryTask(id, { dataDir });
  assert.equal(again.status, 'READY', JSON.stringify(again.blocked));
  const last = again.rounds.at(-1).tree;
  assert.equal(treeFile(again.workspace, last, 'notes/n1.txt'), 'n1 v2\n', '이후 수정이 저장 트리에');
  assert.equal(treeFile(again.workspace, last, 'notes/n2.txt'), null, '이후 삭제가 저장 트리에');
  assert.equal(treeFile(again.workspace, last, 'build.log'), null);
  assert.equal(G.snapshot(again.workspace), last, '다시 찍어도 같은 트리');
  const chk2 = again.calls.find((c) => !c.team && c.role === 'check' && c.round === 2);
  assert.match(chk2.result.tail, /saw:n1 v2/);
  const done = await E.importTask(id, 'patch', { dataDir });
  assert.equal(done.status, 'DONE');
  assert.deepEqual(done.imported.files.sort(), ['A notes/n1.txt', 'M .gitignore']);
  assert.equal(fs.readFileSync(path.join(repo, 'notes', 'n1.txt'), 'utf8'), 'n1 v2\n');
  assert.equal(fs.existsSync(path.join(repo, 'notes', 'n2.txt')), false);
  assert.equal(fs.existsSync(path.join(repo, 'build.log')), false);
});

test('F7·C4: 충돌 해결이 폴더(config/)와 그 아래 파일 충돌을 하나의 config 파일로 합치면 사라진 하위 경로는 건너뛰고 전체 검증 뒤 저장된다', async () => {
  const teams = [
    { name: 'a', conditions: ['C1'], files: ['config'], why: '설정' },
    { name: 'b', conditions: ['C2'], files: ['ui.txt'], why: '화면' },
  ];
  const sc = scenario({
    plan: { result: planOk({ teams }) },
    'impl:a': { result: implOk('config를 파일로'), tryShell: 'rm -r config && printf "mode=file\\n" > config' },
    'impl:b': { result: implOk('기본 설정에 b=1'), write: { 'config/default.json': '{"b":1}\n', 'ui.txt': 'UI\n' } },
    'resolve:1': { result: implOk('config 파일에 b=1을 함께'), tryShell: 'rm -r config && printf "mode=file\\nb=1\\n" > config' },
  });
  const { st, repo, dataDir, id } = await ran(sc, { repoSetup: withConfig });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const m = st.calls.find((c) => c.role === 'merge');
  assert.deepEqual(m.result.conflicts.map((x) => [x.path, x.kind]), [['config', 'dir'], ['config/default.json', 'delete']]);
  const rs = st.calls.filter((c) => c.role === 'resolve');
  assert.deepEqual(rs.map((c) => c.status), ['ok']);
  assert.equal(st.rounds[0].work, rs[0].n);
  // 전체 검사·검증을 거쳐 최종 트리가 저장된다
  assert.deepEqual(st.calls.filter((c) => !c.team && !['plan', 'merge', 'resolve'].includes(c.role)).map((c) => c.role).sort(), ['check', 'med', 'rev1', 'rev2']);
  const last = st.rounds.at(-1).tree;
  assert.equal(treeFile(st.workspace, last, 'config'), 'mode=file\nb=1\n');
  assert.equal(treeFile(st.workspace, last, 'config/default.json'), null);
  assert.equal(treeFile(st.workspace, last, 'ui.txt'), 'UI\n');
  const done = await E.importTask(id, 'patch', { dataDir });
  assert.equal(done.status, 'DONE');
  assert.equal(fs.readFileSync(path.join(repo, 'config'), 'utf8'), 'mode=file\nb=1\n');
});

test('F7·C4: conflictMarked — 상위 경로가 파일로 바뀐 하위 경로는 사라진 경로로 건너뛰고, 남은 파일의 표식은 그대로 잡는다', () => {
  const root = makeRepo(path.join(tmpdir(), 'repo'));
  const base = G.snapshot(root);
  fs.writeFileSync(path.join(root, 'config'), 'x\n');
  fs.writeFileSync(path.join(root, 'm.txt'), '<<<<<<< 팀 a\nA\n=======\nB\n>>>>>>> 팀 b\n');
  assert.deepEqual(G.conflictMarked(root, { base, trees: [], paths: ['config', 'config/default.json', 'm.txt', 'none.txt'] }), ['m.txt']);
});

test('F8·C1: 팀 파일 경로는 저장소 기준으로 정규화해 비교한다 — `.`은 전체, `src/../ui/app.js`는 `ui/app.js`, 저장소 밖은 거부, 독립 경로는 통과', () => {
  const task = { conditions: COND };
  const res = (fa, fb) => validateResult('plan', planOk({ teams: [{ ...TEAMS[0], files: fa }, { ...TEAMS[1], files: fb }] }), { task });
  const errs = (fa, fb) => res(fa, fb).errors?.join('\n') ?? '';
  assert.match(errs(['.'], ['ui/app.js']), /팀 a과 b의 파일이 겹침 \(\(전체\) · ui\/app\.js\)/);
  assert.match(errs(['src/../ui/app.js'], ['ui/app.js']), /팀 a과 b의 파일이 겹침 \(ui\/app\.js · ui\/app\.js\)/);
  assert.match(errs(['src/../ui'], ['ui/app.js']), /파일이 겹침 \(ui · ui\/app\.js\)/);
  assert.match(errs(['src\\ui'], ['./src/ui/x.js']), /파일이 겹침/, '기존 구분자 처리');
  assert.match(errs(['../other/x.js'], ['ui/app.js']), /teams\[0\]\.files\[0\]: 저장소 밖 경로/);
  assert.match(errs(['src/../../x.js'], ['ui/app.js']), /teams\[0\]\.files\[0\]: 저장소 밖 경로/);
  assert.match(errs(['a.txt'], ['/etc/passwd']), /teams\[1\]\.files\[0\]: 저장소 밖 경로/);
  assert.match(errs(['a.txt'], ['C:\\x\\y.js']), /teams\[1\]\.files\[0\]: 저장소 밖 경로/);
  for (const [fa, fb] of [[['src/a.js'], ['ui/app.js']], [['src/../src/a.js', 'srcx'], ['src2/b.js', 'ui']], [['./a/b'], ['a/bc']]]) {
    const r = res(fa, fb);
    assert.equal(r.ok, true, `${fa} · ${fb}: ${JSON.stringify(r.errors)}`);
  }
});

test('C1: 공용 파일은 나누지 않을 이유가 아니다 — 계획 지시문과 겹침 오류가 공용 파일을 팀의 files에서 빼라고, 팀 지시문은 자기 줄만 더하라고 한다', () => {
  const p = buildPrompt('plan', { task: { ...teamTask('/r'), nonScope: [] }, round: 0 });
  assert.match(p, /공용 파일\(변경 기록·README/);
  assert.match(p, /나누기를 원한다고 적었으면/);
  const r = validateResult('plan', planOk({ teams: [{ ...TEAMS[0], files: ['a.txt', 'CHANGELOG.md'] }, { ...TEAMS[1], files: ['b.txt', 'CHANGELOG.md'] }] }), { task: { conditions: COND } });
  assert.match(r.errors.join('\n'), /공용 파일이면 어느 팀의 files에도 넣지 않고/);
  const team = { name: 'a', conditions: ['C1'], files: ['a.txt'], count: 2, others: [{ name: 'b', conditions: [{ id: 'C2', text: 'b 기능' }], files: ['b.txt'] }] };
  assert.match(buildPrompt('impl', { task: { ...teamTask('/r'), nonScope: [] }, round: 1, team }), /어느 팀에도 없는 것은 공용 파일이다/);
});

test('F9·C1: 대소문자만 다른 경로와 와일드카드의 상위 폴더도 겹침이다', () => {
  const errs = (fa, fb) => validateResult('plan', planOk({ teams: [{ ...TEAMS[0], files: fa }, { ...TEAMS[1], files: fb }] }), { task: { conditions: COND } }).errors?.join('\n') ?? '';
  assert.match(errs(['src/A.js'], ['src/a.js']), /파일이 겹침 \(src\/A\.js · src\/a\.js\)/);
  assert.match(errs(['SRC'], ['src/a.js']), /파일이 겹침/);
  assert.match(errs(['src/**'], ['src/git.js']), /파일이 겹침 \(src · src\/git\.js\)/);
  assert.match(errs(['src/*.js'], ['src/git.js']), /파일이 겹침/);
  assert.match(errs(['**/*.js'], ['src/git.js']), /파일이 겹침/);
  assert.equal(errs(['src/ui/**'], ['src/api/**']), '');
});

test('F10·C4: mergeTrees — 한 팀은 본문, 다른 팀은 실행 권한만 바꾸면 어느 순서로 합쳐도 새 본문과 100755가 남는다', { skip: process.platform === 'win32' }, () => {
  for (const flip of [false, true]) {
    const repo = makeRepo(path.join(tmpdir(), 'repo'));
    const f = path.join(repo, 'run.sh');
    fs.writeFileSync(f, 'echo 1\n');
    const base = G.snapshot(repo);
    fs.writeFileSync(f, 'echo 2\n');
    const body = G.snapshot(repo);
    fs.writeFileSync(f, 'echo 1\n');
    fs.chmodSync(f, 0o755);
    const mode = G.snapshot(repo);
    fs.chmodSync(f, 0o644);
    const teams = [{ name: 'a', tree: body }, { name: 'b', tree: mode }];
    const m = G.mergeTrees(repo, base, flip ? teams.reverse() : teams);
    assert.deepEqual(m.conflicts, []);
    G.stagePaths(repo, ['run.sh']);
    const tree = G.snapshot(repo);
    assert.match(git(repo, 'ls-tree', tree, 'run.sh'), /^100755 /, `순서 ${flip}`);
    assert.equal(fs.readFileSync(f, 'utf8'), 'echo 2\n');
  }
});

test('F11·C5: 폴더를 파일로 바꾼 결과가 이미 쓰인 사본에 다시 합쳐도 실패하지 않는다', () => {
  const repo = makeRepo(path.join(tmpdir(), 'repo'));
  fs.mkdirSync(path.join(repo, 'config'));
  fs.writeFileSync(path.join(repo, 'config', 'ui.txt'), 'x\n');
  const base = G.snapshot(repo);
  fs.rmSync(path.join(repo, 'config'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'config'), 'all\n');
  const a = G.snapshot(repo);
  G.mergeTrees(repo, base, [{ name: 'a', tree: a }]);
  G.mergeTrees(repo, base, [{ name: 'a', tree: a }]);
  assert.equal(fs.readFileSync(path.join(repo, 'config'), 'utf8'), 'all\n');
});

test('C5·C7: 한 팀이 막히면 다른 팀이 도는 동안에도 그 팀은 막힘으로 기록된다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario({ 'impl:a': { result: { ...implOk('막힘'), blocked: true, blockedReason: '열쇠 없음' } }, 'impl:b': { result: implOk('b 구현'), write: { 'b.txt': 'b\n' }, sleepMs: 1500 } }));
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(teamTask(repo), { dataDir });
  await E.runTask(id, { dataDir });
  E.approveTask(id, {}, { dataDir });
  const p = E.runTask(id, { dataDir });
  const st = await waitFor(() => {
    const s = load(dataDir, id);
    return s.teams?.find((t) => t.name === 'a').blocked ? s : null;
  });
  assert.equal(st.status, 'RUNNING');
  assert.ok(st.calls.some((c) => c.team === 'b' && c.status === 'running'), 'b는 아직 돈다');
  const ta = V.taskDetail(st).teams.find((t) => t.name === 'a');
  assert.match(JSON.stringify(ta), /막힘|BLOCKED/);
  assert.equal((await p).status, 'BLOCKED');
});

test('C2: 지난 팀 작업의 회차는 팀마다 따로 센다 — 회차당 호출 수가 팀 수만큼 부풀지 않는다', () => {
  const call = (team, role) => ({ role, kind: 'claude', model: 'm', usd: 1, startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:01:00Z', round: 1, status: 'ok', ...(team ? { team } : {}) });
  const task = { roles: { impl: { kind: 'claude', model: 'm' } }, limits: {}, limitsFixed: [] };
  const s = suggestLimits({ task, plan: { rounds: 1, size: 'small' }, history: { tasks: [{ id: 'T-1', calls: [call('a', 'impl'), call('b', 'impl'), call(null, 'resolve'), call(null, 'fix')] }] } });
  assert.match(s.maxUsd.basis, /× 1회\/회차/);
});

test('C3: 팀 구현 지시문의 계획에는 자기 몫과 공용 파일만 — 다른 팀의 파일·단계는 뺀다. 한 팀이면 전부', async () => {
  const plan = planOk({
    files: [{ path: 'a.txt', why: 'C1' }, { path: 'b.txt', why: 'C2' }, { path: 'CHANGELOG.md', why: '공용' }],
    steps: [{ conditions: ['C1'], change: 'a를 쓴다', verify: 'x' }, { conditions: ['C2'], change: 'b를 쓴다', verify: 'x' }, { conditions: ['C1', 'C2', 'C3'], change: '함께 확인', verify: 'x' }],
  });
  const s = await ran(scenario({ plan: { result: plan } }));
  assert.equal(s.st.status, 'READY', JSON.stringify(s.st.blocked));
  const p = readArgs(s.env).find((a) => a.role === 'impl' && a.team === 'a').prompt.split('## 승인된 계획')[1];
  assert.match(p, /"a\.txt"[^]*"CHANGELOG\.md"[^]*a를 쓴다[^]*함께 확인/);
  assert.doesNotMatch(p, /"b\.txt"|b를 쓴다/);
  assert.match(p, /다른 팀의 파일은 이 사본에 없어도 만들지 않는다/);
  const m = readArgs(s.env).find((a) => a.role === 'med' && a.team === 'a').prompt.split('## 승인된 계획과 지적')[1];
  assert.match(m, /팀 a의 몫과 공용만[^]*"a\.txt"/);
  assert.doesNotMatch(m, /"b\.txt"|b를 쓴다/);
  const one = await ran(scenario({ plan: { result: plan }, impl: { result: implOk() } }), { approve: { teams: 'one' } });
  const q = readArgs(one.env).find((a) => a.role === 'impl').prompt.split('## 승인된 계획')[1];
  assert.match(q, /"b\.txt"[^]*b를 쓴다/);
  assert.doesNotMatch(q, /다른 팀의 파일/);
});
