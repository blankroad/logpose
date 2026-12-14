// 엔진: 작업 생성, 회차 루프, 중단·재시도·재시작 처리, 가져오기
import fs from 'node:fs';
import path from 'node:path';
import { runAgent } from './agents.js';
import { conditionRound } from './derive.js';
import * as G from './git.js';
import { killStale, leaderStart, processAlive, runProcess } from './proc.js';
import { buildPrompt, schemaFor, validateResult } from './prompts.js';
import * as S from './store.js';
import { validateTask } from './taskfile.js';

export class TaskFileError extends Error {
  constructor(errors) {
    super(`작업 파일 오류:\n${errors.map((e) => `- ${e.field}: ${e.message}`).join('\n')}`);
    this.errors = errors;
  }
}

const now = () => new Date().toISOString();

/** 작업 파일을 검증하고 격리 사본을 만든다. 실행은 runTask. → { id, state } */
export function createTask(raw, { dataDir, cwd } = {}) {
  const v = validateTask(raw, { cwd });
  if (!v.ok) throw new TaskFileError(v.errors);
  const task = v.task;
  const dir = S.dataDir(dataDir);
  const origin = task.repo;
  const rel = path.relative(origin, dir);
  const exclude = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? [rel] : [];
  const fp = G.state(origin, { exclude });
  const id = S.allocId(dir);
  const ws = S.workDir(dir, id);
  G.createWorkspace(origin, ws, fp.tree);
  const baseTree = G.treeOf(ws, fp.head);
  const startCommit = G.commitTree(ws, fp.tree, [fp.head], 'logpose 시작 상태');
  G.updateRef(ws, 'refs/logpose/start', startCommit);
  const st = {
    id,
    title: task.title,
    status: 'RUNNING',
    createdAt: now(),
    updatedAt: now(),
    blocked: null,
    task,
    origin,
    exclude,
    base: { commit: fp.head, baseTree, startTree: fp.tree, startCommit, origin: fp },
    workspace: ws,
    runner: { pid: process.pid, startedAt: now() }, // 만든 프로세스가 이어서 실행한다 (그 사이 recover가 끊김으로 보지 않게)
    rounds: [],
    calls: [],
    imported: null,
  };
  S.save(dir, st);
  return { id, state: st };
}

// ───────────── 회차 루프 ─────────────

export const BLOCK_LABELS = {
  format: '형식 오류',
  origin: '원본 변경 감지',
  budget: '비용 한도',
  timeout: '시간 초과',
  restart: '재시작으로 끊김',
  agent: '에이전트 진행 불가',
  check: '검사 명령 실행 불가',
  reap: '중단 정리 실패',
  error: '오류',
};

/** 루프를 멈추는 신호: status(BLOCKED|ABORTED)와 막힌 사유 */
class Stop extends Error {
  constructor(status, blocked = null) {
    super(blocked?.reason || status);
    this.status = status;
    this.blocked = blocked;
  }
}
const blockErr = (code, reason, extra = {}) => new Stop('BLOCKED', { code, label: BLOCK_LABELS[code], reason, ...extra });

/** 숫자의 가장 짧은 십진 표기(String) 그대로의 값 → { n: BigInt, exp }  (값 = n × 10^exp) */
function decimal(x) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(x));
  if (!m) throw new Error(`비용 값이 유한한 숫자가 아님: ${x}`);
  const frac = m[3] || '';
  return { n: BigInt(`${m[1]}${m[2]}${frac}`), exp: Number(m[4] || 0) - frac.length };
}

/**
 * 알려진 비용 합이 한도를 넘는가. 입력의 십진 표기 그대로 정확히 더해 비교한다(부동소수점 덧셈 오차도, 호출별 반올림도 없음).
 * 예: 0.1 + 0.2는 0.3과 같다(넘지 않음), 0.1000001 + 0.2000001은 0.3을 넘는다.
 */
export function overBudget(usds, max) {
  const ds = [...usds, max].map(decimal);
  const exp = Math.min(...ds.map((d) => d.exp));
  const scaled = ds.map((d) => d.n * 10n ** BigInt(d.exp - exp));
  const limit = scaled.pop();
  return scaled.reduce((s, v) => s + v, 0n) > limit;
}

const WORK = (role) => role === 'impl' || role === 'fix';
const slot = (role) => (WORK(role) ? 'work' : role);

class Runner {
  constructor(dir, st, signal) {
    this.dir = dir;
    this.st = st;
    this.signal = signal;
    this.timeoutMs = st.task.limits.callTimeoutMin * 60_000;
  }

  save() {
    S.save(this.dir, this.st);
  }

  call(n) {
    return this.st.calls.find((c) => c.n === n);
  }

  result(n) {
    return this.call(n)?.result;
  }

  newCall(round, role, kind, model, attempt) {
    const c = {
      n: this.st.calls.length + 1,
      round,
      role,
      kind,
      model,
      attempt,
      startedAt: now(),
      endedAt: null,
      exit: null,
      tokens: null,
      usd: null,
      sessionId: null,
      status: 'running',
      pgid: null,
      error: null,
      result: null,
    };
    this.st.calls.push(c);
    this.save();
    return c;
  }

  file(n, ext) {
    return S.callPath(this.dir, this.st.id, n, ext);
  }

  async loop() {
    const { st } = this;
    for (;;) {
      this.checkAbort();
      let round = st.rounds.at(-1);
      if (!round) round = this.openRound(1);
      if (round.work == null) await this.agentStep(round, round.n === 1 ? 'impl' : 'fix');
      else if (round.check == null) await this.checkStep(round);
      else if (round.rev1 == null || round.rev2 == null) await this.reviewers(round);
      else if (round.med == null) await this.agentStep(round, 'med');
      else {
        const med = this.result(round.med);
        const left = med.decisions.filter((d) => d.decision === 'fix').length + med.fixes.length;
        if (!left) {
          round.outcome = 'READY';
          return 'READY';
        }
        if (round.n >= st.task.limits.maxRounds) {
          round.outcome = 'LIMIT';
          return 'LIMIT';
        }
        round.outcome = 'next';
        this.openRound(round.n + 1);
        this.save();
      }
    }
  }

  openRound(n) {
    const r = { n, work: null, check: null, rev1: null, rev2: null, med: null, tree: null, snapshot: null, outcome: null, endedAt: null };
    this.st.rounds.push(r);
    this.save();
    return r;
  }

  checkAbort() {
    if (this.signal.aborted) throw new Stop('ABORTED');
  }

  /** 검증 둘을 병렬로 (빠진 것만). 하나가 막혀도 다른 하나는 끝까지 기다린다 */
  async reviewers(round) {
    const roles = ['rev1', 'rev2'].filter((r) => round[r] == null);
    const rs = await Promise.allSettled(roles.map((r) => this.agentStep(round, r)));
    const errs = rs.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (errs.length) throw errs.find((e) => e instanceof Stop && e.status === 'ABORTED') || errs[0];
  }

  context(round, role) {
    const { st } = this;
    const ctx = { task: st.task, round: round.n };
    if (role === 'fix') ctx.fixes = this.result(st.rounds[round.n - 2].med).fixes;
    if (role === 'rev1' || role === 'rev2' || role === 'med') ctx.check = this.result(round.check);
    if (role === 'rev1' || role === 'rev2') {
      ctx.work = this.result(round.work);
      const cur = G.snapshot(st.workspace);
      ctx.changed = G.changes(st.workspace, st.base.startTree, cur).map((c) => `${c.status} ${c.path}`);
    }
    if (role === 'med') ctx.reviews = { rev1: this.result(round.rev1), rev2: this.result(round.rev2) };
    return ctx;
  }

  /** 에이전트 호출 하나 (형식 오류면 한 번 다시) */
  async agentStep(round, role) {
    const { st } = this;
    const cfg = st.task.roles[WORK(role) ? 'impl' : role];
    const base = this.context(round, role);
    const vctx = {
      task: st.task,
      round: round.n,
      reviewer: role === 'rev2' ? 2 : 1,
      findings: role === 'med' ? [...base.reviews.rev1.findings, ...base.reviews.rev2.findings] : [],
    };
    let formatErrors = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      this.checkAbort();
      const usds = this.st.calls.map((x) => x.usd).filter((u) => typeof u === 'number');
      if (overBudget(usds, st.task.limits.maxUsd)) {
        const spent = usds.reduce((s, u) => s + u, 0);
        throw blockErr('budget', `알려진 비용 합 $${Number(spent.toFixed(7))}가 한도 $${st.task.limits.maxUsd}를 넘음 (${role} 호출 전)`, { round: round.n, role });
      }
      const prompt = buildPrompt(role, { ...base, attempt, formatErrors });
      const c = this.newCall(round.n, role, cfg.kind, cfg.model, attempt);
      fs.writeFileSync(this.file(c.n, 'prompt.txt'), prompt);
      const before = this.originState();
      const r = await runAgent({
        kind: cfg.kind,
        role,
        model: cfg.model,
        effort: cfg.effort,
        cwd: st.workspace,
        prompt,
        schema: schemaFor(role),
        files: { log: this.file(c.n, 'log'), schema: this.file(c.n, 'schema.json'), out: this.file(c.n, 'out.txt') },
        timeoutMs: this.timeoutMs,
        signal: this.signal,
        onSpawn: (pgid) => this.spawned(c, pgid),
      });
      Object.assign(c, { endedAt: now(), exit: r.exit, tokens: r.tokens, usd: r.usd, sessionId: r.sessionId });
      if (r.timedOut && r.reaped === false) c.error = `프로세스 그룹 ${c.pgid}가 사라진 것을 확인하지 못함`;
      fs.writeFileSync(this.file(c.n, 'json'), r.output !== undefined ? JSON.stringify(r.output, null, 2) : r.raw);
      const moved = this.originMoved(before, c, r);
      const v = r.output === undefined ? { ok: false, errors: [`반환을 JSON으로 해석할 수 없음: ${String(r.raw).slice(0, 300)}`] } : validateResult(role, r.output, vctx);
      if (moved) {
        // 원본이 바뀌었다: 반환이 맞으면 채택은 하되(다시 시도 때 이 호출을 되풀이하지 않게) 다음 단계로 가지 않는다.
        // 진행 불가 반환은 채택하지 않는다(다시 시도 때 같은 역할을 다시 부름)
        if (v.ok && !r.timedOut && !r.failed) this.settle(round, role, c, v.value);
        else Object.assign(c, { status: r.timedOut ? 'timeout' : r.failed ? 'failed' : 'invalid', error: r.failed || v.errors?.join('; ') || null });
        this.save();
        throw this.originErr(moved, round, role);
      }
      this.afterProcess(c, r, round, role);
      if (!v.ok) {
        c.status = 'invalid';
        c.error = v.errors.join('; ');
        this.save();
        formatErrors = v.errors;
        if (attempt === 2) throw blockErr('format', `형식 오류 2회 연속 (${role}): ${c.error}`, { round: round.n, role });
        continue;
      }
      const adopted = this.settle(round, role, c, v.value);
      this.save();
      if (!adopted) throw blockErr('agent', `에이전트가 진행할 수 없다고 반환: ${v.value.blockedReason}`, { round: round.n, role });
      return;
    }
  }

  /** 맞는 반환을 정리한다: 구현·수정의 진행 불가(blocked)는 기록만(status 'blocked') 하고 채택하지 않는다. 채택했으면 true */
  settle(round, role, c, value) {
    if (WORK(role) && value.blocked) {
      c.status = 'blocked';
      c.result = value;
      c.error = value.blockedReason;
      return false;
    }
    this.accept(round, role, c, value);
    return true;
  }

  accept(round, role, c, value) {
    c.status = 'ok';
    c.result = value;
    round[slot(role)] = c.n;
    if (WORK(role)) round.tree = G.snapshot(this.st.workspace);
    if (role === 'med') this.endRound(round);
  }

  originState() {
    return G.state(this.st.origin, { exclude: this.st.exclude });
  }

  /** 호출 뒤 원본 지문 비교. 중단이면 중단을 먼저 처리한다. 바뀌었으면 { reasons, files } */
  originMoved(before, c, r) {
    const d = G.stateDiff(this.st.origin, before, this.originState());
    if (d.reasons.length) c.originChanged = d;
    if (r.aborted) this.afterProcess(c, { aborted: true, reaped: r.reaped });
    return d.reasons.length ? d : null;
  }

  originErr(d, round, role) {
    return blockErr('origin', `원본 저장소가 바뀜 (${role}): ${d.reasons.join('; ')}`, { round: round.n, role, files: d.files });
  }

  spawned(c, pgid) {
    c.pgid = pgid;
    c.leaderStart = leaderStart(pgid);
    this.save();
  }

  /** 프로세스가 끝난 뒤 공통 판정: 중단·시간 초과·실패 */
  afterProcess(c, r, round, role) {
    if (r.aborted) {
      c.status = 'aborted';
      this.save();
      if (r.reaped === false) throw blockErr('reap', `중단했지만 호출 ${c.n}의 프로세스 그룹 ${c.pgid}가 사라진 것을 확인하지 못함`, { round: c.round, role: c.role });
      throw new Stop('ABORTED');
    }
    if (r.timedOut) {
      c.status = 'timeout';
      this.save();
      throw blockErr('timeout', `${role} 호출 ${c.n}이 ${this.st.task.limits.callTimeoutMin}분을 넘음`, { round: round.n, role });
    }
    if (r.failed) {
      c.status = 'failed';
      c.error = r.failed;
      this.save();
      throw blockErr(role === 'check' ? 'check' : 'agent', r.failed, { round: round.n, role });
    }
  }

  endRound(round) {
    round.endedAt = now();
    round.snapshot = conditionRound(this.st, round.n);
  }

  async checkStep(round) {
    const { st } = this;
    const c = this.newCall(round.n, 'check', 'shell', null, 1);
    c.usd = 0;
    fs.writeFileSync(this.file(c.n, 'prompt.txt'), st.task.check);
    const before = this.originState();
    const p = await runProcess({
      bin: '/bin/sh',
      args: ['-c', st.task.check],
      cwd: st.workspace,
      logFile: this.file(c.n, 'log'),
      timeoutMs: this.timeoutMs,
      signal: this.signal,
      onSpawn: (pgid) => this.spawned(c, pgid),
    });
    Object.assign(c, { endedAt: now(), exit: p.code });
    const moved = this.originMoved(before, c, p);
    if (moved) {
      c.status = 'failed';
      this.save();
      throw this.originErr(moved, round, 'check');
    }
    const cant = p.spawnError ? `검사 명령을 띄울 수 없음: ${p.spawnError}` : p.code === 126 || p.code === 127 ? `검사 명령을 실행할 수 없음 (exit ${p.code}): ${p.tail.slice(-500)}` : null;
    this.afterProcess(c, { aborted: p.aborted, reaped: p.reaped, timedOut: p.timedOut, failed: cant }, round, 'check');
    c.status = 'ok';
    c.result = { exit: p.code, pass: p.code === 0, tail: p.tail.slice(-2000) };
    fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify(c.result, null, 2));
    round.check = c.n;
    // 검증은 검사 뒤의 격리 사본을 본다: 가져오기 대상 회차 트리도 그 상태로
    round.tree = G.snapshot(st.workspace);
    this.save();
  }
}

/** 사용자 입력 오류 (없는 작업, 그 상태에서 할 수 없는 명령) */
export class UserError extends Error {}

function mustLoad(dir, id) {
  const st = S.load(dir, id);
  if (!st) throw new UserError(`작업 없음: ${id}`);
  return st;
}

/** 작업을 끝(READY·LIMIT·BLOCKED·ABORTED)까지 돌린다. 중단 요청 파일을 200ms마다 본다. → 최종 상태 */
export async function runTask(id, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  const st = mustLoad(dir, id);
  const ctl = new AbortController();
  const abortFile = S.abortPath(dir, id);
  fs.rmSync(abortFile, { force: true });
  Object.assign(st, { status: 'RUNNING', blocked: null, runner: { pid: process.pid, startedAt: now() } });
  S.save(dir, st);
  const poll = setInterval(() => fs.existsSync(abortFile) && ctl.abort(), 200);
  const R = new Runner(dir, st, ctl.signal);
  try {
    st.status = await R.loop();
  } catch (e) {
    if (e instanceof Stop) {
      st.status = e.status;
      st.blocked = e.blocked;
    } else {
      st.status = 'BLOCKED';
      st.blocked = { code: 'error', label: BLOCK_LABELS.error, reason: e.stack || String(e) };
    }
  }
  clearInterval(poll);
  fs.rmSync(abortFile, { force: true });
  st.runner = null;
  S.save(dir, st);
  return st;
}

/** 가져오기 거부 (원본이 시작 때와 다름, 브랜치가 이미 있음, 패치가 맞지 않음) */
export class ImportError extends Error {}

/**
 * READY·LIMIT 작업의 변경을 원본에 가져온다. → 상태(DONE)
 * patch: 원본 지문이 시작 때와 같을 때만, 시작 트리 → 마지막 회차 트리의 패치를 원본 작업 트리에 적용 (index·HEAD 불변).
 * branch: 기준 커밋 ← (시작 상태 커밋) ← 회차별 커밋을 원본의 logpose/<id> 브랜치로 (원본 작업 트리·HEAD·index 불변).
 */
export async function importTask(id, mode, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  await recover({ dataDir: dir });
  const st = mustLoad(dir, id);
  if (mode !== 'patch' && mode !== 'branch') throw new UserError(`가져오기 방식은 patch | branch (${mode})`);
  if (st.status !== 'READY' && st.status !== 'LIMIT') throw new UserError(`${id}는 ${st.status} 상태라 가져올 수 없음 (READY·LIMIT만)`);
  const { origin, workspace: ws, base } = st;
  const rounds = st.rounds.filter((r) => r.tree);
  const final = rounds.at(-1)?.tree || base.startTree;
  if (mode === 'patch') {
    const d = G.stateDiff(origin, base.origin, G.state(origin, { exclude: st.exclude }));
    if (d.reasons.length) throw new ImportError(`원본이 작업 시작 때와 달라 patch를 적용하지 않음 (원본은 그대로): ${d.reasons.join('; ')}`);
    const patch = G.diffPatch(ws, base.startTree, final);
    const chk = G.applyPatch(origin, patch, { check: true });
    if (!chk.ok) throw new ImportError(`패치가 원본에 맞지 않음 (원본은 그대로): ${chk.error}`);
    const r = G.applyPatch(origin, patch);
    if (!r.ok) throw new ImportError(`패치 적용 실패: ${r.error}`);
    st.imported = { mode, at: now(), files: G.changes(ws, base.startTree, final).map((c) => `${c.status} ${c.path}`) };
  } else {
    const name = `logpose/${id}`;
    if (G.refSha(origin, `refs/heads/${name}`)) throw new ImportError(`원본에 ${name} 브랜치가 이미 있음`);
    let parent = base.commit;
    let prev = base.startTree;
    if (base.startTree !== base.baseTree) parent = G.commitTree(ws, base.startTree, [parent], `logpose ${id} 시작 상태`);
    for (const r of rounds) {
      if (r.tree === prev) continue;
      const summary = String(st.calls.find((c) => c.n === r.work)?.result?.summary || '').split('\n')[0].slice(0, 72);
      parent = G.commitTree(ws, r.tree, [parent], `logpose ${id} ${r.n}회차: ${summary}`);
      prev = r.tree;
    }
    G.updateRef(ws, 'refs/logpose/import', parent);
    G.fetchBranch(origin, ws, 'refs/logpose/import', `refs/heads/${name}`);
    st.imported = { mode, at: now(), branch: name, commit: parent };
  }
  st.status = 'DONE';
  S.save(dir, st);
  return st;
}

/** 실행 중인 엔진에 중단을 요청한다 (요청 파일) */
export function requestAbort(id, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  mustLoad(dir, id);
  fs.writeFileSync(S.abortPath(dir, id), now());
}

/**
 * 중단: RUNNING이면 요청을 남기고 엔진이 프로세스 그룹을 정리해 상태를 바꿀 때까지 기다린다. BLOCKED면 바로 ABORTED.
 * → 최종 상태. 그 밖의 상태는 UserError.
 */
export async function abortTask(id, { dataDir, waitMs = 60_000 } = {}) {
  const dir = S.dataDir(dataDir);
  await recover({ dataDir: dir });
  const st = mustLoad(dir, id);
  if (st.status === 'BLOCKED') {
    st.status = 'ABORTED';
    S.save(dir, st);
    return st;
  }
  if (st.status !== 'RUNNING') throw new UserError(`${id}는 ${st.status} 상태라 중단할 수 없음 (RUNNING·BLOCKED만)`);
  requestAbort(id, { dataDir: dir });
  const end = Date.now() + waitMs;
  for (;;) {
    const cur = S.load(dir, id);
    if (cur.status !== 'RUNNING') return cur;
    if (Date.now() > end) throw new Error(`${id}: ${waitMs / 1000}초 안에 중단되지 않음`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** 다시 시도: BLOCKED 작업을 막힌 단계부터 이어 간다 */
export async function retryTask(id, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  await recover({ dataDir: dir });
  const st = mustLoad(dir, id);
  if (st.status !== 'BLOCKED') throw new UserError(`${id}는 ${st.status} 상태라 다시 시도할 수 없음 (BLOCKED만)`);
  return runTask(id, { dataDir: dir });
}

/**
 * 엔진 시작 때: RUNNING인데 실행하던 엔진이 살아 있지 않은 작업 → 진행 중 호출을 interrupted로, 남은 그룹(리더 시작 시각이 기록과
 * 같을 때만)을 정리하고 BLOCKED(재시작으로 끊김). → 바꾼 작업 id 목록
 */
export async function recover({ dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  const changed = [];
  for (const id of S.list(dir)) {
    const st = S.load(dir, id);
    if (!st || st.status !== 'RUNNING' || (st.runner && processAlive(st.runner.pid))) continue;
    const cut = st.calls.filter((c) => c.status === 'running');
    for (const c of cut) {
      await killStale(c.pgid, c.leaderStart);
      Object.assign(c, { status: 'interrupted', endedAt: now() });
    }
    const last = cut.at(-1);
    st.status = 'BLOCKED';
    st.blocked = {
      code: 'restart',
      label: BLOCK_LABELS.restart,
      reason: cut.length ? `엔진이 끊겨 진행 중이던 호출 ${cut.map((c) => `${c.n}(${c.role})`).join(', ')}이 중단됨` : '엔진이 끊김',
      round: last?.round ?? null,
      role: last?.role ?? null,
    };
    st.runner = null;
    fs.rmSync(S.abortPath(dir, id), { force: true });
    S.save(dir, st);
    changed.push(id);
  }
  return changed;
}
