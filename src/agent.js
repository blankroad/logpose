// 에이전트 백엔드. 하네스는 run() 하나만 알면 된다: 다른 백엔드(Codex 등)는 같은 모양으로 추가한다.
//   run({ cwd, prompt, schema, tools, resume, model, effort, system, maxBudgetUsd })
//   → { ok, output, sessionId, costUsd, error }
// maxBudgetUsd: 이 호출에 쓸 수 있는 남은 비용 상한 (없으면 상한 없음). claude -p --max-budget-usd 로 넘긴다.
import { spawn } from 'node:child_process';

// 작업 트리·이력을 바꾸는 git 명령은 막는다. 막지 못한 경우도 하네스의 diff 검사가 잡는다.
const GIT_DENY = ['commit', 'push', 'reset', 'checkout', 'restore', 'stash', 'rebase', 'merge', 'clean', 'switch', 'rm'].map(
  (c) => `Bash(git ${c} *)`,
);

export class ClaudeCliAgent {
  constructor({ bin = 'claude', timeoutMs = 30 * 60_000 } = {}) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
  }

  run({ cwd, prompt, schema, tools, resume, model, effort, system, maxBudgetUsd }) {
    const args = ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--tools', tools.join(',')];
    args.push('--allowedTools', ...tools);
    if (tools.includes('Bash')) args.push('--disallowedTools', ...GIT_DENY);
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
      const done = (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const child = spawn(this.bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
        done({ ok: false, error: `에이전트 시간 초과 (${Math.round(this.timeoutMs / 60000)}분)` });
      }, this.timeoutMs);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
      child.on('error', (e) => done({ ok: false, error: `claude 실행 실패: ${e.message}` }));
      child.on('close', (code) => {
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
