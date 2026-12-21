// L5: 실제 환경 마무리 — 린트 기록 속도(C1), 수정 재확인 형식(C2), 라이브 빈틈(C3), 가져온 작업의 상태(C4). C5는 create.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as D from '../src/derive.js';
import * as E from '../src/engine.js';
import { activityClock, commandHead, eventLines, relPath, toLines } from '../src/events.js';
import * as G from '../src/git.js';
import { buildPrompt, validateResult } from '../src/prompts.js';
import { startServer } from '../src/server.js';
import { callPath, load, save } from '../src/store.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { allMet, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const visible = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ');

/** dir 아래에 파일 n개 (폴더 100개에 나눠) */
function manyFiles(dir, n) {
  for (let i = 0; i < n; i++) {
    const d = path.join(dir, `d${i % 100}`);
    if (i < 100) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `f${i}.c`), `int v${i};\n`);
  }
}

/**
 * fn이 도는 동안 이 프로세스가 marker를 경로에 담은 파일을 여는지(내용 읽기) 지켜본다. → 연 경로 목록
 * fs의 여는·읽는 함수(동기·콜백·promise·스트림)를 잠시 감싼다
 */
async function watchReads(marker, fn) {
  const opened = [];
  const saved = [];
  const wrap = (obj, name) => {
    const orig = obj[name];
    saved.push([obj, name, orig]);
    obj[name] = function (p, ...rest) {
      if (String(p?.path ?? p).includes(marker)) opened.push(`${name} ${p}`);
      return orig.call(this, p, ...rest);
    };
  };
  for (const n of ['openSync', 'readFileSync', 'createReadStream', 'open', 'readFile']) wrap(fs, n);
  for (const n of ['open', 'readFile']) wrap(fs.promises, n);
  try {
    await fn();
  } finally {
    for (const [obj, name, orig] of saved) obj[name] = orig;
  }
  return opened;
}

// ───────────── C1: 작업 트리 기록은 메타데이터만, 비동기 ─────────────
test('C1: 무시된 폴더에 파일 2만 개 — 기록(callMark·inventoryChanges)은 파일 내용을 읽지 않고, 그동안 서버가 응답한다. 크기·수정 시각이 바뀐 기존 파일은 M', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  manyFiles(path.join(repo, 'ignored', 'sdk'), 20000);
  fs.chmodSync(path.join(repo, 'ignored', 'sdk', 'd5', 'f5.c'), 0o000); // 읽으면 실패하는 파일도 기록할 수 있다
  t.after(() => fs.chmodSync(path.join(repo, 'ignored', 'sdk', 'd5', 'f5.c'), 0o644));
  const srv = await startServer({ dataDir: path.join(root, 'data'), port: 0 });
  t.after(() => srv.close());
  await fetch(`${srv.url}/api/tasks`); // 첫 연결 준비

  let mark;
  let served = null;
  const reads = await watchReads(path.join('ignored', 'sdk'), async () => {
    let done = false;
    const p = G.callMark(repo).then((m) => {
      done = true;
      return m;
    });
    assert.equal(done, false);
    // 기록이 도는 동안 현황판·lp status가 부르는 API가 응답한다
    const r = await fetch(`${srv.url}/api/tasks`);
    served = { status: r.status, beforeDone: !done };
    mark = await p;
  });
  assert.deepEqual(reads, [], '파일 내용을 읽지 않음');
  assert.deepEqual(served, { status: 200, beforeDone: true }, '기록이 끝나기 전에 서버가 응답');
  assert.ok(mark.paths.has('ignored/sdk/d5/f5.c') && mark.paths.has('ignored/sdk/d99/f19999.c'));
  assert.equal(mark.inv.size, 20000 + 100 + 2 + 2, '파일 2만·폴더 100·ignored·sdk·README·.gitignore');
  assert.match(mark.inv.get('ignored/sdk/d0/f0.c'), /^f:\d+:\d+:/, '종류·크기·수정 시각(ns)·권한');

  // 변경 검사도 내용을 읽지 않는다: 같은 내용으로 수정 시각만, 크기만, 지움, 새 파일
  const p = (rel) => path.join(repo, 'ignored', 'sdk', rel);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(p('d1/f1.c'), later, later);
  fs.appendFileSync(p('d2/f2.c'), 'x');
  fs.rmSync(p('d3/f3.c'));
  fs.writeFileSync(p('d4/new.c'), 'n');
  let changes;
  const reads2 = await watchReads(path.join('ignored', 'sdk'), async () => {
    changes = await G.inventoryChanges(repo, mark.inv);
  });
  assert.deepEqual(reads2, []);
  assert.deepEqual(changes.map((c) => `${c.status} ${c.path}`), ['M ignored/sdk/d1/f1.c', 'M ignored/sdk/d2/f2.c', 'D ignored/sdk/d3/f3.c']);
});

test('C1: 무시된 폴더에 파일 2만 개가 있는 격리 사본 — 린트가 기존 파일의 수정 시각만 바꿔도(내용 그대로) BLOCKED(lint), 엔진은 그 파일들을 읽지 않는다', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  fs.writeFileSync(path.join(repo, 'lint-out.txt'), 'src/a.c:3: 기존 위반\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'lint');
  const env = setupFake(root, { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  const dataDir = env.LOGPOSE_DATA;
  // 결과 쪽(격리 사본)에서만: 무시된 SDK 파일 하나의 수정 시각을 바꾸고 출력은 그대로
  const lint = `case "$PWD" in *.lint-start) ;; *) touch -m -t 203001010000 ignored/sdk/d7/f7.c;; esac; cat lint-out.txt`;
  const { id, state } = E.createTask(taskFile(repo, { lint }), { dataDir });
  manyFiles(path.join(state.workspace, 'ignored', 'sdk'), 20000);
  let st;
  const reads = await watchReads(path.join('ignored', 'sdk'), async () => {
    st = await E.runTask(id, { dataDir });
  });
  assert.deepEqual(reads, []);
  assert.equal(st.status, 'BLOCKED', JSON.stringify(st.blocked));
  assert.equal(st.blocked.code, 'lint');
  assert.equal(st.blocked.role, 'lint');
  assert.match(st.blocked.reason, /^린트 명령이 호출 전부터 있던 파일을 바꾸거나 지움: M ignored\/sdk\/d7\/f7\.c \(/);
  assert.equal(fs.readFileSync(path.join(st.workspace, 'ignored', 'sdk', 'd7', 'f7.c'), 'utf8'), 'int v7;\n', '내용은 그대로');
});

// ───────────── C2: 수정 재확인 형식 ─────────────
const T = taskFile('/x');
const prevFixes = [
  { id: 'F1', findings: ['R2-1-1'], condition: 'C2', brief: 'C2 고치기', instruction: 'c2.txt를 만든다' },
  { id: 'F2', findings: ['R1-1-1'], condition: null, brief: '로그 정리', instruction: '디버그 출력을 지운다' },
];
const rc = (fix, status = 'fixed') => ({ fix, status, evidence: `${fix} 근거` });

test('C2: 검증 반환의 rechecks — 지난 회차 수정 id마다 정확히 한 항목. 빠진 id·없는 id·중복은 형식 오류, 1회차는 빈 배열', () => {
  const v = (rechecks, ctx) => validateResult('rev1', { ...allMet(), rechecks }, { task: T, reviewer: 1, ...ctx });
  // 1회차
  assert.equal(v([], { round: 1, prevFixes: [] }).ok, true);
  assert.deepEqual(v([], { round: 1 }).value.rechecks, []);
  assert.match(v([rc('F1')], { round: 1, prevFixes: [] }).errors.join('\n'), /rechecks\[0\]\.fix: 지난 회차 수정 항목에 없는 id \("F1"\) — 재확인할 수정 항목이 없으니 빈 배열/);
  // 2회차
  const ctx = { round: 2, prevFixes };
  const ok = v([rc('F2', 'unknown'), rc('F1', 'unfixed')], ctx);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.rechecks, [{ fix: 'F2', status: 'unknown', evidence: 'F2 근거' }, { fix: 'F1', status: 'unfixed', evidence: 'F1 근거' }]);
  assert.match(v([rc('F1')], ctx).errors.join('\n'), /rechecks: 지난 회차 수정 F2의 재확인이 없음/);
  assert.match(v([rc('F1'), rc('F2'), rc('F3')], ctx).errors.join('\n'), /rechecks\[2\]\.fix: 지난 회차 수정 항목에 없는 id \("F3"\)/);
  assert.match(v([rc('F1'), rc('F2'), rc('F1', 'unfixed')], ctx).errors.join('\n'), /rechecks\[2\]\.fix: 중복 \(F1\)/);
  assert.match(v([{ ...rc('F1'), status: 'done' }, rc('F2')], ctx).errors.join('\n'), /rechecks\[0\]\.status: fixed \| unfixed \| unknown/);
  // 필드가 없으면 스키마 오류
  assert.match(validateResult('rev2', allMet(), { task: T, round: 1, reviewer: 2 }).errors.join('\n'), /^rechecks: 필수 필드가 없음$/m);
});

test('C2: 지시문 — 2회차부터 검증은 지난 회차 수정 항목(id·지시)을 보고 rechecks로 답한다, 1회차는 빈 배열', () => {
  const task = { ...T, nonScope: [] };
  const p2 = buildPrompt('rev2', { task, round: 2, prevFixes, check: { exit: 0, pass: true, tail: '' } });
  assert.match(p2, /## 지난 회차 수정 재확인 \(1회차 중재의 수정 항목 2건\)/);
  assert.match(p2, /"id": "F1"[\s\S]*"instruction": "c2\.txt를 만든다"/);
  assert.match(p2, /"id": "F2"[\s\S]*"instruction": "디버그 출력을 지운다"/);
  assert.match(p2, /정확히 한 항목/);
  assert.match(p2, /rechecks\(지난 회차 수정 id마다 정확히 한 항목 \{ fix, status: fixed \| unfixed \| unknown, evidence \}/);
  const p1 = buildPrompt('rev1', { task, round: 1, check: { exit: 0, pass: true, tail: '' } });
  assert.match(p1, /1회차라 재확인할 수정 항목이 없다: rechecks는 빈 배열/);
  assert.doesNotMatch(p1, /"instruction"/);
});

test('C2: 엔진 — 빠진 수정 id는 형식 오류로 돌려보내 다시 받고, 지적 상태는 rechecks로만 (unfixed가 하나라도 있으면 해결 안 됨)', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const rev2C2 = { ...allMet(), verdict: 'changes', conditions: [...allMet(['C1', 'C3']).conditions, { id: 'C2', status: 'unmet', brief: '없음', evidence: 'c2.txt 없음' }], findings: [finding('x', 'C2')] };
  const env = setupFake(root, {
    impl: { result: implOk() },
    'rev1:1': { result: allMet() },
    'rev2:1': { result: rev2C2 },
    'med:1': { result: { brief: '', decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', brief: '', reason: '' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', brief: 'C2', instruction: 'c2.txt를 만든다' }], summary: '' } },
    fix: { result: implOk('수정') },
    'rev1:2:1': { result: { ...allMet(), rechecks: [] } }, // F1을 빠뜨림 → 형식 오류
    'rev1:2:2': { result: { ...allMet(), rechecks: [{ fix: 'F1', status: 'fixed', evidence: 'c2.txt:1' }] } },
    'rev2:2': { result: { ...allMet(), rechecks: [{ fix: 'F1', status: 'unfixed', evidence: '빈 파일이라 여전히 재현' }] } },
    med: { result: medNone() },
  });
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo), { dataDir });
  const st = await E.runTask(id, { dataDir });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  const r1 = st.calls.filter((c) => c.round === 2 && c.role === 'rev1');
  assert.deepEqual(r1.map((c) => c.status), ['invalid', 'ok']);
  assert.match(r1[0].error, /rechecks: 지난 회차 수정 F1의 재확인이 없음/);
  const retry = fs.readFileSync(callPath(dataDir, id, r1[1].n, 'prompt.txt'), 'utf8');
  assert.match(retry, /## 직전 반환의 형식 오류\n[\s\S]*F1의 재확인이 없음/);
  assert.match(retry, /"id": "F1"/);
  // 한 검증이 fixed, 다른 검증이 unfixed → 해결 안 됨. 근거는 그 검증의 재확인
  const d = V.taskDetail(st);
  const f = d.findings.find((x) => x.id === 'R2-1-1');
  assert.equal(f.now, 'unresolved');
  assert.equal(f.followUp.evidence.rev1.brief, 'F1 고쳐짐 — c2.txt:1');
  assert.equal(f.followUp.evidence.rev2.brief, 'F1 고쳐지지 않음 — 빈 파일이라 여전히 재현');
  // 이 필드가 없는 이전 기록은 확인 대기
  const old = structuredClone(st);
  for (const c of old.calls) if (c.result?.rechecks) delete c.result.rechecks;
  assert.equal(D.findingLives(old).find((x) => x.id === 'R2-1-1').now, 'checking');
  // 판정 문장을 정규식으로 읽는 코드는 없다
  const src = fs.readFileSync(new URL('../src/derive.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /UNFIXED|FIXED|verdictAt|said\b|clauses/);
});

// ───────────── C3: 라이브 빈틈 ─────────────
test('C3(a): 셸 호출 로그 — 출력 마지막 2줄(사본 경로는 상대 경로, JSON 모양 줄도 원문)과 그 줄을 처음 본 시각', () => {
  const ws = path.join(tmpdir(), 'work', 'T-0001');
  const f = path.join(path.dirname(ws), 'lint.log');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(f, `Checking ${ws}/src/a.c ...\n`);
  const clock = activityClock();
  let r = clock.read('k', f, 1000, { root: ws, shell: true });
  assert.deepEqual(r.activity.steps, [{ text: 'Checking src/a.c ...', tone: 'none' }]);
  assert.equal(r.activity.lastAt, new Date(1000).toISOString());
  fs.appendFileSync(f, `${ws}/src/a.c:3:1: style: 기존 [misra-c2012-8.4]\n{"not":"an event"}\n`);
  r = clock.read('k', f, 3000, { root: ws, shell: true });
  assert.deepEqual(r.activity.steps.map((x) => x.text), ['src/a.c:3:1: style: 기존 [misra-c2012-8.4]', '{"not":"an event"}']);
  assert.equal(r.activity.lastAt, new Date(3000).toISOString());
  assert.equal(clock.read('k', f, 9000, { root: ws, shell: true }).activity.lastAt, new Date(3000).toISOString(), '새 줄이 없으면 그대로');
});

test('C3(a)(F1): 셸 호출 로그 — 캐리지 리턴도 줄 경계(CRLF는 한 경계), 개행 없이 캐리지 리턴으로 갱신 중인 진행률도 끝나기 전에 최신 줄과 그 갱신 시각', () => {
  const ws = path.join(tmpdir(), 'work', 'T-0001');
  fs.mkdirSync(ws, { recursive: true });
  const f = path.join(path.dirname(ws), 'check.log');
  const clock = activityClock();
  const read = (now) => clock.read('k', f, now, { root: ws, shell: true }).activity;
  // 진행률 뒤에 캐리지 리턴 (끝난 줄)
  fs.writeFileSync(f, `Checking ${ws}/src/a.c\r\n10% done\r`);
  let a = read(1000);
  assert.deepEqual(a.steps.map((x) => x.text), ['Checking src/a.c', '10% done']);
  assert.equal(a.lastAt, new Date(1000).toISOString());
  fs.appendFileSync(f, '20% done\r');
  a = read(2000);
  assert.deepEqual(a.steps.map((x) => x.text), ['10% done', '20% done']);
  assert.equal(a.lastAt, new Date(2000).toISOString());
  // 진행률 앞에 캐리지 리턴 (갱신 중인 줄은 다음 캐리지 리턴까지 끝나지 않는다)
  fs.appendFileSync(f, `\r30% ${ws}/src/b.c`);
  a = read(3000);
  assert.deepEqual(a.steps.map((x) => x.text), ['20% done', '30% src/b.c']);
  assert.equal(a.lastAt, new Date(3000).toISOString());
  assert.equal(read(4000).lastAt, new Date(3000).toISOString(), '새 출력이 없으면 그대로');
  fs.appendFileSync(f, '\r40% done');
  a = read(5000);
  assert.deepEqual(a.steps.map((x) => x.text), ['30% src/b.c', '40% done']);
  assert.equal(a.lastAt, new Date(5000).toISOString());
  // 조각 경계에 걸친 CRLF는 한 경계(빈 줄이 생기지 않는다)
  fs.appendFileSync(f, '\rdone\r');
  a = read(6000);
  assert.deepEqual(a.steps.map((x) => x.text), ['40% done', 'done']);
  fs.appendFileSync(f, '\n');
  a = read(7000);
  assert.deepEqual(a.steps.map((x) => x.text), ['40% done', 'done']);
  assert.equal(a.lastAt, new Date(6000).toISOString(), '새 보이는 출력이 없으면 그대로');
});

test('C3(a)(F1 2차): 셸 호출 로그 — 일반 개행 뒤에 온 미완성 진행률도 개행을 기다리지 않고 최신 줄·활동 시각으로, 같은 바이트 재조회·뒤늦은 개행에 시각·줄이 겹치지 않는다', () => {
  const ws = path.join(tmpdir(), 'work', 'T-0001');
  fs.mkdirSync(ws, { recursive: true });
  const f = path.join(path.dirname(ws), 'lint.log');
  const clock = activityClock();
  const read = (now) => clock.read('k', f, now, { root: ws, shell: true }).activity;
  const texts = (a) => a.steps.map((x) => x.text);
  // 일반 개행 뒤 미완성 진행률 (cppcheck의 '1/20 files checked 5% done' 모양)
  fs.writeFileSync(f, `Checking ${ws}/src/a.c ...\n1/20 files checked 5%`);
  let a = read(1000);
  assert.deepEqual(texts(a), ['Checking src/a.c ...', '1/20 files checked 5%']);
  assert.equal(a.lastAt, new Date(1000).toISOString());
  // 같은 바이트를 다시 조회해도 시각은 그대로
  a = read(2000);
  assert.deepEqual(texts(a), ['Checking src/a.c ...', '1/20 files checked 5%']);
  assert.equal(a.lastAt, new Date(1000).toISOString());
  // 같은 줄에 이어 쓴 출력: 새 출력이므로 갱신
  fs.appendFileSync(f, ` ${ws}/src/b.c`);
  a = read(3000);
  assert.deepEqual(texts(a), ['Checking src/a.c ...', '1/20 files checked 5% src/b.c']);
  assert.equal(a.lastAt, new Date(3000).toISOString());
  // 뒤늦게 개행만 온다: 같은 줄이 두 번 보이지 않고 시각도 그대로
  fs.appendFileSync(f, '\n');
  a = read(4000);
  assert.deepEqual(texts(a), ['Checking src/a.c ...', '1/20 files checked 5% src/b.c']);
  assert.equal(a.lastAt, new Date(3000).toISOString());
  // 개행 뒤 미완성 줄이 캐리지 리턴으로 갱신된다
  fs.appendFileSync(f, '2/20 files checked 10%');
  a = read(5000);
  assert.deepEqual(texts(a), ['1/20 files checked 5% src/b.c', '2/20 files checked 10%']);
  assert.equal(a.lastAt, new Date(5000).toISOString());
  fs.appendFileSync(f, '\r3/20 files checked 15%');
  a = read(6000);
  assert.deepEqual(texts(a), ['2/20 files checked 10%', '3/20 files checked 15%']);
  assert.equal(a.lastAt, new Date(6000).toISOString());
  assert.equal(read(7000).lastAt, new Date(6000).toISOString(), '같은 바이트 재조회');
  // CRLF로 끝나도 같은 줄 하나
  fs.appendFileSync(f, '\r\n');
  a = read(8000);
  assert.deepEqual(texts(a), ['2/20 files checked 10%', '3/20 files checked 15%']);
  assert.equal(a.lastAt, new Date(6000).toISOString());
});

test('C3(a)(F1): 서버 — 검사 명령이 일반 개행 뒤 미완성 진행률을 쓰고, 개행 없이 캐리지 리턴으로 다음 진행률을 쓰고 기다리는 동안 최신 진행률과 마지막 활동이 보인다', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  const srv = await startServer({ dataDir: env.LOGPOSE_DATA, port: 0 });
  t.after(() => srv.close());
  const check = `echo "start $PWD"; printf 'checking %s 10%%' "$PWD/src"; sleep 2; printf '\\rchecking %s 20%%' "$PWD/src"; sleep 30`;
  const post = await fetch(`${srv.url}/api/tasks`, { method: 'POST', headers: { 'x-todo-client': '1', 'content-type': 'application/json' }, body: JSON.stringify(taskFile(repo, { check })) });
  const { id } = await post.json();
  const get = async () => (await fetch(`${srv.url}/api/tasks/${id}`)).json();
  let detail = await get();
  const end = Date.now() + 30000;
  const steps = (d) => d.headline?.live?.[0]?.calls?.[0]?.activity?.steps ?? [];
  // 일반 개행 뒤 미완성 진행률: 개행을 기다리지 않고 보인다
  while (!(detail.running?.[0] === 'check' && steps(detail).some((x) => x.text.includes('10%')))) {
    assert.ok(Date.now() < end, JSON.stringify(detail.headline?.live));
    await new Promise((r) => setTimeout(r, 50));
    detail = await get();
  }
  if (!steps(detail).some((x) => x.text.includes('20%'))) assert.deepEqual(steps(detail).map((x) => x.text), ['start .', 'checking src 10%']);
  while (!(detail.running?.[0] === 'check' && steps(detail).some((x) => x.text.includes('20%')))) {
    assert.ok(Date.now() < end, JSON.stringify(detail.headline?.live));
    await new Promise((r) => setTimeout(r, 50));
    detail = await get();
  }
  const a = detail.headline.live[0].calls[0].activity;
  assert.equal(a.shell, true);
  assert.deepEqual(a.steps.map((x) => x.text), ['checking src 10%', 'checking src 20%'], '사본 경로는 상대 경로');
  assert.ok(a.idleMs >= 0 && a.idleMs < 10000, String(a.idleMs));
  const html = visible(R.nowBox(detail));
  assert.match(html, /checking src 20% 마지막 활동/);
  const ab = await fetch(`${srv.url}/api/tasks/${id}/abort`, { method: 'POST', headers: { 'x-todo-client': '1' }, body: '{}' });
  assert.equal((await ab.json()).status, 'ABORTED');
});

test('C3(a): 서버 — 시작 상태 린트가 도는 동안 상태 상자에 그 호출 출력의 마지막 2줄(시작 상태 사본 경로는 상대)과 마지막 활동', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  const srv = await startServer({ dataDir: env.LOGPOSE_DATA, port: 0 });
  t.after(() => srv.close());
  const lint = 'echo "Checking $PWD/src/a.c ..."; echo "$PWD/src/a.c:3: misra-c2012-8.4 기존"; echo "$PWD/src/b.c:9: misra-c2012-10.4 새"; sleep 30';
  const post = await fetch(`${srv.url}/api/tasks`, { method: 'POST', headers: { 'x-todo-client': '1', 'content-type': 'application/json' }, body: JSON.stringify(taskFile(repo, { lint })) });
  const { id } = await post.json();
  const get = async () => (await fetch(`${srv.url}/api/tasks/${id}`)).json();
  // 시작 상태 린트가 세 줄을 다 찍을 때까지 (서버가 그동안 응답한다)
  let detail = await get();
  const end = Date.now() + 30000;
  while (!(detail.running?.[0] === 'lintStart' && detail.headline.live[0]?.calls[0]?.activity?.steps?.some((x) => x.text.includes('b.c')))) {
    assert.ok(Date.now() < end, JSON.stringify(detail.headline?.live));
    await new Promise((r) => setTimeout(r, 50));
    detail = await get();
  }
  const [line] = detail.headline.live;
  assert.equal(line.text, '시작 상태 린트 실행 중');
  const a = line.calls[0].activity;
  assert.deepEqual(a.steps.map((x) => x.text), ['src/a.c:3: misra-c2012-8.4 기존', 'src/b.c:9: misra-c2012-10.4 새']);
  assert.equal(a.shell, true);
  assert.ok(a.idleMs >= 0 && a.idleMs < 10000);
  const html = visible(R.nowBox(detail));
  assert.match(html, /린트\(시작 상태\) · src\/b\.c:9: misra-c2012-10\.4 새 마지막 활동/);
  assert.doesNotMatch(html, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const ab = await fetch(`${srv.url}/api/tasks/${id}/abort`, { method: 'POST', headers: { 'x-todo-client': '1' }, body: '{}' });
  assert.equal((await ab.json()).status, 'ABORTED');
});

test('C3(a)(F2): 사본 경로 — 설정 경로와 물리 경로를 완전한 경로 접두사로만, 겹치면 더 긴 경로를 먼저 적용해 저장소 상대 경로로', () => {
  const link = '/home/u/data/work/T-0001';
  const real = '/mnt/disk/logpose/data/work/T-0001';
  assert.equal(relPath(`${real}/src/a.c:3: x ${link}/src/b.c ${real}`, [link, real]), 'src/a.c:3: x src/b.c .');
  // 이웃 사본(T-00012)·다른 경로 안에 든 같은 글자는 사본이 아니다
  assert.equal(relPath(`${link}2/src/a.c /x${link}/a.c ${link}.lint-start/a.c`, [link, real]), `${link}2/src/a.c /x${link}/a.c ${link}.lint-start/a.c`);
  // 한 경로가 다른 경로의 접두사: 더 긴 것이 먼저 (T-0001/sub가 '.'과 'sub/'로 쪼개지지 않는다)
  assert.equal(relPath('/w/T-0001/sub/src/a.c /w/T-0001/x', ['/w/T-0001', '/w/T-0001/sub']), 'src/a.c x');
  // macOS /private 접두사, 따옴표·콜론·등호 뒤 경로
  assert.equal(relPath('"/private/var/w/T-1/a.c" file=/var/w/T-1/b.c:/var/w/T-1', '/private/var/w/T-1'), '"a.c" file=b.c:.');
  // 물리 경로가 없으면 설정 경로만
  assert.equal(relPath(`${link}/a.c ${real}/a.c`, [link]), `a.c ${real}/a.c`);
});

test('C3(a)(F2): 서버 — 심볼릭 링크 아래 둔 사본에서 검사가 물리 경로를 찍어도 저장소 상대 경로로 보인다', async (t) => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, { impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  // 데이터 폴더를 심볼릭 링크로: 사본 설정 경로는 링크 아래, 셸의 pwd -P는 물리 경로
  const realData = path.join(root, 'disk', 'data');
  fs.mkdirSync(realData, { recursive: true });
  const linkData = path.join(root, 'link-data');
  fs.symlinkSync(realData, linkData, 'dir');
  const srv = await startServer({ dataDir: linkData, port: 0 });
  t.after(() => srv.close());
  const check = 'echo "logical $PWD/src/a.c"; echo "physical $(pwd -P)/src/b.c: $(pwd -P)"; sleep 30';
  const post = await fetch(`${srv.url}/api/tasks`, { method: 'POST', headers: { 'x-todo-client': '1', 'content-type': 'application/json' }, body: JSON.stringify(taskFile(repo, { check })) });
  const { id } = await post.json();
  const get = async () => (await fetch(`${srv.url}/api/tasks/${id}`)).json();
  let detail = await get();
  assert.ok(detail.workspace.startsWith(linkData), detail.workspace);
  const end = Date.now() + 30000;
  const steps = (d) => d.headline?.live?.[0]?.calls?.[0]?.activity?.steps ?? [];
  while (!(detail.running?.[0] === 'check' && steps(detail).some((x) => x.text.startsWith('physical')))) {
    assert.ok(Date.now() < end, JSON.stringify(detail.headline?.live));
    await new Promise((r) => setTimeout(r, 50));
    detail = await get();
  }
  assert.deepEqual(steps(detail).map((x) => x.text), ['logical src/a.c', 'physical src/b.c: .']);
  assert.doesNotMatch(visible(R.nowBox(detail)), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const ab = await fetch(`${srv.url}/api/tasks/${id}/abort`, { method: 'POST', headers: { 'x-todo-client': '1' }, body: '{}' });
  assert.equal((await ab.json()).status, 'ABORTED');
});

test('C3(b): 길어서 잘라 읽은 이벤트(codex 명령·claude 도구 결과·알 수 없는 모양)도 원래 이벤트의 시각을 쓴다', () => {
  const f = path.join(tmpdir(), 'big.log');
  const big = 'x'.repeat(3 * 1024 * 1024);
  const evs = [
    { type: 'item.started', timestamp: '2026-12-21T01:00:01.000Z', item: { id: 'c1', type: 'command_execution', command: 'make all', aggregated_output: big, status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'make all', aggregated_output: big, exit_code: 0, status: 'completed' }, timestamp: '2026-12-21T01:00:05.000Z' },
  ];
  fs.writeFileSync(f, `${evs.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const a = activityClock().read('k', f, Date.parse('2026-12-21T02:00:00.000Z')).activity;
  assert.deepEqual(a.steps.map((x) => x.text), ['make all 끝 · 종료 코드 0']);
  assert.equal(a.lastAt, '2026-12-21T01:00:05.000Z', '처음 본 시각이 아니라 이벤트 시각');
  // claude 도구 결과(written_at·time 필드도 같다)
  const g = path.join(tmpdir(), 'big2.log');
  const use = { type: 'assistant', timestamp: '2026-12-21T01:00:10.000Z', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat big' } }] } };
  const res = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: big }] }, time: '2026-12-21T01:00:20.000Z' };
  fs.writeFileSync(g, `${JSON.stringify(use)}\n${JSON.stringify(res)}\n`);
  assert.equal(activityClock().read('k', g, Date.parse('2026-12-21T02:00:00.000Z')).activity.lastAt, '2026-12-21T01:00:20.000Z');
  // 활동이 아닌 긴 이벤트도 시각을 잃지 않는다 (줄로 바꾼 결과)
  const lines = toLines(JSON.stringify({ type: 'rate_limit_event', written_at: '2026-12-21T01:00:30.000Z', pad: 'y'.repeat(10) }));
  assert.equal(lines[0].t, '2026-12-21T01:00:30.000Z');
});

test('C3(b)(F2): 긴 이벤트의 최상위 시각이 잘려 나가는 가운데에 있어도, 꼬리에 다른 중첩 시각이 있어도 원래 이벤트의 최상위 시각을 쓴다', () => {
  const at = Date.parse('2026-12-21T02:00:00.000Z');
  // 문자열 안의 따옴표·이스케이프·괄호·가짜 시각 키는 구조가 아니다
  const noise = `a\\"},"timestamp":"1999-01-01T00:00:00.000Z",{[\\\\`;
  const big = (n) => `${noise}${'x'.repeat(n)}${noise}`;
  // 1) 최상위 timestamp가 머리(256KiB)·꼬리(64KiB) 밖 가운데. 머리에 있는 written_at보다 timestamp가 우선(일반 경로와 같은 규칙)
  const mid = {
    type: 'item.completed',
    written_at: '2026-12-21T01:00:00.000Z',
    item: { id: 'c1', type: 'command_execution', command: 'make all', aggregated_output: big(1024 * 1024), status: 'completed' },
    timestamp: '2026-12-21T01:00:07.000Z',
    pad: big(1024 * 1024),
  };
  const midLine = JSON.stringify(mid);
  assert.equal(toLines(midLine)[0].t, '2026-12-21T01:00:07.000Z', '일반 경로의 시각');
  const f = path.join(tmpdir(), 'mid.log');
  // 읽기 조각 경계가 시각 키·이스케이프 한가운데에 오게 나눠 쓴다
  const cutKey = midLine.indexOf('"timestamp":"2026-12-21T01:00:07') + 5;
  const cutEsc = midLine.indexOf('\\\\') + 1;
  const pieces = [midLine.slice(0, cutEsc), midLine.slice(cutEsc, cutKey), `${midLine.slice(cutKey)}\n`];
  const clock = activityClock();
  fs.writeFileSync(f, '');
  for (const p of pieces) {
    fs.appendFileSync(f, p);
    clock.read('k', f, at);
  }
  const a = clock.read('k', f, at).activity;
  assert.deepEqual(a.steps.map((x) => x.text), ['make all 끝']);
  assert.equal(a.lastAt, '2026-12-21T01:00:07.000Z');
  // 2) 최상위 시각은 머리에, 꼬리에는 다른 중첩 시각 → 최상위 것
  const nested = {
    type: 'user',
    timestamp: '2026-12-21T01:00:20.000Z',
    message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: big(2 * 1024 * 1024) }], timestamp: '2026-12-21T01:59:59.000Z', meta: { time: '2026-12-21T01:59:58.000Z' } },
  };
  const use = { type: 'assistant', timestamp: '2026-12-21T01:00:10.000Z', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cat big' } }] } };
  assert.equal(toLines(JSON.stringify(nested))[0].t, '2026-12-21T01:00:20.000Z', '일반 경로의 시각');
  const g = path.join(tmpdir(), 'nested.log');
  fs.writeFileSync(g, `${JSON.stringify(use)}\n${JSON.stringify(nested)}\n`);
  assert.equal(activityClock().read('k', g, at).activity.lastAt, '2026-12-21T01:00:20.000Z');
  // 3) 최상위 시각이 문자열이 아니면(일반 경로처럼) 다음 필드, 어디에도 없으면 처음 본 시각
  const numTs = { type: 'user', timestamp: 5, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: big(2 * 1024 * 1024) }], timestamp: '2026-12-21T01:59:59.000Z' }, time: '2026-12-21T01:00:30.000Z' };
  const h = path.join(tmpdir(), 'num.log');
  fs.writeFileSync(h, `${JSON.stringify(use)}\n${JSON.stringify(numTs)}\n`);
  assert.equal(activityClock().read('k', h, at).activity.lastAt, '2026-12-21T01:00:30.000Z');
  delete numTs.time;
  fs.writeFileSync(h, `${JSON.stringify(use)}\n${JSON.stringify(numTs)}\n`);
  assert.equal(activityClock().read('k', h, at).activity.lastAt, new Date(at).toISOString());
});

test('C3(c): 명령 요약 — here-string 인자가 접두사와 인용 문자열을 이어 붙인 한 셸 단어여도 그 단어 전체를 <<< …로 가린다', () => {
  assert.equal(commandHead('cat <<< foo"bar baz" | wc -l'), 'cat <<< … | wc -l');
  assert.equal(commandHead("python3 - <<< pre'import os; print(1)'post && echo ok"), 'python3 - <<< … && echo ok');
  assert.equal(commandHead('node <<< "$(cat a.js)"" tail"; echo done'), 'node <<< …; echo done');
  assert.equal(commandHead("cmd <<< $'a\\nb c'x y"), 'cmd <<< … y');
  assert.equal(commandHead('cmd <<<"단어 하나"'), 'cmd <<< …');
  assert.equal(commandHead('cmd <<< "닫히지 않은 인용 끝까지'), 'cmd <<< …');
  assert.equal(commandHead('grep x <<< plain rest'), 'grep x <<< … rest');
});

test('C3(c)(F3): here-string 인자 안 명령 치환의 공백·따옴표는 단어 끝이 아니다 — 접두사부터 치환 뒤 접미사까지 가리고 뒤 파이프·명령은 남긴다', () => {
  // 검증 2의 재현 모양: 접두사 + 인용 안 명령 치환(공백·따옴표 포함) + 접미사
  assert.equal(commandHead(`cat <<< pre"$(printf '%s %s' "a b" c)"post | wc -c`), 'cat <<< … | wc -c');
  assert.equal(commandHead('cat <<< pre$(echo "a b" c)post | wc -c'), 'cat <<< … | wc -c');
  assert.equal(commandHead('cat <<< x$(echo $(echo "y z") w)"q r"s | wc -c'), 'cat <<< … | wc -c');
  assert.equal(commandHead('cat <<< a`echo "b c" d`e | wc -c'), 'cat <<< … | wc -c');
  assert.equal(commandHead('cat <<< "$(cat <<< "a b")"c; echo ok'), 'cat <<< …; echo ok');
  assert.equal(commandHead('cat <<< $((1 + 2))x && echo ok'), 'cat <<< … && echo ok');
  assert.equal(commandHead('cat <<< ${v:-"a b"}x | wc -c'), 'cat <<< … | wc -c');
  assert.equal(commandHead('cat <<< pre$(echo "a) b" \'c)\' \\) d)post | wc -c'), 'cat <<< … | wc -c');
  assert.equal(commandHead('cat <<< $(닫히지 않은 치환 | 끝까지'), 'cat <<< …');
  assert.equal(commandHead('a <<< x | b <<< "y z"w | c'), 'a <<< … | b <<< … | c');
});

test('C3(c)(F3 2차): here-string 인자 안 명령 치환의 case 패턴을 닫는 괄호는 치환을 닫지 않는다 — 직접 명령 요약과 codex 명령 이벤트 요약 모두 인자 조각이 남지 않는다', () => {
  // 검증의 재현 모양: 접두사 + 인용된 명령 치환(안에 case 패턴 a) …) + 접미사, 뒤에 파이프와 명령
  const cmds = [
    [`cat <<< pre"$(case "$x" in a) printf '%s %s' "b c" d;; *) echo e;; esac)"post | wc -c`, 'cat <<< … | wc -c'],
    // 여는 괄호가 있는 패턴·여러 패턴(|)·;& ;;& 끝·줄바꿈·중첩 case·패턴 몸의 부속 셸 괄호
    [`cat <<< x"$(case $1 in (a|b) echo "1 2";& c) (cd /; echo 3);;& *) case $2 in z) echo 4;; esac;; esac)"y | grep -c 1`, 'cat <<< … | grep -c 1'],
    ['cat <<< p$(case a in\na) echo "q r";;\nesac)s; echo done', 'cat <<< …; echo done'],
    // 인용 안 된 치환, 'case'·'esac'는 인자·단어 일부로는 예약어가 아니다
    ['cat <<< p$(echo case in a)s | wc -l', 'cat <<< … | wc -l'],
    ['cat <<< p$(case a in a) echo esac;; esac)s | wc -l', 'cat <<< … | wc -l'],
    ['cat <<< p$(showcase in a)q | wc -l', 'cat <<< … | wc -l'],
  ];
  const at = '2026-12-21T01:00:00.000Z';
  for (const [cmd, want] of cmds) {
    assert.equal(commandHead(cmd), want, cmd);
    // codex 명령 이벤트: 감싸지 않은 명령, bash -lc '…'('\'' 인용), bash -lc "…"(\\ 인용)로 감싼 명령
    const sq = `/bin/bash -lc '${cmd.replace(/'/g, `'\\''`)}'`;
    const dq = `bash -lc "${cmd.replace(/["\\$`]/g, '\\$&')}"`;
    for (const command of [cmd, sq, dq]) {
      const f = path.join(tmpdir(), 'cx.log');
      fs.writeFileSync(f, `${JSON.stringify({ type: 'item.started', timestamp: at, item: { id: 'c1', type: 'command_execution', command, status: 'in_progress' } })}\n`);
      const steps = activityClock().read('k', f, Date.parse(at)).activity.steps.map((x) => x.text);
      assert.deepEqual(steps, [`${want} 실행 중`], command);
      assert.deepEqual(eventLines({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command } })[0].act.command, command, '원문은 상세용으로 그대로');
    }
  }
});

// ───────────── C4: 가져온 작업은 가져오기 전 상태 기준 ─────────────
async function limitTask() {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const rev2 = { ...allMet(), verdict: 'changes', findings: [finding('x', 'C2')] };
  const env = setupFake(root, {
    impl: { result: implOk(), write: { 'c1.txt': '1\n' } },
    rev1: { result: allMet() },
    rev2: { result: rev2 },
    med: { result: { brief: '', decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', brief: '', reason: '' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', brief: 'C2 고치기', instruction: 'c2.txt를 만든다' }], summary: '' } },
  });
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo, { limits: { maxRounds: 1, maxUsd: 5, callTimeoutMin: 1 } }), { dataDir });
  const st = await E.runTask(id, { dataDir });
  assert.equal(st.status, 'LIMIT');
  return { dataDir, id, st };
}

test('C4: 한도 도달(LIMIT)에서 가져온 작업 — 상태 상자·남은 것에 남은 수정이 그대로, 통합 준비됨이라고 하지 않는다. 이전 기록(from 없음)도 같다', async () => {
  const { dataDir, id, st: before } = await limitTask();
  const limitEnd = V.headline(before).end.brief;
  assert.match(limitEnd, /1회차 한도 도달 · 차단 지적 1건 → 남은 수정 1건/);
  const st = await E.importTask(id, 'branch', { dataDir });
  assert.equal(st.status, 'DONE');
  assert.equal(st.imported.from, 'LIMIT', '가져오기 기록에 가져오기 전 상태');
  const check = (s) => {
    const d = V.taskDetail(s);
    assert.equal(d.imported.from, 'LIMIT');
    assert.equal(d.headline.end.brief, `가져옴 — 브랜치 logpose/${id} · ${limitEnd}`);
    assert.match(d.headline.waiting, /^가져옴 — 브랜치 logpose\/T-0001 · 한도 도달 상태에서 가져옴: 회차 한도\(1회차\)에 도달 — 차단 지적 1건이 남음/);
    assert.deepEqual(d.remaining.toReady.openFixes.map((l) => l.fix.id), ['F1']);
    const html = visible(R.nowBox(d) + R.remainingLists(d));
    assert.match(html, /남은 수정 C2 고치기/);
    assert.doesNotMatch(html, /통합 준비됨/);
  };
  check(st);
  // 가져오기 전 상태가 없는 이전 기록: 마지막 회차 결과(LIMIT)로 같은 계산
  const old = structuredClone(st);
  delete old.imported.from;
  save(dataDir, old);
  check(load(dataDir, id));
  assert.equal(D.beforeImport(load(dataDir, id)), 'LIMIT');
});

test('C4: 통합 준비됨(READY)에서 가져온 작업은 지금처럼 — 남은 것 없음 · 통합 준비됨', async () => {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, { impl: { result: implOk(), write: { 'c1.txt': '1\n' } }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() } });
  const { id } = E.createTask(taskFile(repo), { dataDir: env.LOGPOSE_DATA });
  assert.equal((await E.runTask(id, { dataDir: env.LOGPOSE_DATA })).status, 'READY');
  const st = await E.importTask(id, 'patch', { dataDir: env.LOGPOSE_DATA });
  assert.equal(st.imported.from, 'READY');
  const d = V.taskDetail(st);
  assert.equal(d.headline.end.brief, '가져옴 — 원본 작업 트리에 적용 (1파일)');
  assert.equal(d.headline.tone, 'ok');
  assert.match(visible(R.remainingLists(d)), /없음 — 통합 준비됨/);
  const old = structuredClone(st);
  delete old.imported.from;
  assert.equal(D.beforeImport(old), 'READY');
  assert.match(visible(R.remainingLists(V.taskDetail(old))), /없음 — 통합 준비됨/);
});
