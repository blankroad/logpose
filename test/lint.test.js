// L1: 린트 마지막 관문(C1–C4, C6)과 적대적 검증(C5). 가짜 에이전트(test/fake-agent.js)와 가짜 린트(test/fake-lint.js)만 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as D from '../src/derive.js';
import { createTask, importTask, recover, requestAbort, retryTask, runTask } from '../src/engine.js';
import * as G from '../src/git.js';
import { compareLint, normalize, violationLines } from '../src/lint.js';
import { buildPrompt } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { callPath, lintStartDir, load } from '../src/store.js';
import { validateTask } from '../src/taskfile.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { esc } from '../ui/render.js';
import { alive, allMet, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir, validateResult, waitFor } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_LINT = path.join(here, 'fake-lint.js');
const LP = path.join(here, '..', 'skills', 'logpose', 'scripts', 'lp.mjs');

const START_OUT = 'src/a.c:3: misra-c2012-1.1 기존 위반\n';
const OLD_SHIFTED = 'src/a.c:7: misra-c2012-1.1 기존 위반';
const NEW = 'src/a.c:12:5: misra-c2012-10.4 새 위반';
const lintCmd = (log) => `"${process.execPath}" "${FAKE_LINT}" "${log}"`;
const roles = (st, r) => st.calls.filter((c) => r == null || c.round === r).map((c) => c.role);
const count = (st, role) => st.calls.filter((c) => c.role === role).length;

/** 시작 상태에 기존 위반 하나(lint-out.txt)가 있는 저장소로 작업을 만들어 끝까지 돌린다. lint: (기록 파일) → 린트 명령 */
async function runLint(scenario, over = {}, { lint = lintCmd, onStart } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'lint-out.txt'), START_OUT);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'lint');
  const env = setupFake(root, scenario);
  const log = path.join(root, 'lint.jsonl');
  const dataDir = env.LOGPOSE_DATA;
  const { id } = createTask(taskFile(repo, { lint: lint(log, root), ...over }), { dataDir });
  const p = runTask(id, { dataDir });
  if (onStart) await onStart({ id, dataDir, root });
  const st = await p;
  return { st, root, repo, dataDir, id, log, env, lints: () => readJsonl(log), args: () => readJsonl(env.FAKE_ARGS) };
}
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const base = (over = {}) => ({ impl: { result: implOk(), write: { 'lint-out.txt': START_OUT } }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() }, ...over });

// ───────────── C1: 작업 파일의 lint 필드 ─────────────
test('C1: lint는 선택 필드 — 비어 있지 않은 문자열만 받고, 잘못된 값(null 포함)은 lint 필드 오류, 생략하면 task에 키가 없다', () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  for (const bad of [null, '', '   ', 5, true, ['npm run lint'], { cmd: 'x' }]) {
    const v = validateTask(taskFile(repo, { lint: bad }));
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.deepEqual(v.errors.map((e) => e.field), ['lint'], JSON.stringify(bad));
    assert.ok(v.errors[0].message);
  }
  for (const v of [validateTask(taskFile(repo)), validateTask(taskFile(repo, { lint: undefined }))]) {
    assert.equal(v.ok, true);
    assert.equal(Object.hasOwn(v.task, 'lint'), false);
  }
  const v = validateTask(taskFile(repo, { lint: 'cppcheck --addon=misra .' }));
  assert.equal(v.ok, true);
  assert.equal(v.task.lint, 'cppcheck --addon=misra .');
});

test('C1: 서버는 잘못된 lint를 다른 필드처럼 400 필드 오류로 거부한다', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base());
  const srv = await startServer({ dataDir: env.LOGPOSE_DATA, port: 0 });
  t.after(() => srv.close());
  const post = (body) => fetch(`${srv.url}/api/tasks`, { method: 'POST', headers: { 'x-todo-client': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const r = await post(taskFile(repo, { lint: 42, check: '' }));
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.deepEqual(j.errors.map((e) => e.field).sort(), ['check', 'lint']);
  // FIX-2: 명시한 null도 잘못된 값이다 (생략만 "없음")
  const n = await post(taskFile(repo, { lint: null }));
  assert.equal(n.status, 400);
  assert.deepEqual((await n.json()).errors.map((e) => e.field), ['lint']);
  assert.equal((await (await fetch(`${srv.url}/api/tasks`)).json()).tasks.length, 0);
});

test('C1: lint가 없는 작업은 지금과 같다 — 린트 호출·상태 키·지시문·화면 표시가 없다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base());
  const { id } = createTask(taskFile(repo), { dataDir: env.LOGPOSE_DATA });
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.status, 'READY');
  assert.deepEqual(roles(st).sort(), ['check', 'impl', 'med', 'rev1', 'rev2']);
  assert.equal(Object.hasOwn(st, 'lintStart'), false);
  assert.equal(Object.hasOwn(st.task, 'lint'), false);
  assert.equal(Object.hasOwn(st.rounds[0], 'lint'), false);
  assert.deepEqual(Object.keys(D.remaining(st).toReady), ['waiting', 'openFixes']);
  assert.equal(Object.hasOwn(D.roundSummaries(st)[0].result, 'lint'), false);
  assert.equal(fs.existsSync(lintStartDir(env.LOGPOSE_DATA, id)), false);
  for (const a of readJsonl(env.FAKE_ARGS)) assert.doesNotMatch(a.prompt, /린트/);
  const d = V.taskDetail(st);
  assert.equal(d.lint, null);
  assert.doesNotMatch(R.nowBox(d), /린트/);
  assert.doesNotMatch(R.aside(d), /린트/);
});

// ───────────── C2: 관문 실행 ─────────────
test('C2: 중재가 고칠 것을 남기지 않으면 READY 전에 시작 상태 사본·격리 사본에서 같은 린트 명령을 돌리고 호출로 기록한다', async () => {
  const r = await runLint(base());
  const { st, dataDir, id } = r;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(roles(st).slice(-3), ['med', 'lintStart', 'lint']);
  const [l0, l1] = r.lints();
  assert.equal(r.lints().length, 2);
  // 시작 상태 사본: 격리 사본과 다른 폴더, 시작 상태 내용. 끝나면 지운다
  assert.equal(l0.cwd, lintStartDir(dataDir, id));
  assert.notEqual(l0.cwd, st.workspace);
  assert.equal(l0.out, START_OUT);
  assert.equal(l1.cwd, st.workspace);
  assert.equal(fs.existsSync(lintStartDir(dataDir, id)), false);
  // 시작 상태 사본은 격리 사본을 건드리지 않는다: worktree·ref가 그대로, 작업 트리가 회차 트리와 같다
  assert.equal(git(st.workspace, 'worktree', 'list').split('\n').length, 1);
  assert.equal(fs.existsSync(path.join(st.workspace, '.git', 'worktrees')), false);
  assert.equal(git(st.workspace, 'status', '--porcelain'), '');
  // 호출 기록: 셸 호출, 명령·출력 로그·결과 파일
  for (const c of st.calls.filter((x) => x.role.startsWith('lint'))) {
    assert.equal(c.kind, 'shell');
    assert.equal(c.status, 'ok');
    assert.equal(c.usd, 0);
    assert.equal(c.exit, 1, '위반이 있으면 0이 아닌 도구');
    assert.equal(fs.readFileSync(callPath(dataDir, id, c.n, 'prompt.txt'), 'utf8'), st.task.lint);
    assert.match(fs.readFileSync(callPath(dataDir, id, c.n, 'log'), 'utf8'), /misra-c2012-1\.1 기존 위반/);
    assert.ok(fs.existsSync(callPath(dataDir, id, c.n, 'json')));
  }
  const lint = st.calls.find((c) => c.role === 'lint');
  assert.equal(st.rounds[0].lint, lint.n);
  assert.equal(st.lintStart, st.calls.find((c) => c.role === 'lintStart').n);
  assert.deepEqual(lint.result.new, []);
  assert.equal(lint.result.existing, 1);
});

test('C2: 시작 상태 결과는 작업당 한 번 구해 다시 쓴다 (회차마다 결과 쪽만 다시)', async () => {
  const r = await runLint(
    base({
      impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n` } },
      fix: { result: implOk('린트 수정'), write: { 'lint-out.txt': START_OUT } },
    }),
  );
  const { st } = r;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(count(st, 'lintStart'), 1);
  assert.equal(count(st, 'lint'), 2);
  assert.equal(r.lints().length, 3);
  assert.deepEqual(roles(st, 2), ['fix', 'check', ...roles(st, 2).slice(2, 4), 'med', 'lint']);
});

test('C2: 린트 명령이 exit 127·126이면 BLOCKED(린트 명령 실행 불가), retry는 그 단계부터', async () => {
  // 127: 시작 상태 쪽에서. 표시 파일이 있는 동안만 127
  const marker = { path: null };
  const s = await runLint(base(), {}, {
    lint: (log, root) => {
      marker.path = path.join(root, 'fail127');
      fs.writeFileSync(marker.path, '');
      return `[ -f "${marker.path}" ] && exit 127; ${lintCmd(log)}`;
    },
  });
  assert.equal(s.st.status, 'BLOCKED');
  assert.equal(s.st.blocked.code, 'lint');
  assert.equal(s.st.blocked.label, '린트 명령 실행 불가');
  assert.equal(s.st.blocked.role, 'lintStart');
  assert.match(s.st.blocked.reason, /exit 127/);
  assert.equal(s.st.calls.at(-1).status, 'failed');
  assert.equal(V.taskDetail(s.st).lint.text, '아직 안 돎');
  fs.rmSync(marker.path);
  const st = await retryTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(count(st, 'impl'), 1);
  assert.equal(count(st, 'med'), 1);
  assert.equal(count(st, 'lintStart'), 2);
  assert.equal(count(st, 'lint'), 1);

  // 126: 결과 쪽(격리 사본에서 돌 때만, 표시 파일은 격리 사본 밖). retry는 시작 상태 결과를 다시 쓴다
  const m126 = { path: null };
  const u = await runLint(base(), {}, {
    lint: (log, root) => {
      m126.path = path.join(root, 'fail126');
      fs.writeFileSync(m126.path, '');
      return `case "$PWD" in *.lint-start) ;; *) [ -f "${m126.path}" ] && exit 126;; esac; ${lintCmd(log)}`;
    },
  });
  assert.equal(u.st.status, 'BLOCKED');
  assert.equal(u.st.blocked.code, 'lint');
  assert.equal(u.st.blocked.role, 'lint');
  assert.match(u.st.blocked.reason, /exit 126/);
  fs.rmSync(m126.path);
  const st2 = await retryTask(u.id, { dataDir: u.dataDir });
  assert.equal(st2.status, 'READY', JSON.stringify(st2.blocked));
  assert.equal(count(st2, 'lintStart'), 1);
  assert.equal(count(st2, 'lint'), 2);
});

test('C2: 린트는 callTimeoutMin을 따르고(시간 초과 BLOCKED) 중단하면 프로세스 그룹을 정리해 ABORTED', async () => {
  const t = await runLint(base(), { limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 0.02 } }, { lint: () => 'sleep 5' });
  assert.equal(t.st.status, 'BLOCKED');
  assert.equal(t.st.blocked.code, 'timeout');
  assert.equal(t.st.calls.at(-1).role, 'lintStart');
  assert.equal(t.st.calls.at(-1).status, 'timeout');

  let pgid = null;
  const a = await runLint(base(), {}, {
    lint: () => 'sleep 30',
    onStart: async ({ id, dataDir }) => {
      const { load } = await import('../src/store.js');
      pgid = await waitFor(() => load(dataDir, id)?.calls.find((c) => c.role === 'lintStart' && c.pgid)?.pgid, 20000);
      requestAbort(id, { dataDir });
    },
  });
  assert.equal(a.st.status, 'ABORTED');
  assert.equal(a.st.calls.at(-1).status, 'aborted');
  assert.equal(alive(pgid), false);
  assert.equal(fs.existsSync(lintStartDir(a.dataDir, a.id)), false);
});

// ───────────── C3: 새 위반 판정 ─────────────
test('C3: 비어 있지 않은 줄 하나가 위반 하나, stdout·stderr 모두. 줄 구분자만 나누고 원문 앞뒤 공백·탭은 그대로', () => {
  assert.deepEqual(violationLines('a.c:1: x\n\n   \n\t\r\nb.c:2: y  \r\n', 'c.c:3: z\n'), ['a.c:1: x', 'b.c:2: y  ', 'c.c:3: z']);
  assert.deepEqual(violationLines('  \ta.c:1:2:  x\t \n', ''), ['  \ta.c:1:2:  x\t ']);
  assert.deepEqual(violationLines('', ''), []);
  // 비교 키에서만 끝 공백을 지운다: 끝 공백만 다른 줄은 같은 위반
  assert.deepEqual(compareLint(['a.c:1: x'], ['a.c:4: x \t']), { fresh: [], existing: ['a.c:4: x \t'] });
});

test('C3: 줄·열 번호(콜론 뒤 숫자)와 끝 공백을 지우고 정규화한 줄마다 결과가 시작보다 많은 만큼이 새 위반', () => {
  assert.equal(normalize('src/a.c:12:5: misra-c2012-10.4 msg  '), 'src/a.c: misra-c2012-10.4 msg');
  assert.equal(normalize('src/a.c:99: m'), normalize('src/a.c:3: m'));
  const start = ['a.c:3: m1', 'a.c:5: m2', 'gone.c:1: m9'];
  const result = ['a.c:7: m1', 'a.c:9: m1', 'a.c:6:2: m2', 'b.c:1: m3', 'a.c:5: m2 다른 글'];
  const { fresh, existing } = compareLint(start, result);
  assert.deepEqual(fresh, ['a.c:9: m1', 'b.c:1: m3', 'a.c:5: m2 다른 글']);
  assert.deepEqual(existing, ['a.c:7: m1', 'a.c:6:2: m2']);
  // 줄어든 위반은 다른 새 위반을 상쇄하지 않는다
  assert.deepEqual(compareLint(['x.c:1: a', 'x.c:2: a'], ['x.c:1: b']).fresh, ['x.c:1: b']);
  assert.deepEqual(compareLint([], []).fresh, []);
  // 같은 정규화 글이 늘었으면 시작 상태와 원문까지 같은 줄을 기존으로, 다른 줄을 새 위반으로 보인다
  const dup = compareLint(['f.c:14: r msg'], ['f.c:22: r msg', 'f.c:14: r msg']);
  assert.deepEqual(dup, { fresh: ['f.c:22: r msg'], existing: ['f.c:14: r msg'] });
});

test('C3: 종료 코드는 판정에 쓰지 않는다 — exit 0이어도 새 위반, exit 1이어도 기존 위반만이면 READY', async () => {
  const ok = await runLint(base());
  assert.equal(ok.st.status, 'READY');
  assert.equal(ok.st.calls.find((c) => c.role === 'lint').exit, 1);
  const bad = await runLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n`, 'lint-err.txt': `${NEW}\n`, 'lint-exit': '0' } } }), { limits: { maxRounds: 1 } });
  const lint = bad.st.calls.find((c) => c.role === 'lint');
  assert.equal(lint.exit, 0);
  assert.deepEqual(lint.result.new, [NEW], 'stderr 줄도 위반');
  assert.equal(lint.result.existing, 1, '줄 번호만 바뀐 기존 위반');
  assert.equal(bad.st.status, 'LIMIT');
});

// ───────────── C4: 새 위반이 있으면 다음 회차 / 상한이면 LIMIT ─────────────
test('C4: 새 위반이 있으면 다음 회차 수정이 원문 줄을 고칠 항목으로 받고, 검사→검증→중재→관문을 다시 거쳐 READY', async () => {
  const r = await runLint(
    base({
      impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n` } },
      fix: { result: implOk('린트 수정'), write: { 'lint-out.txt': START_OUT } },
    }),
  );
  const { st } = r;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.rounds.length, 2);
  assert.equal(st.rounds[0].outcome, 'next');
  assert.deepEqual(st.calls.find((c) => c.n === st.rounds[0].lint).result.new, [NEW]);
  assert.deepEqual(roles(st, 2).filter((x) => x !== 'rev1' && x !== 'rev2'), ['fix', 'check', 'med', 'lint']);
  assert.ok(roles(st, 2).includes('rev1') && roles(st, 2).includes('rev2'));
  const fix = r.args().find((a) => a.role === 'fix');
  assert.ok(fix.prompt.includes(`\n${NEW}\n`), '원문 그대로(줄·열 번호 포함)');
  assert.match(fix.prompt, /린트 새 위반 \(고칠 항목 1건\)/);
  assert.ok(!fix.prompt.includes(OLD_SHIFTED), '기존 위반은 고칠 항목이 아님');
  assert.equal(st.rounds[1].outcome, 'READY');
  // 회차 요약: 2회차가 풀려던 것에 린트 줄
  assert.deepEqual(D.roundSummaries(st)[1].aimed.lint, [NEW]);
});

test('C4: 회차가 상한이면 LIMIT, 남은 새 위반은 남은 것 목록에 원문으로', async () => {
  const sc = base({ impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n` } }, fix: { result: implOk('못 고침') } });
  const r = await runLint(sc, { limits: { maxRounds: 2 } });
  const { st } = r;
  assert.equal(st.status, 'LIMIT', JSON.stringify(st.blocked));
  assert.equal(st.rounds.length, 2);
  assert.equal(st.rounds[1].outcome, 'LIMIT');
  const left = D.remaining(st).toReady.lint;
  assert.deepEqual(left.map((x) => x.line), [NEW]);
  assert.equal(left[0].round, 2);
  assert.match(V.headline(st).waiting, /린트 새 위반 1건/);

  const one = await runLint(sc, { limits: { maxRounds: 1 } });
  assert.equal(one.st.status, 'LIMIT');
  assert.equal(one.st.rounds.length, 1);
  assert.equal(count(one.st, 'fix'), 0);
});

// ───────────── C5: 적대적 검증 ─────────────
test('C5: 검증 1은 "조건이 실제로는 충족되지 않았다", 검증 2는 "변경이 기존 동작을 깼다"를 가정한다. 차단 기준은 그대로', () => {
  const root = tmpdir();
  const task = validateTask(taskFile(makeRepo(path.join(root, 'repo')))).task;
  const ctx = { task, round: 1, changed: [], check: { exit: 0, pass: true, tail: '' }, work: { summary: '' } };
  const p1 = buildPrompt('rev1', ctx);
  const p2 = buildPrompt('rev2', ctx);
  assert.match(p1, /완료 조건이 실제로는 충족되지 않았다/);
  for (const w of ['경계값', '오류 경로', '실패를 성공으로 표시하는 곳', '시험이 조건을 실제로 확인하는지']) assert.ok(p1.includes(w), w);
  assert.doesNotMatch(p1, /변경이 기존 동작을 깼다/);
  assert.match(p2, /변경이 기존 동작을 깼다/);
  for (const w of ['바뀐 코드를 부르는 곳', '건드리지 않은 경로', '데이터 손실', '다른 플랫폼과 설정']) assert.ok(p2.includes(w), w);
  assert.doesNotMatch(p2, /완료 조건이 실제로는 충족되지 않았다/);
  const CRITERIA = '차단 기준: (a) 완료 조건 미충족 (b) 정상 흐름 회귀·데이터 손실·실패를 성공으로 표시 (c) 검사 실패 또는 이전 회차 차단이 풀리지 않음 (d) 이번 회차 수정이 만든 회귀. 그 밖(스타일·더 나은 설계·요구 밖 방어)은 nonblocking 또는 outOfScope.';
  for (const p of [p1, p2]) {
    assert.ok(p.includes(CRITERIA));
    assert.match(p, /repro에 재현/);
  }
  assert.ok(buildPrompt('med', { ...ctx, reviews: { rev1: allMet(), rev2: allMet() } }).includes(CRITERIA));
});

test('C5: blocking 지적의 repro가 비어 있으면 형식 오류 (비차단·범위 밖은 그대로)', () => {
  const root = tmpdir();
  const task = validateTask(taskFile(makeRepo(path.join(root, 'repo')))).task;
  const v = (f) => validateResult('rev1', { ...allMet(), findings: [f] }, { task, round: 1, reviewer: 1 });
  for (const repro of ['', '   \n']) {
    const r = v({ ...finding('a', 'C1', 'blocking'), repro });
    assert.equal(r.ok, false);
    assert.match(r.errors.join('\n'), /findings\[0\]\.repro: 차단\(blocking\) 지적인데 재현이 비어 있음/);
  }
  assert.equal(v({ ...finding('a', 'C1', 'blocking'), repro: 'node x.js → 기대 1, 실제 2' }).ok, true);
  assert.equal(v({ ...finding('a', 'C1', 'nonblocking'), repro: '' }).ok, true);
  assert.equal(v({ ...finding('a', null, 'outOfScope'), repro: '' }).ok, true);
});

test('C5: 엔진은 재현 없는 차단 지적을 돌려보내고(재시도 지시문에 오류), 두 번 연속이면 BLOCKED(형식 오류)', async () => {
  const noRepro = { result: { ...allMet(), findings: [{ ...finding('a', 'C1', 'blocking'), repro: '' }] } };
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  let env = setupFake(root, base({ 'rev1:1:1': noRepro, 'rev1:1:2': { result: allMet() } }));
  let { id } = createTask(taskFile(repo), { dataDir: env.LOGPOSE_DATA });
  let st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const rev1 = st.calls.filter((c) => c.role === 'rev1');
  assert.deepEqual(rev1.map((c) => c.status), ['invalid', 'ok']);
  assert.match(rev1[0].error, /repro/);
  const retryPrompt = readJsonl(env.FAKE_ARGS).find((a) => a.role === 'rev1' && a.attempt === 2).prompt;
  assert.match(retryPrompt, /직전 반환의 형식 오류[\s\S]*findings\[0\]\.repro/);

  const root2 = tmpdir();
  const repo2 = makeRepo(path.join(root2, 'repo'));
  env = setupFake(root2, base({ rev1: noRepro }));
  ({ id } = createTask(taskFile(repo2), { dataDir: env.LOGPOSE_DATA }));
  st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.equal(st.blocked.role, 'rev1');
});

// ───────────── C6: 표시 ─────────────
const visible = (html) => {
  // 닫힌 <details>는 자기 <summary>만 보인다
  const stack = [];
  let out = '';
  for (const part of html.split(/(<[^>]+>)/)) {
    if (/^<details\b/.test(part)) stack.push({ closed: !/\sopen[\s>]/.test(part), inSummary: false });
    else if (part === '</details>') stack.pop();
    else if (/^<summary\b/.test(part)) stack.at(-1).inSummary = true;
    else if (part === '</summary>') stack.at(-1).inSummary = false;
    else if (!part.startsWith('<') && stack.every((s) => !s.closed || s.inSummary)) out += ` ${part}`;
  }
  return out.replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
};

function lp(port, ...argv) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [LP, '--port', String(port), ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('C6: 현황판 — 마지막 린트 결과 한 줄(새 위반 n · 기존 위반 m), 새 위반 원문은 펼치기와 남은 것 목록에. 안 돌았으면 "아직 안 돎"', async () => {
  const r = await runLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n` } }, fix: { result: implOk('못 고침') } }), { limits: { maxRounds: 2 } });
  const d = V.taskDetail(r.st);
  assert.equal(d.lint.text, '새 위반 1 · 기존 위반 1');
  assert.deepEqual(d.lint.lines, [NEW]);
  const now = R.nowBox(d);
  assert.match(visible(now), /린트 새 위반 1 · 기존 위반 1 · 2회차/);
  assert.ok(!visible(now).includes(NEW), '원문은 기본으로 접힘 (A2)');
  assert.ok(visible(R.nowBox(d, { open: new Set(['lint:new']) })).includes(NEW), '펼치면 원문');
  assert.ok(visible(R.remainingLists(d)).includes(NEW), '남은 것 목록에 원문');
  // 새 위반이 많으면 남은 것에는 앞 5줄만, 전체는 접힌 칸 (A2)
  const many = Array.from({ length: 8 }, (_, i) => `src/b.c:${i + 1}: rule-${i} 위반`);
  const dm = { ...d, remaining: { ...d.remaining, toReady: { ...d.remaining.toReady, lint: many.map((line) => ({ round: 2, call: 1, line })) } } };
  const vis = visible(R.remainingLists(dm));
  assert.ok(many.slice(0, 5).every((l) => vis.includes(l)) && !vis.includes(many[5]));
  assert.match(vis, /린트 새 위반 전체 8줄/);
  assert.ok(many.every((l) => visible(R.remainingLists(dm, { open: new Set(['left:lint:all']) })).includes(l)));
  assert.match(R.aside(d), /린트 명령/);
  // 기록·회차: 린트 호출 한 줄 요약
  assert.equal(d.calls.find((c) => c.role === 'lint').brief, '새 위반 1 · 기존 위반 1');
  assert.match(visible(R.roundList(d)), /린트 새 위반 1 · 기존 위반 1/);

  // 아직 안 돎: 관문 전에 막힌 작업
  const b = await runLint(base({ impl: { result: { ...implOk(), blocked: true, blockedReason: '진행 불가' } } }));
  const db = V.taskDetail(b.st);
  assert.deepEqual([db.lint.ran, db.lint.text], [false, '아직 안 돎']);
  assert.match(visible(R.nowBox(db)), /린트 아직 안 돎/);
});

test('C6: lp status <id> — 린트 한 줄과 새 위반 원문, 남은 것 표에 새 위반. lint가 없는 작업에는 린트 줄이 없다', async (t) => {
  const r = await runLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n` } }, fix: { result: implOk('못 고침') } }), { limits: { maxRounds: 2 } });
  const srv = await startServer({ dataDir: r.dataDir, port: 0 });
  t.after(() => srv.close());
  const lintCall = r.st.calls.filter((c) => c.role === 'lint').at(-1).n;
  let o = await lp(srv.port, 'status', r.id);
  assert.equal(o.code, 0, o.err);
  assert.ok(o.out.includes(`린트: 새 위반 1 · 기존 위반 1 (2회차, 호출 #${lintCall}) — 명령 ${r.st.task.lint}`), o.out);
  assert.ok(o.out.includes(`린트 새 위반 원문 (2회차)\n${NEW}\n`), o.out);
  assert.match(o.out, new RegExp(`L1\\s+린트 새 위반 \\(2회차\\)\\s+${NEW.replace(/[.()]/g, '\\$&')}`));

  // lint가 없는 작업
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  setupFake(root, base());
  const { id } = createTask({ ...taskFile(repo), title: '린트 없음' }, { dataDir: r.dataDir });
  await runTask(id, { dataDir: r.dataDir });
  o = await lp(srv.port, 'status', id);
  assert.equal(o.code, 0, o.err);
  assert.doesNotMatch(o.out, /^린트:/m);
  assert.doesNotMatch(o.out, /린트 새 위반/);
});

// ───────────── C7: 문서 ─────────────
test('C7: README와 SKILL.md가 lint 필드·새 위반 판정 규칙·한 줄에 하나씩 찍는 명령 예·검증 1·2의 관점을 적는다', () => {
  const root = path.join(here, '..');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(root, 'skills', 'logpose', 'SKILL.md'), 'utf8');
  for (const [name, doc] of [['README', readme], ['SKILL', skill]]) {
    const ex = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes('"roles"'));
    assert.ok(ex && typeof JSON.parse(ex).lint === 'string', `${name}: 작업 파일 예시에 lint`);
    assert.match(doc, /`lint`[^\n]*선택/, name);
    assert.match(doc, /`:12`, `:12:5`/, name);
    assert.match(doc, /종료 코드는 (판정에 쓰지 않는다|보지 않는다)/, name);
    assert.ok(doc.includes("--template='{file}:{line}: {id} {message}'"), `${name}: cppcheck MISRA 예`);
    assert.match(doc, /검증 1\*\*은 "완료 조건이 실제로는 충족되지 않았다"/, name);
    assert.match(doc, /검증 2\*\*는 "변경이 기존 동작을 깼다"/, name);
  }
});

// ───────────── 수정 1차 (FIX-1 … FIX-6) ─────────────
test('FIX-1 (C3): 두 사본 루트의 절대 경로는 저장소 상대 경로로 바꿔 비교한다 — 실행 경로·실제 경로, 경로 경계', () => {
  const ws = '/data/work/T-1';
  const real = '/private/data/work/T-1';
  const sd = '/data/work/T-1.lint-start';
  const roots = [ws, real];
  assert.equal(normalize(`${ws}/src/a.c:12:5: r m`, roots), 'src/a.c: r m');
  assert.equal(normalize(`${real}/src/a.c:12: r m`, roots), 'src/a.c: r m');
  assert.equal(normalize(`in ${ws}: r m`, roots), 'in .: r m');
  // 이름만 비슷한 바깥 경로는 그대로
  for (const other of [`${sd}/src/a.c:1: r`, `${ws}0/src/a.c:1: r`, `/x${ws}/src/a.c:1: r`, `${ws}-old/a.c:1: r`]) assert.equal(normalize(other, roots), other.replace(/:\d+/g, ''), other);
  // 시작 상태 사본과 격리 사본의 같은 위반 → 기존 위반
  const cmp = compareLint([`${sd}/src/a.c:3: r m`], [`${real}/src/a.c:7: r m`, `${ws}/src/b.c:1: r m`], { startRoots: [sd, `/private${sd}`], resultRoots: roots });
  assert.deepEqual(cmp, { fresh: [`${ws}/src/b.c:1: r m`], existing: [`${real}/src/a.c:7: r m`] });
  // 루트를 모르면(빈 목록) 바꾸지 않는다
  assert.equal(compareLint([`${sd}/a.c:1: r`], [`${ws}/a.c:1: r`]).fresh.length, 1);
});

/** 데이터 폴더를 심볼릭 링크 경로로 준다: 실행 경로(링크)와 실제 경로가 다르다 */
async function runLinkedLint(scenario, over = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  fs.mkdirSync(path.join(root, 'real-data'));
  const dataDir = path.join(root, 'data-link');
  fs.symlinkSync(path.join(root, 'real-data'), dataDir);
  process.env.LINT_DATA = dataDir;
  fs.writeFileSync(path.join(repo, 'lint-out.txt'), over.startOut);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'lint');
  const log = path.join(root, 'lint.jsonl');
  const { id } = createTask(taskFile(repo, { lint: lintCmd(log), ...(over.task || {}) }), { dataDir });
  const st = await runTask(id, { dataDir });
  return { st, id, dataDir, root, env, lints: () => readJsonl(log), args: () => readJsonl(env.FAKE_ARGS) };
}

test('FIX-1 (C3): 절대 경로를 찍는 린트도 같은 위반은 기존 위반 1건 → READY (실제 경로·실행 경로 모두)', async () => {
  for (const ph of ['{CWD}', '{LCWD}']) {
    const r = await runLinkedLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': `${ph}/src/a.c:7: misra-c2012-1.1 기존 위반\n` } } }), { startOut: `${ph}/src/a.c:3: misra-c2012-1.1 기존 위반\n` });
    assert.equal(r.st.status, 'READY', `${ph}: ${JSON.stringify(r.st.blocked)}`);
    const lint = r.st.calls.find((c) => c.role === 'lint');
    assert.deepEqual([lint.result.new, lint.result.existing], [[], 1], ph);
    // 출력이 정말 두 사본의 서로 다른 절대 경로였다
    const [l0, l1] = r.lints();
    assert.notEqual(l0.out, l1.out);
    assert.ok(path.isAbsolute(l0.out) && path.isAbsolute(l1.out));
    // 기준선에 비교 키를 다시 만들 사본 루트(실행 경로·실제 경로)를 함께 보관한다
    const saved = JSON.parse(fs.readFileSync(callPath(r.dataDir, r.id, r.st.lintStart, 'json'), 'utf8'));
    const sd = lintStartDir(r.dataDir, r.id);
    assert.deepEqual(saved.roots, [sd, sd.replace(r.dataDir, fs.realpathSync(r.dataDir))]);
  }
});

test('FIX-1 (C3): 보관한 기준선 루트로 후속 회차·재시도에서도 같은 비교 키 (기준선은 한 번)', async () => {
  const sc = base({
    impl: { result: implOk(), write: { 'lint-out.txt': '{CWD}/src/a.c:7: r old\n{CWD}/src/b.c:2: r new\n' } },
    fix: { result: implOk('린트 수정'), write: { 'lint-out.txt': '{CWD}/src/a.c:9: r old\n', 'lint-exit': '0' } },
  });
  const r = await runLinkedLint(sc, { startOut: '{CWD}/src/a.c:3: r old\n' });
  assert.equal(r.st.status, 'READY', JSON.stringify(r.st.blocked));
  assert.equal(count(r.st, 'lintStart'), 1);
  const lints = r.st.calls.filter((c) => c.role === 'lint');
  assert.equal(lints.length, 2);
  assert.equal(lints[0].result.new.length, 1);
  assert.match(lints[0].result.new[0], /src\/b\.c:2: r new$/);
  assert.deepEqual([lints[1].result.new, lints[1].result.existing], [[], 1]);
});

const sha256Ok = (() => {
  const d = tmpdir();
  try {
    git(d, 'init', '-q', '--object-format=sha256');
    return true;
  } catch {
    return false;
  }
})();

test('FIX-3 (C2): SHA-256 저장소도 시작 상태 사본을 같은 객체 형식으로 만들어 린트 관문이 READY까지 간다 (git 기본 형식은 SHA-1)', { skip: !sha256Ok && 'git이 sha256 저장소를 지원하지 않음' }, async () => {
  const prev = process.env.GIT_DEFAULT_HASH;
  process.env.GIT_DEFAULT_HASH = 'sha1';
  try {
    const root = tmpdir();
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main', '--object-format=sha256');
    fs.writeFileSync(path.join(repo, 'lint-out.txt'), START_OUT);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    assert.equal(git(repo, 'rev-parse', '--show-object-format'), 'sha256');
    const plain = fs.mkdtempSync(path.join(root, 'plain-'));
    git(plain, 'init', '-q');
    assert.equal(git(plain, 'rev-parse', '--show-object-format'), 'sha1', '이 환경의 기본 형식');
    const env = setupFake(root, base({ impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n` } } }));
    const log = path.join(root, 'lint.jsonl');
    const { id } = createTask(taskFile(repo, { lint: lintCmd(log) }), { dataDir: env.LOGPOSE_DATA });
    const st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
    assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
    assert.equal(readJsonl(log)[0].out, START_OUT, '시작 상태 사본의 내용');
    assert.equal(st.calls.find((c) => c.role === 'lint').result.existing, 1);
  } finally {
    if (prev === undefined) delete process.env.GIT_DEFAULT_HASH;
    else process.env.GIT_DEFAULT_HASH = prev;
  }
});

test('FIX-4 (C2): 신호로 끝난 린트 호출은 실패로 기록하고 그 단계에서 BLOCKED, retry는 그 단계부터 (성공한 기준선은 다시 씀)', async () => {
  // 시작 상태 쪽: 표시 파일이 있는 동안 셸이 자기에게 SIGTERM
  const ms = { path: null };
  const s = await runLint(base(), {}, {
    lint: (log, root) => {
      ms.path = path.join(root, 'sig-start');
      fs.writeFileSync(ms.path, '');
      return `case "$PWD" in *.lint-start) [ -f "${ms.path}" ] && kill -TERM $$;; esac; ${lintCmd(log)}`;
    },
  });
  assert.equal(s.st.status, 'BLOCKED');
  assert.equal(s.st.blocked.code, 'lint');
  assert.equal(s.st.blocked.role, 'lintStart');
  assert.match(s.st.blocked.reason, /신호 SIGTERM/);
  const c0 = s.st.calls.at(-1);
  assert.deepEqual([c0.role, c0.status, c0.exit, c0.signal], ['lintStart', 'failed', null, 'SIGTERM']);
  assert.equal(s.st.lintStart, undefined, '실패한 기준선은 보관하지 않음');
  fs.rmSync(ms.path);
  let st = await retryTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual([count(st, 'impl'), count(st, 'med'), count(st, 'lintStart'), count(st, 'lint')], [1, 1, 2, 1]);

  // 결과 쪽: SIGKILL. retry는 결과 린트만 다시 (기준선 재사용)
  const mr = { path: null };
  const u = await runLint(base(), {}, {
    lint: (log, root) => {
      mr.path = path.join(root, 'sig-result');
      fs.writeFileSync(mr.path, '');
      return `case "$PWD" in *.lint-start) ;; *) [ -f "${mr.path}" ] && kill -KILL $$;; esac; ${lintCmd(log)}`;
    },
  });
  assert.equal(u.st.status, 'BLOCKED');
  assert.equal(u.st.blocked.code, 'lint');
  assert.equal(u.st.blocked.role, 'lint');
  assert.match(u.st.blocked.reason, /신호 SIGKILL/);
  assert.deepEqual([u.st.calls.at(-1).status, u.st.calls.at(-1).signal], ['failed', 'SIGKILL']);
  assert.equal(u.st.rounds[0].lint ?? null, null);
  fs.rmSync(mr.path);
  st = await retryTask(u.id, { dataDir: u.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual([count(st, 'lintStart'), count(st, 'lint')], [1, 2]);
  assert.equal(st.calls.filter((c) => c.role === 'lint').at(-1).result.startCall, st.lintStart);
});

test('FIX-4 (C2): 시간 초과·요청된 중단은 신호 종료보다 기존 분류가 먼저, check는 신호로 끝나도 판정 그대로', async () => {
  const t = await runLint(base(), { limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 0.02 } }, { lint: () => 'sleep 5' });
  assert.equal(t.st.blocked.code, 'timeout');
  assert.equal(t.st.calls.at(-1).status, 'timeout');
  // check: 신호로 끝나면 지금처럼 실패(exit 없음)로 판정만 하고 막지 않는다
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base());
  const { id } = createTask(taskFile(repo, { check: 'kill -TERM $$' }), { dataDir: env.LOGPOSE_DATA });
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  const chk = st.calls.find((c) => c.role === 'check');
  assert.equal(chk.status, 'ok');
  assert.deepEqual([chk.result.pass, chk.result.exit], [false, null]);
});

test('FIX-5 (C4): 위반 줄의 앞뒤 공백·탭·줄·열 번호를 수정 지시, LIMIT 남은 목록, 펼침 화면, 상태 명령까지 그대로', async (t) => {
  const RAW = '  \tsrc/a.c:12:5:  misra-c2012-10.4\t새 위반  ';
  const sc = base({ impl: { result: implOk(), write: { 'lint-out.txt': `${START_OUT}${RAW}\n` } }, fix: { result: implOk('못 고침') } });
  const r = await runLint(sc, { limits: { maxRounds: 2 } });
  const { st } = r;
  assert.equal(st.status, 'LIMIT', JSON.stringify(st.blocked));
  assert.deepEqual(st.calls.find((c) => c.n === st.rounds[0].lint).result.new, [RAW]);
  // 수정 지시
  const fix = r.args().find((a) => a.role === 'fix');
  assert.ok(fix.prompt.includes(`\n${RAW}\n`), '수정 지시에 원문 그대로');
  // LIMIT 남은 것
  assert.deepEqual(D.remaining(st).toReady.lint.map((x) => x.line), [RAW]);
  const d = V.taskDetail(st);
  assert.deepEqual(d.lint.lines, [RAW]);
  const html = esc(RAW);
  assert.ok(R.remainingLists(d).includes(`<span class="lintln">${html}</span>`), '남은 것 목록: 공백 보존 칸에 원문');
  // 펼침 화면: 공백 보존 칸에 원문
  const now = R.nowBox(d, { open: new Set(['lint:new']) });
  assert.ok(now.includes(`<pre class="lintraw">${html}</pre>`), now);
  assert.match(fs.readFileSync(path.join(here, '..', 'ui', 'style.css'), 'utf8'), /\.lintln \{[^}]*white-space: pre-wrap/);
  // 상태 명령
  const srv = await startServer({ dataDir: r.dataDir, port: 0 });
  t.after(() => srv.close());
  const o = await lp(srv.port, 'status', r.id);
  assert.equal(o.code, 0, o.err);
  assert.ok(o.out.includes(`린트 새 위반 원문 (2회차)\n${RAW}\n`), JSON.stringify(o.out));
});

test('FIX-6 (C4): 린트가 격리 사본의 파일을 바꾸면(빈 출력이어도) READY가 아니라 BLOCKED, 재시도도 실행 전 확인으로 막힌다', async () => {
  // 새 위반이 있는 결과에서 린트가 lint-out.txt를 비우고 빈 출력을 낸다
  const r = await runLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n`, 'lint-wipe': '' } } }));
  assert.equal(r.st.status, 'BLOCKED');
  assert.equal(r.st.blocked.code, 'lint');
  assert.equal(r.st.blocked.role, 'lint');
  assert.match(r.st.blocked.reason, /^린트 명령이 호출 전부터 있던 파일을 바꾸거나 지움: M lint-out\.txt \(격리 사본이 1회차 결과와 다름/);
  const tree = r.st.rounds[0].tree;
  assert.equal(r.st.rounds[0].lint ?? null, null);
  assert.deepEqual([r.st.calls.at(-1).role, r.st.calls.at(-1).status], ['lint', 'failed']);
  let st = await retryTask(r.id, { dataDir: r.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.match(st.blocked.reason, /^린트 전에 격리 사본이 1회차 결과와 다름: M lint-out\.txt \(같은 회차의 앞선 린트 호출 #\d+\(failed\) 뒤에 남은 변경일 수 있음\)/);
  assert.equal(count(st, 'lint'), 1, '재시도는 실행 전 확인에서 막혀 린트를 다시 돌리지 않음');
  assert.equal(st.rounds[0].tree, tree, '가져오기 대상 트리는 린트가 바꾼 트리로 바뀌지 않음');

  // 실패한 실행(exit 127)이 파일을 바꾼 뒤 재시도
  const m = { path: null };
  const f = await runLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n`, 'lint-wipe': '' } } }), {}, {
    lint: (log, root) => {
      m.path = path.join(root, 'fail127');
      fs.writeFileSync(m.path, '');
      return `${lintCmd(log)}; case "$PWD" in *.lint-start) ;; *) [ -f "${m.path}" ] && exit 127;; esac; true`;
    },
  });
  assert.equal(f.st.status, 'BLOCKED');
  assert.match(f.st.blocked.reason, /exit 127/);
  fs.rmSync(m.path);
  st = await retryTask(f.id, { dataDir: f.dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'lint');
  assert.match(st.blocked.reason, /^린트 전에 격리 사본이 1회차 결과와 다름: M lint-out\.txt \(같은 회차의 앞선 린트 호출 #\d+\(failed\) 뒤에 남은 변경일 수 있음\)/);
  assert.equal(count(st, 'lint'), 1);
  assert.equal(st.rounds[0].tree, f.st.rounds[0].tree);
});

// ───────────── 수정 2차 (FIX-1 … FIX-3) ─────────────
// 작업 생성 전에 바뀐 추적 파일만(HEAD 대비 index 차이) 진단하는 가짜 린트
// (커밋이 없으면 빈 tree 대비)
const STAGED_LINT = `b=$(git rev-parse -q --verify 'HEAD^{commit}' || git hash-object -t tree /dev/null); git diff --cached --name-only "$b" -- | sed 's/$/:1: misra-c2012-2.2 기존 위반/'`;

test('FIX-1 (C2): 시작 상태 사본은 작업 트리·index를 refs/logpose/start로, HEAD를 작업 생성 때 커밋으로 — HEAD 대비 index 차이를 읽는 린트도 기존 위반 1건 → READY', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\nchanged before task\n'); // 작업 생성 전에 바뀐 추적 파일 (커밋 안 함)
  const env = setupFake(root, base({ impl: { result: implOk() } })); // 구현은 파일을 바꾸지 않는다
  const { id, state } = createTask(taskFile(repo, { lint: STAGED_LINT }), { dataDir: env.LOGPOSE_DATA });
  assert.ok(state.base.commit);
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const [s, l] = ['lintStart', 'lint'].map((role) => st.calls.find((c) => c.role === role));
  for (const c of [s, l]) assert.match(fs.readFileSync(callPath(env.LOGPOSE_DATA, id, c.n, 'log'), 'utf8'), /README\.md:1: misra-c2012-2\.2 기존 위반/, c.role);
  assert.equal(s.result.total, 1);
  assert.deepEqual([l.result.new, l.result.existing], [[], 1]);
  // 격리 사본은 읽기만: HEAD·ref·index(HEAD 대비 README.md만 다름)·작업 트리 그대로
  assert.equal(git(st.workspace, 'rev-parse', 'HEAD'), state.base.commit);
  assert.equal(git(st.workspace, 'rev-parse', 'refs/logpose/start'), state.base.startCommit);
  assert.equal(git(st.workspace, 'status', '--porcelain'), 'M  README.md');
});

test('FIX-1 (C2): 시작 커밋이 없는 저장소면 시작 상태 사본의 HEAD도 커밋이 없다', async () => {
  const root = tmpdir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.c'), 'int a;\n');
  git(repo, 'add', '-A'); // 추적하지만 커밋은 없다
  const env = setupFake(root, base({ impl: { result: implOk() } }));
  const lint = `git rev-parse -q --verify 'HEAD^{commit}' >/dev/null && echo "head:1: 커밋 있음" || echo "head:1: 커밋 없음"; ${STAGED_LINT}`;
  const { id, state } = createTask(taskFile(repo, { lint }), { dataDir: env.LOGPOSE_DATA });
  assert.equal(state.base.commit, null);
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const [s, l] = ['lintStart', 'lint'].map((role) => st.calls.find((c) => c.role === role));
  const log = (c) => fs.readFileSync(callPath(env.LOGPOSE_DATA, id, c.n, 'log'), 'utf8');
  for (const c of [s, l]) {
    assert.match(log(c), /head:1: 커밋 없음/, c.role);
    assert.match(log(c), /a\.c:1: misra-c2012-2\.2 기존 위반/, c.role);
  }
  assert.deepEqual([l.result.new, l.result.existing], [[], 2]);
});

test('FIX-2 (C3): 정규화는 위치 필드의 줄·열 번호만 지운다 — 파일명 속 콜론·숫자와 메시지는 그대로', () => {
  assert.equal(normalize('src/port:1.c:12: MISRA rule'), 'src/port:1.c: MISRA rule');
  assert.equal(normalize('src/port:1.c:12:5: MISRA rule 10:4 x  '), 'src/port:1.c: MISRA rule 10:4 x');
  assert.equal(normalize('[src/a.c:12]: (style) m'), '[src/a.c]: (style) m');
  assert.equal(normalize('src/a.c:7 m'), 'src/a.c m');
  // 같은 파일에서 줄·열 번호만 바뀐 진단은 기존 위반
  assert.deepEqual(compareLint(['src/port:1.c:12: MISRA rule'], ['src/port:1.c:40:3: MISRA rule']), { fresh: [], existing: ['src/port:1.c:40:3: MISRA rule'] });
  // 다른 파일(port:2.c)의 진단은 새 위반, 결과 줄 원문 그대로
  assert.deepEqual(compareLint(['src/port:1.c:12: MISRA rule'], ['src/port:2.c:12: MISRA rule']), { fresh: ['src/port:2.c:12: MISRA rule'], existing: [] });
  // 사본 루트 상대 경로 변환은 그대로
  assert.equal(normalize('/w/T-1/src/port:1.c:3: r', ['/w/T-1']), 'src/port:1.c: r');
});

test('FIX-2 (C3): 엔진 — port:1.c 진단을 port:2.c 진단으로 바꾸면 새 위반 1건(원문)', async () => {
  const S = 'src/port:1.c:12: misra-c2012-8.4 r\nsrc/a.c:3: misra-c2012-1.1 r\n';
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'lint-out.txt'), S);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'lint');
  const moved = 'src/a.c:30:2: misra-c2012-1.1 r'; // 같은 파일, 줄·열 번호만 바뀜
  const other = 'src/port:2.c:12: misra-c2012-8.4 r'; // port:1.c 진단이 port:2.c 진단으로 바뀜
  const env = setupFake(root, base({ impl: { result: implOk(), write: { 'lint-out.txt': `${moved}\n${other}\n` } } }));
  const log = path.join(root, 'lint.jsonl');
  const { id } = createTask(taskFile(repo, { lint: lintCmd(log), limits: { maxRounds: 1 } }), { dataDir: env.LOGPOSE_DATA });
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.status, 'LIMIT', JSON.stringify(st.blocked));
  const l = st.calls.find((c) => c.role === 'lint');
  assert.deepEqual([l.result.new, l.result.existing], [[other], 1]);
});

test('FIX-3 (C6): 앞 회차 린트 위반을 고친 뒤 린트 없이 LIMIT — 마지막 린트 요약은 1회차 그대로, 남은 것·LIMIT 문구에는 집계하지 않는다', async (t) => {
  const r = await runLint(
    base({
      impl: { result: implOk(), write: { 'lint-out.txt': `${OLD_SHIFTED}\n${NEW}\n` } },
      fix: { result: implOk('린트 수정'), write: { 'lint-out.txt': START_OUT } },
      // 1회차 중재는 고칠 것 없음(린트 관문으로), 2회차 중재는 별개 수정 항목을 남긴다
      'med:1': { result: medNone() },
      'med:2': { result: { ...medNone(), fixes: [{ id: 'FIX-9', findings: [], condition: 'C1', brief: '별개 수정', instruction: '별개 수정' }] } },
    }),
    { limits: { maxRounds: 2 } },
  );
  const { st } = r;
  assert.equal(st.status, 'LIMIT', JSON.stringify(st.blocked));
  assert.equal(st.rounds.length, 2);
  assert.equal(st.rounds[1].lint ?? null, null, '2회차는 중재가 고칠 것을 남겨 린트 없이 끝남');
  assert.equal(count(st, 'lint'), 1);
  // 현재 남은 것·LIMIT 문구: 1회차 린트 위반은 집계하지 않는다
  assert.deepEqual(D.remaining(st).toReady.lint, []);
  assert.doesNotMatch(V.headline(st).waiting, /린트/);
  const d = V.taskDetail(st);
  assert.ok(!visible(R.remainingLists(d)).includes(NEW));
  // 마지막 린트 요약: 1회차 결과·건수·펼쳐 볼 원문 그대로
  assert.deepEqual([d.lint.round, d.lint.text, d.lint.lines], [1, '새 위반 1 · 기존 위반 1', [NEW]]);
  assert.match(visible(R.nowBox(d)), /린트 새 위반 1 · 기존 위반 1 · 1회차/);
  assert.ok(visible(R.nowBox(d, { open: new Set(['lint:new']) })).includes(NEW));
  const srv = await startServer({ dataDir: r.dataDir, port: 0 });
  t.after(() => srv.close());
  const o = await lp(srv.port, 'status', r.id);
  assert.equal(o.code, 0, o.err);
  assert.ok(o.out.includes('린트: 새 위반 1 · 기존 위반 1 (1회차'), o.out);
  assert.ok(o.out.includes(`린트 새 위반 원문 (1회차)\n${NEW}\n`), o.out);
  assert.doesNotMatch(o.out, /L1\s+린트 새 위반/);
});

// ───────────── L2: 캐시·보고서 파일 처리와 실제 린트 흐름 ─────────────
const exists = (...p) => fs.existsSync(path.join(...p));
const treeFiles = (repo, tree) => git(repo, 'ls-tree', '-r', '--name-only', tree).split('\n').filter(Boolean);
const lintCalls = (st) => st.calls.filter((c) => c.role === 'lint');

test('L2 C1: 린트 호출이 새로 만든 무시 규칙 밖 미추적 파일·폴더는 호출이 끝나면 지운다 — 기존 미추적 파일·무시 대상·작업 트리 밖은 그대로, READY·가져오기 트리에 없음', async () => {
  // 격리 사본 = <root>/data/work/T-0001 → ../../../ 는 시험 폴더(작업 트리 밖)
  const make = ['.cppcheck-build/a.a1', '.cppcheck-build/sub/files.txt', 'README.md.dump', 'notes/new.cache', 'empty-report/', 'ignored/lint.log', '../../../outside-report.txt'].join('\n');
  const r = await runLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': START_OUT, 'notes/keep.txt': 'agent', 'lint-make': make } } }));
  const { st } = r;
  const ws = st.workspace;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const lint = lintCalls(st)[0];
  assert.deepEqual(lint.cleaned, ['.cppcheck-build/', '.cppcheck-build/a.a1', '.cppcheck-build/sub/', '.cppcheck-build/sub/files.txt', 'README.md.dump', 'empty-report/', 'notes/new.cache']);
  assert.deepEqual(JSON.parse(fs.readFileSync(callPath(r.dataDir, r.id, lint.n, 'json'), 'utf8')).cleaned, lint.cleaned);
  for (const p of lint.cleaned) assert.equal(exists(ws, p), false, p);
  // 호출 전부터 있던 미추적 파일(구현이 만든 것)·무시 규칙에 걸린 파일·작업 트리 밖은 그대로
  assert.equal(fs.readFileSync(path.join(ws, 'notes', 'keep.txt'), 'utf8'), 'agent');
  assert.equal(exists(ws, 'ignored', 'lint.log'), true);
  assert.equal(exists(r.root, 'outside-report.txt'), true);
  assert.equal(exists(ws, 'README.md'), true);
  // 가져오기 대상 트리와 가져온 브랜치에 캐시·보고서가 없다
  const files = treeFiles(ws, st.rounds[0].tree);
  assert.ok(files.includes('notes/keep.txt'));
  for (const f of files) assert.doesNotMatch(f, /cppcheck-build|\.dump$|new\.cache|empty-report/, f);
  const done = await importTask(r.id, 'branch', { dataDir: r.dataDir });
  const imported = git(r.repo, 'ls-tree', '-r', '--name-only', done.imported.branch).split('\n');
  assert.ok(imported.includes('notes/keep.txt'));
  for (const f of imported) assert.doesNotMatch(f, /cppcheck-build|\.dump$|new\.cache|empty-report/, f);
});

test('L2 C1: 실행 오류(exit 127)·시간 초과·중단으로 끝난 린트 호출이 만든 캐시도 지우고, retry는 실행 전 확인에 막히지 않는다', async () => {
  const sc = base({ impl: { result: implOk(), write: { 'lint-out.txt': START_OUT, 'lint-make': '.lint-cache/x/y.bin\nreport.xml\n' } } });
  const resultOnly = (m, then) => `case "$PWD" in *.lint-start) ;; *) [ -f "${m}" ] && ${then};; esac; true`;
  const marker = (root, name) => {
    const m = path.join(root, name);
    fs.writeFileSync(m, '');
    return m;
  };
  const gone = (st) => {
    assert.deepEqual(st.calls.at(-1).cleaned, ['.lint-cache/', '.lint-cache/x/', '.lint-cache/x/y.bin', 'report.xml']);
    assert.equal(exists(st.workspace, '.lint-cache'), false);
    assert.equal(exists(st.workspace, 'report.xml'), false);
  };
  for (const [name, then, code, over] of [
    ['exit127', 'exit 127', 'lint', {}],
    ['timeout', 'sleep 5', 'timeout', { limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 0.02 } }],
  ]) {
    let m;
    const r = await runLint(sc, over, { lint: (log, root) => `${lintCmd(log)}; ${resultOnly((m = marker(root, name)), then)}` });
    assert.equal(r.st.status, 'BLOCKED', name);
    assert.equal(r.st.blocked.code, code, name);
    assert.equal(r.st.blocked.role, 'lint', name);
    gone(r.st);
    fs.rmSync(m);
    const st = await retryTask(r.id, { dataDir: r.dataDir });
    assert.equal(st.status, 'READY', `${name}: ${JSON.stringify(st.blocked)}`);
    assert.equal(lintCalls(st).length, 2, name);
    gone(st);
  }
  // 중단: 캐시를 만든 뒤 잠든 린트를 중단
  const a = await runLint(sc, {}, {
    lint: (log) => `${lintCmd(log)}; case "$PWD" in *.lint-start) ;; *) sleep 30;; esac`,
    onStart: async ({ id, dataDir }) => {
      const ws = await waitFor(() => load(dataDir, id)?.workspace, 20000);
      await waitFor(() => load(dataDir, id)?.calls.find((c) => c.role === 'lint' && c.pgid) && exists(ws, 'report.xml'), 20000);
      requestAbort(id, { dataDir });
    },
  });
  assert.equal(a.st.status, 'ABORTED');
  assert.equal(a.st.calls.at(-1).status, 'aborted');
  gone(a.st);
});

test('L2 C2: 린트가 호출 전부터 있던 파일(추적·미추적)을 바꾸거나 지우면 BLOCKED(린트)이고 사유가 그것을 말한다 — 새 캐시는 지운다', async () => {
  const r = await runLint(base({ impl: { result: implOk(), write: { 'lint-out.txt': START_OUT, 'notes/keep.txt': 'agent', 'lint-delete': 'notes/keep.txt\nREADME.md\n', 'lint-make': '.lint-cache/x\n' } } }));
  const { st } = r;
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'lint');
  assert.equal(st.blocked.role, 'lint');
  assert.match(st.blocked.reason, /^린트 명령이 호출 전부터 있던 파일을 바꾸거나 지움: D README\.md, D notes\/keep\.txt \(/);
  assert.doesNotMatch(st.blocked.reason, /lint-cache/);
  assert.deepEqual(st.calls.at(-1).cleaned, ['.lint-cache/', '.lint-cache/x']);
  assert.equal(st.rounds[0].lint ?? null, null);
  assert.ok(treeFiles(st.workspace, st.rounds[0].tree).includes('notes/keep.txt'), '가져오기 대상은 그대로');
});

test('L2 C2: 린트 호출 전에 이미 회차 결과와 다르면(검증 에이전트가 남긴 파일) 사유는 린트 탓이 아니라 "린트 전에 격리 사본이 회차 결과와 다름"과 경로, 린트는 돌리지 않는다', async () => {
  const r = await runLint(base({ rev1: { result: allMet(), write: { 'rev-note.txt': '검증 메모' } } }));
  const { st } = r;
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'lint');
  assert.equal(st.blocked.role, 'lint');
  assert.match(st.blocked.reason, /^린트 전에 격리 사본이 1회차 결과와 다름: A rev-note\.txt \(린트 탓이 아님: 회차 결과를 정한 뒤\(검사 뒤\) 검증·중재 에이전트 등이 남긴 변경\)/);
  assert.doesNotMatch(st.blocked.reason, /린트 명령이/);
  assert.equal(count(st, 'lint'), 0, '결과 쪽 린트는 돌지 않음');
  assert.equal(count(st, 'lintStart'), 1);
  assert.equal(exists(st.workspace, 'rev-note.txt'), true, '앞 단계가 남긴 파일은 앱이 지우지 않음');
  assert.ok(!treeFiles(st.workspace, st.rounds[0].tree).includes('rev-note.txt'));
});

// cppcheck MISRA 애드온 모양의 가짜 린트로 흐름 전체
const SRC_START = ['#include <stdint.h>', '', 'int32_t g; /* misra: 8.4 A compatible declaration shall be visible */', '', 'int32_t f(int32_t x)', '{', '  return x;', '}', ''].join('\n');
const SRC_R1 = [
  '/* filter module */', '/* rev 2 */', '', '#include <stdint.h>', '', 'int32_t g; /* misra: 8.4 A compatible declaration shall be visible */', '', 'int32_t f(int32_t x)', '{', '  uint8_t u = 1U;', '  int32_t y = x;',
  '  return y + u; /* misra: 10.4 Unpermitted operand types in arithmetic conversion */', '}', '',
].join('\n');
const SRC_R2 = SRC_R1.replace('  return y + u; /* misra: 10.4 Unpermitted operand types in arithmetic conversion */', '  return y + (int32_t)u;');
const CPPCHECK = (log, extra = '--cppcheck-build-dir=.cppcheck-build') =>
  `mkdir -p .cppcheck-build && "${process.execPath}" "${FAKE_LINT}" cppcheck --fake-log="${log}" --addon=misra --quiet ${extra} --template='{file}:{line}: {id} {message}' "$PWD/src"`;

async function runCpp(scenario, lint, over = {}, { prep } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'a.c'), SRC_START);
  prep?.(repo);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'src');
  const env = setupFake(root, scenario);
  const log = path.join(root, 'lint.jsonl');
  const dataDir = env.LOGPOSE_DATA;
  const { id } = createTask(taskFile(repo, { lint: lint(log), ...over }), { dataDir });
  const st = await runTask(id, { dataDir });
  return { st, id, repo, dataDir, lints: () => readJsonl(log), args: () => readJsonl(env.FAKE_ARGS) };
}

test('L2 C3: cppcheck 모양 가짜 린트 — 빌드 캐시 폴더·절대 경로 출력, 기존 위반 1 + 새 위반 1 → 2회차 수정이 새 위반 줄을 받아 고침 → 새 0·기존 1로 READY, 캐시는 가져오기 트리에 없음', async () => {
  const r = await runCpp(
    base({ impl: { result: implOk(), write: { 'src/a.c': SRC_R1 } }, fix: { result: implOk('린트 수정'), write: { 'src/a.c': SRC_R2 } } }),
    (log) => CPPCHECK(log),
  );
  const { st } = r;
  const ws = st.workspace;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.rounds.length, 2);
  // 실제 출력: 시작 상태 사본·격리 사본의 절대 경로, stderr, exit 0
  const NEW_ABS = `${ws}/src/a.c:12: misra-c2012-10.4 Unpermitted operand types in arithmetic conversion`;
  const [l0, l1, l2] = r.lints();
  assert.equal(l0.out, `${lintStartDir(r.dataDir, r.id)}/src/a.c:3: misra-c2012-8.4 A compatible declaration shall be visible\n`);
  assert.equal(l1.out, `${ws}/src/a.c:6: misra-c2012-8.4 A compatible declaration shall be visible\n${NEW_ABS}\n`);
  assert.equal(l2.out, `${ws}/src/a.c:6: misra-c2012-8.4 A compatible declaration shall be visible\n`);
  const [first, second] = lintCalls(st);
  assert.deepEqual([first.exit, first.result.new, first.result.existing], [0, [NEW_ABS], 1]);
  assert.deepEqual([second.exit, second.result.new, second.result.existing], [0, [], 1]);
  assert.equal(st.rounds[0].outcome, 'next');
  assert.equal(st.rounds[1].outcome, 'READY');
  // 2회차 수정이 새 위반 줄 원문을 고칠 항목으로 받았다
  const fix = r.args().find((a) => a.role === 'fix');
  assert.ok(fix.prompt.includes(`\n${NEW_ABS}\n`), fix.prompt);
  assert.match(fix.prompt, /린트 새 위반 \(고칠 항목 1건\)/);
  // 빌드 캐시 폴더: 세 호출 모두 만들고 앱이 지웠다
  for (const c of st.calls.filter((x) => x.role.startsWith('lint'))) assert.deepEqual(c.cleaned, ['.cppcheck-build/', '.cppcheck-build/a.a1', '.cppcheck-build/files.txt'], `${c.role} #${c.n}`);
  assert.equal(exists(ws, '.cppcheck-build'), false);
  for (const rd of st.rounds) for (const f of treeFiles(ws, rd.tree)) assert.doesNotMatch(f, /cppcheck-build/);
  const done = await importTask(r.id, 'branch', { dataDir: r.dataDir });
  const imported = git(r.repo, 'ls-tree', '-r', '--name-only', done.imported.branch).split('\n');
  assert.ok(imported.includes('src/a.c'));
  assert.ok(!imported.some((f) => /cppcheck-build/.test(f)), imported.join(','));
  assert.equal(`${git(r.repo, 'show', `${done.imported.branch}:src/a.c`)}\n`, SRC_R2);
});

test('L2 C1: 원본 옆에 쓰는 보고서(cppcheck --dump의 <파일>.dump)도 지우고 원본·폴더는 그대로, 시작 상태 쪽도 같다', async () => {
  const r = await runCpp(base({ impl: { result: implOk() } }), (log) => CPPCHECK(log, '--dump'));
  const { st } = r;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  for (const c of st.calls.filter((x) => x.role.startsWith('lint'))) assert.deepEqual(c.cleaned, ['.cppcheck-build/', 'src/a.c.dump'], c.role);
  assert.equal(exists(st.workspace, 'src', 'a.c.dump'), false);
  assert.equal(fs.readFileSync(path.join(st.workspace, 'src', 'a.c'), 'utf8'), SRC_START);
  assert.deepEqual([lintCalls(st)[0].result.new, lintCalls(st)[0].result.existing], [[], 1]);
});

test('L2 C1: 무시 규칙에 걸린 곳의 캐시는 그대로 두고 회차 사이에 남는다(지우지 않음)', async () => {
  const r = await runCpp(
    base({ impl: { result: implOk(), write: { 'src/a.c': SRC_R1 } }, fix: { result: implOk('린트 수정'), write: { 'src/a.c': SRC_R2 } } }),
    // 앞 호출이 남긴 무시 대상 캐시는 다음 호출이 다시 쓰지 않는다(기존 파일을 바꾸면 무시 대상이어도 BLOCKED)
    (log) => CPPCHECK(log, '--cppcheck-build-dir=.cppcheck-build --fake-keep-cache').replaceAll('.cppcheck-build', 'ignored/cppcheck'),
  );
  const { st } = r;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  for (const c of st.calls.filter((x) => x.role.startsWith('lint'))) assert.deepEqual(c.cleaned, [], c.role);
  assert.equal(exists(st.workspace, 'ignored', 'cppcheck', 'a.a1'), true);
});

test('L2 C4: README·SKILL 린트 절 — 호출이 만든 미추적 파일은 앱이 지움, 기존 파일을 바꾸면 BLOCKED, Ubuntu cppcheck MISRA 명령 예', () => {
  const root = path.join(here, '..');
  for (const f of ['README.md', path.join('skills', 'logpose', 'SKILL.md')]) {
    const doc = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(doc, /린트 호출[^\n]*새로 만든[^\n]*미추적 파일·폴더[^\n]*앱이 지운다/, f);
    assert.match(doc, /호출 전부터 있던 파일[^\n]*바꾸거나 지우면[^\n]*BLOCKED/, f);
    assert.match(doc, /린트 전에 격리 사본이 회차 결과와 다름/, f);
    assert.match(doc, /Ubuntu/, f);
    assert.ok(doc.includes('sudo apt install cppcheck'), f);
    assert.ok(doc.includes("mkdir -p .cppcheck-build && cppcheck --quiet --addon=misra --cppcheck-build-dir=.cppcheck-build --template='{file}:{line}: {id} {message}' src"), f);
  }
});

// ───────────── L2 수정 1차 (FIX-1 … FIX-3) ─────────────
test('L2 FIX-1 (C1): 새 캐시 폴더에 무시된 a.a1과 비무시 files.txt가 함께 생기면 files.txt만 지우고 폴더·a.a1은 남긴다 → READY', async () => {
  const r = await runCpp(
    base({ impl: { result: implOk(), write: { 'src/a.c': SRC_R1 } }, fix: { result: implOk('린트 수정'), write: { 'src/a.c': SRC_R2 } } }),
    // 1회차가 남긴 무시된 a.a1은 2회차가 다시 쓰지 않는다(기존 파일을 바꾸면 무시 대상이어도 BLOCKED). 비무시 files.txt는 매번 새로 만들고 지운다
    (log) => CPPCHECK(log, '--cppcheck-build-dir=.cppcheck-build --fake-keep-cache'),
    {},
    { prep: (repo) => fs.appendFileSync(path.join(repo, '.gitignore'), '*.a1\n') },
  );
  const { st } = r;
  const ws = st.workspace;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const calls = st.calls.filter((x) => x.role.startsWith('lint'));
  assert.deepEqual(calls.map((c) => c.role), ['lintStart', 'lint', 'lint']);
  // 시작 상태·1회차: 새 폴더지만 무시된 a.a1이 남아 폴더는 지우지 않는다. 2회차: 폴더는 호출 전부터 있음
  for (const c of calls) assert.deepEqual(c.cleaned, ['.cppcheck-build/files.txt'], `${c.role} #${c.n}`);
  assert.equal(fs.readFileSync(path.join(ws, '.cppcheck-build', 'a.a1'), 'utf8'), '<analyzerinfo/>\n', '무시된 캐시는 그대로');
  assert.equal(exists(ws, '.cppcheck-build', 'files.txt'), false);
  for (const rd of st.rounds) for (const f of treeFiles(ws, rd.tree)) assert.doesNotMatch(f, /cppcheck-build/);
});

test('L2 FIX-1 (C1): removeNewUntracked — 새 비무시 파일·링크만 하나씩, 새 폴더는 깊은 것부터 비었을 때만 지운다. 무시된 것이 남은 폴더와 부모, 기존 항목, 링크 너머는 그대로', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.appendFileSync(path.join(repo, '.gitignore'), '*.a1\nkeep-ignored/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'ignore');
  const w = (p, c = 'x') => {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), c);
  };
  w('old/keep.txt'); // 호출 전부터 있던 미추적 파일
  fs.mkdirSync(path.join(repo, 'old-empty')); // 호출 전부터 있던 빈 폴더
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'o.txt'), 'out');
  const mark = G.markFromJson(JSON.parse(JSON.stringify(G.markToJson(await G.callMark(repo))))); // 저장했다 읽은 기준
  // 호출 중에 생긴 것
  w('old/new.txt');
  w('c/sub/files.txt');
  w('c/x.a1');
  fs.mkdirSync(path.join(repo, 'd', 'keep-ignored', 'e'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'e', 'f', 'g'), { recursive: true });
  fs.symlinkSync(outside, path.join(repo, 'link'));
  fs.mkdirSync(path.join(repo, 'ignored', 'new'), { recursive: true });
  const removed = await G.removeNewUntracked(repo, mark);
  assert.deepEqual(removed, ['c/sub/', 'c/sub/files.txt', 'e/', 'e/f/', 'e/f/g/', 'link', 'old/new.txt']);
  for (const p of ['old/keep.txt', 'old-empty', 'c/x.a1', 'd/keep-ignored/e', 'ignored/new', 'README.md']) assert.equal(exists(repo, p), true, p);
  assert.equal(fs.readFileSync(path.join(outside, 'o.txt'), 'utf8'), 'out', '링크를 따라가지 않음');
  assert.deepEqual(await G.removeNewUntracked(repo, mark), [], '다시 해도 지울 것 없음');
});

test('L2 FIX-2 (C1): 결과 쪽 린트가 캐시를 쓴 뒤 엔진이 끊기면 호출은 interrupted, 복구가 저장한 정리 기준으로 캐시를 지우고 같은 회차 재시도는 READY. 기준 기록이 없는 호출은 지우지 않는다', async () => {
  const engineUrl = new URL('../src/engine.js', import.meta.url).href;
  const CACHE = ['.lint-cache/', '.lint-cache/x/', '.lint-cache/x/y.bin', 'report.xml'];
  for (const legacy of [false, true]) {
    const root = tmpdir();
    const repo = makeRepo(path.join(root, 'repo'));
    fs.writeFileSync(path.join(repo, 'lint-out.txt'), START_OUT);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'lint');
    const env = setupFake(root, base({ impl: { result: implOk(), write: { 'lint-out.txt': START_OUT, 'lint-make': '.lint-cache/x/y.bin\nreport.xml\n' } } }));
    const dataDir = env.LOGPOSE_DATA;
    const log = path.join(root, 'lint.jsonl');
    const hold = path.join(root, 'hold');
    fs.writeFileSync(hold, '');
    const lint = `${lintCmd(log)}; case "$PWD" in *.lint-start) ;; *) [ -f "${hold}" ] && sleep 30;; esac; true`;
    const { id } = createTask(taskFile(repo, { lint }), { dataDir });
    const runner = spawn(process.execPath, ['--input-type=module', '-e', `const E = await import(${JSON.stringify(engineUrl)}); await E.runTask(${JSON.stringify(id)}, { dataDir: ${JSON.stringify(dataDir)} });`], { env: process.env, stdio: 'ignore' });
    const ws = load(dataDir, id).workspace;
    const call = await waitFor(() => load(dataDir, id)?.calls.find((c) => c.role === 'lint' && c.pgid && c.leaderStart) && exists(ws, 'report.xml') && load(dataDir, id).calls.find((c) => c.role === 'lint'), 30000);
    const pgid = call.pgid;
    await new Promise((res) => {
      runner.once('exit', res);
      runner.kill('SIGKILL');
    });
    assert.equal(alive(pgid), true, '엔진만 죽고 린트 그룹은 남음');
    assert.ok(call.cleanBase && exists(callPath(dataDir, id, call.n, 'clean.json')), '띄우기 전에 정리 기준 저장');
    if (legacy) {
      // 정리 기준 기록이 없는 과거 호출
      const s0 = load(dataDir, id);
      delete s0.calls.find((c) => c.n === call.n).cleanBase;
      fs.writeFileSync(path.join(dataDir, 'tasks', `${id}.json`), JSON.stringify(s0));
      fs.rmSync(callPath(dataDir, id, call.n, 'clean.json'));
    }
    assert.deepEqual(await recover({ dataDir }), [id]);
    const st = load(dataDir, id);
    assert.equal(st.status, 'BLOCKED');
    assert.equal(st.blocked.code, 'restart');
    const c = st.calls.find((x) => x.n === call.n);
    assert.equal(c.status, 'interrupted');
    await waitFor(() => !alive(pgid), 5000);
    if (legacy) {
      assert.equal(c.cleaned, undefined);
      assert.equal(exists(ws, 'report.xml'), true, '추정으로 지우지 않음');
      assert.equal(exists(ws, '.lint-cache', 'x', 'y.bin'), true);
      continue;
    }
    assert.deepEqual(c.cleaned, CACHE);
    assert.equal(c.error, null);
    assert.doesNotMatch(st.blocked.reason, /정리 실패/);
    assert.equal(exists(ws, 'report.xml'), false);
    assert.equal(exists(ws, '.lint-cache'), false);
    assert.equal(G.snapshot(ws), st.rounds[0].tree, '캐시 없이 회차 결과 그대로');
    fs.rmSync(hold);
    const done = await retryTask(id, { dataDir });
    assert.equal(done.status, 'READY', JSON.stringify(done.blocked));
    assert.equal(done.rounds.length, 1, '같은 회차');
    assert.deepEqual(lintCalls(done).map((x) => x.status), ['interrupted', 'ok']);
    assert.deepEqual(lintCalls(done)[1].cleaned, CACHE);
  }
});

test('L2 FIX-3 (C2): 시작 상태 린트가 시작 상태에만 있는 추적 파일을 덮어쓰면 BLOCKED(린트, lintStart) — 사유에 경로, 기준선 미저장, 결과 쪽 린트 미실행', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'lint-out.txt'), START_OUT);
  fs.writeFileSync(path.join(repo, 'only-start.c'), 'int old;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'lint');
  const env = setupFake(root, base());
  const dataDir = env.LOGPOSE_DATA;
  const log = path.join(root, 'lint.jsonl');
  // 검사 명령이 only-start.c를 지운다 → 회차 결과에는 없고 시작 상태에만 있다. 린트는 있으면 덮어쓰고 캐시도 만든다
  const lint = `[ -f only-start.c ] && echo '/* lint */' > only-start.c; mkdir -p .lint-cache && echo c > .lint-cache/c; ${lintCmd(log)}`;
  const { id } = createTask(taskFile(repo, { lint, check: 'rm -f only-start.c' }), { dataDir });
  const st = await runTask(id, { dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'lint');
  assert.equal(st.blocked.label, '린트 명령 실행 불가');
  assert.equal(st.blocked.role, 'lintStart');
  assert.match(st.blocked.reason, /^린트 명령\(시작 상태\)이 호출 전부터 있던 파일을 바꾸거나 지움: M only-start\.c \(/);
  assert.doesNotMatch(st.blocked.reason, /lint-cache/);
  const c = st.calls.at(-1);
  assert.deepEqual([c.role, c.status, c.error], ['lintStart', 'failed', st.blocked.reason]);
  assert.deepEqual(c.cleaned, ['.lint-cache/', '.lint-cache/c']);
  assert.equal(st.lintStart, undefined, '기준선을 저장하지 않음');
  assert.equal(c.result, null);
  assert.equal(exists(callPath(dataDir, id, c.n, 'json')), false);
  assert.equal(count(st, 'lint'), 0, '결과 쪽 린트는 돌지 않음');
  assert.equal(readJsonl(log).length, 1);
  assert.equal(fs.existsSync(lintStartDir(dataDir, id)), false);
});

// ───────────── L2 수정 2차 (FIX-4·FIX-5) ─────────────
// 검사가 무시 대상 보고서(ignored/check.log)를 만든다. 결과 쪽 린트에서만 then을 실행한다
const CHECK_REPORT = "mkdir -p ignored && printf 'check report\\n' > ignored/check.log";
async function runIgnoredReport(then) {
  return runLint(base(), { check: CHECK_REPORT }, { lint: (log) => `case "$PWD" in *.lint-start) ;; *) ${then};; esac; ${lintCmd(log)}` });
}

test('L2 FIX-4 (C1): 린트가 추적된 무시 규칙을 바꿔 기존 무시 보고서가 비무시 미추적이 되어도 지우지 않는다 — BLOCKED(린트) 사유에 무시 규칙 경로, 보고서 내용 보존', async () => {
  const r = await runIgnoredReport("printf '# changed\\n' > .gitignore; mkdir -p .lint-cache && echo c > .lint-cache/c");
  const { st } = r;
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'lint');
  assert.equal(st.blocked.role, 'lint');
  assert.match(st.blocked.reason, /^린트 명령이 호출 전부터 있던 파일을 바꾸거나 지움: M \.gitignore \(/);
  assert.doesNotMatch(st.blocked.reason, /check\.log|lint-cache/, '무시 여부만 달라진 기존 보고서는 변경 파일이 아님');
  assert.equal(fs.readFileSync(path.join(st.workspace, 'ignored', 'check.log'), 'utf8'), 'check report\n', '기존 보고서 보존');
  assert.deepEqual(st.calls.at(-1).cleaned, ['.lint-cache/', '.lint-cache/c'], '새 비무시 캐시는 지움');
  assert.equal(st.rounds[0].lint ?? null, null);
});

test('L2 FIX-4 (C1): removeNewUntracked — 호출 전 기준은 무시 여부와 무관한 전체 경로, 종류가 바뀐 기존 경로도 지우지 않는다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.mkdirSync(path.join(repo, 'ignored', 'r'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'ignored', 'r', 'report.txt'), 'old report');
  fs.writeFileSync(path.join(repo, 'was-file'), 'f');
  fs.mkdirSync(path.join(repo, 'was-dir'));
  const mark = G.markFromJson(JSON.parse(JSON.stringify(G.markToJson(await G.callMark(repo)))));
  assert.ok(mark.paths.has('ignored/r/report.txt') && mark.paths.has('ignored/r') && mark.paths.has('README.md'));
  assert.ok(![...mark.paths].some((p) => p === '.git' || p.startsWith('.git/')), '.git 제외');
  // 호출 중: 무시 규칙을 지워 기존 보고서가 비무시 미추적이 됨, 종류 바꿈, 새 파일
  fs.writeFileSync(path.join(repo, '.gitignore'), '');
  fs.rmSync(path.join(repo, 'was-file'));
  fs.mkdirSync(path.join(repo, 'was-file'));
  fs.rmdirSync(path.join(repo, 'was-dir'));
  fs.writeFileSync(path.join(repo, 'was-dir'), 'now file');
  fs.writeFileSync(path.join(repo, 'ignored', 'r', 'new.txt'), 'n');
  assert.deepEqual(await G.removeNewUntracked(repo, mark), ['ignored/r/new.txt']);
  assert.equal(fs.readFileSync(path.join(repo, 'ignored', 'r', 'report.txt'), 'utf8'), 'old report');
  assert.equal(fs.statSync(path.join(repo, 'was-file')).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(repo, 'was-dir'), 'utf8'), 'now file');
  // 이전 형식(files·dirs)은 읽지 않는다
  assert.throws(() => G.markFromJson({ files: [], dirs: [] }), /이전 형식/);
});

test('L2 FIX-4 (C1): 재시작 복구 — 전체 경로 목록이 없는 이전 형식 정리 기준이면 지우지 않고 사유를 호출 기록에 남긴다', async () => {
  const engineUrl = new URL('../src/engine.js', import.meta.url).href;
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'lint-out.txt'), START_OUT);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'lint');
  const env = setupFake(root, base({ impl: { result: implOk(), write: { 'lint-out.txt': START_OUT, 'lint-make': 'report.xml\n' } } }));
  const dataDir = env.LOGPOSE_DATA;
  const lint = `${lintCmd(path.join(root, 'lint.jsonl'))}; case "$PWD" in *.lint-start) ;; *) sleep 30;; esac; true`;
  const { id } = createTask(taskFile(repo, { lint }), { dataDir });
  const runner = spawn(process.execPath, ['--input-type=module', '-e', `const E = await import(${JSON.stringify(engineUrl)}); await E.runTask(${JSON.stringify(id)}, { dataDir: ${JSON.stringify(dataDir)} });`], { env: process.env, stdio: 'ignore' });
  const ws = load(dataDir, id).workspace;
  const call = await waitFor(() => load(dataDir, id)?.calls.find((c) => c.role === 'lint' && c.pgid && c.leaderStart) && exists(ws, 'report.xml') && load(dataDir, id).calls.find((c) => c.role === 'lint'), 30000);
  await new Promise((res) => {
    runner.once('exit', res);
    runner.kill('SIGKILL');
  });
  fs.writeFileSync(callPath(dataDir, id, call.n, 'clean.json'), JSON.stringify({ cwd: ws, files: [], dirs: [] }));
  assert.deepEqual(await recover({ dataDir }), [id]);
  const st = load(dataDir, id);
  const c = st.calls.find((x) => x.n === call.n);
  assert.equal(c.status, 'interrupted');
  assert.equal(c.cleaned, undefined);
  assert.match(c.cleanError, /전체 경로 목록이 없는 이전 형식/);
  assert.equal(c.error, c.cleanError);
  assert.equal(exists(ws, 'report.xml'), true, '추정으로 지우지 않음');
  await waitFor(() => !alive(call.pgid), 5000);
});

test('L2 FIX-5 (C2): 검사가 만든 무시 대상 보고서를 린트가 같은 크기로 덮어쓰거나 지우면 BLOCKED(린트) — 사유에 경로, 결과 미저장', async () => {
  for (const [then, line] of [
    ["printf 'lint! report\\n' > ignored/check.log", 'M ignored/check.log'],
    ['rm ignored/check.log', 'D ignored/check.log'],
  ]) {
    const r = await runIgnoredReport(then);
    const { st } = r;
    assert.equal(st.status, 'BLOCKED', then);
    assert.equal(st.blocked.code, 'lint');
    assert.equal(st.blocked.role, 'lint');
    assert.ok(st.blocked.reason.startsWith(`린트 명령이 호출 전부터 있던 파일을 바꾸거나 지움: ${line} (`), st.blocked.reason);
    const c = st.calls.at(-1);
    assert.deepEqual([c.role, c.status, c.error], ['lint', 'failed', st.blocked.reason]);
    assert.equal(st.rounds[0].lint ?? null, null);
    assert.equal(exists(callPath(r.dataDir, r.id, c.n, 'json')), false);
  }
});

test('L2 FIX-5 (C2): 시작 상태 린트가 호출 전부터 있던 무시 대상 파일(강제 추적)을 같은 크기로 덮어쓰면 BLOCKED(lintStart), 기준선 미저장', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'lint-out.txt'), START_OUT);
  fs.mkdirSync(path.join(repo, 'ignored'));
  fs.writeFileSync(path.join(repo, 'ignored', 'cfg.txt'), 'aaaa\n');
  git(repo, 'add', '-A');
  git(repo, 'add', '-f', 'ignored/cfg.txt');
  git(repo, 'commit', '-q', '-m', 'lint');
  const env = setupFake(root, base());
  const dataDir = env.LOGPOSE_DATA;
  const lint = `case "$PWD" in *.lint-start) printf 'bbbb\\n' > ignored/cfg.txt;; esac; ${lintCmd(path.join(root, 'lint.jsonl'))}`;
  const { id } = createTask(taskFile(repo, { lint }), { dataDir });
  const st = await runTask(id, { dataDir });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.role, 'lintStart');
  assert.match(st.blocked.reason, /^린트 명령\(시작 상태\)이 호출 전부터 있던 파일을 바꾸거나 지움: M ignored\/cfg\.txt \(/);
  assert.equal(st.lintStart, undefined);
  assert.equal(count(st, 'lint'), 0);
});

test('L2 FIX-3·FIX-4 (C2·C4): README·SKILL — 두 호출 모두 기존 파일 변경을 검사, 폴더는 비었을 때만 지움, GCC 필터 예는 없음', () => {
  const root = path.join(here, '..');
  for (const f of ['README.md', path.join('skills', 'logpose', 'SKILL.md')]) {
    const doc = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(doc, /두 호출 모두[^\n]*기존 파일[^\n]*검사/, f);
    assert.match(doc, /비어 있을 때만/, f);
    assert.doesNotMatch(doc, /통째로/, f);
    assert.doesNotMatch(doc, /gcc -fsyntax-only|grep -E ':\[0-9\]\+/, f);
  }
});
