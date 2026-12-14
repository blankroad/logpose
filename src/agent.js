// 에이전트 백엔드. 하네스는 run() 하나만 알면 된다: 다른 백엔드(Codex 등)는 같은 모양으로 추가한다.
//   run({ cwd, prompt, schema, tools, resume, model, effort, system, maxBudgetUsd, protect, signal, onSpawn, onExit })
//   → { ok, output, sessionId, costUsd, error }
// maxBudgetUsd: 이 호출에 쓸 수 있는 남은 비용 상한 (없으면 상한 없음). claude -p --max-budget-usd 로 넘긴다.
// protect: 에이전트가 쓰면 안 되는 경로 [{ path, dir }] (원본 저장소·앱 상태·승인 기록). 실행 단계에서 거부 규칙으로 넘긴다.
// signal: 중단 신호. 오면 프로세스 그룹을 종료하고, 그룹이 모두 사라진 뒤에 돌려준다. onSpawn(pgid, match)/onExit(pgid, reaped): 자식 기록용.
// sandbox: { bin, profile | args } 실행 경계 (src/sandbox.js). 주면 claude를 그 안에서 띄운다 (쓰기 거부를 OS가 강제).
// 결과의 reaped=false: 자식 그룹이 끝났는지 확인하지 못함 (호출부가 기록·잠금을 유지한다).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { guard, signalGroup } from './proc.js';
import { wrap } from './sandbox.js';

// 작업 트리·이력을 바꾸는 git 명령은 막는다. 막지 못한 경우도 하네스의 diff 검사가 잡는다.
const GIT_DENY = ['commit', 'push', 'reset', 'checkout', 'restore', 'stash', 'rebase', 'merge', 'clean', 'switch', 'rm'].map(
  (c) => `Bash(git ${c} *)`,
);

/**
 * 쓰기 거부 규칙. 권한 규칙에서 `//`로 시작하는 경로는 파일 시스템 절대 경로다 (`/abs` → `//abs`).
 * Bash는 명령에 그 경로가 들어 있으면 거부한다 (상대 경로로 우회하는 쓰기는 호출 뒤 검사가 잡는다).
 */
export function denyRules(protect = []) {
  const rules = [];
  for (const { path: p, dir } of protect) {
    const target = dir ? `/${p}/**` : `/${p}`;
    for (const tool of ['Edit', 'Write', 'NotebookEdit']) rules.push(`${tool}(${target})`);
    rules.push(`Bash(*${p}*)`);
  }
  return rules;
}

export class ClaudeCliAgent {
  constructor({ bin = 'claude', timeoutMs = 30 * 60_000 } = {}) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
  }

  run({ cwd, prompt, schema, tools, resume, model, effort, system, maxBudgetUsd, protect, signal, onSpawn, onExit, sandbox }) {
    const args = ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--tools', tools.join(',')];
    args.push('--allowedTools', ...tools);
    const deny = [...(tools.includes('Bash') ? GIT_DENY : []), ...denyRules(protect)];
    if (deny.length) args.push('--disallowedTools', ...deny);
    if (schema) args.push('--json-schema', JSON.stringify(schema));
    if (resume) args.push('--resume', resume);
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (system) args.push('--append-system-prompt', system);
    if (Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0) args.push('--max-budget-usd', String(maxBudgetUsd));

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let life = null;
      // 그룹(claude가 띄운 셸·백그라운드 명령 포함)이 모두 사라진 뒤에 돌려준다
      const done = async (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const reaped = life ? await life.finish() : true;
        if (life?.pgid) onExit?.(life.pgid, reaped);
        const out = { ...r, reaped };
        resolve(life?.aborted ? { ...out, ok: false, aborted: true, error: `중단됨${r.error ? ` (${r.error})` : ''}` } : out);
      };
      const [bin, argv] = wrap(sandbox, this.bin, args);
      const child = spawn(bin, argv, { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      life = guard(child, { signal, onSpawn: onSpawn && ((g) => onSpawn(g, path.basename(this.bin))) });
      // 리더가 끝나면 남은 그룹을 정리한다. 단 중단 중(SIGTERM 유예)에는 유예 끝의 SIGKILL에 맡긴다: Linux bwrap은 경계 프로세스가
      // 리더라 SIGTERM에 먼저 끝나므로, 여기서 바로 죽이면 claude가 유예를 받지 못한다.
      child.on('exit', () => child.pid && !life.aborted && signalGroup(child.pid, 'SIGKILL'));
      const timer = setTimeout(() => {
        timedOut = true;
        signalGroup(child.pid, 'SIGKILL');
      }, this.timeoutMs);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
      child.stdin.on('error', () => {});
      child.on('error', (e) => done({ ok: false, error: `claude 실행 실패: ${e.message}` }));
      child.on('close', (code) => {
        if (timedOut) return done({ ok: false, error: `에이전트 시간 초과 (${Math.round(this.timeoutMs / 60000)}분)` });
        let j;
        try {
          j = JSON.parse(stdout.trim());
        } catch {
          return done({ ok: false, error: `출력 해석 실패 (exit ${code}): ${(stderr || stdout).slice(-1500)}` });
        }
        const ok = j.is_error === false && j.subtype === 'success' && (!schema || j.structured_output != null);
        done({
          ok,
          output: schema ? j.structured_output : j.result,
          sessionId: j.session_id,
          costUsd: j.total_cost_usd || 0,
          error: ok ? null : `${j.subtype || 'error'}: ${String(j.result || '').slice(0, 1500)}`,
        });
      });
      child.stdin.end(prompt);
    });
  }
}
