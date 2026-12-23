// L15 진행 화면 요약: 선택 역할 sum이 에이전트 호출의 활동 기록을 한국어로 요약한다. 가짜 에이전트와 짧게 줄인 간격(시험 전용 주입)만 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeArgs, codexArgs } from '../src/agents.js';
import * as D from '../src/derive.js';
import { abortTask, createTask, gitBashFor, raiseLimits, lifecycle, runTask } from '../src/engine.js';
import { digestTracker, resultLines, toLines } from '../src/events.js';
import { SUM_ASK, SUM_INPUT_MAX, SUM_MAX, buildSumPrompt, validateSum } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { suggestLimits } from '../src/limits.js';
import { callPath, load, save } from '../src/store.js';
import { SUM_FIRST_MS, SUM_GAP_MS, Summarizer } from '../src/summary.js';
import { validateTask } from '../src/taskfile.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { alive, allMet, FAKE, implOk, makeRepo, medNone, setupFake, sleep, taskFile, tmpdir, waitFor } from './helpers.js';
import { rewind, runScenario as runV2 } from './v2-fixture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const LP = path.join(ROOT, 'skills', 'logpose', 'scripts', 'lp.mjs');
const SUM_ROLE = { kind: 'claude', model: 'claude-haiku-5-5' };
const FAST = { gapMs: 300, firstMs: 0, pollMs: 25 };
// 끝난 두 회차 작업(화면 시험의 바탕). 시험들이 돌기 전에 만든다(가짜 시나리오 환경 변수를 다른 시험과 겹쳐 쓰지 않게)
const ready = await runV2();
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

/** 시험용 요약 반환: {call}은 가짜가 대상 호출 번호로 바꾼다 */
const sumResult = (over = {}) => ({
  now: '시험을 고치는 중 #{call}',
  why: '검사에서 시험 하나가 실패해 원인을 보고 있다',
  done: [
    { at: '10:01', title: '구조 파악', text: '저장소 파일을 읽었다' },
    { at: '10:05', title: '시험 작성', text: 'C1 시험을 먼저 썼다' },
  ],
  conditions: [{ id: 'C1', text: 'c1 시험을 쓰는 중' }],
  ...over,
});

/** 본 호출이 활동을 여러 번 낸다 */
const ticks = (n, every = 120) => Array.from({ length: n }, (_, i) => ({ afterMs: every, bash: { command: `npm test -- part${i}`, description: `시험 ${i}번 묶음 돌리기`, out: `# pass ${i}\n# fail 0` } }));

const base = (over = {}) => ({
  impl: { result: implOk(), write: { 'c1.txt': '1' } },
  rev1: { result: allMet() },
  rev2: { result: allMet() },
  med: { result: medNone() },
  ...over,
});

const readArgs = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** 작업 하나를 끝까지 (sum 역할·간격 주입) → { st, args, sums(시작 기록), ends(끝 기록) } */
async function run(scenario, { over = {}, sum = SUM_ROLE, timing = FAST, onStart } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  const dataDir = env.LOGPOSE_DATA;
  const tf = taskFile(repo, over);
  if (sum) tf.roles = { ...tf.roles, sum };
  const { id } = createTask(tf, { dataDir });
  const p = runTask(id, { dataDir, sumTiming: timing });
  if (onStart) await onStart({ id, dataDir, root, env });
  const st = await p;
  const args = readArgs(env.FAKE_ARGS);
  return { st, args, sums: args.filter((a) => a.role === 'sum' && a.prompt), ends: args.filter((a) => a.role === 'sum' && a.end), root, dataDir, id, env };
}

// ───────────── C1 ─────────────

test('C1: roles.sum은 선택 역할 — 다른 역할과 같은 검증, 없으면 roles에 키가 없고 앱이 모델을 채우지 않는다', () => {
  const repo = makeRepo(path.join(tmpdir(), 'repo'));
  const ok = validateTask({ ...taskFile(repo), roles: { ...taskFile(repo).roles, sum: { kind: 'claude', model: 'claude-haiku-5-5', effort: 'low' } } });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.task.roles.sum, { kind: 'claude', model: 'claude-haiku-5-5', effort: 'low' });
  const none = validateTask(taskFile(repo));
  assert.equal(none.ok, true);
  assert.equal(Object.hasOwn(none.task.roles, 'sum'), false);
  const bad = validateTask({ ...taskFile(repo), roles: { ...taskFile(repo).roles, sum: { kind: 'gpt', model: '' } } });
  assert.equal(bad.ok, false);
  const fields = bad.errors.map((e) => e.field);
  assert.ok(fields.includes('roles.sum.kind') && fields.includes('roles.sum.model'), fields.join(','));
  const notObj = validateTask({ ...taskFile(repo), roles: { ...taskFile(repo).roles, sum: 'haiku' } });
  assert.deepEqual(notObj.errors.map((e) => e.field), ['roles.sum']);
});

test('C1: sum이 없으면 요약 호출이 한 번도 없고, 진행 중 상세의 summary는 null이며 활동은 지금 모양 그대로', async () => {
  let mid = null;
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(4), sleepMs: 300 } }), {
    sum: null,
    onStart: async ({ id, dataDir }) => {
      await waitFor(() => load(dataDir, id).calls.some((c) => c.role === 'impl' && c.status === 'running'));
      await sleep(400);
      mid = V.taskDetail(load(dataDir, id), { live: {} });
    },
  });
  assert.equal(r.st.status, 'READY');
  assert.equal(r.sums.length, 0, '요약 호출 없음');
  assert.ok(r.st.calls.every((c) => c.summary === undefined && c.sumUsd === undefined));
  const call = mid.headline.live.flatMap((l) => l.calls)[0];
  assert.equal(call.summary, null);
  assert.deepEqual(Object.keys(call.activity).sort(), ['counts', 'feed', 'idleMs', 'lastAt', 'memo', 'shell', 'started', 'steps']);
  assert.equal(mid.condNotes, null);
  assert.equal(mid.sumUsd, 0);
  assert.doesNotMatch(R.nowCalls(mid), /원래 기록 보기|sumbox/);
});

// ───────────── C2 ─────────────

test('C2: 서버 경로의 간격은 60초 이상으로 고정 — 기본값과, 서버가 runTask에 간격을 넘기지 않음', () => {
  assert.ok(SUM_GAP_MS >= 60_000);
  assert.equal(SUM_FIRST_MS, 30_000);
  const src = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  assert.doesNotMatch(src, /sumTiming/);
  assert.match(fs.readFileSync(path.join(ROOT, 'src', 'engine.js'), 'utf8'), /sumTiming = null/);
});

test('C2: 활동이 이어지는 동안 요약은 동시에 하나만, 시작 간격은 gap 이상, 겹치지 않는다', async () => {
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(14, 120) }, sum: { result: sumResult(), sleepMs: 450 } }));
  assert.equal(r.st.status, 'READY', JSON.stringify(r.st.blocked));
  const impl = r.sums.filter((s) => /호출 #1\)/.test(s.prompt));
  assert.ok(impl.length >= 2, `구현 요약 ${impl.length}번`);
  const all = [...r.sums].sort((a, b) => a.t - b.t);
  for (let i = 1; i < impl.length; i++) {
    assert.ok(impl[i].t - impl[i - 1].t >= FAST.gapMs, `간격 ${impl[i].t - impl[i - 1].t}ms`);
    const prevEnd = r.ends.find((e) => e.pid === impl[i - 1].pid);
    assert.ok(prevEnd && prevEnd.end <= impl[i].t, '앞 요약이 끝나기 전에 다음 요약이 시작됨');
  }
  assert.ok(all.length >= impl.length);
});

test('C2: 새 활동이 없으면 부르지 않는다 — 시작 때 활동 한 번뿐인 호출은 요약 1번, 검사 단계에는 요약이 없다', async () => {
  const r = await run(base({ impl: { result: implOk(), sleepMs: 1200 }, sum: { result: sumResult() } }), { over: { check: 'sleep 0.8' } });
  assert.equal(r.st.status, 'READY', JSON.stringify(r.st.blocked));
  assert.equal(r.sums.filter((s) => /호출 #1\)/.test(s.prompt)).length, 1);
  const chk = r.st.calls.find((c) => c.role === 'check');
  assert.equal(r.sums.filter((s) => s.t >= Date.parse(chk.startedAt) && s.t <= Date.parse(chk.endedAt)).length, 0, '검사 중 요약');
  assert.equal(r.sums.filter((s) => /호출 #2\)/.test(s.prompt)).length, 0);
  assert.equal(chk.summary, undefined);
});

// ───────────── C3 ─────────────

const cl = (o) => JSON.stringify(o);
const bashUse = (id, command, description) => cl({ type: 'assistant', timestamp: '2026-12-23T01:02:03.000Z', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, description } }] } });
const toolRes = (id, content, isError = false) => cl({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] } });

test('C3: 활동 재료 — Bash 설명, 실패·성공한 명령 결과의 요점, 메모. 결과가 오면 새 활동으로 다시 센다', () => {
  const WS = '/work/T-9';
  const d = digestTracker({ root: WS, home: '/home/u' });
  const lines = toLines(
    [
      bashUse('b1', 'timeout 120 node --test test/a.test.js', 'Run full test suite, show failures'),
      toolRes('b1', 'ok 1\nok 2\n# pass 2\n# fail 0\n'),
      bashUse('b2', `python3 - <<'EOF'\nprint(1)\nEOF`, '격리 사본 파일 정리'),
      toolRes('b2', `Traceback\n  File "${WS}/x.py"\nValueError: bad`, true),
      cl({ type: 'assistant', message: { content: [{ type: 'text', text: '이제 C2 시험을 고친다' }] } }),
      cl({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: `${WS}/src/a.js` } }] } }),
    ].join('\n'),
    { root: WS },
  );
  assert.equal(d.push(lines, '2026-12-23T01:00:00.000Z'), true);
  const xs = d.since(0);
  const b1 = xs.find((x) => x.target.startsWith('timeout'));
  assert.equal(b1.desc, 'Run full test suite, show failures');
  assert.equal(b1.out, '# pass 2 / # fail 0');
  const b2 = xs.find((x) => x.desc === '격리 사본 파일 정리');
  assert.equal(b2.fail, 'File "x.py" / ValueError: bad');
  assert.ok(xs.some((x) => x.kind === 'memo' && x.target === '이제 C2 시험을 고친다'));
  assert.ok(xs.some((x) => x.kind === 'edit' && x.target === 'src/a.js'));
  const seq = d.seq;
  assert.deepEqual(d.since(seq), []);
  assert.equal(d.push(toLines(cl({ type: 'system', subtype: 'thinking_tokens' }))), false, '생각 줄은 새 활동이 아니다');
  // codex 명령: 성공한 결과의 끝줄
  const cx = toLines(cl({ type: 'item.completed', item: { id: 'c9', type: 'command_execution', command: 'npm test', exit_code: 0, aggregated_output: 'a\nb\n# pass 9\n' } }));
  assert.equal(d.push(cx), true);
  assert.equal(d.since(seq).at(-1).out, 'b / # pass 9');
});

test('C3: 요약 입력은 크기 상한 안 — 수천 줄 기록이어도 넘지 않고 최근 것이 남는다. 조건 목록·직전 요약이 들어간다', () => {
  const task = taskFile('/r');
  const items = Array.from({ length: 5000 }, (_, i) => ({ seq: i + 1, t: '2026-12-23T01:00:00.000Z', kind: 'run', target: `node --test test/case-${i}.test.js`, desc: `시험 ${i} 돌리기`, out: `# pass ${i}` }));
  const prev = { now: '직전 요약 문장', why: '사정', done: [{ at: '10:00', title: '읽기', text: '읽었다' }], conditions: [] };
  const p = buildSumPrompt({ task, round: 1, attempt: 2, role: 'impl', call: 3, items, prev });
  assert.ok(Buffer.byteLength(p) <= SUM_INPUT_MAX, `${Buffer.byteLength(p)}바이트`);
  assert.match(p, /^\[logpose role=sum round=1 attempt=2\]/);
  assert.match(p, /case-4999/);
  assert.doesNotMatch(p, /case-0\.test/);
  assert.match(p, /오래된 활동 \d+건은 길이 상한으로 뺌/);
  for (const c of task.conditions) assert.match(p, new RegExp(`- ${c.id}: `));
  assert.match(p, /직전 요약 문장/);
  // 지시: 한국어, 기록에 없는 것·충족 판정 금지, 길이 상한
  assert.match(p, /한국어로 쓴다/);
  assert.match(p, /기록에 없는 것은 쓰지 않는다/);
  assert.match(p, /충족·미충족을 판정하지 않는다/);
  assert.match(p, new RegExp(`${SUM_ASK.now}자 이내`));
  assert.match(p, /도구를 쓰지 않/);
  // 구현·수정이 아닌 호출은 조건 줄을 비운다
  assert.match(buildSumPrompt({ task, round: 1, role: 'rev1', call: 4, items: [] }), /conditions: 빈 배열/);
});

test('C3: 요약 에이전트는 도구가 없다 — claude는 --tools ""만(허용·거부 목록 없음), codex는 read-only', () => {
  for (const platform of ['linux', 'win32']) {
    const a = claudeArgs({ role: 'sum', model: 'claude-haiku-5-5', schema: { type: 'object' }, platform });
    const i = a.indexOf('--tools');
    assert.ok(i >= 0 && a[i + 1] === '', a.join(' '));
    for (const x of ['--allowedTools', '--disallowedTools', 'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep']) assert.ok(!a.includes(x), x);
    assert.ok(a.includes('--json-schema') && a.includes('--model'));
  }
  const c = codexArgs({ role: 'sum', model: 'sol', cwd: '/tmp/e', schemaFile: 's', outFile: 'o' });
  assert.equal(c[c.indexOf('-s') + 1], 'read-only');
  // 다른 역할은 그대로
  assert.ok(claudeArgs({ role: 'impl', model: 'm', schema: {} }).includes('--allowedTools'));
});

test('C3: validateSum — done 최근 6개, 항목별 길이 상한, 모르는 조건 id·중복 버림, 형식이 틀리면 ok:false, 구현·수정이 아니면 조건 비움', () => {
  const task = taskFile('/r');
  const long = '가'.repeat(150);
  const out = {
    now: long,
    why: long + long,
    done: Array.from({ length: 7 }, (_, i) => ({ at: `10:0${i}`, title: long, text: long })),
    conditions: [{ id: 'C1', text: long }, { id: 'C9', text: 'x' }, { id: 'C1', text: '중복' }, { id: 'C2', text: ' ' }],
  };
  const v = validateSum(out, { task, work: true });
  assert.equal(v.ok, true);
  assert.equal(v.value.done.length, 6);
  assert.equal(v.value.done[0].at, '10:01');
  assert.equal([...v.value.now].length, SUM_MAX.now);
  assert.ok(v.value.now.endsWith('…'));
  assert.equal([...v.value.why].length, SUM_MAX.why);
  assert.equal([...v.value.done[0].title].length, SUM_MAX.title);
  assert.equal([...v.value.done[0].text].length, SUM_MAX.text);
  assert.deepEqual(v.value.conditions.map((c) => c.id), ['C1']);
  assert.equal([...v.value.conditions[0].text].length, SUM_MAX.cond);
  assert.deepEqual(validateSum(out, { task, work: false }).value.conditions, []);
  assert.equal(validateSum({ now: 'x', why: 'y', done: 'z', conditions: [] }, { task }).ok, false);
  assert.equal(validateSum({ now: 'x', why: 'y', done: [], conditions: [], extra: 1 }, { task }).ok, false);
  assert.equal(validateSum({ now: ' ', why: 'y', done: [], conditions: [] }, { task }).ok, false);
});

test('C3: 실제 흐름 — 요약 지시문에 조건 id·Bash 설명·직전 요약이 들어가고, claude 요약은 --tools ""로 빈 폴더에서 뜬다', async () => {
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(10, 100) }, sum: { result: sumResult(), sleepMs: 50 } }));
  assert.equal(r.st.status, 'READY');
  const impl = r.sums.filter((s) => /호출 #1\)/.test(s.prompt));
  assert.ok(impl.length >= 2, `${impl.length}`);
  for (const id of ['C1', 'C2', 'C3', 'C4']) assert.match(impl[0].prompt, new RegExp(`- ${id}: `));
  assert.ok(impl.some((x) => /실행 npm test -- part\d+ — 시험 \d+번 묶음 돌리기 → # pass \d+ \/ # fail 0/.test(x.prompt)), 'Bash 설명·결과 끝줄');
  assert.match(impl[0].prompt, /\(없음 — 첫 요약\)/);
  assert.match(impl[1].prompt, /시험을 고치는 중 #1/, '둘째 요약에 직전 요약');
  const i = impl[0].argv.indexOf('--tools');
  assert.equal(impl[0].argv[i + 1], '');
  assert.ok(!impl[0].argv.includes('--allowedTools'));
  assert.notEqual(impl[0].cwd, r.st.workspace);
  assert.deepEqual(fs.readdirSync(impl[0].cwd), []);
});

// ───────────── C4 ─────────────

test('C4: 요약의 실패·형식 오류·해석 불가·늦은 응답은 작업에 영향이 없다 — sum 없는 작업과 같은 상태·같은 호출, 늦은 결과는 붙지 않는다', async () => {
  const impl = { result: implOk(), ticks: ticks(3, 100), sleepMs: 200 };
  const plain = await run(base({ impl }), { sum: null });
  assert.equal(plain.st.status, 'READY');
  const roles = plain.st.calls.map((c) => `${c.role}:${c.status}`);
  const cases = {
    exit: { result: sumResult(), exit: 1 },
    raw: { raw: '이건 JSON이 아님' },
    shape: { result: { now: 1, why: [], done: {}, conditions: null } },
    late: { result: sumResult(), sleepMs: 3000 },
  };
  for (const [k, sum] of Object.entries(cases)) {
    const r = await run(base({ impl, sum }));
    assert.equal(r.st.status, 'READY', `${k}: ${JSON.stringify(r.st.blocked)}`);
    assert.deepEqual(r.st.calls.map((c) => `${c.role}:${c.status}`), roles, k);
    assert.ok(r.st.calls.every((c) => c.summary === undefined), `${k}: 요약이 붙음`);
    assert.equal(r.st.rounds.length, 1);
    if (k !== 'late') assert.ok(r.st.calls.some((c) => c.sumError), `${k}: sumError`);
  }
});

test('C4: 본 호출이 끝나면 늦은 요약 프로세스를 기다리지 않고 끝낸다 — 다음 단계(검사)는 요약 끝보다 먼저 시작', async () => {
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(2, 100), sleepMs: 300 }, sum: { result: sumResult(), sleepMs: 8000 } }));
  assert.equal(r.st.status, 'READY');
  const s = r.sums.find((x) => /호출 #1\)/.test(x.prompt));
  assert.ok(s, '구현 요약이 시작됨');
  const chk = r.st.calls.find((c) => c.role === 'check');
  assert.ok(Date.parse(chk.startedAt) < s.t + 8000, '검사가 요약을 기다림');
  assert.equal(r.ends.filter((e) => e.pid === s.pid).length, 0, '요약이 끝까지 돌았음');
  await waitFor(() => !alive(s.pid), 5000);
  assert.equal(r.st.calls[0].summary, undefined);
});

test('C4: 중단(lp abort)하면 돌던 요약 프로세스도 끝난다', async () => {
  let pid = null;
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(2, 50), sleepMs: 20_000 }, sum: { result: sumResult(), sleepMs: 20_000 } }), {
    onStart: async ({ id, dataDir, env }) => {
      pid = (await waitFor(() => readArgs(env.FAKE_ARGS).find((a) => a.role === 'sum' && a.pid))).pid;
      assert.ok(alive(pid));
      const st = await abortTask(id, { dataDir, waitMs: 10_000 });
      assert.equal(st.status, 'ABORTED');
    },
  });
  assert.equal(r.st.status, 'ABORTED');
  await waitFor(() => !alive(pid), 5000);
});

test('C4: 서버를 끄면(startServer close) 돌던 요약 프로세스가 끝난다', async () => {
  let pid = null;
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(2, 50), sleepMs: 20_000 }, sum: { result: sumResult(), sleepMs: 20_000 } }), {
    timing: { ...FAST, gapMs: 60_000 },
    onStart: async ({ id, dataDir, env }) => {
      const srv = await startServer({ dataDir, port: 0 });
      pid = (await waitFor(() => readArgs(env.FAKE_ARGS).find((a) => a.role === 'sum' && a.pid))).pid;
      assert.ok(alive(pid));
      await srv.close();
      await waitFor(() => !alive(pid), 5000);
      await abortTask(id, { dataDir, waitMs: 10_000 });
    },
  });
  assert.equal(r.st.status, 'ABORTED');
});

test('C4: 검증 둘이 함께 돌면 요약은 각자의 호출 기록에만 붙는다', async () => {
  let seen = null;
  const rev = { result: allMet(), ticks: ticks(4, 100), sleepMs: 300 };
  const r = await run(base({ rev1: rev, rev2: rev, sum: { result: sumResult({ conditions: [] }), sleepMs: 30 } }), {
    onStart: async ({ id, dataDir }) => {
      seen = await waitFor(() => {
        const st = load(dataDir, id);
        const revs = st.calls.filter((c) => (c.role === 'rev1' || c.role === 'rev2') && c.status === 'running' && c.summary);
        return revs.length === 2 ? st : null;
      }, 15_000);
    },
  });
  assert.equal(r.st.status, 'READY');
  const d = V.taskDetail(seen, { live: {} });
  const calls = d.headline.live.flatMap((l) => l.calls);
  assert.equal(calls.length, 2);
  for (const c of calls) assert.equal(c.summary.now, `시험을 고치는 중 #${c.n}`);
  const html = R.nowCalls(d);
  for (const c of calls) assert.match(html, new RegExp(`시험을 고치는 중 #${c.n}`));
});

// ───────────── C5 ─────────────

const SUM = (over = {}) => ({
  at: '2026-12-23T01:07:00.000Z',
  now: '실패한 시험 원인을 찾는 중',
  why: '검사에서 C2 시험이 실패해 로그를 읽고 있다',
  done: [
    { at: '10:01', title: '구조 파악', text: '저장소를 읽었다' },
    { at: '10:04', title: '시험 작성', text: 'C1 시험을 썼다' },
    { at: '10:07', title: '시험 실행', text: '전체 시험을 돌렸다' },
  ],
  conditions: [{ id: 'C1', text: 'c1 시험을 쓰는 중' }],
  ...over,
});
const LIVE_LINES = [{ t: '2026-12-23T01:08:00.000Z', kind: 'message', text: 'still checking', say: 'still checking' }];

/** 진행 중(running 역할들) 상세 + 요약. sums: { 역할: 요약 } */
function liveDetail(running, sums = {}, { drop = ['med'] } = {}) {
  const s = rewind(ready.st, { running, drop });
  for (const c of s.calls) {
    const role = Object.keys(sums).find((k) => s.calls.find((x) => x.n === c.n && x.status === 'running' && x.role === k));
    if (role) c.summary = sums[role];
  }
  const live = Object.fromEntries(s.calls.filter((c) => c.status === 'running').map((c) => [c.n, { lines: LIVE_LINES, seenAt: '2026-12-23T01:08:00.000Z' }]));
  return V.taskDetail(s, { live, now: Date.parse('2026-12-23T01:09:00.000Z') });
}

test('C5: 요약이 있으면 지금 칸은 지금 하는 일·사정·지금까지 한 일(최근이 위)·요약 시각, 원래 기록은 접힘(펼침 상태 유지)', () => {
  const d = liveDetail(['rev1'], { rev1: SUM() });
  const n = d.headline.live[0].calls[0].n;
  const html = R.nowCalls(d);
  assert.match(html, /<div class="snow">실패한 시험 원인을 찾는 중<\/div>/);
  assert.match(html, /<div class="swhy">검사에서 C2 시험이 실패해 로그를 읽고 있다<\/div>/);
  const t = text(html);
  assert.ok(t.indexOf('시험 실행') < t.indexOf('시험 작성') && t.indexOf('시험 작성') < t.indexOf('구조 파악'), '최근이 위');
  assert.match(html, new RegExp(`<details class="raw" data-key="raw:${n}"><summary class="small sub">원래 기록 보기</summary>`));
  assert.match(html, /still checking/, '원래 기록은 접힘 안에 그대로');
  assert.match(t, new RegExp(`요약 ${R.clock(SUM().at).slice(0, 5)}`));
  assert.match(t, /마지막 활동/, '요약 뒤 새 활동은 마지막 활동 시각으로');
  // 펼친 상태는 다시 그려도 남는다 (화면이 기억한 펼친 칸 키)
  assert.match(R.nowCalls(d, { open: new Set([`raw:${n}`]) }), new RegExp(`data-key="raw:${n}" open>`));
  assert.match(R.nowBox(d, { open: new Set([`raw:${n}`]) }), new RegExp(`data-key="raw:${n}" open>`));
});

test('C5: 요약이 아직 없거나 실패했으면 지금의 활동 줄을 그대로, 검증 둘이 함께 돌면 칸마다 자기 요약', () => {
  const plain = liveDetail(['rev1']);
  const failed = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  failed.calls.find((c) => c.status === 'running').sumError = '요약 시간 초과';
  const live = (st) => Object.fromEntries(st.calls.filter((c) => c.status === 'running').map((c) => [c.n, { lines: LIVE_LINES, seenAt: '2026-12-23T01:08:00.000Z' }]));
  const failedD = V.taskDetail(failed, { live: live(failed), now: Date.parse('2026-12-23T01:09:00.000Z') });
  assert.equal(R.nowCalls(failedD), R.nowCalls(plain), '실패한 요약은 화면을 바꾸지 않는다');
  for (const h of [R.nowCalls(plain)]) {
    assert.doesNotMatch(h, /원래 기록 보기|sumbox/);
    assert.match(h, /still checking/);
  }
  const two = liveDetail(['rev1', 'rev2'], { rev1: SUM({ now: '검증1이 C1을 본다' }), rev2: SUM({ now: '검증2가 회귀를 찾는다' }) });
  const boxes = R.nowCalls(two).split('<section class="callbox"').slice(1);
  assert.equal(boxes.length, 2);
  assert.match(boxes[0], /검증1이 C1을 본다/);
  assert.doesNotMatch(boxes[0], /검증2가 회귀를 찾는다/);
  assert.match(boxes[1], /검증2가 회귀를 찾는다/);
});

// ───────────── C6 ─────────────

test('C6: 조건별 요약 한 줄은 마지막 구현·수정 호출의 것 — 검사·검증·중재 중에도 남고, 수정 요약이 생기면 그것으로', () => {
  const s = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  const impl = s.calls.find((c) => c.role === 'impl');
  impl.summary = SUM({ conditions: [{ id: 'C1', text: '구현: c1 파일 작성' }, { id: 'C2', text: '구현: c2 준비' }] });
  let n = V.condNotes(s);
  assert.deepEqual(n, { call: impl.n, at: impl.summary.at, items: { C1: '구현: c1 파일 작성', C2: '구현: c2 준비' } });
  const fix = s.calls.find((c) => c.role === 'fix');
  fix.summary = SUM({ conditions: [{ id: 'C2', text: '수정: c2 고침' }] });
  n = V.condNotes(s);
  assert.equal(n.call, fix.n);
  assert.deepEqual(n.items, { C2: '수정: c2 고침' });
  // 검증 요약의 조건 줄은 쓰지 않는다
  s.calls.find((c) => c.status === 'running').summary = SUM({ conditions: [{ id: 'C3', text: '검증 줄' }] });
  assert.equal(V.condNotes(s).call, fix.n);
  assert.equal(V.condNotes(rewind(ready.st, { running: ['rev1'], drop: ['med'] })), null);
});

test('C6: 오른쪽 조건 목록 — 이름 아래 흐린 요약 한 줄, 판정 아님 안내는 한 번, 판정 칸은 그대로', () => {
  const s = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  const plainAside = R.aside(V.taskDetail(s));
  s.calls.find((c) => c.role === 'fix').summary = SUM({ conditions: [{ id: 'C2', text: 'c2 파일을 고치는 중' }, { id: 'C3', text: 'c3 <확인>' }] });
  const d = V.taskDetail(s);
  const html = R.aside(d);
  assert.match(html, /<div class="cnote small" title="c2 파일을 고치는 중">c2 파일을 고치는 중<\/div>/);
  assert.match(html, /c3 &lt;확인&gt;/);
  assert.equal(html.match(/작업 기록을 정리한 요약이며 판정이 아닙니다/g).length, 1);
  const strip = (h) => h.replace(/<div class="cnote[^"]*"[^>]*>[^<]*<\/div>/g, '');
  assert.equal(strip(html), plainAside, '판정 칸·나머지는 그대로');
  assert.doesNotMatch(plainAside, /판정이 아닙니다/);
});

// ───────────── C7 ─────────────

test('C7: 요약 비용은 작업 비용 합에 들어가고 따로 보인다 — 호출 목록·회차 단계는 늘지 않는다', async () => {
  const scen = base({ impl: { result: implOk(), ticks: ticks(10, 100) }, sum: { result: sumResult(), usd: 0.005 } });
  const r = await run(scen);
  assert.equal(r.st.status, 'READY');
  const plain = await run(scen, { sum: null });
  assert.equal(r.st.calls.length, plain.st.calls.length);
  const d = V.taskDetail(r.st);
  const calls = r.st.calls.reduce((s, c) => s + (c.usd ?? 0), 0);
  const sums = r.st.calls.reduce((s, c) => s + (c.sumUsd ?? 0), 0);
  assert.ok(sums >= 0.01 - 1e-9, `요약 비용 ${sums}`);
  assert.ok(Math.abs(d.sumUsd - sums) < 1e-9);
  assert.ok(Math.abs(d.usd - (calls + sums)) < 1e-9);
  assert.ok(Math.abs(D.spentUsd(r.st) - d.usd) < 1e-9);
  assert.deepEqual(d.rounds[0].steps.map((x) => x.role), V.taskDetail(plain.st).rounds[0].steps.map((x) => x.role));
  assert.ok(d.calls.every((c) => c.role !== 'sum'));
  assert.match(text(R.header(d)), new RegExp(`\\(요약 \\$${d.sumUsd.toFixed(2)}\\)`));
  assert.match(R.aside(d), /요약 \$/);
});

test('C7: 화면 머리 — 요약 비용 $0.01이면 "(요약 $0.01)", 없으면 지금과 같다', () => {
  const s = structuredClone(ready.st);
  const d0 = V.taskDetail(s);
  assert.doesNotMatch(R.header(d0), /요약/);
  s.calls[0].sumUsd = 0.01;
  const d = V.taskDetail(s);
  assert.equal(d.sumUsd, 0.01);
  assert.ok(Math.abs(d.usd - d0.usd - 0.01) < 1e-9);
  assert.match(R.header(d), /\(요약 \$0\.01\)/);
});

test('C7: 쓴 비용(요약 포함)이 한도를 넘었으면 새 요약을 시작하지 않는다', async () => {
  const dir = tmpdir();
  const log = path.join(dir, 'x.log');
  fs.writeFileSync(log, `${cl({ type: 'assistant', message: { content: [{ type: 'text', text: '작업' }] } })}\n`);
  const task = { ...taskFile('/r'), limits: { maxRounds: 1, maxUsd: 1, callTimeoutMin: 1 } };
  const c = { n: 1, status: 'running', usd: null, sumUsd: 1.5 };
  const st = { task, calls: [c] };
  let ran = 0;
  const mk = () =>
    new Summarizer({ st, c, role: 'impl', round: 1, cfg: SUM_ROLE, logFile: log, files: (k) => ({ log: path.join(dir, `s${k}.log`), schema: path.join(dir, `s${k}.json`), out: path.join(dir, `s${k}.out`), prompt: path.join(dir, `s${k}.p`) }), save() {}, timing: { gapMs: 10, firstMs: 0, pollMs: 10 }, run: async () => (ran++, { usd: 0.001, output: sumResult({ now: '요약' }) }) }).start();
  let s = mk();
  await sleep(100);
  s.stop();
  assert.equal(ran, 0, '한도를 넘었는데 요약함');
  c.sumUsd = 0.5;
  s = mk();
  await waitFor(() => c.summary);
  s.stop();
  assert.equal(ran, 1);
  assert.equal(c.summary.now, '요약');
});

// ───────────── C8 ─────────────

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

test('C8: lp status <id> — 진행 중 요약이 있으면 지금 하는 일과 사정, 비용에 요약 금액. 없으면 지금과 같다', async () => {
  let withSum = null;
  let noSum = null;
  await run(base({ impl: { result: implOk(), ticks: ticks(3, 50), sleepMs: 20_000 }, sum: { result: sumResult(), usd: 0.004 } }), {
    timing: { ...FAST, gapMs: 60_000 },
    onStart: async ({ id, dataDir }) => {
      await waitFor(() => load(dataDir, id).calls[0]?.summary);
      const srv = await startServer({ dataDir, port: 0 });
      try {
        withSum = await lp(srv.port, 'status', id);
      } finally {
        await srv.close();
        await abortTask(id, { dataDir, waitMs: 10_000 });
      }
    },
  });
  await run(base({ impl: { result: implOk(), sleepMs: 20_000 } }), {
    sum: null,
    onStart: async ({ id, dataDir }) => {
      await waitFor(() => load(dataDir, id).calls[0]?.status === 'running');
      const srv = await startServer({ dataDir, port: 0 });
      try {
        noSum = await lp(srv.port, 'status', id);
      } finally {
        await srv.close();
        await abortTask(id, { dataDir, waitMs: 10_000 });
      }
    },
  });
  assert.equal(withSum.code, 0, withSum.err);
  assert.match(withSum.out, /구현\(#1\) 지금 하는 일: 시험을 고치는 중 #1/);
  assert.match(withSum.out, /구현\(#1\) 사정: 검사에서 시험 하나가 실패해 원인을 보고 있다/);
  assert.match(withSum.out, /비용 \$\d+\.\d\d \(요약 \$0\.00\) \/ 한도/);
  assert.equal(noSum.code, 0, noSum.err);
  assert.doesNotMatch(noSum.out, /지금 하는 일|사정:|요약 \$/);
});

test('C8: README와 SKILL.md가 sum 역할(선택, 하는 일, 비용, 판정에 영향 없음)을 설명한다', () => {
  for (const f of [path.join(ROOT, 'README.md'), path.join(ROOT, 'skills', 'logpose', 'SKILL.md')]) {
    const s = fs.readFileSync(f, 'utf8');
    assert.match(s, /roles\.sum/, f);
    assert.match(s, /claude-haiku-5-5/, f);
    assert.match(s, /판정[^\n]*영향[^\n]*없/, f);
    assert.match(s, /요약[^\n]*비용|비용[^\n]*요약/, f);
  }
});

// ───────────── 수정 1차 ─────────────

test('C7: 요약 비용도 비용 한도에 든다 — 합계가 한도를 넘으면 다음 본 호출 전에 비용 한도로 멈춘다', async () => {
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(3, 100), sleepMs: 200, usd: 0.01 }, sum: { result: { now: 1, why: [], done: {}, conditions: null }, usd: 2 } }), {
    over: { limits: { maxRounds: 1, maxUsd: 1, callTimeoutMin: 1 } },
  });
  assert.equal(r.st.status, 'BLOCKED');
  assert.equal(r.st.blocked.code, 'budget', JSON.stringify(r.st.blocked));
  assert.match(r.st.blocked.reason, /\$2\.01가 한도 \$1를 넘음/);
  const impl = r.st.calls[0];
  assert.match(impl.sumError, /형식 오류/);
  assert.equal(impl.sumUsd, 2, '형식 오류여도 알려진 비용은 남긴다');
  const d = V.taskDetail(r.st);
  assert.ok(Math.abs(d.usd - 2.01) < 1e-9, '화면 합계와 한도 검사가 같은 금액을 본다');
  assert.match(text(R.header(d)), /\(요약 \$2\.00\)/);
  assert.equal(r.sums.length, 1, '쓴 비용이 한도를 넘은 뒤에는 새 요약을 시작하지 않는다');
});

test('C7: 한도 올리기 검사도 요약 비용을 더한 합을 본다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base({ impl: { result: implOk(), usd: 0.5 }, rev1: { result: allMet(), usd: 0.6 } }));
  const tf = taskFile(repo, { limits: { maxRounds: 1, maxUsd: 1, callTimeoutMin: 1 } });
  const { id } = createTask(tf, { dataDir: env.LOGPOSE_DATA });
  let st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.blocked?.code, 'budget', JSON.stringify(st.blocked));
  const saved = load(env.LOGPOSE_DATA, id);
  saved.calls[0].sumUsd = 2;
  save(env.LOGPOSE_DATA, saved);
  const spent = D.spentUsd(saved);
  assert.ok(spent > 3);
  assert.throws(() => raiseLimits(id, { maxUsd: 1.5 }, { dataDir: env.LOGPOSE_DATA }), /이미 쓴 비용/);
  st = raiseLimits(id, { maxUsd: 4 }, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.task.limits.maxUsd, 4);
});

test('FIX-2·C4: Windows에서 Git Bash가 없어도 본 역할이 모두 codex이고 sum만 claude면 본 호출이 시작되고, 그 요약만 건너뛴다', async () => {
  const task = taskFile('/r');
  const codexOnly = { roles: { ...Object.fromEntries(Object.entries(task.roles).map(([k, v]) => [k, { ...v, kind: 'codex' }])), sum: SUM_ROLE } };
  assert.equal(gitBashFor(codexOnly, { platform: 'win32', env: {}, exists: () => false }), null, 'sum은 본 작업 사전 검사에 넣지 않는다');
  // 본 claude 역할의 검사는 그대로
  assert.match(gitBashFor({ roles: { ...codexOnly.roles, impl: { kind: 'claude', model: 'm' } } }, { platform: 'win32', env: {}, exists: () => false }).error, /Git for Windows/);

  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const fenv = setupFake(root, base({ impl: { result: implOk(), ticks: ticks(3, 100), sleepMs: 200 }, sum: { result: sumResult() } }));
  const tf = taskFile(repo);
  tf.roles = codexOnly.roles;
  const { id } = createTask(tf, { dataDir: fenv.LOGPOSE_DATA });
  // Git Bash가 없는 Windows 환경(CLAUDE_CODE_GIT_BASH_PATH 없음, PATH에 git.exe 없음)
  const env = { PATH: process.env.PATH, LOGPOSE_CLAUDE_BIN: FAKE, LOGPOSE_CODEX_BIN: FAKE, FAKE_SCENARIO: fenv.FAKE_SCENARIO, FAKE_ARGS: fenv.FAKE_ARGS };
  const ops = {
    platform: 'win32',
    async list() {
      return [];
    },
    async killTree(pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      return true;
    },
  };
  const st = await runTask(id, { dataDir: fenv.LOGPOSE_DATA, platform: 'win32', env, ops, sumTiming: FAST });
  assert.notEqual(st.blocked?.code, 'agent', JSON.stringify(st.blocked));
  const impl = st.calls.find((c) => c.role === 'impl');
  assert.ok(impl, '본 호출이 시작됨');
  assert.equal(impl.status, 'ok', JSON.stringify(impl.error));
  assert.match(impl.sumError, /요약 건너뜀: .*Git Bash/);
  assert.equal(impl.summary, undefined);
  const args = readArgs(fenv.FAKE_ARGS);
  assert.ok(args.some((a) => a.role === 'impl'));
  assert.equal(args.filter((a) => a.role === 'sum').length, 0, 'Git Bash 없는 claude 요약은 띄우지 않는다');
});

test('FIX-3·C3: 최종 요약 지시문 전체가 UTF-8 12,288바이트 이하 — 한글 조건이 많고 직전 요약이 길어도 최신 메모가 들어간다', () => {
  assert.equal(SUM_INPUT_MAX, 12_288);
  const long = (s) => s.repeat(200);
  const task = { ...taskFile('/r'), conditions: Array.from({ length: 40 }, (_, i) => ({ id: `C${i + 1}`, name: `조건 이름 ${i + 1}`, text: long('가나다'), verify: 'review' })) };
  const prev = {
    now: long('지금'),
    why: long('사정'),
    done: Array.from({ length: 6 }, (_, i) => ({ at: `10:0${i}`, title: long('제목'), text: long('문장') })),
    conditions: task.conditions.map((c) => ({ id: c.id, text: long('조건줄') })),
  };
  const items = [
    ...Array.from({ length: 300 }, (_, i) => ({ seq: i + 1, t: '2026-12-23T01:00:00.000Z', kind: 'run', target: `node --test 시험-${i}.test.js`, desc: `한글 설명 ${i} `.repeat(5), out: `# 통과 ${i}` })),
    { seq: 301, t: '2026-12-23T01:05:00.000Z', kind: 'memo', target: '마지막 메모: C3 실패 원인을 찾았다' },
  ];
  for (const role of ['impl', 'rev1']) {
    const p = buildSumPrompt({ task, round: 2, attempt: 3, role, call: 7, items, prev });
    assert.ok(Buffer.byteLength(p, 'utf8') <= 12_288, `${role}: ${Buffer.byteLength(p, 'utf8')}바이트`);
    assert.match(p, /마지막 메모: C3 실패 원인을 찾았다/, '최신 메모');
    assert.match(p, /시험-299\.test\.js/, '최신 활동부터 남는다');
    assert.match(p, /^\[logpose role=sum round=2 attempt=3\]/);
    assert.match(p, /충족·미충족을 판정하지 않는다/);
    assert.match(p, /## 완료 조건\n- C1 /);
    assert.match(p, /- C40 /, '조건 목록은 줄여서라도 남는다');
    assert.match(p, /## 직전 요약\n\{"now":"지금/);
    // 최신 활동 몫이 확보된다: 활동 기록이 상한의 3분의 1 이상
    const act = p.slice(p.indexOf('## 새 활동 기록'));
    assert.ok(Buffer.byteLength(act) >= 12_288 / 3, `활동 ${Buffer.byteLength(act)}바이트`);
  }
  // 작은 입력은 줄이지 않는다
  const small = buildSumPrompt({ task: taskFile('/r'), round: 1, role: 'impl', call: 1, items: items.slice(-2), prev: null });
  assert.match(small, /- C1: c1 파일/);
  assert.match(small, /\(없음 — 첫 요약\)/);
  assert.doesNotMatch(small, /길이 상한으로 뺌/);
});

test('FIX-4·C5: 첫 요약 뒤 갱신에 실패하면 화면과 lp status는 지난 요약 대신 원래 활동·마지막 메모를 보이고, 다음 유효한 요약이 오면 복원', async () => {
  let failed = null;
  let failedLp = null;
  let restored = null;
  const failNow = '실패 전 요약 #{call}';
  await run(
    base({
      impl: { result: implOk(), ticks: Array.from({ length: 60 }, (_, i) => ({ afterMs: 100, text: `메모 ${i}번째` })), sleepMs: 20_000 },
      'sum:1:1': { result: sumResult({ now: failNow }) },
      'sum:1:2': { result: { now: 1, why: [], done: {}, conditions: null } },
      'sum:1:3': { result: sumResult({ now: '복원된 요약 #{call}' }) },
    }),
    {
      timing: { ...FAST, gapMs: 2500 },
      onStart: async ({ id, dataDir }) => {
        // 화면이 받는 상세(서버가 호출 로그를 이어 읽은 활동 포함)
        const srv = await startServer({ dataDir, port: 0 });
        const detail = async () => (await fetch(`http://127.0.0.1:${srv.port}/api/tasks/${id}`)).json();
        try {
          await waitFor(() => load(dataDir, id).calls[0]?.summary, 10_000);
          const st = await waitFor(() => {
            const s = load(dataDir, id);
            return s.calls[0]?.sumError ? s : null;
          }, 10_000);
          assert.equal(st.calls[0].summary.now, '실패 전 요약 #1', '지난 요약은 기록에 남아 있다(다음 입력용)');
          failed = await detail();
          failedLp = await lp(srv.port, 'status', id);
          await waitFor(() => {
            const s = load(dataDir, id);
            return s.calls[0]?.summary?.now === '복원된 요약 #1' && !s.calls[0].sumError;
          }, 10_000);
          restored = await detail();
        } finally {
          await srv.close();
          await abortTask(id, { dataDir, waitMs: 10_000 });
        }
      },
    },
  );
  const fc = failed.headline.live.flatMap((l) => l.calls)[0];
  assert.equal(fc.summary, null, '실패 뒤에는 지난 요약을 지금 문구로 내보내지 않는다');
  const fh = R.nowCalls(failed);
  assert.doesNotMatch(fh, /실패 전 요약|원래 기록 보기|sumbox/);
  assert.match(fh, /class="say"[^>]*>.*메모 \d+번째/, '마지막 메모를 접기 없이');
  assert.match(fh, /class="feed"/, '활동 줄을 접기 없이');
  assert.equal(failedLp.code, 0, failedLp.err);
  assert.doesNotMatch(failedLp.out, /지금 하는 일|사정:|실패 전 요약/);
  const rd = restored;
  assert.equal(rd.headline.live.flatMap((l) => l.calls)[0].summary.now, '복원된 요약 #1');
  assert.match(R.nowCalls(rd), /<div class="snow">복원된 요약 #1<\/div>.*원래 기록 보기/s);
});

test('FIX-5·C6: 조건 줄은 유효한 요약이 있는 최근 구현·수정 호출의 것만 — 최신 수정 요약의 조건이 비었으면 이전 구현 문구가 다시 나오지 않는다', () => {
  for (const [running, drop] of [
    [['check'], ['rev1', 'rev2', 'med']],
    [['rev1'], ['med']],
    [['med'], []],
  ]) {
    const s = rewind(ready.st, { running, drop });
    const impl = s.calls.find((c) => c.role === 'impl');
    impl.summary = SUM({ conditions: [{ id: 'C1', text: '구현 때의 C1 문구' }] });
    const fix = s.calls.find((c) => c.role === 'fix');
    fix.summary = SUM({ conditions: [] });
    const n = V.condNotes(s);
    assert.equal(n.call, fix.n, running.join());
    assert.deepEqual(n.items, {}, running.join());
    const html = R.aside(V.taskDetail(s));
    assert.doesNotMatch(html, /구현 때의 C1 문구/, running.join());
    assert.doesNotMatch(html, /class="cnote small"/);
    // 특정 조건 문구가 빠지면 그 줄만 비운다
    fix.summary = SUM({ conditions: [{ id: 'C2', text: '수정 때의 C2 문구' }] });
    const h2 = R.aside(V.taskDetail(s));
    assert.match(h2, /수정 때의 C2 문구/);
    assert.doesNotMatch(h2, /구현 때의 C1 문구/);
  }
  // 최신 요약 시도가 실패한 호출은 유효한 요약이 없다(FIX-4와 같은 기준) — 그 앞의 유효한 구현·수정 요약을 쓴다
  const s = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  s.calls.find((c) => c.role === 'impl').summary = SUM({ conditions: [{ id: 'C1', text: '구현 C1' }] });
  const fix = s.calls.find((c) => c.role === 'fix');
  fix.summary = SUM({ conditions: [{ id: 'C1', text: '수정 C1' }] });
  assert.deepEqual(V.condNotes(s).items, { C1: '수정 C1' });
  fix.sumError = '요약 시간 초과';
  assert.deepEqual(V.condNotes(s).items, { C1: '구현 C1' });
});

// ───────────── 수정 2차 ─────────────

test('FIX-6·C4: 호출 시간 한도 제안은 요약 전용 모델의 지난 호출을 보지 않는다 — sum 추가 전후로 시간 제안·근거가 같다', () => {
  const t0 = { ...taskFile('/r'), roles: { ...taskFile('/r').roles, plan: { kind: 'claude', model: 'claude-plan-x' } }, limitsFixed: [] };
  const at = (min) => new Date(Date.parse('2026-12-01T00:00:00.000Z') + min * 60_000).toISOString();
  const call = (role, kind, model, min) => ({ role, kind, model, usd: 0.1, round: 1, status: 'ok', startedAt: at(0), endedAt: at(min) });
  const history = {
    tasks: [
      {
        id: 'T-1',
        calls: [
          call('impl', 'claude', 'claude-opus-5-5', 12),
          call('plan', 'claude', 'claude-plan-x', 3),
          // 요약 전용 모델에만 20분짜리 지난 호출
          call('impl', 'claude', 'claude-haiku-5-5', 20),
        ],
      },
    ],
  };
  const before = suggestLimits({ task: t0, plan: { rounds: 2 }, history });
  const after = suggestLimits({ task: { ...t0, roles: { ...t0.roles, sum: SUM_ROLE } }, plan: { rounds: 2 }, history });
  assert.deepEqual(after.callTimeoutMin, before.callTimeoutMin);
  assert.equal(before.callTimeoutMin.value, 24, '구현 모델의 최장 12분 × 2');
  assert.doesNotMatch(after.callTimeoutMin.basis, /haiku/);
  // 계획 역할의 모델은 계속 쓴다
  const planOnly = suggestLimits({ task: { ...t0, roles: { ...t0.roles, sum: SUM_ROLE } }, plan: { rounds: 2 }, history: { tasks: [{ id: 'T-2', calls: [call('plan', 'claude', 'claude-plan-x', 15)] }] } });
  assert.equal(planOnly.callTimeoutMin.value, 30);
  // 요약과 본 역할이 같은 모델을 쓰면 그 모델은 본 역할로 들어간다
  const shared = { ...t0, roles: { ...t0.roles, rev1: { kind: 'claude', model: 'claude-haiku-5-5' }, sum: SUM_ROLE } };
  assert.equal(suggestLimits({ task: shared, plan: { rounds: 2 }, history }).callTimeoutMin.value, 40);
});

test('FIX-7·C3: claude 요약은 내장 도구와 사용자 MCP 설정을 격리한다 — sum에만 --strict-mcp-config와 빈 --mcp-config', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const a = claudeArgs({ role: 'sum', model: 'claude-haiku-5-5', schema: { type: 'object' }, platform });
    assert.equal(a[a.indexOf('--tools') + 1], '');
    assert.ok(a.includes('--strict-mcp-config'), a.join(' '));
    const i = a.indexOf('--mcp-config');
    assert.ok(i >= 0, a.join(' '));
    assert.deepEqual(JSON.parse(a[i + 1]), { mcpServers: {} });
    for (const role of ['plan', 'impl', 'fix', 'rev1', 'rev2', 'med']) {
      const o = claudeArgs({ role, model: 'm', schema: {}, platform });
      assert.ok(!o.includes('--strict-mcp-config') && !o.includes('--mcp-config'), `${role}: ${o.join(' ')}`);
    }
  }
});

test('FIX-7·C3: 실제 흐름 — 가짜 claude 요약이 받은 인수에 두 격리 옵션이 있고 본 호출 인수에는 없다', async () => {
  const r = await run(base({ impl: { result: implOk(), ticks: ticks(3, 100), sleepMs: 200 }, sum: { result: sumResult() } }));
  assert.equal(r.st.status, 'READY');
  assert.ok(r.sums.length >= 1);
  for (const s of r.sums) {
    assert.ok(s.argv.includes('--strict-mcp-config'));
    assert.deepEqual(JSON.parse(s.argv[s.argv.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  }
  for (const a of r.args.filter((x) => x.prompt && x.role !== 'sum' && x.kind === 'claude')) assert.ok(!a.argv.includes('--strict-mcp-config') && !a.argv.includes('--mcp-config'), a.role);
});

test('FIX-8·C5: 요약 입력이 정해진 뒤(응답 전) 새 활동이 들어오면 그 호출 칸에 요약 이후 새 활동과 마지막 활동 시각이 보인다', async () => {
  let fresh = null;
  let stale = null;
  await run(
    base({
      // 첫 활동 묶음 뒤 요약이 시작되고, 요약이 응답하기 전에 같은 분 안에 새 활동이 들어온다
      impl: { result: implOk(), ticks: [{ afterMs: 0, text: '첫 메모' }, { afterMs: 400, text: '요약 뒤 메모' }], sleepMs: 20_000 },
      sum: { result: sumResult(), sleepMs: 900 },
    }),
    {
      timing: { ...FAST, gapMs: 60_000, firstMs: 150 },
      onStart: async ({ id, dataDir }) => {
        const srv = await startServer({ dataDir, port: 0 });
        const detail = async () => (await fetch(`http://127.0.0.1:${srv.port}/api/tasks/${id}`)).json();
        try {
          const sm = await waitFor(() => load(dataDir, id).calls[0]?.summary, 10_000);
          assert.ok(Number.isInteger(sm.upto) && sm.upto > 0, JSON.stringify(sm));
          assert.ok(sm.upto < fs.statSync(callPath(dataDir, id, 1, 'log')).size, '입력 경계 뒤에 로그가 더 쌓였다');
          fresh = await detail();
          stale = load(dataDir, id);
        } finally {
          await srv.close();
          await abortTask(id, { dataDir, waitMs: 10_000 });
        }
      },
    },
  );
  const fc = fresh.headline.live.flatMap((l) => l.calls)[0];
  assert.ok(fc.summary?.now, '요약이 보인다');
  assert.equal(fc.afterSummary, true, '입력 경계 뒤의 활동');
  const html = R.nowCalls(fresh);
  const t = text(html);
  assert.ok(t.includes(`요약 이후 새 활동 · ${R.clock(fc.activity.lastAt)}`), t);
  assert.match(t, /마지막 활동/);
  // 위치로 견준다(같은 분·같은 초여도 구분): 마지막 활동이 경계 안이면 표시가 없고, 한 바이트라도 넘으면 있다
  const upto = stale.calls[0].summary.upto;
  const at = (lastPos) => V.taskDetail(stale, { live: { 1: { lastPos, activity: fc.activity } }, now: Date.now() });
  const inside = at(upto);
  assert.equal(inside.headline.live.flatMap((l) => l.calls)[0].afterSummary, false);
  assert.doesNotMatch(R.nowCalls(inside), /요약 이후 새 활동/);
  assert.equal(at(upto + 1).headline.live.flatMap((l) => l.calls)[0].afterSummary, true);
  // 경계가 없는 지난 형식의 요약에는 표시가 없다
  delete stale.calls[0].summary.upto;
  assert.equal(at(upto + 1).headline.live.flatMap((l) => l.calls)[0].afterSummary, false);
});

/** 가짜 요약 실행: 본 호출이 끝나 stop이 abort하면 wait 뒤에 금액이 확인된 중단 응답({ aborted, usd: 0.007, 문구 })을 낸다 */
function lateSum(wait) {
  const log = { started: 0, resolved: [] };
  const run = ({ signal }) => {
    log.started++;
    return new Promise((res) => {
      signal.addEventListener('abort', () =>
        wait().then(() => {
          log.resolved.push(Date.now());
          res({ aborted: true, usd: 0.007, output: sumResult({ now: '늦은 문구' }) });
        }),
      );
    });
  };
  return { log, run };
}
const sumTotal = (st) => st.calls.reduce((s, c) => s + (c.sumUsd ?? 0), 0);

test('FIX-9·C7: 본 호출 종료 뒤 확인된 요약 비용도 원래 호출에 한 번 — 다음 단계는 기다리지 않고, 문구·오류 상태는 그대로', async () => {
  const { log, run: sumRun } = lateSum(() => sleep(300));
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base({ impl: { result: implOk(), ticks: ticks(2, 50), sleepMs: 300, usd: 0.01 }, rev1: { result: allMet(), sleepMs: 600 }, rev2: { result: allMet(), sleepMs: 600 } }));
  const tf = taskFile(repo);
  tf.roles = { ...tf.roles, sum: SUM_ROLE };
  const { id } = createTask(tf, { dataDir: env.LOGPOSE_DATA });
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA, sumTiming: { ...FAST, firstMs: 100 }, sumRun });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const impl = st.calls.find((c) => c.role === 'impl');
  const check = st.calls.find((c) => c.role === 'check');
  assert.ok(log.resolved.length >= 1, '늦은 응답이 왔다');
  assert.ok(Date.parse(check.startedAt) < log.resolved[0], '다음 단계(검사)는 요약 응답을 기다리지 않고 시작');
  assert.equal(impl.summary, undefined, '늦은 문구는 버린다');
  assert.equal(impl.sumError, undefined, '늦은 응답은 오류 상태도 바꾸지 않는다');
  assert.equal(impl.sumUsd, 0.007, '금액은 원래 호출의 요약 소계에 한 번');
  // 모든 늦은 응답이 반영된 뒤 저장된 상태: 응답마다 한 번씩, 작업 합계에도
  await waitFor(() => log.resolved.length === log.started, 5_000);
  const saved = load(env.LOGPOSE_DATA, id);
  assert.equal(saved.calls.find((c) => c.role === 'impl').sumUsd, 0.007);
  assert.ok(Math.abs(sumTotal(saved) - 0.007 * log.started) < 1e-9, `${sumTotal(saved)} / ${log.started}회`);
  const d = V.taskDetail(saved);
  assert.ok(Math.abs(d.sumUsd - sumTotal(saved)) < 1e-9);
  assert.ok(Math.abs(d.usd - (saved.calls.reduce((a, c) => a + (c.usd ?? 0), 0) + sumTotal(saved))) < 1e-9);
  assert.deepEqual(saved.calls.map((c) => c.role), ['impl', 'check', 'rev1', 'rev2', 'med'], '호출 목록은 늘지 않는다');
});

test('FIX-9·C7: 실행이 끝난 뒤 온 요약 비용은 저장된 최신 상태의 그 호출에 비용만 병합한다(지난 실행 상태로 덮어쓰지 않음)', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { log, run: sumRun } = lateSum(() => gate);
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base({ impl: { result: implOk(), ticks: ticks(2, 50), sleepMs: 300, usd: 0.01 } }));
  const tf = taskFile(repo);
  tf.roles = { ...tf.roles, sum: SUM_ROLE };
  const { id } = createTask(tf, { dataDir: env.LOGPOSE_DATA });
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA, sumTiming: { ...FAST, firstMs: 100 }, sumRun });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.ok(log.started >= 1);
  assert.equal(log.resolved.length, 0, '실행이 끝날 때까지 응답이 오지 않았다');
  // 실행이 끝난 뒤 저장된 상태가 바뀌었다 — 늦은 비용 병합이 이것을 지난 실행의 상태로 덮어쓰면 안 된다
  const later = load(env.LOGPOSE_DATA, id);
  later.note = '실행 뒤 바뀐 상태';
  later.calls.find((c) => c.role === 'rev1').error = '실행 뒤 표시';
  save(env.LOGPOSE_DATA, later);
  release();
  await waitFor(() => log.resolved.length === log.started, 5_000);
  await sleep(20);
  const saved = load(env.LOGPOSE_DATA, id);
  assert.equal(saved.note, '실행 뒤 바뀐 상태', '최신 상태를 덮어쓰지 않는다');
  assert.equal(saved.calls.find((c) => c.role === 'rev1').error, '실행 뒤 표시');
  assert.equal(saved.status, 'READY');
  assert.equal(saved.calls.find((c) => c.role === 'impl').sumUsd, 0.007, '원래 호출에 비용만');
  assert.equal(saved.calls.find((c) => c.role === 'impl').summary, undefined, '문구는 버린다');
  assert.ok(Math.abs(sumTotal(saved) - 0.007 * log.started) < 1e-9);
});

// ───────────── 가져온 뒤 고침 ─────────────

test('C3: 명령 결과의 요점 — 실패한 시험이 여럿이면 끝 2줄이 아니라 서로 다른 실패를 모두 넘기고 개수를 적는다', () => {
  // 실제 기록의 모양: 실패 수 줄 없이 ✖ 줄만 남긴 출력. 끝에 같은 실패가 한 번 더 나온다
  const fails = ['가 시험', '나 시험', '다 시험', '라 시험'];
  const spec = [...fails.map((x) => `✖ ${x} (12.5ms)`), '✔ 마 시험 (1ms)', '✖ failing tests:', ...fails.map((x) => `✖ ${x} (12.5ms)`)].join('\n');
  const r = resultLines(spec);
  assert.match(r, /^실패 줄 4개 \/ /);
  for (const x of fails) assert.equal(r.split(`✖ ${x}`).length, 2, `${x}는 한 번`);
  assert.doesNotMatch(r, /마 시험|failing tests/);
  // 수 줄은 뒤에 다른 줄이 이어져도 남는다
  assert.equal(resultLines('ok\nℹ tests 9\nℹ pass 8\nℹ fail 1\nℹ cancelled 0\nℹ todo 0\ntime 1s'), 'ℹ tests 9 / ℹ pass 8 / ℹ fail 1 / ℹ cancelled 0 / ℹ todo 0 / time 1s');
  assert.match(resultLines(Array.from({ length: 20 }, (_, i) => `not ok ${i} - x${i}`).join('\n')), /^실패 줄 20개 중 6개/);
  assert.equal(resultLines('a\nb\nc'), 'b / c');
  assert.equal(resultLines(''), '');
  // 실패로 끝난 명령(종료 코드 1)도 요점이 요약 재료에 들어간다. 읽은 파일의 내용은 넣지 않는다
  const d = digestTracker();
  d.push(toLines([bashUse('b1', 'npm test', '전체 시험'), toolRes('b1', `${spec}\nExit code 1`, true)].join('\n')));
  assert.match(d.since(0)[0].fail, /실패 줄 4개.*라 시험/);
  d.push(toLines([cl({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/r/a.js' } }] } }), toolRes('r1', '✖ 파일 안의 글\n끝')].join('\n')));
  const read = d.since(0).find((x) => x.kind === 'read');
  assert.equal(read.out, undefined);
});

test('C2: 출력 없이 끝난 명령도 새 활동이다 — 완료와 종료 코드를 남겨 다음 요약이 시작된다', async () => {
  const ev = (type, item) => cl({ type, item: { id: 'c1', type: 'command_execution', command: 'npm test > test.log 2>&1', ...item } });
  const begin = ev('item.started', {});
  const end = ev('item.completed', { exit_code: 0, aggregated_output: '', status: 'completed' });
  const dir = tmpdir();
  const log = path.join(dir, 'x.log');
  fs.writeFileSync(log, `${begin}\n`);
  const c = { n: 1, status: 'running', usd: null };
  const st = { task: taskFile('/r'), calls: [c] };
  const prompts = [];
  const s = new Summarizer({ st, c, role: 'impl', round: 1, cfg: SUM_ROLE, logFile: log, files: (k) => ({ prompt: path.join(dir, `s${k}.p`) }), save() {}, timing: { gapMs: 10, firstMs: 0, pollMs: 10 }, run: async ({ prompt }) => (prompts.push(prompt), { usd: 0.001, output: sumResult({ now: `요약 ${prompts.length}` }) }) }).start();
  try {
    await waitFor(() => c.summary?.now === '요약 1');
    await sleep(100);
    assert.equal(prompts.length, 1, '새 활동이 없으면 다시 부르지 않는다');
    fs.appendFileSync(log, `${end}\n`);
    await waitFor(() => c.summary?.now === '요약 2');
    assert.match(prompts[1], /실행 npm test > test\.log.* → 끝남 \(종료 코드 0\)/);
  } finally {
    s.stop();
  }
});

test('C4: 터미널이 닫혀 SIGHUP을 받으면 serve가 돌던 요약 프로세스와 함께 끝난다', { skip: process.platform === 'win32' }, async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base({ impl: { result: implOk(), ticks: ticks(2, 50), sleepMs: 20_000 }, sum: { result: sumResult(), sleepMs: 20_000 } }));
  // 서버 경로의 첫 요약은 30초 뒤다: 시험에서만 대기를 없애는 준비 모듈을 먼저 읽힌다
  const pre = path.join(root, 'fast.mjs');
  fs.writeFileSync(pre, `import { Summarizer } from ${JSON.stringify(new URL('../src/summary.js', import.meta.url).href)};\nconst start = Summarizer.prototype.start;\nSummarizer.prototype.start = function () { this.firstMs = 0; this.pollMs = 25; return start.call(this); };\n`);
  const srv = spawn(process.execPath, ['--import', pre, path.join(ROOT, 'bin', 'logpose.js'), 'serve', '--port', '0'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  let main = null;
  try {
    let out = '';
    srv.stdout.on('data', (b) => (out += b));
    const url = await waitFor(() => /logpose: (http\S+)/.exec(out)?.[1]);
    const tf = taskFile(repo);
    tf.roles = { ...tf.roles, sum: SUM_ROLE };
    const res = await fetch(`${url}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-todo-client': '1' }, body: JSON.stringify(tf) });
    assert.ok(res.ok, await res.clone().text());
    const { id } = await res.json();
    const { pid } = await waitFor(() => readArgs(env.FAKE_ARGS).find((a) => a.role === 'sum' && a.pid));
    main = load(env.LOGPOSE_DATA, id).calls[0].pgid;
    assert.ok(alive(pid));
    srv.kill('SIGHUP');
    await waitFor(() => srv.exitCode !== null || srv.signalCode !== null, 5_000);
    assert.equal(srv.exitCode, 0, '정리를 거쳐 끝난다');
    await waitFor(() => !alive(pid), 5_000);
  } finally {
    srv.kill('SIGKILL');
    // 본 호출은 다음 시작의 재시작 정리에 맡기는 것이 지금 동작이라, 시험이 직접 끝낸다
    if (main) {
      try {
        process.kill(-main, 'SIGKILL');
      } catch {}
    }
  }
});

test('C7: 다시 시도가 도는 중에 온 지난 실행의 요약 비용은 원래 호출에 한 번 남는다 — 새 실행의 저장이 지우지 않는다', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const { log, run: sumRun } = lateSum(() => gate);
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, base({ impl: { result: { ...implOk(), blocked: true, blockedReason: '막힘' }, ticks: ticks(2, 50), sleepMs: 300, usd: 0.01 } }));
  const tf = taskFile(repo);
  tf.roles = { ...tf.roles, sum: SUM_ROLE };
  const { id } = createTask(tf, { dataDir: env.LOGPOSE_DATA });
  const life = lifecycle();
  const first = await runTask(id, { dataDir: env.LOGPOSE_DATA, life, sumTiming: { ...FAST, firstMs: 100 }, sumRun });
  assert.equal(first.status, 'BLOCKED');
  assert.equal(log.started, 1);
  assert.equal(log.resolved.length, 0);
  // 같은 서버에서 다시 시도: 새 구현 호출이 도는 동안 지난 요약의 비용이 온다
  fs.writeFileSync(env.FAKE_SCENARIO, JSON.stringify(base({ impl: { result: implOk(), sleepMs: 800, usd: 0.01 } })));
  const p = runTask(id, { dataDir: env.LOGPOSE_DATA, life, sumTiming: { ...FAST, firstMs: 60_000 }, sumRun });
  await waitFor(() => load(env.LOGPOSE_DATA, id).calls.some((c) => c.n > first.calls.at(-1).n && c.status === 'running'));
  release();
  await waitFor(() => log.resolved.length === 1);
  const st = await p;
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const saved = load(env.LOGPOSE_DATA, id);
  assert.equal(saved.calls[0].sumUsd, 0.007, '원래 호출에 한 번');
  assert.equal(saved.calls[0].summary, undefined, '문구는 옮기지 않는다');
  assert.ok(Math.abs(sumTotal(saved) - 0.007) < 1e-9);
});

test('C5: 자정을 넘긴 한 일도 최근이 위 — HH:MM으로 정렬하지 않는다', () => {
  const d = liveDetail(['rev1'], { rev1: SUM({ done: [{ at: '23:59', title: '먼저 한 일', text: 'x' }, { at: '00:01', title: '나중 한 일', text: 'y' }] }) });
  const t = text(R.nowCalls(d));
  assert.ok(t.indexOf('나중 한 일') < t.indexOf('먼저 한 일'));
});

test('C3·C6: 요약 문구 — 이름 대신 하는 일을 쓰라고 지시하고, 요청 길이보다 상한이 넉넉하며, 조건 줄은 줄바꿈해 다 보인다', () => {
  const p = buildSumPrompt({ task: taskFile('/r'), round: 1, role: 'impl', call: 1, items: [] });
  assert.match(p, /파일·함수·변수·시험 이름과 경로·명령어·코드 조각을 쓰지 않는다/);
  assert.match(p, /숫자는 기록에 적힌 것만/);
  for (const k of Object.keys(SUM_ASK)) assert.ok(SUM_MAX[k] >= SUM_ASK[k] * 1.5, k);
  const css = fs.readFileSync(path.join(ROOT, 'ui', 'style.css'), 'utf8');
  assert.doesNotMatch(/ul\.clist \.cnote \{([^}]*)\}/.exec(css)[1], /nowrap|ellipsis/);
});
