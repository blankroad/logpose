// 관문 명령(검증·린트·재검증)을 하네스가 직접 실행한다. 에이전트의 자기 보고는 쓰지 않는다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const TAIL = 8000;

export function runCommand(cmd, cwd, { timeoutMs = 600_000, logFile } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    let tail = '';
    let timedOut = false;
    const log = logFile ? fs.createWriteStream(logFile) : null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      log?.end();
      resolve({ ...result, tail, timedOut, durationMs: Date.now() - started, logFile });
    };
    // NODE_TEST_CONTEXT: 앱이 node --test 아래에서 돌 때(테스트) 물려받으면, 관문의 node --test가 자기를
    // 테스트 자식 프로세스로 여겨 보고 형식을 무시한다. 관문은 언제나 독립 실행으로 돌린다.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd,
      env: { ...env, CI: '1' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onData = (d) => {
      log?.write(d);
      tail = (tail + d.toString()).slice(-TAIL);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeoutMs);
    child.on('error', (e) => {
      tail += `\n${e.message}`;
      finish({ ok: false, code: -1 });
    });
    child.on('close', (code) => finish({ ok: code === 0 && !timedOut, code }));
  });
}
