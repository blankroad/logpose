// 엔진: 작업 생성, 회차 루프, 중단·재시도·재시작 처리, 가져오기
import fs from 'node:fs';
import path from 'node:path';
import { runAgent } from './agents.js';
import { conditionRound } from './derive.js';
import { compareLint, violationLines } from './lint.js';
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
  budget: '비용 한도',
  timeout: '시간 초과',
  restart: '재시작으로 끊김',
  agent: '에이전트 진행 불가',
  check: '검사 명령 실행 불가',
  lint: '린트 명령 실행 불가',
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

const WORK = (role) => role === 'impl' || role === 'fix';
const LINT = (role) => role === 'lint' || role === 'lintStart';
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
        let lintLeft = 0;
        if (!left && st.task.lint) {
          // 린트 관문: 중재가 고칠 것을 남기지 않은 회차만. 새 위반이 있으면 다음 회차 수정이 그 줄을 고칠 항목으로 받는다
          if (round.lint == null) {
            await this.lintStep(round);
            continue;
          }
          lintLeft = this.result(round.lint).new.length;
        }
        if (!left && !lintLeft) {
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
    if (role === 'fix') {
      const prev = st.rounds[round.n - 2];
      ctx.fixes = this.result(prev.med).fixes;
      ctx.lintNew = prev.lint != null ? this.result(prev.lint).new : [];
      if (ctx.lintNew.length) ctx.lintCommand = st.task.lint;
    }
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
      const spent = st.calls.reduce((s, x) => s + (x.usd ?? 0), 0);
      if (spent > st.task.limits.maxUsd) {
        throw blockErr('budget', `알려진 비용 합 $${Number(spent.toFixed(7))}가 한도 $${st.task.limits.maxUsd}를 넘음 (${role} 호출 전)`, { round: round.n, role });
      }
      const prompt = buildPrompt(role, { ...base, attempt, formatErrors });
      const c = this.newCall(round.n, role, cfg.kind, cfg.model, attempt);
      fs.writeFileSync(this.file(c.n, 'prompt.txt'), prompt);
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
      this.afterProcess(c, r, round, role);
      const v = r.output === undefined ? { ok: false, errors: [`반환을 JSON으로 해석할 수 없음: ${String(r.raw).slice(0, 300)}`] } : validateResult(role, r.output, vctx);
      if (!v.ok) {
        c.status = 'invalid';
        c.error = v.errors.join('; ');
        this.save();
        formatErrors = v.errors;
        if (attempt === 2) throw blockErr('format', `형식 오류 2회 연속 (${role}): ${c.error}`, { round: round.n, role });
        continue;
      }
      // 구현·수정의 진행 불가(blocked)는 기록만 하고 채택하지 않는다(다시 시도 때 같은 역할을 다시 부름)
      if (WORK(role) && v.value.blocked) {
        Object.assign(c, { status: 'blocked', result: v.value, error: v.value.blockedReason });
        this.save();
        throw blockErr('agent', `에이전트가 진행할 수 없다고 반환: ${v.value.blockedReason}`, { round: round.n, role });
      }
      this.accept(round, role, c, v.value);
      this.save();
      return;
    }
  }

  accept(round, role, c, value) {
    c.status = 'ok';
    c.result = value;
    round[slot(role)] = c.n;
    if (WORK(role)) round.tree = G.snapshot(this.st.workspace);
    if (role === 'med') this.endRound(round);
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
      throw blockErr(role === 'check' ? 'check' : LINT(role) ? 'lint' : 'agent', r.failed, { round: round.n, role });
    }
  }

  endRound(round) {
    round.endedAt = now();
    round.snapshot = conditionRound(this.st, round.n);
  }

  /** 셸 명령 하나를 호출로 기록하며 돌린다 (검사 명령과 같은 기록·시간 한도·중단). → { c, p } */
  async shellCall(round, role, command, cwd, what) {
    const c = this.newCall(round.n, role, 'shell', null, 1);
    c.usd = 0;
    fs.writeFileSync(this.file(c.n, 'prompt.txt'), command);
    const p = await runProcess({
      bin: '/bin/sh',
      args: ['-c', command],
      cwd,
      logFile: this.file(c.n, 'log'),
      timeoutMs: this.timeoutMs,
      signal: this.signal,
      onSpawn: (pgid) => this.spawned(c, pgid),
      capture: LINT(role),
    });
    Object.assign(c, { endedAt: now(), exit: p.code, ...(p.signal ? { signal: p.signal } : {}) });
    // 린트는 신호로 끝난 실행도 실행 불가로 본다(출력이 잘렸을 수 있어 판정에 쓰지 않는다). 시간 초과·중단은 afterProcess가 먼저 가린다
    const cant = p.spawnError
      ? `${what}을 띄울 수 없음: ${p.spawnError}`
      : p.code === 126 || p.code === 127
        ? `${what}을 실행할 수 없음 (exit ${p.code}): ${p.tail.slice(-500)}`
        : LINT(role) && p.signal
          ? `${what}이 신호 ${p.signal}로 끝남: ${p.tail.slice(-500)}`
          : null;
    this.afterProcess(c, { aborted: p.aborted, reaped: p.reaped, timedOut: p.timedOut, failed: cant }, round, role);
    c.status = 'ok';
    return { c, p };
  }

  /**
   * 시작 상태 린트 결과(기준선)를 다시 쓴다: 작업당 한 번 구한 호출의 기록 파일. → { lines, roots } | null(없거나 읽을 수 없음)
   * roots는 그 실행의 사본 루트 절대 경로들(비교 키를 같게 만들려고 함께 보관한다)
   */
  lintStartLines() {
    const n = this.st.lintStart;
    if (n == null || this.call(n)?.status !== 'ok') return null;
    try {
      const j = JSON.parse(fs.readFileSync(this.file(n, 'json'), 'utf8'));
      return Array.isArray(j.lines) && Array.isArray(j.roots) ? { lines: j.lines, roots: j.roots } : null;
    } catch {
      return null;
    }
  }

  /** 격리 사본의 작업 트리가 회차의 가져오기 대상 트리(round.tree)와 같은지. 다르거나 확인할 수 없으면 사유 문장, 같으면 null */
  treeDrift(round, when) {
    try {
      const cur = G.snapshot(this.st.workspace);
      if (cur === round.tree) return null;
      const files = G.changes(this.st.workspace, round.tree, cur).slice(0, 20).map((x) => `${x.status} ${x.path}`);
      return `린트 ${when} 격리 사본이 ${round.n}회차 가져오기 대상과 다름${files.length ? `: ${files.join(', ')}` : ''} (린트 명령은 격리 사본의 파일을 바꾸지 않아야 함)`;
    } catch (e) {
      return `린트 ${when} 격리 사본 상태를 확인할 수 없음: ${e.message}`;
    }
  }

  /**
   * 린트 관문: 시작 상태 사본(작업당 한 번)과 격리 사본에서 같은 린트 명령을 돌려 새 위반을 가린다. 종료 코드는 판정에 쓰지 않는다.
   * 결과 쪽 실행 전후로 격리 사본이 회차의 가져오기 대상 트리와 같아야 한다(다르면 BLOCKED, 대상 트리는 바꾸지 않는다).
   * 결과는 round.lint 호출의 result { exit, total, new:[원문], existing(개수), startCall }.
   */
  async lintStep(round) {
    const { st } = this;
    const cmd = st.task.lint;
    const block = (reason, role = 'lint') => blockErr('lint', reason, { round: round.n, role });
    let start = this.lintStartLines();
    if (!start) {
      const dir = S.lintStartDir(this.dir, st.id);
      try {
        let roots;
        try {
          G.checkoutCopy(st.workspace, dir, 'refs/logpose/start', st.base.commit);
          roots = rootsOf(dir);
        } catch (e) {
          throw block(`시작 상태 사본을 만들 수 없음: ${e.message}`, 'lintStart');
        }
        const { c, p } = await this.shellCall(round, 'lintStart', cmd, dir, '린트 명령(시작 상태)');
        const lines = violationLines(p.stdoutAll, p.stderrAll);
        c.result = { exit: p.code, total: lines.length, tail: p.tail.slice(-2000) };
        fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify({ ...c.result, roots, lines }, null, 2));
        st.lintStart = c.n;
        start = { lines, roots };
        this.save();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    const before = this.treeDrift(round, '실행 전');
    if (before) throw block(before);
    const roots = rootsOf(st.workspace);
    const { c, p } = await this.shellCall(round, 'lint', cmd, st.workspace, '린트 명령');
    const after = this.treeDrift(round, '실행 뒤');
    if (after) {
      Object.assign(c, { status: 'failed', error: after });
      this.save();
      throw block(after);
    }
    const lines = violationLines(p.stdoutAll, p.stderrAll);
    const { fresh, existing } = compareLint(start.lines, lines, { startRoots: start.roots, resultRoots: roots });
    c.result = { exit: p.code, total: lines.length, new: fresh, existing: existing.length, startCall: st.lintStart };
    fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify({ ...c.result, roots, existingLines: existing, tail: p.tail.slice(-2000) }, null, 2));
    round.lint = c.n;
    this.save();
  }

  async checkStep(round) {
    const { st } = this;
    const { c, p } = await this.shellCall(round, 'check', st.task.check, st.workspace, '검사 명령');
    c.result = { exit: p.code, pass: p.code === 0, tail: p.tail.slice(-2000) };
    fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify(c.result, null, 2));
    round.check = c.n;
    // 검증은 검사 뒤의 격리 사본을 본다: 가져오기 대상 회차 트리도 그 상태로
    round.tree = G.snapshot(st.workspace);
    this.save();
  }
}

/** 사본 루트의 절대 경로들: 실행 경로와 실제 경로(심볼릭 링크를 푼 것) */
function rootsOf(dir) {
  const abs = path.resolve(dir);
  let real = abs;
  try {
    real = fs.realpathSync(abs);
  } catch {}
  return [...new Set([abs, real])];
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
 * branch: 기준 커밋 ← (시작 상태 커밋) ← 최종 결과 커밋을 원본의 logpose/<id> 브랜치로 (원본 작업 트리·HEAD·index 불변).
 */
export async function importTask(id, mode, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  await recover({ dataDir: dir });
  const st = mustLoad(dir, id);
  if (mode !== 'patch' && mode !== 'branch') throw new UserError(`가져오기 방식은 patch | branch (${mode})`);
  if (st.status !== 'READY' && st.status !== 'LIMIT') throw new UserError(`${id}는 ${st.status} 상태라 가져올 수 없음 (READY·LIMIT만)`);
  const { origin, workspace: ws, base } = st;
  const final = st.rounds.filter((r) => r.tree).at(-1)?.tree || base.startTree;
  if (mode === 'patch') {
    const diff = G.stateDiff(origin, base.origin, G.state(origin, { exclude: st.exclude }));
    if (diff.length) throw new ImportError(`원본이 작업 시작 때와 달라 patch를 적용하지 않음 (원본은 그대로): ${diff.join('; ')}`);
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
    if (base.startTree !== base.baseTree) parent = G.commitTree(ws, base.startTree, [parent], `logpose ${id} 시작 상태`);
    if (final !== base.startTree) parent = G.commitTree(ws, final, [parent], `logpose ${id}: ${st.title}`);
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
