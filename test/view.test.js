// V2 완료 조건 3·4·5: API가 내는 계산(지금 남은 것 문장·버튼, 조건 행·과정, 회차 행, 지적 행). 가짜 에이전트로 만든 작업을 쓴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toLines } from '../src/events.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { retime, rewind, runScenario, twoRounds } from './v2-fixture.js';

const ready = await runScenario();
const limit = await runScenario(twoRounds(), { limits: { maxRounds: 1 } });
const CHANGES = {
  files: [
    { path: 'c1.txt', status: 'A', add: 1, del: 0 },
    { path: 'c2.txt', status: 'A', add: 1, del: 0 },
  ],
  add: 2,
  del: 0,
};
const ops = (h) => h.actions.map((a) => (a.mode ? `${a.op}:${a.mode}` : a.op));

test('3: 진행 중 — 숫자 문장, 기다리는 것(검증1이 C… 판정 반환 대기), 다음 단계(마지막 회차 표시), 중단 버튼', () => {
  const s = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  const h = V.headline(s);
  assert.equal(h.summary, '완료 조건 4개 중 충족 1 · 확인 중 3 · 미충족 0');
  assert.equal(h.waiting, '검증1이 C1·C2·C3 판정 반환 대기');
  assert.equal(h.next, '중재 → 차단이 없으면 통합 준비됨, 있으면 3회차(마지막)');
  assert.deepEqual(ops(h), ['abort']);
  // 최대 회차가 더 남았으면 (마지막) 없음, 지금이 마지막 회차면 한도 도달
  assert.equal(V.headline({ ...s, task: { ...s.task, limits: { ...s.task.limits, maxRounds: 4 } } }).next, '중재 → 차단이 없으면 통합 준비됨, 있으면 3회차');
  assert.equal(V.headline({ ...s, task: { ...s.task, limits: { ...s.task.limits, maxRounds: 2 } } }).next, '중재 → 차단이 없으면 통합 준비됨, 있으면 한도 도달');
  // 단계별
  const w = V.headline(rewind(ready.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }));
  assert.equal(w.waiting, '수정(2회차)이 반환 대기 — F1(C2)');
  assert.equal(w.next, '검사 → 검증1·검증2 → 중재 → 차단이 없으면 통합 준비됨, 있으면 3회차(마지막)');
  assert.equal(w.summary, '완료 조건 4개 중 충족 0 · 확인 중 4 · 미충족 0');
  const c = V.headline(rewind(ready.st, { running: ['check'], drop: ['rev1', 'rev2', 'med'] }));
  assert.equal(c.waiting, '검사 명령(true) 결과 대기');
  assert.equal(c.next, '검증1·검증2 → 중재 → 차단이 없으면 통합 준비됨, 있으면 3회차(마지막)');
  const both = V.headline(rewind(ready.st, { running: ['rev1', 'rev2'], drop: ['med'] }));
  assert.equal(both.waiting, '검증1이 C1·C2·C3 판정 반환 대기 · 검증2가 C1·C2·C3 판정 반환 대기');
  const m = V.headline(rewind(ready.st, { running: ['med'] }));
  assert.equal(m.waiting, '중재가 판정 반환 대기 (지적 0건)');
  assert.equal(m.next, '차단이 없으면 통합 준비됨, 있으면 3회차(마지막)');
  const idle = V.headline(rewind(ready.st, { drop: ['med'] }));
  assert.equal(idle.waiting, '다음 호출 준비 중');
});

test('3: READY·LIMIT·BLOCKED·ABORTED·DONE 문장과 버튼', () => {
  let h = V.headline(ready.st);
  assert.equal(h.summary, '완료 조건 4개 중 충족 4 · 확인 중 0 · 미충족 0');
  assert.equal(h.waiting, '기다리는 것 없음 — 통합 준비됨');
  assert.match(h.next, /patch.*branch/);
  assert.deepEqual(ops(h), ['import:patch', 'import:branch']);

  h = V.headline(limit.st);
  assert.equal(limit.st.status, 'LIMIT');
  assert.equal(h.waiting, '회차 한도(1회차)에 도달 — 차단 지적 1건이 남음');
  assert.deepEqual(ops(h), ['import:patch', 'import:branch']);

  const blocked = { ...ready.st, status: 'BLOCKED', blocked: { code: 'format', label: '형식 오류', reason: '형식 오류 2회 연속 (med)', round: 2, role: 'med' } };
  h = V.headline(blocked);
  assert.equal(h.waiting, '막힘: 형식 오류 — 형식 오류 2회 연속 (med)');
  assert.equal(h.next, '다시 시도하면 막힌 단계(2회차 중재)부터 이어 간다. 그만두려면 중단');
  assert.deepEqual(ops(h), ['retry', 'abort']);

  h = V.headline({ ...ready.st, status: 'ABORTED' });
  assert.equal(h.waiting, '중단됨 — 더 기다리는 것 없음');
  assert.deepEqual(ops(h), ['cleanup'], 'L8: 끝난 작업은 정리');
  assert.deepEqual(ops(V.headline({ ...ready.st, status: 'ABORTED', cleaned: { at: 'x', removed: [], kept: [] } })), [], '정리했으면 없음');

  h = V.headline({ ...ready.st, status: 'DONE', imported: { mode: 'branch', at: 'x', branch: 'logpose/T-0001', commit: 'abc' } });
  assert.equal(h.waiting, '가져옴 — 브랜치 logpose/T-0001');
  assert.deepEqual(ops(h), ['cleanup']);
  h = V.headline({ ...ready.st, status: 'DONE', imported: { mode: 'patch', at: 'x', files: ['A c1.txt', 'A c2.txt'] } });
  assert.equal(h.waiting, '가져옴 — 원본 작업 트리에 적용 (2파일)');
});

test('4: 조건 행 — 직전 회차 끝, 지금 회차 판정, 증거 n/m, 과정(시각순), 연결 파일', () => {
  const s = retime(rewind(ready.st, { running: ['rev1'], drop: ['med'] }));
  const rows = V.conditionRows(s, CHANGES);
  const c2 = rows.find((r) => r.id === 'C2');
  assert.equal(c2.text, 'c2 파일');
  assert.equal(c2.prev.round, 1);
  assert.equal(c2.prev.status, 'unmet');
  assert.equal(c2.cur.round, 2);
  assert.deepEqual(c2.cur.judges, { check: 'met', rev1: null, rev2: 'met' });
  assert.deepEqual(c2.now, { status: 'checking', have: 2, need: 3 });
  assert.deepEqual(c2.files, ['c2.txt']);
  assert.deepEqual(
    c2.story.map((x) => `${x.round} ${x.role} ${x.tone} ${x.full}`),
    [
      '1 impl none 구현 — 이 조건에 연결한 시험 없음',
      '1 check ok 검사 통과 (exit 0)',
      '1 rev1 ok 검증1: 충족',
      '1 rev2 bad 검증2: 미충족 — c2.txt 없음',
      '1 rev2 bad 검증2 지적 R2-1-1 (차단): C2 누락',
      '1 med bad 중재: R2-1-1 → 수정 (a) — C2 미충족',
      '1 med bad 수정 지시 F1: c2.txt를 만든다',
      '2 fix ok 수정 F1 — 시험: c2 시험 (c2.txt)',
      '2 check ok 검사 통과 (exit 0)',
      '2 rev2 ok 검증2: 충족 — ok',
      '2 rev1 run 지금 · 검증1 판정 대기',
    ],
  );
  assert.equal(c2.story.at(-1).at, null, '진행 중 항목은 시각 없이 맨 뒤(지금)');
  assert.ok(c2.story.every((x) => typeof x.call === 'number' && 'at' in x));
  // check 조건: 검증 판정 없음, 과정은 구현·검사만
  const c4 = rows.find((r) => r.id === 'C4');
  assert.equal(c4.verify, 'check');
  assert.deepEqual(c4.cur.judges, { check: 'met', rev1: null, rev2: null });
  assert.deepEqual(c4.now, { status: 'met', have: 1, need: 1 });
  assert.deepEqual(c4.story.map((x) => x.role), ['check', 'check']);
  // 회차가 하나면 직전 회차 없음
  const one = V.conditionRows(limit.st, CHANGES).find((r) => r.id === 'C1');
  assert.equal(one.prev, null);
  assert.deepEqual(one.files, ['c1.txt']);
});

test('수정 1차 #1: 조건 과정은 표시 시각 순 — 검증2가 먼저 반환하면 검증2 판정·지적이 먼저', () => {
  // 1회차: 1 impl, 2 check, 3 rev1(04초에 끝), 4 rev2(03초에 끝), 5 med
  const s = retime(ready.st, { 3: 4, 4: 3, 5: 5 });
  const c2 = V.conditionRows(s, CHANGES).find((r) => r.id === 'C2');
  const r1 = c2.story.filter((x) => x.round === 1).map((x) => `${x.role} ${x.full}`);
  assert.deepEqual(r1, [
    'impl 구현 — 이 조건에 연결한 시험 없음',
    'check 검사 통과 (exit 0)',
    'rev2 검증2: 미충족 — c2.txt 없음',
    'rev2 검증2 지적 R2-1-1 (차단): C2 누락',
    'rev1 검증1: 충족',
    'med 중재: R2-1-1 → 수정 (a) — C2 미충족',
    'med 수정 지시 F1: c2.txt를 만든다',
  ]);
  const at = c2.story.map((x) => Date.parse(x.at));
  assert.deepEqual(at, [...at].sort((a, b) => a - b), '표시 시각이 줄어들지 않음');
});

test('수정 1차 #2: check 조건의 과정에는 구현·검사만 — 그 조건에 걸린 비차단 지적·중재는 지적 표에만', () => {
  const s = structuredClone(ready.st);
  const r1 = s.rounds[0];
  const rev1 = s.calls.find((c) => c.n === r1.rev1);
  rev1.result.findings.push({ id: 'R1-1-2', agentId: 'x', condition: 'C4', severity: 'nonblocking', criterion: null, file: 'README.md', line: 1, text: '검사 출력이 장황함', reason: 'r', repro: 'p' });
  s.calls.find((c) => c.n === r1.med).result.decisions.push({ finding: 'R1-1-2', decision: 'record', criterion: null, reason: '기록' });
  const c4 = V.conditionRows(s, CHANGES).find((r) => r.id === 'C4');
  assert.deepEqual(c4.story.map((x) => x.role), ['check', 'check']);
  assert.ok(!c4.story.some((x) => /R1-1-2/.test(x.full)));
  const f = V.findingRows(s).find((x) => x.id === 'R1-1-2');
  assert.equal(f.condition, 'C4');
  assert.equal(f.decisionLabel, '기록');
});

test('수정 1차 #4: 막힘·중단된 마지막 회차는 진행 중이 아니다 — 회차 상태가 막힘·중단', () => {
  const run = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  assert.equal(V.roundRows(run).find((r) => r.round === 2).state, 'running');
  const blocked = structuredClone(run);
  blocked.status = 'BLOCKED';
  blocked.blocked = { code: 'restart', label: '재시작으로 끊김', reason: 'x', round: 2, role: 'rev1' };
  blocked.calls.find((c) => c.status === 'running').status = 'interrupted';
  let rows = V.roundRows(blocked);
  let r2 = rows.find((r) => r.round === 2);
  assert.equal(r2.current, false);
  assert.equal(r2.state, 'blocked');
  assert.deepEqual(r2.pending, []);
  assert.ok(rows.some((r) => r.planned), '다시 시도할 수 있으니 남은 회차 자리는 둔다');
  const aborted = { ...blocked, status: 'ABORTED' };
  rows = V.roundRows(aborted);
  r2 = rows.find((r) => r.round === 2);
  assert.equal(r2.current, false);
  assert.equal(r2.state, 'aborted');
  assert.ok(!rows.some((r) => r.planned));
  assert.equal(V.roundRows(ready.st).at(-1).state, 'done');
});

test('수정 1차 #6: 구현이 반환했고 검사 호출 전이면 다음 단계에 검사가 들어간다', () => {
  const s = rewind(ready.st, { drop: ['check', 'rev1', 'rev2', 'med'] });
  assert.equal(s.calls.some((c) => c.status === 'running'), false);
  const h = V.headline(s);
  assert.equal(h.waiting, '다음 호출 준비 중');
  assert.equal(h.next, '검사 → 검증1·검증2 → 중재 → 차단이 없으면 통합 준비됨, 있으면 3회차(마지막)');
  // 검증1만 끝나고 검증2가 시작 전이면 검증2만
  const one = rewind(ready.st, { drop: ['rev2', 'med'] });
  assert.equal(V.headline(one).next, '검증2 → 중재 → 차단이 없으면 통합 준비됨, 있으면 3회차(마지막)');
  // 회차가 아직 없으면 구현부터
  const none = { ...structuredClone(ready.st), rounds: [], calls: [], status: 'RUNNING' };
  assert.equal(V.headline(none).next, '구현 → 검사 → 검증1·검증2 → 중재 → 차단이 없으면 통합 준비됨, 있으면 2회차');
});

test('5: 회차 행 — 풀려던 것·거친 단계·결과, 진행 중 회차와 남은 단계, 남은 회차 자리', () => {
  const s = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  const rows = V.roundRows(s);
  assert.deepEqual(rows.map((r) => [r.round, !!r.current, !!r.planned]), [[1, false, false], [2, true, false], [3, false, true]]);
  assert.deepEqual(rows[0].steps.map((x) => x.role), ['impl', 'check', 'rev1', 'rev2', 'med']);
  assert.equal(rows[0].aimed.kind, 'impl');
  assert.equal(rows[0].result.outcome, 'next');
  assert.deepEqual(rows[1].aimed.fixes.map((f) => f.id), ['F1']);
  assert.deepEqual(rows[1].steps.map((x) => `${x.role}:${x.status}`), ['fix:ok', 'check:ok', 'rev1:running', 'rev2:ok']);
  assert.deepEqual(rows[1].pending, ['med']);
  assert.equal(rows[2].last, true);
  // 끝난 작업은 남은 회차 자리 없음, 1회차 결과에 수정·지적 수
  const done = V.roundRows(ready.st);
  assert.deepEqual(done.map((r) => r.round), [1, 2]);
  assert.equal(done[0].result.fixes, 1);
  assert.equal(done[0].result.newFindings, 2);
  assert.equal(done[1].result.outcome, 'READY');
  assert.ok(done[0].steps.every((x) => x.brief), '단계마다 한 줄 요약');
  assert.equal(done[0].steps.find((x) => x.role === 'med').brief, '수정 1건 · 기록 1');
});

test('5: 지적 행 — 출처·중재 판정·수정 지시·재검증, 남은 것 두 목록', () => {
  const f = V.findingRows(ready.st);
  const r2 = f.find((x) => x.id === 'R2-1-1');
  assert.equal(r2.sourceLabel, '1회차 검증2');
  assert.equal(r2.decisionLabel, '수정 (a)');
  assert.equal(r2.now, 'resolved');
  assert.equal(r2.nowLabel, '해결 확인');
  assert.equal(r2.fix.instruction, 'c2.txt를 만든다');
  assert.equal(r2.repro, '재현');
  assert.equal(r2.agentId, 'n1');
  assert.equal(typeof r2.reviewCall, 'number');
  assert.equal(typeof r2.medCall, 'number');
  assert.equal(typeof r2.fixCall, 'number');
  assert.deepEqual(r2.followUp.judges, { check: 'met', rev1: 'met', rev2: 'met' });
  const r1 = f.find((x) => x.id === 'R1-1-1');
  assert.equal(r1.decisionLabel, '기록');
  assert.equal(r1.nowLabel, '기록만');

  const d = V.taskDetail(rewind(ready.st, { running: ['rev1'], drop: ['med'] }), { changes: CHANGES });
  assert.deepEqual(d.remaining.toReady.waiting.map((w) => w.id), ['C1', 'C2', 'C3']);
  assert.deepEqual(d.remaining.outside.map((x) => x.id), ['R1-1-1']);
  assert.deepEqual(d.running, ['rev1']);
  // 변경 파일마다 관련 조건
  assert.deepEqual(d.changes.files.map((x) => [x.path, x.conditions]), [['c1.txt', ['C1']], ['c2.txt', ['C2']]]);
  for (const k of ['id', 'title', 'status', 'statusText', 'task', 'repoName', 'base', 'round', 'maxRounds', 'elapsedMs', 'usd', 'usdUnknown', 'callCount', 'calls', 'conditions', 'findings', 'rounds', 'remaining', 'headline', 'changes']) {
    assert.ok(k in d, k);
  }
  assert.equal(d.repoName, 'repo');
  assert.ok(d.calls.every((c) => !('pgid' in c) && 'brief' in c && 'ms' in c));
});

test('1: 목록 한 줄 — 단계·회차/최대·조건 충족 수/전체·경과·알려진 비용', () => {
  const o = V.listItem(ready.st);
  assert.equal(o.id, ready.id);
  assert.equal(o.status, 'READY');
  assert.equal(o.statusText, '통합 준비됨');
  assert.equal(o.round, 2);
  assert.equal(o.maxRounds, 3);
  assert.equal(o.met, 4);
  assert.equal(o.total, 4);
  assert.ok(o.elapsedMs >= 0);
  assert.ok(o.usd > 0);
  assert.equal(o.usdUnknown, 4, 'codex 호출(검증2·중재 × 2회차)은 비용을 모른다');
  const b = V.listItem({ ...ready.st, status: 'BLOCKED', blocked: { label: '형식 오류', reason: 'x' } });
  assert.equal(b.statusText, '막힘 · 형식 오류');
});

// ───────────── L3: 한눈에 읽히는 현황판 ─────────────
const T = (s) => Date.parse(`2026-12-15T05:${s}Z`);
const runningN = (st, role) => st.calls.find((c) => c.role === role && c.status === 'running').n;

test('L3 C1: 상태 상자 첫 줄 — 실행 중 역할과 그 호출의 경과, 검증1·2는 한 줄로, 한 명이 끝나면 남은 역할만', () => {
  const both = retime(rewind(ready.st, { running: ['rev1', 'rev2'], drop: ['med'] }));
  let h = V.headline(both, { now: T('01:00.000') });
  assert.deepEqual(h.live.map((l) => [l.text, l.roles.slice().sort()]), [['검증1·검증2 판정 중', ['rev1', 'rev2']]]);
  assert.deepEqual(
    h.live[0].calls.map((c) => c.elapsedMs),
    both.calls.filter((c) => c.status === 'running').map((c) => T('01:00.000') - Date.parse(c.startedAt)),
    '호출마다 그 호출의 시작 기준',
  );
  assert.equal(h.live[0].calls.length, 2);
  assert.equal(h.end, null);
  h = V.headline(retime(rewind(ready.st, { running: ['rev2'], drop: ['med'] })), { now: T('01:00.000') });
  assert.deepEqual(h.live.map((l) => l.text), ['검증2 판정 중']);
  assert.deepEqual(V.headline(rewind(ready.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] })).live.map((l) => l.text), ['수정 중']);
  const chk = V.headline(rewind(ready.st, { running: ['check'], drop: ['rev1', 'rev2', 'med'] })).live;
  // 검사 명령도 활동(출력 마지막 줄)을 싣는다: 출력을 아직 못 받았으면 빈 활동
  assert.equal(chk[0].text, '검사 명령 실행 중');
  assert.deepEqual([chk[0].calls[0].activity.shell, chk[0].calls[0].activity.started, chk[0].calls[0].activity.steps], [true, false, []]);
  assert.deepEqual(V.headline(rewind(limit.st, { running: ['med'] })).live.map((l) => l.text), ['중재 중 · 지적 2건']);
  assert.deepEqual(V.headline(rewind(ready.st, { drop: ['med'] })).live, [], '다음 호출 준비 중');
  // 진행 중이 아니면 줄 없이 종료 사유
  assert.deepEqual(V.headline(ready.st).live, []);
});

test('L3 C1: READY·LIMIT·BLOCKED는 종료 사유 — 한도 도달 · 차단 지적 n건 → 남은 수정 m건', () => {
  assert.equal(V.headline(ready.st).end.brief, '2회차 · 차단 지적 없음 → 통합 준비됨');
  assert.equal(V.headline(limit.st).end.brief, '1회차 한도 도달 · 차단 지적 1건 → 남은 수정 1건');
  const b = V.headline({ ...ready.st, status: 'BLOCKED', blocked: { code: 'format', label: '형식 오류', reason: '형식 오류 2회 연속 (med)', round: 2, role: 'med' } }).end;
  assert.equal(b.brief, '2회차 중재에서 막힘 · 형식 오류 — 형식 오류 2회 연속 (med)');
  assert.equal(V.headline({ ...ready.st, status: 'BLOCKED', blocked: { label: '재시작으로 끊김' } }).end.brief, '막힘 · 재시작으로 끊김');
  // lp가 읽는 문장은 그대로
  assert.equal(V.headline(limit.st).waiting, '회차 한도(1회차)에 도달 — 차단 지적 1건이 남음');
});

test('L3 C9: 실행 중 호출마다 최근 활동 — 격리 사본 경로는 상대 경로, 마지막 활동 n초 전은 이벤트 시각 기준, 첫 활동 전', () => {
  const s = retime(rewind(ready.st, { running: ['rev1', 'rev2'], drop: ['med'] }));
  const [n1, n2] = [runningN(s, 'rev1'), runningN(s, 'rev2')];
  const ev = { type: 'assistant', timestamp: '2026-12-15T05:01:50.000Z', message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: { file_path: `${s.workspace}/c1.txt` } }] } };
  const live = { [n1]: { lines: toLines(JSON.stringify(ev)), seenAt: '2026-12-15T05:01:55.000Z' }, [n2]: { lines: toLines('{"type":"thread.started","thread_id":"x"}'), seenAt: null } };
  const d = V.taskDetail(s, { now: T('02:00.000'), live });
  const calls = Object.fromEntries(d.headline.live[0].calls.map((c) => [c.role, c.activity]));
  assert.deepEqual(calls.rev1.steps.map((x) => x.text), ['c1.txt 읽음']);
  assert.equal(calls.rev1.idleMs, 10_000);
  assert.deepEqual([calls.rev2.started, calls.rev2.steps, calls.rev2.idleMs], [false, [], null]);
  // 시각 없는 줄은 처음 본 시각 기준
  const noT = { [n1]: { lines: toLines('{"type":"assistant","message":{"content":[{"type":"text","text":"본다"}]}}'), seenAt: '2026-12-15T05:01:57.000Z' } };
  assert.equal(V.headline(s, { now: T('02:00.000'), live: noT }).live[0].calls.find((c) => c.role === 'rev1').activity.idleMs, 3000);
});

test('L3 C2: 화면 판정 — 중재 전 두 검증이 갈리면 판정 갈림, 다 오기 전은 대기, 중재 뒤는 계산 그대로. 상단 집계도 같은 기준', () => {
  const shown = (st) => Object.fromEntries(V.conditionRows(st, null).map((r) => [r.id, r.shown]));
  // limit 1회차: 검증1 C3 미충족, 검증2 C2 미충족
  const before = rewind(limit.st, { drop: ['med'] });
  assert.deepEqual(shown(before), { C1: 'met', C2: 'split', C3: 'split', C4: 'met' });
  assert.deepEqual(V.tally(before), { met: 2, unmet: 0, split: 2, wait: 0, total: 4 });
  assert.deepEqual(V.taskDetail(before).tally, V.tally(before));
  assert.deepEqual(shown(rewind(limit.st, { running: ['rev2'], drop: ['med'] })), { C1: 'wait', C2: 'wait', C3: 'wait', C4: 'met' });
  assert.deepEqual(shown(limit.st), { C1: 'met', C2: 'unmet', C3: 'unmet', C4: 'met' }, '중재 뒤');
  assert.equal(V.shownStatus('review', { judges: { check: 'unmet', rev1: null, rev2: null } }, false), 'wait', '검사 실패가 대기를 덮지 않는다');
  assert.equal(V.shownStatus('review', { judges: { check: 'met', rev1: 'unmet', rev2: 'unmet' } }, false), 'unmet');
  assert.equal(V.shownStatus('check', { judges: { check: null } }, false), 'wait');
  // 표 머리의 검사 결과 한 번
  assert.deepEqual(V.checkHead(limit.st), { text: '검사 통과', tone: 'ok' });
  assert.deepEqual(V.checkHead(rewind(limit.st, { running: ['check'], drop: ['rev1', 'rev2', 'med'] })), { text: '검사 실행 중', tone: 'none' });
});

test('L3 C3: 지적 출처는 읽을 수 있는 문구(검증2 · 1번), 조건 줄에 그 회차 지적 수', () => {
  const f = Object.fromEntries(V.findingRows(limit.st).map((x) => [x.id, x]));
  assert.deepEqual([f['R2-1-1'].ref, f['R2-1-1'].refRound], ['검증2 · 1번', '1회차 검증2 · 1번']);
  assert.equal(f['R1-1-1'].ref, '검증1 · 1번');
  assert.deepEqual(V.conditionRows(limit.st, null).map((r) => [r.id, r.findingCount]), [['C1', 1], ['C2', 1], ['C3', 0], ['C4', 0]]);
  // 2회차(수정 중)에는 그 회차 지적이 아직 없다
  assert.ok(V.conditionRows(rewind(ready.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }), null).every((r) => r.findingCount === 0));
});

test('L3 C5: 가져오기 버튼은 원본에 적용(patch)·별도 브랜치로(branch)', () => {
  assert.deepEqual(V.headline(ready.st).actions.map((a) => a.label), ['원본에 적용(patch)', '별도 브랜치로(branch)']);
  assert.deepEqual(V.headline(limit.st).actions.map((a) => [a.op, a.mode]), [['import', 'patch'], ['import', 'branch']]);
});

// ───────────── L3 수정 1차 ─────────────
test('L3 F1: 검증1·2를 한 줄에 묶어도 경과는 호출마다 그 호출의 시작 기준 — 4분 55초 차이면 5m00s와 5s, 한 명이 끝나면 남은 역할만', () => {
  const now = T('10:00.000');
  const s = rewind(ready.st, { running: ['rev1', 'rev2'], drop: ['med'] });
  s.calls.find((c) => c.n === runningN(s, 'rev1')).startedAt = new Date(now - 300_000).toISOString();
  s.calls.find((c) => c.n === runningN(s, 'rev2')).startedAt = new Date(now - 5_000).toISOString();
  const [l] = V.headline(s, { now }).live;
  assert.equal(l.text, '검증1·검증2 판정 중');
  assert.deepEqual(l.calls.map((c) => [c.role, c.elapsedMs]), [['rev1', 300_000], ['rev2', 5_000]]);
  assert.equal(l.elapsedMs, null, '묶인 줄 하나의 경과로 뭉뚱그리지 않는다');
  // L7 C2: 지금 칸은 호출마다 하나, 칸 머리에 그 호출의 경과
  const heads = [...R.nowBox(V.taskDetail(s, { now })).matchAll(/<div class="ch">([\s\S]*?)<\/div>/g)].map((m) => m[1].replace(/<button[\s\S]*<\/button>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  assert.deepEqual(heads, ['검증1 중 5:00 Opus 5.5', '검증2 중 0:05 sol']);
  // 검증1이 끝나면 검증2와 그 호출의 경과만
  const one = rewind(ready.st, { running: ['rev2'], drop: ['med'] });
  one.calls.find((c) => c.n === runningN(one, 'rev2')).startedAt = new Date(now - 5_000).toISOString();
  const [o] = V.headline(one, { now }).live;
  assert.deepEqual([o.text, o.elapsedMs, o.calls.map((c) => c.role)], ['검증2 판정 중', 5_000, ['rev2']]);
  assert.match(R.nowBox(V.taskDetail(one, { now })), /<span class="who">검증2 중<\/span><span class="el" data-f="c" data-ms="5000">0:05<\/span>/);
});

test('L3 F2: 검사 실패가 중재 전 review 조건의 대기·판정 갈림을 덮지 않는다 — 표와 상단 집계가 같은 판정, 검사 결과는 머리와 check 조건 줄에', () => {
  const failCheck = (st) => {
    const s = structuredClone(st);
    const c = s.calls.find((x) => x.n === s.rounds.at(-1).check);
    c.result = { ...c.result, exit: 1, pass: false };
    return s;
  };
  const shown = (st) => Object.fromEntries(V.conditionRows(st, null).map((r) => [r.id, r.shown]));
  // 사례 1: 검사 실패 + 검증 둘 다 아직 → 대기
  const waiting = failCheck(rewind(limit.st, { running: ['rev1', 'rev2'], drop: ['med'] }));
  assert.deepEqual(shown(waiting), { C1: 'wait', C2: 'wait', C3: 'wait', C4: 'unmet' });
  assert.deepEqual(V.tally(waiting), { met: 0, unmet: 1, split: 0, wait: 3, total: 4 });
  // 사례 2: 검사 실패 + 두 검증이 갈림(C2·C3) → 판정 갈림, 둘 다 충족(C1)이면 검사 실패로 미충족
  const split = failCheck(rewind(limit.st, { drop: ['med'] }));
  assert.deepEqual(shown(split), { C1: 'unmet', C2: 'split', C3: 'split', C4: 'unmet' });
  const d = V.taskDetail(split);
  assert.deepEqual(d.tally, { met: 0, unmet: 2, split: 2, wait: 0, total: 4 }, '상단 집계는 표와 같은 판정');
  assert.deepEqual(d.checkHead, { text: '검사 실패 (exit 1)', tone: 'bad' }, '원시 검사 결과는 표 머리에');
  assert.match(R.tallyLine(d), /미충족 2 · 판정 갈림 2/);
  assert.equal(V.shownStatus('review', { judges: { check: 'unmet', rev1: null, rev2: 'met' } }, false), 'wait');
  assert.equal(V.shownStatus('review', { judges: { check: 'unmet', rev1: 'met', rev2: 'unmet' } }, false), 'split');
  // 중재 뒤에는 확정 판정
  assert.equal(V.shownStatus('review', { status: 'unmet', judges: { check: 'unmet', rev1: 'met', rev2: 'unmet' } }, true), 'unmet');
});
