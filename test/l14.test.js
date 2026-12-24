// L14: Windows 로컬 지원 — 플랫폼을 인수로 바꿔 이 기기(macOS·Linux)에서 win32 경로를 시험한다.
// 실제 taskkill·PowerShell·cmd.exe는 부르지 않는다: 외부 명령 실행기(run)와 프로세스 조작(ops)을 가짜로 넣는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { spawn as spawnAsync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentCommand, claudeArgs, codexArgs, GIT_DENY } from '../src/agents.js';
import * as E from '../src/engine.js';
import * as G from '../src/git.js';
import { compareLint, relativize } from '../src/lint.js';
import { cantRun, cmdShimTarget, commandWords, findGitBash, notFoundName, resolveAgentBin, samePath, shellCommand, shellNote } from '../src/platform.js';
import {
  callStart,
  descendants,
  groupGone,
  killStale,
  parseProcList,
  procOps,
  reapWin,
  runProcess,
  spawnOptions,
  taskkillArgs,
  treeOf,
} from '../src/proc.js';
import { buildPrompt } from '../src/prompts.js';
import { createHandler, startServer, stopRunningCalls } from '../src/server.js';
import * as S from '../src/store.js';
import { homePath, relPath, shownPath } from '../ui/paths.js';
import { asPlatform } from './app-helpers.js';
import { allMet, alive, BIN, FAKE, git, implOk, medNone, setupFake, sleep, taskFile, tmpdir, waitFor } from './helpers.js';

const README = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const SKILL = fs.readFileSync(new URL('../skills/logpose/SKILL.md', import.meta.url), 'utf8');

// ───────────── 가짜 프로세스 조작 ─────────────

/** 이 기기의 실제 프로세스 목록(ps)을 Windows 목록 꼴로: [{ pid, ppid, start }] (시작 시각은 초 단위) */
function psList() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (r.status !== 0) return null;
  return r.stdout
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), start: Date.parse(m[3]) }));
}

// 이 기기는 부모가 끝난 자식을 init(1)에 붙이지만 Windows는 부모 번호를 그대로 둔다: 리더가 적어 둔 "자식 부모" 쌍으로 되돌린다
const ADOPT = path.join(tmpdir(), 'adopt.txt');
fs.writeFileSync(ADOPT, '');
function winList() {
  const ps = psList();
  if (!ps) return null;
  const was = new Map(fs.readFileSync(ADOPT, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ').map(Number)));
  return ps.map((p) => (p.ppid === 1 && was.has(p.pid) ? { ...p, ppid: was.get(p.pid) } : p));
}

/**
 * 가짜 Windows ops: 목록은 실제 ps(Windows처럼 끝난 부모의 번호 유지), taskkill /T /F는 그 pid와 자손에 실제 SIGKILL. calls에 호출 기록.
 * killFails: taskkill이 실패(아무것도 끝내지 않음), listFails: 조회 실패(null)
 */
function fakeWinOps({ killFails = false, listFails = false } = {}) {
  const calls = { list: 0, kill: [] };
  return {
    calls,
    platform: 'win32',
    async list() {
      calls.list++;
      return listFails ? null : winList();
    },
    async killTree(pid) {
      calls.kill.push(pid);
      if (killFails) return false;
      const procs = winList() || [];
      const me = procs.find((p) => p.pid === pid);
      for (const p of [...(me ? descendants(procs, pid, me.start) : []), { pid }]) {
        try {
          process.kill(p.pid, 'SIGKILL');
        } catch {}
      }
      return true;
    },
  };
}

// 리더(node)가 손자(node, 파이프 상속)를 띄우고 손자 pid를 표준 출력에 찍은 뒤 leaderMs 동안 기다렸다 끝난다(손자는 남는다)
const TREE = (leaderMs) =>
  `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});c.unref();` +
  `require('fs').appendFileSync(${JSON.stringify(ADOPT)},c.pid+' '+process.pid+'\\n');console.log('GC='+c.pid);setTimeout(()=>{},${leaderMs});`;
const gcOf = (out) => Number(/GC=(\d+)/.exec(out)?.[1]);

// ───────────── C1: 프로세스 끝내기 ─────────────

test('L14 C1·C7: taskkill 인수는 /PID <pid> /T /F, 목록 조회는 PowerShell을 숫자 출력으로 시간 한도와 함께 부른다', async () => {
  assert.deepEqual(taskkillArgs(123), ['/PID', '123', '/T', '/F']);
  const seen = [];
  const run = async (bin, args, opt) => {
    seen.push({ bin, args, opt });
    return bin === 'taskkill.exe' ? { code: 0, stdout: '' } : { code: 0, stdout: '4 0 1700000000000\r\n123 4 1700000001000\r\n' };
  };
  const ops = procOps('win32', { run, timeoutMs: 777 });
  assert.equal(await ops.killTree(123), true);
  assert.deepEqual(seen[0], { bin: 'taskkill.exe', args: ['/PID', '123', '/T', '/F'], opt: { timeoutMs: 777 } });
  assert.deepEqual(await ops.list(), [
    { pid: 4, ppid: 0, start: 1700000000000 },
    { pid: 123, ppid: 4, start: 1700000001000 },
  ]);
  assert.equal(seen[1].bin, 'powershell.exe');
  assert.ok(seen[1].args.includes('-NoProfile') && seen[1].args.includes('-EncodedCommand'), seen[1].args.join(' '));
  assert.equal(seen[1].opt.timeoutMs, 777);
  const script = Buffer.from(seen[1].args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /Win32_Process/);
  assert.match(script, /ToUnixTimeMilliseconds/);
  // 실패한 taskkill·조회, 시간 초과(code null)는 성공이 아니다
  const bad = procOps('win32', { run: async () => ({ code: null, stdout: '' }) });
  assert.equal(await bad.killTree(1), false);
  assert.equal(await bad.list(), null);
});

test('L14 C1·C7: 목록 파서 — 빈 출력·깨진 줄은 확인 못 함(null)', () => {
  assert.equal(parseProcList(''), null);
  assert.equal(parseProcList('\r\n\r\n'), null);
  assert.equal(parseProcList('12 4 1700000000000\r\nGet-CimInstance : 오류\r\n'), null);
  assert.equal(parseProcList('12 4 1.7e12'), null);
  assert.deepEqual(parseProcList('12 4 1700000000000\n'), [{ pid: 12, ppid: 4, start: 1700000000000 }]);
});

test('L14 C1·C7: 자손 — 부모 pid 사슬을 따라가되 부모보다 먼저 생긴 프로세스(번호 재사용)는 넣지 않는다', () => {
  const procs = [
    { pid: 10, ppid: 1, start: 5000 },
    { pid: 11, ppid: 10, start: 6000 }, // 자식
    { pid: 12, ppid: 11, start: 7000 }, // 손자
    { pid: 13, ppid: 10, start: 1000 }, // 10번이 재사용되기 전의 옛 부모가 남긴 프로세스
    { pid: 14, ppid: 99, start: 6000 },
  ];
  assert.deepEqual(descendants(procs, 10, 5000).map((p) => p.pid), [11, 12]);
  // 리더가 끝나 목록에 없어도 남은 자식은 부모 번호를 그대로 가진다
  assert.deepEqual(descendants(procs.slice(1), 10, 5000).map((p) => p.pid), [11, 12]);
});

test('L14 C1·C7: 끝낸 것이 목록으로 확인되면 reaped true, taskkill이 실패해 살아 있거나 조회가 실패하면 false', async () => {
  const leader = { pid: 500, start: 1_000_000 };
  const mk = (seq, killOk = true) => {
    let i = 0;
    const kills = [];
    return {
      kills,
      ops: {
        list: async () => seq[Math.min(i++, seq.length - 1)],
        killTree: async (pid) => (kills.push(pid), killOk),
      },
    };
  };
  const live = [
    { pid: 500, ppid: 4, start: 1_000_000 },
    { pid: 501, ppid: 500, start: 1_000_900 },
  ];
  let f = mk([live, [{ pid: 4, ppid: 0, start: 0 }]]);
  let tracked = new Map([['500:1000000', leader]]);
  assert.equal(await reapWin(f.ops, leader, tracked, 2000), true);
  assert.deepEqual(f.kills, [500], '트리의 꼭대기(리더)를 /T로 끝낸다');
  // 리더가 이미 끝나 남은 자손만 있으면 그 자손을 끝낸다
  f = mk([[live[1]], []]);
  assert.equal(await reapWin(f.ops, leader, new Map([['500:1000000', leader]]), 2000), true);
  assert.deepEqual(f.kills, [501]);
  f = mk([live], false);
  assert.equal(await reapWin(f.ops, leader, new Map([['500:1000000', leader]]), 300), false, 'taskkill이 실패해 계속 살아 있음');
  f = mk([null]);
  assert.equal(await reapWin(f.ops, leader, new Map([['500:1000000', leader]]), 300), false, '조회 실패');
  // 같은 번호지만 다른 시각에 생긴 프로세스는 우리 것이 아니다: 끝내지 않고 사라진 것으로 본다
  f = mk([[{ pid: 500, ppid: 4, start: 9_000_000 }]]);
  tracked = new Map([['500:1000000', leader]]);
  assert.equal(await reapWin(f.ops, leader, tracked, 300), true);
  assert.deepEqual(f.kills, []);
});

test('L14 C1·C7: 재시작 정리 — 같은 pid에 다른 시작 시각이면 끝내지 않고(groupGone true), 같은 시각이면 트리를 끝낸다', async () => {
  const start = 1_700_000_000_000;
  const kills = [];
  let procs = [{ pid: 700, ppid: 1, start: start + 5000 }];
  const ops = { list: async () => procs, killTree: async (pid) => (kills.push(pid), (procs = []), true) };
  assert.equal(await killStale(700, start, { platform: 'win32', ops }), false);
  assert.deepEqual(kills, [], '번호가 재사용된 다른 프로세스는 끝내지 않는다');
  assert.equal(await groupGone(700, start, { platform: 'win32', ops }), true);
  procs = [
    { pid: 700, ppid: 1, start },
    { pid: 701, ppid: 700, start: start + 600 },
  ];
  assert.equal(await groupGone(700, start, { platform: 'win32', ops }), false);
  assert.equal(await killStale(700, start, { platform: 'win32', ops }), true);
  assert.deepEqual(kills, [700]);
  assert.equal(await groupGone(700, start, { platform: 'win32', ops }), true);
  // 조회 실패는 사라짐이 아니다
  assert.equal(await groupGone(700, start, { platform: 'win32', ops: { list: async () => null } }), false);
  assert.equal(await groupGone(undefined, start, { platform: 'win32', ops: { list: async () => null } }), true, '띄운 적이 없으면 true');
  // 생성 시각을 모르는 기록: 끝내지 않고, 그 번호(또는 그 번호를 부모로 가진 프로세스)가 남아 있으면 사라짐이 아니다
  procs = [{ pid: 702, ppid: 1, start }];
  assert.equal(await killStale(702, null, { platform: 'win32', ops }), false);
  assert.deepEqual(kills, [700]);
  assert.equal(await groupGone(702, null, { platform: 'win32', ops }), false);
  procs = [{ pid: 703, ppid: 702, start }];
  assert.equal(await groupGone(702, null, { platform: 'win32', ops }), false, '자식이 남음');
  procs = [{ pid: 9, ppid: 1, start }];
  assert.equal(await groupGone(702, null, { platform: 'win32', ops }), true);
});

test('L14 C1·C7: spawn 옵션 — POSIX는 지금 그대로(detached, 파이프 셋), Windows는 detached 없이 windowsHide', () => {
  const env = { A: '1' };
  for (const p of ['darwin', 'linux']) {
    assert.deepEqual(spawnOptions(p, { cwd: '/w', env }), { cwd: '/w', env: { ...process.env, A: '1' }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  }
  const w = spawnOptions('win32', { cwd: 'C:\\w', env, windowsVerbatimArguments: true });
  assert.deepEqual(w, { cwd: 'C:\\w', env: { ...process.env, A: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  assert.equal('detached' in w, false, '새 콘솔 창이 뜨지 않게');
  assert.equal('windowsVerbatimArguments' in spawnOptions('win32', { cwd: 'C:\\w' }), false, '에이전트 인수는 Node가 따옴표를 붙인다');
});

test('L14 C1·C7: win32 runProcess — 중단하면 자손 목록을 떠 두고 트리를 끝내 손자까지 사라지고 결과가 돌아온다', async () => {
  const ops = fakeWinOps();
  const ctl = new AbortController();
  let spawned = null;
  const seen = [];
  const p = runProcess({ platform: 'win32', ops, bin: process.execPath, args: ['-e', TREE(60_000)], cwd: tmpdir(), signal: ctl.signal, onSpawn: (pid, start) => (seen.push(start), (spawned = { pid, start })) });
  await waitFor(() => spawned?.start);
  assert.equal(seen[0], null, '띄운 직후엔 번호만 (생성 시각은 조회 뒤)');
  assert.equal(spawned.start, winList().find((q) => q.pid === spawned.pid).start, '목록에서 조회한 실제 생성 시각을 준다');
  await sleep(500);
  ctl.abort();
  const r = await p;
  assert.equal(r.aborted, true);
  assert.equal(r.reaped, true);
  const gc = gcOf(r.out);
  assert.ok(gc > 0, r.out);
  assert.equal(alive(gc), false, '손자도 끝남');
  assert.equal(alive(spawned.pid), false);
  assert.ok(ops.calls.kill.includes(spawned.pid), 'taskkill로 리더 트리를 끝냄');
});

test('L14 C1·C7: win32 runProcess — 시간 초과도 손자까지 끝내고, 정상 종료가 남긴 자손(파이프를 쥔)도 끝내고 돌아온다', async () => {
  let ops = fakeWinOps();
  let r = await runProcess({ platform: 'win32', ops, bin: process.execPath, args: ['-e', TREE(60_000)], cwd: tmpdir(), timeoutMs: 800 });
  assert.equal(r.timedOut, true);
  assert.equal(r.reaped, true);
  assert.equal(alive(gcOf(r.out)), false);
  ops = fakeWinOps();
  const t0 = Date.now();
  r = await runProcess({ platform: 'win32', ops, bin: process.execPath, args: ['-e', TREE(100)], cwd: tmpdir(), exitWaitMs: 100 });
  assert.equal(r.code, 0);
  assert.equal(r.reaped, true);
  assert.equal(alive(gcOf(r.out)), false, '리더가 남긴 손자를 끝냄');
  assert.ok(Date.now() - t0 < 8000, '매달리지 않음');
});

test('L14 C1·C7: win32 runProcess — taskkill이 실패하거나 조회가 실패하면 reaped false로 시간 안에 돌아온다(→ reap 막힘)', async (t) => {
  for (const opt of [{ killFails: true }, { listFails: true }]) {
    const ops = fakeWinOps(opt);
    const ctl = new AbortController();
    let pid = null;
    const p = runProcess({ platform: 'win32', ops, bin: process.execPath, args: ['-e', TREE(60_000)], cwd: tmpdir(), signal: ctl.signal, onSpawn: (x) => (pid = x), closeWaitMs: 300, reapMs: 500 });
    await waitFor(() => pid);
    await sleep(300);
    const t0 = Date.now();
    ctl.abort();
    const r = await p;
    t.after(() => fakeWinOps().killTree(pid));
    assert.equal(r.aborted, true);
    assert.equal(r.reaped, false, JSON.stringify(opt));
    assert.ok(Date.now() - t0 < 5000, '매달리지 않음');
    await fakeWinOps().killTree(pid);
  }
});

test('L14 C1·C7: Windows 서버 종료 — 이 프로세스가 돌리던 진행 중 호출마다 트리를 끝내고, POSIX에서는 아무것도 하지 않는다', async () => {
  const dir = tmpdir();
  const mk = (id, runner, calls) => {
    fs.mkdirSync(S.callsDir(dir, id), { recursive: true });
    S.save(dir, { id, status: 'RUNNING', runner, calls });
  };
  mk('T-0001', { pid: process.pid }, [
    { n: 1, status: 'ok', pgid: 100, leaderStart: 1000, startFrom: 'os' },
    { n: 2, status: 'running', pgid: 200, leaderStart: 2000, startFrom: 'os' },
  ]);
  mk('T-0002', { pid: process.pid + 99999 }, [{ n: 1, status: 'running', pgid: 300, leaderStart: 3000, startFrom: 'os' }]);
  let procs = [
    { pid: 100, ppid: 1, start: 1000 },
    { pid: 200, ppid: 1, start: 2000 },
    { pid: 300, ppid: 1, start: 3000 },
  ];
  const kills = [];
  const ops = { list: async () => procs, killTree: async (pid) => (kills.push(pid), (procs = procs.filter((p) => p.pid !== pid)), true) };
  assert.deepEqual(await stopRunningCalls({ dataDir: dir, platform: 'darwin', ops }), []);
  assert.deepEqual(kills, []);
  const r = await stopRunningCalls({ dataDir: dir, platform: 'win32', ops });
  assert.deepEqual(kills, [200], '이 서버의 진행 중 호출만');
  assert.deepEqual(r, [{ id: 'T-0001', n: 2, pgid: 200, gone: true }]);
});

// ───────────── C2: 실행 파일 찾기 ─────────────

const SHIM = (rel) => `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
\r
IF EXIST "%dp0%\\node.exe" (\r
  SET "_prog=%dp0%\\node.exe"\r
) ELSE (\r
  SET "_prog=node"\r
  SET PATHEXT=%PATHEXT:;.JS;=;%\r
)\r
\r
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${rel}" %*\r
`;

/** path.win32와 가짜 파일 목록 (대소문자 무시) */
function fakeFs(files) {
  const m = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  return { pathImpl: path.win32, exists: (p) => m.has(p.toLowerCase()), read: (p) => m.get(p.toLowerCase()) };
}
const NPM = 'C:\\Users\\me\\AppData\\Roaming\\npm';
const CLI = 'node_modules\\@anthropic-ai\\claude-code\\cli.js';

test('L14 C2·C7: npm 실행기 글에서 대상 스크립트를 푼다 (지금 꼴·옛 꼴, node.exe는 대상이 아님)', () => {
  assert.equal(cmdShimTarget(SHIM(CLI)), CLI);
  assert.equal(cmdShimTarget('@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n)'), 'node_modules\\@openai\\codex\\bin\\codex.js');
  assert.equal(cmdShimTarget('@echo off\r\npython -m thing %*\r\n'), null);
});

test('L14 C2·C7: Windows 실행 파일 찾기 — .exe는 그대로, npm .cmd만 있으면 node + cli.js, 옆에 node.exe가 있으면 그것', () => {
  const env = { Path: `C:\\Windows\\system32;"${NPM}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS' };
  const files = { [`${NPM}\\claude.cmd`]: SHIM(CLI), [`${NPM}\\${CLI}`]: '' };
  let r = resolveAgentBin('claude', { platform: 'win32', env, execPath: 'C:\\node\\node.exe', ...fakeFs(files) });
  assert.deepEqual(r, { bin: 'C:\\node\\node.exe', pre: [`${NPM}\\${CLI}`], via: 'cmd-node' });
  r = resolveAgentBin('claude', { platform: 'win32', env, execPath: 'C:\\node\\node.exe', ...fakeFs({ ...files, [`${NPM}\\node.exe`]: '' }) });
  assert.equal(r.bin, `${NPM}\\node.exe`);
  // .exe 설치가 PATH 앞에 있으면 그것
  const exe = 'C:\\Users\\me\\.local\\bin\\claude.exe';
  r = resolveAgentBin('claude', { platform: 'win32', env: { ...env, Path: `C:\\Users\\me\\.local\\bin;${NPM}` }, ...fakeFs({ ...files, [exe]: '' }) });
  assert.deepEqual(r, { bin: exe, pre: [], via: 'exe' });
  // 실행기의 대상이 .exe면 그것을 직접
  const native = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  r = resolveAgentBin('claude', { platform: 'win32', env, ...fakeFs({ [`${NPM}\\claude.cmd`]: SHIM(native), [`${NPM}\\${native}`]: '' }) });
  assert.deepEqual(r, { bin: `${NPM}\\${native}`, pre: [], via: 'cmd-exe' });
});

test('L14 C2·C7: LOGPOSE_CODEX_BIN이 .cmd를 가리켜도 같은 풀이, .js면 node로', () => {
  const rel = 'node_modules\\@openai\\codex\\bin\\codex.js';
  const files = { 'D:\\tools\\codex.cmd': SHIM(rel), [`D:\\tools\\${rel}`]: '' };
  let r = resolveAgentBin('codex', { platform: 'win32', env: { LOGPOSE_CODEX_BIN: 'D:\\tools\\codex.cmd' }, execPath: 'N:\\node.exe', ...fakeFs(files) });
  assert.deepEqual(r, { bin: 'N:\\node.exe', pre: [`D:\\tools\\${rel}`], via: 'cmd-node' });
  // 확장자 없이 적으면 PATHEXT를 붙여 찾는다
  r = resolveAgentBin('codex', { platform: 'win32', env: { LOGPOSE_CODEX_BIN: 'D:\\tools\\codex' }, execPath: 'N:\\node.exe', ...fakeFs(files) });
  assert.equal(r.via, 'cmd-node');
  r = resolveAgentBin('codex', { platform: 'win32', env: { LOGPOSE_CODEX_BIN: `D:\\tools\\${rel}` }, execPath: 'N:\\node.exe', ...fakeFs(files) });
  assert.deepEqual(r, { bin: 'N:\\node.exe', pre: [`D:\\tools\\${rel}`], via: 'script' });
});

test('L14 C2·C7: 찾지 못하거나 풀지 못하면 무엇을 찾았고 어떻게 고치는지 적은 사유', () => {
  let r = resolveAgentBin('claude', { platform: 'win32', env: { PATH: 'C:\\a;C:\\b' }, ...fakeFs({}) });
  assert.ok(r.error, JSON.stringify(r));
  assert.match(r.error, /claude 실행 파일을 찾을 수 없음/);
  assert.ok(r.error.includes('C:\\a\\claude.exe') && r.error.includes('C:\\b\\claude.cmd'), r.error);
  assert.match(r.error, /npm i -g @anthropic-ai\/claude-code/);
  assert.match(r.error, /LOGPOSE_CLAUDE_BIN/);
  r = resolveAgentBin('codex', { platform: 'win32', env: { LOGPOSE_CODEX_BIN: 'E:\\x\\codex.exe' }, ...fakeFs({}) });
  assert.match(r.error, /LOGPOSE_CODEX_BIN=E:\\x\\codex\.exe/);
  r = resolveAgentBin('claude', { platform: 'win32', env: { PATH: 'C:\\a' }, ...fakeFs({ 'C:\\a\\claude.cmd': '@echo off\r\nsomething %*\r\n' }) });
  assert.match(r.error, /C:\\a\\claude\.cmd를 찾았지만 npm 실행기 꼴이 아니/);
  assert.match(r.error, /LOGPOSE_CLAUDE_BIN/);
  // 에이전트 호출은 띄우지 않고 실패(→ 에이전트 진행 불가 막힘)
  const c = agentCommand({ kind: 'claude', role: 'impl', model: 'm', schema: {}, platform: 'win32', env: {} });
  assert.match(c.error, /claude 실행 파일을 찾을 수 없음/);
});

test('L14 C2·C7: 풀어 낸 node + 스크립트로 띄우면 큰따옴표·공백·%·&가 든 JSON 스키마 인수가 그대로 도착한다', async () => {
  const dir = tmpdir();
  const rel = 'node_modules\\@anthropic-ai\\claude-code\\cli.js';
  fs.mkdirSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  fs.writeFileSync(path.join(dir, 'claude.cmd'), SHIM(rel));
  const env = { PATH: dir, PATHEXT: '.EXE;.CMD' };
  const schema = { type: 'object', description: 'say "hi" & 100% done ^ | <x> %PATH% !x!', properties: { 'a b': { type: 'string' } } };
  const c = agentCommand({ kind: 'claude', role: 'impl', model: 'claude-opus-5-5', schema, platform: 'win32', env, gitBash: 'C:\\Git\\bin\\bash.exe' });
  assert.equal(c.error, undefined, c.error);
  assert.equal(c.bin, process.execPath, 'cmd.exe가 아니라 node를 직접');
  assert.equal(c.args[0], path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'));
  assert.deepEqual(c.env, { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe' });
  const r = await runProcess({ bin: c.bin, args: c.args, cwd: dir });
  const got = JSON.parse(r.out);
  assert.deepEqual(got, c.args.slice(1));
  assert.deepEqual(JSON.parse(got[got.indexOf('--json-schema') + 1]), schema);
});

test('L14 C2·C4·C7: POSIX의 에이전트 명령·claude 인수는 전과 같다', () => {
  const schema = { type: 'object' };
  const expect = (tools, deny) => [
    '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--tools', tools.join(','), '--allowedTools', ...tools,
    ...(deny.length ? ['--disallowedTools', ...deny] : []), '--json-schema', '{"type":"object"}', '--model', 'm', '--effort', 'high',
  ];
  for (const platform of ['darwin', 'linux']) {
    assert.deepEqual(claudeArgs({ role: 'impl', model: 'm', effort: 'high', schema, platform }), expect(['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'], GIT_DENY));
    assert.deepEqual(claudeArgs({ role: 'rev1', model: 'm', effort: 'high', schema, platform }), expect(['Read', 'Bash', 'Glob', 'Grep'], GIT_DENY));
    assert.deepEqual(claudeArgs({ role: 'med', model: 'm', effort: 'high', schema, platform }), expect(['Read', 'Glob', 'Grep'], []));
    assert.deepEqual(agentCommand({ kind: 'claude', role: 'impl', model: 'm', effort: 'high', schema, platform, env: {} }), { bin: 'claude', args: expect(['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'], GIT_DENY), env: undefined });
    const files = { schema: '/s.json', out: '/o.txt' };
    assert.deepEqual(agentCommand({ kind: 'codex', role: 'rev2', model: 'sol', cwd: '/w', schema, files, platform, env: { LOGPOSE_CODEX_BIN: '/opt/codex' } }), {
      bin: '/opt/codex',
      args: ['exec', '-m', 'sol', '-s', 'read-only', '-C', '/w', '--skip-git-repo-check', '--color', 'never', '--json', '--output-schema', '/s.json', '-o', '/o.txt', '-'],
    });
    assert.deepEqual(codexArgs({ role: 'impl', model: 'sol', cwd: '/w', schemaFile: '/s', outFile: '/o' }).slice(0, 5), ['exec', '-m', 'sol', '-s', 'workspace-write']);
  }
});

// ───────────── C3: 검사 셸 ─────────────

test('L14 C3·C7: 검사 명령 셸 — Windows는 cmd.exe /d /s /c "<명령>" 원문 그대로(verbatim), POSIX는 /bin/sh -c 그대로', () => {
  for (const cmd of ['npm test', 'msbuild /p:Configuration="Release" app.sln', 'powershell -File "C:\\a b\\t.ps1"', 'echo "a & b" && exit /b 3']) {
    assert.deepEqual(shellCommand(cmd, { platform: 'win32', env: { ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' } }), {
      bin: 'C:\\WINDOWS\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', `"${cmd}"`],
      windowsVerbatimArguments: true,
    });
    for (const p of ['darwin', 'linux']) assert.deepEqual(shellCommand(cmd, { platform: p, env: {} }), { bin: '/bin/sh', args: ['-c', cmd] });
  }
  assert.equal(shellCommand('x', { platform: 'win32', env: { COMSPEC: 'D:\\cmd.exe' } }).bin, 'D:\\cmd.exe', '환경 변수 이름 대소문자 무시');
  assert.equal(shellCommand('x', { platform: 'win32', env: {} }).bin, 'cmd.exe');
});

test('L14 C3·C7: 실행 불가 판정 — Windows 9009(명령을 찾을 수 없음), POSIX 126·127. 보통의 실패 코드는 검사 실패', () => {
  assert.equal(cantRun(9009, 'win32'), true);
  for (const c of [0, 1, 2, 126, 127, 255]) assert.equal(cantRun(c, 'win32'), false, String(c));
  for (const p of ['darwin', 'linux']) {
    assert.equal(cantRun(126, p), true);
    assert.equal(cantRun(127, p), true);
    assert.equal(cantRun(1, p), false);
    assert.equal(cantRun(9009, p), false);
  }
});

test('L14 C3·C7: 구현·수정·검증 지시문은 Windows일 때만 검사 명령 셸(cmd.exe)을 알린다', () => {
  const task = taskFile('/r');
  task.nonScope = [];
  const ctxOf = (platform) => ({ task, round: 2, platform, fixes: [], check: { exit: 0, pass: true, tail: '' }, work: { summary: '' }, reviews: { rev1: allMet(), rev2: allMet() } });
  for (const role of ['impl', 'fix', 'rev1', 'rev2']) {
    const win = buildPrompt(role, ctxOf('win32'));
    assert.ok(win.includes(shellNote('win32')), role);
    assert.match(win, /cmd\.exe/);
    for (const p of ['darwin', 'linux']) {
      const posix = buildPrompt(role, ctxOf(p));
      assert.equal(posix, buildPrompt(role, { ...ctxOf(p), platform: undefined }), '지시문이 전과 같은 글');
      assert.doesNotMatch(posix, /cmd\.exe/);
    }
  }
  for (const role of ['med', 'plan']) assert.doesNotMatch(buildPrompt(role, ctxOf('win32')), /cmd\.exe/, role);
});

// ───────────── C4: Git Bash ─────────────

test('L14 C4·C7: Git Bash 찾기 — CLAUDE_CODE_GIT_BASH_PATH, PATH의 …\\cmd\\git.exe에서 …\\bin\\bash.exe, 없으면 해결법', () => {
  const ex = (...files) => fakeFs(Object.fromEntries(files.map((f) => [f, ''])));
  assert.deepEqual(findGitBash({ env: { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\Git\\bin\\bash.exe' }, ...ex('D:\\Git\\bin\\bash.exe') }), { path: 'D:\\Git\\bin\\bash.exe' });
  let r = findGitBash({ env: { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\nope\\bash.exe' }, ...ex() });
  assert.match(r.error, /CLAUDE_CODE_GIT_BASH_PATH=D:\\nope\\bash\.exe/);
  r = findGitBash({ env: { Path: 'C:\\Windows;E:\\Apps\\Git\\cmd' }, ...ex('E:\\Apps\\Git\\cmd\\git.exe', 'E:\\Apps\\Git\\bin\\bash.exe') });
  assert.deepEqual(r, { path: 'E:\\Apps\\Git\\bin\\bash.exe' });
  r = findGitBash({ env: { ProgramFiles: 'C:\\Program Files' }, ...ex('C:\\Program Files\\Git\\bin\\bash.exe') });
  assert.deepEqual(r, { path: 'C:\\Program Files\\Git\\bin\\bash.exe' });
  r = findGitBash({ env: { Path: 'C:\\Windows' }, ...ex() });
  assert.match(r.error, /Git Bash\(bash\.exe\)를 찾을 수 없음/);
  assert.match(r.error, /Git for Windows/);
  assert.match(r.error, /CLAUDE_CODE_GIT_BASH_PATH/);
  // claude 역할이 없거나 Windows가 아니면 확인하지 않는다
  const task = taskFile('/r');
  assert.equal(E.gitBashFor(task, { platform: 'darwin', env: {} }), null);
  const codexOnly = { roles: Object.fromEntries(Object.entries(task.roles).map(([k, v]) => [k, { ...v, kind: 'codex' }])) };
  assert.equal(E.gitBashFor(codexOnly, { platform: 'win32', env: {} }), null);
  assert.match(E.gitBashFor(task, { platform: 'win32', env: {}, exists: () => false }).error, /Git for Windows/);
});

test('L14 C4·C7: Windows에서 Git Bash가 없으면 claude 역할이 있는 작업은 에이전트를 부르기 전에 이유·해결법으로 멈춘다', async () => {
  const root = tmpdir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const env = setupFake(root, { impl: { result: implOk() } });
  const { id } = E.createTask(taskFile(repo), { dataDir: env.LOGPOSE_DATA });
  const st = await E.runTask(id, { dataDir: env.LOGPOSE_DATA, platform: 'win32', env: { Path: 'C:\\Windows' } });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'agent');
  assert.match(st.blocked.reason, /Git for Windows/);
  assert.match(st.blocked.reason, /CLAUDE_CODE_GIT_BASH_PATH/);
  assert.deepEqual(st.calls, [], '에이전트를 부르지 않는다');
  assert.equal(fs.existsSync(env.FAKE_ARGS), false);
});

test('L14 C4·C7: claude 인수 — Windows는 PowerShell 도구를 금지하고 --tools에는 PowerShell이 없다', () => {
  for (const role of ['impl', 'rev1', 'med', 'plan']) {
    const a = claudeArgs({ role, model: 'm', schema: {}, platform: 'win32' });
    const deny = a.slice(a.indexOf('--disallowedTools') + 1, a.indexOf('--json-schema'));
    assert.ok(deny.includes('PowerShell'), role);
    assert.doesNotMatch(a[a.indexOf('--tools') + 1], /PowerShell/);
    if (role === 'impl' || role === 'rev1') assert.deepEqual(deny, [...GIT_DENY, 'PowerShell'], 'git 금지 규칙은 그대로 Bash 기준');
  }
});

// ───────────── C5: Windows 경로 ─────────────

test('L14 C5·C7: 화면 경로 — Windows 격리 사본은 상대 경로로, 홈은 ~로 (\\와 / 섞임, 드라이브 문자 대소문자, 공백·한글)', () => {
  const WS = 'C:\\Users\\me\\데이터 폴더\\work\\T-0001';
  assert.equal(relPath(`${WS}\\src\\a.c:3: error`, WS), 'src\\a.c:3: error');
  assert.equal(relPath('c:/Users/me/데이터 폴더/work/T-0001/src/a.c', WS), 'src/a.c');
  assert.equal(relPath(`cd "${WS}" && dir`, `${WS}\\`), 'cd "." && dir');
  assert.equal(relPath(`${WS}-old\\a.c`, WS), `${WS}-old\\a.c`, '이름만 비슷한 경로는 그대로');
  assert.equal(relPath(`-IC:\\Users\\me\\데이터 폴더\\work\\T-0001\\inc`, WS), '-Iinc');
  const HOME = 'C:\\Users\\me';
  // 폴더 이름 대소문자가 달라도 같은 Windows 경로 (수정 M10), 이웃 폴더(me2)는 그대로
  assert.equal(homePath('C:\\Users\\me\\proj\\a.c C:\\Users\\me2\\x c:/users/me/y', HOME), '~\\proj\\a.c C:\\Users\\me2\\x ~/y');
  assert.equal(homePath('c:/Users/me/y', HOME), '~/y');
  assert.equal(shownPath(`${WS}\\src\\a.c C:\\Users\\me\\other`, { root: WS, home: HOME }), 'src\\a.c ~\\other');
  // POSIX는 그대로
  assert.equal(relPath('/home/dev/w/src/a.c \\/home/dev/w/x', '/home/dev/w'), 'src/a.c \\x');
});

test('L14 C5·C7: 린트 비교 — 두 Windows 사본 루트 사이의 같은 위반은 기존으로 본다', () => {
  const S0 = 'C:\\Users\\me\\data\\work\\T-0001.lint-start';
  const R0 = 'C:\\Users\\me\\data\\work\\T-0001';
  assert.equal(relativize(`${R0}\\src\\a.c(3): warning C4100`, [R0]), 'src\\a.c(3): warning C4100');
  assert.equal(relativize(`c:/Users/me/data/work/T-0001/src/a.c:3: x`, [R0]), 'src/a.c:3: x');
  assert.equal(relativize(`${R0}-old\\a.c`, [R0]), `${R0}-old\\a.c`);
  const r = compareLint([`${S0}\\src\\a.c:3: unused x`], [`${R0}\\src\\a.c:9: unused x`, `${R0}\\src\\b.c:1: new`], { startRoots: [S0], resultRoots: [R0] });
  assert.deepEqual(r.fresh, [`${R0}\\src\\b.c:1: new`]);
  assert.deepEqual(r.existing, [`${R0}\\src\\a.c:9: unused x`]);
});

test('L14 C5·C7: 경로 비교·제외 경로 — Windows는 구분자·대소문자 무시, 제외 경로는 git pathspec용 /', () => {
  assert.equal(samePath('C:\\Users\\Me\\Repo', 'c:/users/me/repo/', 'win32'), true);
  assert.equal(samePath('C:\\Users\\Me\\Repo', 'C:\\Users\\Me\\Repo2', 'win32'), false);
  assert.equal(samePath('/Users/Me', '/users/me', 'darwin'), false, 'POSIX는 글자 그대로');
  assert.deepEqual(E.excludeOf('C:\\repo', 'C:\\repo\\data\\work', path.win32), ['data/work']);
  assert.deepEqual(E.excludeOf('C:\\repo', 'D:\\data', path.win32), [], '다른 드라이브');
  assert.deepEqual(E.excludeOf('C:\\repo', 'C:\\other\\data', path.win32), []);
  assert.deepEqual(E.excludeOf('/r', '/r/data/work'), ['data/work']);
});

test('L14 C5·C7: core.autocrlf=true 저장소 — 손대지 않은 파일은 변경이 아니고, patch·branch 가져오기와 정리가 된다 (실제 git)', async () => {
  const root = tmpdir();
  const repo = path.join(root, '내 저장소');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'true');
  const CRLF = { 'a.txt': 'one\r\ntwo\r\n', 'b.txt': 'keep\r\nme\r\n', 'src/c.txt': 'c\r\n' };
  for (const [f, c] of Object.entries(CRLF)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), c);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'cat-file', '-p', 'HEAD:a.txt'), 'one\ntwo', '저장은 LF');
  const scenario = {
    impl: { result: implOk('a만 바꿈'), write: { 'a.txt': 'one\r\nTWO\r\n' } },
    rev1: { result: allMet() },
    rev2: { result: allMet() },
    med: { result: medNone() },
  };
  const env = setupFake(root, scenario);
  const dataDir = env.LOGPOSE_DATA;
  const make = async (aText) => {
    setupFake(root, { ...scenario, impl: { ...scenario.impl, write: { 'a.txt': aText } } });
    const { id, state } = E.createTask(taskFile(repo), { dataDir });
    // 격리 사본은 원본과 같은 줄바꿈으로 펼쳐지고, 시작 상태 대비 변경이 없다
    assert.equal(fs.readFileSync(path.join(state.workspace, 'b.txt'), 'utf8'), CRLF['b.txt']);
    assert.equal(state.base.startTree, state.base.baseTree, '손대지 않은 원본은 HEAD와 같은 tree');
    assert.deepEqual(G.changes(state.workspace, state.base.startTree, G.snapshot(state.workspace)), []);
    const st = await E.runTask(id, { dataDir });
    assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
    const final = st.rounds.at(-1).tree;
    assert.deepEqual(G.changes(st.workspace, st.base.startTree, final), [{ status: 'M', path: 'a.txt' }], '바꾼 파일만 변경');
    return id;
  };
  const id1 = await make('one\r\nTWO\r\n');
  let st = await E.importTask(id1, 'patch', { dataDir });
  assert.equal(st.status, 'DONE');
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'one\r\nTWO\r\n', '원본은 CRLF 그대로');
  assert.equal(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8'), CRLF['b.txt']);
  assert.equal(git(repo, 'status', '--porcelain'), 'M a.txt');
  git(repo, 'commit', '-q', '-am', 'a');
  const id2 = await make('one\r\nTWO\r\nthree\r\n');
  st = await E.importTask(id2, 'branch', { dataDir });
  assert.equal(st.status, 'DONE');
  assert.equal(git(repo, 'status', '--porcelain'), '', '원본 작업 트리 불변');
  assert.match(git(repo, 'log', '--format=%s', '-1', `logpose/${id2}`), /시험 작업/);
  assert.equal(git(repo, 'show', `logpose/${id2}:a.txt`), 'one\nTWO\nthree', '가져온 커밋은 LF로 저장');
  git(repo, 'merge', '-q', '--ff-only', `logpose/${id2}`);
  for (const id of [id1, id2]) {
    st = await E.cleanupTask(id, { dataDir });
    assert.ok(st.cleaned.removed.some((w) => w.startsWith('격리 사본')), JSON.stringify(st.cleaned));
  }
  assert.ok(st.cleaned.removed.includes(`브랜치 logpose/${id2}`), JSON.stringify(st.cleaned));
});

// ───────────── C6: lp·logpose 명령 (Windows) ─────────────

const LP = fileURLToPath(new URL('../skills/logpose/scripts/lp.mjs', import.meta.url));
/** 자식 node를 win32로 알게 하고 띄운다 → { code, out, err } */
function runWin(script, argv) {
  return new Promise((resolve) => {
    const p = spawnAsync(process.execPath, [...asPlatform('win32'), script, ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('L14 C6: Windows의 lp — 출력과 종료 코드(0·1·2)가 그대로, cleanup --done은 저장소 경로를 구분자·대소문자 무시로 맞춘다', async (t) => {
  const posted = [];
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/tasks') {
      return res.end(JSON.stringify({ tasks: [{ id: 'T-0002', repo: 'C:\\Work\\App', status: 'DONE', cleaned: null }, { id: 'T-0001', repo: 'D:\\other', status: 'DONE', cleaned: null }] }));
    }
    if (req.method === 'GET' && req.url === '/api/tasks/T-0009') return res.end(JSON.stringify({ id: 'T-0009', status: 'RUNNING', round: 1, statusText: '진행 중', headline: {} }));
    const m = /^\/api\/tasks\/(T-\d+)\/cleanup$/.exec(req.url);
    if (req.method === 'POST' && m) {
      posted.push(m[1]);
      return res.end(JSON.stringify({ id: m[1], status: 'DONE', cleaned: { at: 'x', removed: [`격리 사본 C:\\d\\work\\${m[1]}`], kept: [] } }));
    }
    res.statusCode = 404;
    res.end('{"error":"없음"}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = String(srv.address().port);
  let r = await runWin(LP, ['--port', port, 'cleanup', '--done', 'c:/work/app/']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(posted, ['T-0002'], '같은 저장소만');
  assert.match(r.out, /^T-0002 정리함 — 지움: 격리 사본 C:\\d\\work\\T-0002\n$/);
  r = await runWin(LP, ['--port', port, 'wait', 'T-0009', '--timeout', '0', '--interval', '0.01']);
  assert.equal(r.code, 2, r.out + r.err);
  assert.match(r.out, /아직 진행 중/);
  r = await runWin(LP, ['--port', port, 'call', 'T-0404', '1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /거부됨 \(404\)/);
  r = await runWin(LP, ['--port', '1', 'status']);
  assert.equal(r.code, 1);
  assert.match(r.err, /서버에 연결할 수 없음/);
  r = await runWin(LP, ['nope']);
  assert.equal(r.code, 1);
  assert.match(r.err, /알 수 없는 명령: nope/);
  // logpose 명령도 Windows에서 거부 없이 돌고 종료 코드를 지킨다
  r = await runWin(BIN, ['help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /logpose install .*macOS·Linux·Windows/);
  r = await runWin(BIN, ['nope']);
  assert.equal(r.code, 2);
  assert.match(r.err, /알 수 없는 명령: nope/);
});

// ───────────── C8: 문서 ─────────────

test('L14 C8: README·SKILL.md가 Windows 로컬 구성·준비물·검사 셸과 실제 기기 미확인을 적는다', () => {
  for (const [name, doc] of [['README', README], ['SKILL', SKILL]]) {
    for (const w of ['cmd.exe', 'Git for Windows', 'CLAUDE_CODE_GIT_BASH_PATH', '실제 Windows 기기에서 아직 확인하지 않았다']) assert.ok(doc.includes(w), `${name}: ${w}`);
  }
  assert.match(README, /```powershell/);
  assert.match(README, /logpose\.cmd/);
  assert.match(README, /junction/);
  assert.match(README, /codex의 Windows sandbox/);
});

// ───────────── 수정 1차: Windows 엔진 통합 (platform 'win32', 가짜 ops·가짜 cmd.exe) ─────────────

/** 이 기기의 프로세스 목록에 명령 줄까지: [{ pid, ppid, start, cmd }] */
function psCmd() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart=,command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return r.stdout
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ [\d:]+ \d{4})\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), start: Date.parse(m[3]), cmd: m[4] }));
}

/**
 * 끝낼 수 없는 자손이 남는 가짜 Windows ops: 이 시험 프로세스가 띄운 리더 중 명령 줄이 match에 맞는 것마다, 끝낼 수 없는(taskkill 실패) 가짜 자손을 목록에 남긴다.
 * release() 뒤로는 가짜 자손이 사라진다(사용자가 작업 관리자로 끝낸 것처럼). 확인 한도는 짧게
 */
function stuckOps(match) {
  const base = fakeWinOps();
  const phantoms = new Map();
  let released = false;
  return {
    platform: 'win32',
    reapMs: 800,
    closeWaitMs: 500,
    calls: base.calls,
    phantoms,
    release() {
      released = true;
    },
    async list() {
      const procs = await base.list();
      if (!procs) return null;
      if (released) return procs;
      for (const p of psCmd()) if (p.ppid === process.pid && match.test(p.cmd) && !phantoms.has(p.pid)) phantoms.set(p.pid, { pid: 4_000_000 + p.pid, ppid: p.pid, start: p.start });
      return [...procs, ...phantoms.values()];
    },
    async killTree(pid) {
      if (!released && [...phantoms.values()].some((f) => f.pid === pid)) return false;
      return base.killTree(pid);
    },
  };
}

/**
 * 가짜 cmd.exe: /d /s /c "<명령>"의 바깥 따옴표를 벗겨 /bin/sh로 돌린다. nope-tool…은 "명령이 아님" 진단(FAKE_NOTFOUND_MSG 바이트)과 1, nope9009는 9009,
 * 따옴표로 감싼 nope-q 경로로 시작하면 그 경로 전체를 이름으로 한 영어 진단과 1
 */
function fakeComSpec(dir) {
  const p = path.join(dir, 'cmd.exe');
  fs.writeFileSync(
    p,
    `#!${process.execPath}
const fs = require('fs');
const c = process.argv[5].replace(/^"/, '').replace(/"$/, '');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'cmd-args.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (/^nope-tool/.test(c)) { process.stderr.write(fs.readFileSync(process.env.FAKE_NOTFOUND_MSG)); process.exit(1); }
const q = /^"([^"]*nope-q[^"]*)"/.exec(c);
if (q) { process.stderr.write("'" + q[1] + "' is not recognized as an internal or external command,\\r\\noperable program or batch file.\\r\\n"); process.exit(1); }
if (/^nope9009/.test(c)) { process.stderr.write("'nope9009' is not recognized as an internal or external command,\\r\\noperable program or batch file.\\r\\n"); process.exit(9009); }
const r = require('child_process').spawnSync('/bin/sh', ['-c', c], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`,
  );
  fs.chmodSync(p, 0o755);
  return p;
}

/** win32로 돌릴 작업 준비: 저장소·가짜 에이전트·Runner 환경(실행 파일은 fake-agent.js 직접, Git Bash·cmd.exe는 가짜) */
function winSetup(scenario, over = {}) {
  const root = tmpdir();
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const fenv = setupFake(root, scenario);
  const env = { PATH: process.env.PATH, LOGPOSE_CLAUDE_BIN: FAKE, LOGPOSE_CODEX_BIN: FAKE, CLAUDE_CODE_GIT_BASH_PATH: '/bin/sh', ComSpec: fakeComSpec(root) };
  const { id } = E.createTask(taskFile(repo, over), { dataDir: fenv.LOGPOSE_DATA });
  const argsN = () => (fs.existsSync(fenv.FAKE_ARGS) ? fs.readFileSync(fenv.FAKE_ARGS, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { root, repo, id, dataDir: fenv.LOGPOSE_DATA, env, argsN };
}
const fullScenario = (over = {}) => ({ impl: { result: implOk() }, rev1: { result: allMet() }, rev2: { result: allMet() }, med: { result: medNone() }, ...over });

test('L14 수정 M2·C1: Windows — 사라짐 미확인은 검사 종료 코드 0이어도 결과를 쓰지 않고 BLOCKED(reap), 다시 시도는 먼저 다시 확인한다', async () => {
  const w = winSetup(fullScenario());
  const ops = stuckOps(/cmd\.exe/);
  let st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'reap', st.blocked.reason);
  assert.match(st.blocked.reason, /사라진 것을 확인하지 못함/);
  const chk = st.calls.find((c) => c.role === 'check');
  assert.equal(chk.exit, 0, '검사 자체는 0으로 끝남');
  assert.equal(chk.unreaped, true);
  assert.equal(chk.result, null, '검사 결과를 저장하지 않는다');
  assert.equal(chk.startFrom, 'os');
  assert.ok(Number.isFinite(chk.leaderStart) && Number.isInteger(chk.pgid), '다시 확인할 프로세스 정보를 남긴다');
  assert.equal(st.rounds[0].check, null);
  assert.deepEqual(w.argsN().map((a) => a.role), ['impl'], '검증을 부르지 않는다');
  // 아직 남아 있으면 다시 시도해도 아무것도 띄우지 않는다
  const n = st.calls.length;
  st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops });
  assert.equal(st.blocked.code, 'reap');
  assert.match(st.blocked.reason, /아직 확인하지 못함/);
  assert.equal(st.calls.length, n, '새 호출 없음');
  // 남은 프로세스가 사라지면 다시 시도가 그 단계부터 이어 간다
  ops.release();
  st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops });
  assert.equal(st.status, 'READY', JSON.stringify(st.blocked));
  assert.equal(st.calls.find((c) => c.n === chk.n).unreaped, false);
  assert.deepEqual(w.argsN().map((a) => a.role).sort(), ['impl', 'med', 'rev1', 'rev2']);
});

test('L14 수정 M2·C1: Windows — 유효한 에이전트 반환도, 시간 초과도 사라짐 미확인이면 BLOCKED(reap)이고 다음 단계가 없다', async () => {
  let w = winSetup(fullScenario());
  let st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops: stuckOps(/fake-agent/) });
  assert.equal(st.blocked?.code, 'reap', JSON.stringify(st.blocked));
  assert.equal(st.calls.length, 1);
  assert.equal(st.calls[0].exit, 0);
  assert.equal(st.calls[0].unreaped, true);
  assert.equal(st.calls[0].result, null, '반환을 채택하지 않는다');
  assert.equal(st.rounds[0].work, null);
  assert.equal(st.rounds[0].tree, null, '스냅숏을 만들지 않는다');
  w = winSetup(fullScenario({ impl: { result: implOk(), sleepMs: 60_000 } }), { limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 0.02 } });
  st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops: stuckOps(/fake-agent/) });
  assert.equal(st.blocked?.code, 'reap', '시간 초과보다 사라짐 미확인이 먼저');
  assert.match(st.blocked.reason, /분을 넘겨 끝냈지만/);
  assert.equal(st.calls[0].status, 'timeout');
  assert.equal(st.calls.length, 1);
});

test('L14 수정 M2·M3·C1: 재시작 복구 — 같은 생성 시각이면 끝내고 끊김, 500ms 다르면 끝내지 않고 끊김, 조회 실패·생성 시각 모름은 BLOCKED(reap)', async () => {
  const S0 = 1_700_000_000_123;
  const mk = (dir, id, call) => {
    fs.mkdirSync(S.callsDir(dir, id), { recursive: true });
    S.save(dir, { id, status: 'RUNNING', runner: { pid: 99_999_999 }, rounds: [{ n: 1 }], calls: [{ n: 1, round: 1, role: 'impl', status: 'running', pgid: 800, ...call }] });
  };
  const run = async (call, procs, { listOk = true } = {}) => {
    const dir = tmpdir();
    mk(dir, 'T-0001', call);
    const kills = [];
    let cur = procs;
    const ops = { reapMs: 300, list: async () => (listOk ? cur : null), killTree: async (pid) => (kills.push(pid), (cur = cur.filter((p) => p.pid !== pid && p.ppid !== pid)), true) };
    await E.recover({ dataDir: dir, platform: 'win32', ops });
    return { st: S.load(dir, 'T-0001'), kills };
  };
  const os = { leaderStart: S0, startFrom: 'os' };
  // 같은 생성 시각: 트리를 끝내고 끊김
  let r = await run(os, [{ pid: 800, ppid: 1, start: S0 }, { pid: 801, ppid: 800, start: S0 + 50 }]);
  assert.deepEqual(r.kills, [800]);
  assert.equal(r.st.blocked.code, 'restart');
  assert.equal(r.st.calls[0].status, 'interrupted');
  // 500ms 다름: 번호가 재사용된 다른 프로세스 — 신호를 보내지 않는다
  r = await run(os, [{ pid: 800, ppid: 1, start: S0 + 500 }]);
  assert.deepEqual(r.kills, []);
  assert.equal(r.st.blocked.code, 'restart');
  // 조회 실패: 입증할 수 없음
  r = await run(os, [], { listOk: false });
  assert.equal(r.st.blocked.code, 'reap');
  assert.equal(r.st.calls[0].unreaped, true);
  assert.equal(r.st.calls[0].leaderStart, S0, '다시 확인할 정보를 남긴다');
  // 생성 시각을 조회하지 못한 기록(띄울 때 잰 시각만 있는 이전 기록 포함): 그 번호가 있으면 끝내지 않고 reap
  for (const call of [{ leaderStart: null }, { leaderStart: S0 }]) {
    r = await run(call, [{ pid: 800, ppid: 1, start: S0 }]);
    assert.deepEqual(r.kills, [], JSON.stringify(call));
    assert.equal(r.st.blocked.code, 'reap', JSON.stringify(call));
    assert.match(r.st.blocked.reason, /생성 시각 모름/);
  }
  assert.equal(callStart({ leaderStart: S0 }, 'win32'), null);
  assert.equal(callStart({ leaderStart: S0, startFrom: 'os' }, 'win32'), S0);
  assert.equal(callStart({ leaderStart: S0 }, 'darwin'), S0, 'POSIX는 지금 그대로');
  // 그 번호도 자식도 없으면 생성 시각을 몰라도 사라짐
  r = await run({ leaderStart: null }, [{ pid: 5, ppid: 1, start: S0 }]);
  assert.equal(r.st.blocked.code, 'restart');
});

test('L14 수정 M3·C1: 서버 종료 정리 — 생성 시각이 같을 때만 taskkill, 500ms 다르거나 생성 시각을 모르면 넘기지 않는다', async () => {
  const dir = tmpdir();
  const S0 = 1_700_000_000_000;
  fs.mkdirSync(S.callsDir(dir, 'T-0001'), { recursive: true });
  S.save(dir, {
    id: 'T-0001',
    status: 'RUNNING',
    runner: { pid: process.pid },
    calls: [
      { n: 1, status: 'running', pgid: 10, leaderStart: S0, startFrom: 'os' },
      { n: 2, status: 'running', pgid: 20, leaderStart: S0, startFrom: 'os' },
      { n: 3, status: 'running', pgid: 30, leaderStart: S0 },
    ],
  });
  let procs = [
    { pid: 10, ppid: 1, start: S0 },
    { pid: 20, ppid: 1, start: S0 + 500 },
    { pid: 30, ppid: 1, start: S0 },
  ];
  const kills = [];
  const ops = { reapMs: 300, list: async () => procs, killTree: async (pid) => (kills.push(pid), (procs = procs.filter((p) => p.pid !== pid)), true) };
  const r = await stopRunningCalls({ dataDir: dir, platform: 'win32', ops });
  assert.deepEqual(kills, [10]);
  assert.deepEqual(r.map((x) => x.gone), [true, false, false]);
  // 조회 실패면 아무것도 넘기지 않는다
  const r2 = await stopRunningCalls({ dataDir: dir, platform: 'win32', ops: { list: async () => null, killTree: async (pid) => (kills.push(pid), true) } });
  assert.deepEqual(kills, [10]);
  assert.deepEqual(r2.map((x) => x.gone), [false, false, false]);
});

test('L14 수정 M1·C1: Windows 서버 종료 — 살아 있는 Runner의 호출을 끝내고 결과를 쓰지 않으며 다음 호출을 띄우지 않는다', async () => {
  const w = winSetup(fullScenario({ impl: { result: implOk(), sleepMs: 60_000 } }));
  const life = E.lifecycle();
  const ops = fakeWinOps();
  const p = E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops, life });
  const c = await waitFor(() => S.load(w.dataDir, w.id).calls.find((x) => x.startFrom === 'os'));
  E.beginShutdown(life);
  assert.equal(life.stopping, true);
  const st = await p;
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'restart');
  assert.match(st.blocked.reason, /서버 종료로 끊김/);
  assert.equal(st.calls.length, 1);
  assert.equal(st.calls[0].status, 'interrupted');
  assert.equal(st.rounds[0].work, null);
  assert.equal(alive(c.pgid), false);
  assert.ok(ops.calls.kill.includes(c.pgid), 'taskkill로 끝냄');
  await sleep(400);
  assert.ok(w.argsN().every((a) => a.role === 'impl'), '후속 spawn 없음 (끝낸 impl은 기록 전에 끝났을 수 있다)');
  assert.equal(S.load(w.dataDir, w.id).calls.length, 1);
  assert.equal(life.runners.size, 0);
  // 종료가 시작된 뒤 runTask는 아무것도 띄우지 않는다
  const st2 = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops, life });
  assert.equal(st2.blocked.code, 'restart');
  assert.equal(st2.calls.length, 1);
});

test('L14 수정 M1·C1: Windows 서버 종료 — 정리 도중 자연 종료(유효한 반환)도 채택하지 않고 다음 단계로 가지 않는다', async () => {
  const w = winSetup(fullScenario({ impl: { result: implOk(), sleepMs: 500 } }));
  const life = E.lifecycle();
  const base = fakeWinOps();
  // taskkill이 느려(1.5초) 그 사이 에이전트가 스스로 끝난다
  const ops = { ...base, list: base.list, killTree: async (pid) => (base.calls.kill.push(pid), await sleep(1500), true) };
  const p = E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops, life });
  const c = await waitFor(() => S.load(w.dataDir, w.id).calls.find((x) => x.startFrom === 'os'));
  E.beginShutdown(life);
  const st = await p;
  assert.equal(st.blocked?.code, 'restart', JSON.stringify(st.blocked));
  assert.equal(st.calls.length, 1);
  assert.equal(st.calls[0].status, 'interrupted');
  assert.equal(st.calls[0].exit, 0, '스스로 0으로 끝남');
  assert.equal(st.calls[0].result, null, '반환을 채택하지 않음');
  assert.equal(st.rounds[0].work, null);
  assert.equal(alive(c.pgid), false);
  await sleep(300);
  assert.deepEqual(w.argsN().map((a) => a.role), ['impl'], '후속 spawn 없음');
});

test('L14 수정 M1·C1: Windows 서버 종료 — 수신을 곧바로 닫고, 이미 받은 요청은 503으로 작업을 만들지 않는다', async () => {
  const dir = tmpdir();
  const handler = createHandler({ dataDir: dir });
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  // 본문을 다 보내기 전에 종료가 시작된 작업 만들기 요청
  const res = new Promise((resolve) => {
    const req = http.request({ port, host: '127.0.0.1', method: 'POST', path: '/api/tasks', headers: { 'x-todo-client': '1', 'content-type': 'application/json' } }, (r) => {
      let b = '';
      r.on('data', (d) => (b += d));
      r.on('end', () => resolve({ status: r.statusCode, body: b }));
    });
    req.write('{"title":');
    setTimeout(async () => {
      const done = handler.shutdown({ platform: 'win32', ops: { list: async () => [], killTree: async () => true } });
      assert.equal(handler.life.stopping, true, '첫 대기 전에 켜진다');
      await done;
      req.end('"x"}');
    }, 100);
  });
  const r = await res;
  assert.equal(r.status, 503, r.body);
  assert.match(r.body, /서버 종료 중/);
  assert.deepEqual(S.list(dir), [], '작업을 만들지 않음');
  server.close();
  // startServer.stop(): 동기로 수신을 닫는다
  const srv = await startServer({ dataDir: tmpdir(), port: 0 });
  const stopped = srv.stop({ platform: 'win32', ops: { list: async () => [], killTree: async () => true } });
  assert.equal(srv.server.listening, false, '첫 대기 전에 수신을 닫음');
  assert.deepEqual(await stopped, []);
});

test('L14 수정 M4·C2: 상대 LOGPOSE_*_BIN·상대 PATH는 서버 기준 폴더로 풀어 절대 경로로, 격리 사본을 cwd로 띄워도 서버 쪽 스크립트가 돈다', async () => {
  const root = tmpdir();
  const server = path.join(root, 'server');
  const ws = path.join(root, 'work', 'T-0001');
  const shimRel = 'node_modules\\@anthropic-ai\\claude-code\\cli.js';
  for (const [dir, mark] of [[server, 'SERVER'], [ws, 'WORKSPACE']]) {
    for (const sub of ['tools', 'bin']) {
      fs.mkdirSync(path.join(dir, sub, 'node_modules', '@anthropic-ai', 'claude-code'), { recursive: true });
      fs.writeFileSync(path.join(dir, sub, 'claude.cmd'), SHIM(shimRel));
      fs.writeFileSync(path.join(dir, sub, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), `process.stdout.write(JSON.stringify({ who: '${mark}', cwd: process.cwd(), argv: process.argv.slice(2) }));`);
    }
  }
  const schema = { description: 'a "b" & 100% c' };
  for (const env of [{ LOGPOSE_CLAUDE_BIN: 'tools/claude.cmd', PATH: '' }, { PATH: `bin;${path.join(root, 'nope')}`, PATHEXT: '.EXE;.CMD' }]) {
    const c = agentCommand({ kind: 'claude', role: 'impl', model: 'm', schema, platform: 'win32', env, base: server });
    assert.equal(c.error, undefined, c.error);
    assert.ok(path.isAbsolute(c.bin) && path.isAbsolute(c.args[0]), JSON.stringify([c.bin, c.args[0]]));
    assert.ok(c.args[0].startsWith(server), c.args[0]);
    const r = await runProcess({ bin: c.bin, args: c.args, cwd: ws });
    const got = JSON.parse(r.out);
    assert.equal(got.who, 'SERVER', JSON.stringify(env));
    assert.equal(got.cwd, ws, '격리 사본에서 돈다');
    assert.deepEqual(JSON.parse(got.argv[got.argv.indexOf('--json-schema') + 1]), schema);
  }
  // path.win32: 상대 지정과 node 경로도 서버 폴더 기준 절대 경로
  const files = { 'C:\\srv\\tools\\codex.cmd': SHIM('node_modules\\@openai\\codex\\bin\\codex.js'), 'C:\\srv\\tools\\node_modules\\@openai\\codex\\bin\\codex.js': '' };
  const r = resolveAgentBin('codex', { platform: 'win32', env: { LOGPOSE_CODEX_BIN: 'tools\\codex.cmd' }, cwd: 'C:\\srv', execPath: 'C:\\node\\node.exe', ...fakeFs(files) });
  assert.deepEqual(r, { bin: 'C:\\node\\node.exe', pre: ['C:\\srv\\tools\\node_modules\\@openai\\codex\\bin\\codex.js'], via: 'cmd-node' });
  const r2 = resolveAgentBin('codex', { platform: 'win32', env: { Path: '.\\tools' }, cwd: 'C:\\srv', execPath: 'C:\\node\\node.exe', ...fakeFs(files) });
  assert.equal(r2.pre[0], 'C:\\srv\\tools\\node_modules\\@openai\\codex\\bin\\codex.js');
});

test('L14 수정 M5·C3: Windows "명령이 아님" 진단 — 로캘 코드 페이지(949)·명령 자리 낱말로 판정하고, 도구의 1이나 도구 안의 다른 이름은 검사 실패', () => {
  const ko = spawnSync('iconv', ['-f', 'UTF-8', '-t', 'CP949'], { input: "'nope-tool'은(는) 내부 또는 외부 명령, 실행할 수 있는 프로그램, 또는\r\n배치 파일이 아닙니다.\r\n" }).stdout;
  assert.ok(ko.length > 0);
  assert.doesNotMatch(ko.toString('utf8'), /내부 또는 외부/, 'UTF-8로 풀면 깨진다');
  assert.equal(notFoundName(ko, 'nope-tool --x | more'), 'nope-tool');
  assert.equal(cantRun(1, 'win32', { command: 'nope-tool --x | more', stderr: ko }), true);
  assert.equal(cantRun(1, 'win32', { command: 'npm test', stderr: ko }), false, '도구 안에서 다른 이름을 못 찾음 → 검사 실패');
  assert.equal(cantRun(1, 'win32', { command: 'npm test', stderr: Buffer.from('1 test failed\r\n') }), false);
  assert.equal(cantRun(1, 'win32', { command: 'npm test' }), false);
  const en = Buffer.from("'msbuild' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n");
  assert.equal(cantRun(1, 'win32', { command: 'cd sub && msbuild /p:Configuration="Release"', stderr: en }), true);
  assert.equal(cantRun(0, 'win32', { command: 'msbuild', stderr: en }), false, '0은 성공');
  assert.equal(cantRun(9009, 'win32'), true);
  for (const p of ['darwin', 'linux']) {
    assert.equal(cantRun(127, p, { command: 'msbuild', stderr: en }), true);
    assert.equal(cantRun(1, p, { command: 'msbuild', stderr: en }), false, 'POSIX는 종료 코드만 (지금 그대로)');
  }
  assert.deepEqual([...commandWords('@call "C:\\a b\\x.exe" /y & (nope-tool) || exit /b 1')].sort(), ['c:\\a b\\x.exe', 'exit', 'nope-tool']);
});

test('L14 수정 M5·C3: Windows 검사 — 명령이 아님 진단과 1은 BLOCKED(check)·검증 없음, 도구의 1은 검사 실패·검증 진행, 9009도 막힘', async () => {
  const ko = spawnSync('iconv', ['-f', 'UTF-8', '-t', 'CP949'], { input: "'nope-tool'은(는) 내부 또는 외부 명령, 실행할 수 있는 프로그램, 또는\r\n배치 파일이 아닙니다.\r\n" }).stdout;
  const msg = path.join(tmpdir(), 'msg.bin');
  fs.writeFileSync(msg, ko);
  process.env.FAKE_NOTFOUND_MSG = msg;
  for (const check of ['nope-tool --x | more', 'nope9009 run']) {
    const w = winSetup(fullScenario(), { check });
    const st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops: fakeWinOps() });
    assert.equal(st.status, 'BLOCKED', check);
    assert.equal(st.blocked.code, 'check', check);
    assert.match(st.blocked.reason, /검사 명령을 실행할 수 없음/);
    assert.deepEqual(w.argsN().map((a) => a.role), ['impl'], `${check}: 검증을 부르지 않는다`);
    const args = fs.readFileSync(path.join(w.root, 'cmd-args.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(args[0], ['/d', '/s', '/c', `"${check}"`], 'cmd.exe /d /s /c 호출과 원문 그대로');
  }
  const w = winSetup(fullScenario(), { check: 'echo 1 test failed >&2; exit 1', limits: { maxRounds: 1 } });
  const st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops: fakeWinOps() });
  const chk = st.calls.find((c) => c.role === 'check');
  assert.equal(chk.status, 'ok');
  assert.deepEqual(chk.result.pass, false, '검사 실패');
  assert.equal(chk.result.exit, 1);
  assert.ok(w.argsN().some((a) => a.role === 'rev1'), '검증이 돈다');
  assert.equal(st.status, 'LIMIT', JSON.stringify(st.blocked));
});

test('L14 수정 M6·C5: 혼합 구분자 — 홈 축약·격리 사본 상대 표시·린트 비교 (공백·한글, 이웃 폴더 제외, POSIX 그대로)', () => {
  const WS = 'C:\\Users\\me\\데이터 폴더\\work\\T-0001';
  assert.equal(relPath('C:\\Users/me\\데이터 폴더/work\\T-0001/src\\a.c:3', WS), 'src\\a.c:3');
  assert.equal(relPath('c:/Users\\me/데이터 폴더\\work/T-0001', WS), '.');
  assert.equal(relPath('C:\\Users/me\\데이터 폴더/work\\T-0001-old/a.c', WS), 'C:\\Users/me\\데이터 폴더/work\\T-0001-old/a.c', '접두사만 같은 이웃 폴더');
  assert.equal(relPath('C:\\Users\\me\\데이터 폴더\\work\\T-00012\\a.c', 'C:/Users/me/데이터 폴더/work/T-0001'), 'C:\\Users\\me\\데이터 폴더\\work\\T-00012\\a.c');
  assert.equal(relPath('C:\\users\\me\\데이터 폴더\\work\\T-0001\\a.c', WS), 'a.c', '폴더 이름 대소문자가 달라도 같은 경로 (수정 M10)');
  const HOME = 'C:\\Users\\me';
  assert.equal(homePath('C:/Users\\me/proj\\a.c c:\\Users/me C:\\Users/me2\\x', HOME), '~/proj\\a.c ~ C:\\Users/me2\\x');
  assert.equal(shownPath(`c:/Users\\me/데이터 폴더/work\\T-0001\\src/a.c C:/Users\\me\\other`, { root: WS, home: 'C:/Users/me/' }), 'src/a.c ~\\other');
  // POSIX: 지금 그대로
  assert.equal(relPath('/home/dev/w/src/a.c /home/dev/w-old/a.c \\home\\dev\\w\\x', '/home/dev/w'), 'src/a.c /home/dev/w-old/a.c \\home\\dev\\w\\x');
  assert.equal(homePath('/home/dev/a /home/devx', '/home/dev'), '~/a /home/devx');
  // 린트: 시작 사본·결과 사본의 같은 위반이 구분자 표기가 달라도 기존
  const S0 = 'C:\\Users\\me\\데이터 폴더\\work\\T-0001.lint-start';
  const R0 = 'C:\\Users\\me\\데이터 폴더\\work\\T-0001';
  assert.equal(relativize('c:/Users\\me/데이터 폴더\\work/T-0001\\src/a.c(3): w', [R0]), 'src/a.c(3): w');
  assert.equal(relativize(`C:/Users/me/데이터 폴더/work/T-0001-old\\a.c`, [R0]), 'C:/Users/me/데이터 폴더/work/T-0001-old\\a.c');
  const r = compareLint(
    [`${S0}\\src\\a.c:3: unused x`, `C:/Users/me/데이터 폴더/work/T-0001.lint-start/src/b.c:1: dup`],
    [`c:/Users\\me/데이터 폴더/work\\T-0001/src\\a.c:9: unused x`, `C:\\Users\\me\\데이터 폴더\\work\\T-0001\\src\\b.c:2: dup`, `${R0}\\src\\c.c:1: new`],
    { startRoots: [S0], resultRoots: [R0] },
  );
  assert.deepEqual(r.fresh, [`${R0}\\src\\c.c:1: new`]);
  assert.equal(r.existing.length, 2);
  // POSIX 키는 그대로 (\\는 바꾸지 않는다)
  const p = compareLint(['/s/a\\b.c:1: x'], ['/r/a/b.c:1: x'], { startRoots: ['/s'], resultRoots: ['/r'] });
  assert.deepEqual(p.fresh, ['/r/a/b.c:1: x']);
});

// ───────────── 수정 2차 ─────────────

test('L14 수정 M7·C1: 자손 찾기 — 리더·기록한 조상의 번호가 다른 생성 시각으로 있으면 그 부모 관계를 따라가지 않고, 부모가 끝난 손자는 기록한 조상에서 찾는다', () => {
  const S0 = 1_700_000_000_000;
  // 리더 500의 번호를 다른 프로세스가 재사용: 그 자식 600은 우리 자손이 아니다
  const reused = [
    { pid: 500, ppid: 4, start: S0 + 5000 },
    { pid: 600, ppid: 500, start: S0 + 6000 },
  ];
  assert.deepEqual(descendants(reused, 500, S0), []);
  assert.deepEqual(descendants(reused, 500, S0 + 5000).map((p) => p.pid), [600], '같은 생성 시각이면 따라간다');
  // 기록한 자식 501(끝남)의 손자 502는 리더에서 닿지 않아도 501을 뿌리로 찾는다. 기록한 자식 503의 번호가 재사용됐으면 그 자식 700은 넣지 않는다
  const procs = [
    { pid: 500, ppid: 4, start: S0 },
    { pid: 502, ppid: 501, start: S0 + 20 },
    { pid: 503, ppid: 9, start: S0 + 900 },
    { pid: 700, ppid: 503, start: S0 + 950 },
  ];
  const roots = [{ pid: 500, start: S0 }, { pid: 501, start: S0 + 10 }, { pid: 503, start: S0 + 30 }];
  assert.deepEqual(treeOf(procs, roots).map((p) => p.pid), [502]);
  // 생성 시각을 모르는 리더: 끝나기 전(핸들)에는 그 번호가 우리 것, 끝난 뒤(dead)에는 그 번호를 가진 프로세스는 다른 것
  const unk = [
    { pid: 500, ppid: 4, start: S0 },
    { pid: 501, ppid: 500, start: S0 + 10 },
  ];
  assert.deepEqual(treeOf(unk, [{ pid: 500, start: null, floor: S0 - 1 }]).map((p) => p.pid), [501]);
  assert.deepEqual(treeOf(unk, [{ pid: 500, start: null, floor: S0 - 1, dead: true }]), []);
});

test('L14 수정 M7·C1: 종료 요청 직전 신원 확인 — 기다리는 사이 번호가 재사용된 대상에는 요청하지 않고, 성공 코드만으로 사라짐을 확인하지 않는다', async () => {
  const S0 = 1_700_000_000_000;
  // 두 꼭대기(서로 부모가 아님): 첫 taskkill을 기다리는 사이 두 번째 번호가 재사용된다
  let procs = [
    { pid: 10, ppid: 1, start: S0 },
    { pid: 20, ppid: 1, start: S0 + 5 },
  ];
  const kills = [];
  const ops = {
    list: async () => procs,
    killTree: async (pid) => {
      kills.push(pid);
      procs = procs.filter((p) => p.pid !== pid).map((p) => (p.pid === 20 ? { ...p, start: S0 + 9000 } : p));
      return true;
    },
  };
  const tracked = new Map([
    ['10:' + S0, { pid: 10, start: S0 }],
    ['20:' + (S0 + 5), { pid: 20, start: S0 + 5 }],
  ]);
  assert.equal(await reapWin(ops, null, tracked, 500), true, '재사용된 20은 우리 것이 아니라 사라진 것');
  assert.deepEqual(kills, [10], '재사용된 번호 20에는 요청하지 않는다');
  // taskkill이 0을 돌려줘도 목록에 남아 있으면 사라짐이 아니다
  const still = [{ pid: 30, ppid: 1, start: S0 }];
  const ok = { list: async () => still, killTree: async () => true };
  assert.equal(await reapWin(ok, { pid: 30, start: S0 }, new Map([['30:' + S0, { pid: 30, start: S0 }]]), 300), false);
});

test('L14 수정 M7·C1: win32 runProcess — 첫 목록 뒤 리더 번호가 재사용되면 그 번호와 무관한 자식에 종료 요청이 없다', async () => {
  const S0 = 1_700_000_000_000;
  let pid = null;
  let n = 0;
  const kills = [];
  const tracks = [];
  const ops = {
    reapMs: 600,
    closeWaitMs: 300,
    async list() {
      n++;
      // 첫 목록: 우리 리더. 그 뒤: 리더가 끝나고 번호가 다른 프로세스(생성 시각 다름)와 그 자식에게 재사용됨
      if (n === 1) return [{ pid, ppid: 1, start: S0 }];
      return [
        { pid, ppid: 1, start: S0 + 5000 },
        { pid: 9_000_001, ppid: pid, start: S0 + 6000 },
      ];
    },
    killTree: async (x) => (kills.push(x), true),
  };
  const r = await runProcess({ platform: 'win32', ops, bin: process.execPath, args: ['-e', 'setTimeout(()=>{},300)'], cwd: tmpdir(), exitWaitMs: 50, onSpawn: (x) => (pid = x), onTrack: (ids) => tracks.push(ids) });
  assert.equal(r.code, 0);
  assert.equal(r.reaped, true);
  assert.deepEqual(kills, [], '재사용된 리더 번호와 그 자식에 taskkill 없음');
  assert.ok(tracks.every((ids) => !ids.some((t) => t.pid === 9_000_001)), '무관한 자식을 기록하지 않는다');
});

/**
 * 손자만 남는 가짜 Windows ops: 이 시험 프로세스가 띄운 리더 중 명령 줄이 match에 맞는 것마다 가짜 자식 C(리더의 자식)와 손자 G(C의 자식)를 한 번 보이고,
 * 그 뒤로는 C가 끝나 손자 G만 남는다(부모 번호는 C 그대로 — 리더에서는 닿지 않는다). G는 release() 전에는 끝낼 수 없다
 */
function orphanOps(match) {
  const base = fakeWinOps();
  const kids = new Map(); // 리더 pid → { c, g, seen }
  const gone = new Set();
  let released = false;
  return {
    platform: 'win32',
    reapMs: 800,
    closeWaitMs: 500,
    calls: base.calls,
    kids,
    release() {
      released = true;
    },
    async list() {
      const procs = await base.list();
      if (!procs) return null;
      const extra = [];
      for (const p of psCmd()) {
        if (p.ppid !== process.pid || !match.test(p.cmd) || kids.has(p.pid)) continue;
        const c = { pid: 4_000_000 + p.pid, ppid: p.pid, start: p.start + 1 };
        const g = { pid: 5_000_000 + p.pid, ppid: c.pid, start: p.start + 2 };
        kids.set(p.pid, { c, g });
        extra.push(c); // C는 이 목록에서만 보인다
      }
      for (const { g } of kids.values()) if (!gone.has(g.pid)) extra.push(g);
      return [...procs, ...extra];
    },
    async killTree(pid) {
      const k = [...kids.values()].find((x) => x.g.pid === pid);
      if (k) {
        base.calls.kill.push(pid);
        if (!released) return false;
        gone.add(pid);
        return true;
      }
      return base.killTree(pid);
    },
  };
}

test('L14 수정 M7·C1: 손자 신원은 호출 기록에 저장되고, 다시 읽은 상태로 다시 시도·재시작·서버 종료 정리가 손자가 사라진 것을 확인한 뒤에만 막힘을 푼다', async () => {
  const w = winSetup(fullScenario());
  const ops = orphanOps(/fake-agent/);
  let st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops });
  assert.equal(st.blocked?.code, 'reap', JSON.stringify(st.blocked));
  // 저장한 기록: 리더가 끝나고 중간 부모도 끝났지만 손자 신원이 남아 있다
  const saved = S.load(w.dataDir, w.id);
  const c0 = saved.calls[0];
  const { g } = ops.kids.get(c0.pgid);
  assert.ok(c0.tracked.some((t) => t.pid === g.pid && t.start === g.start), JSON.stringify(c0.tracked));
  assert.equal(c0.unreaped, true);
  const base = JSON.parse(JSON.stringify(saved));
  const write = (over, callOver) => {
    const x = JSON.parse(JSON.stringify(base));
    Object.assign(x, over);
    Object.assign(x.calls[0], callOver);
    S.save(w.dataDir, x);
  };
  // 1) 다시 시도: 아무것도 띄우지 않고 reap 그대로
  st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops });
  assert.equal(st.blocked.code, 'reap');
  assert.equal(st.calls.length, 1, '새 호출 없음');
  assert.equal(st.calls[0].unreaped, true);
  // 2) 재시작 복구: 진행 중이던 호출로 끊겼어도 손자가 남아 있으면 reap
  write({ status: 'RUNNING', blocked: null, runner: { pid: 99_999_999 } }, { status: 'running', unreaped: false });
  await E.recover({ dataDir: w.dataDir, platform: 'win32', ops });
  st = S.load(w.dataDir, w.id);
  assert.equal(st.blocked.code, 'reap', st.blocked.reason);
  assert.equal(st.calls[0].unreaped, true);
  // 3) 서버 종료 정리: 확인하지 못함
  write({ status: 'RUNNING', blocked: null, runner: { pid: process.pid } }, { status: 'running' });
  assert.deepEqual((await stopRunningCalls({ dataDir: w.dataDir, platform: 'win32', ops })).map((x) => x.gone), [false]);
  assert.ok(ops.calls.kill.includes(g.pid), '기록한 손자에 종료를 요청했다');
  // 손자가 끝나면: 서버 종료 정리·재시작 복구·다시 시도 모두 확인을 마친다
  ops.release();
  assert.deepEqual((await stopRunningCalls({ dataDir: w.dataDir, platform: 'win32', ops })).map((x) => x.gone), [true]);
  write({ status: 'RUNNING', blocked: null, runner: { pid: 99_999_999 } }, { status: 'running', unreaped: false });
  await E.recover({ dataDir: w.dataDir, platform: 'win32', ops });
  assert.equal(S.load(w.dataDir, w.id).blocked.code, 'restart');
  write({}, {});
  st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops: fakeWinOps() });
  assert.equal(st.calls[0].unreaped, false);
  assert.notEqual(st.blocked?.code, 'reap', JSON.stringify(st.blocked));
});

test('L14 수정 M8·C1: 종료 확인 전에는 반복 중단도 ABORTED로 바꾸지 않고 두 정리 경로가 사본을 보존한다 — 확인되면 중단·정리가 된다', async () => {
  const w = winSetup(fullScenario());
  const ops = orphanOps(/fake-agent/);
  let st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops });
  assert.equal(st.blocked?.code, 'reap');
  const ws = st.workspace;
  assert.ok(fs.existsSync(ws));
  for (let i = 0; i < 2; i++) {
    await assert.rejects(E.abortTask(w.id, { dataDir: w.dataDir, platform: 'win32', ops }), (e) => e instanceof E.UserError && /사라진 것을 아직 확인하지 못함/.test(e.message));
    st = S.load(w.dataDir, w.id);
    assert.equal(st.status, 'BLOCKED');
    assert.equal(st.blocked.code, 'reap');
    assert.equal(st.calls[0].unreaped, true);
  }
  // 이전에 표시가 남은 채 ABORTED로 저장된 상태: 미리 보기·정리 모두 거부하고 사본을 지우지 않는다
  S.save(w.dataDir, { ...st, status: 'ABORTED' });
  await assert.rejects(E.cleanupPreview(w.id, { dataDir: w.dataDir }), (e) => e instanceof E.UserError && /사라진 것을 확인하지 못해 정리할 수 없음/.test(e.message));
  await assert.rejects(E.cleanupTask(w.id, { dataDir: w.dataDir }), (e) => e instanceof E.UserError && /정리할 수 없음/.test(e.message));
  assert.ok(fs.existsSync(ws), '사본 보존');
  await assert.rejects(E.abortTask(w.id, { dataDir: w.dataDir, platform: 'win32', ops }), E.UserError);
  assert.equal(S.load(w.dataDir, w.id).calls[0].unreaped, true);
  assert.ok(fs.existsSync(ws));
  // 손자가 끝나면 중단이 확인을 마치고, 정리가 된다
  ops.release();
  st = await E.abortTask(w.id, { dataDir: w.dataDir, platform: 'win32', ops });
  assert.equal(st.status, 'ABORTED');
  assert.equal(st.calls[0].unreaped, false);
  assert.ok((await E.cleanupPreview(w.id, { dataDir: w.dataDir })).remove.some((x) => x.path === ws));
  await E.cleanupTask(w.id, { dataDir: w.dataDir });
  assert.equal(fs.existsSync(ws), false);
  // BLOCKED(reap)에서 확인이 되면 바로 ABORTED
  const w2 = winSetup(fullScenario());
  const ops2 = orphanOps(/fake-agent/);
  await E.runTask(w2.id, { dataDir: w2.dataDir, platform: 'win32', env: w2.env, ops: ops2 });
  ops2.release();
  st = await E.abortTask(w2.id, { dataDir: w2.dataDir, platform: 'win32', ops: ops2 });
  assert.equal(st.status, 'ABORTED');
  await E.cleanupTask(w2.id, { dataDir: w2.dataDir });
  assert.equal(fs.existsSync(st.workspace), false);
});

test('L14 수정 M9·C3: 따옴표로 감싼 실행 경로(안에 &·괄호)는 한 이름 — 명령이 아님 진단과 1은 실행 불가, 기존 판정·셸 인수는 그대로', () => {
  const cmd = '"C:\\Tools & Co (x86)\\nope-q.exe" --x | more';
  assert.deepEqual([...commandWords(cmd)].sort(), ['c:\\tools & co (x86)\\nope-q.exe', 'more']);
  assert.deepEqual([...commandWords('@call "C:\\a&b\\x.exe" /y & (nope-tool) || exit /b 1')].sort(), ['c:\\a&b\\x.exe', 'exit', 'nope-tool']);
  for (const shown of ["'C:\\Tools & Co (x86)\\nope-q.exe'", '\'"C:\\Tools & Co (x86)\\nope-q.exe"\'']) {
    const err = Buffer.from(`${shown} is not recognized as an internal or external command,\r\noperable program or batch file.\r\n`);
    assert.equal(cantRun(1, 'win32', { command: cmd, stderr: err }), true, shown);
  }
  // 조각만 같은 이름(Co)·도구 안의 다른 이름은 실행 불가가 아니다
  assert.equal(cantRun(1, 'win32', { command: cmd, stderr: Buffer.from("'Co' is not recognized as an internal or external command,\r\n") }), false);
  assert.equal(cantRun(1, 'win32', { command: 'npm test', stderr: Buffer.from("'jest' is not recognized as an internal or external command,\r\n") }), false);
  assert.equal(cantRun(1, 'win32', { command: 'npm test', stderr: Buffer.from('1 failing\r\n') }), false);
  assert.equal(cantRun(9009, 'win32', { command: 'npm test' }), true);
  for (const p of ['darwin', 'linux']) {
    assert.equal(cantRun(126, p), true);
    assert.equal(cantRun(127, p), true);
    assert.equal(cantRun(1, p, { command: cmd, stderr: Buffer.from("'x' is not recognized as an internal or external command") }), false);
    assert.deepEqual(shellCommand(cmd, { platform: p }), { bin: '/bin/sh', args: ['-c', cmd] });
  }
  assert.deepEqual(shellCommand(cmd, { platform: 'win32', env: {} }), { bin: 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}"`], windowsVerbatimArguments: true });
});

test('L14 수정 M9·C3: Windows 검사 — 따옴표로 감싼 실행 경로(&·괄호)·파이프·명령이 아님 진단·1이면 BLOCKED(check)이고 검증으로 가지 않는다', async () => {
  const w = winSetup(fullScenario(), { check: '"C:\\Tools & Co (x86)\\nope-q.exe" --x | more' });
  const st = await E.runTask(w.id, { dataDir: w.dataDir, platform: 'win32', env: w.env, ops: fakeWinOps() });
  assert.equal(st.status, 'BLOCKED');
  assert.equal(st.blocked.code, 'check', st.blocked.reason);
  assert.match(st.blocked.reason, /검사 명령을 실행할 수 없음 \(exit 1\)/);
  assert.deepEqual(w.argsN().map((a) => a.role), ['impl'], '검증을 부르지 않는다');
  const args = fs.readFileSync(path.join(w.root, 'cmd-args.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(args[0], ['/d', '/s', '/c', '"\"C:\\Tools & Co (x86)\\nope-q.exe\" --x | more"']);
});

test('L14 수정 M10·C5: Windows 경로는 폴더 이름 대소문자·구분자를 함께 바꿔도 같은 경로 — 홈 축약, 사본 상대 경로, 린트 기존 위반 1·새 위반 0', () => {
  const HOME = 'C:\\Users\\Me';
  assert.equal(homePath('c:/USERS\\me/proj\\a.c', HOME), '~/proj\\a.c');
  assert.equal(homePath('C:/users/ME', HOME), '~');
  assert.equal(homePath('c:\\USERS/me2\\x', HOME), 'c:\\USERS/me2\\x', '이웃 폴더는 그대로');
  const WS = 'C:\\Users\\Me\\데이터 폴더\\Work\\T-0001';
  assert.equal(relPath('c:/USERS\\me/데이터 폴더\\WORK/t-0001\\src/a.c:3', WS), 'src/a.c:3');
  assert.equal(relPath('c:/users/me/데이터 폴더/work/t-0001', WS), '.');
  assert.equal(relPath('c:/users/me/데이터 폴더/work/t-0001-old/a.c', WS), 'c:/users/me/데이터 폴더/work/t-0001-old/a.c', '이웃 폴더는 그대로');
  assert.equal(shownPath('C:/USERS/ME/데이터 폴더/WORK/T-0001/b.c c:\\users\\me\\x', { root: WS, home: HOME }), 'b.c ~\\x');
  // 린트: 시작 사본·결과 사본의 같은 파일 같은 위반이 루트 표기(대소문자·구분자)가 달라도 기존
  const S0 = 'C:\\Users\\Me\\데이터 폴더\\Work\\T-0001.lint-start';
  const R0 = 'C:\\Users\\Me\\데이터 폴더\\Work\\T-0001';
  const r = compareLint([`${S0}\\src\\a.c:3: unused x`], ['c:/USERS\\me/데이터 폴더\\WORK/t-0001\\src\\a.c:9: unused x'], { startRoots: [S0], resultRoots: [R0] });
  assert.deepEqual(r, { fresh: [], existing: ['c:/USERS\\me/데이터 폴더\\WORK/t-0001\\src\\a.c:9: unused x'] });
  assert.equal(relativize('C:/USERS/me/데이터 폴더/work/t-0001.lint-start\\src\\a.c', [S0]), 'src\\a.c');
  // 메시지 본문의 대소문자는 그대로 비교한다
  const m = compareLint([`${S0}\\src\\a.c:3: unused x`], [`${R0.toLowerCase()}\\src\\a.c:3: Unused X`], { startRoots: [S0], resultRoots: [R0] });
  assert.equal(m.fresh.length, 1);
  // POSIX 경로는 글자 그대로 (대소문자 다르면 다른 경로)
  assert.equal(relPath('/Home/dev/w/a.c', '/home/dev/w'), '/Home/dev/w/a.c');
  assert.equal(homePath('/HOME/dev/a', '/home/dev'), '/HOME/dev/a');
  assert.deepEqual(compareLint(['/s/a.c:1: x'], ['/R/a.c:1: x'], { startRoots: ['/s'], resultRoots: ['/r'] }).fresh, ['/R/a.c:1: x']);
});

// 시험이 띄운 자식이 남지 않게 (가짜 ops가 실패하는 시험의 리더 등)
test.after(() => {
  const ps = psList() || [];
  for (const p of descendants(ps, process.pid, ps.find((q) => q.pid === process.pid)?.start)) {
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {}
  }
});
