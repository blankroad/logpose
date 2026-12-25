// claude·codex 어댑터: 역할별 인수 조립과 출력 해석. 실행 파일은 LOGPOSE_CLAUDE_BIN·LOGPOSE_CODEX_BIN으로 바꾼다.
import fs from 'node:fs';
import { resolveAgentBin } from './platform.js';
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
// 계획(plan)은 중재와 같은 읽기 도구 묶음(Bash 없음): 쓰기 도구가 없으므로 격리 사본을 바꿀 수단이 없다
// 진행 요약(sum)은 도구가 없다: 받은 활동 기록만 읽고 요약한다
/** 도구 없는 역할(sum)의 MCP 격리: 사용자·프로젝트 MCP 설정을 무시하고 빈 서버 목록만 쓴다 */
export const SUM_MCP = ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
// 합치기 충돌 해결(resolve)은 구현과 같이 격리 사본에 쓴다
const WRITES = (role) => role === 'impl' || role === 'fix' || role === 'resolve';
const toolsFor = (role) => (role === 'sum' ? [] : WRITES(role) ? TOOLS.work : role === 'med' || role === 'plan' ? TOOLS.med : TOOLS.review);

/**
 * claude 인수. Windows(platform win32)는 --disallowedTools에 PowerShell을 더한다: 허용 목록·git 금지 규칙은 Bash(Git Bash) 기준이라
 * PowerShell 도구로 비켜 가지 않게 (--tools 목록에도 PowerShell은 없다). 그 밖의 플랫폼은 지금 그대로.
 * 도구가 없는 역할(sum)은 `--tools ""`만 주고 허용·거부 목록을 붙이지 않는다(쓸 수 있는 도구가 없다)
 */
export function claudeArgs({ role, model, effort, schema, platform = process.platform }) {
  const tools = toolsFor(role);
  if (!tools.length) {
    // 사용자 MCP 설정도 읽지 않는다: --strict-mcp-config와 빈 MCP 서버 설정으로 MCP 도구가 하나도 없게
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--tools', '', ...SUM_MCP, '--json-schema', JSON.stringify(schema), '--model', model];
    if (effort) args.push('--effort', effort);
    return args;
  }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--tools', tools.join(','), '--allowedTools', ...tools];
  const deny = [...(tools.includes('Bash') ? GIT_DENY : []), ...(platform === 'win32' ? ['PowerShell'] : [])];
  if (deny.length) args.push('--disallowedTools', ...deny);
  args.push('--json-schema', JSON.stringify(schema), '--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

export function codexArgs({ role, model, effort, cwd, schemaFile, outFile }) {
  const sandbox = WRITES(role) ? 'workspace-write' : 'read-only';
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
  if (p.isError || res.errors?.length) p.errorText = [res.result, ...(Array.isArray(res.errors) ? res.errors : [])].filter(Boolean).join(' / ');
  if (p.isError) return p;
  if (res.structured_output !== undefined && res.structured_output !== null) p.output = res.structured_output;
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
 * 호출 하나. run: 프로세스를 돌리는 함수(기본 runProcess, Herdr 패인에서 돌릴 때 paneHost의 것 — 같은 값을 돌려준다). files: { log, schema, out } (codex는 schema·out 파일을 쓴다)
 * → { exit, timedOut, aborted, reaped, failed(프로세스 실패 문장|null), output(해석한 객체|undefined), raw(해석 전 원문), usd, tokens, sessionId }
 */
/**
 * 띄울 명령 → { bin, args, env } | { error }. POSIX: LOGPOSE_*_BIN 또는 이름 그대로와 역할 인수 (지금 그대로).
 * Windows: resolveAgentBin이 찾은 .exe 또는 node + npm 실행기의 대상 스크립트(셸 없이, 모두 절대 경로), claude는 찾은 Git Bash를 CLAUDE_CODE_GIT_BASH_PATH로.
 * base: 상대 LOGPOSE_*_BIN·상대 PATH 폴더를 풀 서버 기준 폴더 (cwd는 격리 사본: spawn의 cwd일 뿐 실행 파일 찾기에 쓰지 않는다)
 */
export function agentCommand({ kind, role, model, effort, cwd, schema, files, platform = process.platform, env = process.env, gitBash = null, base = process.cwd() }) {
  const found = resolveAgentBin(kind, { platform, env, cwd: base });
  if (found.error) return { error: found.error };
  if (kind === 'claude') {
    const extra = platform === 'win32' && gitBash ? { CLAUDE_CODE_GIT_BASH_PATH: gitBash } : undefined;
    return { bin: found.bin, args: [...found.pre, ...claudeArgs({ role, model, effort, schema, platform })], env: extra };
  }
  return { bin: found.bin, args: [...found.pre, ...codexArgs({ role, model, effort, cwd, schemaFile: files.schema, outFile: files.out })] };
}

export async function runAgent({ kind, role, model, effort, cwd, prompt, schema, files, timeoutMs, signal, onSpawn, onTrack, platform = process.platform, gitBash = null, env = process.env, base = process.cwd(), ops, run = runProcess }) {
  const cmd = agentCommand({ kind, role, model, effort, cwd, schema, files, platform, gitBash, env, base });
  const r0 = { exit: null, timedOut: false, aborted: false, reaped: true, failed: null, output: undefined, raw: '', usd: null, tokens: null, sessionId: null };
  if (cmd.error) return { ...r0, failed: cmd.error };
  const { bin, args } = cmd;
  if (kind !== 'claude') {
    fs.writeFileSync(files.schema, JSON.stringify(schema, null, 2));
    fs.rmSync(files.out, { force: true });
  }
  const p = await run({ bin, args, cwd, input: prompt, logFile: files.log, timeoutMs, signal, onSpawn, ...(platform === 'win32' ? { platform, env: cmd.env, onTrack, ...(ops ? { ops } : {}) } : {}) });
  const r = { exit: p.code, timedOut: !!p.timedOut, aborted: !!p.aborted, reaped: p.reaped, failed: null, output: undefined, raw: '', usd: null, tokens: null, sessionId: null };
  if (p.spawnError) return { ...r, failed: `${kind} 실행 실패: ${p.spawnError}` };
  if (p.interrupted && !r.aborted) return { ...r, failed: p.interrupted };
  if (kind === 'claude') {
    const c = parseClaude(p.out);
    Object.assign(r, { sessionId: c.sessionId, usd: c.usd, tokens: c.tokens });
    if (r.timedOut || r.aborted) return r;
    // CLI가 반환 형식을 여러 번 고쳐 받다 그만둠: 에이전트 고장이 아니라 형식 오류 — 앱이 형식 오류로 한 번 다시 부른다
    if (c.found && c.subtype === 'error_max_structured_output_retries') return { ...r, raw: c.errorText || c.subtype };
    if (p.code !== 0 && c.found && c.isError) return { ...r, failed: `claude 오류 (exit ${p.code}, ${c.subtype}): ${c.errorText.slice(0, 1500)}` };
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
