// 자식 프로세스: 새 프로세스 그룹으로 띄우고, 끝날 때(정상·시간 초과·중단) 그룹 전체가 사라진 것을 확인한 뒤 돌려준다.
// (v1 src/proc.js에서 필요한 만큼만)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function signalGroup(pgid, sig) {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

export function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** 그룹이 사라질 때까지 SIGKILL을 보내며 기다린다. 사라졌으면 true */
export async function reapGroup(pgid, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (groupAlive(pgid)) {
    signalGroup(pgid, 'SIGKILL');
    if (Date.now() > end) return false;
    await sleep(20);
  }
  return true;
}

/** 프로세스 시작 시각(ms, ps 기준·초 단위). 알 수 없으면 null */
export function leaderStart(pid) {
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (r.error || r.status !== 0) return null;
  const t = Date.parse(r.stdout.trim());
  return Number.isFinite(t) ? t : null;
}

/** 재시작 때 남은 그룹 정리: 리더가 살아 있고 시작 시각이 기록과 같을 때만(번호 재사용 대비). 정리했으면 true */
export async function killStale(pgid, start) {
  if (!Number.isInteger(pgid) || !groupAlive(pgid) || !Number.isFinite(start)) return false;
  const s = leaderStart(pgid);
  if (s === null || Math.abs(s - start) >= 1000) return false;
  return reapGroup(pgid);
}

/**
 * 띄우고 끝날 때까지 기다린다. stdout·stderr는 logFile에 이어 쓴다(다른 프로세스가 읽을 수 있음).
 * → { code, timedOut, aborted, reaped, out(stdout 전체), tail(출력 끝 4000자), spawnError }
 */
export function runProcess({ bin, args, cwd, input = '', env, logFile, timeoutMs, signal, onSpawn, graceMs = 1500 }) {
  return new Promise((resolve) => {
    const fd = logFile ? fs.openSync(logFile, 'a') : null;
    let out = '';
    let tail = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    const write = (d) => {
      if (fd !== null) fs.writeSync(fd, d);
      tail = (tail + d).slice(-4000);
    };
    let child;
    try {
      child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      if (fd !== null) fs.closeSync(fd);
      return resolve({ code: null, spawnError: e.message, out: '', tail: '', reaped: true });
    }
    const pgid = child.pid;
    const stop = () => {
      if (aborted || !pgid) return;
      aborted = true;
      signalGroup(pgid, 'SIGTERM');
      killTimer = setTimeout(() => signalGroup(pgid, 'SIGKILL'), graceMs);
    };
    const finish = async (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      const reaped = pgid ? await reapGroup(pgid) : true;
      clearTimeout(killTimer);
      if (fd !== null) fs.closeSync(fd);
      resolve({ ...r, out, tail, timedOut, aborted, reaped });
    };
    if (pgid) onSpawn?.(pgid);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        signalGroup(pgid, 'SIGKILL');
      }, timeoutMs);
    }
    // 리더가 끝나면 남은 백그라운드 자식을 정리한다(파이프를 쥔 손자 때문에 close가 늦지 않게). 중단 중에는 유예 뒤 SIGKILL에 맡긴다.
    child.on('exit', () => pgid && !aborted && signalGroup(pgid, 'SIGKILL'));
    child.stdout.on('data', (d) => {
      out += d;
      write(d);
    });
    child.stderr.on('data', write);
    child.stdin.on('error', () => {});
    child.on('error', (e) => finish({ code: null, spawnError: e.message }));
    child.on('close', (code) => finish({ code }));
    child.stdin.end(input);
  });
}
