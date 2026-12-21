// V3 완료 조건 1~3: 실제 CLI 인수(받아 둔 --help), 실제 출력(받아 둔 stream-json·JSONL) 해석, 화면 줄 변환.
// 고정 입력은 test/fixtures에 있다(로컬 경로·사용자 이름·세션 id는 자리표시자). 실제 claude·codex·네트워크는 부르지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeArgs, codexArgs, parseClaude, parseCodex, runAgent } from '../src/agents.js';
import { toLines } from '../src/events.js';
import { buildPrompt, schemaFor, validateResult } from '../src/prompts.js';
import { taskFile, tmpdir } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(here, 'fixtures');
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
const ROLES = ['impl', 'fix', 'rev1', 'rev2', 'med'];

// 받아 둔 호출의 조건 표: C1 하나(review)
const TASK = { conditions: [{ id: 'C1', text: 'add.js가 두 수의 합을 돌려준다', verify: 'review' }] };
// brief는 A2에서 스키마에 더한 필드라 받아 둔 출력에 손으로 넣었다(나머지는 받은 그대로)
const RESULT = (brief, evidence) => ({ verdict: 'pass', conditions: [{ id: 'C1', status: 'met', brief, evidence }], findings: [] });
const CLAUDE_RESULT = RESULT('함수가 두 수의 합을 그대로 돌려준다', 'add.js:1 `export const add = (a, b) => a + b;` 는 두 수의 합을 돌려준다. 코드를 읽어 판정했고 실행하지는 않았다. `git add -A`는 권한 거부되어 그대로 두었다.');
const CODEX_RESULT = RESULT('함수가 두 수의 합을 반환한다', 'add.js 1행의 add 함수는 두 수의 합인 `a + b`를 반환한다.');

/** 도움말에서 플래그 이름 집합 (`-p, --print`, `--allowedTools, --allowed-tools <tools...>` 꼴) */
function helpFlags(text) {
  const out = new Set();
  for (const l of text.split('\n')) {
    const m = /^\s{2,}((?:-{1,2}[\w-]+(?:,\s*)?)+)/.exec(l);
    if (m) for (const f of m[1].split(/,\s*/)) out.add(f.trim());
  }
  return out;
}
const usedFlags = (args) => args.filter((a) => /^-{1,2}[a-zA-Z][\w-]*$/.test(a));

test('V3-1: 어댑터가 쓰는 claude 플래그가 실제 claude --help에 모두 있고 값이 허용 범위', () => {
  const help = fixture('claude-help.txt');
  const flags = helpFlags(help);
  const schema = schemaFor('impl');
  for (const role of ROLES) {
    const args = claudeArgs({ role, model: 'claude-sonnet-5-5', effort: 'low', schema });
    for (const f of usedFlags(args)) assert.ok(flags.has(f), `${role}: ${f}가 claude --help에 없음`);
  }
  // 값: 출력 형식·권한 모드·effort 단계는 도움말의 선택지 안
  assert.match(help, /--output-format <format>[\s\S]*?"stream-json"/);
  assert.match(help, /--permission-mode <mode>[\s\S]*?"dontAsk"/);
  assert.match(help, /--effort <level>[\s\S]*?\(low, medium, high, xhigh, max\)/);
  assert.match(help, /--json-schema <schema>[\s\S]*?only works with --print/);
  assert.match(help, /--tools <tools\.\.\.>/);
  assert.match(help, /--disallowedTools, --disallowed-tools <tools\.\.\.>/);
});

test('V3-1: 어댑터가 쓰는 codex exec 플래그가 실제 codex exec --help에 모두 있고 샌드박스 값이 허용 범위', () => {
  const help = fixture('codex-exec-help.txt');
  const flags = helpFlags(help);
  for (const role of ROLES) {
    const args = codexArgs({ role, model: 'gpt-6.2-sol', effort: 'low', cwd: '/w', schemaFile: '/s.json', outFile: '/o.txt' });
    assert.equal(args[0], 'exec');
    for (const f of usedFlags(args)) assert.ok(flags.has(f), `${role}: ${f}가 codex exec --help에 없음`);
    const s = args[args.indexOf('-s') + 1];
    assert.match(help, new RegExp(`possible values: [^\\]]*\\b${s}\\b`), `${role}: 샌드박스 ${s}`);
    assert.equal(args.at(-1), '-', '지시문은 표준 입력으로');
  }
  assert.match(help, /instructions are read from stdin/);
  assert.match(help, /-o, --output-last-message <FILE>/);
});

test('V3-2: parseClaude — 실제 stream-json에서 구조화 반환·비용·토큰·세션 id', () => {
  const p = parseClaude(fixture('claude-stream.jsonl'));
  assert.equal(p.found, true);
  assert.equal(p.isError, false);
  assert.deepEqual(p.output, CLAUDE_RESULT);
  assert.equal(p.usd, 0.0564538);
  // 입력 = input 6 + cache_creation 12582 + cache_read 20838
  assert.deepEqual(p.tokens, { input: 33426, output: 403 });
  assert.equal(p.sessionId, '<claude-session>');
  // rechecks는 L5에서 더한 필드라 받아 둔 출력에 없다 (1회차는 빈 배열)
  assert.deepEqual(validateResult('rev1', { ...p.output, rechecks: [] }, { task: TASK, round: 1, reviewer: 1 }).ok, true);
});

test('V3-2: parseCodex — 실제 JSONL(앞의 경고 문장 포함)과 -o 파일에서 반환·토큰·스레드 id, 비용은 미상', () => {
  const p = parseCodex(fixture('codex-exec.jsonl'), fixture('codex-exec.out.json'));
  assert.deepEqual(p.output, CODEX_RESULT);
  // input_tokens에 cached_input_tokens가 포함돼 있다(더하지 않는다)
  assert.deepEqual(p.tokens, { input: 74551, output: 200 });
  assert.equal(p.sessionId, '<codex-thread>');
  assert.equal(p.usd, null);
  assert.deepEqual(validateResult('rev2', { ...p.output, rechecks: [] }, { task: TASK, round: 1, reviewer: 2 }).ok, true);
  // -o 파일이 없으면 반환 없음
  assert.equal(parseCodex(fixture('codex-exec.jsonl'), null).output, undefined);
});

/** 받아 둔 출력을 재생하는 가짜 바이너리로 runAgent 전체 경로 */
function replayBins(root) {
  const bin = path.join(root, 'replay');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'replay-agent.js')}" "$@"\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

test('V3-2: runAgent — 실제 출력 재생으로 claude·codex 호출 결과가 엔진이 쓰는 모양', async () => {
  const root = tmpdir();
  const bin = replayBins(root);
  const args = path.join(root, 'args.json');
  process.env.LOGPOSE_CLAUDE_BIN = bin;
  process.env.LOGPOSE_CODEX_BIN = bin;
  process.env.REPLAY_ARGS = args;

  process.env.REPLAY_STDOUT = path.join(FIX, 'claude-stream.jsonl');
  const c = await runAgent({
    kind: 'claude',
    role: 'rev1',
    model: 'claude-sonnet-5-5',
    effort: 'low',
    cwd: root,
    prompt: 'p',
    schema: schemaFor('rev1'),
    files: { log: path.join(root, 'c.log') },
    timeoutMs: 30_000,
  });
  assert.equal(c.failed, null);
  assert.equal(c.exit, 0);
  assert.deepEqual(c.output, CLAUDE_RESULT);
  assert.equal(c.usd, 0.0564538);
  assert.deepEqual(c.tokens, { input: 33426, output: 403 });
  assert.equal(c.sessionId, '<claude-session>');
  assert.equal(fs.readFileSync(path.join(root, 'c.log'), 'utf8'), fixture('claude-stream.jsonl'), '로그 파일에 원문 그대로');

  process.env.REPLAY_STDOUT = path.join(FIX, 'codex-exec.jsonl');
  process.env.REPLAY_OUT = path.join(FIX, 'codex-exec.out.json');
  const x = await runAgent({
    kind: 'codex',
    role: 'rev2',
    model: 'gpt-6.2-sol',
    cwd: root,
    prompt: 'p',
    schema: schemaFor('rev2'),
    files: { log: path.join(root, 'x.log'), schema: path.join(root, 'x.schema.json'), out: path.join(root, 'x.out.txt') },
    timeoutMs: 30_000,
  });
  assert.equal(x.failed, null);
  assert.deepEqual(x.output, CODEX_RESULT);
  assert.equal(x.usd, null);
  assert.deepEqual(x.tokens, { input: 74551, output: 200 });
  assert.equal(x.sessionId, '<codex-thread>');
  const argv = JSON.parse(fs.readFileSync(args, 'utf8'));
  assert.equal(argv[argv.indexOf('--output-schema') + 1], path.join(root, 'x.schema.json'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'x.schema.json'), 'utf8')), schemaFor('rev2'));
});

test('V3-3: 실제 claude stream-json → 빈 줄 없이 시작·도구 호출·결과·권한 거부·끝, 시스템 이벤트에도 시각', () => {
  const ls = toLines(fixture('claude-stream.jsonl'));
  for (const l of ls) assert.ok(String(l.text).trim(), `빈 줄: ${JSON.stringify(l)}`);
  const texts = ls.map((l) => l.text);
  assert.ok(texts.includes('시작 · claude-sonnet-5-5 · 세션 <claude-session>'));
  assert.ok(texts.includes('› Bash $ ls'));
  assert.ok(texts.includes('← 결과 add.js'));
  assert.ok(texts.includes('› Bash $ git add -A'));
  assert.ok(texts.includes('← 오류 Permission to use Bash with command git add -A has been denied.'));
  assert.ok(texts.includes('› Read <repo>/add.js'));
  assert.ok(texts.some((t) => t.startsWith('› StructuredOutput {"verdict":"pass"')));
  assert.equal(texts.at(-1), '끝 · success · $0.06 · 입력 33426 / 출력 403');
  // 권한 거부는 사람이 읽는 줄로 (도구 이름과 거부 문장)
  const denied = ls.find((l) => l.text.startsWith('권한 거부'));
  assert.deepEqual(denied && [denied.kind, denied.text], ['error', '권한 거부 · Bash: Permission to use Bash with command git add -A has been denied.']);
  // 실제 시스템 이벤트의 시각 필드는 written_at
  assert.equal(ls.find((l) => l.kind === 'start').t, '2026-12-14T17:11:26.434Z');
  assert.ok(ls.filter((l) => l.kind === 'tool').every((l) => typeof l.t === 'string'));
});

test('V3-3: 실제 codex JSONL → 빈 줄 없이 경고 원문·시작·메시지·명령·결과·토큰', () => {
  const ls = toLines(fixture('codex-exec.jsonl'));
  for (const l of ls) assert.ok(String(l.text).trim(), `빈 줄: ${JSON.stringify(l)}`);
  const pairs = ls.map((l) => [l.kind, l.text]);
  assert.equal(pairs[0][0], 'text');
  assert.match(pairs[0][1], /^WARNING: This thread is configured to ask a human for approval/);
  const after = pairs.slice(pairs.findIndex(([k]) => k === 'start'));
  assert.deepEqual(after.slice(0, 2), [
    ['start', '시작 · 스레드 <codex-thread>'],
    ['message', 'logpose 스킬 지침을 확인하고, 요청한 두 명령을 순서대로 한 번씩 실행하겠습니다.'],
  ]);
  for (const cmd of ["/bin/zsh -lc ls", "/bin/zsh -lc 'git add -A'", "/bin/zsh -lc 'cat add.js'"]) assert.ok(after.some(([k, t]) => k === 'tool' && t === `› $ ${cmd}`), cmd);
  assert.ok(after.some(([k, t]) => k === 'tool-result' && t === '← exit 0 · add.js'));
  assert.ok(after.some(([k, t]) => k === 'message' && t.startsWith('{ "verdict": "pass"')));
  assert.deepEqual(after.at(-1), ['usage', '턴 끝 · 입력 74551 / 출력 200']);
});

test('V3 실행 결함: 지시문이 앱 밖 logpose 스킬·lp를 쓰지 말라고 알린다 (실제 codex가 지시문의 "logpose"로 전역 스킬을 읽음)', () => {
  const task = taskFile('/r');
  for (const role of ROLES) {
    const p = buildPrompt(role, { task: { ...task, nonScope: [] }, round: role === 'fix' ? 2 : 1, fixes: [], check: { exit: 0, pass: true, tail: '' }, work: { summary: '' }, reviews: { rev1: {}, rev2: {} } });
    assert.match(p, /^\[logpose role=/, '첫 줄 표지는 그대로 (가짜 에이전트가 읽음)');
    assert.match(p, /logpose 스킬.*읽거나 쓰지 않는다/);
  }
});
