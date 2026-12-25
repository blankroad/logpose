// 자식 프로세스: 새 프로세스 그룹으로 띄우고, 끝날 때(정상·시간 초과·중단) 그룹 전체가 사라진 것을 확인한 뒤 돌려준다.
// (v1 src/proc.js에서 필요한 만큼만)
// Windows(win32)는 프로세스 그룹 신호·ps가 없다: 콘솔 창 없이(windowsHide) 띄우고, 프로세스 목록(PowerShell CIM: pid·부모 pid·생성 시각)으로
// 자손을 찾아 taskkill /T /F로 끝낸 뒤, 기록한 (pid, 생성 시각)이 하나도 살아 있지 않은 것을 목록으로 확인했을 때만 사라짐으로 본다.
// 신원은 OS가 준 생성 시각이 정확히 같을 때만 같은 프로세스로 본다(번호 재사용 대비).
// 외부 호출(PowerShell·taskkill)은 시간 한도가 있고, 확인하지 못하면(조회 실패·시간 초과) 사라짐이 아니다. 판정은 procOps(platform, { run })로 바꿔 시험한다.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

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

/** 프로세스 시작 시각(ms, ps 기준·초 단위). 알 수 없으면 null (POSIX 전용 — Windows는 runProcess가 목록에서 조회한 생성 시각을 onSpawn으로 준다) */
export function leaderStart(pid) {
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (r.error || r.status !== 0) return null;
  const t = Date.parse(r.stdout.trim());
  return Number.isFinite(t) ? t : null;
}

/**
 * 재시작 때 남은 그룹 정리: 리더가 살아 있고 시작 시각이 기록과 같을 때만(번호 재사용 대비). 정리했으면 true.
 * Windows: 목록에서 같은 pid가 기록과 같은 생성 시각(정확히 같음)인 프로세스일 때만 그 트리를 끝내고 사라진 것을 확인한다. 생성 시각을 모르면(null) 리더는 끝내지 않는다.
 * tracked: 호출 기록에 남긴 확인한 자손 [{ pid, start }] (각자의 신원으로 다시 확인·정리), onTrack(목록): 정리 중 새로 확인한 신원까지 담은 자손 목록 (Windows만)
 */
export async function killStale(pgid, start, { platform = process.platform, ops, tracked = [], onTrack } = {}) {
  if (platform === 'win32') return killStaleWin(pgid, start, ops || procOps('win32'), tracked, onTrack);
  if (!Number.isInteger(pgid) || !groupAlive(pgid) || !Number.isFinite(start)) return false;
  const s = leaderStart(pgid);
  if (s === null || Math.abs(s - start) >= 1000) return false;
  return reapGroup(pgid);
}

/**
 * 기록한 그룹이 더 이상 없는지 (재시작 정리 뒤 확인용): 그룹이 없거나, 그 번호의 리더가 기록과 다른 시각에 시작한 다른 프로세스면 true.
 * 그룹을 띄운 적이 없으면(pgid 없음) true. 남은 구성원이 있는데 리더를 확인할 수 없으면 false. Windows는 Promise (목록 조회) —
 * 기록한 자손(tracked)도 하나라도 같은 신원으로 살아 있으면 false
 */
export function groupGone(pgid, start, { platform = process.platform, ops, tracked = [], onTrack } = {}) {
  if (platform === 'win32') return groupGoneWin(pgid, start, ops || procOps('win32'), tracked, onTrack);
  if (!Number.isInteger(pgid)) return true;
  if (!groupAlive(pgid)) return true;
  const s = leaderStart(pgid);
  return s !== null && Number.isFinite(start) && Math.abs(s - start) >= 1000;
}

/**
 * 띄우고 끝날 때까지 기다린다. stdout·stderr는 logFile에 이어 쓴다(다른 프로세스가 읽을 수 있음).
 * → { code, signal(신호로 끝났으면 그 이름, 아니면 null), timedOut, aborted, reaped, out(stdout 전체), tail(출력 끝 4000자), spawnError }
 * onData(조각, 'out'|'err'): 출력이 오는 대로 (POSIX — 패인 실행기가 화면에 낸다)
 * capture면 stdout·stderr 전체를 바이트로 모아 끝에 UTF-8로 풀어 stdoutAll·stderrAll로도 준다(조각 경계에서 글자가 깨지지 않게).
 * platform이 win32면 runProcessWin (ops: procOps('win32')를 바꿔 시험). onSpawn은 POSIX에서 (pgid), Windows에서 (pid, null) 뒤 (pid, 조회한 생성 시각 ms)
 */
export function runProcess(opts) {
  const { platform = process.platform } = opts;
  if (platform === 'win32') return runProcessWin(opts);
  return runPosix(opts);
}

/**
 * spawn 옵션. POSIX: 새 프로세스 그룹(detached) — 지금 그대로. Windows: detached 없이(새 콘솔 창이 뜨지 않게) windowsHide,
 * 검사 셸(cmd.exe)은 인수 따옴표를 그대로(windowsVerbatimArguments)
 */
export function spawnOptions(platform, { cwd, env, windowsVerbatimArguments } = {}) {
  const base = { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] };
  if (platform !== 'win32') return { ...base, detached: true };
  return { ...base, windowsHide: true, ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) };
}

function runPosix({ bin, args, cwd, input = '', env, logFile, timeoutMs, signal, onSpawn, graceMs = 1500, closeWaitMs = 2000, capture = false, onData }) {
  return new Promise((resolve) => {
    const fd = logFile ? fs.openSync(logFile, 'a') : null;
    let out = '';
    let tail = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    let closeTimer = null;
    const bufs = { out: [], err: [] };
    // 한글이 조각 경계에서 잘려 깨지지 않게 이어 푼다
    const dec = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
    const take = (d, from) => {
      if (capture) bufs[from].push(d);
      if (fd !== null) fs.writeSync(fd, d);
      const s = dec[from].write(d);
      if (from === 'out') out += s;
      tail = (tail + s).slice(-4000);
      onData?.(d, from);
    };
    let child;
    try {
      child = spawn(bin, args, spawnOptions('posix', { cwd, env }));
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
      clearTimeout(closeTimer);
      signal?.removeEventListener('abort', stop);
      const reaped = pgid ? await reapGroup(pgid) : true;
      clearTimeout(killTimer);
      if (fd !== null) fs.closeSync(fd);
      const all = capture ? { stdoutAll: Buffer.concat(bufs.out).toString('utf8'), stderrAll: Buffer.concat(bufs.err).toString('utf8') } : {};
      resolve({ ...r, ...all, out, tail, timedOut, aborted, reaped });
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
    // 그룹을 떠난(setsid) 자손이 파이프를 쥐고 있으면 그래도 close가 오지 않는다: 리더의 결과는 이미 정해졌으니 잠시 뒤 파이프를 닫고 마무리한다.
    child.on('exit', (code, sig) => {
      clearTimeout(timer); // 리더가 한도 안에 끝났다: 남은 자손을 기다리는 시간은 시간 초과가 아니다
      if (pgid && !aborted) signalGroup(pgid, 'SIGKILL');
      closeTimer = setTimeout(
        // 이미 도착한 출력은 한 번 더 읽고 나서 닫는다
        () =>
          setImmediate(() => {
            if (settled) return;
            child.stdout.destroy();
            child.stderr.destroy();
            finish({ code, signal: sig ?? null });
          }),
        closeWaitMs + (aborted ? graceMs : 0),
      );
    });
    child.stdout.on('data', (d) => take(d, 'out'));
    child.stderr.on('data', (d) => take(d, 'err'));
    child.stdin.on('error', () => {});
    child.on('error', (e) => finish({ code: null, spawnError: e.message }));
    child.on('close', (code, sig) => finish({ code, signal: sig ?? null }));
    child.stdin.end(input);
  });
}


// ───────────── Windows ─────────────

/**
 * 같은 프로세스인가: OS가 준 생성 시각(유닉스 ms, 같은 조회·같은 정밀도)이 정확히 같을 때만.
 * 번호가 재사용된 다른 프로세스는 생성 시각이 다르다(500ms 차이도 다른 프로세스)
 */
export const sameStart = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a === b;

/**
 * 호출 기록의 리더 생성 시각 (신원 비교용). Windows는 OS에서 조회한 생성 시각(startFrom 'os')만 쓴다 —
 * 띄울 때 잰 시각이나 조회하지 못한 기록은 null(같은 프로세스인지 입증할 수 없음). POSIX는 지금 그대로 leaderStart
 */
export const callStart = (c, platform = process.platform) => (platform !== 'win32' ? c.leaderStart : c.startFrom === 'os' && Number.isFinite(c.leaderStart) ? c.leaderStart : null);

/**
 * 외부 명령 하나 (Windows 정리용: PowerShell·taskkill). 콘솔 창 없이, 시간 한도를 넘기면 끝내고 매달리지 않는다.
 * → Promise<{ code(null: 띄우지 못함·시간 초과), stdout, stderr, error? }>
 */
export function runCmd(bin, args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return resolve({ code: null, stdout: '', stderr: '', error: e.message });
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const end = (r) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve({ stdout, stderr, ...r });
    };
    const t = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      child.stdout.destroy();
      child.stderr.destroy();
      end({ code: null, error: `${timeoutMs}ms 안에 끝나지 않음` });
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => end({ code: null, error: e.message }));
    child.on('close', (code) => end({ code }));
  });
}

// 모든 프로세스의 pid·부모 pid·생성 시각(유닉스 ms 정수)을 한 줄씩. 숫자만 찍어 로캘과 관계없게 하고, 따옴표 문제 없게 -EncodedCommand로 넘긴다.
// 생성 시각은 늘 같은 식(ToUnixTimeMilliseconds: ms 미만 버림)이라 띄운 직후·재시작·종료 때의 조회를 정확히 비교할 수 있다
const PS_LIST =
  "$ErrorActionPreference='Stop'; Get-CimInstance -ClassName Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";
export const PS_LIST_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PS_LIST, 'utf16le').toString('base64')];

/** taskkill 인수: 그 pid와 자손 트리를 강제로 끝낸다 */
export const taskkillArgs = (pid) => ['/PID', String(pid), '/T', '/F'];

/** 프로세스 목록 출력 → [{ pid, ppid, start }] | null(빈 출력이나 깨진 줄이 있으면 확인 못 함) */
export function parseProcList(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    const m = /^(\d+) (\d+) (\d+)$/.exec(l);
    if (!m) return null;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), start: Number(m[3]) });
  }
  return out.length ? out : null;
}

/**
 * 뿌리를 따라가도 되나: 목록에 그 번호가 없으면(끝남 — Windows는 남은 자식이 부모 번호를 그대로 가진다) 따라간다.
 * 있으면 같은 신원일 때만: 생성 시각을 알면 정확히 같을 때, 모르면 아직 끝나지 않은 리더(dead 아님 — Node가 핸들을 쥐고 있어 번호가 재사용되지 않음)일 때.
 * 다른 생성 시각으로 있으면 번호가 재사용된 다른 프로세스다: 그 부모 관계로 새 자손을 찾지 않는다
 */
function rootOk(procs, r) {
  const e = procs.find((q) => q.pid === r.pid);
  if (!e) return true;
  return Number.isFinite(r.start) ? sameStart(e.start, r.start) : !r.dead;
}

/**
 * 뿌리들(roots: [{ pid, start, floor?, dead? }] — 리더와 이미 확인한 자손)의 자손 [{ pid, ppid, start }]: 부모 pid 사슬을 따라가되,
 * 자식은 부모 이후에 생긴 것만(끝난 부모의 번호를 재사용한 다른 프로세스의 자식을 섞지 않게). 뿌리의 번호가 다른 생성 시각으로 있으면 그 뿌리는 따라가지 않는다(rootOk).
 * 뿌리의 생성 시각을 모르면 floor(띄우기 직전 시각 등)를 하한으로, 그것도 없으면 시각으로 거르지 않는다
 */
export function treeOf(procs, roots) {
  const out = [];
  const seen = new Set();
  let front = [];
  for (const r of roots) {
    if (!r || !Number.isInteger(r.pid) || !rootOk(procs, r)) continue;
    seen.add(r.pid);
    front.push({ pid: r.pid, start: Number.isFinite(r.start) ? r.start : r.floor });
  }
  while (front.length) {
    const next = [];
    for (const p of front) {
      for (const q of procs) {
        if (q.ppid !== p.pid || seen.has(q.pid) || q.pid === q.ppid) continue;
        if (Number.isFinite(p.start) && q.start < p.start) continue;
        seen.add(q.pid);
        out.push(q);
        next.push(q);
      }
    }
    front = next;
  }
  return out;
}

/** (pid, start) 프로세스의 자손 (treeOf의 뿌리 하나) */
export const descendants = (procs, pid, start) => treeOf(procs, [{ pid, start }]);

/** 목록에 (pid, start) 프로세스가 살아 있나 (생성 시각까지 같아야 같은 프로세스) */
export const aliveIn = (procs, t) => procs.some((q) => q.pid === t.pid && sameStart(q.start, t.start));

const idKey = (p) => `${p.pid}:${p.start}`;

/** 뿌리(리더 + 이미 확인한 자손)에서 찾은 새 자손을 tracked(Map 키 → { pid, start })에 더한다. → 새로 더한 수 */
function discover(procs, leader, tracked) {
  let added = 0;
  for (const d of treeOf(procs, [leader, ...tracked.values()])) {
    if (tracked.has(idKey(d))) continue;
    tracked.set(idKey(d), { pid: d.pid, start: d.start });
    added++;
  }
  return added;
}

/**
 * 살아 있는 기록 프로세스 중 트리의 꼭대기만 끝낸다(/T가 그 아래를 함께 끝낸다. 부모로 보는 것은 같은 기록 중 자식보다 먼저 생긴 것뿐).
 * 종료 요청 직전 그 대상의 신원(pid + 생성 시각)을 목록으로 확인한다: 첫 대상은 방금 뜬 procs(없으면 새로 조회)로, 그 뒤는 앞의 taskkill을 기다린 사이 바뀌었을 수 있어 다시 조회한다.
 * 다른 생성 시각이거나 조회에 실패하면 요청하지 않는다. 요청의 성공 코드는 판정에 쓰지 않는다(사라짐은 다음 조회로만 확인)
 */
async function killTops(ops, procs, left) {
  let fresh = procs ?? (await ops.list());
  if (!fresh) return;
  const byPid = new Map(left.map((t) => [t.pid, t]));
  const ppid = new Map(fresh.map((q) => [q.pid, q.ppid]));
  const tops = left.filter((t) => {
    const parent = byPid.get(ppid.get(t.pid));
    return !(parent && parent !== t && parent.start <= t.start);
  });
  for (const t of tops) {
    if (!fresh) fresh = await ops.list();
    if (!fresh) return;
    if (aliveIn(fresh, t)) await ops.killTree(t.pid);
    fresh = null;
  }
}

/**
 * 프로세스 조작. POSIX: 지금의 그룹 신호·ps 함수 그대로. Windows: list(목록 조회 → [{pid, ppid, start}] | null), killTree(pid → taskkill /T /F 성공 여부).
 * run: 외부 명령 실행기 (bin, args, { timeoutMs }) → Promise<{ code, stdout }> — 시험이 가짜를 넣는다
 */
export function procOps(platform = process.platform, { run = runCmd, timeoutMs = 15_000 } = {}) {
  if (platform !== 'win32') return { platform, signalGroup, groupAlive, reapGroup, leaderStart };
  return {
    platform,
    async list() {
      const r = await run('powershell.exe', PS_LIST_ARGS, { timeoutMs });
      return r && r.code === 0 ? parseProcList(r.stdout) : null;
    },
    async killTree(pid) {
      const r = await run('taskkill.exe', taskkillArgs(pid), { timeoutMs });
      return !!r && r.code === 0;
    },
  };
}

/**
 * 기록한 프로세스(tracked: Map 키 → { pid, start })와 뿌리(리더·기록한 자손)의 남은 자손이 모두 사라질 때까지 끝내고 확인한다.
 * 끝내는 대상은 지금 목록에서 기록과 생성 시각이 같은 것(같은 신원)뿐이다. 목록으로 확인했을 때만 true.
 * 조회가 계속 실패하거나 시간 한도(ms, 기본 ops.reapMs 또는 10초) 안에 사라지지 않으면 false.
 * onTrack(): 새 자손을 tracked에 더했을 때마다 (호출 기록에 곧바로 저장하게)
 */
export async function reapWin(ops, leader, tracked, ms = ops.reapMs ?? 10_000, { onTrack } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const procs = await ops.list();
    if (procs) {
      if (discover(procs, leader, tracked)) onTrack?.();
      const left = [...tracked.values()].filter((t) => aliveIn(procs, t));
      if (!left.length) return true;
      // 남은 것은 다음 조회에서 다시 본다
      await killTops(ops, procs, left);
    }
    if (Date.now() > end) return false;
    await sleep(200);
  }
}

/** 호출 기록의 리더·확인한 자손 → { leader(생성 시각을 알 때만 뿌리), tracked: Map } */
function recordOf(pgid, start, tracked) {
  const leader = Number.isInteger(pgid) && Number.isFinite(start) ? { pid: pgid, start } : null;
  const set = new Map();
  if (leader) set.set(idKey(leader), leader);
  for (const t of tracked || []) if (Number.isInteger(t?.pid) && Number.isFinite(t?.start)) set.set(idKey(t), { pid: t.pid, start: t.start });
  return { leader, set };
}

/** onTrack에 넘길 기록한 자손 목록 (리더 제외) */
const trackedList = (set, leader) => [...set.values()].filter((t) => !(leader && t.pid === leader.pid && t.start === leader.start));

/**
 * 재시작·종료·다시 시도 정리: 기록한 리더(같은 생성 시각일 때만)와 이미 확인한 자손(tracked: [{ pid, start }] — 부모가 사라져도 각자의 신원으로),
 * 그 뿌리들에서 새로 찾은 자손 중 지금 살아 있는 것이 있으면 끝내고 사라진 것을 확인한다(true). 끝낼 것이 없거나 조회가 실패하면 false.
 * 리더의 생성 시각을 모르면 리더는 끝내지 않는다. onTrack(목록): 정리 중 새로 확인한 신원을 포함한 자손 목록(리더 제외)
 */
async function killStaleWin(pgid, start, ops, tracked, onTrack) {
  const { leader, set } = recordOf(pgid, start, tracked);
  if (!set.size) return false;
  const procs = await ops.list();
  if (!procs) return false;
  const report = () => onTrack?.(trackedList(set, leader));
  if (discover(procs, leader, set)) report();
  if (![...set.values()].some((t) => aliveIn(procs, t))) return false;
  return reapWin(ops, leader, set, undefined, { onTrack: report });
}

/**
 * Windows의 groupGone: 기록한 리더(같은 생성 시각)·이미 확인한 자손(tracked)·그 뿌리들의 자손이 목록에 하나도 없으면 true. 목록을 얻지 못하면 false.
 * 리더의 생성 시각을 모르면(조회하지 못한 기록) 그 번호의 프로세스도, 그 번호를 부모로 가진 프로세스도 없어야 true (입증할 수 없으면 false)
 */
async function groupGoneWin(pgid, start, ops, tracked, onTrack) {
  const { leader, set } = recordOf(pgid, start, tracked);
  if (!Number.isInteger(pgid) && !set.size) return true;
  const procs = await ops.list();
  if (!procs) return false;
  if (discover(procs, leader, set)) onTrack?.(trackedList(set, leader));
  if ([...set.values()].some((t) => aliveIn(procs, t))) return false;
  if (!leader && Number.isInteger(pgid)) return !procs.some((q) => q.pid === pgid || q.ppid === pgid);
  return true;
}

/**
 * Windows의 runProcess. 이미 중단된 요청이면 띄우지 않는다(notStarted). 콘솔 창 없이 띄우고 곧바로 onSpawn(pid, null),
 * 목록 조회로 실제 생성 시각을 알면 onSpawn(pid, 생성 시각)을 다시 부른다(리더가 끝나기 전 — Node가 핸들을 쥐고 있어 번호가 재사용되지 않는 동안 — 의 목록만 쓴다).
 * 중단·시간 초과는 자손 목록을 먼저 떠 둔 뒤 taskkill /T /F, 정상 종료 뒤엔 리더가 남긴 자손을 끝낸다. 끝에 reapWin으로 기록한 프로세스가 모두 사라진 것을 확인한다(reaped).
 * 리더가 끝난 것을 알 수 없으면(exit 없음) 사라짐이 아니다. 리더가 끝났는데 파이프를 쥔 자손 때문에 close가 오지 않으면(또는 끝내기에 실패하면)
 * closeWaitMs 뒤 파이프를 닫고 마무리한다 — 매달리지 않는다. stderrRaw: 표준 오류의 마지막 64KB 바이트(실행 불가 판정이 콘솔 코드 페이지로 푼다).
 * 자손은 리더와 이미 확인한 자손을 뿌리로 찾는다(중간 부모가 끝나도 손자를 놓치지 않게, 뿌리 번호가 다른 생성 시각이면 따라가지 않음).
 * onTrack(목록): 실행 중·종료 처리 중 새 자손 신원 [{ pid, start }](리더 제외, 누적)을 확인할 때마다 — 호출 기록에 곧바로 저장해 다시 시도·재시작·서버 종료 정리가 쓴다
 */
function runProcessWin({ bin, args, cwd, input = '', env, logFile, timeoutMs, signal, onSpawn, onTrack, capture = false, windowsVerbatimArguments, ops: given, closeWaitMs, exitWaitMs = 300, reapMs }) {
  const ops = given || procOps('win32');
  // 확인·마무리 한도: 인수 → ops에 적힌 값(시험이 가짜 ops로 줄인다) → 기본
  closeWaitMs ??= ops.closeWaitMs ?? 5000;
  reapMs ??= ops.reapMs ?? 10_000;
  if (signal?.aborted) return Promise.resolve({ code: null, signal: null, out: '', tail: '', timedOut: false, aborted: true, reaped: true, notStarted: true });
  return new Promise((resolve) => {
    const fd = logFile ? fs.openSync(logFile, 'a') : null;
    let out = '';
    let tail = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer = null;
    let exitTimer = null;
    let closeTimer = null;
    let killing = null;
    let exited = null;
    const bufs = { out: [], err: [] };
    let errRaw = Buffer.alloc(0);
    const write = (d) => {
      if (fd !== null) fs.writeSync(fd, d);
      tail = (tail + d).slice(-4000);
    };
    const t0 = Date.now();
    let child;
    try {
      child = spawn(bin, args, spawnOptions('win32', { cwd, env, windowsVerbatimArguments }));
    } catch (e) {
      if (fd !== null) fs.closeSync(fd);
      return resolve({ code: null, spawnError: e.message, out: '', tail: '', reaped: true });
    }
    const pid = child.pid;
    const leader = { pid, start: null };
    const tracked = new Map();
    // 리더의 신원(뿌리): 실제 생성 시각을 알면 그것으로. 모르면 띄우기 직전 시각을 자손의 하한으로 — 끝난 뒤(dead)에는 그 번호를 가진 프로세스는 다른 프로세스다
    const root = () => (leader.start !== null ? { pid, start: leader.start } : { pid, start: null, floor: t0, dead: exited !== null });
    // 확인한 자손 신원(리더 제외)을 호출 기록에 곧바로 넘긴다 (누적: 한 번 확인한 것은 빠지지 않는다)
    const report = () => onTrack?.([...tracked.values()].filter((t) => !(t.pid === pid && t.start === leader.start)));
    // 실행 중·종료 처리 중 뜬 목록마다: 리더의 실제 생성 시각(리더가 아직 끝나지 않았을 때의 목록에서 그 번호)과 새 자손을 기록한다
    const learn = (procs) => {
      if (!procs) return;
      if (leader.start === null && exited === null && !settled) {
        const me = procs.find((q) => q.pid === pid);
        if (me) {
          leader.start = me.start;
          tracked.set(idKey(leader), { pid, start: me.start });
          onSpawn?.(pid, me.start);
        }
      }
      if (discover(procs, root(), tracked)) report();
    };
    // 자손 목록을 떠 두고 리더 트리와 기록한 것을 끝낸다. 목록을 얻지 못하면 아직 끝나지 않은 리더만(핸들을 쥐고 있어 번호가 재사용되지 않음)
    const killAll = async () => {
      const procs = await ops.list();
      learn(procs);
      if (!procs) {
        if (exited === null) await ops.killTree(pid);
        return;
      }
      const left = [...tracked.values()].filter((t) => aliveIn(procs, t));
      // 생성 시각을 모르는 리더가 아직 끝나지 않았으면 그 번호는 우리 것이다(핸들) — 먼저 끝낸다. 그 뒤 대상은 killTops가 다시 조회해 신원을 확인한다
      if (exited === null && !left.some((t) => t.pid === pid)) {
        await ops.killTree(pid);
        return killTops(ops, null, left);
      }
      await killTops(ops, procs, left);
    };
    const closeLater = () => {
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ code: exited?.code ?? null, signal: exited?.signal ?? null });
      }, closeWaitMs);
    };
    const kill = () => {
      if (!killing) killing = killAll().catch(() => {});
      killing.finally(closeLater);
    };
    const stop = () => {
      if (aborted || !pid) return;
      aborted = true;
      kill();
    };
    const finish = async (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitTimer);
      clearTimeout(closeTimer);
      signal?.removeEventListener('abort', stop);
      if (killing) await killing;
      let reaped = true;
      if (pid) {
        reaped = await reapWin(ops, root(), tracked, reapMs, { onTrack: report }).catch(() => false);
        // 생성 시각을 모르는 리더가 끝났다는 exit도 없으면 리더가 사라진 것을 입증할 수 없다
        if (exited === null && leader.start === null) reaped = false;
      }
      if (fd !== null) fs.closeSync(fd);
      const all = capture ? { stdoutAll: Buffer.concat(bufs.out).toString('utf8'), stderrAll: Buffer.concat(bufs.err).toString('utf8') } : {};
      resolve({ ...r, ...all, out, tail, stderrRaw: errRaw, timedOut, aborted, reaped });
    };
    if (pid) {
      onSpawn?.(pid, null);
      ops.list().then(learn, () => {});
    }
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    if (timeoutMs) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        kill();
      }, timeoutMs);
    }
    // 리더가 끝났는데 close가 늦으면(파이프를 쥔 자손) 남은 자손을 끝낸다
    child.on('exit', (code, sig) => {
      exited = { code, signal: sig ?? null };
      if (!aborted && !timedOut) exitTimer = setTimeout(kill, exitWaitMs);
    });
    child.stdout.on('data', (d) => {
      if (capture) bufs.out.push(d);
      out += d;
      write(d);
    });
    child.stderr.on('data', (d) => {
      if (capture) bufs.err.push(d);
      errRaw = Buffer.concat([errRaw, d]);
      if (errRaw.length > 65536) errRaw = errRaw.subarray(errRaw.length - 65536);
      write(d);
    });
    child.stdin.on('error', () => {});
    child.on('error', (e) => finish({ code: null, spawnError: e.message }));
    child.on('close', (code, sig) => finish({ code, signal: sig ?? null }));
    child.stdin.end(input);
  });
}
