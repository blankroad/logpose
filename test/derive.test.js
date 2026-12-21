// 완료 조건 6(조건 상태 계산)·7(지적의 일생, 회차 요약, 남은 것). 상태 객체 하나를 입력으로 받는 순수 함수.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as D from '../src/derive.js';
import { createTask, runTask } from '../src/engine.js';
import { allMet, finding, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const CONDS = taskFile('/x').conditions; // C1~C3 review, C4 check

/**
 * 회차 명세로 상태를 만든다. 회차: { check: true|false, rev1: {C1:'met',…}|'all', rev2, f1:[지적], f2:[지적], rc1·rc2: {수정 id: fixed|unfixed|unknown}, med:{decisions, fixes} }
 * 빠진 단계는 아직 오지 않은 것(진행 중). running: 진행 중 호출 역할 목록(결과 없음).
 */
function mk(rounds, { status = 'RUNNING', maxRounds = 3, running = [] } = {}) {
  const st = { id: 'T-0001', status, task: { ...taskFile('/x'), limits: { maxRounds, maxUsd: 5, callTimeoutMin: 20 } }, rounds: [], calls: [] };
  let t = Date.parse('2026-12-15T00:00:00Z');
  const call = (round, role, result, usd = 0.1) => {
    const c = { n: st.calls.length + 1, round, role, attempt: 1, status: 'ok', startedAt: new Date(t).toISOString(), endedAt: new Date((t += 60_000)).toISOString(), usd, result };
    st.calls.push(c);
    return c.n;
  };
  const rev = (spec, fs, k, r, rc) => {
    const m = spec === 'all' ? Object.fromEntries(CONDS.map((c) => [c.id, 'met'])) : spec;
    return {
      verdict: fs?.length ? 'changes' : 'pass',
      conditions: Object.entries(m).map(([id, status]) => ({ id, status, evidence: '' })),
      findings: (fs || []).map((f, i) => ({ ...f, id: `R${k}-${r}-${i + 1}` })),
      ...(rc ? { rechecks: Object.entries(rc).map(([fix, status]) => ({ fix, status, evidence: `${fix} 근거` })) } : {}),
    };
  };
  rounds.forEach((s, i) => {
    const n = i + 1;
    const R = { n, work: call(n, n === 1 ? 'impl' : 'fix', implOk()), check: null, rev1: null, rev2: null, med: null, snapshot: null, outcome: null };
    if (s.check !== undefined) R.check = call(n, 'check', { exit: s.check ? 0 : 1, pass: s.check, tail: '' }, 0);
    if (s.rev1) R.rev1 = call(n, 'rev1', rev(s.rev1, s.f1, 1, n, s.rc1));
    if (s.rev2) R.rev2 = call(n, 'rev2', rev(s.rev2, s.f2, 2, n, s.rc2));
    if (s.med) R.med = call(n, 'med', { decisions: s.med.decisions || [], fixes: s.med.fixes || [], summary: '' });
    st.rounds.push(R);
    if (R.med) {
      R.snapshot = D.conditionRound(st, n);
      const left = s.med.decisions?.some((d) => d.decision === 'fix') || s.med.fixes?.length;
      R.outcome = !left ? 'READY' : n >= maxRounds ? 'LIMIT' : 'next';
    }
  });
  for (const role of running) st.calls.push({ n: st.calls.length + 1, round: st.rounds.length, role, attempt: 1, status: 'running', startedAt: new Date(t).toISOString(), endedAt: null, usd: null, result: null });
  return st;
}

const byId = (arr) => Object.fromEntries(arr.map((x) => [x.id, x]));
const stat = (arr) => Object.fromEntries(arr.map((x) => [x.id, x.status]));

// ── 조건 6 ──
test('6: check 조건은 검사만, review 조건은 검사 + 검증 둘', () => {
  let st = mk([{ check: true, rev1: 'all', rev2: 'all', med: {} }]);
  let r = byId(D.conditionRound(st, 1));
  assert.deepEqual([r.C1.status, r.C1.have, r.C1.need], ['met', 3, 3]);
  assert.deepEqual([r.C4.status, r.C4.have, r.C4.need], ['met', 1, 1]);
  st = mk([{ check: false, rev1: 'all', rev2: 'all', med: {} }]);
  assert.deepEqual(stat(D.conditionRound(st, 1)), { C1: 'unmet', C2: 'unmet', C3: 'unmet', C4: 'unmet' });
});

test('6: 누구든 unmet이면 unmet, unknown은 checking', () => {
  const st = mk([{ check: true, rev1: { C1: 'unmet', C2: 'unknown', C3: 'met' }, rev2: { C1: 'met', C2: 'met', C3: 'met' } }]);
  const r = byId(D.conditionRound(st, 1));
  assert.equal(r.C1.status, 'unmet');
  assert.equal(r.C2.status, 'checking');
  assert.equal(r.C2.have, 3);
  assert.equal(r.C3.status, 'met');
  assert.deepEqual(r.C1.judges, { check: 'met', rev1: 'unmet', rev2: 'met' });
});

test('6: 그 조건의 차단 지적이 중재에서 fix로 남으면 unmet, hold면 아님', () => {
  const f = [finding('x', 'C2')];
  let st = mk([{ check: true, rev1: 'all', rev2: 'all', f2: f, med: { decisions: [{ finding: 'R2-1-1', decision: 'fix' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: '' }] } }]);
  assert.equal(byId(D.conditionRound(st, 1)).C2.status, 'unmet');
  st = mk([{ check: true, rev1: 'all', rev2: 'all', f2: f, med: { decisions: [{ finding: 'R2-1-1', decision: 'hold' }] } }]);
  assert.equal(byId(D.conditionRound(st, 1)).C2.status, 'met');
  st = mk([{ check: true, rev1: 'all', rev2: 'all', f2: [finding('y', 'C2', 'nonblocking')], med: { decisions: [{ finding: 'R2-1-1', decision: 'fix' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: '' }] } }]);
  assert.equal(byId(D.conditionRound(st, 1)).C2.status, 'met', '비차단 지적은 조건을 unmet으로 만들지 않음');
});

test('6: 진행 중 회차는 받은 반환까지로, 진행 중 호출(출력만 있음)은 세지 않는다', () => {
  let st = mk([{}], { running: ['check'] });
  let r = byId(D.conditionRound(st, 1));
  assert.deepEqual([r.C1.status, r.C1.have, r.C1.need, r.C4.status, r.C4.have], ['checking', 0, 3, 'checking', 0]);
  st = mk([{ check: true, rev1: { C1: 'met', C2: 'unmet', C3: 'met' } }], { running: ['rev2'] });
  r = byId(D.conditionRound(st, 1));
  assert.deepEqual([r.C1.status, r.C1.have], ['checking', 2]);
  assert.equal(r.C2.status, 'unmet');
  assert.deepEqual([r.C4.status, r.C4.have, r.C4.need], ['met', 1, 1]);
});

test('6: conditionTable은 회차별 스냅숏과 지금 상태', () => {
  const st = mk([
    { check: true, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' }, f2: [finding('x', 'C2')], med: { decisions: [{ finding: 'R2-1-1', decision: 'fix' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: '' }] } },
    { check: true, rev1: 'all' },
  ]);
  const t = byId(D.conditionTable(st));
  assert.deepEqual(t.C2.rounds.map((x) => x.status), ['unmet', 'checking']);
  assert.deepEqual([t.C2.now.status, t.C2.now.have, t.C2.now.need], ['checking', 2, 3]);
  assert.equal(t.C2.text, 'c2 파일');
});

// ── 조건 7 ──
const F1 = { decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: '누락' }, { finding: 'R1-1-1', decision: 'record', criterion: null, reason: '' }, { finding: 'R2-1-2', decision: 'hold', criterion: null, reason: '사용자 판단' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: 'C2를 고쳐라' }] };
const r1 = {
  check: true,
  rev1: 'all',
  f1: [finding('a', 'C1', 'nonblocking', '문체')],
  rev2: { C1: 'met', C2: 'unmet', C3: 'met' },
  f2: [finding('b', 'C2', 'blocking', 'C2 누락'), finding('c', null, 'outOfScope', '다른 모듈')],
  med: F1,
};

test('7: 지적의 일생 — 검증 → 중재 판정 → 수정 항목 → 다음 회차 판정', () => {
  // 2회차 진행 중(검증1만 옴)
  let st = mk([r1, { check: true, rev1: 'all' }]);
  let L = byId(D.findingLives(st));
  assert.deepEqual(Object.keys(L).sort(), ['R1-1-1', 'R2-1-1', 'R2-1-2']);
  const x = L['R2-1-1'];
  assert.deepEqual([x.round, x.source, x.condition, x.severity, x.text], [1, 'rev2', 'C2', 'blocking', 'C2 누락']);
  assert.equal(x.decision.decision, 'fix');
  assert.deepEqual([x.fix.id, x.fix.instruction, x.fix.round], ['F1', 'C2를 고쳐라', 2]);
  assert.equal(x.followUp.round, 2);
  assert.deepEqual(x.followUp.judges, { check: 'met', rev1: 'met', rev2: null });
  assert.equal(x.now, 'checking');
  assert.equal(L['R1-1-1'].now, 'recorded');
  assert.equal(L['R2-1-2'].now, 'held');
  // 2회차 끝: 재확인이 F1 fixed → resolved
  st = mk([r1, { check: true, rev1: 'all', rev2: 'all', rc1: { F1: 'fixed' }, rc2: { F1: 'fixed' }, med: {} }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'resolved');
  // 재확인이 F1 unfixed → unresolved
  st = mk([r1, { check: true, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' }, rc1: { F1: 'fixed' }, rc2: { F1: 'unfixed' } }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'unresolved');
  // 중재 전 → pending, 중재 뒤 다음 회차 전 → open
  st = mk([{ ...r1, med: undefined }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'pending');
  assert.equal(byId(D.findingLives(st))['R2-1-1'].decision, null);
  st = mk([r1]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'open');
});

test('L5 C2: 고친 지적의 상태는 다음 회차 검증의 rechecks로만 — 한 검증이라도 unfixed면 해결 안 됨, 아니면 fixed가 있으면 해결됨, 그 밖은 확인 대기', () => {
  const now = (r2, opts) => byId(D.findingLives(mk([r1, r2], opts)))['R2-1-1'].now;
  const base = { check: true, rev1: 'all', rev2: 'all' };
  assert.equal(now({ ...base, rc1: { F1: 'fixed' }, rc2: { F1: 'fixed' } }), 'resolved');
  assert.equal(now({ ...base, rc1: { F1: 'fixed' }, rc2: { F1: 'unknown' } }), 'resolved', '한쪽만 fixed여도');
  assert.equal(now({ ...base, rc1: { F1: 'fixed' }, rc2: { F1: 'unfixed' } }), 'unresolved', 'unfixed가 앞선다');
  assert.equal(now({ ...base, rc1: { F1: 'unfixed' } }, { running: ['rev2'] }), 'unresolved', '한 검증만 와도');
  assert.equal(now({ ...base, rc1: { F1: 'unknown' }, rc2: { F1: 'unknown' } }), 'checking');
  assert.equal(now({ check: true }, { running: ['rev1', 'rev2'] }), 'checking', '아직 반환 전');
  // 조건 판정·검사 결과·같은 글의 재지적·판정 문장은 상태를 정하지 않는다
  assert.equal(now({ ...base }), 'checking', 'rechecks가 없는 이전 기록: 두 검증이 충족이어도 확인 대기');
  assert.equal(now({ check: true, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' }, f2: [finding('b', 'C2', 'blocking', 'R2-1-1이 여전히 그대로 C2 누락')] }), 'checking', '이전 기록: 같은 글 재지적도 확인 대기');
  assert.equal(now({ check: false, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' }, f2: [finding('b', 'C2', 'blocking', 'C2 누락')], rc1: { F1: 'fixed' }, rc2: { F1: 'fixed' } }), 'resolved', '같은 조건이 다른 이유로 미충족이어도 재확인이 fixed면 해결됨');
  const st = mk([r1, { ...base, rc1: { F1: 'fixed' } }]);
  st.calls.find((c) => c.n === st.rounds[1].rev1).result.conditions[1].evidence = 'R2-1-1은 고쳐지지 않았다';
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'resolved', '판정 문장은 읽지 않는다');
  // 검사로만 판정하는 조건의 지적도 같다 (검사 통과만으로 해결이 아니다)
  const c4 = { ...r1, f2: [finding('b', 'C4', 'blocking', '검사 실패')], med: { decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: '' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C4', instruction: '' }] } };
  assert.equal(byId(D.findingLives(mk([c4, { check: true }])))['R2-1-1'].now, 'checking');
  assert.equal(byId(D.findingLives(mk([c4, { check: true, rev1: 'all', rev2: 'all', rc2: { F1: 'fixed' } }])))['R2-1-1'].now, 'resolved');
  // 조건 없는(범위 밖) 지적을 고친 수정도 rechecks로
  const oos = { ...r1, med: { decisions: [{ finding: 'R2-1-2', decision: 'fix', criterion: 'b', reason: '' }, { finding: 'R2-1-1', decision: 'record', criterion: null, reason: '' }, { finding: 'R1-1-1', decision: 'record', criterion: null, reason: '' }], fixes: [{ id: 'F9', findings: ['R2-1-2'], condition: null, instruction: 'x' }] } };
  assert.equal(byId(D.findingLives(mk([oos, { check: true }])))['R2-1-2'].now, 'checking');
  assert.equal(byId(D.findingLives(mk([oos, { ...base, rc1: { F9: 'unfixed' } }])))['R2-1-2'].now, 'unresolved');
});

test('L6 C2: 한 지적이 같은 회차 수정 항목 여럿에 걸리면 그 수정 id들의 재확인을 함께 본다 — 순서와 무관, rechecks 없는 이전 기록은 확인 대기', () => {
  const two = (fixes) => ({ ...r1, med: { ...F1, fixes } });
  const fa = { id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: 'a' };
  const fb = { id: 'F2', findings: ['R2-1-2', 'R2-1-1'], condition: 'C2', instruction: 'b' };
  const base = { check: true, rev1: 'all', rev2: 'all' };
  const now = (rc1, rc2, order = [fa, fb]) => byId(D.findingLives(mk([two(order), { ...base, ...(rc1 ? { rc1 } : {}), ...(rc2 ? { rc2 } : {}) }])))['R2-1-1'].now;
  for (const order of [[fa, fb], [fb, fa]]) {
    assert.equal(now({ F1: 'fixed', F2: 'unfixed' }, { F1: 'fixed', F2: 'fixed' }, order), 'unresolved', '두 번째 수정이 unfixed');
    assert.equal(now({ F1: 'unknown', F2: 'fixed' }, { F1: 'unknown', F2: 'unknown' }, order), 'resolved', 'unfixed 없이 fixed가 하나');
    assert.equal(now({ F1: 'unknown', F2: 'unknown' }, { F1: 'unknown', F2: 'unknown' }, order), 'checking');
    assert.equal(now(null, null, order), 'checking', 'rechecks 없는 이전 기록');
  }
  // 걸린 수정이 하나뿐인 다른 지적(R2-1-2 → F2만)은 F1의 재확인을 보지 않는다
  const st = mk([{ ...two([fa, fb]), med: { ...F1, decisions: [...F1.decisions.filter((d) => d.finding !== 'R2-1-2'), { finding: 'R2-1-2', decision: 'fix', criterion: 'a', reason: '' }], fixes: [fa, fb] } }, { ...base, rc1: { F1: 'unfixed', F2: 'fixed' } }]);
  assert.deepEqual([byId(D.findingLives(st))['R2-1-1'].now, byId(D.findingLives(st))['R2-1-2'].now], ['unresolved', 'resolved']);
});

test('7: 회차 요약 — 풀려던 것, 거친 단계, 결과', () => {
  const st = mk([r1, { check: true, rev1: 'all', rev2: 'all', med: {} }], { status: 'READY' });
  const [a, b] = D.roundSummaries(st);
  assert.equal(a.aimed.kind, 'impl');
  assert.deepEqual(a.aimed.conditions, ['C1', 'C2', 'C3', 'C4']);
  assert.deepEqual(a.steps.map((s) => s.role), ['impl', 'check', 'rev1', 'rev2', 'med']);
  assert.deepEqual(a.steps[0], { n: 1, role: 'impl', attempt: 1, status: 'ok', ms: 60_000, usd: 0.1 });
  assert.equal(a.ms, 300_000);
  assert.equal(Math.round(a.usd * 100), 40);
  assert.deepEqual(a.result.changes.find((c) => c.id === 'C2'), { id: 'C2', from: null, to: 'unmet' });
  assert.equal(a.result.newFindings, 3);
  assert.equal(a.result.blocking, 1);
  assert.equal(a.result.fixes, 1);
  assert.equal(a.result.outcome, 'next');
  assert.equal(b.aimed.kind, 'fix');
  assert.deepEqual(b.aimed.fixes.map((f) => f.id), ['F1']);
  assert.deepEqual(b.aimed.conditions, ['C2']);
  assert.deepEqual(b.result.changes, [{ id: 'C2', from: 'unmet', to: 'met' }]);
  assert.equal(b.result.newFindings, 0);
  assert.equal(b.result.outcome, 'READY');
});

test('7: 남은 것 — READY까지(대기 판정·fix 지적)와 조건 밖(hold·record·비차단)', () => {
  let st = mk([r1, { check: true, rev1: 'all' }], { running: ['rev2'] });
  let R = D.remaining(st);
  assert.deepEqual(R.toReady.waiting.map((w) => [w.id, w.missing]), [['C1', ['rev2']], ['C2', ['rev2']], ['C3', ['rev2']]]);
  assert.deepEqual(R.toReady.openFixes.map((l) => l.id), ['R2-1-1']);
  assert.deepEqual(R.outside.map((l) => [l.id, l.why]).sort(), [['R1-1-1', 'record'], ['R2-1-2', 'hold']]);
  assert.deepEqual(R.now.running, ['rev2']);
  // 끝난 작업은 READY까지 남은 것이 없다
  st = mk([r1, { check: true, rev1: 'all', rev2: 'all', med: {} }], { status: 'READY' });
  R = D.remaining(st);
  assert.deepEqual(R.toReady.waiting, []);
  assert.deepEqual(R.toReady.openFixes, []);
  assert.equal(R.outside.length, 2);
  // 중재 전의 비차단 지적은 조건 밖
  st = mk([{ check: true, rev1: 'all', f1: [finding('a', 'C1', 'nonblocking')], rev2: 'all' }]);
  assert.deepEqual(D.remaining(st).outside.map((l) => l.why), ['nonblocking']);
});

test('7: 계산 함수는 입력을 바꾸지 않는다', () => {
  const st = mk([r1, { check: true, rev1: 'all' }]);
  const copy = JSON.stringify(st);
  D.conditionTable(st);
  D.findingLives(st);
  D.roundSummaries(st);
  D.remaining(st);
  D.overview(st);
  assert.equal(JSON.stringify(st), copy);
  const o = D.overview(st);
  assert.deepEqual([o.round, o.met, o.total], [2, 1, 4]); // 지금(2) 회차: C4만 met
  assert.equal(Math.round(o.usd * 100), 60);
});

test('6: 엔진은 회차가 끝날 때 조건 스냅숏을 남긴다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, {
    impl: { result: implOk() },
    rev1: { result: allMet() },
    rev2: { result: { verdict: 'changes', conditions: [{ id: 'C1', status: 'met', evidence: '' }, { id: 'C2', status: 'unmet', evidence: '' }, { id: 'C3', status: 'met', evidence: '' }], findings: [] } },
    med: { result: medNone() },
  });
  const { id } = createTask(taskFile(repo), { dataDir: env.LOGPOSE_DATA });
  const st = await runTask(id, { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.status, 'READY');
  assert.deepEqual(stat(st.rounds[0].snapshot), { C1: 'met', C2: 'unmet', C3: 'met', C4: 'met' });
});
