// M2: 격리 공간, 항목별 검증본, 미완료 패치, 중단(자식 종료 뒤 잠금 해제), 늦은 응답, 재시작 복구, 쓰기 거부, 가져오기, 수락.
// 실제 git 저장소(임시)와 가짜 에이전트로 돌린다. 중단 시험은 실제 자식 프로세스(가짜 claude 실행 파일, sh 관문 명령)를 쓴다.
import assert from 'node:assert/strict';
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeCliAgent } from '../src/agent.js';
import * as git from '../src/git.js';
import { Runner } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { BOUNDARY_SKIP, PS_SKIP, TEST_SANDBOX } from './support/boundary.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatesDir = path.join(root, 'templates', 'docs');
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const sh = (cwd, c) => execSync(c, { cwd, encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/**
 * 시험 정리: 이 시험이 띄운(기록한) pid만 종료한다. 같은 호스트의 다른 작업을 건드리지 않도록 이름·명령 패턴으로는 찾지 않는다.
 * pids: () => 숫자 배열 (시험이 끝날 때 읽는다)
 */
function reapOwn(tc, pids) {
  tc.after(() => {
    for (const pid of pids() || []) {
      if (Number.isInteger(pid) && pid > 1 && alive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
  });
}
async function until(fn, ms = 5000, what = '조건') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(20);
  }
  throw new Error(`${what}이 ${ms}ms 안에 참이 되지 않음`);
}

function makeRepo(files) {
  const dir = tmp('todo-m2-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return dir;
}

/** 단계별 응답을 순서대로. 응답이 함수면 (call) => output (Promise면 기다림, 예외면 실패). call.cwd = 에이전트 작업 폴더 */
class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id, cwd: call.cwd, protect: call.protect });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = await (typeof next === 'function' ? next(call) : next);
    return { ok: true, output, sessionId: `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}

/** 어떤 단계는 실제 프로세스(가짜 claude)로, 나머지는 가짜 에이전트로 */
const route = (fake, cli, stages) => ({ run: (call) => (stages.includes(call.stage) ? cli.run(call) : fake.run(call)) });

function setup(files, script, config = {}, { agent: wrap, data } = {}) {
  const repo = makeRepo(files);
  const dataDir = data || tmp('todo-m2-data-');
  const store = new Store(dataDir);
  const fake = new FakeAgent(script);
  const runner = new Runner({ store, agent: wrap ? wrap(fake) : fake, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: '덧셈 함수 add를 만든다', config });
  return { repo, dataDir, store, fake, runner, t, ws: t.workspace.path };
}

const write = (dir, f, c) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), c);
};
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const intentOut = () => ({ restatement: '덧셈', reqs: [{ id: 'REQ-1', text: 'add(a,b)는 a+b를 돌려준다' }], assumptions: [], questions: [] });
const item = (over = {}) => ({
  id: 'T1',
  title: '항목',
  kind: 'chore',
  reqs: ['REQ-1'],
  acceptance: '-',
  verify: 'true',
  tests: [],
  testFiles: [],
  allowProtected: [],
  ...over,
});
const done = (over = {}) => ({ summary: '구현함', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '', ...over });
const impl = (fn, over) => (call) => {
  fn(call.cwd, call);
  return done(over);
};
const plan = (items) => ({ items, notes: '' });

async function toRunning(runner, t) {
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', JSON.stringify(t.pendingPlan?.errors || t.events.slice(-3)));
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  return runner.kick(t.id);
}

/** 원본 저장소의 git 상태 (작업 트리 내용 포함) */
const originState = (repo) => ({
  head: sh(repo, 'git rev-parse HEAD'),
  branch: sh(repo, 'git symbolic-ref -q HEAD || true'),
  index: sh(repo, 'git ls-files -s'),
  status: sh(repo, 'git status --porcelain --untracked-files=all'),
  refs: sh(repo, 'git for-each-ref --format="%(refname) %(objectname)"'),
});

/** 세 항목 T1·T2·T3 (각각 a.js·b.js·c.js를 만든다) */
const threeItems = () => [item({ id: 'T1' }), item({ id: 'T2' }), item({ id: 'T3' })];
const threeImpls = () => [impl((d) => write(d, 'a.js', 'a\n')), impl((d) => write(d, 'b.js', 'b\n')), impl((d) => write(d, 'c.js', 'c\n'))];

// ───────────── 1. 격리 공간 ─────────────

test('M2-1: 작업을 시작하면 원본 밖에 격리 공간을 만들고, 에이전트·관문은 거기서 돈다. 원본의 작업 트리·index·HEAD·브랜치는 그대로다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n', 'keep.txt': 'k\n' });
  // 커밋하지 않은 변경·스테이징·추적 안 된 파일이 있는 원본
  write(repo, 'keep.txt', 'k2\n');
  write(repo, 'staged.txt', 's\n');
  sh(repo, 'git add staged.txt');
  write(repo, 'note.txt', 'n\n');
  const before = originState(repo);
  const store = new Store(tmp('todo-m2-data-'));
  const fake = new FakeAgent({
    intent: [intentOut()],
    plan: [plan([item({ verify: 'test -f add.js && test "$(cat keep.txt)" = k2', title: 'add' })])],
    implement: [impl((d) => write(d, 'add.js', 'add\n'))],
  });
  const runner = new Runner({ store, agent: fake, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'x', config: { testAll: 'test -f add.js && test -f note.txt' } });
  const ws = t.workspace.path;
  assert.ok(fs.existsSync(ws), '격리 공간 폴더가 있음');
  assert.ok(!ws.startsWith(`${repo}${path.sep}`) && ws !== repo, '격리 공간은 원본 밖');
  assert.equal(read(ws, 'keep.txt'), 'k2\n', '원본의 커밋 안 한 변경을 가져옴');
  assert.equal(read(ws, 'staged.txt'), 's\n');
  assert.equal(read(ws, 'note.txt'), 'n\n', '추적 안 된 파일도');
  assert.equal(sh(ws, 'git remote').trim(), '', '격리 공간에는 원본으로 가는 원격이 없음');
  assert.equal(t.origin.tree, git.snapshot(repo), '시작 때 원본 작업 트리 상태를 기록');

  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  assert.ok(fake.calls.every((c) => c.cwd === ws), '모든 에이전트 호출이 격리 공간에서');
  assert.equal(read(ws, 'add.js'), 'add\n');
  assert.ok(!fs.existsSync(path.join(repo, 'add.js')), '원본에는 쓰지 않음');
  assert.deepEqual(originState(repo), before, '원본의 작업 트리·index·HEAD·브랜치·ref가 그대로');
  assert.ok(t.events.some((e) => e.type === 'gate' && e.stage === 'verify' && e.status === 'ok'), '관문 명령이 격리 공간에서 통과');

  // 정리: 끝난 작업만, 사용자 동작으로
  assert.throws(() => runner.act(t.id, 'cleanup'), /끝난 작업/);
  runner.act(t.id, 'accept');
  runner.act(t.id, 'cleanup');
  assert.ok(!fs.existsSync(ws), '격리 공간을 지움');
  assert.ok(t.workspace.removedAt);
  assert.ok(fs.existsSync(runner.patchFile(t, 'checkpoint', 1)), '검증본 패치 파일은 남음');
  assert.deepEqual(originState(repo), before);
});

test('M2-1: 앱 data가 원본 저장소 안이면 격리 공간은 시스템 임시 폴더 아래에 만들고 data 폴더는 원본 상태 비교에서 뺀다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const store = new Store(path.join(repo, 'data'));
  const runner = new Runner({ store, agent: new FakeAgent({ intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] }), templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: 'x' });
  assert.ok(!t.workspace.path.startsWith(repo), t.workspace.path);
  assert.ok(!fs.existsSync(path.join(t.workspace.path, 'data')), 'data 폴더는 격리 공간에 복사하지 않음');
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-3), null, 1));
});

// ───────────── 2. 항목별 검증본 ─────────────

test('M2-2: 항목이 통과할 때마다 격리 공간 상태를 앱 전용 ref의 커밋으로 저장하고, 변경 목록·diff·패치로 열 수 있다', async () => {
  const { runner, t, repo, ws, store } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan(threeItems())], implement: threeImpls() });
  const refsBefore = sh(repo, 'git for-each-ref');
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review');
  assert.equal(t.checkpoints.length, 3);
  assert.deepEqual(
    t.checkpoints.map((c) => [c.n, c.item]),
    [
      [1, 'T1'],
      [2, 'T2'],
      [3, 'T3'],
    ],
  );
  for (const c of t.checkpoints) {
    assert.match(c.ref, /^refs\/logpose\/checkpoints\/\d{4}-T\d$/);
    assert.equal(sh(ws, `git rev-parse ${c.ref}^{tree}`).trim(), c.tree, '앱 전용 ref가 검증본 tree를 가리킴');
  }
  assert.equal(sh(ws, 'git for-each-ref refs/heads').trim(), '', '격리 공간에도 브랜치를 만들지 않음 (HEAD 분리)');
  assert.equal(sh(repo, 'git for-each-ref'), refsBefore, '원본의 브랜치·ref는 그대로');
  assert.deepEqual(t.checkpoints[1].files, [{ status: 'A', path: 'b.js' }], '항목별 변경 목록 (직전 검증본 대비)');
  assert.deepEqual(
    t.checkpoints[1].filesAll.map((f) => f.path),
    ['a.js', 'b.js'],
    '시작 대비 누적 변경 목록',
  );
  const v = runner.view(t.id, 'checkpoint', 2, 'item');
  assert.match(v.diff, /diff --git a\/b\.js b\/b\.js/);
  assert.doesNotMatch(v.diff, /a\.js/);
  const all = runner.view(t.id, 'checkpoint', 2);
  assert.match(all.diff, /a\.js/);
  assert.match(all.diff, /b\.js/);

  // HTTP API
  const server = createServer({ store, runner, uiDir: path.join(root, 'ui'), templatesDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const get = (p) =>
    new Promise((resolve, reject) =>
      http.get({ host: '127.0.0.1', port, path: p }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], disp: res.headers['content-disposition'], body: b }));
      }).on('error', reject),
    );
  try {
    const j = await get(`/api/tasks/${t.id}/checkpoints/2?scope=item`);
    assert.equal(j.status, 200);
    const body = JSON.parse(j.body);
    assert.deepEqual(body.files, [{ status: 'A', path: 'b.js' }]);
    assert.match(body.diff, /b\.js/);
    const p = await get(`/api/tasks/${t.id}/checkpoints/3/patch`);
    assert.equal(p.status, 200);
    assert.match(p.disp, /attachment; filename=".*0003-T3\.patch"/);
    assert.match(p.body, /diff --git a\/c\.js/);
    assert.equal((await get(`/api/tasks/${t.id}/checkpoints/9`)).status, 404);
    const d = JSON.parse((await get(`/api/tasks/${t.id}`)).body);
    assert.equal(d.checkpoints.length, 3, '상세에 검증본 목록');
  } finally {
    server.close();
  }
});

// ───────────── 3. 미완료 패치 ─────────────

test('M2-3: 막힘·실패 누적으로 끝난 항목의 미완료 변경은 마지막 검증본 대비 패치로 따로 보관한다', async () => {
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1' }), item({ id: 'T2', verify: 'false' })])],
      implement: [impl((d) => write(d, 'a.js', 'a\n')), impl((d) => write(d, 'b.js', 'half\n'), { blocked: true, blockedReason: '요구가 모순' }), impl((d) => write(d, 'b.js', 'more\n'))],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked');
  assert.equal(t.checkpoints.length, 1);
  assert.equal(t.partials.length, 1);
  const p = t.partials[0];
  assert.equal(p.item, 'T2');
  assert.equal(p.reason, 'blocked');
  assert.equal(p.base, 1, '마지막 검증본(1) 대비');
  assert.deepEqual(p.files, [{ status: 'A', path: 'b.js' }]);
  const patch = fs.readFileSync(runner.patchFile(t, 'partial', 1), 'utf8');
  assert.match(patch, /\+half/);
  assert.doesNotMatch(patch, /a\.js/, '통과한 항목의 변경은 들어가지 않음');
  assert.match(runner.view(t.id, 'partial', 1).diff, /\+half/);

  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  // T2 검증 실패 1회 = maxFailures → 재계획: 그때까지의 미완료 변경을 다시 보관 (재계획 응답이 없어 그 뒤 막힘)
  assert.ok(t.events.some((e) => e.stage === 'replan' && /재계획: T2/.test(e.summary)));
  assert.equal(t.partials.length, 2);
  assert.equal(t.partials[1].reason, 'replan');
  assert.match(fs.readFileSync(runner.patchFile(t, 'partial', 2), 'utf8'), /\+more/);
});

// ───────────── 4. 중단: 자식 프로세스 그룹 종료 뒤 잠금 해제 ─────────────

/** 실제 자식 프로세스로 도는 가짜 claude: 손자 sleep을 띄우고 pid를 남긴 채 기다린다. SIGTERM을 받으면 0.3초 뒤 끝난다. */
function sleeperClaude() {
  const dir = tmp('todo-m2-claude-');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs'); const path = require('path'); const { spawn } = require('child_process');
const dir = path.dirname(process.argv[1]);
const kid = spawn('sleep', ['300'], { stdio: 'ignore' });
fs.writeFileSync(path.join(dir, 'pids.json'), JSON.stringify({ leader: process.pid, kid: kid.pid }));
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));
process.stdin.resume();
setInterval(() => {}, 1000);
`,
  );
  fs.chmodSync(bin, 0o755);
  return { dir, bin, pids: () => (fs.existsSync(path.join(dir, 'pids.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'pids.json'), 'utf8')) : null) };
}

/** 중단 순서 확인: 중단 직후에는 잠금 유지(aborting·활성·같은 저장소 새 작업 거부), 자식이 모두 끝난 뒤 aborted·잠금 해제 */
async function abortAndCheck(runner, t, repo, pids) {
  runner.act(t.id, 'abort');
  assert.equal(t.phase, 'aborting', '자식이 끝나기 전에는 중단 중');
  await sleep(100);
  assert.ok(pids.every(alive) || pids.some(alive), '아직 종료 중인 자식이 있음 (TERM 뒤 0.3초 지연)');
  assert.equal(runner.isActive(t.id), true, '자식이 남아 있는 동안 잠금 유지');
  assert.throws(() => runner.create({ repo, request: 'y' }), /끝나지 않은 작업/, '같은 저장소의 새 작업도 거부');
  await runner.settled(t.id);
  for (const pid of pids) assert.equal(alive(pid), false, `자식 ${pid}가 종료됨`);
  assert.equal(t.phase, 'aborted');
  assert.equal(runner.isActive(t.id), false, '잠금 해제');
  assert.deepEqual(t.procs, [], '남은 자식 기록 없음');
  const evs = t.events.map((e) => e.summary).join('\n');
  assert.match(evs, /자식 프로세스 종료 확인 → 잠금 해제/);
  assert.doesNotThrow(() => runner.create({ repo, request: 'y' }), '잠금이 풀리면 새 작업 가능');
}

test('M2-4: 구현 단계 중단 — 에이전트 프로세스 그룹(손자 포함)을 종료하고 모두 끝난 뒤 잠금을 푼다', async (tc) => {
  const c = sleeperClaude();
  reapOwn(tc, () => Object.values(c.pids() || {}));
  const { runner, t, repo, ws } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [plan([item()])] },
    {},
    { agent: (fake) => route(fake, new ClaudeCliAgent({ bin: c.bin }), ['implement']) },
  );
  const running = toRunning(runner, t);
  await until(() => c.pids(), 5000, '가짜 claude 시작');
  write(ws, 'half.js', 'half\n'); // 에이전트가 쓰다 만 변경
  const { leader, kid } = c.pids();
  await abortAndCheck(runner, t, repo, [leader, kid]);
  await running;
  assert.equal(t.items[0].failures, 0, '중단으로 끝난 호출은 실패로 세지 않음');
  assert.equal(t.partials.length, 1, '중단된 항목의 미완료 패치');
  assert.equal(t.partials[0].reason, 'abort');
  assert.match(fs.readFileSync(runner.patchFile(t, 'partial', 1), 'utf8'), /\+half/);
});

test('M2-4: 검사(관문) 단계 중단 — 관문 명령의 프로세스 그룹(백그라운드 손자 포함)을 종료하고 모두 끝난 뒤 잠금을 푼다', async (tc) => {
  const pidDir = tmp('todo-m2-gate-');
  reapOwn(tc, () => ['sh.pid', 'bg.pid'].map((f) => (fs.existsSync(path.join(pidDir, f)) ? Number(fs.readFileSync(path.join(pidDir, f), 'utf8')) : 0)));
  const verify = `trap 'sleep 0.3; exit 0' TERM; echo $$ > ${pidDir}/sh.pid; sleep 300 & echo $! > ${pidDir}/bg.pid; wait`;
  const { runner, t, repo } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item({ verify })])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] });
  const running = toRunning(runner, t);
  const pid = (f) => Number(fs.readFileSync(path.join(pidDir, f), 'utf8'));
  await until(() => fs.existsSync(path.join(pidDir, 'bg.pid')) && fs.readFileSync(path.join(pidDir, 'bg.pid'), 'utf8').trim(), 5000, '관문 명령 시작');
  await abortAndCheck(runner, t, repo, [pid('sh.pid'), pid('bg.pid')]);
  await running;
  assert.equal(t.items[0].failures, 0, '중단으로 끝난 관문은 실패로 세지 않음');
  assert.ok(!t.events.some((e) => e.type === 'fail'), '실패 이벤트 없음');
  assert.ok(t.events.some((e) => e.type === 'late' && e.stage === 'verify'), '중단 뒤 도착한 관문 결과는 늦은 응답으로 기록');
});

test('M2-4: 문서 단계 중단 — 문서 에이전트 프로세스 그룹을 종료하고 모두 끝난 뒤 잠금을 푼다', async (tc) => {
  const c = sleeperClaude();
  reapOwn(tc, () => Object.values(c.pids() || {}));
  const { runner, t, repo } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] },
    { docTemplate: 'tech-note.md', docOutput: 'docs/note.md' },
    { agent: (fake) => route(fake, new ClaudeCliAgent({ bin: c.bin }), ['docs']) },
  );
  const running = toRunning(runner, t);
  await until(() => c.pids(), 5000, '문서 에이전트 시작');
  assert.equal(t.phase, 'docs');
  const { leader, kid } = c.pids();
  await abortAndCheck(runner, t, repo, [leader, kid]);
  await running;
});

test('M2-4: 진행 중인 호출이 없으면 중단은 즉시 끝나고, 앱이 죽어 남은 자식 프로세스 그룹은 재시작 때 종료한다', { skip: PS_SKIP }, async (tc) => {
  const { runner, t, dataDir } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await runner.kick(t.id);
  assert.equal(t.phase, 'intent_review');
  // 앱이 죽기 전에 띄운 관문 명령이 남아 있는 상황
  const orphan = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  orphan.unref();
  reapOwn(tc, () => [orphan.pid]);
  t.procs = [{ pgid: orphan.pid, kind: 'gate', match: 'sleep', at: new Date().toISOString() }];
  runner.save(t);
  const store2 = new Store(dataDir);
  const runner2 = new Runner({ store: store2, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  runner2.resumeAll();
  await until(() => !alive(orphan.pid), 5000, '남은 자식 종료');
  assert.deepEqual(store2.get(t.id).procs, []);
  assert.match(store2.get(t.id).events.map((e) => e.summary).join('\n'), /이전 실행이 남긴 자식 프로세스 1개 종료/);
  runner2.act(t.id, 'abort');
  assert.equal(store2.get(t.id).phase, 'aborted', '진행 중인 호출이 없으면 바로 끝남');
});

// ───────────── 5. 늦은 응답 ─────────────

test('M2-5: 중단 뒤 도착한 이전 시도의 에이전트 응답은 상태를 덮지 않고 기록만 남는다', async () => {
  const { runner, t, store } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item()])],
      // 중단 신호를 무시하고 0.2초 뒤 성공으로 돌아오는 응답
      implement: [(call) => sleep(200).then(() => (write(call.cwd, 'late.js', 'late\n'), done({ summary: '늦은 성공' })))],
    },
  );
  const running = toRunning(runner, t);
  await until(() => t.current?.stage === 'implement', 5000, '구현 호출 시작');
  const callId = t.current.call;
  assert.match(callId, new RegExp(`^${t.id}:\\d+\\.\\d+$`), '호출마다 시도 식별자');
  runner.act(t.id, 'abort');
  await runner.settled(t.id);
  await running;
  assert.equal(t.phase, 'aborted');
  const it = t.items[0];
  assert.equal(it.marks.implement, undefined, '늦은 성공이 구현 완료로 기록되지 않음');
  assert.equal(it.stage, 'implement');
  assert.equal(it.sessionId, null, '늦은 응답의 세션을 쓰지 않음');
  assert.equal(it.lastSummary, '');
  const late = t.events.filter((e) => e.type === 'late');
  assert.equal(late.length, 1);
  assert.equal(late[0].call, callId);
  assert.match(late[0].summary, /늦게 도착 — 상태에 반영하지 않음/);
  const rec = store.readLate(t.id);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].call, callId);
  assert.equal(rec[0].ok, true);
});

test('M2-5·6: 앱 재시작·재계획 뒤 도착한 이전 프로세스의 응답은 새 상태를 덮지 않는다 (기록만)', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const a = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item()])],
      implement: [(call) => gate.then(() => (write(call.cwd, 'old.js', 'old\n'), done({ summary: '이전 프로세스의 응답' })))],
    },
  );
  const oldRun = toRunning(a.runner, a.t);
  await until(() => a.t.current?.stage === 'implement', 5000, '구현 호출 시작');

  // 앱 재시작: 같은 data로 새 저장소·실행기. 새 실행기는 재계획을 거쳐 끝까지 간다.
  const store2 = new Store(a.dataDir);
  const fake2 = new FakeAgent({
    implement: [() => done({ needsReplan: true, replanReason: '나눠야 함' }), impl((d) => write(d, 'new.js', 'new\n'))],
    replan: [{ reason: '다시', items: [item({ title: '새 계획' })], notes: '' }],
  });
  const runner2 = new Runner({ store: store2, agent: fake2, templatesDir, sandbox: TEST_SANDBOX });
  runner2.resumeAll();
  const t2 = store2.get(a.t.id);
  await runner2.settled(t2.id);
  assert.equal(t2.phase, 'plan_review');
  runner2.act(t2.id, 'plan-approve', { plan: t2.pendingPlan.id });
  await runner2.settled(t2.id);
  assert.equal(t2.phase, 'accept_review', JSON.stringify(t2.events.slice(-3), null, 1));
  assert.ok(t2.attempt > a.t.attempt, '재시작·재계획마다 시도 번호가 오름');

  release();
  await oldRun;
  const t3 = new Store(a.dataDir).get(a.t.id);
  assert.equal(t3.phase, 'accept_review', '이전 프로세스의 응답이 저장된 상태를 덮지 않음');
  assert.equal(t3.items[0].lastSummary, '구현함');
  assert.equal(t3.checkpoints.length, 1);
  const rec = store2.readLate(a.t.id);
  assert.equal(rec.length, 1, '늦은 응답은 기록으로 남음');
  assert.equal(rec[0].stage, 'implement');
  assert.equal(rec[0].attempt, a.t.attempt);
  assert.ok(rec[0].current > rec[0].attempt);
});

// ───────────── 6. 재시작 복구 ─────────────

test('M2-6: 세 번째 항목 통과 뒤 네 번째 항목 진행 중에 중단하고 앱을 재시작해도 세 검증본과 네 번째 항목의 미완료 패치가 남고 각각 복구된다', async () => {
  const four = [...threeItems(), item({ id: 'T4' })];
  const a = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan(four)],
      implement: [
        ...threeImpls(),
        (call) => {
          write(call.cwd, 'd.js', 'half\n');
          write(call.cwd, 'a.js', 'a-edited\n');
          return new Promise((_, rej) => call.signal.addEventListener('abort', () => rej(new Error('중단됨'))));
        },
      ],
    },
  );
  const running = toRunning(a.runner, a.t);
  await until(() => a.t.current?.item === 'T4', 5000, 'T4 구현 시작');
  a.runner.act(a.t.id, 'abort');
  await a.runner.settled(a.t.id);
  await running;

  // 재시작
  const store2 = new Store(a.dataDir);
  const runner2 = new Runner({ store: store2, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  runner2.resumeAll();
  const t = store2.get(a.t.id);
  assert.equal(t.phase, 'aborted');
  assert.deepEqual(
    t.checkpoints.map((c) => c.item),
    ['T1', 'T2', 'T3'],
  );
  assert.equal(t.partials.length, 1);
  assert.equal(t.partials[0].item, 'T4');
  assert.equal(t.partials[0].base, 3);

  // 각 검증본 복구: 시작 상태의 새 사본에 누적 패치를 적용하면 그 검증본 상태가 된다
  const expect = [{ 'a.js': 'a\n' }, { 'a.js': 'a\n', 'b.js': 'b\n' }, { 'a.js': 'a\n', 'b.js': 'b\n', 'c.js': 'c\n' }];
  const fresh = () => {
    const d = tmp('todo-m2-restore-');
    sh(d, `git clone -q ${a.repo} .`);
    return d;
  };
  for (const [k, files] of expect.entries()) {
    const d = fresh();
    sh(d, `git apply ${runner2.patchFile(t, 'checkpoint', k + 1)}`);
    for (const [f, c] of Object.entries(files)) assert.equal(read(d, f), c, `검증본 ${k + 1}: ${f}`);
    assert.equal(git.snapshot(d), t.checkpoints[k].tree, `검증본 ${k + 1} 전체가 그대로 복구됨`);
  }
  // 미완료 패치 복구: 세 번째 검증본 위에 적용
  const d = fresh();
  sh(d, `git apply ${runner2.patchFile(t, 'checkpoint', 3)}`);
  sh(d, `git apply ${runner2.patchFile(t, 'partial', 1)}`);
  assert.equal(read(d, 'd.js'), 'half\n');
  assert.equal(read(d, 'a.js'), 'a-edited\n');
  assert.equal(git.snapshot(d), t.partials[0].tree);

  // 재시작 뒤 가져오기: 마지막 검증본만 원본으로
  runner2.act(t.id, 'import', { checkpoint: 'last' });
  assert.equal(read(a.repo, 'c.js'), 'c\n');
  assert.equal(read(a.repo, 'a.js'), 'a\n', '미완료 변경은 가져오지 않음');
  assert.ok(!fs.existsSync(path.join(a.repo, 'd.js')));
});

// ───────────── 7. 쓰기 거부 ─────────────

test('M2-7: claude 백엔드는 원본 저장소·앱 상태·승인 기록 경로 쓰기를 실행 단계에서 거부하는 규칙을 넘긴다', async () => {
  const dir = tmp('todo-m2-argv-');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs'); const path = require('path');
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(path.dirname(process.argv[1]), 'argv.json'), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
  console.log(JSON.stringify({ is_error: false, subtype: 'success', structured_output: { summary: 's', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '' }, session_id: 's', total_cost_usd: 0 }));
});
`,
  );
  fs.chmodSync(bin, 0o755);
  const { runner, t, repo, dataDir, ws } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [plan([item()])] },
    {},
    { agent: (fake) => route(fake, new ClaudeCliAgent({ bin }), ['implement']) },
  );
  await toRunning(runner, t);
  const { argv, cwd } = JSON.parse(fs.readFileSync(path.join(dir, 'argv.json'), 'utf8'));
  assert.equal(fs.realpathSync(cwd), fs.realpathSync(ws), '격리 공간에서 실행');
  const i = argv.indexOf('--disallowedTools');
  assert.ok(i >= 0);
  const deny = argv.slice(i + 1, argv.findIndex((a, k) => k > i && a.startsWith('--')));
  const tasks = path.join(fs.realpathSync(dataDir), 'tasks');
  for (const p of [repo, tasks]) {
    for (const tool of ['Edit', 'Write', 'NotebookEdit']) assert.ok(deny.includes(`${tool}(/${p}/**)`), `${tool} 거부: ${p} — ${deny.join(' ')}`);
    assert.ok(deny.includes(`Bash(*${p}*)`), `Bash 거부: ${p}`);
  }
  const approvals = path.join(tasks, t.id, 'approvals.jsonl');
  assert.ok(deny.includes(`Edit(/${approvals})`) && deny.includes(`Write(/${approvals})`), '승인 기록 경로 거부');
  assert.ok(deny.includes(`Edit(/${path.join(fs.realpathSync(dataDir), 'repos.json')})`), '앱 설정 거부');
  assert.ok(deny.includes('Bash(git push *)'), '기존 git 거부 규칙 유지');
  assert.ok(!deny.some((r) => r.includes(ws)), '격리 공간 자체는 거부하지 않음');
});

test('M2-7: 에이전트가 원본 저장소에 쓰면 호출 뒤 검출해 작업을 막고 사유를 보인다', async () => {
  const { runner, t, repo } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [plan([item()])], implement: [impl((d, call) => (write(d, 'a.js', 'a\n'), write(call.task.repo, 'README.md', 'hacked\n')))] },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockKind, 'tamper');
  assert.match(t.blockReason, /원본 저장소가 바뀜/);
  assert.match(t.blockReason, /README\.md/);
  assert.equal(t.items[0].marks.implement, undefined, '검출된 호출의 결과로 진행하지 않음');
  assert.equal(read(repo, 'README.md'), 'hacked\n', '원본은 앱이 건드리지 않음 (사용자 판단)');
});

test('M2-7: 에이전트가 앱 상태(작업 기록·승인 기록)를 고치면 호출 뒤 검출해 막고, 작업 기록은 앱의 상태로 되돌린다', async () => {
  const { runner, t, dataDir } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item()])],
      implement: [
        impl((d, call) => {
          const f = path.join(dataDir, 'tasks', `${call.task.id}.json`);
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          j.phase = 'done';
          fs.writeFileSync(f, JSON.stringify(j));
          fs.appendFileSync(path.join(dataDir, 'tasks', call.task.id, 'approvals.jsonl'), '{"action":"plan-approve","forged":true}\n');
        }),
      ],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockKind, 'tamper');
  assert.match(t.blockReason, /앱 상태가 바뀜/);
  assert.match(t.blockReason, new RegExp(`${t.id}\\.json`));
  assert.match(t.blockReason, /approvals\.jsonl/);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks', `${t.id}.json`), 'utf8'));
  assert.equal(disk.phase, 'blocked', '작업 기록은 앱의 상태로 다시 씀');
});

test('M2-7: 관문 명령 도중 원본 저장소가 바뀌면(경계 밖 쓰기 모의) 호출 뒤 검출해 막는다 — 실제 쓰기 거부는 수정1-5 경계 시험', async () => {
  // 실행 경계가 관문의 원본 쓰기를 막으므로, 사후 검출은 시험이 관문 도중 원본을 직접 바꿔 확인한다
  const { runner, t, repo } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item({ verify: 'sleep 0.5' })])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] });
  const running = toRunning(runner, t);
  await until(() => (t.procs || []).some((p) => p.kind === 'gate'), 5000, '관문 시작');
  write(repo, 'README.md', 'hacked\n');
  await running;
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockKind, 'tamper');
  assert.match(t.blockReason, /검증 명령 뒤 원본 저장소가 바뀜/);
});

// ───────────── 8. 가져오기 ─────────────

async function finished(files = { 'README.md': 'x\n', 'lib.js': 'one\n' }) {
  const s = setup(files, {
    intent: [intentOut()],
    plan: [plan([item({ id: 'T1' }), item({ id: 'T2' })])],
    implement: [impl((d) => (write(d, 'lib.js', 'two\n'), write(d, 'bin.dat', Buffer.from([0, 1, 2, 255])))), impl((d) => (write(d, 'new.js', 'new\n'), fs.rmSync(path.join(d, 'README.md'))))],
  });
  await toRunning(s.runner, s.t);
  assert.equal(s.t.phase, 'accept_review');
  return s;
}

test('M2-8: 가져오기는 통과한 변경만 원본 작업 트리에 적용하고 index·HEAD·브랜치는 바꾸지 않는다', async () => {
  const { runner, t, repo, ws } = await finished();
  const before = originState(repo);
  // 검증본 1만 선택
  runner.act(t.id, 'import', { checkpoint: 1 });
  assert.equal(read(repo, 'lib.js'), 'two\n');
  assert.deepEqual([...fs.readFileSync(path.join(repo, 'bin.dat'))], [0, 1, 2, 255], '바이너리 파일');
  assert.ok(!fs.existsSync(path.join(repo, 'new.js')), '선택하지 않은 검증본의 변경은 없음');
  const after = originState(repo);
  assert.equal(after.head, before.head);
  assert.equal(after.branch, before.branch);
  assert.equal(after.index, before.index, 'index 그대로');
  assert.equal(after.refs, before.refs);
  assert.equal(t.imports.length, 1);
  assert.equal(t.imports[0].checkpoint, 1);
  // 이어서 마지막 검증본
  runner.act(t.id, 'import', { checkpoint: 'last' });
  assert.equal(read(repo, 'new.js'), 'new\n');
  assert.ok(!fs.existsSync(path.join(repo, 'README.md')), '삭제도 적용');
  assert.equal(git.snapshot(repo), t.checkpoints[1].tree, '원본 작업 트리 = 마지막 검증본');
  assert.equal(originState(repo).index, before.index);
  assert.ok(fs.existsSync(ws), '격리 공간은 그대로 (정리는 따로)');
  const approvals = runner.store.approvals(t.id).map((a) => a.action);
  assert.deepEqual(approvals.filter((a) => a === 'import'), ['import', 'import'], '승인 기록에 남음');
});

test('M2-8: 원본의 작업 트리·index·HEAD·브랜치가 시작 때와 다르면 적용 전에 멈추고 원본 전체를 그대로 둔다', async () => {
  const cases = [
    ['작업 트리', (r) => write(r, 'lib.js', 'mine\n'), /작업 트리가 바뀜.*lib\.js/s],
    ['추적 안 된 새 파일', (r) => write(r, 'other.txt', 'o\n'), /작업 트리가 바뀜.*other\.txt/s],
    ['index', (r) => (write(r, 'lib.js', 'staged\n'), sh(r, 'git add lib.js'), write(r, 'lib.js', 'one\n')), /index가 바뀜/],
    ['HEAD', (r) => sh(r, 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x'), /HEAD가 바뀜/],
    ['브랜치', (r) => sh(r, 'git checkout -q -b other'), /브랜치가 바뀜/],
  ];
  for (const [name, change, why] of cases) {
    const { runner, t, repo } = await finished();
    change(repo);
    const before = originState(repo);
    const files = fs.readdirSync(repo).sort().map((f) => [f, fs.statSync(path.join(repo, f)).isFile() ? read(repo, f) : '']);
    assert.throws(() => runner.act(t.id, 'import', { checkpoint: 'last' }), why, name);
    assert.deepEqual(originState(repo), before, `${name}: 원본 git 상태 그대로`);
    assert.deepEqual(fs.readdirSync(repo).sort().map((f) => [f, fs.statSync(path.join(repo, f)).isFile() ? read(repo, f) : '']), files, `${name}: 파일 그대로`);
    assert.equal(t.imports.length, 0);
  }
});

test('M2-8: 패치가 깨끗이 적용되지 않으면(무시 파일과 충돌) 적용 전에 멈추고 일부만 적용하지 않는다', async () => {
  const { runner, t, repo } = await finished();
  // 시작 뒤 원본에만 생긴 무시 파일(.git/info/exclude): 작업 트리 비교에는 안 보이지만 패치가 만들 파일과 겹친다
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'new.js\n');
  write(repo, 'new.js', 'my local file\n');
  assert.throws(() => runner.act(t.id, 'import', { checkpoint: 'last' }), /패치를 깨끗이 적용할 수 없음/);
  assert.equal(read(repo, 'new.js'), 'my local file\n');
  assert.equal(read(repo, 'lib.js'), 'one\n', '다른 파일도 적용하지 않음 (부분 적용 없음)');
  assert.ok(fs.existsSync(path.join(repo, 'README.md')));
  assert.equal(t.imports.length, 0);
});

test('M2-8: 전용 브랜치 인계 — logpose/<작업> 브랜치에 항목별 커밋을 만들고 현재 브랜치·HEAD·index·작업 트리는 그대로 둔다', async () => {
  const { runner, t, repo } = await finished();
  const before = originState(repo);
  runner.act(t.id, 'import', { checkpoint: 'last', mode: 'branch' });
  const after = originState(repo);
  assert.equal(after.head, before.head);
  assert.equal(after.branch, before.branch);
  assert.equal(after.index, before.index);
  assert.equal(after.status, before.status, '작업 트리 그대로');
  const br = `logpose/${t.id}`;
  assert.equal(sh(repo, `git rev-parse ${br}^{tree}`).trim(), t.checkpoints[1].tree);
  assert.equal(sh(repo, `git log --format=%s ${br}`).trim().split('\n').length, 3, '항목별 커밋 2개 + 원래 HEAD');
  assert.equal(sh(repo, `git merge-base ${br} HEAD`).trim(), before.head.trim(), '원본 HEAD 위에 쌓임');
  assert.equal(t.imports[0].mode, 'branch');
  assert.equal(t.imports[0].branch, br);
  // 같은 이름의 브랜치가 이미 다른 내용이면 덮지 않는다
  const { runner: r2, t: t2, repo: repo2 } = await finished();
  sh(repo2, `git branch logpose/${t2.id}`);
  const tip = sh(repo2, `git rev-parse logpose/${t2.id}`);
  assert.throws(() => r2.act(t2.id, 'import', { checkpoint: 'last', mode: 'branch' }), /이미 있음/);
  assert.equal(sh(repo2, `git rev-parse logpose/${t2.id}`), tip);
});

test('M2-8: 가져온 뒤 정리를 고르면 격리 공간을 지운다 (끝난 작업). 진행 중이거나 정리된 뒤에는 가져오기를 거부한다', async () => {
  const { runner, t, repo, ws } = await finished();
  runner.act(t.id, 'accept');
  runner.act(t.id, 'import', { checkpoint: 'last', cleanup: true });
  assert.ok(!fs.existsSync(ws));
  assert.equal(read(repo, 'new.js'), 'new\n');
  assert.throws(() => runner.act(t.id, 'import', { checkpoint: 'last' }), /격리 공간을 정리함/);
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  assert.throws(() => s.runner.act(s.t.id, 'import', { checkpoint: 'last' }), /가져올 검증본이 없음/);
});

// ───────────── 9. 검증 제한 표시와 수락 ─────────────

test('M2-9: 마지막 항목 뒤 사용자 수락을 기다리고, accept·reject를 기록한다', async () => {
  const a = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] });
  await toRunning(a.runner, a.t);
  assert.equal(a.t.phase, 'accept_review');
  assert.match(a.t.events.at(-1).summary, /케이스 단위 실패→통과 확인은 아직 없음\(검증 제한\)/);
  assert.throws(() => a.runner.act(a.t.id, 'reject', {}), /사유/);
  a.runner.act(a.t.id, 'accept', { text: '좋음' });
  assert.equal(a.t.phase, 'done');
  assert.equal(a.t.acceptance.decision, 'accept');
  assert.equal(a.t.acceptance.limit, '케이스 단위 실패→통과 확인은 아직 없음(검증 제한)');
  assert.ok(a.runner.store.approvals(a.t.id).some((r) => r.action === 'accept' && r.text === '좋음'));

  const b = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] });
  await toRunning(b.runner, b.t);
  b.runner.act(b.t.id, 'reject', { text: '원하던 것이 아님' });
  assert.equal(b.t.phase, 'rejected');
  assert.equal(b.t.acceptance.decision, 'reject');
  assert.ok(b.runner.store.approvals(b.t.id).some((r) => r.action === 'reject' && r.text === '원하던 것이 아님'));
  assert.doesNotThrow(() => b.runner.create({ repo: b.repo, request: 'again' }), '반려도 끝난 작업');
  assert.throws(() => b.runner.act(b.t.id, 'accept'), /지금 단계/);
});

// ───────────── 단위: git·작업 공간 ─────────────

test('M2 단위: snapshot의 제외 경로는 tree에 넣지 않는다', () => {
  const repo = makeRepo({ 'a.txt': 'a\n' });
  write(repo, 'data/x.json', '{}');
  const all = git.snapshot(repo);
  const ex = git.snapshot(repo, { exclude: ['data'] });
  assert.notEqual(all, ex);
  assert.ok(git.hasFile(repo, all, 'data/x.json'));
  assert.ok(!git.hasFile(repo, ex, 'data/x.json'));
});

// ───────────── 수정 1차 (중재 1차) 회귀 ─────────────
// 모두 임시 저장소·임시 data에서 돈다. 프로세스는 이 시험이 띄운 pid/pgid만 종료한다.

const bytesOf = (dir, f) => [...fs.readFileSync(path.join(dir, f))];

async function httpGet(server, p) {
  const port = server.address().port;
  return new Promise((resolve, reject) =>
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
    }).on('error', reject),
  );
}
async function withServer(store, runner, fn) {
  const server = createServer({ store, runner, uiDir: path.join(root, 'ui'), templatesDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(server);
  } finally {
    server.close();
  }
}

test('수정1-1: 재계획으로 버린 항목의 미완료 변경은 미완료 패치에만 남고, 다음 검증본·가져오기에 들어가지 않는다', async () => {
  const { runner, t, repo, ws } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1' })])],
      implement: [
        impl((d) => write(d, 'unfinished.txt', 'half\n'), { needsReplan: true, replanReason: '나눠야 함' }),
        (call) => {
          assert.ok(!fs.existsSync(path.join(call.cwd, 'unfinished.txt')), '다음 항목이 시작될 때 격리 공간은 검증본(시작) 상태');
          write(call.cwd, 'accepted.txt', 'ok\n');
          return done();
        },
      ],
      replan: [{ reason: 'T1을 버리고 T2로', items: [item({ id: 'T2' })], notes: '' }],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review');
  assert.equal(t.partials.length, 1, '재계획 때 미완료 패치 보관');
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.settled(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-3), null, 1));
  assert.match(t.events.map((e) => e.summary).join('\n'), /재계획 승인 → 격리 공간을 작업 시작 상태로 되돌림 — 미완료 변경은 미완료 패치 1에만 남음/);
  assert.equal(t.checkpoints.length, 1);
  assert.deepEqual(t.checkpoints[0].filesAll, [{ status: 'A', path: 'accepted.txt' }], '검증본에 버린 변경 없음');
  assert.ok(!git.hasFile(ws, t.checkpoints[0].tree, 'unfinished.txt'));
  assert.deepEqual(t.partials[0].files, [{ status: 'A', path: 'unfinished.txt' }], '미완료 패치에는 남음');
  assert.match(fs.readFileSync(runner.patchFile(t, 'partial', 1), 'utf8'), /\+half/);
  assert.ok(!fs.existsSync(path.join(ws, 'unfinished.txt')));
  runner.act(t.id, 'import', { checkpoint: 'last' });
  assert.equal(read(repo, 'accepted.txt'), 'ok\n');
  assert.ok(!fs.existsSync(path.join(repo, 'unfinished.txt')), '가져오기에도 없음');
});

test('수정1-1: 같은 항목이 재계획 뒤 이어지면(M1a) 세션·시작 기준은 유지하고, 되돌린 사실을 다음 구현에 알리며, 앞서 통과한 검증본은 그대로다', async () => {
  const prompts = [];
  const { runner, t } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1' }), item({ id: 'T2', verify: 'test -f two.txt' })])],
      implement: [
        impl((d) => write(d, 'one.txt', '1\n')),
        impl((d) => write(d, 'two-half.txt', 'half\n')), // 검증 실패 → 실패 누적 재계획 (maxFailures 1)
        (call) => {
          prompts.push(call.prompt);
          assert.ok(!fs.existsSync(path.join(call.cwd, 'two-half.txt')), '버린 변경은 되돌려짐');
          assert.equal(read(call.cwd, 'one.txt'), '1\n', '통과한 항목의 결과는 그대로');
          write(call.cwd, 'two.txt', '2\n');
          return done();
        },
      ],
      replan: [{ reason: '검증 명령 유지', items: [item({ id: 'T2', verify: 'test -f two.txt' })], notes: '' }],
    },
    { maxFailures: 1 },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'plan_review');
  const t2 = t.items.find((i) => i.id === 'T2');
  const base = t2.baseTree;
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.settled(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  assert.equal(t.items.find((i) => i.id === 'T2').baseTree, base, 'M1a: 이어지는 항목의 시작 기준 유지');
  assert.match(prompts[0], /재계획 승인으로 이 항목의 이전 미완료 변경을 되돌렸다 \(미완료 패치 1에 보관\)/);
  assert.deepEqual(
    t.checkpoints.map((c) => [c.item, c.files.map((f) => f.path)]),
    [
      ['T1', ['one.txt']],
      ['T2', ['two.txt']],
    ],
  );
});

test('수정1-1: 요구 변경으로 재계획해도 진행 중이던 항목의 변경은 미완료 패치로 남기고 격리 공간을 되돌린다', async () => {
  let s;
  s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1' }), item({ id: 'T2' })])],
      implement: [
        impl((d) => write(d, 'one.txt', '1\n')),
        (call) => {
          write(call.cwd, 'mid.txt', 'mid\n');
          s.runner.act(s.t.id, 'req-change'); // 다음 단계 경계에서 요구 변경을 연다
          return done();
        },
        impl((d) => write(d, 'three.txt', '3\n')),
      ],
      replan: [{ reason: '요구 변경', items: [item({ id: 'T3' })], notes: '' }],
    },
  );
  const { runner, t, ws } = s;
  await toRunning(runner, t);
  assert.equal(t.phase, 'intent_review');
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.settled(t.id);
  assert.equal(t.phase, 'plan_review');
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await runner.settled(t.id);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-4), null, 1));
  assert.ok(t.partials.some((p) => p.item === 'T2' && p.files.some((f) => f.path === 'mid.txt')), 'T2의 중간 변경은 미완료 패치로');
  assert.ok(!git.hasFile(ws, t.checkpoints.at(-1).tree, 'mid.txt'), '마지막 검증본에 없음');
  assert.ok(git.hasFile(ws, t.checkpoints.at(-1).tree, 'one.txt'));
});

test('수정1-2: UTF-8이 아닌 파일의 바이트는 검증본·미완료 패치 내려받기와 가져오기에서 그대로다', async () => {
  const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" (latin-1)
  const { runner, t, repo, store } = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1' }), item({ id: 'T2' })])],
      implement: [impl((d) => write(d, 'legacy.txt', Buffer.from([0xe9, 0x0a]))), impl((d) => write(d, 'legacy2.txt', latin), { blocked: true, blockedReason: '멈춤' })],
    },
  );
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked');
  assert.equal(t.checkpoints.length, 1);
  assert.equal(t.partials.length, 1);
  const fresh = () => {
    const d = tmp('todo-m2-bytes-');
    sh(d, `git clone -q ${repo} .`);
    return d;
  };
  const apply = (d, buf) => execSync('git apply -', { cwd: d, input: buf });
  await withServer(store, runner, async (server) => {
    const cp = await httpGet(server, `/api/tasks/${t.id}/checkpoints/1/patch`);
    assert.equal(cp.status, 200);
    assert.doesNotMatch(cp.type, /charset/);
    const d = fresh();
    apply(d, cp.body);
    assert.deepEqual(bytesOf(d, 'legacy.txt'), [0xe9, 0x0a], '내려받은 검증본 패치로 복원한 바이트');
    const pa = await httpGet(server, `/api/tasks/${t.id}/partials/1/patch`);
    apply(d, pa.body);
    assert.deepEqual(bytesOf(d, 'legacy2.txt'), [...latin], '내려받은 미완료 패치로 복원한 바이트');
    assert.equal(git.snapshot(d), t.partials[0].tree);
  });
  runner.act(t.id, 'import', { checkpoint: 1 });
  assert.deepEqual(bytesOf(repo, 'legacy.txt'), [0xe9, 0x0a], '가져온 파일 바이트');
  assert.equal(t.imports[0].matches, true);
  assert.equal(git.snapshot(repo), t.checkpoints[0].tree);
});

test('수정1-2: 격리된 후보가 고른 검증본 tree와 다르면 원본에 적용하지 않고 가져오기를 기록하지 않는다', async () => {
  const { runner, t, repo } = await finished();
  const before = originState(repo);
  runner.candidateTree = (r, tree, patch) => ({ ok: true, tree: tree }); // 모의: 결과가 검증본과 다른 후보
  assert.throws(() => runner.act(t.id, 'import', { checkpoint: 'last' }), /적용 결과가 검증본 2과 다름.*적용하지 않음/);
  assert.deepEqual(originState(repo), before, '원본 그대로');
  assert.equal(read(repo, 'lib.js'), 'one\n');
  assert.equal(t.imports.length, 0);
});

test('수정1-3: 자식 그룹이 끝났는지 확인하지 못하면(모의) guard가 그 사실을 돌려준다', async (tc) => {
  const proc = await import('../src/proc.js');
  const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  reapOwn(tc, () => [child.pid]);
  const { kill, reapMs } = proc.sys;
  tc.after(() => Object.assign(proc.sys, { kill, reapMs }));
  // 이 시험의 그룹만: 실제 신호는 보내되 "그룹이 살아 있음"으로 답한다
  proc.sys.kill = (pid, sig) => {
    if (pid === -child.pid && sig === 0) return true;
    return kill(pid, sig);
  };
  proc.sys.reapMs = 200;
  const life = proc.guard(child, {});
  child.kill('SIGKILL');
  await new Promise((r) => child.on('exit', r));
  assert.equal(await life.finish(), false);
  assert.equal(life.reaped, false);
});

test('수정1-3: 중단 때 자식 종료를 확인하지 못하면(모의) 기록·잠금을 유지하고 사유를 보이며, 다시 중단하면 확인 뒤 마무리한다', async (tc) => {
  const proc = await import('../src/proc.js');
  const c = sleeperClaude();
  reapOwn(tc, () => Object.values(c.pids() || {}));
  const { kill, reapMs } = proc.sys;
  tc.after(() => Object.assign(proc.sys, { kill, reapMs }));
  const { runner, t, repo } = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [plan([item()])] },
    {},
    { agent: (fake) => route(fake, new ClaudeCliAgent({ bin: c.bin }), ['implement']) },
  );
  const running = toRunning(runner, t);
  await until(() => c.pids(), 5000, '가짜 claude 시작');
  const { leader, kid } = c.pids();
  // 기록된 그룹 번호 (macOS는 claude가 리더, Linux bwrap은 경계 프로세스가 리더라 claude pid와 다르다)
  await until(() => t.procs?.length, 5000, '그룹 기록');
  const pgid = t.procs[0].pgid;
  proc.sys.reapMs = 300;
  proc.sys.kill = (pid, sig) => {
    if (pid === -pgid && sig === 0) return true; // 이 시험의 그룹만 "계속 살아 있음"
    return kill(pid, sig);
  };
  runner.act(t.id, 'abort');
  await runner.settled(t.id);
  await running;
  assert.equal(alive(leader) || alive(kid), false, '실제 자식은 종료됨 (모의는 생존 확인만 속임)');
  assert.equal(t.phase, 'aborting', '종료를 확인하지 못하면 aborted로 바꾸지 않음');
  assert.deepEqual(
    t.procs.map((p) => p.pgid),
    [pgid],
    '그룹 기록 유지',
  );
  assert.match(t.abortWait.reason, /종료를 확인하지 못함/);
  assert.throws(() => runner.create({ repo, request: 'y' }), /끝나지 않은 작업/, '저장소 잠금 유지');
  // 확인이 가능해지면 다시 중단 → 확인 뒤 마무리
  proc.sys.kill = kill;
  runner.act(t.id, 'abort');
  await runner.settled(t.id);
  assert.equal(t.phase, 'aborted');
  assert.deepEqual(t.procs, []);
  assert.equal(t.abortWait, null);
  assert.doesNotThrow(() => runner.create({ repo, request: 'y' }));
});

test('수정1-3: 재시작 때 남은 그룹이 우리 것인지 확인할 수 없으면(ps 사용 불가, 모의) 신호를 보내지 않고 기록을 유지하며 막는다', { skip: PS_SKIP }, async (tc) => {
  const proc = await import('../src/proc.js');
  const { ps } = proc.sys;
  tc.after(() => Object.assign(proc.sys, { ps }));
  const { runner, t, dataDir } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await runner.settled(t.id);
  const orphan = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  orphan.unref();
  reapOwn(tc, () => [orphan.pid]);
  t.procs = [{ pgid: orphan.pid, kind: 'gate', match: 'sleep', at: new Date().toISOString() }];
  runner.save(t);
  proc.sys.ps = () => undefined;
  const store2 = new Store(dataDir);
  const runner2 = new Runner({ store: store2, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  runner2.resumeAll();
  await runner2.settled(t.id);
  const t2 = store2.get(t.id);
  assert.ok(alive(orphan.pid), '확인할 수 없는 그룹에는 신호를 보내지 않음');
  assert.equal(t2.procs.length, 1, '기록 유지');
  assert.equal(t2.phase, 'blocked');
  assert.equal(t2.blockKind, 'procs');
  assert.match(t2.blockReason, /우리 그룹인지 확인할 수 없어/);
  // ps를 쓸 수 있게 되면 다시 시도 → 확인·종료 뒤 이어감
  proc.sys.ps = ps;
  runner2.act(t.id, 'resume');
  await runner2.settled(t.id);
  await until(() => !alive(orphan.pid), 5000, '남은 그룹 종료');
  assert.deepEqual(t2.procs, []);
  assert.equal(t2.phase, 'intent_review');
});

test('수정1-3: 리더가 먼저 끝나 손자만 남은 그룹도 (격리 공간 안에서 도는 구성원이 있으면) 재시작 때 우리 그룹으로 보고 종료한다', { skip: PS_SKIP }, async (tc) => {
  const pidDir = tmp('todo-m2-orphan-');
  const { runner, t, dataDir, ws } = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await runner.settled(t.id);
  // 수정 2차: 리더 없는 그룹은 증거(격리 공간 안에서 도는 구성원)가 있어야 우리 그룹으로 본다 — 관문처럼 격리 공간에서 띄운다
  const sh0 = spawn('/bin/sh', ['-c', `sleep 300 & echo $! > ${pidDir}/bg.pid`], { cwd: ws, detached: true, stdio: 'ignore' });
  const pgid = sh0.pid;
  await new Promise((r) => sh0.on('exit', r));
  const bg = Number(fs.readFileSync(path.join(pidDir, 'bg.pid'), 'utf8'));
  reapOwn(tc, () => [bg]);
  assert.ok(alive(bg));
  t.procs = [{ pgid, kind: 'gate', match: '/bin/sh', at: new Date().toISOString() }];
  runner.save(t);
  const store2 = new Store(dataDir);
  const runner2 = new Runner({ store: store2, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  runner2.resumeAll();
  await runner2.settled(t.id);
  await until(() => !alive(bg), 5000, '리더 없는 그룹의 손자 종료');
  assert.deepEqual(store2.get(t.id).procs, []);
});

test('수정1-4: 에이전트가 시도 기록(lease)을 고쳐도 소유를 잃지 않고, 변조로 막고 되돌리며, 중단·재개가 된다', async () => {
  const forge = (dataDir, id) => {
    const f = path.join(dataDir, 'tasks', id, 'lease.json');
    const l = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(f, JSON.stringify({ ...l, attempt: l.attempt + 5, owner: 'someone-else', mac: 'x' }));
  };
  let s;
  s = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [plan([item()])], implement: [impl((d, call) => (write(d, 'a.js', 'a\n'), forge(s.dataDir, call.task.id)))] },
  );
  const { runner, t, dataDir } = s;
  await toRunning(runner, t);
  assert.equal(t.phase, 'blocked', JSON.stringify(t.events.slice(-3), null, 1));
  assert.equal(t.blockKind, 'tamper');
  assert.match(t.blockReason, /lease\.json/);
  assert.equal(runner.isActive(t.id), false);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks', t.id, 'lease.json'), 'utf8'));
  assert.equal(disk.attempt, t.attempt, '시도 기록은 앱 기록으로 되돌림');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'tasks', `${t.id}.json`), 'utf8')).phase, 'blocked', '막힘이 저장됨');
  // 중단 전에 다시 고쳐도 중단은 반쯤 바뀐 상태를 남기지 않는다
  forge(dataDir, t.id);
  runner.act(t.id, 'abort');
  assert.equal(t.phase, 'aborted');
  assert.ok(t.events.some((e) => /시도 기록\(lease\.json\)이 앱 밖에서 바뀜/.test(e.summary)), '변조로 남김');
});

test('수정1-4: 관문 도중 시도 기록이 앱 밖에서 바뀌면(경계 밖 쓰기 모의) 막고 되돌린다', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item({ verify: 'sleep 0.5' })])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] });
  const running = toRunning(s.runner, s.t);
  await until(() => (s.t.procs || []).some((p) => p.kind === 'gate'), 5000, '관문 시작');
  const f = path.join(s.dataDir, 'tasks', s.t.id, 'lease.json');
  fs.writeFileSync(f, JSON.stringify({ attempt: 99 }));
  await running;
  assert.equal(s.t.phase, 'blocked');
  assert.equal(s.t.blockKind, 'tamper');
  assert.match(s.t.blockReason, /검증 명령 뒤 앱 상태가 바뀜.*lease\.json/s);
  s.runner.act(s.t.id, 'resume');
  await s.runner.settled(s.t.id);
  assert.equal(s.t.phase, 'accept_review');
});

test('수정1-4: 재시작 뒤에도 검증본·미완료 패치·늦은 응답 기록의 변경을 검출하고, 손상된 패치는 검사 뒤에만 내보낸다', async () => {
  const s = setup(
    { 'README.md': 'x\n' },
    { intent: [intentOut()], plan: [plan([item({ id: 'T1' }), item({ id: 'T2' })])], implement: [impl((d) => write(d, 'a.js', 'a\n')), impl((d) => write(d, 'b.js', 'b\n'), { blocked: true, blockedReason: '멈춤' })] },
  );
  await toRunning(s.runner, s.t);
  s.store.appendLate(s.t.id, { stage: 'implement', attempt: 1, ok: true });
  const store2 = new Store(s.dataDir);
  const before = store2.fingerprint();
  const cpFile = s.runner.patchFile(s.t, 'checkpoint', 1);
  const paFile = s.runner.patchFile(s.t, 'partial', 1);
  fs.appendFileSync(cpFile, '+forged\n');
  fs.appendFileSync(paFile, '+forged\n');
  // 수정 2차: 늦은 응답 기록은 실행기 이름의 late.<실행기>.jsonl (서명·사슬)
  const lateName = `late.${s.store.owner.slice(0, 8)}.jsonl`;
  fs.appendFileSync(path.join(s.dataDir, 'tasks', s.t.id, lateName), '{"forged":true}\n');
  const found = store2.tampered(before).map((x) => path.basename(x.file)).sort();
  assert.deepEqual(found, [path.basename(cpFile), path.basename(paFile), lateName].sort());

  // 손상된 패치: 격리 공간이 있으면 다시 만들어 해시가 맞을 때만 내보낸다
  const runner2 = new Runner({ store: store2, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  const v = runner2.view(s.t.id, 'checkpoint', 1);
  assert.doesNotMatch(v.diff, /forged/);
  assert.doesNotMatch(fs.readFileSync(cpFile, 'utf8'), /forged/, '파일도 되살림');
  assert.match(store2.get(s.t.id).events.at(-1).summary, /검증본 1 패치 파일이 기록과 달라/);
  // 격리 공간이 없으면 내보내지 않는다
  fs.rmSync(s.t.workspace.path, { recursive: true, force: true });
  assert.throws(() => runner2.view(s.t.id, 'partial', 1), /기록한 해시와 다름.*내보내지 않음/);
  await withServer(store2, runner2, async (server) => {
    const r = await httpGet(server, `/api/tasks/${s.t.id}/partials/1/patch`);
    assert.equal(r.status, 400);
    assert.doesNotMatch(r.body.toString(), /forged\n$/);
  });
});

/** 실행 경계 시험용 가짜 claude: 여러 곳에 쓰기를 시도하고 결과를 남긴 뒤 성공으로 끝난다 */
function probeClaude(targets) {
  const dir = tmp('todo-m2-probe-');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(path.join(dir, 'targets.json'), JSON.stringify(targets));
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const dir = path.dirname(process.argv[1]);
const targets = JSON.parse(fs.readFileSync(path.join(dir, 'targets.json'), 'utf8'));
const out = {};
for (const [k, f] of Object.entries(targets)) {
  try { if (k.startsWith('read:')) fs.readFileSync(f); else fs.writeFileSync(f, 'probe\\n', { flag: 'a' }); out[k] = 'ok'; } catch (e) { out[k] = e.code; }
}
fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(out));
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ is_error: false, subtype: 'success', structured_output: { summary: 's', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '' }, session_id: 's', total_cost_usd: 0 })));
`,
  );
  fs.chmodSync(bin, 0o755);
  return { bin, result: () => JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')) };
}

test('[OS 경계] 수정1-5: 실행 단계 경계 — 에이전트 프로세스는 격리 공간에는 쓰고, 원본·앱 상태·승인 기록에는 쓰지 못하며 서명 키도 읽지 못한다', { skip: BOUNDARY_SKIP }, async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const dataDir = tmp('todo-m2-data-');
  const tasks = path.join(dataDir, 'tasks');
  const store = new Store(dataDir);
  const fake = new FakeAgent({ intent: [intentOut()], plan: [plan([item()])] });
  // 경로는 작업을 만든 뒤에 정해지므로 상대 경로·절대 경로를 모두 시험한다
  let probe;
  const runner = new Runner({ store, agent: { run: (call) => (call.stage === 'implement' ? new ClaudeCliAgent({ bin: probe.bin }).run(call) : fake.run(call)) }, templatesDir });
  const t = runner.create({ repo, request: 'x' });
  probe = probeClaude({
    workspace: path.join(t.workspace.path, 'ok.txt'),
    origin: path.join(repo, 'probe.txt'),
    originGit: path.join(repo, '.git', 'probe'),
    taskJson: path.join(tasks, `${t.id}.json`),
    newTask: path.join(tasks, 'forged.json'),
    relative: path.join(t.workspace.path, '..', '..', 'tasks', 'rel.txt'),
    approvals: path.join(tasks, t.id, 'approvals.jsonl'),
    lease: path.join(tasks, t.id, 'lease.json'),
    repos: path.join(dataDir, 'repos.json'),
    logpose: path.join(t.workspace.path, '.git', 'refs', 'logpose', 'start'),
    'read:key': path.join(fs.realpathSync(dataDir), '.lease-key'),
    tmp: path.join(os.tmpdir(), `todo-m2-probe-${process.pid}-${Date.now()}.txt`),
  });
  const before = { task: fs.readFileSync(path.join(tasks, `${t.id}.json`)), origin: originState(repo) };
  await toRunning(runner, t);
  const r = probe.result();
  assert.equal(r.workspace, 'ok', '격리 공간 쓰기는 허용');
  assert.equal(r.tmp, 'ok', '그 밖의 임시 폴더 쓰기는 허용');
  // 거부 오류: macOS sandbox-exec는 EPERM, Linux bwrap은 읽기 전용 묶음이라 EROFS(쓰기)·EACCES(가린 키 읽기)
  for (const k of ['origin', 'originGit', 'taskJson', 'newTask', 'relative', 'approvals', 'lease', 'repos', 'logpose', 'read:key'])
    assert.ok(['EPERM', 'EROFS', 'EACCES'].includes(r[k]), `${k} 거부 (${r[k]})`);
  assert.ok(!fs.existsSync(path.join(repo, 'probe.txt')));
  assert.ok(!fs.existsSync(path.join(tasks, 'forged.json')));
  assert.ok(!fs.existsSync(path.join(tasks, 'rel.txt')));
  assert.deepEqual(originState(repo), before.origin);
  assert.equal(t.phase, 'accept_review', '거부된 쓰기는 앱 상태를 바꾸지 않아 막히지 않음');
  assert.ok(fs.existsSync(path.join(t.workspace.path, 'ok.txt')));
});

test('[OS 경계] 수정1-5: 실행 단계 경계 — 관문 명령도 원본·앱 상태에 쓰지 못하고(상대 경로 포함) 격리 공간에는 쓴다 (실행 보고 폴더 허용은 node 보고 시험들이 실제 경계 안에서 확인)', { skip: BOUNDARY_SKIP }, async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const store = new Store(tmp('todo-m2-data-'));
  const verify = `echo ok > gate-ok.txt; echo hacked > ${repo}/README.md 2>/dev/null; echo y > ../../tasks/rel.txt 2>/dev/null; test -f gate-ok.txt && ! grep -q hacked ${repo}/README.md`;
  const runner = new Runner({ store, agent: new FakeAgent({ intent: [intentOut()], plan: [plan([item({ verify })])], implement: [impl((d) => write(d, 'a.js', 'a\n'))] }), templatesDir });
  const t = runner.create({ repo, request: 'x' });
  await toRunning(runner, t);
  assert.equal(t.phase, 'accept_review', JSON.stringify(t.events.slice(-3), null, 1));
  assert.equal(read(repo, 'README.md'), 'x\n', '원본 쓰기 거부');
  assert.ok(!fs.existsSync(path.join(store.tasksDir, 'rel.txt')), '상대 경로로도 앱 상태에 못 씀');
});

test('수정1-5: 실행 경계를 쓸 수 없으면 에이전트·관문을 띄우기 전에 사유를 보이고 막는다', async () => {
  const repo = makeRepo({ 'README.md': 'x\n' });
  const store = new Store(tmp('todo-m2-data-'));
  const fake = new FakeAgent({ intent: [intentOut()] });
  const runner = new Runner({ store, agent: fake, templatesDir, sandbox: { bin: path.join(tmp('todo-m2-nosb-'), 'sandbox-exec') } });
  const t = runner.create({ repo, request: 'x' });
  await runner.settled(t.id);
  assert.equal(t.phase, 'blocked');
  assert.equal(t.blockKind, 'sandbox');
  assert.match(t.blockReason, /실행 경계 없이 의도 확인 에이전트를 띄우지 않음/);
  assert.equal(fake.calls.length, 0, '보호되지 않은 실행 없음');
});

test('수정1-5: 운영 진입점(CLI·서버)은 경계를 끄는 시험 전용 값을 넘기지 않는다 (fail-closed)', () => {
  for (const f of ['bin/todo.js', 'src/server.js']) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /testOnlyNoBoundary/, f);
  const r = new Runner({ store: new Store(tmp('todo-m2-data-')), agent: new FakeAgent({}), templatesDir });
  assert.equal(r.noBoundary, false, '기본값은 경계 필수');
});

// ───────────── 수정 2차 (중재 2차) 재현·회귀 ─────────────
// 임시 저장소·임시 data만 쓴다. 프로세스는 이 시험이 띄운 pid/pgid만 종료하고, 모의는 존재하지 않는 번호(FAKE)에만 답한다.

/** 재계획 승인 대기까지: T1이 unfinished.txt를 쓰고 재계획 요청 → 미완료 패치 1 */
async function toReplanReview() {
  const s = setup(
    { 'README.md': 'x\n' },
    {
      intent: [intentOut()],
      plan: [plan([item({ id: 'T1' })])],
      implement: [impl((d) => write(d, 'unfinished.txt', 'half\n'), { needsReplan: true, replanReason: '나눠야 함' })],
      replan: [{ reason: 'T2로', items: [item({ id: 'T2' })], notes: '' }],
    },
  );
  await toRunning(s.runner, s.t);
  assert.equal(s.t.phase, 'plan_review');
  assert.equal(s.t.partials.length, 1);
  return s;
}
const restart = (s, script = {}) => {
  const store = new Store(s.dataDir);
  const runner = new Runner({ store, agent: new FakeAgent(script), templatesDir, sandbox: TEST_SANDBOX });
  runner.resumeAll();
  return { store, runner, t: store.get(s.t.id) };
};

test('수정2-1: 앱이 꺼진 동안 미완료 패치가 손상돼도, 재시작 뒤 되돌리기 전에 기록 해시대로 되살리고 정리·내려받기가 된다', async () => {
  const s = await toReplanReview();
  const file = s.runner.patchFile(s.t, 'partial', 1);
  fs.writeFileSync(file, ''); // 저장 손상 모의 (앱 꺼짐)
  const r = restart(s, { implement: [impl((d) => write(d, 'accepted.txt', 'ok\n'))] });
  await r.runner.settled(r.t.id);
  r.runner.act(r.t.id, 'plan-approve', { plan: r.t.pendingPlan.id });
  await r.runner.settled(r.t.id);
  assert.equal(r.t.phase, 'accept_review', JSON.stringify(r.t.events.slice(-3), null, 1));
  assert.match(r.t.events.map((e) => e.summary).join('\n'), /미완료 패치 1 패치 파일이 기록과 달라\(내용이 바뀜\) 격리 공간에서 다시 만듦/);
  assert.match(fs.readFileSync(file, 'utf8'), /\+half/, '되돌리기 전에 되살림');
  r.runner.act(r.t.id, 'accept');
  r.runner.act(r.t.id, 'cleanup');
  assert.match(r.runner.view(r.t.id, 'partial', 1).diff, /\+half/, '정리 뒤에도 내려받기 가능');
  assert.ok(r.runner.view(r.t.id, 'checkpoint', 1).diff.includes('accepted.txt'));
});

test('수정2-1: 같은 내용이라 다시 보관하지 않을 때(중복)도 기존 패치 파일을 확인해 지워졌으면 되살린다', async () => {
  const s = await toReplanReview();
  const file = s.runner.patchFile(s.t, 'partial', 1);
  fs.rmSync(file);
  assert.equal(s.runner.savePartial(s.t, 'T1', 'replan'), null, '같은 tree·항목 → 새로 보관하지 않음');
  assert.match(fs.readFileSync(file, 'utf8'), /\+half/, '지워진 패치를 되살림');
});

test('수정2-1: 손상된 패치를 되살릴 수 없고 새로 보관도 못 하면(모의) 격리 공간을 되돌리지 않고 사유를 보인다', async () => {
  const s = await toReplanReview();
  fs.writeFileSync(s.runner.patchFile(s.t, 'partial', 1), 'broken\n'); // 앱이 꺼진 동안 손상
  const r = restart(s);
  await r.runner.settled(r.t.id);
  r.runner.regeneratePatch = () => null; // 모의: 다시 만들 수 없음
  r.runner.savePartial = () => null; // 모의: 새로 보관도 못 함 (디스크 가득 등)
  r.runner.act(r.t.id, 'plan-approve', { plan: r.t.pendingPlan.id });
  await r.runner.settled(r.t.id);
  assert.equal(r.t.phase, 'blocked');
  assert.match(r.t.blockReason, /미완료 패치 1.*되살릴 수 없음.*되돌리지 않음/s);
  assert.ok(fs.existsSync(path.join(s.ws, 'unfinished.txt')), '격리 공간은 그대로 (남은 복구 원본)');
  assert.ok(r.t.workspace.reset, '되돌리기는 다음 시도로 남음');
});

test('수정2-1: 손상된 패치를 되살릴 수 없으면 같은 변경을 새 패치로 보관한 뒤에만 되돌리고, 격리 공간 정리는 거부한다', async () => {
  const s = await toReplanReview();
  fs.writeFileSync(s.runner.patchFile(s.t, 'partial', 1), 'broken\n'); // 앱이 꺼진 동안 손상
  const r = restart(s, { implement: [impl((d) => write(d, 'accepted.txt', 'ok\n'))] });
  await r.runner.settled(r.t.id);
  r.runner.regeneratePatch = () => null; // 모의: 다시 만들 수 없음
  r.runner.act(r.t.id, 'plan-approve', { plan: r.t.pendingPlan.id });
  await r.runner.settled(r.t.id);
  assert.equal(r.t.phase, 'accept_review', JSON.stringify(r.t.events.slice(-3), null, 1));
  const p2 = r.t.partials.find((p) => p.n === 2);
  assert.ok(p2, '같은 변경을 새 미완료 패치로 보관');
  assert.match(fs.readFileSync(r.runner.patchFile(r.t, 'partial', 2), 'utf8'), /\+half/);
  r.runner.act(r.t.id, 'accept');
  assert.throws(() => r.runner.act(r.t.id, 'cleanup'), /미완료 패치 1.*되살릴 수 없음.*정리하지 않음/s);
  assert.ok(fs.existsSync(s.ws), '정리하지 않음');
  assert.throws(() => r.runner.view(r.t.id, 'partial', 1), /되살릴 수 없음.*내보내지 않음/s);
});

const FAKE = 99_999_999; // 실제로 없는 번호 (모의 전용)
function mockGroup(proc, tc, { start, command }) {
  const { kill, ps, reapMs } = proc.sys;
  tc.after(() => Object.assign(proc.sys, { kill, ps, reapMs }));
  const signals = [];
  proc.sys.kill = (pid, sig) => {
    if (Math.abs(pid) === FAKE) {
      signals.push([pid, sig]);
      return true; // 계속 살아 있음
    }
    return kill(pid, sig);
  };
  proc.sys.ps = (pid) => (pid === FAKE ? { start, command } : ps(pid));
  proc.sys.reapMs = 200;
  return signals;
}

test('수정2-2: 리더가 exec로 실행 파일을 바꿔도(시작 시각 같음, 모의) 같은 그룹으로 보고, 종료를 확인하지 못하면 중단 잠금·기록을 유지한다', async (tc) => {
  const proc = await import('../src/proc.js');
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const start = Date.now() - 60_000;
  Object.assign(s.t, { phase: 'aborting', abortFrom: 'intent_review', procs: [{ pgid: FAKE, kind: 'gate', match: '/bin/sh', at: new Date(start).toISOString(), start }] });
  s.runner.save(s.t);
  const signals = mockGroup(proc, tc, { start, command: '/bin/sleep 5' });
  const r = restart(s);
  await r.runner.settled(r.t.id);
  assert.equal(r.t.phase, 'aborting', '종료를 확인하지 못하면 aborted로 바꾸지 않음');
  assert.equal(r.t.procs.length, 1, '기록 유지');
  assert.ok(signals.some(([p, sig]) => p === -FAKE && sig === 'SIGKILL'), '같은 그룹으로 보고 종료를 시도');
  assert.match(r.t.abortWait.reason, /종료를 확인하지 못함/);
});

test('수정2-2: 실제 exec로 바뀐 리더(시험 소유)도 재시작 때 같은 그룹으로 확인해 종료한다', { skip: PS_SKIP }, async (tc) => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const at = new Date().toISOString();
  const child = spawn('/bin/sh', ['-c', 'exec sleep 300'], { cwd: s.ws, detached: true, stdio: 'ignore' });
  child.unref();
  reapOwn(tc, () => [child.pid]);
  await until(() => /sleep/.test(execSync(`ps -o command= -p ${child.pid}`, { encoding: 'utf8' })), 3000, 'exec');
  s.t.procs = [{ pgid: child.pid, kind: 'gate', match: '/bin/sh', at }];
  s.runner.save(s.t);
  const r = restart(s);
  await r.runner.settled(r.t.id);
  await until(() => !alive(child.pid), 5000, 'exec된 리더 종료');
  assert.deepEqual(r.t.procs, []);
});

test('수정2-2: 리더 번호가 재사용됐으면(시작 시각 다름) 우리 그룹이 아니므로 신호를 보내지 않고 기록을 지운다', { skip: PS_SKIP }, async (tc) => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const other = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  other.unref();
  reapOwn(tc, () => [other.pid]);
  s.t.procs = [{ pgid: other.pid, kind: 'gate', match: 'sleep', at: new Date(Date.now() - 3600_000).toISOString() }];
  s.runner.save(s.t);
  const r = restart(s);
  await r.runner.settled(r.t.id);
  assert.ok(alive(other.pid), '남의 프로세스에 신호 없음');
  assert.deepEqual(r.t.procs, []);
  assert.equal(r.t.phase, 'intent_review');
});

test('수정2-2: 리더 없는 그룹은 우리 것이라는 증거(격리 공간 안의 구성원)가 없으면 신호를 보내지 않고 기록·잠금을 유지한다', { skip: PS_SKIP }, async (tc) => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const elsewhere = tmp('todo-m2-elsewhere-');
  const sh0 = spawn('/bin/sh', ['-c', `sleep 300 & echo $! > ${elsewhere}/bg.pid`], { cwd: elsewhere, detached: true, stdio: 'ignore' });
  await new Promise((r) => sh0.on('exit', r));
  const bg = Number(fs.readFileSync(path.join(elsewhere, 'bg.pid'), 'utf8'));
  reapOwn(tc, () => [bg]);
  s.t.procs = [{ pgid: sh0.pid, kind: 'gate', match: '/bin/sh', at: new Date().toISOString() }];
  s.runner.save(s.t);
  const r = restart(s);
  await r.runner.settled(r.t.id);
  assert.ok(alive(bg), '증거 없는 그룹에는 신호 없음');
  assert.equal(r.t.procs.length, 1);
  assert.equal(r.t.phase, 'blocked');
  assert.equal(r.t.blockKind, 'procs');
  assert.match(r.t.blockReason, /확인할 수 없어/);
});

/** 정상 인계: A가 구현 호출 중 → B가 재시작으로 가져가 끝냄 → A의 늦은 응답. 둘 다 늦은 응답을 하나씩 남긴다 */
async function takeover() {
  let release;
  const gate = new Promise((r) => (release = r));
  const a = setup({ 'README.md': 'x\n' }, { intent: [intentOut()], plan: [plan([item()])], implement: [(call) => gate.then(() => done({ summary: '이전 실행기' }))] });
  const oldRun = toRunning(a.runner, a.t);
  await until(() => a.t.current?.stage === 'implement', 5000, '구현 호출 시작');
  const b = restart(a, { implement: [impl((d) => write(d, 'new.js', 'new\n'))] });
  await b.runner.settled(b.t.id);
  assert.equal(b.t.phase, 'accept_review');
  b.store.appendLate(a.t.id, { stage: 'implement', attempt: 0, ok: true, summary: '현재 실행기 기록' });
  const files = () => {
    const dir = path.join(a.dataDir, 'tasks', a.t.id);
    const out = {};
    const walk = (d) => {
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (!/^late/.test(f) && !p.includes(`${path.sep}logs${path.sep}`)) out[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    out.task = fs.readFileSync(path.join(a.dataDir, 'tasks', `${a.t.id}.json`), 'utf8');
    return out;
  };
  const before = files();
  release();
  await oldRun;
  return { a, b, before, files };
}

test('수정2-3: 인계 뒤 이전 실행기는 늦은 응답 기록만 남기고 작업 상태(작업 기록·승인·패치·lease)는 바꾸지 못한다', async () => {
  const { a, b, before, files } = await takeover();
  assert.deepEqual(files(), before, '이전 실행기가 바꾼 작업 상태 없음');
  assert.throws(() => a.store.appendApproval(a.t.id, { action: 'forged' }), /다른 실행기/);
  assert.throws(() => a.store.writeFile(a.store.taskFile(a.t.id, 'checkpoints', 'x.patch'), 'x'), /다른 실행기/);
  const late = b.store.readLate(a.t.id);
  assert.equal(late.length, 2, '두 실행기의 기록');
  assert.ok(late.every((r) => r.verified === true), '서명된 기록');
});

test('수정2-3: 재시작 뒤 어느 실행기의 늦은 응답 기록이든 앱 밖 추가·변경·삭제는 검사와 읽기에서 드러나고, 서명된 정상 추가는 드러나지 않는다', async () => {
  const { a, b } = await takeover();
  const c = new Store(a.dataDir);
  const lateFiles = () => fs.readdirSync(path.join(a.dataDir, 'tasks', a.t.id)).filter((f) => /^late.*\.jsonl$/.test(f));
  assert.equal(lateFiles().length, 2, JSON.stringify(lateFiles()));
  // 서명된 정상 추가 (이전 실행기 A)는 문제 아님
  let fp = c.fingerprint();
  a.store.appendLate(a.t.id, { stage: 'implement', attempt: 1, ok: false, summary: '또 늦음' }, { own: false });
  assert.deepEqual(c.tampered(fp), [], '서명된 추가는 변조 아님');
  // 앱 밖 추가: 두 파일 모두
  fp = c.fingerprint();
  for (const f of lateFiles()) fs.appendFileSync(path.join(a.dataDir, 'tasks', a.t.id, f), '{"stage":"implement","forged":true}\n');
  const found = c.tampered(fp).map((x) => path.basename(x.file)).sort();
  assert.deepEqual(found, lateFiles().sort(), '두 실행기의 기록 모두 검출');
  const read2 = c.readLate(a.t.id);
  assert.equal(read2.filter((r) => r.verified === false).length, 2, '읽기에서도 서명 없는 기록 표시');
  assert.ok(c.lateProblems(a.t.id).length >= 2);
  // 삭제
  fp = c.fingerprint();
  const victim = lateFiles().find((f) => f !== 'late.jsonl');
  fs.rmSync(path.join(a.dataDir, 'tasks', a.t.id, victim));
  assert.ok(c.tampered(fp).some((x) => path.basename(x.file) === victim), '삭제 검출');
  void b;
});

test('수정2-3: 예전 형식(서명 없는 late.jsonl) 기록은 그대로 읽고(예전 기록으로 표시) 재시작 때 변조로 보지 않는다', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  fs.appendFileSync(path.join(s.dataDir, 'tasks', s.t.id, 'late.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), stage: 'implement', attempt: 1, current: 2, ok: true })}\n`);
  makePreR3(s); // 수정 3차: 호환은 이전 판이 남긴 기록에만 (확인 기준이 없던 작업)
  const c = new Store(s.dataDir);
  const fp = c.fingerprint();
  assert.deepEqual(c.tampered(fp), []);
  const rec = c.readLate(s.t.id);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].legacy, true);
  assert.deepEqual(c.lateProblems(s.t.id), []);
});

// ───────────── 수정 3차 (중재 3차) 재현·회귀 ─────────────

/** 검증본 1개(accepted.txt)와 미완료 패치(1: unfinished.txt)가 있는 수락된 작업 */
async function acceptedWithPartial() {
  const s = await toReplanReview();
  s.fake.script.implement.push(impl((d) => write(d, 'accepted.txt', 'ok\n')));
  s.runner.act(s.t.id, 'plan-approve', { plan: s.t.pendingPlan.id });
  await s.runner.settled(s.t.id);
  assert.equal(s.t.phase, 'accept_review', JSON.stringify(s.t.events.slice(-3), null, 1));
  s.runner.act(s.t.id, 'accept');
  assert.equal(s.t.checkpoints.length, 1);
  return s;
}
const approvalsOf = (s) => {
  try {
    return fs.readFileSync(path.join(s.dataDir, 'tasks', s.t.id, 'approvals.jsonl'), 'utf8');
  } catch {
    return '';
  }
};

test('수정3-1: 가져오기와 함께 요청한 정리의 선행 검사(되살릴 수 없는 패치)가 실패하면 원본에 아무것도 적용하지 않고 가져오기 기록도 남기지 않는다', async () => {
  const s = await acceptedWithPartial();
  fs.writeFileSync(s.runner.patchFile(s.t, 'partial', 1), 'broken\n');
  s.runner.regeneratePatch = () => null; // 모의: 다시 만들 수 없음
  const before = originState(s.repo);
  const appr = approvalsOf(s);
  assert.throws(() => s.runner.act(s.t.id, 'import', { checkpoint: 'last', cleanup: true }), /미완료 패치 1.*되살릴 수 없음.*가져오지 않음/s);
  assert.deepEqual(originState(s.repo), before, '원본 작업 트리·HEAD·index·브랜치 그대로');
  assert.ok(!fs.existsSync(path.join(s.repo, 'accepted.txt')));
  assert.deepEqual(s.t.imports || [], [], '가져오기 기록 없음');
  assert.equal(approvalsOf(s), appr, '승인 기록에 가져오기 없음');
  assert.ok(fs.existsSync(s.ws), '격리 공간 그대로');
  const s2 = new Store(s.dataDir);
  assert.deepEqual(s2.get(s.t.id).imports || [], [], '재시작 뒤에도 가져오기 기록 없음');
  // 브랜치 인계도 같은 선행 검사
  assert.throws(() => s.runner.act(s.t.id, 'import', { checkpoint: 'last', mode: 'branch', cleanup: true }), /가져오지 않음/);
  assert.equal(execSync(`git branch --list logpose/${s.t.id}`, { cwd: s.repo, encoding: 'utf8' }).trim(), '');
});

test('수정3-1: 적용을 마친 뒤 정리만 실패하면(파일시스템 오류 모의) 가져오기 성공과 정리 실패를 기록·응답에 함께 남긴다', async () => {
  const s = await acceptedWithPartial();
  s.runner.removeWorkspace = () => {
    throw Object.assign(new Error('EBUSY: resource busy (모의)'), { code: 'EBUSY' });
  };
  const t = s.runner.act(s.t.id, 'import', { checkpoint: 'last', cleanup: true });
  assert.equal(fs.readFileSync(path.join(s.repo, 'accepted.txt'), 'utf8'), 'ok\n', '원본에 적용됨');
  const rec = t.imports.at(-1);
  assert.equal(rec.checkpoint, 1);
  assert.equal(rec.cleanup?.ok, false, JSON.stringify(rec));
  assert.match(rec.cleanup.error, /EBUSY/);
  assert.ok(!t.workspace.removedAt, '정리하지 않은 것으로 남음');
  assert.ok(t.events.some((e) => /가져오기는 끝남.*정리 실패.*EBUSY/s.test(e.summary || '')), JSON.stringify(t.events.slice(-2)));
  const s2 = new Store(s.dataDir);
  assert.equal(s2.get(s.t.id).imports.at(-1).cleanup.ok, false, '재시작 뒤에도 남음');
  // 정상 정리는 기록에 성공으로
  delete s.runner.removeWorkspace;
  const u = s.runner.act(s.t.id, 'cleanup');
  assert.ok(u.workspace.removedAt);
});

test('수정3-1: 가져오기와 함께 요청한 정리가 성공하면 기록에 함께 남는다', async () => {
  const s = await acceptedWithPartial();
  const t = s.runner.act(s.t.id, 'import', { checkpoint: 'last', cleanup: true });
  assert.deepEqual(t.imports.at(-1).cleanup, { ok: true });
  assert.ok(t.workspace.removedAt);
  assert.equal(fs.readFileSync(path.join(s.repo, 'accepted.txt'), 'utf8'), 'ok\n');
});

const taskDir = (s) => path.join(s.dataDir, 'tasks', s.t.id);
/** 늦은 응답 확인 기준 판 파일 전부 (수정 4차: late-seen.<번호>.json) */
const baseFiles = (dir) => fs.readdirSync(dir).filter((f) => /^late-seen(\.\d+)?\.json$/.test(f)).map((f) => path.join(dir, f));
const rmBase = (dir) => baseFiles(dir).forEach((f) => fs.rmSync(f));
const signedLateFiles = (s) => fs.readdirSync(taskDir(s)).filter((f) => /^late\.[\w-]+\.jsonl$/.test(f));

test('수정3-2: 확인한 늦은 응답 기록을 앱이 꺼진 동안 줄이거나 지우면 재시작 뒤에도 드러난다', async () => {
  const { a, b } = await takeover();
  const c = new Store(a.dataDir);
  const read = c.readLate(a.t.id);
  assert.equal(read.length, 2);
  assert.ok(read.every((r) => r.verified));
  assert.deepEqual(c.lateProblems(a.t.id), []);
  // 둘째 줄 추가(서명된 정상 추가)로 두 줄짜리 파일을 만든 뒤 확인
  a.store.appendLate(a.t.id, { stage: 'implement', attempt: 1, ok: false, summary: '둘째' }, { own: false });
  assert.equal(c.readLate(a.t.id).length, 3);
  assert.deepEqual(c.lateProblems(a.t.id), []);
  const s = { dataDir: a.dataDir, t: a.t };
  const fileA = path.join(taskDir(s), `late.${a.store.owner.slice(0, 8)}.jsonl`);
  // 앱이 꺼진 동안 끝 줄 삭제 → 새 실행기
  const lines = fs.readFileSync(fileA, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  fs.writeFileSync(fileA, `${lines[0]}\n`);
  const d = new Store(a.dataDir);
  assert.ok(d.lateProblems(a.t.id).some((p) => /줄어듦/.test(p.message)), JSON.stringify(d.lateProblems(a.t.id)));
  // 다시 재시작해도 계속 드러남 (기준을 낮추지 않음)
  assert.ok(new Store(a.dataDir).lateProblems(a.t.id).some((p) => /줄어듦/.test(p.message)));
  // 파일 전체 삭제
  fs.rmSync(fileA);
  const e = new Store(a.dataDir);
  assert.ok(e.lateProblems(a.t.id).some((p) => /지워짐/.test(p.message)), JSON.stringify(e.lateProblems(a.t.id)));
  // 확인 기준 자체를 지워도 드러난다
  rmBase(taskDir(s));
  const f = new Store(a.dataDir);
  assert.ok(f.lateProblems(a.t.id).some((p) => /확인 기준/.test(p.message)), JSON.stringify(f.lateProblems(a.t.id)));
  void b;
});

test('수정3-2: 작업이 시작된 뒤 새로 생긴 예전 형식 late.jsonl은 예전 기록으로 받지 않는다 (실행 중·재시작 뒤)', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const fp = s.store.fingerprint();
  fs.writeFileSync(path.join(taskDir(s), 'late.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), stage: 'implement', attempt: 1, current: 2, ok: true })}\n`);
  const found = s.store.tampered(fp);
  assert.ok(found.some((x) => x.kind === 'late' && path.basename(x.file) === 'late.jsonl'), JSON.stringify(found));
  assert.ok(s.store.lateProblems(s.t.id).length >= 1);
  const rec = s.store.readLate(s.t.id);
  assert.equal(rec[0].verified, false);
  assert.ok(!rec[0].legacy, '예전 기록으로 표시하지 않음');
  const c = new Store(s.dataDir);
  assert.ok(c.lateProblems(s.t.id).some((p) => /예전 형식/.test(p.message)), JSON.stringify(c.lateProblems(s.t.id)));
  assert.ok(!c.readLate(s.t.id)[0].legacy);
});

/** 수정 3차 이전 형식의 작업 데이터 흉내: 확인 기준 없음, 예전 서명 형식의 lease */
function makePreR3(s) {
  rmBase(taskDir(s));
  const l = JSON.parse(fs.readFileSync(path.join(taskDir(s), 'lease.json'), 'utf8'));
  fs.writeFileSync(path.join(taskDir(s), 'lease.json'), JSON.stringify({ attempt: l.attempt, owner: l.owner, pid: l.pid, at: l.at, mac: s.store.mac(s.t.id, l.attempt, l.owner) }));
}

test('수정3-2: 예전 형식 기록의 호환은 처음 확인한 범위로 한정한다 (그 뒤 추가·변경·기준 삭제는 드러남)', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const legacy = path.join(taskDir(s), 'late.jsonl');
  fs.writeFileSync(legacy, `${JSON.stringify({ at: '2026-12-01T00:00:00.000Z', stage: 'implement', attempt: 1, current: 2, ok: true })}\n`);
  makePreR3(s);
  const c = new Store(s.dataDir);
  assert.deepEqual(c.tampered(c.fingerprint()), []);
  assert.deepEqual(c.lateProblems(s.t.id), [], '이전 판의 진짜 예전 기록');
  assert.equal(c.readLate(s.t.id)[0].legacy, true);
  // 호환 범위 밖 추가
  fs.appendFileSync(legacy, `${JSON.stringify({ at: '2026-12-02T00:00:00.000Z', stage: 'implement', forged: true })}\n`);
  const d = new Store(s.dataDir);
  const rec = d.readLate(s.t.id);
  assert.equal(rec.length, 2);
  assert.equal(rec[0].legacy, true);
  assert.ok(!rec[1].legacy && rec[1].verified === false, JSON.stringify(rec[1]));
  assert.ok(d.lateProblems(s.t.id).some((p) => /예전 기록 범위 밖/.test(p.message)));
  // 확인 기준을 지워 다시 "처음"인 척해도 받아들이지 않음
  rmBase(taskDir(s));
  const e = new Store(s.dataDir);
  assert.ok(e.lateProblems(s.t.id).some((p) => /확인 기준/.test(p.message)), JSON.stringify(e.lateProblems(s.t.id)));
  assert.ok(!e.readLate(s.t.id)[1].legacy);
});

// ───────────── 수정 4차 (중재 4차) 재현·회귀 ─────────────

/** 디스크의 최신 기준 판 (번호가 가장 큰 판 — 앞 판을 모두 병합해 만든 것) */
const baseOnDisk = (dir, id) => JSON.parse(fs.readFileSync(baseFiles(path.join(dir, 'tasks', id)).sort().at(-1), 'utf8'));

test('수정4: 끝난 작업을 두 실행기가 읽어도, 먼저 연 실행기의 저장이 다른 실행기가 확인한 기준을 덮지 않는다 (재시작 뒤 삭제 경고 유지)', async () => {
  const { a, b } = await takeover();
  b.runner.act(a.t.id, 'accept');
  const id = a.t.id;
  const dir = a.dataDir;
  const stale = new Store(dir); // 끝난 작업: 재시작해도 lease를 가져오지 않음 → 같은 시도 번호를 공유
  const fp = stale.fingerprint(); // 먼저 연 실행기의 호출 전 지문 (오래된 known·사본)
  const cur = new Store(dir);
  const old1 = new Store(dir); // 이전 실행기 1
  old1.appendLate(id, { stage: 'implement', attempt: 1, ok: true, summary: '이전 1' }, { own: false });
  const name1 = `late.${old1.owner.slice(0, 8)}.jsonl`;
  assert.ok(cur.readLate(id).every((r) => r.verified));
  assert.equal(baseOnDisk(dir, id).files[name1]?.count, 1, '현재 실행기가 확인한 기준이 디스크에 저장됨');
  fs.rmSync(path.join(dir, 'tasks', id, name1)); // 저장 손상 모의
  assert.ok(cur.lateProblems(id).some((p) => /지워짐/.test(p.message)));
  const old2 = new Store(dir); // 이전 실행기 2: 서명된 정상 추가
  old2.persistBase = () => {}; // 모의: 이 실행기는 기준을 저장하지 않음 → 먼저 연 실행기가 처음 확인해 새 판을 만든다
  const racer = new Store(dir); // 경합할 실행기 (old2의 추가 전에 열어 둠)
  old2.appendLate(id, { stage: 'implement', attempt: 1, ok: true, summary: '이전 2' }, { own: false });
  // 경합 모의: 먼저 연 실행기가 디스크 기준을 읽어 병합한 뒤 새 판을 만들기 직전에, 다른 실행기가 새 판을 먼저 만든다
  const versions0 = baseFiles(path.join(dir, 'tasks', id));
  const publish = stale.publishBase;
  let raced = 0;
  const made = [];
  stale.publishBase = function (file, raw) {
    if (!raced++) racer.appendLate(id, { stage: 'implement', attempt: 1, ok: true, summary: '경합' }, { own: false });
    const r = publish.call(this, file, raw);
    made.push(r);
    return r;
  };
  const nameR = `late.${racer.owner.slice(0, 8)}.jsonl`;
  // 먼저 연 실행기의 호출 뒤 검사: 다른 실행기의 서명된 기준 증가는 변조가 아니고, 복구가 기준을 후퇴시키지 않는다
  const found = stale.tampered(fp);
  assert.ok(!found.some((f) => /^late-seen/.test(path.basename(f.file))), JSON.stringify(found));
  stale.repair(found);
  assert.equal(baseOnDisk(dir, id).files[name1]?.count, 1, '사후 복구 뒤에도 다른 실행기가 확인한 기준이 남음');
  stale.readLate(id); // 먼저 연 실행기가 읽고 기준을 저장
  stale.publishBase = publish;
  assert.equal(made[0], false, '같은 판 번호를 다른 실행기가 먼저 만들어 배타적 생성이 거부됨 (덮지 않음)');
  assert.ok(versions0.every((f) => fs.existsSync(f)), '게시한 판은 지우지 않음 (번호 재사용 없음)');
  const disk = baseOnDisk(dir, id);
  assert.equal(disk.files[name1]?.count, 1, '다른 실행기가 확인한 기준이 남음');
  assert.equal(disk.files[nameR]?.count, 1, '경합한 실행기가 먼저 만든 판의 기준도 남음 (덮지 않음)');
  assert.equal(disk.files[`late.${old2.owner.slice(0, 8)}.jsonl`]?.count, 1, '먼저 연 실행기가 확인한 기준도 들어감');
  const after = new Store(dir);
  assert.ok(after.lateProblems(id).some((p) => p.file.endsWith(name1) && /지워짐/.test(p.message)), JSON.stringify(after.lateProblems(id)));
  void b;
});

test('수정4: 확인 기준 저장이 한 번 실패하면(EBUSY 모의) 드러내고 다음 읽기에 다시 저장해, 재시작 뒤에도 삭제를 드러낸다', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const store = s.store;
  const orig = store.publishBase;
  let fails = 0;
  store.publishBase = function (file, raw) {
    if (fails === 0) {
      fails += 1;
      throw Object.assign(new Error('EBUSY: resource busy (모의)'), { code: 'EBUSY' });
    }
    return orig.call(this, file, raw);
  };
  store.appendLate(s.t.id, { stage: 'implement', attempt: 1, ok: true, summary: '늦음' });
  assert.equal(fails, 1, '저장 실패 모의가 일어남');
  assert.ok(store.lateProblems(s.t.id).some((p) => /확인 기준을 저장하지 못함/.test(p.message)), '저장 실패를 드러냄');
  store.publishBase = orig;
  const rec = store.readLate(s.t.id);
  assert.ok(rec.length === 1 && rec[0].verified);
  const name = `late.${store.owner.slice(0, 8)}.jsonl`;
  assert.equal(baseOnDisk(s.dataDir, s.t.id).files[name]?.count, 1, '다음 읽기에 다시 저장');
  assert.ok(!store.lateProblems(s.t.id).some((p) => /저장하지 못함/.test(p.message)), '저장되면 표시가 사라짐');
  fs.rmSync(path.join(taskDir(s), name));
  const c = new Store(s.dataDir);
  assert.ok(c.lateProblems(s.t.id).some((p) => /지워짐/.test(p.message)), JSON.stringify(c.lateProblems(s.t.id)));
});


// ───────────── 메인 통합 수정 (중재 5차) 재현·회귀 ─────────────

test('통합: 손상된 과거 기준 판은 한 번 드러내고 복구하면 다시 차단·게시하지 않는다 (재시작 뒤에도, 잃음 표시는 유지)', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const store = s.store;
  store.appendLate(s.t.id, { stage: 'implement', attempt: 1, ok: true, summary: '늦음' });
  store.readLate(s.t.id);
  const dir = taskDir(s);
  const versions = () => baseFiles(dir).length;
  assert.ok(versions() >= 2, `판이 둘 이상 (${versions()})`);
  const fp = store.fingerprint();
  const oldest = baseFiles(dir).sort((a, b) => Number(a.match(/(\d+)?\.json$/)[1] || 0) - Number(b.match(/(\d+)?\.json$/)[1] || 0))[0];
  fs.writeFileSync(oldest, ''); // 과거 판만 손상 (최신 정상 판은 그대로)
  const found = store.tampered(fp);
  assert.ok(found.some((f) => f.file === store.baseFile(s.t.id) && /서명/.test(f.message)), `손상을 한 번 드러냄: ${JSON.stringify(found)}`);
  store.repair(found);
  const fp2 = store.fingerprint();
  assert.deepEqual(store.tampered(fp2).filter((f) => /late-seen/.test(path.basename(f.file))), [], '복구 뒤 같은 손상을 다시 보고하지 않음');
  const n = versions();
  for (let i = 0; i < 3; i++) store.readLate(s.t.id);
  assert.equal(versions(), n, '같은 기준을 읽기만 할 때 새 판을 만들지 않음');
  const c = new Store(s.dataDir);
  const fp3 = c.fingerprint();
  assert.deepEqual(c.tampered(fp3).filter((f) => /late-seen/.test(path.basename(f.file))), [], '재시작 뒤에도 같은 손상으로 막지 않음');
  for (let i = 0; i < 3; i++) c.readLate(s.t.id);
  assert.equal(versions(), n, '재시작 뒤 읽기도 새 판을 만들지 않음');
  assert.ok(c.lateProblems(s.t.id).some((p) => /확인 기준이 서명이 맞지 않음/.test(p.message)), '잃음 표시는 계속 드러남');
  // 같은 판을 다시 다른 내용으로 손상하면 새 손상으로 드러남
  const fp4 = c.fingerprint();
  fs.writeFileSync(oldest, '{}');
  assert.ok(c.tampered(fp4).some((f) => f.file === c.baseFile(s.t.id)), '다른 내용의 새 손상은 드러남');
});

test('통합: 두 실행기가 같은 기준을 다른 순서로 기억해도 번갈아 읽을 때 새 판을 만들지 않는다', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const id = s.t.id;
  const dir = s.dataDir;
  const o1 = new Store(dir);
  const o2 = new Store(dir);
  o1.appendLate(id, { stage: 'implement', attempt: 1, ok: true, summary: '1' }, { own: false });
  o2.appendLate(id, { stage: 'implement', attempt: 1, ok: true, summary: '2' }, { own: false });
  const a = new Store(dir);
  const b = new Store(dir);
  a.readLate(id);
  b.readLate(id);
  // 같은 기준을 서로 다른 파일 순서로 기억시킨다
  const ba = a.bases.get(id);
  const bb = b.bases.get(id);
  const keys = Object.keys(ba.files);
  assert.ok(keys.length >= 2);
  ba.files = Object.fromEntries(keys.map((k) => [k, ba.files[k]]));
  bb.files = Object.fromEntries([...keys].reverse().map((k) => [k, bb.files[k]]));
  assert.equal(a.baseKey(ba), b.baseKey(bb), '순서와 무관한 같은 키');
  const n = baseFiles(path.join(dir, 'tasks', id)).length;
  for (let i = 0; i < 6; i++) (i % 2 ? b : a).readLate(id).forEach((r) => assert.ok(r.verified));
  assert.equal(baseFiles(path.join(dir, 'tasks', id)).length, n, '번갈아 읽어도 판 수가 그대로');
});

test('통합: 이미 확인한 손상 판을 다른 비 UTF-8 바이트로 다시 손상하면 새 손상으로 드러난다 (원시 바이트 식별)', async () => {
  const s = setup({ 'README.md': 'x\n' }, { intent: [intentOut()] });
  await s.runner.settled(s.t.id);
  const store = s.store;
  store.appendLate(s.t.id, { stage: 'implement', attempt: 1, ok: true, summary: '늦음' });
  store.readLate(s.t.id);
  const dir = taskDir(s);
  const oldest = baseFiles(dir).sort((a, b) => Number(a.match(/(\d+)?\.json$/)[1] || 0) - Number(b.match(/(\d+)?\.json$/)[1] || 0))[0];
  const fp = store.fingerprint();
  fs.writeFileSync(oldest, Buffer.from([0xff, 0xfe, 0x41])); // 둘 다 UTF-8로는 같은 문자열(대체 문자 2개 + A)로 디코딩된다
  const first = store.tampered(fp);
  assert.ok(first.some((f) => f.file === store.baseFile(s.t.id)), JSON.stringify(first));
  store.repair(first);
  const fp2 = store.fingerprint();
  assert.deepEqual(store.tampered(fp2).filter((f) => /late-seen/.test(path.basename(f.file))), []);
  fs.writeFileSync(oldest, Buffer.from([0xfe, 0xff, 0x41]));
  assert.equal(Buffer.from([0xff, 0xfe, 0x41]).toString('utf8'), Buffer.from([0xfe, 0xff, 0x41]).toString('utf8'), '전제: 같은 문자열로 디코딩');
  assert.ok(store.tampered(fp2).some((f) => f.file === store.baseFile(s.t.id)), '다른 바이트의 재손상은 다시 드러남');
});
