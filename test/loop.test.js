// 완료 조건 3(회차 루프)·4(호출 기록)·5(구조화 반환 검증)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTask, runTask } from '../src/engine.js';
import { callPath, load } from '../src/store.js';
import { allMet, finding, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir, validateResult, waitFor } from './helpers.js';

/** 새 임시 저장소·데이터 폴더·시나리오로 작업 하나를 만들어 끝까지 돌린다 */
async function runScenario(scenario, over = {}, { onStart } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  const dataDir = env.LOGPOSE_DATA;
  const { id } = createTask(taskFile(repo, over), { dataDir });
  const p = runTask(id, { dataDir });
  if (onStart) await onStart({ id, dataDir, root });
  const st = await p;
  const args = fs.existsSync(env.FAKE_ARGS) ? fs.readFileSync(env.FAKE_ARGS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  return { st, root, repo, dataDir, id, args };
}

const fixRound1 = {
  impl: { result: implOk(), write: { 'c1.txt': '1' } },
  'rev1:1': { result: { ...allMet(), findings: [finding('a', 'C1', 'nonblocking', '사소한 문체')] }, sleepMs: 300 },
  rev1: { result: allMet(), sleepMs: 300 },
  'rev2:1': {
    result: { verdict: 'changes', conditions: [...allMet().conditions.filter((c) => c.id !== 'C2'), { id: 'C2', status: 'unmet', evidence: '없음' }], findings: [finding('x', 'C2')] },
    sleepMs: 300,
  },
  rev2: { result: allMet(), sleepMs: 300 },
  'med:1': {
    result: {
      decisions: [
        { finding: 'R1-1-1', decision: 'record', criterion: null, reason: '비차단' },
        { finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: '누락' },
      ],
      fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: 'C2 파일을 만들어라' }],
      summary: '수정 필요',
    },
  },
  med: { result: medNone() },
  fix: { result: implOk('수정'), write: { 'c2.txt': '2' } },
};

// ── 조건 3 ──
test('3: 1회차 impl → check → rev1∥rev2 → med, 차단 0건이면 READY', async () => {
  const { st } = await runScenario({ impl: { result: implOk() }, rev1: { result: allMet(), sleepMs: 300 }, rev2: { result: allMet(), sleepMs: 300 }, med: { result: medNone() } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.deepEqual(st.calls.map((c) => c.role).slice(0, 2), ['impl', 'check']);
  assert.deepEqual(st.calls.map((c) => c.role).slice(2, 4).sort(), ['rev1', 'rev2']);
  assert.equal(st.calls[4].role, 'med');
  assert.equal(st.calls.length, 5);
  const [a, b] = st.calls.slice(2, 4);
  assert.ok(Date.parse(a.startedAt) < Date.parse(b.endedAt) && Date.parse(b.startedAt) < Date.parse(a.endedAt), '검증 둘이 병렬로 돌지 않음');
  assert.equal(st.rounds.length, 1);
  assert.equal(st.rounds[0].outcome, 'READY');
});

test('3: 2회차는 직전 중재의 fixes만 담은 수정 지시, 그 뒤 READY', async () => {
  const { st, args } = await runScenario(fixRound1);
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.rounds.length, 2);
  assert.deepEqual(st.calls.filter((c) => c.round === 2).map((c) => c.role).sort(), ['check', 'fix', 'med', 'rev1', 'rev2']);
  const fix = args.find((a) => a.role === 'fix');
  assert.match(fix.prompt, /F1/);
  assert.match(fix.prompt, /C2 파일을 만들어라/);
  assert.doesNotMatch(fix.prompt, /사소한 문체/);
  assert.equal(st.rounds[0].outcome, 'next');
});

test('3: 매 회차 fix가 남으면 maxRounds에서 LIMIT', async () => {
  const sc = { ...fixRound1, rev1: fixRound1['rev1:1'], rev2: fixRound1['rev2:1'], med: { result: { ...fixRound1['med:1'].result, decisions: [fixRound1['med:1'].result.decisions[0]], fixes: [] } } };
  // 회차마다 지적 id가 다르므로 중재 응답을 회차별로
  for (const r of [1, 2]) {
    sc[`med:${r}`] = {
      result: {
        decisions: [
          { finding: `R1-${r}-1`, decision: 'record', criterion: null, reason: '' },
          { finding: `R2-${r}-1`, decision: 'fix', criterion: 'a', reason: '' },
        ],
        fixes: [{ id: 'F1', findings: [`R2-${r}-1`], condition: 'C2', instruction: '고쳐라' }],
        summary: '',
      },
    };
  }
  const { st } = await runScenario(sc, { limits: { maxRounds: 2 } });
  assert.equal(st.status, 'LIMIT', JSON.stringify(st.blocked));
  assert.equal(st.rounds.length, 2);
  assert.equal(st.rounds[1].outcome, 'LIMIT');
});

test('3: 검사 실패(0 아닌 종료)도 검증·중재로 넘긴다', async () => {
  const { st } = await runScenario({ impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } }, { check: 'echo 실패함; exit 1', limits: { maxRounds: 1 } });
  const chk = st.calls.find((c) => c.role === 'check');
  assert.equal(chk.exit, 1);
  assert.equal(chk.result.pass, false);
  assert.match(chk.result.tail, /실패함/);
  assert.ok(st.calls.some((c) => c.role === 'med'));
  assert.equal(st.status, 'LIMIT', '검사가 실패한 채로는 통합 준비됨이 되지 않는다');
});

test('3: 검사 명령을 실행할 수 없거나 시간 초과면 BLOCKED', async () => {
  const sc = { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };
  let { st } = await runScenario(sc, { check: 'no-such-command-xyz' });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'check');
  assert.ok(!st.calls.some((c) => c.role === 'rev1'));
  ({ st } = await runScenario(sc, { check: 'sleep 5', limits: { callTimeoutMin: 0.01 } }));
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'timeout');
  assert.equal(st.calls.find((c) => c.role === 'check').status, 'timeout');
});

// ── 조건 4 ──
const KEYS = ['n', 'round', 'role', 'kind', 'model', 'startedAt', 'endedAt', 'exit', 'tokens', 'usd', 'sessionId', 'status'];

test('4: 호출마다 기록 필드와 calls/<n>.{prompt.txt,log,json}', async () => {
  const { st, dataDir, id } = await runScenario({ impl: { result: implOk(), usd: 0.25 }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  assert.equal(st.status, 'READY');
  for (const c of st.calls) {
    for (const k of KEYS) assert.ok(k in c, `${c.role}: ${k} 없음`);
    for (const ext of ['prompt.txt', 'log', 'json']) assert.ok(fs.existsSync(callPath(dataDir, id, c.n, ext)), `${c.n}.${ext}`);
    assert.equal(c.status, 'ok');
    assert.ok(c.endedAt >= c.startedAt);
  }
  const [impl, , ...rest] = st.calls;
  assert.deepEqual([impl.kind, impl.model, impl.usd, impl.exit, impl.sessionId], ['claude', 'claude-opus-5-5', 0.25, 0, 'fake-impl-1-1']);
  assert.deepEqual(impl.tokens, { input: 20, output: 7 });
  const rev2 = rest.find((c) => c.role === 'rev2');
  assert.deepEqual([rev2.kind, rev2.usd, rev2.sessionId], ['codex', null, 'fake-rev2-1-1']);
  assert.deepEqual(rev2.tokens, { input: 100, output: 20 });
  // 이벤트 원문이 .log에, 구조화 반환이 .json에
  const log = fs.readFileSync(callPath(dataDir, id, impl.n, 'log'), 'utf8');
  assert.match(log, /"type":"system"/);
  assert.match(log, /"type":"result"/);
  assert.deepEqual(JSON.parse(fs.readFileSync(callPath(dataDir, id, impl.n, 'json'), 'utf8')), implOk());
  assert.match(fs.readFileSync(callPath(dataDir, id, impl.n, 'prompt.txt'), 'utf8'), /^\[logpose role=impl round=1 attempt=1\]/);
  // 상태 파일에도 호출 요약
  const saved = load(dataDir, id);
  assert.equal(saved.calls.length, st.calls.length);
});

test('4: 진행 중 호출의 .log는 이어 쓰이고 도중에 읽을 수 있다', async () => {
  let mid = null;
  const { st, dataDir, id } = await runScenario(
    { impl: { result: implOk(), sleepMs: 800 }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } },
    {},
    {
      onStart: async ({ id, dataDir }) => {
        const p = callPath(dataDir, id, 1, 'log');
        await waitFor(() => fs.existsSync(p) && /작업 중/.test(fs.readFileSync(p, 'utf8')));
        mid = fs.readFileSync(p, 'utf8');
        const s = load(dataDir, id);
        assert.equal(s.calls[0].status, 'running');
        assert.equal(s.calls[0].endedAt, null);
      },
    },
  );
  assert.equal(st.status, 'READY');
  const end = fs.readFileSync(callPath(dataDir, id, 1, 'log'), 'utf8');
  assert.ok(mid && !/"type":"result"/.test(mid), '도중에는 result 이벤트 전');
  assert.ok(end.startsWith(mid), '덮어쓰지 않고 이어 씀');
});

test('4: 역할별 실행 인수 (claude 도구·codex 샌드박스)', async () => {
  const over = { roles: { impl: { kind: 'codex', model: 'sol', effort: 'high' }, rev1: { kind: 'claude', model: 'opus' }, rev2: { kind: 'codex', model: 'sol' }, med: { kind: 'claude', model: 'opus', effort: 'high' } } };
  const { st, args } = await runScenario({ impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } }, over);
  assert.equal(st.status, 'READY');
  const by = (r) => args.find((a) => a.role === r).argv;
  const impl = by('impl');
  assert.equal(impl[0], 'exec');
  assert.equal(impl[impl.indexOf('-s') + 1], 'workspace-write');
  assert.ok(impl.includes('--json') && impl.includes('--output-schema') && impl.includes('-o'));
  assert.ok(impl.includes('model_reasoning_effort="high"'));
  assert.equal(by('rev2')[by('rev2').indexOf('-s') + 1], 'read-only');
  const rev1 = by('rev1');
  assert.ok(rev1.includes('-p') && rev1.includes('--verbose') && rev1.includes('--json-schema'));
  assert.equal(rev1[rev1.indexOf('--output-format') + 1], 'stream-json');
  assert.equal(rev1[rev1.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(rev1[rev1.indexOf('--tools') + 1], 'Read,Bash,Glob,Grep');
  assert.ok(rev1.some((a) => /^Bash\(git commit/.test(a)));
  const med = by('med');
  assert.equal(med[med.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(med[med.indexOf('--effort') + 1], 'high');
  for (const a of args) assert.equal(a.cwd, st.workspace);
});

// ── 조건 5 ──
const base5 = { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };

test('5: 형식 오류 1회면 틀린 점을 덧붙여 다시 부르고, 성공하면 이어 간다', async () => {
  const { st, args } = await runScenario({ ...base5, 'rev2:1:1': { raw: '판정은 통과입니다' } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const r2 = st.calls.filter((c) => c.role === 'rev2');
  assert.deepEqual(r2.map((c) => [c.attempt, c.status]), [[1, 'invalid'], [2, 'ok']]);
  assert.match(r2[0].error, /JSON/);
  const p2 = args.find((a) => a.role === 'rev2' && a.attempt === 2).prompt;
  assert.match(p2, /형식 오류/);
  assert.match(p2, /JSON으로 해석할 수 없음/);
  assert.equal(st.rounds[0].rev2, r2[1].n);
});

test('5: 2회 연속 형식 오류면 BLOCKED(형식 오류) — 중재의 없는 지적 id', async () => {
  const bad = { decisions: [{ finding: 'R9-9-9', decision: 'fix', criterion: 'a', reason: '' }], fixes: [{ id: 'F1', findings: ['R9-9-9'], condition: 'C1', instruction: 'x' }], summary: '' };
  const { st } = await runScenario({ ...base5, med: { result: bad } });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'format');
  assert.equal(st.blocked.label, '형식 오류');
  assert.match(st.blocked.reason, /없는 지적 id/);
  assert.deepEqual(st.calls.filter((c) => c.role === 'med').map((c) => c.status), ['invalid', 'invalid']);
});

test('5: 작업 파일에 없는 조건 id는 형식 오류', async () => {
  const { st } = await runScenario({ ...base5, impl: { result: { ...implOk(), tests: [{ condition: 'C9', file: 'a', name: 'b' }] } } });
  assert.equal(st.blocked?.code, 'format');
  assert.match(st.blocked.reason, /C9/);
});

test('5: 에이전트가 blocked:true를 반환하면 그 사유로 BLOCKED', async () => {
  const { st } = await runScenario({ ...base5, impl: { result: { ...implOk(), blocked: true, blockedReason: '의존성이 없어 진행 불가' } } });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'agent');
  assert.match(st.blocked.reason, /의존성이 없어 진행 불가/);
  assert.ok(!st.calls.some((c) => c.role === 'check'));
});

test('5: validateResult 단위', () => {
  const task = taskFile('/x');
  const ctx = { task, round: 1, reviewer: 2, findings: [{ id: 'R2-1-1' }, { id: 'R1-1-1' }] };
  const v = (role, o, c = ctx) => validateResult(role, o, c);
  // 검증: 지적 id 다시 매김, review 조건 누락, 조건 없는 지적
  let r = v('rev2', { verdict: 'changes', conditions: allMet().conditions, findings: [finding('mine', 'C2')] });
  assert.equal(r.ok, true);
  assert.equal(r.value.findings[0].id, 'R2-1-1');
  assert.equal(r.value.findings[0].agentId, 'mine');
  r = v('rev1', { verdict: 'pass', conditions: allMet(['C1', 'C2', 'C4']).conditions, findings: [] });
  assert.match(r.errors.join(), /C3의 판정이 없음/);
  // 수정 1차 #3: 스키마 오류(verdict)가 있으면 참조 검사 전에 돌려준다
  assert.match(v('rev1', { verdict: 'ok', conditions: allMet().conditions, findings: [] }).errors.join(), /verdict/);
  r = v('rev1', { verdict: 'changes', conditions: allMet().conditions, findings: [{ ...finding('', 'C1') }, { ...finding('b', null) }] });
  assert.match(r.errors.join(), /지적 id가 없음/);
  assert.match(r.errors.join(), /조건 id가 없음/);
  assert.equal(v('rev1', { ...allMet(), findings: [finding('o', null, 'outOfScope')] }).ok, true);
  // 중재: 판정 누락, fix인데 수정 항목 없음
  r = v('med', { brief: '', decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', brief: '', reason: '' }], fixes: [], summary: '' });
  assert.match(r.errors.join(), /R1-1-1의 판정이 없음/);
  assert.match(r.errors.join(), /어느 수정 항목에도 없음/);
  r = v('med', {
    brief: '',
    decisions: [{ finding: 'R2-1-1', decision: 'hold', criterion: null, brief: '', reason: '' }, { finding: 'R1-1-1', decision: 'record', criterion: null, brief: '', reason: '' }],
    fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C1', brief: '', instruction: 'x' }],
    summary: '',
  });
  assert.match(r.errors.join(), /fix 판정이 아님/);
  assert.equal(v('impl', { ...implOk(), blocked: true }).ok, false);
  assert.equal(v('impl', 'text').ok, false);
});
