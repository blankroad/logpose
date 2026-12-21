// V3 완료 조건 4: 운전 스킬 도우미 lp가 v2 API로 만들기·기다리기·조건 표·남은 것·막힘·중단·가져오기를 다룬다. 에이전트는 가짜.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { finding, git, implOk, makeRepo, setupFake, taskFile, tmpdir } from './helpers.js';
import { twoRounds } from './v2-fixture.js';

const LP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'logpose', 'scripts', 'lp.mjs');

/** lp를 비동기로 (서버가 같은 프로세스에 있어 spawnSync는 쓸 수 없다) → { code, out, err } */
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

async function setup(scenario) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  const srv = await startServer({ dataDir: env.LOGPOSE_DATA, port: 0 });
  const file = path.join(root, 'task.json');
  fs.writeFileSync(file, JSON.stringify(taskFile(repo)));
  return { root, repo, srv, port: srv.port, file };
}

test('4: lp create → wait → status <id>가 완료 조건 표·남은 것·지적·동작을 보여 주고, diff·call·import branch', async (t) => {
  const s = await setup(twoRounds());
  t.after(() => s.srv.close());
  let r = await lp(s.port, 'status');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(작업 없음\)/);

  r = await lp(s.port, 'create', s.file);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^만듦: T-0001 \(RUNNING\)/);
  assert.match(r.out, new RegExp(`화면: http://127\\.0\\.0\\.1:${s.port}/#/T-0001`));

  r = await lp(s.port, 'wait', 'T-0001', '--interval', '0.05', '--timeout', '30');
  assert.equal(r.code, 0, r.err);
  const out = r.out;
  assert.match(out, /^T-0001 · 통합 준비됨 · 시험 작업/m);
  assert.match(out, /2\/3회차/);
  assert.match(out, /완료 조건 \(충족 4\/4\)/);
  // 조건 표: 회차별 상태, 지금 회차 판정, 지금, 증거
  const row = (id) => out.split('\n').find((l) => l.startsWith(`${id} `));
  assert.match(row('C2'), /^C2\s+review\s+미충족\s+충족\s+✓\s+✓\s+✓\s+충족\s+3\/3\s+c2 파일$/);
  assert.match(row('C4'), /^C4\s+check\s+충족\s+충족\s+✓\s+-\s+-\s+충족\s+1\/1\s+검사 통과$/);
  assert.match(out, /남은 것 — 통합 준비됨까지\n\(없음\)/);
  assert.match(out, /남은 것 — 조건 밖으로 남는 것\n지적\s+조건\s+구분/);
  assert.match(out, /R1-1-1\s+C1\s+기록만\s+1회차 검증1\s+문체 지적/);
  assert.match(out, /R2-1-1\s+C2\s+c2\.txt\s+1회차 검증2\s+차단\s+수정 \(a\)\s+해결 확인/);
  assert.match(out, /할 수 있는 동작 \(사용자 확인 뒤\): lp import T-0001 patch \| lp import T-0001 branch/);

  // status <id>는 wait의 끝 출력과 같은 내용
  r = await lp(s.port, 'status', 'T-0001');
  assert.equal(r.code, 0);
  assert.match(r.out, /완료 조건 \(충족 4\/4\)/);

  r = await lp(s.port, 'status');
  assert.match(r.out, /T-0001\s+통합 준비됨\s+2\/3\s+4\/4/);

  r = await lp(s.port, 'diff', 'T-0001');
  assert.match(r.out, /바뀐 파일 2개 \(\+2 −0\)/);
  assert.match(r.out, /A\s+c2\.txt\s+1\s+0\s+C2/);
  r = await lp(s.port, 'diff', 'T-0001', 'c2.txt');
  assert.match(r.out, /\+2/);

  r = await lp(s.port, 'call', 'T-0001', '1');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^#1 1회차 구현 · claude:claude-opus-5-5 \(high\) · ok/);
  assert.match(r.out, /"summary": "c1 구현"/);
  assert.match(r.out, /출력 끝:\n {2}시작/);

  r = await lp(s.port, 'import', 'T-0001', 'branch');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^T-0001 가져옴 — 원본에 브랜치 logpose\/T-0001 \(/);
  assert.match(git(s.repo, 'branch', '--list', 'logpose/T-0001'), /logpose\/T-0001/);
  // 두 번째 가져오기는 서버가 거부하고 lp는 그 메시지를 그대로 보이며 1로 끝난다
  r = await lp(s.port, 'import', 'T-0001', 'patch');
  assert.equal(r.code, 1);
  assert.match(r.err, /거부됨 \(409\)[\s\S]*DONE 상태라 가져올 수 없음/);
});

test('수정 1차 #2: lp wait·status — 긴 조건·수정 지시·지적(이유·재현·중재 사유)을 자르지 않고 원문 그대로 보인다', async (t) => {
  const condText = `조건 원문 ${'가'.repeat(150)} 끝-조건`;
  const instruction = `첫 줄 지시 ${'나'.repeat(150)}\n  둘째 줄: \`clamp(lo > hi)\` 처리\n끝-지시`;
  const text = `지적 원문 ${'다'.repeat(120)} 끝-지적`;
  const reason = `이유 ${'라'.repeat(120)} 끝-이유`;
  const repro = `node -e "x"\n→ 기대 RangeError, 실제 ${'마'.repeat(80)} 끝-재현`;
  const medReason = `중재 사유 ${'바'.repeat(120)} 끝-중재`;
  const sc = {
    impl: { result: implOk() },
    rev1: {
      result: {
        verdict: 'changes',
        conditions: [{ id: 'C1', status: 'unmet', evidence: 'x' }],
        findings: [{ ...finding('a', 'C1', 'blocking', text), reason, repro }, { ...finding('b', 'C1', 'nonblocking', `비차단 ${'사'.repeat(120)} 끝-비차단`) }],
      },
    },
    rev2: { result: { verdict: 'pass', conditions: [{ id: 'C1', status: 'met', evidence: 'x' }], findings: [] } },
    med: {
      result: {
        decisions: [
          { finding: 'R1-1-1', decision: 'fix', criterion: 'a', reason: medReason },
          { finding: 'R1-1-2', decision: 'record', criterion: null, reason: '기록' },
        ],
        fixes: [{ id: 'F1', findings: ['R1-1-1'], condition: 'C1', instruction }],
        summary: 's',
      },
    },
  };
  const s = await setup(sc);
  t.after(() => s.srv.close());
  fs.writeFileSync(s.file, JSON.stringify(taskFile(s.repo, { conditions: [{ id: 'C1', text: condText, verify: 'review' }, { id: 'C2', text: '검사', verify: 'check' }], limits: { maxRounds: 1, maxUsd: 5, callTimeoutMin: 1 } })));
  await lp(s.port, 'create', s.file);
  const r = await lp(s.port, 'wait', 'T-0001', '--interval', '0.05', '--timeout', '30');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /한도 도달/);
  for (const full of [condText, instruction, text, reason, repro, medReason, `비차단 ${'사'.repeat(120)} 끝-비차단`]) {
    assert.ok(r.out.includes(full), `원문이 그대로 없음: ${full.slice(0, 20)}…`);
  }
  assert.doesNotMatch(r.out, /…/, '말줄임으로 자르지 않음');
  const st = await lp(s.port, 'status', 'T-0001');
  assert.ok(st.out.includes(instruction) && st.out.includes(condText));
});

test('4: lp wait — BLOCKED면 막힌 사유와 retry·abort 동작, lp abort → 중단됨', async (t) => {
  const s = await setup({ impl: { result: { ...implOk(), blocked: true, blockedReason: '요구가 모순' } } });
  t.after(() => s.srv.close());
  await lp(s.port, 'create', s.file);
  const r = await lp(s.port, 'wait', 'T-0001', '--interval', '0.05', '--timeout', '30');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /막힘 · 에이전트 진행 불가/);
  assert.match(r.out, /막힌 사유: \[에이전트 진행 불가\] 에이전트가 진행할 수 없다고 반환: 요구가 모순/);
  assert.match(r.out, /할 수 있는 동작 \(사용자 확인 뒤\): lp retry T-0001 \| lp abort T-0001/);
  const a = await lp(s.port, 'abort', 'T-0001');
  assert.equal(a.code, 0, a.err);
  assert.match(a.out, /^T-0001 중단됨/);
});

test('4: lp — 작업 파일 오류는 필드별로, wait 시간 초과는 2, 서버 없으면 1', async (t) => {
  const s = await setup({ impl: { result: implOk(), sleepMs: 3000 }, rev1: { result: {} } });
  t.after(() => s.srv.close());
  const bad = path.join(s.root, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({ ...taskFile(s.repo), conditions: [] }));
  let r = await lp(s.port, 'create', bad);
  assert.equal(r.code, 1);
  assert.match(r.err, /거부됨 \(400\)[\s\S]*- conditions: 항목이 하나 이상인 배열이어야 함/);

  await lp(s.port, 'create', s.file);
  r = await lp(s.port, 'wait', 'T-0001', '--interval', '0.05', '--timeout', '0.3');
  assert.equal(r.code, 2);
  assert.match(r.out, /1회차 · 구현\(1회차\)이 반환 대기/);
  assert.match(r.out, /시간 초과는 실패가 아니다 — 다시 lp wait T-0001/);
  await lp(s.port, 'abort', 'T-0001');

  r = await lp(1, 'status');
  assert.equal(r.code, 1);
  assert.match(r.err, /서버에 연결할 수 없음: http:\/\/127\.0\.0\.1:1/);
});

test('L8 C4: lp cleanup <id>·cleanup --done <저장소> — 작업마다 지운 것·남긴 것(이유) 한 줄, status 목록에 정리함', async (t) => {
  const s = await setup(twoRounds());
  t.after(() => s.srv.close());
  for (const id of ['T-0001', 'T-0002']) {
    assert.equal((await lp(s.port, 'create', s.file)).code, 0);
    const w = await lp(s.port, 'wait', id, '--interval', '0.05', '--timeout', '30');
    assert.match(w.out, /통합 준비됨/);
  }
  // 정리는 끝난 작업만: READY는 서버가 거부하고 메시지를 그대로
  let r = await lp(s.port, 'cleanup', 'T-0001');
  assert.equal(r.code, 1);
  assert.match(r.err, /거부됨 \(409\)[\s\S]*READY 상태라 정리할 수 없음 \(DONE·ABORTED만/);
  for (const id of ['T-0001', 'T-0002']) assert.equal((await lp(s.port, 'import', id, 'branch')).code, 0);
  r = await lp(s.port, 'status', 'T-0001');
  assert.match(r.out, /할 수 있는 동작 \(사용자 확인 뒤\): lp cleanup T-0001/);
  const head = git(s.repo, 'rev-parse', 'HEAD');
  git(s.repo, 'merge', '-q', '--ff-only', 'logpose/T-0001');
  const after = { head: git(s.repo, 'rev-parse', 'HEAD'), branch: git(s.repo, 'symbolic-ref', 'HEAD') };
  assert.notEqual(after.head, head);

  r = await lp(s.port, 'cleanup', 'T-0001');
  assert.equal(r.code, 0, r.err);
  const ws1 = path.join(s.root, 'data', 'work', 'T-0001');
  assert.equal(r.out.trim(), `T-0001 정리함 — 지움: 격리 사본 ${ws1}, 브랜치 logpose/T-0001`);
  assert.equal(fs.existsSync(ws1), false);

  r = await lp(s.port, 'cleanup', '--done', s.repo);
  assert.equal(r.code, 0, r.err);
  const ws2 = path.join(s.root, 'data', 'work', 'T-0002');
  assert.equal(r.out.trim(), `T-0002 정리함 — 지움: 격리 사본 ${ws2} · 남김: 브랜치 logpose/T-0002 (원본의 현재 HEAD(main)에 합쳐지지 않음)`);
  assert.match(git(s.repo, 'branch', '--list', 'logpose/T-0002'), /logpose\/T-0002/);
  assert.deepEqual({ head: git(s.repo, 'rev-parse', 'HEAD'), branch: git(s.repo, 'symbolic-ref', 'HEAD') }, after, '원본 HEAD·브랜치 그대로');
  // 다 정리했으면 할 일 없음
  r = await lp(s.port, 'cleanup', '--done', s.repo);
  assert.equal(r.code, 0);
  assert.match(r.out, /정리할 끝난 작업 없음/);

  r = await lp(s.port, 'status');
  assert.match(r.out, /T-0001\s+가져옴 · 정리함\s+2\/3/);
  assert.match(r.out, /T-0002\s+가져옴 · 정리함\s+2\/3/);
  r = await lp(s.port, 'status', 'T-0002');
  assert.match(r.out, /^정리함: \S+ — 지움: 격리 사본 .* · 남김: 브랜치 logpose\/T-0002 \(원본의 현재 HEAD\(main\)에 합쳐지지 않음\)$/m);
  assert.match(r.out, /할 수 있는 동작: 없음/);
  // 정리한 작업의 diff는 안내 메시지
  r = await lp(s.port, 'diff', 'T-0002');
  assert.equal(r.code, 1);
  assert.match(r.err, /정리한 작업이라 diff를 볼 수 없습니다\(격리 사본을 지움\)/);
});

test('F6: lp cleanup — 남긴 이유에 줄바꿈이 있어도 작업마다 결과 한 줄', async (t) => {
  // 여러 줄 이유를 돌려주는 서버 (git 오류 메시지 모양)
  const cleaned = (id) => ({ at: '2026-12-22T05:03:00.000Z', removed: [`격리 사본 /d/work/${id}`], kept: [{ what: `브랜치 logpose/${id}`, reason: '지울 수 없음: error: cannot lock ref\nfatal: unable to update\r\n  끝' }] });
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/tasks') return res.end(JSON.stringify({ tasks: ['T-0002', 'T-0001'].map((id) => ({ id, repo: '/w/app', status: 'DONE', cleaned: null })) }));
    const m = /^\/api\/tasks\/(T-\d+)\/cleanup$/.exec(req.url);
    if (req.method === 'POST' && m) return res.end(JSON.stringify({ id: m[1], status: 'DONE', cleaned: cleaned(m[1]) }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  const want = (id) => `${id} 정리함 — 지움: 격리 사본 /d/work/${id} · 남김: 브랜치 logpose/${id} (지울 수 없음: error: cannot lock ref fatal: unable to update 끝)`;
  let r = await lp(port, 'cleanup', 'T-0001');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${want('T-0001')}\n`, '한 줄');
  r = await lp(port, 'cleanup', '--done', '/w/app');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${want('T-0001')}\n${want('T-0002')}\n`, '작업마다 한 줄');
});
