// 자식 프로세스 그룹 정리. 에이전트와 관문 명령은 detached(새 프로세스 그룹)로 띄우고,
// 끝날 때(정상 종료·시간 초과·중단 모두) 그룹 전체가 사라질 때까지 기다린다: 백그라운드 손자가 격리 공간을 계속 바꾸지 못하게.
//
// 수정 1차:
//  - 그룹이 사라졌는지 확인하지 못하면(시간 초과) 그 사실을 돌려준다(reaped=false). 호출부는 기록·잠금을 유지한다.
//  - 재시작 때 남은 그룹이 우리 것인지 판정(identify): 확실하지 않으면 신호를 보내지 않는다.
// 수정 2차:
//  - 명령 이름은 진단에만 쓴다. 신원은 리더의 시작 시각(띄울 때 ps로 기록, exec로 실행 파일이 바뀌어도 그대로)으로 확인한다.
//  - 리더 없는 그룹은 자동으로 우리 것으로 보지 않는다: 구성원 중 하나가 격리 공간 안에서 돌고(cwd) 기록 뒤에 시작했을 때만.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 시스템 호출 묶음. 시험이 "그룹이 계속 살아 있음"·"ps를 쓸 수 없음"을 안전하게 흉내 내려고 바꿀 수 있다.
 * kill(pid, sig): process.kill과 같음. ps(pid): { start(ms), command } | null(프로세스 없음) | undefined(ps를 쓸 수 없음)
 */
export const sys = {
  kill: (pid, sig) => process.kill(pid, sig),
  reapMs: 5000,
  ps(pid) {
    const r = spawnSync('ps', ['-o', 'lstart=,command=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    if (r.error) return undefined;
    if (r.status !== 0) return r.stderr && /not permitted|denied/i.test(r.stderr) ? undefined : null;
    const m = r.stdout.trim().match(/^(\w{3} \w{3} +\d+ [\d:]+ \d{4})\s+(.*)$/s);
    if (!m) return r.stdout.trim() ? undefined : null;
    return { start: new Date(m[1]).getTime(), command: m[2] };
  },
  /** 그룹 구성원 [{ pid, start }] (ps를 쓸 수 없으면 undefined) */
  members(pgid) {
    const r = spawnSync('ps', ['-axo', 'pid=,pgid=,lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status !== 0) return undefined;
    const out = [];
    for (const line of r.stdout.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\w{3} \w{3} +\d+ [\d:]+ \d{4})$/);
      if (m && Number(m[2]) === pgid) out.push({ pid: Number(m[1]), start: new Date(m[3]).getTime() });
    }
    return out;
  },
  /** 프로세스의 현재 폴더 (없으면 null, 알 수 없으면 undefined) */
  cwd(pid) {
    if (process.platform === 'linux') {
      try {
        return fs.readlinkSync(`/proc/${pid}/cwd`);
      } catch (e) {
        return e.code === 'ENOENT' ? null : undefined;
      }
    }
    const r = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' });
    if (r.error) return undefined;
    const n = r.stdout.split('\n').find((l) => l.startsWith('n'));
    return n ? n.slice(1) : r.status === 1 ? null : undefined;
  },
};

/** 그룹에 신호를 보낸다. 그룹이 없으면 false */
export function signalGroup(pgid, sig) {
  try {
    sys.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

/** 그룹에 아직 프로세스가 있는가 */
export function groupAlive(pgid) {
  try {
    sys.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** 프로세스(pid) 하나가 살아 있는가 */
export function processAlive(pid) {
  try {
    sys.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * 남은 그룹 구성원을 SIGKILL로 정리하고 그룹이 사라질 때까지 기다린다. 다 사라졌으면 true, 시간 안에 확인하지 못하면 false.
 * leaderReaped: 리더가 끝난 것을 이미 확인함(같은 프로세스에서 띄운 자식). 그런데 리더 번호의 프로세스가 다시 보이면
 * 번호가 재사용된 것이다: 그 번호의 그룹은 우리 그룹이 끝나기 전엔 새로 생길 수 없으므로 우리 그룹은 끝났다 → 신호를 멈춘다.
 */
export async function reapGroup(pgid, { timeoutMs = sys.reapMs, leaderReaped = false } = {}) {
  const end = Date.now() + timeoutMs;
  while (groupAlive(pgid)) {
    if (leaderReaped && processAlive(pgid)) return true;
    signalGroup(pgid, 'SIGKILL');
    if (Date.now() > end) return false;
    await sleep(20);
  }
  return true;
}

/** 띄울 때의 기록: 리더 시작 시각(ps, 초 단위). ps를 쓸 수 없으면 null (그때는 띄운 시각 at으로 ±3초 대조) */
export function startOf(pid) {
  return sys.ps(pid)?.start ?? null;
}

const inside = (root, p) => {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * 기록된 그룹(재시작 때 등)이 지금 어떤 상태인가 → { state: 'gone'|'ours'|'unknown', why }
 *  gone: 그룹이 없음, 또는 리더 번호의 프로세스가 기록과 다른 프로세스(번호 재사용 — 그 번호의 그룹이 남아 있는 동안엔 재사용되지
 *        않으므로 우리 그룹은 이미 끝남). 신호를 보내지 않고 기록을 지운다.
 *  ours: 리더의 시작 시각이 기록과 같다(실행 파일이 exec로 바뀌어도 같음), 또는 리더 없는 그룹인데 구성원이 격리 공간(roots) 안에서
 *        돌고 기록 뒤에 시작했다.
 *  unknown: 그 밖 (ps·cwd 조회 불가, 리더 없는 그룹의 증거 없음). 신호를 보내지 않고 기록·잠금을 유지한다.
 * rec: { pgid, match(진단용), at(띄운 시각), start(리더 시작 시각), leaderExited }
 */
export function identify(rec, { roots = [] } = {}) {
  const pgid = rec?.pgid;
  const name = rec?.match ? ` (${rec.match})` : '';
  if (!Number.isInteger(pgid) || pgid <= 1) return { state: 'gone', why: '번호 없음' };
  if (!groupAlive(pgid)) return { state: 'gone', why: '그룹 없음' };
  const at = Date.parse(rec.at || '');
  if (processAlive(pgid)) {
    if (rec.leaderExited) return { state: 'gone', why: '리더가 끝난 뒤 번호가 재사용됨' };
    const info = sys.ps(pgid);
    if (info === undefined) return { state: 'unknown', why: `리더${name}의 시작 시각을 읽을 수 없음 (ps 사용 불가)` };
    if (info) {
      const same = Number.isFinite(rec.start) ? Math.abs(info.start - rec.start) < 1000 : Number.isFinite(at) && Math.abs(info.start - at) <= 3000;
      const cmd = rec.match && !info.command.includes(rec.match) ? ` — 명령은 ${info.command.slice(0, 80)}(실행 파일 교체)` : '';
      return same ? { state: 'ours', why: `리더 시작 시각 일치${cmd}` } : { state: 'gone', why: `리더 번호를 다른 프로세스가 씀 (시작 시각 다름)${cmd}` };
    }
    if (!groupAlive(pgid)) return { state: 'gone', why: '그룹 없음' };
  }
  // 리더 없는 그룹: 구성원이 격리 공간 안에서 돌고, 기록 뒤에 시작했다는 증거가 있어야 우리 것
  const members = sys.members(pgid);
  if (members === undefined) return { state: 'unknown', why: '리더 없는 그룹 — 구성원을 조회할 수 없음 (ps 사용 불가)' };
  if (!members.length) return groupAlive(pgid) ? { state: 'unknown', why: '리더 없는 그룹 — 구성원이 보이지 않음' } : { state: 'gone', why: '그룹 없음' };
  const since = Number.isFinite(rec.start) ? rec.start - 1000 : Number.isFinite(at) ? at - 3000 : -Infinity;
  let unreadable = 0;
  for (const m of members) {
    if (m.start < since) continue;
    const cwd = sys.cwd(m.pid);
    if (cwd === undefined) unreadable += 1;
    else if (cwd && roots.some((r) => r && inside(r, cwd))) return { state: 'ours', why: `리더 없는 그룹 — 구성원 ${m.pid}가 격리 공간 안에서 돎` };
  }
  return {
    state: 'unknown',
    why: `리더 없는 그룹 — 우리 그룹이라는 증거 없음 (격리 공간 안에서 도는 구성원 없음${unreadable ? `, 현재 폴더를 읽을 수 없는 구성원 ${unreadable}개` : ''})`,
  };
}

/**
 * 자식 하나의 수명 관리: 중단 신호가 오면 그룹에 SIGTERM → graceMs 뒤 SIGKILL.
 * 돌려주는 finish()는 리더가 끝난 뒤 불러 그룹의 남은 프로세스를 정리하고 기다린다. 결과(reaped)는 life.reaped에도 남는다.
 */
export function guard(child, { signal, graceMs = 1500, onSpawn } = {}) {
  const pgid = child.pid;
  let killTimer = null;
  let aborted = false;
  let reaped = null;
  const stop = () => {
    if (aborted || !pgid) return;
    aborted = true;
    signalGroup(pgid, 'SIGTERM');
    killTimer = setTimeout(() => signalGroup(pgid, 'SIGKILL'), graceMs);
  };
  if (pgid) onSpawn?.(pgid);
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  return {
    pgid,
    get aborted() {
      return aborted;
    },
    /** null(아직) | true(그룹이 모두 끝남) | false(끝났는지 확인하지 못함) */
    get reaped() {
      return reaped;
    },
    /** 리더가 끝난 뒤: 남은 그룹을 정리. 모두 끝났으면 true */
    async finish() {
      signal?.removeEventListener('abort', stop);
      reaped = pgid ? await reapGroup(pgid, { leaderReaped: true }) : true;
      clearTimeout(killTimer);
      return reaped;
    },
  };
}

/** pid의 명령줄 (없거나 ps를 쓸 수 없으면 null) */
export function commandOf(pid) {
  return sys.ps(pid)?.command || null;
}
