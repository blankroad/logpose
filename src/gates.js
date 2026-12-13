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
    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd,
      env: { ...process.env, CI: '1' },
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
