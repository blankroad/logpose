// L17 적대적 리뷰에서 나온 결함: 실패한 검사·넘어온 수정이 READY로 새는 것, 합치기에서 내용이 깨지거나 원본이 지워지는 것, 에이전트의 끝을 놓치는 것.
// 에이전트는 가짜(test/fake-agent.js) — 실제 LLM을 부르지 않는다. 합치기 시험은 실제 git과 파일 시스템으로 본다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as D from '../src/derive.js';
import * as E from '../src/engine.js';
import * as G from '../src/git.js';
import { runProcess } from '../src/proc.js';
import { buildPrompt, validateResult } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { load, save } from '../src/store.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { alive, allMet, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';
import { runScenario } from './v2-fixture.js';

const COND = [
  { id: 'C1', text: 'a 기능', verify: 'review' },
  { id: 'C2', text: 'b 기능', verify: 'review' },
  { id: 'C3', text: '검사 통과', verify: 'check' },
];
const plan = (over = {}) => ({
  goal: '두 기능을 만든다', direction: ['따로', '합친 결과로 판정'], notGoals: ['드문 입력'], approach: '두 팀', alternatives: [{ shape: '한 팀', whyNot: '느리다' }],
  files: [{ path: 'a.txt', why: 'C1' }, { path: 'b.txt', why: 'C2' }],
  steps: [{ conditions: ['C1', 'C2', 'C3'], change: '쓴다', verify: '검사' }],
  risks: [], questions: [], size: 'medium', rounds: 2, split: '둘로',
  teams: [{ name: 'a', conditions: ['C1'], files: ['a.txt'], why: '' }, { name: 'b', conditions: ['C2'], files: ['b.txt'], why: '' }],
  ...over,
});
const met = (ids, over = {}) => ({ result: { ...allMet(ids), ...over } });
const impl = (summary, write, changedFiles = Object.keys(write)) => ({ result: { ...implOk(summary), changedFiles }, write });
const scenario = (extra = {}) => ({
  plan: { result: plan() },
  'impl:a': impl('a 구현', { 'a.txt': 'a\n' }),
  'impl:b': impl('b 구현', { 'b.txt': 'b\n' }),
  'rev1:a': met(['C1', 'C3']), 'rev2:a': met(['C1', 'C3']), 'rev1:b': met(['C2', 'C3']), 'rev2:b': met(['C2', 'C3']),
  rev1: met(['C1', 'C2', 'C3']), rev2: met(['C1', 'C2', 'C3']),
  med: { result: medNone() },
  ...extra,
});
const readArgs = (env) => fs.readFileSync(env.FAKE_ARGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
/** 계획 → 승인 → 두 팀 → 합치기 → 전체 검증 */
async function ran(sc, { approve = {}, task = {}, files = {} } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  if (Object.keys(files).length) {
    for (const [p, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
      fs.writeFileSync(path.join(repo, p), c);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');
  }
  const env = setupFake(root, sc);
  const dataDir = env.LOGPOSE_DATA;
  const base = taskFile(repo);
  const { id } = E.createTask(taskFile(repo, { conditions: COND, roles: { ...base.roles, plan: { kind: 'claude', model: 'claude-opus-5-5' } }, limits: { callTimeoutMin: 1 }, ...task }), { dataDir });
  const planned = await E.runTask(id, { dataDir });
  assert.equal(planned.status, 'PLANNED', JSON.stringify(planned.blocked));
  E.approveTask(id, approve, { dataDir });
  return { repo, env, dataDir, id, st: await E.runTask(id, { dataDir }) };
}
/** 저장소에서 파일을 바꿔 tree로 뜨고 되돌린다. ops: { 경로: 내용 | null(지움) } 또는 (repo) => void */
function treeWith(repo, ops) {
  if (typeof ops === 'function') ops(repo);
  else {
    for (const [p, c] of Object.entries(ops)) {
      const abs = path.join(repo, p);
      if (c === null) fs.rmSync(abs);
      else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, c);
      }
    }
  }
  const t = G.snapshot(repo);
  git(repo, 'reset', '-q', '--hard');
  git(repo, 'clean', '-qfd');
  return t;
}
function baseRepo(files) {
  const repo = makeRepo(path.join(tmpdir(), 'repo'));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), c);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  return { repo, base: G.snapshot(repo) };
}
const show = (repo, tree, p) => git(repo, 'show', `${tree}:${p}`);

// ───────────── 에이전트의 끝 ─────────────

test('리더가 끝났는데 그룹을 떠난 자손이 출력 파이프를 쥐고 있어도 곧 끝나고, 시간 초과가 아니라 리더의 결과를 돌려준다', { skip: process.platform === 'win32' }, async (t) => {
  const pidFile = path.join(tmpdir(), 'pid');
  const code = `const { spawn } = require('child_process');
    const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();
    process.stdout.write('결과', () => process.exit(0));`;
  t.after(() => {
    try {
      process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
    } catch {}
  });
  const t0 = Date.now();
  // 한도(1.5초)가 마무리 대기(2초)보다 짧아도 리더는 한도 안에 끝났다
  const r = await runProcess({ bin: process.execPath, args: ['-e', code], cwd: tmpdir(), timeoutMs: 1500, capture: true });
  assert.ok(Date.now() - t0 < 10_000, `${Date.now() - t0}ms`);
  assert.deepEqual([r.code, r.timedOut, r.aborted, r.reaped, r.out, r.stdoutAll], [0, false, false, true, '결과', '결과']);
  assert.ok(alive(Number(fs.readFileSync(pidFile, 'utf8'))), '자손은 정말로 살아서 파이프를 쥐고 있었다');
});

// ───────────── 검사 관문 ─────────────

const held = (extra = {}) => ({
  impl: { result: implOk() },
  'rev1:1': met(['C1', 'C2', 'C3', 'C4'], { verdict: 'changes', findings: [{ ...finding('x', 'C4', 'blocking', '검사 실패'), criterion: 'c' }] }),
  rev1: met(['C1', 'C2', 'C3', 'C4']),
  rev2: met(['C1', 'C2', 'C3', 'C4']),
  'med:1': { result: { decisions: [{ finding: 'R1-1-1', decision: 'hold', criterion: null, reason: '환경 확인 필요' }], fixes: [], summary: '보류' } },
  med: { result: medNone() },
  ...extra,
});

test('검사가 실패했는데 중재가 보류하면 READY가 아니라 다음 회차 수정으로 — 고치면 READY', async () => {
  const { st, env } = await runScenario(held({ fix: impl('고침', { 'ok.txt': '1\n' }) }), { check: 'test -f ok.txt || { echo 파일없음; exit 3; }' });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(st.rounds.map((r) => r.outcome), ['next', 'READY']);
  const p = readArgs(env).find((a) => a.role === 'fix').prompt;
  assert.match(p, /### 검사 실패 \(고칠 항목\)[\s\S]*exit 3[\s\S]*파일없음/);
  const med = readArgs(env).find((a) => a.role === 'med').prompt;
  assert.match(med, /검사가 실패한 회차는 통합 준비됨이 되지 않는다/);
  const r2 = V.taskDetail(st).rounds[1];
  assert.equal(r2.aimed.check.exit, 3);
  assert.match(R.roundText(V.taskDetail(st), r2), /풀려던 것: 실패한 검사 \(exit 3\)/);
});

test('검사가 끝까지 실패하면 LIMIT이고, 남은 것에 검사 실패가 보인다', async () => {
  const { st } = await runScenario(held(), { check: 'exit 3', limits: { maxRounds: 1 } });
  assert.equal(st.status, 'LIMIT');
  const d = V.taskDetail(st);
  assert.deepEqual(d.remaining.toReady.check, { round: 1, call: st.rounds[0].check, exit: 3 });
  assert.match(d.headline.waiting, /차단 지적 0건 · 검사 실패 \(exit 3\)이 남음/);
  assert.match(d.headline.end.full, /남은 수정 0건 · 검사 실패 \(exit 3\)/);
  assert.match(R.remainingLists(d), /실패한 검사 \(exit 3\)/);
});

test('팀 사본의 검사 실패는 팀을 붙잡지 않는다(다른 팀 몫) — 합친 뒤에만 관문이 선다', async () => {
  // 두 파일이 다 있어야 통과: 팀 단계에서는 둘 다 실패, 합치면 통과
  const both = await ran(scenario(), { task: { check: 'test -f a.txt && test -f b.txt' } });
  assert.equal(both.st.status, 'READY', JSON.stringify(both.st.blocked));
  assert.deepEqual(both.st.teams.map((t) => [t.outcome, t.rounds.length]), [['READY', 1], ['READY', 1]]);
  const rev = readArgs(both.env).find((a) => a.team === 'a' && a.role === 'rev1').prompt;
  assert.match(rev, /다른 팀 몫 때문에 실패할 수 있다/);
  assert.match(rev, /차단 지적\(c\)으로 낸다\(다른 팀 몫이 없어 실패한 것은 빼고\)/);
  // 합쳐야만 실패: 팀은 통과, 전체 검사는 실패 → READY가 아니다
  const clash = await ran(scenario(), { task: { check: 'test ! -f a.txt || test ! -f b.txt' }, approve: { limits: { maxRounds: 1 } } });
  assert.equal(clash.st.status, 'LIMIT');
});

// ───────────── 팀에서 넘어온 수정 ─────────────

const F = { ...finding('f1', 'C1'), goalImpact: 'breaks', goalWhy: '깨뜨림' };
const carried = (extra = {}) =>
  scenario({
    'rev1:a': met(['C1', 'C3'], { verdict: 'changes', findings: [F] }),
    'med:a': { result: { decisions: [{ finding: 'a:R1-1-1', decision: 'fix', criterion: 'a', reason: '누락' }], fixes: [{ id: 'F1', findings: ['a:R1-1-1'], condition: 'C1', instruction: 'a.txt에 줄을 더한다' }], summary: '1건' } },
    'med:b': { result: medNone() },
    ...extra,
  });
const unfixed = { rechecks: [{ fix: 'a:F1', status: 'unfixed', evidence: '그대로다' }] };
const refix = { result: { decisions: [{ finding: 'a:R1-1-1', decision: 'fix', criterion: 'a', reason: '아직 남음' }], fixes: [{ id: 'F1', findings: ['a:R1-1-1'], condition: 'C1', instruction: 'a.txt에 줄을 더한다' }], summary: '1건' } };
const oneRound = { approve: { limits: { maxRounds: 1 } } };

test('팀에서 넘어온 수정이 안 고쳐졌는데 중재가 판정을 빠뜨리면 형식 오류 — READY로 새지 않는다', async () => {
  const { st } = await ran(carried({ 'rev1:1': met(['C1', 'C2', 'C3'], unfixed), 'rev2:1': met(['C1', 'C2', 'C3'], unfixed) }), oneRound);
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.match(st.blocked.reason, /지적 a:R1-1-1의 판정이 없음/);
});

test('팀에서 넘어온 지적을 전체 중재가 fix로 다시 낼 수 있고, 한도면 LIMIT·남은 수정으로 보인다', async () => {
  const { st, env } = await ran(carried({ 'rev1:1': met(['C1', 'C2', 'C3'], unfixed), 'rev2:1': met(['C1', 'C2', 'C3'], unfixed), 'med:1': refix }), oneRound);
  assert.equal(st.status, 'LIMIT', JSON.stringify(st.blocked));
  const med = readArgs(env).find((a) => !a.team && a.role === 'med').prompt;
  assert.match(med, /반드시 판정할 지적[^\n]*: a:R1-1-1/);
  const d = V.taskDetail(st);
  assert.deepEqual(d.remaining.toReady.openFixes.map((l) => l.id), ['a:R1-1-1']);
  assert.equal(d.conditions.find((c) => c.id === 'C1').now.status, 'unmet');
  const rows = d.findings.filter((f) => f.id === 'a:R1-1-1');
  assert.deepEqual(rows.map((f) => [f.team, f.now]), [['a', 'open']], '지적 행은 하나');
});

test('넘어온 수정을 다음 회차에 고치면 READY이고, 팀 지적도 해결로 보인다', async () => {
  const fixed = { rechecks: [{ fix: 'F1', status: 'fixed', evidence: '있다' }] };
  const limited = carried({
    'rev1:1': met(['C1', 'C2', 'C3'], unfixed), 'rev2:1': met(['C1', 'C2', 'C3'], unfixed), 'med:1': refix,
    'rev1:2': met(['C1', 'C2', 'C3'], fixed), 'rev2:2': met(['C1', 'C2', 'C3'], fixed),
    'fix:a': impl('a 고침', { 'a.txt': 'a\n그대로\n' }),
    'rev1:a:2': met(['C1', 'C3'], { verdict: 'changes', findings: [F] }),
    'med:a:2': { result: { ...refix.result, decisions: [{ ...refix.result.decisions[0], finding: 'a:R1-2-1' }], fixes: [{ ...refix.result.fixes[0], findings: ['a:R1-2-1'] }] } },
    fix: impl('고침', { 'a.txt': 'a\n더함\n' }),
  });
  limited['med:1'] = { result: { ...refix.result, decisions: [{ ...refix.result.decisions[0], finding: 'a:R1-2-1' }], fixes: [{ ...refix.result.fixes[0], findings: ['a:R1-2-1'] }] } };
  const { st } = await ran(limited, { approve: { limits: { maxRounds: 2 } } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(st.teams.map((t) => t.outcome), ['LIMIT', 'READY']);
  const row = V.taskDetail(st).findings.find((f) => f.id === 'a:R1-2-1');
  assert.deepEqual([row.now, row.nowLabel], ['resolved', '해결 확인']);
});

test('재확인에서 고쳐진 넘어온 지적은 판정하지 않아도 되고, 수정 id로 가리키면 지적 id를 알려 준다', () => {
  const ctx = { task: { conditions: COND }, round: 1, goal: { text: 'g' }, findings: [{ id: 'a:R1-1-1', team: 'a', goalImpact: 'breaks', optional: true }] };
  const none = { brief: '', decisions: [], fixes: [], summary: '' };
  assert.equal(validateResult('med', none, ctx).ok, true);
  assert.equal(validateResult('med', none, { ...ctx, findings: [{ ...ctx.findings[0], optional: false }] }).ok, false);
  const bad = validateResult('med', { ...none, decisions: [{ finding: 'a:F1', decision: 'fix', criterion: 'a', brief: '', reason: '' }] }, ctx);
  assert.match(bad.errors.join('\n'), /지적 id로 가리킨다: a:R1-1-1/);
});

// ───────────── 합치기 ─────────────

test('두 팀이 합친 파일도 Git 변환을 거친다: UTF-16은 깨지지 않고 eol=crlf는 CRLF로 펼쳐진다', () => {
  const utf16 = (s) => Buffer.from(s, 'utf16le');
  const { repo, base } = baseRepo({ '.gitattributes': 'config.rc text working-tree-encoding=UTF-16LE\n*.bat text eol=crlf\n', 'config.rc': utf16('a\nb\nc\n'), 'run.bat': 'a\r\nb\r\nc\r\n' });
  const ta = treeWith(repo, { 'config.rc': utf16('A\nb\nc\n'), 'run.bat': 'A\r\nb\r\nc\r\n' });
  const tb = treeWith(repo, { 'config.rc': utf16('a\nb\nC\n'), 'run.bat': 'a\r\nb\r\nC\r\n' });
  const m = G.mergeTrees(repo, base, [{ name: 'a', tree: ta }, { name: 'b', tree: tb }]);
  assert.deepEqual(m.conflicts, []);
  assert.equal(fs.readFileSync(path.join(repo, 'config.rc')).toString('utf16le'), 'A\nb\nC\n');
  assert.equal(fs.readFileSync(path.join(repo, 'run.bat'), 'utf8'), 'A\r\nb\r\nC\r\n');
  assert.equal(show(repo, G.snapshot(repo), 'config.rc'), 'A\nb\nC');
});

test('UTF-16 파일의 충돌 표식도 잡는다', () => {
  const utf16 = (s) => Buffer.from(s, 'utf16le');
  const { repo, base } = baseRepo({ '.gitattributes': 'config.rc text working-tree-encoding=UTF-16LE\n', 'config.rc': utf16('a\n') });
  const trees = [treeWith(repo, { 'config.rc': utf16('A\n') }), treeWith(repo, { 'config.rc': utf16('B\n') })];
  const m = G.mergeTrees(repo, base, trees.map((tree, i) => ({ name: 'ab'[i], tree })));
  assert.deepEqual(m.conflicts.map((x) => x.kind), ['content']);
  assert.deepEqual(G.conflictMarked(repo, { base, trees, paths: ['config.rc'] }), ['config.rc']);
});

test('폴더를 원본을 가리키는 심볼릭 링크로 바꾼 팀이 있어도, 합치기와 다시 합치기가 링크 너머 파일을 건드리지 않는다', { skip: process.platform === 'win32' }, () => {
  const origin = path.join(tmpdir(), 'origin-src');
  fs.mkdirSync(origin);
  fs.writeFileSync(path.join(origin, 'pin.c'), 'user content\n');
  const { repo, base } = baseRepo({ 'src/pin.c': 'x\n', 'b.txt': 'b\n' });
  const ta = treeWith(repo, (r) => {
    fs.rmSync(path.join(r, 'src'), { recursive: true });
    fs.symlinkSync(origin, path.join(r, 'src'));
  });
  const tb = treeWith(repo, { 'b.txt': 'B\n' });
  const teams = [{ name: 'a', tree: ta }, { name: 'b', tree: tb }];
  for (let k = 0; k < 2; k++) {
    const m = G.mergeTrees(repo, base, teams);
    assert.deepEqual(m.conflicts, []);
    G.stagePaths(repo, [...m.files.map((x) => x.path), ...m.gone]);
    assert.equal(fs.readFileSync(path.join(origin, 'pin.c'), 'utf8'), 'user content\n', `${k + 1}번째`);
  }
  assert.deepEqual(G.changes(repo, base, G.snapshot(repo)), [{ status: 'M', path: 'b.txt' }, { status: 'A', path: 'src' }, { status: 'D', path: 'src/pin.c' }]);
});

test('대소문자만 다른 새 파일을 두 팀이 만들면 한 이름으로 모아 충돌로 — 어느 쪽 내용도 사라지지 않는다', (t) => {
  const { repo, base } = baseRepo({ 'x.txt': 'x\n' });
  if (git(repo, 'config', '--default', 'false', 'core.ignorecase') !== 'true') return t.skip('대소문자를 구별하는 파일 시스템');
  const ta = treeWith(repo, { 'Config.h': '#define A\n' });
  const tb = treeWith(repo, { 'config.h': '#define B\n' });
  const m = G.mergeTrees(repo, base, [{ name: 'a', tree: ta }, { name: 'b', tree: tb }]);
  assert.deepEqual(m.conflicts, [{ path: 'Config.h', kind: 'case', teams: ['a', 'b'], paths: ['Config.h', 'config.h'] }]);
  const text = fs.readFileSync(path.join(repo, 'Config.h'), 'utf8');
  assert.match(text, /#define A[\s\S]*#define B/);
  G.stagePaths(repo, [...m.files.map((x) => x.path), ...m.gone]);
  assert.deepEqual(G.changes(repo, base, G.snapshot(repo)), [{ status: 'A', path: 'Config.h' }], '결과 tree에는 한 이름만');
  const p = buildPrompt('resolve', { task: { ...taskFile(repo), nonScope: [] }, round: 1, merge: { conflicts: m.conflicts, teams: ['a', 'b'].map((name, i) => ({ name, conditions: [], summary: '', files: [], ref: `refs/logpose/teams/${i + 1}` })) } });
  assert.match(p, /git show refs\/logpose\/teams\/2:config\.h/);
});

test('한 팀은 지우고 두 팀은 다르게 고치면 고친 둘을 먼저 합친다', () => {
  const { repo, base } = baseRepo({ 'x.txt': '1\n2\n3\n4\n5\n' });
  const trees = [treeWith(repo, { 'x.txt': null }), treeWith(repo, { 'x.txt': 'B\n2\n3\n4\n5\n' }), treeWith(repo, { 'x.txt': '1\n2\n3\n4\nC\n' })];
  const m = G.mergeTrees(repo, base, trees.map((tree, i) => ({ name: 'abc'[i], tree })));
  assert.deepEqual(m.conflicts, [{ path: 'x.txt', kind: 'delete', teams: ['a', 'b', 'c'] }]);
  assert.equal(fs.readFileSync(path.join(repo, 'x.txt'), 'utf8'), 'B\n2\n3\n4\nC\n');
});

test('속성으로 병합을 막은 파일(*.hex binary)은 줄 단위로 섞지 않고 충돌로, 따옴표·역슬래시가 든 이름의 변경은 빠지지 않는다', { skip: process.platform === 'win32' }, () => {
  const { repo, base } = baseRepo({ '.gitattributes': '*.hex binary\n', 'fw.hex': '1\n2\n3\n', 'pin"out.h': 'v1\n' });
  const ta = treeWith(repo, { 'fw.hex': 'A\n2\n3\n', 'pin"out.h': 'v2\n', 'a\\b.txt': 'n\n' });
  const tb = treeWith(repo, { 'fw.hex': '1\n2\nB\n' });
  const m = G.mergeTrees(repo, base, [{ name: 'a', tree: ta }, { name: 'b', tree: tb }]);
  assert.deepEqual(m.conflicts, [{ path: 'fw.hex', kind: 'binary', teams: ['a', 'b'] }]);
  assert.equal(fs.readFileSync(path.join(repo, 'fw.hex'), 'utf8'), 'A\n2\n3\n');
  assert.equal(fs.readFileSync(path.join(repo, 'pin"out.h'), 'utf8'), 'v2\n');
  assert.equal(fs.readFileSync(path.join(repo, 'a\\b.txt'), 'utf8'), 'n\n');
});

test('충돌 표식: 다른 파일로 옮기거나 가운데 줄만 남겨도 잡고, 원래 있던 표식 모양의 줄은 세지 않는다', () => {
  const doc = '제목\n=======\n<<<<<<< HEAD\n예시\n>>>>>>> other\n끝\n';
  const { repo, base } = baseRepo({ 'doc.md': doc });
  const trees = [treeWith(repo, { 'doc.md': doc.replace('끝', 'A') }), treeWith(repo, { 'doc.md': doc.replace('끝', 'B') })];
  G.mergeTrees(repo, base, trees.map((tree, i) => ({ name: 'ab'[i], tree })));
  const left = () => G.conflictMarked(repo, { base, trees, paths: ['doc.md'] });
  const write = (p, c) => fs.writeFileSync(path.join(repo, p), c);
  assert.deepEqual(left(), ['doc.md']);
  write('NOTES.md', fs.readFileSync(path.join(repo, 'doc.md')));
  write('doc.md', doc.replace('끝', 'A와 B'));
  assert.deepEqual(left(), ['NOTES.md'], '옮긴 표식');
  fs.rmSync(path.join(repo, 'NOTES.md'));
  assert.deepEqual(left(), [], '원래 있던 줄만 남음');
  write('doc.md', doc.replace('끝', 'A\n=======\nB'));
  assert.deepEqual(left(), ['doc.md'], '가운데 줄');
});

test('표식이 없는 충돌(바이너리)은 파일마다 어떻게 풀었는지 적어야 통과하고, 지시문에 두 팀 내용의 위치가 있다', async () => {
  const bin = (x) => `\u0000${x}`;
  const sc = scenario({
    'impl:a': impl('a', { 'a.txt': 'a\n', 'asset.bin': bin('alpha') }),
    'impl:b': impl('b', { 'b.txt': 'b\n', 'asset.bin': bin('beta') }),
    'resolve:1:1': { result: { ...implOk('아무것도 안 함'), resolutions: [] } },
    'resolve:1:2': { result: { ...implOk('b 것을 씀'), resolutions: [{ path: 'asset.bin', how: '팀 b 것이 새 형식이라 b를 씀' }] }, write: { 'asset.bin': bin('beta') } },
  });
  const { st, env } = await ran(sc);
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const rs = st.calls.filter((c) => c.role === 'resolve');
  assert.deepEqual(rs.map((c) => c.status), ['invalid', 'ok']);
  assert.match(rs[0].error, /충돌 파일 asset\.bin를 어떻게 풀었는지가 없음/);
  const p = readArgs(env).find((a) => a.role === 'resolve').prompt;
  for (const n of [1, 2]) {
    assert.ok(p.includes(`git show refs/logpose/teams/${n}:asset.bin`));
    assert.equal(git(st.workspace, 'show', `refs/logpose/teams/${n}:asset.bin`), bin(n === 1 ? 'alpha' : 'beta'), '적힌 명령으로 읽힌다');
  }
  assert.match(readArgs(env).find((a) => !a.team && a.role === 'rev1').prompt, /asset\.bin \(팀 a, b\): 팀 b 것이 새 형식이라/);
});

test('팀마다 다르게 생긴 검사 산출물은 충돌로 보지 않고 뺀다 — 팀이 바꿨다고 적은 파일은 빼지 않는다', async () => {
  const check = 'mkdir -p build && pwd > build/where.txt';
  const { st, env } = await ran(scenario(), { task: { check } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(st.merge.conflicts, []);
  assert.equal(st.calls.some((c) => c.role === 'resolve'), false, '유료 충돌 해결을 부르지 않는다');
  const m = st.calls.find((c) => c.role === 'merge').result;
  assert.deepEqual(m.dropped, ['build/where.txt']);
  assert.match(m.summary, /검사 명령이 만든 새 파일 1개는 팀마다 내용이 달라 뺌\(build\/where\.txt\)/);
  assert.match(readArgs(env).find((a) => !a.team && a.role === 'rev1').prompt, /합치기에서 뺀 새 파일[^\n]*build\/where\.txt/);
  // 적은 파일은 그대로 충돌
  const said = await ran(scenario({ 'impl:a': impl('a', { 'a.txt': 'a\n' }, ['a.txt', 'build/']), resolve: impl('풀음', { 'build/where.txt': 'x\n' }) }), { task: { check } });
  assert.deepEqual(said.st.merge.conflicts.map((x) => x.path), ['build/where.txt']);
  // 검사가 쓰지 않은 파일은 적는 것을 잊었어도 빼지 않고 충돌로 넘긴다
  const forgot = await ran(scenario({ 'impl:a': impl('a', { 'a.txt': 'a\n', 'new.txt': 'A\n' }, []), 'impl:b': impl('b', { 'b.txt': 'b\n', 'new.txt': 'B\n' }, []), resolve: impl('풀음', { 'new.txt': 'A B\n' }) }), { task: { check } });
  assert.deepEqual(forgot.st.merge.conflicts.map((x) => x.path), ['new.txt']);
  assert.equal(fs.readFileSync(path.join(forgot.st.workspace, 'new.txt'), 'utf8'), 'A B\n');
});

test('계획 지시문: 검사가 여러 팀의 결과를 함께 필요로 하면 나누지 않는다', () => {
  const task = { ...taskFile('/x', { conditions: COND }), nonScope: [], maxTeams: 3 };
  assert.match(buildPrompt('plan', { task, round: 0 }), /검사가 여러 팀의 결과가 함께 있어야만 통과하면[^\n]*C 펌웨어[^\n]*나누지 않는다/);
});

// ───────────── 팀 안에서 남은 보류·기록 지적 ─────────────

const LP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'logpose', 'scripts', 'lp.mjs');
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
const gi = (f, goalImpact) => ({ ...f, goalImpact, goalWhy: '이유' });
const dec = (finding, decision, reason) => ({ finding, decision, criterion: null, brief: reason, reason });
/** 중재가 판정하지 않은 지적을 만든다(중재 반환에서 그 판정을 뺀 저장 상태 — 판정이 없어도 되던 이전 기록) */
function undecide(st, team, ids) {
  const c = st.calls.find((x) => x.team === team && x.role === 'med' && x.status === 'ok');
  c.result.decisions = c.result.decisions.filter((d) => !ids.includes(d.finding));
}
/** 팀 a 1회차: 차단 둘(보류·기록), 비차단·범위 밖 하나씩(기록 — 시험에서 판정을 빼 판정 없는 것으로). 팀 b 1회차: 비차단 하나(보류). 전체 1회차: 비차단 하나(기록) */
const leftovers = () =>
  scenario({
    'rev1:a': met(['C1', 'C3'], { verdict: 'changes', findings: [gi(finding('h', 'C1', 'blocking', '보류할 것'), 'breaks'), gi(finding('r', 'C1', 'blocking', '기록할 것'), 'breaks'), gi(finding('n', 'C1', 'nonblocking', '작은 것'), 'minor')] }),
    'rev2:a': met(['C1', 'C3'], { findings: [gi({ ...finding('o', null, 'outOfScope', '다른 모듈'), criterion: null }, 'none')] }),
    'med:a': { result: { brief: '보류·기록', decisions: [dec('a:R1-1-1', 'hold', '사용자 결정'), dec('a:R1-1-2', 'record', '기록만'), dec('a:R1-1-3', 'record', '작다'), dec('a:R2-1-1', 'record', '범위 밖')], fixes: [], summary: '보류 1·기록 3' } },
    'rev1:b': met(['C2', 'C3'], { findings: [gi(finding('m', 'C2', 'nonblocking', 'b 작은 것'), 'minor')] }),
    'med:b': { result: { ...medNone(), decisions: [dec('b:R1-1-1', 'hold', 'b 결정')] } },
    rev2: met(['C1', 'C2', 'C3'], { findings: [gi(finding('w', 'C2', 'nonblocking', '전체 작은 것'), 'minor')] }),
    med: { result: { ...medNone(), decisions: [dec('R2-1-1', 'record', '전체 기록')] } },
  });
const cols = (o) => o.map((l) => [l.id, l.why, l.team, l.stage, l.round, l.source]);

test('L17 C1: 팀 중재의 보류·기록과 판정 없는 비차단·범위 밖 지적이 남은 것(조건 밖)에 팀·단계와 함께 나오고, lp status 표에서 출처로 구분된다', async () => {
  const { st: ran1, dataDir, id } = await ran(leftovers());
  assert.equal(ran1.status, 'READY', JSON.stringify(ran1.blocked));
  // 판정한 것: 보류·기록이 팀 이름·단계와 함께, 전체 검증 것은 stage 'all'
  const d1 = V.taskDetail(ran1);
  assert.deepEqual(cols(d1.remaining.outside), [
    ['a:R1-1-1', 'hold', 'a', 'team', 1, 'rev1'],
    ['a:R1-1-2', 'record', 'a', 'team', 1, 'rev1'],
    ['a:R1-1-3', 'record', 'a', 'team', 1, 'rev1'],
    ['a:R2-1-1', 'record', 'a', 'team', 1, 'rev2'],
    ['b:R1-1-1', 'hold', 'b', 'team', 1, 'rev1'],
    ['R2-1-1', 'record', null, 'all', 1, 'rev2'],
  ]);
  // 중재가 판정하지 않은 비차단·범위 밖 지적(판정을 뺀 저장 상태)
  const st = load(dataDir, id);
  undecide(st, 'a', ['a:R1-1-3', 'a:R2-1-1']);
  save(dataDir, st);
  const d = V.taskDetail(st);
  assert.deepEqual(cols(d.remaining.outside), [
    ['a:R1-1-1', 'hold', 'a', 'team', 1, 'rev1'],
    ['a:R1-1-2', 'record', 'a', 'team', 1, 'rev1'],
    ['a:R1-1-3', 'nonblocking', 'a', 'team', 1, 'rev1'],
    ['a:R2-1-1', 'outOfScope', 'a', 'team', 1, 'rev2'],
    ['b:R1-1-1', 'hold', 'b', 'team', 1, 'rev1'],
    ['R2-1-1', 'record', null, 'all', 1, 'rev2'],
  ]);
  assert.equal(d.remaining.outside[0].say.full, '보류할 것', '짝(withSay)도 붙는다');
  assert.equal(d.remaining.outside[0].decision.say.full, '사용자 결정');
  // C3: now·toReady는 전체 검증 보기 그대로
  const left = D.remaining(D.mainView(st));
  assert.deepEqual(d.remaining.now, left.now);
  assert.deepEqual({ ...d.remaining.toReady, openFixes: [] }, { ...left.toReady, openFixes: [] });
  assert.deepEqual(d.remaining.toReady.openFixes.map((l) => l.id), left.toReady.openFixes.map((l) => l.id));
  const srv = await startServer({ port: 0, dataDir });
  try {
    const a = await lp(srv.port, 'status', id);
    assert.equal(a.code, 0, a.err);
    const sec = a.out.slice(a.out.indexOf('남은 것 — 조건 밖으로 남는 것'));
    assert.match(sec, /a:R1-1-1\s+C1\s+보류\s+팀 a 1회차 검증1\s+보류할 것/);
    assert.match(sec, /a:R1-1-2\s+C1\s+기록만\s+팀 a 1회차 검증1\s+기록할 것/);
    assert.match(sec, /a:R1-1-3\s+C1\s+비차단\s+팀 a 1회차 검증1\s+작은 것/);
    assert.match(sec, /a:R2-1-1\s+-\s+범위 밖\s+팀 a 1회차 검증2\s+다른 모듈/);
    assert.match(sec, /b:R1-1-1\s+C2\s+보류\s+팀 b 1회차 검증1\s+b 작은 것/);
    assert.match(sec, /\nR2-1-1\s+C2\s+기록만\s+전체 1회차 검증2\s+전체 작은 것/);
  } finally {
    srv.close();
  }
});

test('L17 C2: 팀에서 수정으로 넘어온 지적은 전체 검증 중재의 판정으로만 한 번 — 팀에서 fix로 판정된 것은 팀 항목으로 나오지 않는다', async () => {
  const twice = carried({
    'rev1:1': met(['C1', 'C2', 'C3'], unfixed), 'rev2:1': met(['C1', 'C2', 'C3'], unfixed),
    'med:1': { result: { brief: '보류', decisions: [{ finding: 'a:R1-1-1', decision: 'hold', criterion: 'a', reason: '사용자 결정' }], fixes: [], summary: '보류' } },
  });
  const { st, dataDir, id } = await ran(twice, oneRound);
  assert.deepEqual(st.teams.map((t) => t.outcome), ['LIMIT', 'READY']);
  const out = V.taskDetail(st).remaining.outside;
  assert.deepEqual(cols(out.filter((l) => l.id === 'a:R1-1-1')), [['a:R1-1-1', 'hold', 'a', 'all', 1, 'rev1']]);
  assert.equal(out.length, 1);
  const srv = await startServer({ port: 0, dataDir });
  try {
    const a = await lp(srv.port, 'status', id);
    assert.equal(a.code, 0, a.err);
    assert.match(a.out.slice(a.out.indexOf('남은 것 — 조건 밖으로 남는 것')), /a:R1-1-1\s+C1\s+보류\s+팀 a 1회차 검증1 → 전체 1회차 중재/);
  } finally {
    srv.close();
  }
  // 전체 중재도 fix로 다시 내면 남은 수정이고, 조건 밖에는 없다(팀의 fix 판정도 팀 항목으로 나오지 않는다)
  const re = await ran(carried({ 'rev1:1': met(['C1', 'C2', 'C3'], unfixed), 'rev2:1': met(['C1', 'C2', 'C3'], unfixed), 'med:1': refix }), oneRound);
  const d = V.taskDetail(re.st);
  assert.deepEqual(d.remaining.toReady.openFixes.map((l) => l.id), ['a:R1-1-1']);
  assert.deepEqual(d.remaining.outside, []);
  assert.deepEqual(D.teamOutside(re.st), [], '팀에서 fix로 판정된 지적은 팀 항목이 아니다');
});

test('L17: 팀 2회차 검증2가 찾은 지적을 전체 1회차 중재가 보류하면 출처에 찾은 곳과 판정한 곳이 나뉘어 나오고, 지적 표의 출처와 같다', async () => {
  const late = { result: { decisions: [{ finding: 'a:R2-2-1', decision: 'fix', criterion: 'a', reason: '늦은 누락' }], fixes: [{ id: 'F1', findings: ['a:R2-2-1'], condition: 'C1', instruction: 'a.txt에 줄을 더한다' }], summary: '1건' } };
  const { st, dataDir, id } = await ran(carried({
    'fix:a': impl('a 수정', { 'a.txt': 'a\nb\n' }),
    'rev1:a:2': met(['C1', 'C3'], { rechecks: [{ fix: 'F1', status: 'fixed', evidence: '고침' }] }),
    'rev2:a:2': met(['C1', 'C3'], { verdict: 'changes', findings: [F], rechecks: [{ fix: 'F1', status: 'fixed', evidence: '고침' }] }),
    'med:a:2': late,
    'rev1:1': met(['C1', 'C2', 'C3'], unfixed), 'rev2:1': met(['C1', 'C2', 'C3'], unfixed),
    'med:1': { result: { brief: '보류', decisions: [{ finding: 'a:R2-2-1', decision: 'hold', criterion: 'a', reason: '사용자 결정' }], fixes: [], summary: '보류' } },
  }), { approve: { limits: { maxRounds: 2 } } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const srv = await startServer({ port: 0, dataDir });
  try {
    const a = await lp(srv.port, 'status', id);
    const [left, table] = a.out.slice(a.out.indexOf('남은 것 — 조건 밖으로 남는 것')).split('\n지적\n');
    assert.match(left, /a:R2-2-1\s+C1\s+보류\s+팀 a 2회차 검증2 → 전체 1회차 중재/);
    assert.match(table, /a:R2-2-1\s.*팀 a 2회차 검증2/);
  } finally {
    srv.close();
  }
});

test('L17 C3: 팀이 없는 작업의 조건 밖 항목에는 team·stage가 없고 출처는 지금 그대로', async () => {
  const { st } = await runScenario(held(), { check: 'true' });
  const d = V.taskDetail(st);
  assert.ok(d.remaining.outside.length > 0);
  for (const l of d.remaining.outside) assert.deepEqual(['team', 'stage'].filter((k) => k in l), []);
  assert.deepEqual(D.teamOutside(st), []);
});
