#!/usr/bin/env node
// 가짜 claude·codex. 첫 인수가 exec면 codex, 아니면 claude 흉내.
// 지시문 첫 줄 [logpose role=… round=… attempt=… (team=…)]으로 역할을 알고, FAKE_SCENARIO(JSON)에서
// 팀 호출이면 `역할:팀:회차:attempt` → `역할:팀:회차` → `역할:팀`을 먼저, 그다음(팀 없는 호출도) `역할:회차:attempt` → `역할:회차` → `역할` 순으로 응답을 찾는다.
// 진행 요약이 아닌 호출은 끝날 때 FAKE_ARGS 옆 `<FAKE_ARGS>.times`에 { role, team, round, attempt, start, end, pid } 한 줄을 남긴다(동시 실행 시험용).
// 계획 반환에 teams가 빠져 있으면 모든 review 조건을 맡은 한 팀으로 채운다(팀 나누기 전 시나리오를 그대로 쓰게).
// 응답: { result, raw, write:{상대경로:내용}, writeAbs:{절대경로:내용}, child:pid기록경로, sleepMs, delayStartMs, usd, exit, isError, subtype, errors, noBrief,
//        tryWrite:{상대경로:내용}(실패해도 계속), tryShell:셸 명령(하위 프로세스, 실패해도 계속), ls(호출 기록에 cwd의 항목 목록),
//        ticks:[{ afterMs, text?, bash?:{ command, description?, out?, error? } }](시간을 두고 내는 활동) }
// 진행 요약(role=sum)은 '작업 중' 메시지를 내지 않고, 호출 기록에 시작 시각(t)·pid를, 끝날 때 { role:'sum', end, pid } 줄을 남긴다.
// result에 한 줄 요약(brief)이 빠져 있으면 원문으로 채워 낸다(시나리오마다 되풀이해 쓰지 않게). noBrief면 받은 그대로 낸다.
// 충돌 해결 반환에 resolutions가 빠져 있으면 지시문의 충돌 파일마다 한 항목으로 채운다.
// 검증 반환에 rechecks가 빠져 있으면 지시문의 지난 회차 수정 항목마다 unknown 한 항목으로 채운다.
// 검증 지적의 goalImpact·goalWhy는 채우지 않는다(시나리오가 쓴 그대로: 목표 없는 작업은 빼고, 목표 있는 작업은 쓴다).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const codex = argv[0] === 'exec';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const m = /^\[logpose role=(\w+) round=(\d+) attempt=(\d+)(?: team=([^\]\s]+))?\]/.exec(prompt) || [];
const [role, round, attempt, team] = [m[1], m[2], m[3], m[4] ?? null];
const t0 = Date.now();
const sc = JSON.parse(fs.readFileSync(process.env.FAKE_SCENARIO, 'utf8'));
const entry = (team ? (sc[`${role}:${team}:${round}:${attempt}`] ?? sc[`${role}:${team}:${round}`] ?? sc[`${role}:${team}`]) : undefined) ?? sc[`${role}:${round}:${attempt}`] ?? sc[`${role}:${round}`] ?? sc[role];
if (entry?.delayStartMs) await sleep(entry.delayStartMs); // 시작(호출 기록)이 늦는 가짜

// 진행 요약(sum)은 시작 시각·프로세스 번호도 남기고, 끝날 때 { role:'sum', end } 줄을 하나 더 남긴다 (간격·겹침·정리 시험용)
const sumRole = role === 'sum';
if (process.env.FAKE_ARGS) {
  const ls = entry?.ls ? { ls: fs.readdirSync('.').sort() } : {};
  const extra = sumRole ? { t: Date.now(), pid: process.pid } : {};
  fs.appendFileSync(process.env.FAKE_ARGS, `${JSON.stringify({ kind: codex ? 'codex' : 'claude', argv, role, round: Number(round), attempt: Number(attempt), ...(team ? { team } : {}), cwd: process.cwd(), prompt, ...ls, ...extra })}\n`);
}
if (!entry) {
  process.stderr.write(`시나리오에 ${role}:${round}:${attempt} 응답이 없음\n`);
  process.exit(3);
}

const session = `fake-${role}-${round}-${attempt}`;
if (codex) out({ type: 'thread.started', thread_id: session });
else out({ type: 'system', subtype: 'init', session_id: session });

for (const [p, c] of Object.entries(entry.write || {})) {
  fs.mkdirSync(path.dirname(p) || '.', { recursive: true });
  fs.writeFileSync(p, c);
}
for (const [p, c] of Object.entries(entry.writeAbs || {})) fs.writeFileSync(p, c);
// 쓰기 시도: 실패해도 계속한다
for (const [p, c] of Object.entries(entry.tryWrite || {})) {
  try {
    fs.writeFileSync(p, c);
  } catch {}
}
if (entry.tryShell) spawnSync('/bin/sh', ['-c', entry.tryShell], { stdio: 'ignore' });
if (entry.child) {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(entry.child, JSON.stringify({ leader: process.pid, child: c.pid }));
}
if (!sumRole) {
  if (codex) out({ type: 'item.completed', item: { type: 'agent_message', text: '작업 중' } });
  else out({ type: 'assistant', message: { content: [{ type: 'text', text: '작업 중' }] } });
}
// 활동을 시간을 두고 낸다: ticks [{ afterMs(앞 활동 뒤 기다림), text?(메시지), bash?{ command, description?, out?, error? } }]
let tickN = 0;
for (const k of entry.ticks || []) {
  if (k.afterMs) await sleep(k.afterMs);
  const at = new Date().toISOString();
  if (k.text) out({ type: 'assistant', timestamp: at, message: { content: [{ type: 'text', text: k.text }] } });
  if (k.bash) {
    const id = `tk${++tickN}`;
    out({ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: k.bash.command, ...(k.bash.description ? { description: k.bash.description } : {}) } }] } });
    out({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !!k.bash.error, content: k.bash.out ?? '' }] } });
  }
}
if (entry.sleepMs) await sleep(entry.sleepMs);
if (sumRole && process.env.FAKE_ARGS) fs.appendFileSync(process.env.FAKE_ARGS, `${JSON.stringify({ role: 'sum', end: Date.now(), pid: process.pid })}\n`);
if (!sumRole && process.env.FAKE_ARGS) fs.appendFileSync(`${process.env.FAKE_ARGS}.times`, `${JSON.stringify({ role, team, round: Number(round), attempt: Number(attempt), start: t0, end: Date.now(), pid: process.pid })}\n`);

/** 역할별 반환의 빠진 brief를 원문으로 채운다. 배열이 아닌 필드(형식 오류 시험)는 그대로 둔다 */
function withBrief(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return r;
  const each = (xs, from) => (Array.isArray(xs) ? xs.map((x) => (x && typeof x === 'object' ? { brief: String(x[from] ?? ''), ...x } : x)) : xs);
  if (role === 'plan') return Object.hasOwn(r, 'teams') ? r : { ...r, teams: [{ name: 'main', conditions: reviewIds(), files: [], why: '나누지 않음' }] };
  if (role === 'sum') return r; // 계획·진행 요약 반환에는 brief가 없다
  if (role === 'resolve') return { brief: String(r.summary ?? ''), resolutions: conflictPaths().map((p) => ({ path: p, how: '두 팀 것을 함께 살림' })), ...r };
  if (role === 'impl' || role === 'fix') return { brief: String(r.summary ?? ''), ...r };
  if (role === 'med') return { brief: String(r.summary ?? ''), ...r, decisions: each(r.decisions, 'reason'), fixes: each(r.fixes, 'instruction') };
  return { rechecks: prevFixes().map((x) => ({ fix: x.id, status: 'unknown', evidence: '' })), ...r, conditions: each(r.conditions, 'evidence'), findings: each(r.findings, 'text') };
}
/** 지시문 완료 조건 표의 review 조건 id */
function reviewIds() {
  return [...prompt.matchAll(/^- (\S+) \[review\] /gm)].map((x) => x[1]);
}
/** 충돌 해결 지시문의 충돌 파일 경로 */
function conflictPaths() {
  const part = /\n충돌 파일:\n([\s\S]*?)\n팀별 요약:/.exec(prompt)?.[1] ?? '';
  return [...part.matchAll(/^- (.+?) — .* \(팀 [^)]*\)$/gm)].map((x) => x[1]);
}
/** 검증 지시문의 지난 회차 수정 항목 [{id, …}] (없으면 []) */
function prevFixes() {
  const mm = /## 지난 회차 수정 재확인 \(.*\n.*\n(\[[\s\S]*?\n\])/.exec(prompt);
  return mm ? JSON.parse(mm[1]) : [];
}
// 진행 요약의 반환 글의 {call}은 지시문의 대상 호출 번호로 바꾼다 (검증 둘이 함께 돌 때 칸마다 자기 요약인지 보는 시험용)
const callNo = /호출 #(\d+)/.exec(prompt)?.[1] ?? '?';
const sumOut = (r) => (sumRole && r !== undefined ? JSON.parse(JSON.stringify(r).replaceAll('{call}', callNo)) : r);
const result = sumOut(entry.noBrief ? entry.result : withBrief(entry.result));
const text = entry.raw !== undefined ? entry.raw : JSON.stringify(result);
if (codex) {
  const o = argv[argv.indexOf('-o') + 1];
  if (entry.exit) process.exit(entry.exit);
  fs.writeFileSync(o, text);
  out({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } });
} else {
  out({
    type: 'result',
    subtype: entry.subtype ?? (entry.isError ? 'error_during_execution' : 'success'),
    ...(entry.errors ? { errors: entry.errors } : {}),
    is_error: !!entry.isError,
    result: text, // 실제 claude도 --json-schema일 때 result에 같은 JSON 글을 넣는다 (test/fixtures/claude-stream.jsonl)
    structured_output: entry.raw !== undefined ? undefined : result,
    total_cost_usd: entry.usd ?? 0.01,
    session_id: session,
    usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 5, output_tokens: 7 },
  });
}
process.exit(entry.exit || 0);
