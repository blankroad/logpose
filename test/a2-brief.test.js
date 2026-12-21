// A2 완료 조건 1·2·5: 한 줄 요약(brief)이 스키마·형식 검사·가짜 에이전트를 지나 view의 {brief, full} 짝까지 온다. 예전 반환은 대체 문장.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as E from '../src/engine.js';
import { buildPrompt, schemaFor } from '../src/prompts.js';
import { load, save } from '../src/store.js';
import * as V from '../src/view.js';
import { allMet, finding, implOk, medNone, taskFile, validateResult } from './helpers.js';
import { rewind, richRounds, richTask, runScenario, withoutBrief } from './v2-fixture.js';

const ROLES = ['impl', 'fix', 'rev1', 'rev2', 'med'];
const rich = await runScenario(richRounds(), richTask);
const live = rewind(rich.st, { running: ['rev1'], drop: ['med'] });

test('1: 스키마 — brief가 구현·수정, 검증의 조건·지적, 중재와 그 판정·수정 항목에 필수', () => {
  for (const role of ['impl', 'fix']) assert.ok(schemaFor(role).required.includes('brief') && schemaFor(role).required.includes('summary'), role);
  for (const role of ['rev1', 'rev2']) {
    const p = schemaFor(role).properties;
    assert.ok(p.conditions.items.required.includes('brief'));
    assert.ok(p.findings.items.required.includes('brief'));
  }
  const m = schemaFor('med');
  assert.ok(m.required.includes('brief'));
  assert.ok(m.properties.decisions.items.required.includes('brief'));
  assert.ok(m.properties.fixes.items.required.includes('brief'));
});

test('1: 지시문 — 모든 역할에 brief 쓰는 법(한 줄, 60자 안팎, 파일 경로·코드 없이)', () => {
  const task = { ...taskFile('/r'), nonScope: [] };
  for (const role of ROLES) {
    const p = buildPrompt(role, { task, round: role === 'fix' ? 2 : 1, fixes: [], check: { exit: 0, pass: true, tail: '' }, work: { summary: '' }, reviews: { rev1: {}, rev2: {} } });
    assert.match(p, /brief/, role);
    assert.match(p, /한국어 한 줄, 60자 안팎, 파일 경로·코드 없이/, role);
  }
});

test('1: 형식 검사 — brief가 없으면 자리를 짚은 오류, 있으면 정규화한 값에 남는다', () => {
  const ctx = { task: taskFile('/x'), round: 1, reviewer: 1, findings: [{ id: 'R1-1-1' }] };
  const drop = ({ brief, ...rest }) => rest;
  const dec = { finding: 'R1-1-1', decision: 'fix', criterion: 'a', brief: '판정', reason: '이유' };
  const fx = { id: 'F1', findings: ['R1-1-1'], condition: 'C1', brief: '지시', instruction: '고쳐라' };
  const med = { ...medNone(), decisions: [dec], fixes: [fx] };
  const bad = (role, o, re) => {
    const r = validateResult(role, o, ctx);
    assert.equal(r.ok, false);
    assert.match(r.errors.join('\n'), re);
  };
  bad('impl', drop(implOk()), /^brief: 필수 필드가 없음$/m);
  bad('fix', drop(implOk()), /^brief: 필수/m);
  bad('rev1', { ...allMet(), conditions: allMet().conditions.map(drop) }, /conditions\[0\]\.brief: 필수/);
  bad('rev1', { ...allMet(), findings: [drop(finding('a', 'C1'))] }, /findings\[0\]\.brief: 필수/);
  bad('med', drop(med), /^brief: 필수/m);
  bad('med', { ...med, decisions: [drop(dec)] }, /decisions\[0\]\.brief: 필수/);
  bad('med', { ...med, fixes: [drop(fx)] }, /fixes\[0\]\.brief: 필수/);

  assert.equal(validateResult('impl', implOk('했다'), ctx).value.brief, '했다');
  const rv = validateResult('rev1', { ...allMet(), findings: [finding('a', 'C1', 'blocking', '지적')] }, ctx).value;
  assert.deepEqual([rv.conditions[0].brief, rv.findings[0].brief], ['ok', '지적']);
  const mv = validateResult('med', med, ctx).value;
  assert.deepEqual([mv.brief, mv.decisions[0].brief, mv.fixes[0].brief], ['차단 없음', '판정', '지시']);
  // 길이는 거부하지 않는다
  assert.equal(validateResult('impl', { ...implOk(), brief: '가'.repeat(500) }, ctx).ok, true);
});

test('1: brief가 빠진 반환은 한 번 다시 부르고, 또 빠지면 BLOCKED(형식 오류)', async () => {
  const { brief, ...old } = implOk();
  const ok = { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } };
  let { st } = await runScenario({ ...ok, 'impl:1:1': { result: old, noBrief: true } });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const impls = st.calls.filter((c) => c.role === 'impl');
  assert.deepEqual(impls.map((c) => c.status), ['invalid', 'ok']);
  assert.match(impls[0].error, /brief: 필수 필드가 없음/);
  assert.equal(impls[1].result.brief, '구현');
  ({ st } = await runScenario({ ...ok, impl: { result: old, noBrief: true } }));
  assert.equal(st.blocked?.code, 'format');
});

test('2: pair — brief가 있으면 그대로(한 줄로), 없으면 원문 첫 줄을 60자에서 자른다', () => {
  const says = (full, brief, why) => assert.deepEqual(V.pair(null, full), { brief, full }, why);
  assert.deepEqual(V.pair('요약', '긴 원문'), { brief: '요약', full: '긴 원문' });
  assert.equal(V.pair(' 두 줄\n요약 ', 'x').brief, '두 줄 요약');
  assert.equal(V.pair('', '첫 줄.\n둘째 줄').brief, '첫 줄.', '빈 요약도 대체 문장');
  says('첫 문장이다. 둘째 문장이다.', '첫 문장이다. 둘째 문장이다.', '문장 끝은 판단하지 않는다');
  says('\n  \n  앞뒤 공백과\t탭  \r\n다음 줄', '앞뒤 공백과 탭', '빈 줄을 건너뛴 첫 줄, 공백 정리');
  // 수량·번호 목록·파일 이름은 그대로 (문장을 자르지 않으므로 경계 문제가 없다)
  says('실패한 시험 수: 1. 원인을 확인했다.', '실패한 시험 수: 1. 원인을 확인했다.');
  says('남은 확인 순서: 2. 로그를 확인한다. 3. 설정을 읽는다.', '남은 확인 순서: 2. 로그를 확인한다. 3. 설정을 읽는다.');
  says('확인 순서:\n1. 로그를 확인한다.\n2. 설정을 읽는다.', '확인 순서:', '첫 줄만');
  const long = V.pair(undefined, '가'.repeat(200));
  assert.equal([...long.brief].length, 60);
  assert.match(long.brief, /…$/);
  assert.equal(long.full.length, 200, '원문은 자르지 않음');
  assert.equal(V.pair(null, `${'가'.repeat(40)} ${'나'.repeat(40)}\n다음`).brief, `${'가'.repeat(40)} ${'나'.repeat(18)}…`);
  assert.deepEqual(V.pair(undefined, null), { brief: '', full: '' });
});

test('2: 조건 과정 — 항목마다 {brief, full}. 판정·지적·중재·수정 지시의 요약과 자르지 않은 원문', () => {
  const c3 = V.conditionRows(live, null).find((r) => r.id === 'C3');
  assert.ok(c3.story.every((x) => typeof x.brief === 'string' && typeof x.full === 'string' && !('text' in x)));
  const at = (re) => c3.story.find((x) => re.test(x.brief));
  const j = at(/^검증1: 미충족/);
  assert.equal(j.brief, '검증1: 미충족 — 풀린 뒤에도 이전 실패 횟수를 이어서 센다');
  assert.match(j.full, /^검증1: 미충족 — src\/auth\/lockout\.js:12 .*곧바로 다시 잠긴다\.$/);
  const f = at(/^검증1 지적 R1-1-2/);
  assert.equal(f.brief, '검증1 지적 R1-1-2 (차단): 잠금이 풀린 뒤 첫 실패에 바로 다시 잠긴다');
  assert.match(f.full, /조건은 "1회부터 다시 센다"이므로 어긋난다\.$/, '둘째 줄까지');
  assert.equal(at(/^중재: R1-1-2/).brief, '중재: R1-1-2 → 수정 (a) — 만료 뒤 1회부터 세야 한다는 조건을 어긴다');
  const x = at(/^수정 지시 F2/);
  assert.equal(x.brief, '수정 지시 F2: 만료된 기록을 지우고 1회부터 다시 센다');
  assert.match(x.full, /^수정 지시 F2: fail\(\)에서 기록이 WINDOW보다/);
  const w = at(/^구현/);
  assert.equal(w.brief, '구현 — 시험 1건');
  assert.equal(w.full, '구현 — 시험: 15분 뒤 해제 (test/lockout.test.js)');
});

test('2: 지적·남은 것·회차·지금 칸의 짝. 원문 문자열 필드(lp가 읽음)는 그대로', () => {
  const d = V.taskDetail(live);
  const f = d.findings.find((x) => x.id === 'R2-2-1');
  assert.equal(f.say.brief, '정확히 15분이 된 순간의 실패는 1회부터 세지 않는다');
  assert.equal(f.say.full, f.text);
  assert.equal(f.decision.say.brief, '잠금 판정과 세기가 경계에서 다르게 동작한다');
  assert.equal(f.decision.say.full, f.decision.reason);
  assert.equal(f.fix.say.brief, '만료 비교를 잠금 판정과 같게 맞춘다');
  assert.equal(f.fix.say.full, f.fix.instruction);
  assert.equal(f.followUp.evidence.rev1, null, '아직 안 온 판정');
  // 재검증 근거는 그 검증의 수정 재확인(rechecks): 'F1 고쳐짐 — 근거'
  assert.equal(f.followUp.evidence.rev2.brief, 'F1 고쳐짐 — 시험 "정확히 15분"이 경계 시각의 실패를 1회로 센다');
  assert.equal(f.now, 'resolved');

  const [l] = d.remaining.toReady.openFixes;
  assert.deepEqual([l.id, l.say, l.fix.say], ['R2-2-1', f.say, f.fix.say]);
  assert.equal(l.text, f.text);
  assert.deepEqual(d.remaining.outside.map((x) => [x.id, x.say.brief]), [['R1-1-1', '잠금 한도와 시간이 상수로만 있어 설정으로 바꿀 수 없다']]);

  const r2 = d.rounds[1];
  assert.deepEqual(r2.aimed.fixes.map((x) => x.say.brief), ['로그인 성공 때 실패 기록을 지운다', '만료된 기록을 지우고 1회부터 다시 센다']);
  assert.ok(r2.aimed.fixes.every((x) => x.say.full === x.instruction));
  assert.equal(r2.work.brief, '성공 때 초기화와 만료 뒤 다시 세기를 더했다');
  assert.match(r2.work.full, /^succeed\(\)를 더해/);
  assert.equal(r2.med.brief, '만료 경계 비교 한 건만 더 고친다');
  assert.equal(d.rounds[2].med, null);
  assert.deepEqual(d.headline.waits, [{ brief: '검증1이 C1·C2·C3 판정 반환 대기', full: '검증1이 C1·C2·C3 판정 반환 대기' }]);

  const reason = `claude 비정상 종료 (exit 1): ${'오류 '.repeat(200)}끝`;
  const b = V.headline({ ...live, status: 'BLOCKED', blocked: { code: 'agent', label: '에이전트 진행 불가', reason } });
  assert.equal(b.waits.length, 1);
  assert.match(b.waits[0].brief, /^막힘: 에이전트 진행 불가 — claude 비정상 종료/);
  assert.ok(b.waits[0].brief.length < 100);
  assert.ok(b.waits[0].full.endsWith('끝'));
});

test('4: 호출 요약(digest) — 역할별 짝, 상세 목록에는 넣지 않는다', () => {
  const of = (role, round) => V.callSummary(rich.st, rich.st.calls.find((c) => c.role === role && c.round === round));
  const w = of('impl', 1).digest;
  assert.equal(w.say.brief, '실패 횟수 기록과 잠금 판정을 더하고 시험을 썼다');
  assert.deepEqual(w.files, ['src/auth/lockout.js', 'test/lockout.test.js']);
  assert.deepEqual(w.tests.map((t) => t.condition), ['C1', 'C3']);
  const r = of('rev1', 1).digest;
  assert.deepEqual(r.conditions.map((c) => [c.id, c.status, c.say.brief])[2], ['C3', 'unmet', '풀린 뒤에도 이전 실패 횟수를 이어서 센다']);
  assert.deepEqual(r.findings.map((f) => f.id), ['R1-1-1', 'R1-1-2']);
  assert.equal(r.findings[1].say.brief, '잠금이 풀린 뒤 첫 실패에 바로 다시 잠긴다');
  const m = of('med', 1).digest;
  assert.equal(m.say.brief, '횟수 초기화 두 건을 고치고 설정화 제안은 기록만 한다');
  assert.deepEqual(m.decisions.map((x) => [x.finding, x.label]), [['R1-1-1', '기록'], ['R1-1-2', '수정 (a)'], ['R2-1-1', '수정 (a)']]);
  assert.deepEqual(m.fixes.map((x) => [x.id, x.condition, x.say.brief])[0], ['F1', 'C2', '로그인 성공 때 실패 기록을 지운다']);
  assert.equal(of('check', 1).digest, null);
  assert.ok(V.taskDetail(rich.st).calls.every((c) => !('digest' in c)));
});

test('1·5: 저장된 예전 반환(brief 없음) — 다시 검사하지 않고 원문 첫 줄로 대신한다', async () => {
  const d = V.taskDetail(withoutBrief(live));
  const f = d.findings.find((x) => x.id === 'R1-1-2');
  const clip = (s) => assert.ok([...s].length <= 60 && s.endsWith('…'), s);
  assert.ok(f.say.brief.startsWith('만료된 기록을 지우지 않고 count에 이어서 더한다. 15분이'), f.say.brief);
  clip(f.say.brief);
  assert.equal(f.say.full, f.text);
  assert.ok(d.rounds[1].aimed.fixes[1].say.brief.startsWith('fail()에서 기록이 WINDOW보다 오래됐으면 지우고 새로 센다.'));
  assert.ok([...d.rounds[0].work.brief].length <= 60);
  const old = withoutBrief(rich.st);
  assert.equal(V.callSummary(old, old.calls.find((c) => c.role === 'med')).digest.fixes.length, 2);
  const j = d.conditions.find((c) => c.id === 'C1').story.find((x) => x.role === 'rev1');
  assert.match(j.brief, /^검증1: 충족 — src\/auth\/lockout\.js:8 locked\(\)가 true이면/);

  // 예전 반환이 채택된 채 막힌 작업을 이어 돌려도 그 반환은 그대로 쓴다
  const s = await runScenario(richRounds(), richTask);
  const cut = { ...withoutBrief(rewind(s.st, { drop: ['med'] })), status: 'BLOCKED', blocked: { code: 'restart', label: '재시작으로 끊김', reason: 'x' }, runner: null };
  save(s.dataDir, cut);
  const st = await E.retryTask(s.id, { dataDir: s.dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const back = load(s.dataDir, s.id);
  assert.equal(back.calls.filter((c) => c.role === 'rev1').length, 3, '검증을 다시 부르지 않음');
  assert.equal('brief' in back.calls[0].result, false);
  assert.equal(back.calls.at(-1).result.brief, '남은 지적이 없어 통합할 수 있다');
  assert.ok(fs.existsSync(s.dataDir));
});
