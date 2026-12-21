// 완료 조건 6(조건 상태 계산)·7(지적의 일생, 회차 요약, 남은 것). 상태 객체 하나를 입력으로 받는 순수 함수.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as D from '../src/derive.js';
import { createTask, runTask } from '../src/engine.js';
import { allMet, finding, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const CONDS = taskFile('/x').conditions; // C1~C3 review, C4 check

/**
 * 회차 명세로 상태를 만든다. 회차: { check: true|false, rev1: {C1:'met',…}|'all', rev2, f1:[지적], f2:[지적], med:{decisions, fixes} }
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
  const rev = (spec, fs, k, r) => {
    const m = spec === 'all' ? Object.fromEntries(CONDS.map((c) => [c.id, 'met'])) : spec;
    return {
      verdict: fs?.length ? 'changes' : 'pass',
      conditions: Object.entries(m).map(([id, status]) => ({ id, status, evidence: '' })),
      findings: (fs || []).map((f, i) => ({ ...f, id: `R${k}-${r}-${i + 1}` })),
    };
  };
  rounds.forEach((s, i) => {
    const n = i + 1;
    const R = { n, work: call(n, n === 1 ? 'impl' : 'fix', implOk()), check: null, rev1: null, rev2: null, med: null, snapshot: null, outcome: null };
    if (s.check !== undefined) R.check = call(n, 'check', { exit: s.check ? 0 : 1, pass: s.check, tail: '' }, 0);
    if (s.rev1) R.rev1 = call(n, 'rev1', rev(s.rev1, s.f1, 1, n));
    if (s.rev2) R.rev2 = call(n, 'rev2', rev(s.rev2, s.f2, 2, n));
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
  // 2회차 끝: 둘 다 met → resolved
  st = mk([r1, { check: true, rev1: 'all', rev2: 'all', med: {} }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'resolved');
  // 2회차에서 같은 문제를 다시 지적 → unresolved (조건 미충족만이면 확인 대기: L3 F3)
  st = mk([r1, { check: true, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' }, f2: [finding('b', 'C2', 'blocking', 'C2 누락')] }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'unresolved');
  // 중재 전 → pending, 중재 뒤 다음 회차 전 → open
  st = mk([{ ...r1, med: undefined }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'pending');
  assert.equal(byId(D.findingLives(st))['R2-1-1'].decision, null);
  st = mk([r1]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'open');
});

test('L3 C3: 고친 지적의 상태는 그 지적을 낸 검증의 재확인 — 같은 조건이 다른 이유로 미충족이어도 해결 안 됨이 아니다', () => {
  // R2-1-1(검증2 · C2)을 고친 2회차: 검증2는 C2 충족, 검증1이 다른 이유(새 차단 지적)로 C2 미충족
  let st = mk([r1, { check: true, rev1: { C1: 'met', C2: 'unmet', C3: 'met' }, f1: [finding('d', 'C2', 'blocking', '다른 이유')], rev2: 'all' }]);
  assert.equal(byId(D.conditionRound(st, 2)).C2.status, 'unmet', '조건은 여전히 미충족');
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'resolved');
  // 검사 실패도 그 지적의 재확인 결과가 아니다
  st = mk([r1, { check: false, rev1: 'all', rev2: 'all' }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'resolved');
  // 낸 검증이 아직 판정 전이면 확인 대기, 지적 단위 근거 없이 다시 미충족이어도 확인 대기(해결 안 됨이 아니다)
  st = mk([r1, { check: true, rev1: { C1: 'met', C2: 'unmet', C3: 'met' } }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'checking');
  st = mk([r1, { check: true, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' } }]);
  assert.equal(byId(D.findingLives(st))['R2-1-1'].now, 'checking');
  // 검사로만 판정하는 조건(C4)에 걸린 지적: 다음 회차 검사 통과가 수정 확인, 실패만으로는 확인 대기, 같은 문제 재지적이면 해결 안 됨
  const c4 = { ...r1, f2: [finding('b', 'C4', 'blocking', '검사 실패')], med: { decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: '' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C4', instruction: '' }] } };
  assert.equal(byId(D.findingLives(mk([c4, { check: true }])))['R2-1-1'].now, 'resolved');
  assert.equal(byId(D.findingLives(mk([c4, { check: false }])))['R2-1-1'].now, 'checking');
  assert.equal(byId(D.findingLives(mk([c4, { check: false, rev1: 'all', rev2: 'all', f2: [finding('b', 'C4', 'blocking', '검사 실패')] }])))['R2-1-1'].now, 'unresolved');
  assert.equal(byId(D.findingLives(mk([c4, {}], { running: ['check'] })))['R2-1-1'].now, 'checking');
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

// ── L3 수정 1차 F3: 지난 지적의 재확인은 그 지적 단위의 근거(수정 확인·같은 문제의 재지적)로 ──
test('L3 F3: 같은 검증자가 기존 문제 A의 수정과 새 문제 B를 함께 보고하면 A는 해결 안 됨이 아니다', () => {
  // 1회차 검증2의 R2-1-1(C2 · x.txt:1 "C2 누락")을 F1로 고친 2회차
  const round2 = (evidence, f2) => {
    const st = mk([r1, { check: true, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' }, f2 }]);
    const v = st.calls.find((c) => c.n === st.rounds[1].rev2).result;
    v.conditions.find((c) => c.id === 'C2').evidence = evidence;
    return byId(D.findingLives(st))['R2-1-1'].now;
  };
  const B = [{ ...finding('n', 'C2', 'blocking', '빈 값이면 C2가 깨진다'), file: 'y.txt', line: 40 }];
  // 수정 확인이 근거에 있다 → 해결
  assert.equal(round2('F1(R2-1-1) 수정 확인. 새 문제: 빈 값이면 깨진다', B), 'resolved');
  assert.equal(round2('R2-1-1 해결됨, 빈 값 처리는 미해결', B), 'resolved', '다른 문장의 미해결은 A의 근거가 아니다');
  // 지적 단위 결과가 없다 → 같은 검증자·조건의 미충족만으로는 해결 안 됨이 아니라 확인 대기
  assert.equal(round2('빈 값이면 깨진다', B), 'checking');
  assert.equal(round2('', []), 'checking');
  // 같은 위치만 같으면 재발의 근거가 아니다(2차 F1) → 확인 대기
  assert.equal(round2('', [{ ...finding('n', 'C2', 'blocking', '다른 말로 쓴 같은 문제'), file: 'x.txt', line: 1 }]), 'checking', '같은 위치');
  // 같은 문제를 다시 지적했다(같은 글, 또는 그 지적·수정 id를 들어 아직이라고) → 해결 안 됨
  assert.equal(round2('', [{ ...finding('n', 'C2', 'blocking', 'C2 누락'), file: 'z.txt', line: null }]), 'unresolved', '같은 글');
  assert.equal(round2('', [{ ...finding('n', 'C2', 'blocking', 'R2-1-1이 여전히 재현된다'), file: 'z.txt', line: 9 }]), 'unresolved', 'id를 들어 재지적');
  assert.equal(round2('R2-1-1은 여전히 그대로다', []), 'unresolved', '판정 근거에 아직이라고');
  // 다른 지적 id(R2-1-10)나 다른 수정 id(F12)는 이 지적의 근거가 아니다
  assert.equal(round2('R2-1-10 해결, F12 수정 확인', B), 'checking');
  // 수정 확인과 같은 문제의 재지적(같은 글)이 함께 있으면 재지적(해결 안 됨)이 앞선다
  assert.equal(round2('F1 수정 확인', [{ ...finding('n', 'C2', 'blocking', 'C2 누락'), file: 'z.txt', line: 3 }]), 'unresolved');
});

// ── L3 수정 2차 F1: 지적·수정 id에 직접 걸린 판정 문구를 읽고, 같은 위치의 새 문제와 구분한다 ──
test('L3 F1(2차): id에 걸린 판정 문구 — 고쳐지지·반영되지 않았다는 미해결, 반영됨·해결 뒤 설명의 "그대로"는 해결 확인', () => {
  const round2 = (evidence, f2 = []) => {
    const st = mk([r1, { check: true, rev1: 'all', rev2: { C1: 'met', C2: 'unmet', C3: 'met' }, f2 }]);
    const v = st.calls.find((c) => c.n === st.rounds[1].rev2).result;
    v.conditions.find((c) => c.id === 'C2').evidence = evidence;
    return byId(D.findingLives(st))['R2-1-1'].now;
  };
  // 미해결: 동사 '고쳐'·'반영'이 들어 있어도 부정이면 아직이다
  assert.equal(round2('R2-1-1은 고쳐지지 않았다'), 'unresolved');
  assert.equal(round2('F1이 반영되지 않았다'), 'unresolved');
  assert.equal(round2('F1(R2-1-1) 반영 안 됨'), 'unresolved');
  // 해결 확인: 판정 문구 뒤 설명에 '그대로'가 있어도 그것은 판정이 아니다
  assert.equal(round2('F1(R2-1-1) 반영됨: 원문은 펼침에 그대로 있다'), 'resolved');
  assert.equal(round2('R2-1-1 해결: 같은 로그를 다시 읽어도 시각이 그대로'), 'resolved');
  assert.equal(round2('F1 반영됨 — 원문은 펼침에 그대로 있다'), 'resolved');
  // 판정 문구가 id 앞에 있어도 가장 가까운 것
  assert.equal(round2('아직 고쳐지지 않은 R2-1-1'), 'unresolved');
  assert.equal(round2('미해결: R2-1-1'), 'unresolved');
  // 판정 문구가 없으면 근거 부족 → 확인 대기
  assert.equal(round2('R2-1-1을 다시 보았다'), 'checking');
});

test('L3 F1(2차): 수정 확인 뒤 같은 조건·같은 파일·줄에 별개 문제가 보고되면 해결 확인을 유지한다', () => {
  const round2 = (evidence, f2, rev2 = { C1: 'met', C2: 'unmet', C3: 'met' }) => {
    const st = mk([r1, { check: true, rev1: 'all', rev2, f2 }]);
    const v = st.calls.find((c) => c.n === st.rounds[1].rev2).result;
    v.conditions.find((c) => c.id === 'C2').evidence = evidence;
    return byId(D.findingLives(st))['R2-1-1'].now;
  };
  // 1회차 R2-1-1은 x.txt:1 'C2 누락'
  const other = [{ ...finding('n', 'C2', 'blocking', '빈 값이면 C2가 깨진다'), file: 'x.txt', line: 1 }];
  assert.equal(round2('F1(R2-1-1) 반영됨: 원문은 펼침에 그대로 있다', other), 'resolved', '명시적 해결 확인은 같은 줄의 새 문제로 뒤집히지 않는다');
  assert.equal(round2('F1 수정 확인', other), 'resolved');
  // 수정 확인이 없고 같은 위치만 같다 → 재발의 근거가 부족하니 확인 대기
  assert.equal(round2('', other), 'checking');
  assert.equal(round2('', other, { C1: 'met', C2: 'met', C3: 'met' }), 'checking', '같은 위치에 새 차단 지적이 있으면 충족 판정만으로 해결이라 하지 않는다');
  // 새 지적이 그 지적 id를 들어 아직이라고 하면 해결 확인이 있어도 해결 안 됨
  assert.equal(round2('F1 수정 확인', [{ ...finding('n', 'C2', 'blocking', 'R2-1-1이 다른 입력에서 여전히 재현된다'), file: 'x.txt', line: 1 }]), 'unresolved');
});
