// M5: 다른 모델의 검토와 제약 재평가. 검토 백엔드(codex exec) 단위, 판정 분류 단위, 실행기 시연(통과·유효한 이견·근거 무효·
// 검토 불가·필수 검토 막힘 → 재시도 1회 → 사용자 결정·미검토 이력·판정 만료), 제약 기록 집계.
// 실제 codex·claude는 부르지 않는다: 검토 백엔드는 임시 폴더에 만든 가짜 codex 바이너리(node 스크립트, 절대 경로)만,
// 구현 에이전트는 가짜 객체만 쓴다. fakeCodex()가 절대 경로·임시 폴더 안인지 확인하고, 실행기에 넘긴 백엔드의 bin이 그 경로인지 확인한다.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptExceptions, constraintReport, constraintTally, regressionCases, reviewState } from '../src/ledger.js';
import { CodexReviewer, DEFAULT_REVIEW_MODEL, REVIEW_SCHEMA, classifyReview, parseVerdict } from '../src/review.js';
import { Runner } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { TEST_SANDBOX } from './support/boundary.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatesDir = path.join(root, 'templates', 'docs');
const TMP = fs.realpathSync(os.tmpdir());
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

// ───────── 가짜 codex 바이너리 ─────────
// 받은 인수·작업 폴더·stdin 프롬프트·--output-schema 파일 내용을 calls.jsonl에 남기고, queue.json의 응답을 하나씩 꺼내 쓴다.
//  { output }        -o 파일에 JSON으로 쓰고 JSONL 이벤트(스레드 id, 토큰 사용량)를 stdout에
//  { raw }           -o 파일에 그 글자 그대로 (출력 해석 실패 재현)
//  { exit, stderr }  출력 없이 그 코드로 끝남
//  { hang, child }   끝나지 않음 (child면 같은 프로세스 그룹에 손자 프로세스를 띄우고 pid를 child.pid에)
//  { touch }         작업 폴더에 파일을 씀 (읽기 전용 위반 재현)
const FAKE = (dir) => `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  const qf = path.join(dir, 'queue.json');
  const queue = JSON.parse(fs.readFileSync(qf, 'utf8'));
  const next = queue.shift() || { exit: 9, stderr: '가짜 codex: 준비된 응답이 없음' };
  fs.writeFileSync(qf, JSON.stringify(queue));
  const at = (f) => (args.indexOf(f) >= 0 ? args[args.indexOf(f) + 1] : null);
  let schema = null;
  try { schema = JSON.parse(fs.readFileSync(at('--output-schema'), 'utf8')); } catch {}
  fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, cwd: process.cwd(), prompt, schema }) + '\\n');
  if (next.touch) fs.writeFileSync(path.join(process.cwd(), next.touch), 'codex가 씀\\n');
  if (next.child) {
    const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'child.pid'), String(c.pid));
  }
  if (next.hang) { setInterval(() => {}, 1000); return; }
  if (next.exit !== undefined) { process.stderr.write(next.stderr || ''); process.exit(next.exit); }
  fs.writeFileSync(at('-o'), next.raw !== undefined ? next.raw : JSON.stringify(next.output));
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-fake' }));
  if (!next.noUsage) console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: next.input ?? 1000, cached_input_tokens: 0, output_tokens: next.outputTokens ?? 200 } }));
});
`;

function fakeCodex(responses = []) {
  const dir = tmp('todo-m5-codex-');
  const bin = path.join(dir, 'codex');
  fs.writeFileSync(path.join(dir, 'queue.json'), JSON.stringify(responses));
  fs.writeFileSync(bin, FAKE(dir), { mode: 0o755 });
  // 명령 해석 경로: 절대 경로의 임시 파일만 (PATH의 실제 codex로 이어지지 않음)
  assert.ok(path.isAbsolute(bin) && bin.startsWith(TMP + path.sep), `가짜 codex가 임시 폴더 밖: ${bin}`);
  return {
    dir,
    bin,
    calls: () => {
      const f = path.join(dir, 'calls.jsonl');
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    },
    push: (...more) => {
      const qf = path.join(dir, 'queue.json');
      fs.writeFileSync(qf, JSON.stringify([...JSON.parse(fs.readFileSync(qf, 'utf8')), ...more]));
    },
    left: () => JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8')).length,
  };
}
const reviewerOf = (fake, opts = {}) => {
  const r = new CodexReviewer({ bin: fake.bin, ...opts });
  assert.equal(r.bin, fake.bin, '검토 백엔드는 가짜 codex만 부른다');
  return r;
};

// ───────── 실행기 시연 도구 (M4 시험과 같은 모양: 임시 git 저장소 + 가짜 에이전트) ─────────
function makeRepo(files) {
  const dir = tmp('todo-m5-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return dir;
}

class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = await (typeof next === 'function' ? next(call) : next);
    return { ok: true, output, sessionId: `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}

const write = (dir, f, c) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), c);
};
const intentOut = (reqs = [{ id: 'REQ-1', text: 'add(a,b)는 a+b를 돌려준다' }]) => ({ restatement: '설명', reqs, assumptions: [], questions: [] });
const item = (over = {}) => ({
  id: 'T1',
  title: 'add 구현',
  kind: 'chore',
  reqs: ['REQ-1'],
  acceptance: 'add.js가 a+b를 돌려준다',
  verify: "grep -q 'return a + b' add.js",
  tests: [],
  testFiles: [],
  allowProtected: [],
  ...over,
});
const done = () => ({ summary: '구현함', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '', followups: [] });
const impl = (fn) => (call) => {
  fn(call.cwd, call);
  return done();
};
const plan = (items) => ({ items, notes: '' });
const ADD = 'export function add(a, b) {\n  return a + b;\n}\n';
const FILES = { 'README.md': 'x\n' };

const PASS = { output: { verdict: 'pass', summary: '요구대로 구현됨', dissents: [] } };
const dissent = (d) => ({ output: { verdict: 'dissent', summary: '이견 있음', dissents: [{ file: 'add.js', line: 2, quote: 'return a + b;', issue: '문자열 입력을 이어 붙임 — REQ-1은 수의 합', req: 'REQ-1', ...d }] } });
const VALID = dissent({});
const BAD_FILE = dissent({ file: 'lib/nope.js', quote: 'nope()' });
const BAD_QUOTE = dissent({ quote: 'return a - b;' });

function setup({ responses = [], config = {}, script = {}, store = new Store(tmp('todo-m5-data-')), files = FILES, reviewer } = {}) {
  const fake = fakeCodex(responses);
  const repo = makeRepo(files);
  const agent = new FakeAgent({ intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'add.js', ADD))], ...script });
  const runner = new Runner({ store, agent, reviewer: reviewer || reviewerOf(fake), templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: '덧셈 함수', config: { review: 'codex', reviewRequired: true, reviewModel: 'gpt-test', reviewTimeoutSec: 5, ...config } });
  return { fake, repo, store, agent, runner, t };
}
async function toEnd(runner, t) {
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', JSON.stringify(t.pendingPlan?.errors || t.events.slice(-3)));
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  return runner.kick(t.id);
}
const dump = (t) => JSON.stringify(t.events.slice(-8).map((e) => [e.type, e.stage, e.status, e.summary]), null, 1);
const kinds = (t) => acceptExceptions(t).map((e) => e.kind);
const implCalls = (agent) => agent.calls.filter((c) => c.stage === 'implement').length;

// ───────────── 1. 검토 백엔드 (codex exec) ─────────────

test('M5-1 단위: codex exec 백엔드 — 읽기 전용 샌드박스·구조화 출력 스키마·모델·작업 폴더, 프롬프트는 stdin, 토큰·비용 환산', async () => {
  const fake = fakeCodex([{ ...PASS, input: 600_000, outputTokens: 400_000 }, PASS]);
  const cwd = tmp('todo-m5-cwd-');
  const r = reviewerOf(fake);
  const res = await r.run({ cwd, prompt: '변경분을 검토해 주세요', model: 'gpt-x', timeoutMs: 10_000, usdPerMTok: 2 });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.output, PASS.output);
  assert.deepEqual(res.tokens, { input: 600_000, output: 400_000 });
  assert.equal(res.costUsd, 2, '토큰 100만 개 × $2');
  assert.equal(res.sessionId, 'th-fake');
  assert.equal(res.reaped, true);
  const [c] = fake.calls();
  const flag = (f) => c.args[c.args.indexOf(f) + 1];
  assert.equal(c.args[0], 'exec');
  assert.equal(flag('-s'), 'read-only', '읽기 전용 샌드박스');
  assert.equal(flag('-m'), 'gpt-x');
  assert.equal(flag('-C'), cwd);
  assert.equal(fs.realpathSync(c.cwd), cwd);
  assert.ok(c.args.includes('--json') && c.args.includes('--ephemeral') && c.args.includes('--skip-git-repo-check'));
  assert.equal(c.args.at(-1), '-', '프롬프트는 stdin');
  assert.equal(c.prompt, '변경분을 검토해 주세요');
  assert.deepEqual(c.schema, REVIEW_SCHEMA, '--output-schema로 판정 스키마를 넘김');
  assert.ok(!fs.existsSync(flag('--output-schema')), '임시 스키마·출력 파일은 끝나면 지움');
  // 스키마: 판정 pass | dissent | invalid, 이견마다 근거 위치(파일·줄·인용)
  assert.deepEqual(REVIEW_SCHEMA.properties.verdict.enum, ['pass', 'dissent', 'invalid']);
  assert.deepEqual(REVIEW_SCHEMA.properties.dissents.items.required, ['file', 'line', 'quote', 'issue', 'req']);
  // 모델을 비우면 기본 계열, 가격을 비우면 비용 0 (토큰은 남김)
  const res2 = await r.run({ cwd, prompt: 'p', timeoutMs: 10_000 });
  assert.equal(res2.costUsd, 0);
  assert.deepEqual(res2.tokens, { input: 1000, output: 200 });
  assert.equal(fake.calls()[1].args[fake.calls()[1].args.indexOf('-m') + 1], DEFAULT_REVIEW_MODEL);
});

test('M5-1 단위: 시간 초과면 프로세스 그룹(손자 포함)을 종료하고 검토 불가, 비정상 종료·출력 해석 실패·스키마 불일치·중단도 실패로 돌려줌', async () => {
  const fake = fakeCodex([{ hang: true, child: true }, { exit: 3, stderr: '인증 만료' }, { raw: '판정: 통과' }, { output: { verdict: 'maybe', summary: '', dissents: [] } }, { hang: true }]);
  const cwd = tmp('todo-m5-cwd-');
  const r = reviewerOf(fake);
  const spawned = [];
  const exited = [];
  const t0 = Date.now();
  // 수정 1차(차단 6): 부하 중에도 가짜 codex가 손자를 띄울 시간을 준다 (시간 한도 4초, 손자 pid 파일이 생긴 뒤 시간 초과)
  const a = await r.run({ cwd, prompt: 'p', timeoutMs: 4000, onSpawn: (g, m) => spawned.push([g, m]), onExit: (g, ok) => exited.push([g, ok]) });
  assert.equal(a.ok, false);
  assert.equal(a.kind, 'timeout');
  assert.match(a.error, /시간 초과/);
  assert.ok(Date.now() - t0 < 20_000);
  assert.equal(a.reaped, true, '그룹이 모두 끝난 뒤 돌려줌');
  const child = Number(fs.readFileSync(path.join(fake.dir, 'child.pid'), 'utf8'));
  for (let i = 0; i < 50 && alive(child); i++) await sleep(20);
  assert.equal(alive(child), false, '손자 프로세스도 그룹 종료로 끝남');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0][1], 'codex');
  assert.deepEqual(exited, [[spawned[0][0], true]]);

  const b = await r.run({ cwd, prompt: 'p', timeoutMs: 10_000 });
  assert.equal(b.kind, 'exit');
  assert.match(b.error, /exit 3[\s\S]*인증 만료/);
  const c = await r.run({ cwd, prompt: 'p', timeoutMs: 10_000 });
  assert.equal(c.kind, 'parse');
  assert.match(c.error, /출력 해석 실패/);
  const d = await r.run({ cwd, prompt: 'p', timeoutMs: 10_000 });
  assert.equal(d.kind, 'parse');
  assert.match(d.error, /verdict/);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 200);
  const e = await r.run({ cwd, prompt: 'p', timeoutMs: 10_000, signal: ctl.signal });
  assert.equal(e.ok, false);
  assert.equal(e.aborted, true);
  // 실행 파일이 없으면 실패 (예외를 던지지 않음)
  const missing = await new CodexReviewer({ bin: path.join(fake.dir, 'none') }).run({ cwd, prompt: 'p', timeoutMs: 1000 });
  assert.equal(missing.ok, false);
  assert.equal(missing.kind, 'spawn');
});

test('M5-1 단위: 출력 해석 — 판정·이견 모양 확인 (줄은 1 이상 정수, 문자열 필드)', () => {
  assert.deepEqual(parseVerdict(JSON.stringify(PASS.output)), { ok: true, output: PASS.output });
  assert.equal(parseVerdict('```json\n{}\n```').ok, false);
  assert.equal(parseVerdict(JSON.stringify({ verdict: 'dissent', summary: 's', dissents: [{ file: 'a', line: 0, quote: 'q', issue: 'i', req: '' }] })).ok, false);
  assert.equal(parseVerdict(JSON.stringify({ verdict: 'dissent', summary: 's', dissents: [{ file: 'a', line: 3, quote: 'q', issue: 'i', req: '' }] })).ok, true);
  assert.equal(parseVerdict(JSON.stringify({ verdict: 'pass', summary: 1, dissents: [] })).ok, false);
});

// ───────────── 2. 판정 분류 (유효한 이견·근거 무효·검토 불가) ─────────────

test('M5-2 단위: 결과 분류 — 인용 위치가 변경본에 있는 이견만 유효, 아니면 근거 무효, 장애·해석 실패·invalid 판정은 검토 불가', () => {
  const files = { 'add.js': ADD, 'README.md': 'x\n' };
  const ctx = { changed: [{ status: 'A', path: 'add.js' }], read: (f) => files[f] ?? null, readStart: () => null };
  const out = (o) => ({ ok: true, output: o });
  assert.equal(classifyReview(out(PASS.output), ctx).kind, 'pass');
  const v = classifyReview(out(VALID.output), ctx);
  assert.equal(v.kind, 'valid');
  assert.equal(v.dissents[0].valid, true);
  // 여러 줄 인용·공백 차이·근처 줄(±2)은 인정
  assert.equal(classifyReview(out(dissent({ line: 1, quote: 'export function add(a, b) {\n    return a + b;' }).output), ctx).kind, 'valid');
  assert.equal(classifyReview(out(dissent({ line: 3 }).output), ctx).kind, 'valid');
  // 변경본에 없는 파일
  const f1 = classifyReview(out(BAD_FILE.output), ctx);
  assert.equal(f1.kind, 'invalid');
  assert.match(f1.dissents[0].why, /변경본에 없는 파일/);
  // 수정 1차(차단 7): 바뀌지 않았어도 변경본에 있는 파일의 인용은 유효 (바뀌지 않은 파일로 표시)
  const same = classifyReview(out(dissent({ file: 'README.md', line: 1, quote: 'x' }).output), ctx);
  assert.equal(same.kind, 'valid');
  assert.equal(same.dissents[0].changed, false);
  assert.match(same.dissents[0].why, /바뀌지 않은 파일/);
  assert.equal(classifyReview(out(dissent({ file: 'README.md', line: 1, quote: 'nope()' }).output), ctx).kind, 'invalid');
  // 인용이 그 위치에 없음 · 줄 범위 밖
  assert.match(classifyReview(out(BAD_QUOTE.output), ctx).dissents[0].why, /인용이 .*줄 근처에 없음/);
  assert.match(classifyReview(out(dissent({ line: 40 }).output), ctx).dissents[0].why, /줄 범위 밖/);
  assert.match(classifyReview(out(dissent({ quote: '  ' }).output), ctx).dissents[0].why, /인용이 비어 있음/);
  // 섞이면 유효한 이견 (무효 근거도 함께 남김)
  const mixed = classifyReview(out({ verdict: 'dissent', summary: 's', dissents: [...VALID.output.dissents, ...BAD_FILE.output.dissents] }), ctx);
  assert.equal(mixed.kind, 'valid');
  assert.deepEqual(mixed.dissents.map((d) => d.valid), [true, false]);
  // 이견이라면서 근거가 없음 → 근거 무효
  assert.equal(classifyReview(out({ verdict: 'dissent', summary: 's', dissents: [] }), ctx).kind, 'invalid');
  // 지운 파일은 시작 상태에서 인용을 찾는다
  const gone = { changed: [{ status: 'D', path: 'old.js' }], read: () => null, readStart: (f) => (f === 'old.js' ? 'a\nkeep()\n' : null) };
  const del = classifyReview(out(dissent({ file: 'old.js', line: 2, quote: 'keep()' }).output), gone);
  assert.equal(del.kind, 'valid');
  assert.equal(del.dissents[0].deleted, true, '삭제된 근거로 따로 표시');
  assert.match(del.dissents[0].why, /삭제된 근거/);
  // 검토 불가
  const u1 = classifyReview({ ok: false, kind: 'timeout', error: '검토 시간 초과 (5초)' }, ctx);
  assert.equal(u1.kind, 'unavailable');
  assert.match(u1.reason, /시간 초과/);
  const u2 = classifyReview(out({ verdict: 'invalid', summary: '변경분이 비어 있어 판단할 수 없음', dissents: [] }), ctx);
  assert.equal(u2.kind, 'unavailable');
  assert.match(u2.reason, /판단할 수 없음/);
});

// ───────────── 3. 실행기 시연 ─────────────

test('M5-2 시연: 자동 검사를 통과한 완료 후보를 한 번 검토 — 승인 요구·검증본 diff·검사 증거만 전달, 통과면 수락할 수 있음', async () => {
  const s = setup({ responses: [PASS] });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(t.phase, 'accept_review', dump(t));
  const calls = s.fake.calls();
  assert.equal(calls.length, 1, '작업당 한 번');
  const c = calls[0];
  assert.equal(fs.realpathSync(c.cwd), fs.realpathSync(t.workspace.path), '격리 공간에서 읽기 전용으로');
  assert.equal(c.args[c.args.indexOf('-m') + 1], 'gpt-test');
  assert.match(c.prompt, /REQ-1: add\(a,b\)는 a\+b를 돌려준다/, '승인 요구');
  assert.match(c.prompt, /\+\s+return a \+ b;/, '검증본 diff');
  assert.match(c.prompt, /T1[\s\S]*검사 명령[\s\S]*grep -q 'return a \+ b' add\.js[\s\S]*exit 0/, '검사 증거');
  assert.doesNotMatch(c.prompt, /덧셈 함수/, '요청 원문·대화는 보내지 않음');
  const cp = t.checkpoints.at(-1);
  const r = reviewState(t);
  assert.equal(r.current.kind, 'pass');
  assert.equal(r.current.tree, cp.tree, '판정은 검증본 tree에 묶임');
  assert.equal(r.current.checkpoint, cp.n);
  assert.equal(r.current.expired, false);
  assert.equal(r.current.attempts.length, 1);
  assert.ok(t.events.some((e) => e.stage === 'review' && /교차 검토 통과/.test(e.summary)));
  assert.ok(!kinds(t).some((k) => k.startsWith('review') || k === 'unreviewed'));
  s.runner.act(t.id, 'accept', {});
  assert.equal(t.phase, 'done');
  assert.equal(t.acceptance.review.kind, 'pass');
  // 실행 기록: 검토 호출 로그
  assert.ok(t.runs.flatMap((x) => x.logs).some((l) => l.kind === 'review' && l.status === 'pass'));
});

test('M5-2·3 시연: 유효한 이견 — 자동 재구현 없이 완료 보류(예외만 확인이어도), 사용자가 수용 사유를 남겨야 수락', async () => {
  const s = setup({ responses: [VALID], config: { acceptMode: 'exceptions' } });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(s.fake.calls().length, 1, '유효한 이견은 재시도하지 않음');
  assert.equal(implCalls(s.agent), 1, '이견만으로 다시 구현하지 않음');
  const r = reviewState(t);
  assert.equal(r.current.kind, 'valid');
  assert.equal(r.current.dissents[0].valid, true);
  assert.ok(kinds(t).includes('review-dissent'));
  assert.ok(t.acceptCheck.exceptions.some((e) => e.kind === 'review-dissent' && /add\.js:2/.test(e.text)));
  assert.notEqual(t.acceptance?.decision, 'auto', '예외만 확인 설정이어도 자동 완료하지 않음');
  assert.throws(() => s.runner.act(t.id, 'accept', {}), /유효한 이견/);
  assert.throws(() => s.runner.act(t.id, 'review-accept', {}), /사유/);
  assert.throws(() => s.runner.act(t.id, 'review-waive', { text: 'x' }), /유효한 이견이 있어 미검토로 수락할 수 없음/);
  s.runner.act(t.id, 'review-accept', { text: '문자열 입력은 호출부에서 막음' });
  assert.equal(t.phase, 'done');
  assert.equal(t.acceptance.decision, 'accept');
  assert.equal(t.acceptance.review.kind, 'valid');
  assert.equal(t.acceptance.review.dissentAccepted.text, '문자열 입력은 호출부에서 막음');
  assert.equal(reviewState(t).current.dissentAccepted.text, '문자열 입력은 호출부에서 막음');
  assert.ok(s.store.approvals(t.id).some((a) => a.action === 'review-accept' && a.text === '문자열 입력은 호출부에서 막음'));
  assert.equal(implCalls(s.agent), 1);
});

test('M5-3 시연: 근거 무효 → 자동 재시도 1회 → 또 무효면 필수 검토 막힘 → 수락 거부 → "다시 검토"로 통과', async () => {
  const s = setup({ responses: [BAD_FILE, BAD_QUOTE, PASS] });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(s.fake.calls().length, 2, '자동 재시도는 최대 1회');
  const r = reviewState(t);
  assert.equal(r.current.kind, 'invalid');
  assert.equal(r.current.blocked, true);
  assert.deepEqual(r.current.attempts.map((a) => a.kind), ['invalid', 'invalid']);
  assert.ok(t.events.some((e) => /자동 재시도/.test(e.summary || '')));
  assert.ok(kinds(t).includes('review-blocked'));
  assert.throws(() => s.runner.act(t.id, 'accept', {}), /필수 검토/);
  assert.throws(() => s.runner.act(t.id, 'review-accept', { text: 'x' }), /유효한 이견이 없음/);
  s.runner.act(t.id, 'review-retry', {});
  assert.equal(t.phase, 'review');
  await s.runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(s.fake.calls().length, 3);
  assert.equal(reviewState(t).current.kind, 'pass');
  assert.ok(s.store.approvals(t.id).some((a) => a.action === 'review-retry'));
  // 막혔던 판정은 이력에 남는다
  assert.deepEqual(reviewState(t).history.map((h) => h.kind), ['invalid', 'pass']);
  s.runner.act(t.id, 'accept', {});
  assert.equal(t.phase, 'done');
});

test('M5-3 시연: 검토 불가(시간 초과·출력 해석 실패) → 재시도 1회 → 사용자가 사유를 적어 미검토로 수락, 미검토 이력은 완료 뒤에도 남음', async () => {
  const s = setup({ responses: [{ hang: true }, { raw: '모르겠음' }], config: { reviewTimeoutSec: 0.5 } });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(s.fake.calls().length, 2);
  const r = reviewState(t);
  assert.equal(r.current.kind, 'unavailable');
  assert.match(r.current.attempts[0].reason, /시간 초과/);
  assert.match(r.current.attempts[1].reason, /출력 해석 실패/);
  assert.equal(r.current.blocked, true);
  assert.deepEqual(t.procs || [], [], '검토 프로세스 기록이 남지 않음');
  assert.throws(() => s.runner.act(t.id, 'review-waive', {}), /사유/);
  s.runner.act(t.id, 'review-waive', { text: 'codex 장애 — 직접 diff를 읽음' });
  assert.equal(t.phase, 'done');
  assert.equal(t.acceptance.decision, 'accept');
  assert.equal(t.acceptance.review.unreviewed.by, 'user');
  assert.equal(t.acceptance.review.unreviewed.text, 'codex 장애 — 직접 diff를 읽음');
  assert.ok(t.acceptance.exceptions.some((e) => e.kind === 'unreviewed'));
  const after = reviewState(t);
  assert.equal(after.current.unreviewed.text, 'codex 장애 — 직접 diff를 읽음');
  assert.equal(after.unreviewed.length, 1, '미검토 이력');
  assert.ok(s.store.approvals(t.id).some((a) => a.action === 'review-waive'));
  // 저장소에서 다시 읽어도(완료 뒤) 이력이 남는다
  const again = new Store(s.store.dir).get(t.id);
  assert.equal(reviewState(again).unreviewed[0].text, 'codex 장애 — 직접 diff를 읽음');
});

test('M5-3 시연: 필수가 아닌 검토가 막히면 미검토 이력을 남기고 수락 대기로 (예외로 보류, 다시 검토 가능)', async () => {
  const s = setup({ responses: [{ exit: 1, stderr: '네트워크 오류' }, { exit: 1, stderr: '네트워크 오류' }], config: { reviewRequired: false, acceptMode: 'exceptions' } });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(s.fake.calls().length, 2);
  const r = reviewState(t);
  assert.equal(r.current.kind, 'unavailable');
  assert.equal(r.current.blocked, false);
  assert.equal(r.current.unreviewed.by, 'auto');
  assert.ok(kinds(t).includes('unreviewed'));
  assert.notEqual(t.acceptance?.decision, 'auto');
  s.runner.act(t.id, 'accept', {});
  assert.equal(t.phase, 'done');
  assert.equal(reviewState(t).unreviewed.length, 1);
});

test('M5-3 시연(수정 1차 차단 5): 검토 비용이 상한을 넘은 응답은 통과로 쓰지 않고 검토 불가, 관측 비용은 보존, 그 뒤에는 부르지 않음', async () => {
  const s = setup({ responses: [{ ...PASS, input: 1_000_000, outputTokens: 0 }, PASS], config: { reviewUsdPerMTok: 3, reviewMaxUsd: 2 } });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(s.fake.calls().length, 1, '상한 초과 결과는 자동 재시도하지 않음');
  let cur = reviewState(t).current;
  assert.equal(cur.kind, 'unavailable', '상한($2)을 넘은 $3짜리 통과 응답을 통과로 표시하지 않음');
  assert.match(cur.reason, /검토 비용 상한 초과/);
  assert.equal(cur.blocked, true);
  assert.equal(reviewState(t).costUsd, 3, '실제 관측 비용 보존');
  assert.equal(cur.attempts[0].costUsd, 3);
  assert.throws(() => s.runner.act(t.id, 'accept', {}), /필수 검토/);
  s.runner.act(t.id, 'review-retry', {});
  await s.runner.kick(t.id);
  assert.equal(s.fake.calls().length, 1, '상한을 넘은 뒤에는 부르지 않음');
  cur = reviewState(t).current;
  assert.equal(cur.kind, 'unavailable');
  assert.match(cur.reason, /검토 비용 상한에 닿아 부르지 않음/);
  assert.equal(cur.attempts.length, 1);
  assert.equal(reviewState(t).costUsd, 3);
});

test('M5-3 시연(수정 1차 차단 5): 비용 상한이 있는데 사용량(토큰)을 받지 못하면 환산 근거 없음 — 통과로 쓰지 않음', async () => {
  const s = setup({ responses: [{ ...PASS, noUsage: true }, PASS], config: { reviewUsdPerMTok: 3, reviewMaxUsd: 2 } });
  await toEnd(s.runner, s.t);
  const cur = reviewState(s.t).current;
  assert.equal(cur.kind, 'unavailable');
  assert.match(cur.reason, /비용 환산 근거/);
  assert.equal(s.fake.calls().length, 1);
});

test('M5-1(수정 1차 차단 5): 검토 비용 상한은 양수 토큰 가격이 있어야 받음 (환산 없이는 적용되지 않으므로)', () => {
  const store = new Store(tmp('todo-m5-data-'));
  const runner = new Runner({ store, agent: new FakeAgent({}), reviewer: null, templatesDir, sandbox: TEST_SANDBOX });
  assert.throws(() => runner.create({ repo: makeRepo(FILES), request: 'x', config: { review: 'codex', reviewMaxUsd: '2' } }), /토큰 가격/);
});

test('M5-3 시연(수정 1차 차단 1): 같은 검증본의 미해결 유효한 이견은 다시 검토로 우회할 수 없고, 사유 없는 수락도 막힘 — 사유 있는 이견 수용만 됨', async () => {
  const s = setup({ responses: [VALID, PASS] });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(reviewState(t).current.kind, 'valid');
  assert.throws(() => s.runner.act(t.id, 'review-retry', {}), /유효한 이견/);
  assert.equal(t.phase, 'accept_review');
  assert.equal(s.fake.calls().length, 1, '다시 검토 호출 없음');
  assert.throws(() => s.runner.act(t.id, 'accept', {}), /유효한 이견/);
  // 같은 tree에 뒤의 통과 판정이 쌓여도(예전 기록 등) 미해결 이견의 보류는 남는다
  const v = t.review.history.at(-1);
  t.review.history.push({ ...v, n: v.n + 1, kind: 'pass', reason: '통과', dissents: [], attempts: [{ kind: 'pass', reason: '통과' }] });
  assert.match(s.runner.reviewHold(t), /유효한 이견/);
  assert.ok(kinds(t).includes('review-dissent'));
  assert.equal(reviewState(t).openDissent.n, v.n);
  assert.throws(() => s.runner.act(t.id, 'review-retry', {}), /유효한 이견/);
  assert.throws(() => s.runner.act(t.id, 'accept', {}), /유효한 이견/);
  s.runner.act(t.id, 'review-accept', { text: '호출부에서 막음' });
  assert.equal(t.phase, 'done');
  assert.equal(t.review.history.find((h) => h.n === v.n).dissentAccepted.text, '호출부에서 막음', '이견 판정에 수용 사유');
  assert.equal(reviewState(t).openDissent, null);
});

test('M5-2 시연(수정 1차 차단 7): 바뀌지 않은 호출부의 실제 인용은 유효한 이견, 변경본에 없는 인용은 근거 무효', async () => {
  const MAIN = "import { add } from './add.js';\nconsole.log(add('1', 2));\n";
  const callSite = dissent({ file: 'main.js', line: 2, quote: "console.log(add('1', 2));", issue: '문자열을 넘기는 호출부가 그대로 — 결과가 "12"' });
  const a = setup({ responses: [callSite], files: { ...FILES, 'main.js': MAIN } });
  await toEnd(a.runner, a.t);
  const cur = reviewState(a.t).current;
  assert.equal(cur.kind, 'valid', dump(a.t));
  assert.equal(cur.dissents[0].changed, false);
  assert.match(cur.dissents[0].why, /바뀌지 않은 파일/);
  assert.match(a.fake.calls()[0].prompt, /변경본\(작업 폴더\)에 있는 파일/, '프롬프트도 같은 규칙');
  const ghost = dissent({ file: 'main.js', line: 2, quote: 'add(null, undefined)' });
  const b = setup({ responses: [ghost, ghost], files: { ...FILES, 'main.js': MAIN } });
  await toEnd(b.runner, b.t);
  assert.equal(reviewState(b.t).current.kind, 'invalid');
  assert.match(reviewState(b.t).current.dissents[0].why, /인용이 그 줄 근처에 없음/);
});

test('M5-5(수정 1차 차단 2): 재시도는 실제 다시 실행한 것만 — 첫 실패 뒤 바로 재계획 대기면 실패 1·재시도 0, 예전 기록은 재시도를 모름', async () => {
  const s = setup({
    responses: [],
    config: { maxFailures: 1, review: '', reviewRequired: false },
    script: {
      implement: [impl((d) => write(d, 'add.js', 'export const add = (a, b) => a - b;\n'))],
      replan: [{ reason: '다시', items: [item()], notes: '' }],
    },
  });
  await toEnd(s.runner, s.t);
  assert.equal(s.t.phase, 'plan_review', dump(s.t));
  const x = constraintTally(s.t);
  assert.equal(x.fails.verify, 1);
  assert.equal(x.retries.items, 0, '재구현이 실제로 돌지 않았음');
  assert.equal(x.retries.total, 0);
  // 예전 작업(발동 기록 없음): 실패 수를 재시도로 바꿔 채우지 않는다
  const legacy = constraintTally({ id: 'L', items: [{ id: 'T1', fails: { verify: 2 }, failures: 2 }], violations: [] });
  assert.equal(legacy.fails.verify, 2);
  assert.equal(legacy.retries.items, null);
  assert.equal(legacy.retries.known, false);
});

test('M5-5(수정 1차 차단 2): 검토 재시도는 실제로 다시 부른 호출만 센다 (자동 1 + 사용자 1)', async () => {
  const s = setup({ responses: [BAD_FILE, BAD_QUOTE, PASS] });
  await toEnd(s.runner, s.t);
  assert.equal(constraintTally(s.t).retries.review, 1);
  s.runner.act(s.t.id, 'review-retry', {});
  await s.runner.kick(s.t.id);
  assert.equal(constraintTally(s.t).retries.review, 2);
});

test('M5-3(수정 2차 차단 1): 같은 변경본의 미해결 이견 뒤에 막힌 판정이 쌓여도 "미검토로 수락"으로 우회할 수 없음 (오래된 같은 tree 이력 포함), 이견 없는 막힘은 그대로 미검토 수락', async () => {
  const s = setup({ responses: [VALID] });
  await toEnd(s.runner, s.t);
  const t = s.t;
  const v = t.review.history.at(-1);
  assert.equal(v.kind, 'valid');
  // 같은 tree: [valid, pass(오래된 기록), unavailable(막힘)]
  t.review.history.push({ ...v, n: v.n + 1, kind: 'pass', reason: '통과', dissents: [], blocked: false });
  t.review.history.push({ ...v, n: v.n + 2, kind: 'unavailable', reason: '검토 시간 초과', dissents: [], blocked: true, unreviewed: null, attempts: [{ kind: 'unavailable', reason: '검토 시간 초과' }] });
  assert.throws(() => s.runner.act(t.id, 'review-waive', { text: '장애라 미검토로' }), /유효한 이견/);
  assert.equal(t.phase, 'accept_review');
  assert.equal(t.review.history.at(-1).unreviewed, null, '미검토 기록도 남기지 않음');
  assert.throws(() => s.runner.act(t.id, 'accept', {}), /유효한 이견/);
  s.runner.act(t.id, 'review-accept', { text: '확인함' });
  assert.equal(t.phase, 'done');

  // 이견 없는 장애의 사유 있는 미검토 수락은 유지
  const u = setup({ responses: [{ exit: 3, stderr: 'down' }, { exit: 3, stderr: 'down' }] });
  await toEnd(u.runner, u.t);
  u.runner.act(u.t.id, 'review-waive', { text: 'codex 장애 — 직접 읽음' });
  assert.equal(u.t.phase, 'done');
});

test('M5-5(수정 2차 차단 2): 비용 상한에 막혀 다시 실행하지 못하면 재시도가 아님 — 상한을 올려 실제로 다시 구현할 때 1', async () => {
  const s = setup({
    responses: [],
    config: { review: '', reviewRequired: false, maxTaskUsd: 0.03 },
    script: { implement: [impl((d) => write(d, 'add.js', 'export const add = (a, b) => a - b;\n')), impl((d) => write(d, 'add.js', ADD))] },
  });
  await toEnd(s.runner, s.t);
  assert.equal(s.t.phase, 'blocked', dump(s.t));
  assert.equal(s.t.blockKind, 'budget');
  assert.equal(implCalls(s.agent), 1);
  assert.equal(constraintTally(s.t).fails.verify, 1);
  assert.equal(constraintTally(s.t).retries.items, 0, '예산에 막혀 실제 재실행이 없음');
  s.runner.act(s.t.id, 'budget', { maxTaskUsd: 1 });
  s.runner.act(s.t.id, 'resume', {});
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  assert.equal(implCalls(s.agent), 2);
  assert.equal(constraintTally(s.t).retries.items, 1);
});

test('M5-5(수정 2차 차단 2): 문서 검사 3회 실패 → 막힘 → 재개 뒤 실제 재실행도 재시도 — 6회 실행 = 재시도 5, 새 문서 단계의 첫 실행은 재시도 아님', async () => {
  const tpl = fs.readFileSync(path.join(templatesDir, 'tech-note.md'), 'utf8');
  const bad = (call) => {
    write(call.cwd, 'docs/add.md', '# 개요\n덧셈\n');
    return { summary: '일부만 씀', mismatches: [] };
  };
  const good = (call) => {
    write(call.cwd, 'docs/add.md', tpl);
    return { summary: '전부 씀', mismatches: [] };
  };
  const s = setup({
    responses: [],
    config: { review: '', reviewRequired: false, docTemplate: 'tech-note.md', docOutput: 'docs/add.md' },
    script: { docs: [bad, bad, bad, bad, bad, good] },
  });
  await toEnd(s.runner, s.t);
  assert.equal(s.t.phase, 'blocked', dump(s.t));
  assert.equal(constraintTally(s.t).retries.docs, 2, '3회 실행 = 재시도 2');
  s.runner.act(s.t.id, 'resume', {});
  await s.runner.kick(s.t.id);
  assert.equal(s.t.phase, 'accept_review', dump(s.t));
  assert.equal(s.agent.calls.filter((c) => c.stage === 'docs').length, 6);
  const x = constraintTally(s.t);
  assert.equal(x.fails.docs, 5);
  assert.equal(x.retries.docs, 5);
});

test('M5-3(수정 2차 차단 3): 예전에 저장된 가격 없는 검토 비용 상한은 실행 때도 확인 — 부르지 않고 검토 불가, 필수 검토 보류', async () => {
  const s = setup({ responses: [{ ...PASS, input: 1_000_000, outputTokens: 0 }], config: { reviewMaxUsd: 2, reviewUsdPerMTok: 3 } });
  // 수정 1차 전에 저장된 설정처럼: 상한만 있고 가격 없음
  s.t.config.reviewUsdPerMTok = '';
  await toEnd(s.runner, s.t);
  assert.equal(s.fake.calls().length, 0, '부르지 않음');
  const cur = reviewState(s.t).current;
  assert.equal(cur.kind, 'unavailable');
  assert.match(cur.reason, /토큰 가격/);
  assert.equal(cur.blocked, true);
  assert.equal(reviewState(s.t).costUsd, 0);
  assert.throws(() => s.runner.act(s.t.id, 'accept', {}), /필수 검토/);
  // 새로 저장하는 가격 없는 상한은 계속 거부
  assert.throws(() => s.runner.create({ repo: makeRepo(FILES), request: 'x', config: { review: 'codex', reviewMaxUsd: '2' } }), /토큰 가격/);
});

test('M5-2(수정 2차 차단 4): 이 작업이 지운 파일의 인용은 판정 이벤트에 "삭제된 근거"로 표시', async () => {
  const s = setup({
    responses: [dissent({ file: 'old.js', line: 2, quote: 'keep()', issue: '지운 old.js의 keep()을 부르던 곳이 남음' })],
    files: { ...FILES, 'old.js': 'a\nkeep()\n' },
    script: { implement: [impl((d) => { write(d, 'add.js', ADD); fs.rmSync(path.join(d, 'old.js')); })] },
  });
  await toEnd(s.runner, s.t);
  const cur = reviewState(s.t).current;
  assert.equal(cur.kind, 'valid', dump(s.t));
  assert.equal(cur.dissents[0].deleted, true);
  const ev = s.t.events.filter((e) => e.type === 'review' && e.stage === 'review').at(-1);
  assert.match(ev.detail, /유효 \(삭제된 근거 — 지우기 전 내용\) old\.js:2/);
});

test('M5-5(수정 1차 차단 3): 검사 범위를 정하는 설정(린트·타입 검사·테스트 명령·실행 경로)이 다르면 설정별 다른 행', () => {
  const base = { model: 'm', review: '', profile: 'node', testAll: 'node --test', testDir: 'test/', lint: 'npx eslint .', lintFix: '', typecheck: '', typecheckOn: false, maxFailures: 3, maxLintFixes: 2 };
  const task = (id, over = {}, limits = []) => ({ id, repo: '/r', createdAt: `2026-12-0${id.length}T00:00:00Z`, config: { ...base, ...over }, limits, items: [], triggers: { violations: {}, fails: {}, cases: {}, retries: {} } });
  assert.equal(constraintReport([task('a'), task('bb')], '/r').rows.length, 1, '같은 설정은 한 행');
  assert.equal(constraintReport([task('a'), task('bb', { lint: '' }, [{ kind: 'missing-check', check: 'lint', reason: '완화' }])], '/r').rows.length, 2, '린트만 다름');
  assert.equal(constraintReport([task('a'), task('bb', { lint: 'npx eslint src' })], '/r').rows.length, 2, '린트 명령 범위가 다름');
  assert.equal(constraintReport([task('a'), task('bb', { typecheckOn: true, typecheck: 'npx tsc --noEmit' })], '/r').rows.length, 2, '타입 검사');
  assert.equal(constraintReport([task('a'), task('bb', { testAll: 'node --test test/unit' })], '/r').rows.length, 2, '테스트 명령');
  assert.equal(constraintReport([task('a'), task('bb', { testDir: 'spec/' })], '/r').rows.length, 2, '실행 경로');
});

test('M5-4 시연: 검토 뒤 변경본이 바뀌면 판정 만료 → 다시 검토, 필수 검사 실패는 검토와 무관하게 남음', async () => {
  const s = setup({
    responses: [VALID, PASS],
    script: {
      'intent-revise': [{ reqs: [{ id: 'REQ-1', text: 'add(a,b)는 수 a, b의 합을 돌려준다 (문자열은 Number로 바꿈)' }], notes: '' }],
      replan: [{ reason: '문장 변경', items: [item({ verify: "grep -q 'Number(a) + Number(b)' add.js" })], notes: '' }],
      implement: [
        impl((d) => write(d, 'add.js', ADD)),
        impl((d) => write(d, 'add.js', 'export function add(a, b) {\n  return a + b; // 그대로\n}\n')), // 검증 실패
        impl((d) => write(d, 'add.js', 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n')),
      ],
    },
  });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(reviewState(t).current.kind, 'valid');
  const first = reviewState(t).current;
  // 사용자는 이견을 수용하지 않고 요구를 고쳐 수정한다 (자동 재구현이 아니라 사용자 경로)
  s.runner.act(t.id, 'req-change');
  await s.runner.kick(t.id);
  s.runner.act(t.id, 'req-revise', { text: '문자열은 수로 바꿔서 더하기' });
  await s.runner.kick(t.id);
  const dr = t.reqs.draft;
  s.runner.act(t.id, 'req-adopt', { id: 'REQ-1', adopt: true, rev: dr.rev, token: dr.pending.token });
  s.runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await s.runner.kick(t.id);
  s.runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  await s.runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', dump(t));
  // 필수 검사 실패는 그대로 기록에 남음 (이전 판정이 덮지 않음)
  const t1 = t.items.find((i) => i.id === 'T1');
  assert.equal(t1.fails.verify, 1);
  assert.ok(t.events.some((e) => e.type === 'fail' && e.stage === 'verify'));
  assert.equal(constraintTally(t).fails.verify, 1);
  // 판정 만료 → 새 변경본으로 다시 검토
  assert.equal(s.fake.calls().length, 2);
  assert.match(s.fake.calls()[1].prompt, /Number\(a\) \+ Number\(b\)/);
  const r = reviewState(t);
  assert.equal(r.current.kind, 'pass');
  assert.equal(r.current.tree, t.checkpoints.at(-1).tree);
  assert.notEqual(r.current.tree, first.tree);
  const old = r.history.find((h) => h.tree === first.tree);
  assert.ok(old.expired, '이전 판정은 만료');
  assert.match(old.expired.reason, /변경본/);
  assert.ok(t.events.some((e) => /판정 만료/.test(e.summary || '')));
  assert.ok(!kinds(t).includes('review-dissent'), '만료된 이견은 보류 예외가 아님');
  s.runner.act(t.id, 'accept', {});
  assert.equal(t.phase, 'done');
});

test('M5-4 단위: 변경본(마지막 검증본)이 판정 tree와 다르면 만료로 보고 수락을 거부', async () => {
  const s = setup({ responses: [PASS] });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(reviewState(t).current.expired, false);
  // 판정 뒤 검증본이 하나 더 생긴 상황 (예: 이전 실행의 기록과 섞임)
  t.checkpoints = [...t.checkpoints, { ...t.checkpoints.at(-1), n: t.checkpoints.length + 1, tree: '0'.repeat(40) }];
  assert.equal(reviewState(t).current.expired, true);
  assert.throws(() => s.runner.act(t.id, 'accept', {}), /만료/);
  assert.ok(kinds(t).includes('review-expired'));
});

test('M5-1 시연: 검토가 격리 공간을 바꾸면 되돌리고 검토 불가로 분류', async () => {
  const s = setup({ responses: [{ ...PASS, touch: 'codex-note.txt' }, PASS] });
  await toEnd(s.runner, s.t);
  const t = s.t;
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(fs.existsSync(path.join(t.workspace.path, 'codex-note.txt')), false, '되돌림');
  const cur = reviewState(t).current;
  assert.equal(cur.kind, 'pass', '재시도에서 통과');
  assert.equal(cur.attempts[0].kind, 'unavailable');
  assert.match(cur.attempts[0].reason, /격리 공간을 바꿈/);
});

test('M5-1: 검토 백엔드 설정 — 알 수 없는 백엔드·필수인데 꺼짐은 거절, 저장소 설정으로 남음, 꺼져 있으면 검토 없이 수락 대기', async () => {
  const s = setup({ responses: [], config: { review: '', reviewRequired: false } });
  await toEnd(s.runner, s.t);
  assert.equal(s.t.phase, 'accept_review');
  assert.equal(s.fake.calls().length, 0);
  assert.equal(reviewState(s.t).enabled, false);
  assert.throws(() => s.runner.create({ repo: makeRepo(FILES), request: 'x', config: { review: 'gemini' } }), /review/);
  assert.throws(() => s.runner.create({ repo: makeRepo(FILES), request: 'x', config: { review: '', reviewRequired: true } }), /필수/);
  assert.throws(() => s.runner.create({ repo: makeRepo(FILES), request: 'x', config: { review: 'codex', reviewMaxUsd: '-1' } }), /검토 비용 상한/);
  const repo = makeRepo(FILES);
  const t2 = s.runner.create({ repo, request: 'x', config: { review: 'codex', reviewRequired: true, reviewModel: 'gpt-y', reviewMaxUsd: '1.5', reviewUsdPerMTok: '2' } });
  await s.runner.settled(t2.id);
  const rc = s.store.repoConfig(repo);
  assert.equal(rc.review, 'codex');
  assert.equal(rc.reviewRequired, true);
  assert.equal(rc.reviewModel, 'gpt-y');
  assert.equal(rc.reviewMaxUsd, 1.5);
});

test('M5-1 시연: 검토 중 중단하면 codex 프로세스 그룹(손자 포함)을 종료하고 끝난 뒤 중단 완료 (M2 중단 규칙)', async () => {
  const s = setup({ responses: [{ hang: true, child: true }], config: { reviewTimeoutSec: 60 } });
  const { runner, t } = s;
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  const p = runner.kick(t.id);
  for (let i = 0; i < 1200 && !fs.existsSync(path.join(s.fake.dir, 'child.pid')); i++) await sleep(25);
  assert.equal(t.phase, 'review', dump(t));
  assert.ok(t.procs.some((x) => x.kind === 'review'), '검토 프로세스 그룹을 기록');
  const child = Number(fs.readFileSync(path.join(s.fake.dir, 'child.pid'), 'utf8'));
  const t0 = Date.now();
  runner.act(t.id, 'abort');
  await p;
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(t.phase, 'aborted', dump(t));
  assert.deepEqual(t.procs, []);
  for (let i = 0; i < 50 && alive(child); i++) await sleep(20);
  assert.equal(alive(child), false, '손자 프로세스도 끝남');
  assert.ok(t.events.some((e) => e.type === 'late' && e.stage === 'review'), '중단된 검토의 응답은 상태에 반영하지 않음');
});

test('M5-1: 서버는 실행기에 검토 백엔드가 없을 때만(undefined) codex exec 백엔드를 붙이고, 넘긴 백엔드·null은 그대로 둔다 (부르지 않음)', () => {
  const store = new Store(tmp('todo-m5-data-'));
  const agent = new FakeAgent({});
  const ui = path.join(root, 'ui');
  const r1 = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  createServer({ store, runner: r1, uiDir: ui, templatesDir });
  assert.ok(r1.reviewer instanceof CodexReviewer);
  assert.equal(r1.reviewer.bin, process.env.LOGPOSE_CODEX_BIN || 'codex');
  const fake = fakeCodex([]);
  const r2 = new Runner({ store, agent, reviewer: reviewerOf(fake), templatesDir, sandbox: TEST_SANDBOX });
  createServer({ store, runner: r2, uiDir: ui, templatesDir });
  assert.equal(r2.reviewer.bin, fake.bin);
  const r3 = new Runner({ store, agent, reviewer: null, templatesDir, sandbox: TEST_SANDBOX });
  createServer({ store, runner: r3, uiDir: ui, templatesDir });
  assert.equal(r3.reviewer, null);
});

test('M5-1: 검토 백엔드가 없으면(실행기에 주지 않음) 검토 불가로 분류하고 부르지 않음', async () => {
  const fake = fakeCodex([]);
  const repo = makeRepo(FILES);
  const agent = new FakeAgent({ intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'add.js', ADD))] });
  const runner = new Runner({ store: new Store(tmp('todo-m5-data-')), agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: '덧셈', config: { review: 'codex', reviewRequired: true } });
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review');
  assert.equal(reviewState(t).current.kind, 'unavailable');
  assert.match(reviewState(t).current.reason, /검토 백엔드가 없음/);
  assert.equal(fake.calls().length, 0);
});

// ───────────── 5. 제약 기록 ─────────────

test('M5-5 단위: 고정 회귀 사례 — 실패 재현 → 통과로 끝난 케이스', () => {
  const t = {
    id: 'X',
    repo: '/r',
    items: [
      { id: 'T1', reqs: ['REQ-1'], stage: 'done', evidence: { type: 'fail-to-pass', red: [{ id: 'test/a.test.js › add', file: 'test/a.test.js', name: 'add' }], green: [] }, doneAt: '2026-12-14T00:00:00Z' },
      { id: 'T2', reqs: ['REQ-2'], stage: 'done', evidence: { type: 'check-command', cmd: 'x', code: 0 } },
      { id: 'T3', reqs: ['REQ-3'], stage: 'verify', evidence: null },
    ],
  };
  assert.deepEqual(regressionCases(t), [{ task: 'X', item: 'T1', reqs: ['REQ-1'], case: 'test/a.test.js › add', file: 'test/a.test.js', at: '2026-12-14T00:00:00Z' }]);
});

test('M5-5 시연: 검사별 발동(변경 검사 위반·보호 파일·판정 실패 종류·검토 이견)·누락·재시도·비용을 작업·저장소 단위로, 설정별 같은 표로 집계', async () => {
  const store = new Store(tmp('todo-m5-data-'));
  const a = setup({
    store,
    responses: [VALID],
    script: {
      implement: [
        impl((d) => {
          write(d, 'add.js', ADD);
          write(d, 'package.json', '{"name":"x"}\n'); // 보호 파일 → 되돌림 + 실패
          write(d, 'b.js', 'x(); // eslint-disable-line\n'); // 우회 표시
        }),
        impl((d) => {
          write(d, 'add.js', ADD);
          fs.rmSync(path.join(d, 'b.js'), { force: true });
        }),
      ],
    },
    config: { model: 'claude-opus-5-5' },
  });
  await toEnd(a.runner, a.t);
  assert.equal(a.t.phase, 'accept_review', dump(a.t));
  a.runner.act(a.t.id, 'reject', { text: '음수 입력 테스트가 없음' });
  const ta = constraintTally(a.t);
  assert.equal(ta.violations.protected, 1);
  assert.equal(ta.violations.suppression, 1);
  assert.ok(ta.fails.implement >= 1, JSON.stringify(ta.fails));
  assert.equal(ta.review.valid, 1);
  // 수정 1차(차단 2): 구현 실패 1회 뒤 실제로 구현을 다시 돌림 → 재시도 1
  assert.equal(ta.retries.items, 1);
  assert.equal(ta.retries.known, true);
  assert.equal(ta.missed.length, 1);
  assert.equal(ta.missed[0].reason, '음수 입력 테스트가 없음');
  assert.ok(ta.costUsd > 0);
  // 같은 저장소, 다른 모델·검토 끔 (모델 교체 전후 비교)
  const agentB = new FakeAgent({ intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'add.js', ADD))] });
  const runnerB = new Runner({ store, agent: agentB, reviewer: reviewerOf(fakeCodex([])), templatesDir, sandbox: TEST_SANDBOX });
  const b = runnerB.create({ repo: a.repo, request: '덧셈', config: { model: 'claude-sonnet-5-5', review: '', reviewRequired: false } });
  await toEnd(runnerB, b);
  runnerB.act(b.id, 'accept', {});
  const rep = constraintReport(store.list(), a.repo);
  assert.equal(rep.repo, a.repo);
  assert.equal(rep.rows.length, 2, '설정(모델·검토·제약)별 행');
  const [ra, rb] = rep.rows;
  assert.match(ra.setup.label, /claude-opus-5-5/);
  assert.match(ra.setup.label, /codex:gpt-test \(필수\)/);
  assert.match(rb.setup.label, /claude-sonnet-5-5/);
  assert.match(rb.setup.label, /검토 없음/);
  assert.equal(ra.tasks, 1);
  assert.equal(ra.missed, 1, '누락 = 사용자 반려로 드러난 문제');
  assert.equal(rb.missed, 0);
  assert.equal(ra.violations.protected, 1);
  assert.equal(ra.review.valid, 1);
  assert.ok(ra.retries >= 1);
  assert.equal(rb.retries, 0);
  assert.ok(ra.costUsd > 0 && rb.costUsd > 0);
  assert.equal(rep.totals.tasks, 2);
  assert.deepEqual(rep.missed.map((m) => m.reason), ['음수 입력 테스트가 없음']);
  // 다른 저장소의 작업은 섞이지 않음
  assert.equal(constraintReport(store.list(), '/nowhere').rows.length, 0);
  // 화면용 API: 작업 상세에 판정·제약 기록, 저장소 단위 집계
  const server = createServer({ store, runner: runnerB, uiDir: path.join(root, 'ui'), templatesDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (u) =>
    new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${server.address().port}${u}`, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve(JSON.parse(body)));
      }).on('error', reject);
    });
  try {
    const d = await get(`/api/tasks/${a.t.id}`);
    assert.equal(d.review.current.kind, 'valid');
    assert.equal(d.constraints.violations.protected, 1);
    assert.equal(d.constraintReport.rows.length, 2);
    const g = await get(`/api/constraints?repo=${encodeURIComponent(a.repo)}`);
    assert.equal(g.rows.length, 2);
  } finally {
    server.close();
  }
});
