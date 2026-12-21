// claude·codex 어댑터: 역할별 인수 조립과 출력 해석. 실행 파일은 LOGPOSE_CLAUDE_BIN·LOGPOSE_CODEX_BIN으로 바꾼다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from './proc.js';

// 작업 트리·이력을 바꾸는 git 명령 거부 (막지 못한 원본 쓰기는 엔진의 원본 지문 비교가 잡는다)
export const GIT_DENY = ['commit', 'push', 'reset', 'checkout', 'switch', 'restore', 'stash', 'rebase', 'merge', 'clean', 'add', 'rm'].map(
  (c) => `Bash(git ${c}:*)`,
);

const TOOLS = {
  work: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'],
  review: ['Read', 'Bash', 'Glob', 'Grep'],
  med: ['Read', 'Glob', 'Grep'],
};
const toolsFor = (role) => (role === 'impl' || role === 'fix' ? TOOLS.work : role === 'med' ? TOOLS.med : TOOLS.review);

export function claudeArgs({ role, model, effort, schema }) {
  const tools = toolsFor(role);
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--tools', tools.join(','), '--allowedTools', ...tools];
  if (tools.includes('Bash')) args.push('--disallowedTools', ...GIT_DENY);
  args.push('--json-schema', JSON.stringify(schema), '--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

const which = (name) => {
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(d, name);
    if (d && fs.existsSync(p)) return p;
  }
  return null;
};
const sbplString = (s) => `"${String(s).replace(/[\\"]/g, '\\$&')}"`;

/**
 * 읽기 전용 실행 경계: cwd(격리 사본) 아래 쓰기를 OS 수준에서 막는 감싸기(하위 프로세스 포함 — Bash로 띄운 명령도).
 * macOS는 sandbox-exec(LOGPOSE_SANDBOX_EXEC로 경로를 바꾼다), Linux는 bwrap(LOGPOSE_BWRAP).
 * 실제로 쓰기가 막히는지 시험 쓰기로 확인한다. → { wrap(bin, args) → { bin, args } } | { error }
 */
export function readOnlyBoundary(cwd) {
  let root;
  try {
    root = fs.realpathSync(cwd);
  } catch (e) {
    return { error: `격리 사본 경로를 확인할 수 없음: ${e.message}` };
  }
  let tool;
  let prefix;
  if (process.platform === 'darwin') {
    tool = process.env.LOGPOSE_SANDBOX_EXEC || '/usr/bin/sandbox-exec';
    prefix = ['-p', `(version 1)(allow default)(deny file-write* (subpath ${sbplString(root)}))`];
  } else if (process.platform === 'linux') {
    tool = process.env.LOGPOSE_BWRAP || which('bwrap');
    prefix = ['--dev-bind', '/', '/', '--ro-bind', root, root, '--'];
  } else return { error: `${process.platform}에서 쓸 수 있는 읽기 전용 경계가 없음` };
  if (!tool || !fs.existsSync(tool)) return { error: `읽기 전용 경계 도구가 없음 (${tool || 'bwrap'})` };
  // 시험 쓰기: 경계 안에서 하위 셸이 격리 사본에 파일을 만들 수 없어야 한다.
  // 실행마다 사본 안에 새 디렉터리를 만들고(기존 파일과 겹치지 않음) 그 안의 새 경로로 확인한 뒤, 만든 디렉터리만 지운다.
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(root, '.logpose-ro-probe-'));
  } catch (e) {
    return { error: `시험 쓰기 디렉터리를 만들 수 없음: ${e.message}` };
  }
  const probe = path.join(dir, 'probe');
  let p;
  let wrote;
  try {
    p = spawnSync(tool, [...prefix, '/bin/sh', '-c', 'touch "$1" 2>/dev/null; exit 0', 'sh', probe], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    wrote = fs.existsSync(probe);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      // 아래에서 오류로 돌려준다
      p = { error: new Error(`시험 쓰기 디렉터리를 지울 수 없음: ${e.message}`) };
    }
  }
  if (p.error || p.status !== 0) return { error: `읽기 전용 경계(${tool})를 띄울 수 없음: ${p.error?.message || `exit ${p.status} ${String(p.stderr || '').trim().slice(0, 300)}`}` };
  if (wrote) return { error: `읽기 전용 경계(${tool})가 격리 사본 쓰기를 막지 못함` };
  return { wrap: (bin, args) => ({ bin: tool, args: [...prefix, bin, ...args] }) };
}

export function codexArgs({ role, model, effort, cwd, schemaFile, outFile }) {
  const sandbox = role === 'impl' || role === 'fix' ? 'workspace-write' : 'read-only';
  const args = ['exec', '-m', model];
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  args.push('-s', sandbox, '-C', cwd, '--skip-git-repo-check', '--color', 'never', '--json', '--output-schema', schemaFile, '-o', outFile, '-');
  return args;
}

const lines = (s) =>
  String(s)
    .split('\n')
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

/**
 * claude stream-json 표준 출력 → { found(result 이벤트), isError, subtype, errorText, output, raw, usd, tokens, sessionId }.
 * 구조화 반환은 result.structured_output(--json-schema), 비용은 total_cost_usd, 입력 토큰은 input + 캐시 생성 + 캐시 읽기.
 */
export function parseClaude(text) {
  const events = lines(text);
  const res = events.filter((e) => e.type === 'result').pop();
  const p = { found: !!res, isError: false, subtype: null, errorText: '', output: undefined, raw: '', usd: null, tokens: null, sessionId: null };
  p.sessionId = res?.session_id ?? events.find((e) => e.session_id)?.session_id ?? null;
  if (!res) return p;
  p.usd = typeof res.total_cost_usd === 'number' ? res.total_cost_usd : null;
  const u = res.usage || {};
  p.tokens = { input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), output: u.output_tokens || 0 };
  p.isError = !!res.is_error;
  p.subtype = res.subtype ?? null;
  if (p.isError) p.errorText = String(res.result || '');
  else if (res.structured_output !== undefined && res.structured_output !== null) p.output = res.structured_output;
  else p.raw = String(res.result ?? '');
  return p;
}

/**
 * codex exec --json 표준 출력(JSON 아닌 경고 줄 섞임)과 -o 파일 내용(없으면 null) → { output, raw, usd(항상 null), tokens, sessionId }.
 * 토큰은 turn.completed의 input_tokens(캐시 읽기 포함)·output_tokens 합. 최종 반환은 -o 파일의 JSON.
 */
export function parseCodex(text, outText) {
  const p = { output: undefined, raw: '', usd: null, tokens: null, sessionId: null };
  let tin = 0;
  let tout = 0;
  let seen = false;
  for (const e of lines(text)) {
    if (e.type === 'thread.started' && e.thread_id) p.sessionId = e.thread_id;
    if (e.type === 'turn.completed' && e.usage) {
      seen = true;
      tin += Number(e.usage.input_tokens) || 0;
      tout += Number(e.usage.output_tokens) || 0;
    }
  }
  if (seen) p.tokens = { input: tin, output: tout };
  p.raw = outText ?? '';
  try {
    p.output = JSON.parse(p.raw.trim());
  } catch {}
  return p;
}

/**
 * 호출 하나. files: { log, schema, out } (codex는 schema·out 파일을 쓴다)
 * → { exit, timedOut, aborted, reaped, failed(프로세스 실패 문장|null), output(해석한 객체|undefined), raw(해석 전 원문), usd, tokens, sessionId }
 */
export async function runAgent({ kind, role, model, effort, cwd, prompt, schema, files, timeoutMs, signal, onSpawn, readOnly = false }) {
  let bin;
  let args;
  if (kind === 'claude') {
    bin = process.env.LOGPOSE_CLAUDE_BIN || 'claude';
    args = claudeArgs({ role, model, effort, schema });
    // 읽기 전용 호출(계획): 도구 묶음은 검증과 같고(Bash 포함), Bash와 그 하위 프로세스의 격리 사본 쓰기는 OS 경계가 막는다
    if (readOnly) {
      const b = readOnlyBoundary(cwd);
      if (b.error) return { exit: null, timedOut: false, aborted: false, reaped: true, failed: `읽기 전용 경계를 준비할 수 없음: ${b.error}`, output: undefined, raw: '', usd: null, tokens: null, sessionId: null };
      ({ bin, args } = b.wrap(bin, args));
    }
  } else {
    bin = process.env.LOGPOSE_CODEX_BIN || 'codex';
    fs.writeFileSync(files.schema, JSON.stringify(schema, null, 2));
    fs.rmSync(files.out, { force: true });
    args = codexArgs({ role, model, effort, cwd, schemaFile: files.schema, outFile: files.out });
  }
  const p = await runProcess({ bin, args, cwd, input: prompt, logFile: files.log, timeoutMs, signal, onSpawn });
  const r = { exit: p.code, timedOut: !!p.timedOut, aborted: !!p.aborted, reaped: p.reaped, failed: null, output: undefined, raw: '', usd: null, tokens: null, sessionId: null };
  if (p.spawnError) return { ...r, failed: `${kind} 실행 실패: ${p.spawnError}` };
  if (kind === 'claude') {
    const c = parseClaude(p.out);
    Object.assign(r, { sessionId: c.sessionId, usd: c.usd, tokens: c.tokens });
    if (r.timedOut || r.aborted) return r;
    if (p.code !== 0) return { ...r, failed: `claude 비정상 종료 (exit ${p.code}): ${p.tail.slice(-1500)}` };
    if (!c.found) return { ...r, failed: 'claude 출력에 result 이벤트가 없음' };
    if (c.isError) return { ...r, failed: `claude 오류 (${c.subtype}): ${c.errorText.slice(0, 1500)}` };
    return { ...r, output: c.output, raw: c.raw };
  }
  // codex: JSONL 이벤트에서 스레드 id·토큰, 최종 메시지는 -o 파일
  const finished = !r.timedOut && !r.aborted && p.code === 0;
  const x = parseCodex(p.out, finished && fs.existsSync(files.out) ? fs.readFileSync(files.out, 'utf8') : null);
  Object.assign(r, { sessionId: x.sessionId, tokens: x.tokens });
  if (r.timedOut || r.aborted) return r;
  if (p.code !== 0) return { ...r, failed: `codex 비정상 종료 (exit ${p.code}): ${p.tail.slice(-1500)}` };
  return { ...r, output: x.output, raw: x.raw };
}
