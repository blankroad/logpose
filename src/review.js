// M5: 다른 계열 모델의 완료 후보 검토. 구현(Claude)과 다른 계열 한 곳(Codex CLI)이 읽기 전용으로 변경분·검사 증거·승인 요구만 보고
// 판정한다. 하네스는 run() 하나만 알면 된다: 다른 백엔드는 같은 모양으로 추가한다 (src/agent.js와 같은 방식).
//   run({ cwd, prompt, model, timeoutMs, usdPerMTok, signal, onSpawn, onExit })
//   → { ok, output, error, kind('timeout'|'exit'|'parse'|'spawn'), costUsd, tokens{input,output}, usage(사용량을 받았는지), sessionId, reaped, aborted }
//   비용은 CLI가 응답 뒤에 알려 주는 토큰 수 × 설정 가격으로만 안다 — 호출 중 청구액을 미리 막을 수는 없다.
//
// 판정 분류 (classifyReview):
//   pass         검토 통과
//   valid        유효한 이견 — 인용한 근거(파일·줄·인용 글)가 검토한 변경본(완료 후보 tree)에 실제로 있음
//                (바뀌지 않은 파일 포함. 이 작업이 지운 파일은 지우기 전 내용 = 삭제된 근거로 표시)
//   invalid      근거 무효 — 이견의 인용이 변경본에 없음 (없는 파일, 그 줄 근처에 없는 글, 줄 범위 밖, 근거 없는 이견)
//   unavailable  검토 불가 — 장애·시간 초과·출력 해석 실패, 또는 검토 모델이 invalid(전달 자료로 판단 불가)로 답함
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REVIEW_BACKENDS } from './checks.js';
import { guard, signalGroup } from './proc.js';

export { REVIEW_BACKENDS };
/** 기본 검토 모델 (구현과 다른 계열). 저장소 설정 reviewModel로 바꾼다 */
export const DEFAULT_REVIEW_MODEL = 'gpt-6.2-astra';
export const VERDICT_KO = { pass: '통과', valid: '유효한 이견', invalid: '근거 무효', unavailable: '검토 불가' };
/** 전달하는 diff의 최대 길이 (넘으면 자르고 잘렸다고 알림) */
export const MAX_DIFF_CHARS = 200_000;
/** 인용 위치 허용 오차 (줄) */
const NEAR = 2;

/** 구조화 출력 스키마 (codex exec --output-schema). strict 모드라 모든 필드가 필수, 추가 필드 없음 */
export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'dissents'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'dissent', 'invalid'], description: 'pass: 승인 요구를 충족, dissent: 근거가 있는 이견, invalid: 전달 자료로는 판단할 수 없음' },
    summary: { type: 'string', description: '판정 요약 (한국어)' },
    dissents: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'line', 'quote', 'issue', 'req'],
        properties: {
          file: { type: 'string', description: '저장소 상대 경로 (변경본에 있는 파일, 바뀌지 않은 파일 포함. 지운 파일은 그 경로)' },
          line: { type: 'integer', minimum: 1, description: '검토한 변경본(바뀐 뒤) 기준 줄 번호. 지운 파일이면 지우기 전 줄 번호' },
          quote: { type: 'string', description: '그 줄의 코드를 그대로 인용 (한 줄 이상)' },
          issue: { type: 'string', description: '무엇이 왜 문제인지' },
          req: { type: 'string', description: '관련 요구 ID (없으면 빈 문자열)' },
        },
      },
    },
  },
};

/** 검토 모델의 마지막 메시지(JSON)를 읽고 모양을 확인한다 → { ok, output } | { ok: false, error } */
export function parseVerdict(text) {
  let j;
  try {
    j = JSON.parse(String(text ?? '').trim());
  } catch {
    return { ok: false, error: `출력 해석 실패 — JSON이 아님: ${String(text ?? '').slice(0, 300)}` };
  }
  const bad = (why) => ({ ok: false, error: `출력 해석 실패 — ${why}` });
  if (!j || typeof j !== 'object' || Array.isArray(j)) return bad('객체가 아님');
  if (!['pass', 'dissent', 'invalid'].includes(j.verdict)) return bad(`verdict가 pass | dissent | invalid가 아님 (${JSON.stringify(j.verdict)})`);
  if (typeof j.summary !== 'string') return bad('summary가 문자열이 아님');
  if (!Array.isArray(j.dissents)) return bad('dissents가 배열이 아님');
  for (const [n, d] of j.dissents.entries()) {
    if (!d || typeof d !== 'object') return bad(`dissents[${n}]가 객체가 아님`);
    for (const k of ['file', 'quote', 'issue']) if (typeof d[k] !== 'string') return bad(`dissents[${n}].${k}가 문자열이 아님`);
    if (d.req !== undefined && typeof d.req !== 'string') return bad(`dissents[${n}].req가 문자열이 아님`);
    if (!Number.isInteger(d.line) || d.line < 1) return bad(`dissents[${n}].line이 1 이상 정수가 아님`);
  }
  const output = {
    verdict: j.verdict,
    summary: j.summary,
    dissents: j.dissents.map((d) => ({ file: d.file, line: d.line, quote: d.quote, issue: d.issue, req: d.req || '' })),
  };
  return { ok: true, output };
}

export class CodexReviewer {
  /** bin: codex 실행 파일 (시험은 가짜 바이너리의 절대 경로를 넘긴다) */
  constructor({ bin = 'codex', timeoutMs = 10 * 60_000 } = {}) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
    this.name = 'codex';
  }

  /** codex exec 인수. 작업 폴더를 읽기 전용 샌드박스로, 판정은 스키마로 받아 출력 파일에 (설치된 codex exec --help 기준) */
  args({ cwd, model, schemaFile, outFile }) {
    return ['exec', '-m', model || DEFAULT_REVIEW_MODEL, '-s', 'read-only', '-C', cwd, '--skip-git-repo-check', '--ephemeral', '--color', 'never', '--json', '--output-schema', schemaFile, '-o', outFile, '-'];
  }

  run({ cwd, prompt, model, timeoutMs = this.timeoutMs, usdPerMTok, signal, onSpawn, onExit }) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'logpose-review-'));
    const schemaFile = path.join(tmp, 'schema.json');
    const outFile = path.join(tmp, 'last-message.json');
    fs.writeFileSync(schemaFile, JSON.stringify(REVIEW_SCHEMA));
    const args = this.args({ cwd, model, schemaFile, outFile });
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let life = null;
      let timer = null;
      const done = async (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // 그룹(codex가 띄운 셸·도구 포함)이 모두 사라진 뒤에 돌려준다 (M2 중단 규칙)
        const reaped = life ? await life.finish() : true;
        if (life?.pgid) onExit?.(life.pgid, reaped);
        fs.rmSync(tmp, { recursive: true, force: true });
        const out = { costUsd: 0, tokens: { input: 0, output: 0 }, ...r, reaped };
        resolve(life?.aborted ? { ...out, ok: false, aborted: true, error: `중단됨${r.error ? ` (${r.error})` : ''}` } : out);
      };
      let child;
      try {
        child = spawn(this.bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      } catch (e) {
        return done({ ok: false, kind: 'spawn', error: `codex 실행 실패: ${e.message}` });
      }
      life = guard(child, { signal, onSpawn: onSpawn && ((g) => onSpawn(g, path.basename(this.bin))) });
      child.on('exit', () => child.pid && signalGroup(child.pid, 'SIGKILL'));
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) signalGroup(child.pid, 'SIGKILL');
      }, timeoutMs);
      child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-200_000)));
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
      child.stdin.on('error', () => {});
      child.on('error', (e) => done({ ok: false, kind: 'spawn', error: `codex 실행 실패: ${e.message}` }));
      child.on('close', (code) => {
        const usage = readUsage(stdout);
        const tokens = { input: usage.input, output: usage.output };
        const price = Number(usdPerMTok);
        const costUsd = Number.isFinite(price) && price > 0 ? ((tokens.input + tokens.output) * price) / 1e6 : 0;
        // usage: 토큰 사용량 이벤트를 받았는지 (없으면 비용을 환산할 근거가 없음 — 비용 상한이 있으면 실행기가 통과로 쓰지 않음)
        const base = { tokens, costUsd, sessionId: usage.thread, usage: usage.seen };
        if (timedOut) return done({ ...base, ok: false, kind: 'timeout', error: `검토 시간 초과 (${Math.round(timeoutMs / 100) / 10}초)` });
        if (code !== 0) return done({ ...base, ok: false, kind: 'exit', error: `codex 비정상 종료 (exit ${code}): ${(stderr || stdout).slice(-1500)}` });
        let text = null;
        try {
          text = fs.readFileSync(outFile, 'utf8');
        } catch {
          return done({ ...base, ok: false, kind: 'parse', error: '출력 해석 실패 — 마지막 메시지 파일이 없음' });
        }
        const p = parseVerdict(text);
        if (!p.ok) return done({ ...base, ok: false, kind: 'parse', error: p.error, raw: String(text).slice(0, 2000) });
        done({ ...base, ok: true, output: p.output });
      });
      child.stdin.end(prompt);
    });
  }
}

/** codex --json 이벤트(JSONL)에서 토큰 사용량 합계와 스레드 id */
function readUsage(stdout) {
  const out = { input: 0, output: 0, thread: null, seen: false };
  for (const line of String(stdout).split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e?.type === 'thread.started' && e.thread_id) out.thread = e.thread_id;
    const u = e?.type === 'turn.completed' ? e.usage : null;
    if (u) {
      out.seen = true;
      out.input += Number(u.input_tokens) || 0;
      out.output += Number(u.output_tokens) || 0;
    }
  }
  return out;
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

/**
 * 이견 하나의 인용 위치 확인 (수정 1차: 변경분이 아니라 완료 후보 tree 기준). ctx: { changed: [{status, path}] 시작→변경본
 * 바뀐 파일, read(file) 변경본(후보 tree) 내용|null, readStart(file) 시작 상태 내용|null }.
 * 변경본에 있는 파일이면(바뀌지 않은 호출부 포함) 그 줄(±2) 근처 글에 인용(공백 무시)이 있어야 유효. 이 작업이 지운 파일은
 * 지우기 전 내용에서 찾고 "삭제된 근거"로 따로 표시한다(deleted). changed: 이 작업이 바꾼 파일인지.
 */
export function citationCheck(d, ctx) {
  const file = String(d.file || '').replace(/^\.\//, '');
  const ch = (ctx.changed || []).find((c) => c.path === file);
  const deleted = ch?.status === 'D';
  const changed = !!ch;
  const mark = { changed, deleted };
  const q = norm(d.quote || '');
  const content = file ? (deleted ? ctx.readStart(file) : ctx.read(file)) : null;
  if (content == null) return { valid: false, ...mark, why: `변경본에 없는 파일 (${file || '파일 없음'})` };
  if (!q) return { valid: false, ...mark, why: '인용이 비어 있음' };
  const lines = content.split('\n');
  if (content.endsWith('\n')) lines.pop();
  if (d.line > lines.length) return { valid: false, ...mark, why: `${file}:${d.line} — 줄 범위 밖 (${lines.length}줄)` };
  const span = String(d.quote).split('\n').length;
  const from = Math.max(0, d.line - 1 - NEAR);
  const to = Math.min(lines.length, d.line - 1 + NEAR + span);
  if (!norm(lines.slice(from, to).join('\n')).includes(q)) return { valid: false, ...mark, why: `${file}:${d.line} — 인용이 그 줄 근처에 없음` };
  const note = deleted ? ' (삭제된 근거 — 이 작업이 지운 파일의 지우기 전 내용)' : changed ? '' : ' (바뀌지 않은 파일 — 변경본에 그대로 있음)';
  return { valid: true, ...mark, why: `${file}:${d.line}${note}` };
}

/** 검토 결과 분류 → { kind, reason, summary, dissents[{...d, valid, why}] } */
export function classifyReview(res, ctx) {
  if (!res?.ok) return { kind: 'unavailable', reason: res?.error || '검토 실패', summary: '', dissents: [] };
  const o = res.output;
  if (o.verdict === 'invalid') return { kind: 'unavailable', reason: `검토 모델이 판단할 수 없다고 답함: ${o.summary}`, summary: o.summary, dissents: [] };
  if (o.verdict === 'pass') return { kind: 'pass', reason: o.summary, summary: o.summary, dissents: [] };
  const dissents = o.dissents.map((d) => ({ ...d, ...citationCheck(d, ctx) }));
  const valid = dissents.filter((d) => d.valid).length;
  if (!dissents.length) return { kind: 'invalid', reason: '이견이라면서 근거(인용 위치)가 없음', summary: o.summary, dissents };
  if (!valid) return { kind: 'invalid', reason: `이견 ${dissents.length}건의 인용이 모두 변경본에 없음`, summary: o.summary, dissents };
  return { kind: 'valid', reason: `유효한 이견 ${valid}건${dissents.length > valid ? ` (근거 무효 ${dissents.length - valid}건)` : ''}`, summary: o.summary, dissents };
}

/**
 * 검토 프롬프트: 승인 요구, 검증본 diff(시작 → 완료 후보), 검사 증거(항목별 증거·케이스 결과·검증 제한)만 전달한다.
 * 요청 원문·에이전트 대화·계획 설명은 보내지 않는다.
 */
export function reviewPrompt({ reqVersion, reqs, diff, changed, evidence, limit, checkpoint }) {
  const cut = diff.length > MAX_DIFF_CHARS;
  const body = cut ? `${diff.slice(0, MAX_DIFF_CHARS)}\n… (diff가 길어 ${MAX_DIFF_CHARS}자에서 자름 — 나머지는 작업 폴더의 파일을 직접 읽는다)` : diff;
  return `너는 다른 모델이 만든 변경을 검토하는 독립 검토자다. 작업 폴더는 검토할 변경본(완료 후보, 검증본 ${checkpoint})이고 읽기만 한다. 파일을 고치거나 명령으로 상태를 바꾸지 않는다.

자동 검사(테스트·린트·변경 검사)는 이미 통과했다. 네 일은 승인 요구와 변경이 맞는지, 검사 증거가 놓친 문제가 있는지 판단하는 것이다.

## 승인 요구 (v${reqVersion})
${reqs.map((r) => `- ${r.id}: ${r.text}`).join('\n')}

## 검사 증거
${evidence || '(없음)'}
${limit ? `\n검증 제한: ${limit}\n` : ''}
## 바뀐 파일 (시작 → 변경본)
${changed.map((c) => `- ${c.status} ${c.path}`).join('\n') || '(없음)'}

## 변경분 (git diff, 시작 → 변경본)
\`\`\`diff
${body}
\`\`\`

## 답하는 방법
- verdict: 승인 요구를 충족하면 "pass", 근거가 있는 문제가 있으면 "dissent", 전달 자료로 판단할 수 없으면 "invalid".
- dissent의 dissents마다 근거 위치를 반드시 적는다: file(변경본(작업 폴더)에 있는 파일의 저장소 상대 경로 — 바뀌지 않은 호출부도 됨, 이 작업이 지운 파일이면 그 경로), line(변경본 기준 줄 번호, 지운 파일은 지우기 전 줄 번호), quote(그 줄의 코드를 그대로 인용), issue(무엇이 왜 문제인지), req(관련 요구 ID, 없으면 "").
- 앱이 인용 위치를 변경본(작업 폴더)에서 확인한다. 변경본에 없는 파일·그 줄 근처에 없는 인용은 근거 무효로 처리된다.
- 취향·스타일 의견은 이견이 아니다. 요구 위반·버그·증거가 확인하지 못한 동작만 적는다.
- summary는 한국어로 짧게.`;
}
