#!/usr/bin/env node
// 패인 안의 실행기 (panes.js가 패인의 셸에 보낸다): <base>.spec의 명령을 runProcess로 돌리고, 사람이 볼 줄을 화면에 내고, 반환을 <base>.result에 쓴다.
// 에이전트 원문(JSON 이벤트)은 전처럼 로그 파일에 남고 화면에는 읽을 수 있는 줄만, 검사·린트 명령은 출력 그대로 나온다.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { toLines } from './events.js';
import { writeWhole } from './panes.js';
import { processAlive, runProcess } from './proc.js';

const base = process.argv[2];
let spec;
try {
  fs.renameSync(`${base}.spec`, `${base}.spec.taken`);
  spec = JSON.parse(fs.readFileSync(`${base}.spec.taken`, 'utf8'));
  fs.rmSync(`${base}.spec.taken`, { force: true });
} catch {
  console.log('logpose: 이 호출은 이미 시작했거나 취소됨');
  process.exit(1);
}
writeWhole(`${base}.live`, JSON.stringify({ pid: process.pid }));

// 환경: 서버의 것 그대로 + 이 패인의 HERDR_ 값
for (const k of Object.keys(process.env)) if (!k.startsWith('HERDR_')) delete process.env[k];
const { env, ...opts } = spec.opts;
Object.assign(process.env, env);

const ctl = new AbortController();
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => ctl.abort());
process.stdout.on('error', () => {}); // 패인이 닫혀 화면이 사라져도 정리와 결과 쓰기는 마친다

const agent = spec.kind === 'claude' || spec.kind === 'codex';
const paint = (code, s) => `\x1b[${code}m${s}\x1b[0m`;
const say = (s) => process.stdout.write(`${s}\n`);
// 에이전트 글에 섞인 제어 문자가 패인을 흐트러뜨리지 않게
const plain = (s) => s.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const HIDE = new Set(['event', 'thinking']);
const COLOR = { tool: 36, 'tool-result': 90, error: 31, end: 90, start: 90 };

/** Herdr 옆 목록에 이 패인의 에이전트가 일하는 중으로 보이게 (못 해도 그만) */
const report = (args) =>
  new Promise((resolve) => {
    if (!agent || !process.env.HERDR_PANE_ID) return resolve();
    execFile(process.env.HERDR_BIN_PATH || 'herdr', ['pane', args[0], process.env.HERDR_PANE_ID, '--source', 'logpose', '--agent', spec.kind, ...args.slice(1)], { timeout: 3000 }, () => resolve());
  });

say(`\n${paint(1, `── ${plain(spec.title)} ──`)}`);
if (!agent) say(paint(36, `$ ${opts.args.at(-1)}`));
report(['report-agent', '--state', 'working']);

const dec = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
let rest = '';
/** 구조화된 최종 반환(claude의 StructuredOutput 호출, codex의 마지막 JSON 글)은 판정과 한 줄 요약만. 원문은 로그와 logpose 화면에 있다 */
function returned(text) {
  if (!/^(› StructuredOutput )?\{\s*"/.test(text)) return null;
  const pick = (k) => new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(text)?.[1].replace(/\\(.)/g, (_, c) => (c === 'n' || c === 't' ? ' ' : c));
  const got = [pick('verdict'), pick('brief') ?? pick('goal')].filter(Boolean).join(' · ');
  return got ? `→ 반환: ${got}` : null;
}
/** 원문 한 줄 → 화면 줄 */
function show(line) {
  for (const l of toLines(line, { root: opts.cwd })) {
    if (HIDE.has(l.kind) || /Structured output provided/.test(l.text)) continue;
    const raw = plain(l.text).replaceAll(`${opts.cwd}/`, '');
    const text = returned(raw) ?? raw;
    say(COLOR[l.kind] ? paint(COLOR[l.kind], text) : text);
  }
}
function onData(d, from) {
  if (!agent) return process.stdout.write(d);
  const s = dec[from].write(d);
  if (from === 'err') return process.stdout.write(plain(s));
  rest += s;
  const lines = rest.split('\n');
  rest = lines.pop();
  lines.forEach(show);
}

const r = await runProcess({
  ...opts,
  signal: ctl.signal,
  onSpawn: (pgid) => writeWhole(`${base}.live`, JSON.stringify({ pid: process.pid, pgid })),
  onData,
});
if (rest.trim()) show(rest);
const end = r.spawnError ? `실행 실패: ${r.spawnError}` : r.timedOut ? '시간 초과로 끝냄' : r.aborted ? '중단됨' : `끝 (exit ${r.code ?? r.signal})`;
say(paint(r.code === 0 ? 32 : 31, `── ${end} ──`));
await report(['release-agent']);
// 서버가 사라졌으면 읽을 곳이 없다: 다음 시작의 재시작 정리가 이 호출을 끊김으로 둔다
if (processAlive(spec.server)) writeWhole(`${base}.result`, JSON.stringify(r));
process.exit(0);
