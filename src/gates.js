// 관문 명령(검증·린트·재검증)을 하네스가 직접 실행한다. 에이전트의 자기 보고는 쓰지 않는다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { guard, signalGroup } from './proc.js';
import { wrap } from './sandbox.js';

const TAIL = 8000;

/**
 * signal: 중단 신호 (오면 프로세스 그룹에 SIGTERM → 1.5초 뒤 SIGKILL). onSpawn(pgid, match)/onExit(pgid, reaped): 자식 기록용.
 * 명령(리더)이 끝나면 그룹에 남은 백그라운드 프로세스도 종료하고, 그룹이 모두 사라진 뒤에 돌려준다.
 * 사라졌는지 확인하지 못하면 결과의 reaped=false (호출부가 기록·잠금을 유지한다).
 * sandbox: { bin, profile | args } 실행 경계 (src/sandbox.js). 주면 그 안에서 실행한다.
 */
export function runCommand(cmd, cwd, { timeoutMs = 600_000, logFile, signal, onSpawn, onExit, sandbox } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    let tail = '';
    let timedOut = false;
    const log = logFile ? fs.createWriteStream(logFile) : null;
    let life = null;
    const finish = async (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const reaped = life ? await life.finish() : true;
      if (life?.pgid) onExit?.(life.pgid, reaped);
      log?.end();
      resolve({ ...result, tail, timedOut, aborted: Boolean(life?.aborted), reaped, durationMs: Date.now() - started, logFile });
    };
    // NODE_TEST_CONTEXT: 앱이 node --test 아래에서 돌 때(테스트) 물려받으면, 관문의 node --test가 자기를
    // 테스트 자식 프로세스로 여겨 보고 형식을 무시한다. 관문은 언제나 독립 실행으로 돌린다.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const [bin, args] = wrap(sandbox, '/bin/sh', ['-c', cmd]);
    const child = spawn(bin, args, {
      cwd,
      env: { ...env, CI: '1' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    life = guard(child, { signal, onSpawn: onSpawn && ((g) => onSpawn(g, '/bin/sh')) });
    // 리더가 끝나면 남은 백그라운드 프로세스를 정리한다 (출력 파이프를 쥔 손자가 있으면 close가 오지 않는다).
    // 중단 중(SIGTERM 유예)에는 유예 끝의 SIGKILL에 맡긴다 (Linux bwrap은 경계 프로세스가 리더라 SIGTERM에 먼저 끝난다)
    child.on('exit', () => child.pid && !life.aborted && signalGroup(child.pid, 'SIGKILL'));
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
    child.on('close', (code) => finish({ ok: code === 0 && !timedOut && !life.aborted, code }));
  });
}
