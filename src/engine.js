// 엔진: 작업 생성, 회차 루프, 중단·재시도·재시작 처리, 가져오기
import fs from 'node:fs';
import path from 'node:path';
import { runAgent } from './agents.js';
import { carriedFindings, carriedFixes, checkGate, conditionRound, goalOf, mainView, medLeft, scopedTask, spentUsd, teamView } from './derive.js';
import { approveLimits, suggestLimits } from './limits.js';
import { compareLint, violationLines } from './lint.js';
import * as G from './git.js';
import { cantRun, findGitBash, shellCommand, toSlash } from './platform.js';
import { ROLE_KO } from './view.js';
import { callStart, groupGone, killStale, leaderStart, processAlive, runProcess } from './proc.js';
import { buildPrompt, schemaFor, validateResult } from './prompts.js';
import * as S from './store.js';
import { Summarizer } from './summary.js';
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
  const exclude = excludeOf(origin, dir);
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

/**
 * 원본 안에 데이터 폴더가 있으면 스냅숏에서 뺄 저장소 상대 경로 [`a/b`] (git pathspec은 `/` 구분자 — Windows의 `a\\b`도 바꾼다).
 * 원본 밖(다른 드라이브 포함)이면 []. pathImpl: 경로 규칙 (시험은 path.win32)
 */
export function excludeOf(origin, dir, pathImpl = path) {
  const rel = pathImpl.relative(origin, dir);
  return rel && !rel.startsWith('..') && !pathImpl.isAbsolute(rel) ? [toSlash(rel, pathImpl)] : [];
}

/**
 * Windows에서 claude 역할이 있는 작업은 Git Bash가 있어야 한다 → null(필요 없음·찾음은 { path }) | { error }.
 * claude가 없거나 Windows가 아니면 null. 진행 요약(sum)은 본 작업의 사전 검사에 넣지 않는다(요약에만 필요하면 그 요약만 건너뛴다 — startSummary)
 */
export function gitBashFor(task, { platform = process.platform, env = process.env, exists } = {}) {
  if (platform !== 'win32' || !Object.entries(task.roles || {}).some(([k, r]) => k !== 'sum' && r?.kind === 'claude')) return null;
  return findGitBash({ env, ...(exists ? { exists } : {}) });
}

/**
 * 호출 기록의 확인한 자손 신원(c.tracked: [{ pid, start }])에 더한다 (누적: 같은 신원은 한 번, 한 번 기록한 것은 빠지지 않는다). 바뀌었으면 true
 */
export function addTracked(c, ids) {
  const have = new Set((c.tracked || []).map((t) => `${t.pid}:${t.start}`));
  const add = [];
  for (const t of ids || []) {
    if (!Number.isInteger(t?.pid) || !Number.isFinite(t?.start) || have.has(`${t.pid}:${t.start}`)) continue;
    have.add(`${t.pid}:${t.start}`);
    add.push({ pid: t.pid, start: t.start });
  }
  if (!add.length) return false;
  c.tracked = [...(c.tracked || []), ...add];
  return true;
}

/** 호출 하나의 정리 인수: 플랫폼 인수 + 기록한 자손(지금 값) + 정리 중 새로 확인한 신원을 기록에 더하는 onTrack (changed: 더했을 때) */
const callProcOpts = (c, popt, changed) => ({ ...popt, tracked: c.tracked || [], onTrack: (ids) => addTracked(c, ids) && changed?.() });

/**
 * 사라진 것을 확인하지 못한 호출(unreaped)의 프로세스 트리를 다시 확인한다 — 다시 시도(Runner)와 중단(abortTask)의 공통 판정.
 * 기록한 리더(같은 생성 시각)와 확인한 자손(c.tracked, 각자의 신원)이 사라졌으면 표시를 지우고, 남아 있으면 끝내 본 뒤 다시 확인한다.
 * 정리 중 새로 확인한 신원도 기록에 더한다. → null(모두 확인) | { call, reason }(첫 확인 실패 — 그 호출과 남은 호출의 표시는 그대로). save(): 기록이 바뀔 때마다
 */
export async function confirmUnreaped(st, { platform = process.platform, ops, save } = {}) {
  const popt = platform === 'win32' ? { platform, ...(ops ? { ops } : {}) } : {};
  for (const c of st.calls.filter((x) => x.unreaped)) {
    const start = callStart(c, platform);
    const o = () => callProcOpts(c, popt, save);
    let gone = await groupGone(c.pgid, start, o());
    if (!gone) gone = (await killStale(c.pgid, start, o())) || (await groupGone(c.pgid, start, o()));
    if (!gone) {
      const why = start === null ? ' (생성 시각을 조회하지 못한 기록이라 같은 프로세스인지 확인할 수 없어 끝내지 않음)' : '';
      const kids = c.tracked?.length ? ` (기록한 자손 ${c.tracked.length}개 포함)` : '';
      return { call: c, reason: `호출 ${c.n}(${c.role})의 프로세스 ${c.pgid}와 자손${kids}이 사라진 것을 아직 확인하지 못함${why} — 다음 호출을 시작하거나 사본을 정리하지 않음. 작업 관리자에서 남은 프로세스를 끝낸 뒤 다시 시도` };
    }
    c.unreaped = false;
    c.reapedAt = now();
    save?.();
  }
  return null;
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
  team: '팀 막힘',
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

// resolve: 팀 결과를 합칠 때 충돌을 해결하는 구현 역할(구현 설정으로 부른다, 반환 형식도 구현과 같다)
/** 팀 루프가 멈춘 사유 (막힘 신호가 아니면 앱 내부 오류) */
const teamBlocked = (e) => (e instanceof Stop ? e.blocked : { code: 'error', label: BLOCK_LABELS.error, reason: e?.stack || String(e) });

const WORK = (role) => role === 'impl' || role === 'fix' || role === 'resolve';
/** 격리 사본에 가져온 i번째 팀 결과의 ref (합치기·충돌 해결이 읽는다) */
const teamRef = (i) => `refs/logpose/teams/${i + 1}`;
const LINT = (role) => role === 'lint' || role === 'lintStart';
const slot = (role) => (WORK(role) ? 'work' : role);

class Runner {
  /**
   * platform·env: 플랫폼 분기와 환경(시험이 win32로 바꾼다). ops: Windows 프로세스 조작(시험용 가짜), life: 서버 수명(lifecycle — 종료 중이면 새 호출을 시작하지 않는다),
   * base: 상대 실행 파일 경로를 풀 서버 기준 폴더, sumTiming: 진행 요약 간격 { gapMs, firstMs, pollMs, timeoutMs } (시험 전용 — 서버는 넘기지 않아 기본 60초 이상),
   * sumRun: 진행 요약 실행 함수(시험 전용 가짜 — 기본 runAgent)
   */
  constructor(dir, st, signal, { platform = process.platform, env = process.env, ops = null, life = null, base = process.cwd(), sumTiming = null, sumRun = null, panes = null } = {}, { team = null } = {}) {
    this.dir = dir;
    this.st = st;
    // 범위: 팀 Runner는 그 팀의 사본·회차·맡은 조건에서 같은 회차 루프를 돈다. 팀이 없으면(null) 작업 전체(지금과 같다).
    // 상태 기록(st)·호출 기록·중단 신호·비용 합계는 모든 Runner가 함께 쓴다
    this.team = team;
    this.opts = { platform, env, ops, life, base, sumTiming, sumRun, panes };
    this.panes = panes; // Herdr 패인 담당(paneHost). 없으면 숨겨서 돌린다
    this.teamRunners = [];
    this.signal = signal;
    this.timeoutMs = st.task.limits.callTimeoutMin * 60_000;
    this.platform = platform;
    this.env = env;
    this.ops = ops;
    this.life = life;
    this.base = base;
    this.sumTiming = sumTiming;
    this.sumRun = sumRun;
    this.finished = false; // runTask가 최종 상태를 저장한 뒤 true: 그 뒤 온 요약 비용은 저장된 최신 상태에 병합한다
    this.gitBash = null;
  }

  get win() {
    return this.platform === 'win32';
  }

  /** 이 호출을 Herdr 패인에서 돌릴 실행 함수 (패인을 쓰지 않으면 runProcess) */
  runner(c, cwd) {
    if (!this.panes) return runProcess;
    const role = `${ROLE_KO[c.role] || c.role}${c.model ? ` · ${c.model}` : ''}`;
    const title = `호출 #${c.n}${this.team ? ` · 팀 ${this.team.name}` : ''}${c.round ? ` · ${c.round}회차` : ''} ${role}`;
    const meta = { n: c.n, team: this.team?.name ?? null, slot: c.role === 'rev1' || c.role === 'rev2' ? c.role : 'main', cwd, title, kind: c.kind };
    return (opts) => this.panes.run(meta, opts);
  }

  /** 이 Runner의 회차 배열: 팀이면 그 팀의 회차, 아니면 작업의 회차 */
  get rounds() {
    return this.team ? this.team.rounds : this.st.rounds;
  }

  /** 이 Runner가 일하는 사본: 팀이면 팀 사본, 아니면 격리 사본 */
  get ws() {
    return this.team ? this.team.workspace : this.st.workspace;
  }

  /** 이 Runner가 맡은 작업: 팀이면 맡은 review 조건과 모든 check 조건(린트 없음), 아니면 작업 그대로 */
  get task() {
    return this.team ? scopedTask(this.st.task, this.team) : this.st.task;
  }

  /** 판정 계산에 쓸 상태 보기 (팀이면 그 팀 것만) */
  view() {
    return this.team ? teamView(this.st, this.team) : mainView(this.st);
  }

  /** 팀으로 나눠 도는 작업의 작업 전체 Runner인가 */
  teamMode() {
    return !this.team && !!this.st.teams?.length;
  }

  /** runProcess·정리 함수에 넘길 플랫폼 인수 (POSIX는 빈 객체: 지금 그대로) */
  procOpts() {
    return this.win ? { platform: this.platform, ...(this.ops ? { ops: this.ops } : {}) } : {};
  }

  /** 서버 종료가 시작됐나 (Windows 서버 종료 처리만 켠다) */
  stopping() {
    return !!this.life?.stopping;
  }

  /** 서버 종료로 멈춤: BLOCKED(재시작으로 끊김). 다시 시도하면 그 단계부터 이어 간다 */
  shutdownStop(c = null, round = null) {
    const what = c ? `: 진행 중이던 호출 ${c.n}(${c.role})을 끝내고 결과를 쓰지 않음` : '';
    return blockErr('restart', `서버 종료로 끊김${what} (다시 시도하면 이 단계부터 이어 간다)`, { round: round?.n ?? c?.round ?? this.rounds.at(-1)?.n ?? null, role: c?.role ?? null });
  }

  /** 서버 종료 중이면 새 호출을 시작하지 않고 멈춘다 */
  checkShutdown() {
    if (this.stopping()) throw this.shutdownStop();
  }

  /**
   * Windows: claude 역할이 있으면 에이전트를 부르기 전에 Git Bash를 확인한다(없으면 이유·해결법으로 BLOCKED). 다시 시도 때 다시 본다.
   * 또 사라진 것을 확인하지 못한 앞선 호출(unreaped)이 있으면 먼저 다시 확인하고, 여전히 확인하지 못하면 아무것도 띄우지 않고 BLOCKED(reap)
   */
  async preflight() {
    if (this.win) await this.recheckUnreaped();
    const g = gitBashFor(this.st.task, { platform: this.platform, env: this.env });
    if (g?.error) throw blockErr('agent', g.error, { round: this.rounds.at(-1)?.n ?? null, role: null });
    this.gitBash = g?.path ?? null;
  }

  /** 사라진 것을 확인하지 못한 호출의 프로세스 트리를 다시 확인한다(confirmUnreaped — 중단과 같은 판정). 확인하지 못하면 BLOCKED(reap) */
  async recheckUnreaped() {
    const bad = await confirmUnreaped(this.st, { platform: this.platform, ops: this.ops, save: () => this.save() });
    if (bad) throw blockErr('reap', bad.reason, { round: bad.call.round, role: bad.call.role });
  }

  /** Windows: 실행 중·종료 처리 중 확인한 자손 신원을 호출 기록에 곧바로 누적 저장한다 */
  trackedIds(c, ids) {
    if (addTracked(c, ids)) this.save();
  }

  save() {
    S.save(this.dir, this.st);
  }

  /**
   * 진행 요약 비용을 원래 호출의 요약 소계(sumUsd)에 한 번 더한다. 실행 중이면 지금 상태의 그 호출만 갱신해 저장하고,
   * 실행이 끝났으면 같은 작업을 다시 돌리는 Runner(life.live)의 상태에 더한다 — 저장 파일에만 더하면 그 Runner의 다음 저장이 지운다.
   * 도는 Runner가 없으면 저장된 최신 상태를 읽어 그 호출에 비용만 병합한다(이 실행의 지난 상태로 덮어쓰지 않는다)
   */
  addSumCost(c, usd) {
    const R = this.finished ? this.life?.live?.get(this.st.id) : this;
    if (R) {
      const x = R.call(c.n);
      if (!x) return;
      x.sumUsd = (x.sumUsd ?? 0) + usd;
      R.save();
      return;
    }
    const cur = S.load(this.dir, this.st.id);
    const x = cur?.calls?.find((k) => k.n === c.n);
    if (!x) return;
    x.sumUsd = (x.sumUsd ?? 0) + usd;
    S.save(this.dir, cur);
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
      ...(this.team ? { team: this.team.name } : {}),
    };
    this.st.calls.push(c);
    this.save();
    return c;
  }

  file(n, ext) {
    return S.callPath(this.dir, this.st.id, n, ext);
  }

  /** 계획 단계가 있는 작업이 아직 승인되지 않았나 */
  planning() {
    return !!this.st.task.plan && !this.st.plan?.approvedAt;
  }

  /**
   * 계획 단계: 계획 호출(읽기 전용, round 0)을 채택한 뒤 한도를 제안하고 PLANNED로 멈춘다.
   * 이미 채택된 계획이 있으면(다시 시도) 호출하지 않고 제안만 다시 계산한다
   */
  async planStep() {
    const { st } = this;
    if (st.plan?.call == null) await this.agentStep({ n: 0 }, 'plan');
    const spent = spentUsd(st);
    const history = limitHistory(this.dir, st.id);
    st.plan.suggestion = suggestLimits({ task: st.task, plan: st.plan.result, history, spent });
    // 팀이 둘 이상이면 한 팀으로 돌려 승인할 때의 제안도 함께 (승인 화면·lp approve --one-team)
    if ((st.plan.result?.teams?.length ?? 0) > 1) st.plan.suggestionOne = suggestLimits({ task: st.task, plan: st.plan.result, history, spent, teams: 1 });
    else delete st.plan.suggestionOne;
    this.save();
    return 'PLANNED';
  }

  async loop() {
    this.checkShutdown();
    // 팀 Runner는 작업 전체 Runner가 한 사전 검사(Git Bash·사라짐 미확인 호출)를 이어 받는다
    if (!this.team) await this.preflight();
    if (!this.team && this.planning()) {
      this.checkAbort();
      return this.planStep();
    }
    // 팀 단계: 끝나지 않은 팀들이 동시에 자기 회차를 돈다. 모두 끝나야(READY·LIMIT) 합치기·전체 검증으로 넘어간다
    if (this.teamMode()) await this.runTeams();
    const lint = this.task.lint;
    for (;;) {
      this.checkAbort();
      let round = this.rounds.at(-1);
      if (!round) round = this.openRound(1);
      if (round.work == null) {
        // 팀 작업의 전체 검증 1회차는 구현 대신 팀 결과 합치기(충돌이 있으면 해결)
        if (round.n === 1 && this.teamMode()) await this.mergeStep(round);
        else await this.agentStep(round, round.n === 1 ? 'impl' : 'fix');
      }
      else if (round.check == null) await this.checkStep(round);
      else if (round.rev1 == null || round.rev2 == null) await this.reviewers(round);
      else if (round.med == null) await this.agentStep(round, 'med');
      else {
        // 고칠 것: 중재가 남긴 것, 없으면 검사 관문(팀 단계 제외 — 합친 뒤 전체 검증이 본다)
        const left = medLeft(this.result(round.med)) || (!this.team && !!checkGate(this.st, round));
        let lintLeft = 0;
        if (!left && lint) {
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
        if (round.n >= this.st.task.limits.maxRounds) {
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
    this.rounds.push(r);
    this.save();
    return r;
  }

  checkAbort() {
    this.checkShutdown();
    if (this.signal.aborted) throw new Stop('ABORTED');
  }

  /** 검증 둘을 병렬로 (빠진 것만). 하나가 막혀도 다른 하나는 끝까지 기다린다 */
  async reviewers(round) {
    const roles = ['rev1', 'rev2'].filter((r) => round[r] == null);
    const rs = await Promise.allSettled(roles.map((r) => this.agentStep(round, r)));
    const errs = rs.filter((r) => r.status === 'rejected').map((r) => r.reason);
    // Windows: 사라진 것을 확인하지 못한 호출이 있으면 그 막힘이 먼저 (POSIX는 지금 그대로)
    const reap = this.win ? errs.find((e) => e instanceof Stop && e.blocked?.code === 'reap') : null;
    if (errs.length) throw reap || errs.find((e) => e instanceof Stop && e.status === 'ABORTED') || errs[0];
  }

  context(round, role) {
    const { st } = this;
    const rounds = this.rounds;
    const ctx = { task: this.task, round: round.n, platform: this.platform };
    if (this.team) ctx.team = this.teamCtx();
    // 확정 목표: 구현·수정·검증·중재 지시문 맨 앞과 반환 검사의 기준 (없으면 지금과 같다)
    const goal = role === 'plan' ? null : goalOf(st);
    if (goal) ctx.goal = goal;
    // 승인된 계획: 구현·수정 지시문에 계획, 검증 지시문에 계획의 파일 목록
    // 구현·수정 지시문은 계획의 질문과 승인 때 받은 답(plan.answers)을 짝으로 넣는다
    if (st.plan?.approvedAt && ['impl', 'fix', 'rev1', 'rev2', 'resolve'].includes(role)) ctx.plan = { ...st.plan.result, answers: st.plan.answers ?? [] };
    if (role === 'resolve') ctx.merge = this.mergeCtx();
    if (role === 'fix') {
      const prev = rounds[round.n - 2];
      ctx.fixes = this.result(prev.med).fixes;
      if (!this.team) ctx.checkFail = checkGate(st, prev);
      ctx.lintNew = prev.lint != null ? this.result(prev.lint).new : [];
      if (ctx.lintNew.length) ctx.lintCommand = this.task.lint;
    }
    if (role === 'rev1' || role === 'rev2' || role === 'med') ctx.check = this.result(round.check);
    if (role === 'rev1' || role === 'rev2') {
      ctx.work = this.result(round.work);
      // 지난 회차 수정 항목: 검증이 항목마다 재확인(rechecks)을 낸다
      // 팀 작업의 전체 검증 1회차: 회차 한도에 닿은 팀의 남은 수정('팀:id')을 재확인한다
      ctx.prevFixes = round.n > 1 ? this.result(rounds[round.n - 2].med)?.fixes || [] : this.carried();
      // 합친 뒤 1회차: 합치기에서 뺀 산출물과 충돌마다의 해결 방법도 본다
      if (round.n === 1 && !this.team && st.merge) ctx.merge = { ...this.mergeCtx(), resolutions: ctx.work?.resolutions || [] };
      const cur = G.snapshot(this.ws);
      ctx.changed = G.changes(this.ws, st.base.startTree, cur).map((c) => `${c.status} ${c.path}`);
    }
    if (role === 'med') {
      ctx.reviews = { rev1: this.result(round.rev1), rev2: this.result(round.rev2) };
      if (round.n === 1 && !this.team) Object.assign(ctx, { carried: this.carried(), carriedFindings: carriedFindings(st) });
    }
    return ctx;
  }

  /** 팀 지시문의 팀 절: 이 팀이 맡은 것과 다른 팀이 맡은 조건(문장)·파일 */
  teamCtx() {
    const { st, team } = this;
    const text = new Map(st.task.conditions.map((c) => [c.id, c.text]));
    return {
      name: team.name,
      conditions: team.conditions,
      files: team.files,
      count: st.teams.length,
      others: st.teams.filter((t) => t !== team).map((t) => ({ name: t.name, conditions: t.conditions.map((id) => ({ id, text: text.get(id) ?? '' })), files: t.files })),
    };
  }

  /** 팀 단계에서 남은 수정 (D.carriedFixes). 팀 작업의 전체 검증 1회차(합친 결과)만 쓴다. 그 밖은 [] */
  carried() {
    return this.teamMode() ? carriedFixes(this.st) : [];
  }

  /** 합치기 기록 → 지시문용 { conflicts, dropped, teams:[{ …요약, ref(격리 사본에서 그 팀 결과를 읽을 수 있는 ref) }] } */
  mergeCtx() {
    const r = this.result(this.st.merge.call);
    return { conflicts: this.st.merge.conflicts, dropped: r?.dropped || [], teams: (r?.teams || []).map((t, i) => ({ ...t, ref: teamRef(i) })) };
  }

  /** 팀마다 합칠 결과: [{ name, tree }] (마지막 회차 tree, 바꾼 것이 없으면 시작 상태) */
  teamTrees() {
    const { st } = this;
    return st.teams.map((t) => ({ name: t.name, tree: t.rounds.filter((r) => r.tree).at(-1)?.tree || st.base.startTree }));
  }

  /** 에이전트 호출 하나 (형식 오류면 한 번 다시) */
  async agentStep(round, role) {
    const { st } = this;
    const cfg = st.task.roles[WORK(role) ? 'impl' : role];
    const base = this.context(round, role);
    const vctx = {
      task: this.task,
      ...(this.team ? { idPrefix: `${this.team.name}:` } : {}),
      round: round.n,
      reviewer: role === 'rev2' ? 2 : 1,
      // 팀 단계에서 넘어온 지적도 판정 대상이다. 재확인에서 고쳐졌다고 나온 것은 판정하지 않아도 된다(optional)
      findings: role === 'med' ? [...base.reviews.rev1.findings, ...base.reviews.rev2.findings, ...(base.carriedFindings || []).map((f) => ({ ...f, optional: f.recheck === 'fixed' }))] : [],
      ...(role === 'resolve' ? { conflicts: st.merge.conflicts.map((x) => x.path) } : {}),
      prevFixes: base.prevFixes || [],
      ...(base.goal ? { goal: base.goal } : {}),
    };
    let formatErrors = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      this.checkAbort();
      // 진행 요약 비용도 한도에 든다 (화면 합계와 같은 금액으로 판단)
      const spent = spentUsd(st);
      if (spent > st.task.limits.maxUsd) {
        throw blockErr('budget', `알려진 비용 합 $${Number(spent.toFixed(7))}가 한도 $${st.task.limits.maxUsd}를 넘음 (${role} 호출 전)`, { round: round.n, role });
      }
      const prompt = buildPrompt(role, { ...base, attempt, formatErrors });
      // 계획: 호출 전 비교 기준 (호출 뒤 비교해 바뀌었으면 그 호출을 실패로 본다. 앞선 계획이 남긴 변경이 있으면 호출하지 않고 BLOCKED)
      const preTree = role === 'plan' ? this.planBaseline() : null;
      const c = this.newCall(round.n, role, cfg.kind, cfg.model, attempt);
      fs.writeFileSync(this.file(c.n, 'prompt.txt'), prompt);
      // 진행 요약(roles.sum이 있을 때만): 본 호출이 도는 동안만. 끝나면 기다리지 않고 멈춘다
      const sum = this.startSummary(c, round, role);
      let r;
      try {
        r = await runAgent({
          kind: cfg.kind,
          role,
          model: cfg.model,
          effort: cfg.effort,
          cwd: this.ws,
          prompt,
          schema: schemaFor(role, vctx),
          files: { log: this.file(c.n, 'log'), schema: this.file(c.n, 'schema.json'), out: this.file(c.n, 'out.txt') },
          timeoutMs: this.timeoutMs,
          signal: this.signal,
          onSpawn: (pgid, start) => this.spawned(c, pgid, start),
          run: this.runner(c, this.ws),
          ...(this.win ? { ...this.procOpts(), onTrack: (ids) => this.trackedIds(c, ids), gitBash: this.gitBash, env: this.env, base: this.base } : {}),
        });
      } finally {
        sum?.stop();
      }
      Object.assign(c, { endedAt: now(), exit: r.exit, tokens: r.tokens, usd: r.usd, sessionId: r.sessionId });
      if (r.timedOut && r.reaped === false) c.error = `프로세스 그룹 ${c.pgid}가 사라진 것을 확인하지 못함`;
      fs.writeFileSync(this.file(c.n, 'json'), r.output !== undefined ? JSON.stringify(r.output, null, 2) : r.raw);
      // Windows: 사라짐 미확인·서버 종료를 반환 채택·계획 비교·시간 초과 판정보다 먼저
      this.settle(c, r, round, role);
      // 계획: 정상 종료·비정상 종료·시간 초과 모두 사본 변경을 먼저 본다(바뀌었으면 그 사유가 우선). 중단은 기준이 남아 다시 시도 때 잡힌다
      if (preTree && !r.aborted) this.planWrote(c, preTree, r);
      this.afterProcess(c, r, round, role);
      let v = r.output === undefined ? { ok: false, errors: [`반환을 JSON으로 해석할 수 없음: ${String(r.raw).slice(0, 300)}`] } : validateResult(role, r.output, vctx);
      // 충돌 해결: 반환이 맞아도 충돌 파일에 표식이 남았으면 형식 오류처럼 한 번 다시 부른다
      if (v.ok && role === 'resolve' && !v.value.blocked) {
        const left = G.conflictMarked(this.ws, { base: st.base.startTree, trees: this.teamTrees().map((t) => t.tree), paths: vctx.conflicts });
        if (left.length) v = { ok: false, errors: [`충돌 표식(<<<<<<< · ======= · >>>>>>>)이 남은 파일: ${left.join(', ')} — 표식을 모두 없애고 양쪽 의도를 살려 고친다`] };
      }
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

  /**
   * 진행 요약기를 붙인다 (roles.sum이 없으면 null — 요약 호출이 한 번도 없다). 준비 중 오류도 본 호출에 영향을 주지 않게 null.
   * 요약 호출 기록 파일은 대상 호출 번호 옆 <n>.sum<k>.*. Windows는 플랫폼 인수를 같이 넘긴다(자손 기록 onTrack은 넘기지 않는다: 요약은 사본을 쓰지 않는다)
   */
  startSummary(c, round, role) {
    const cfg = this.st.task.roles.sum;
    if (!cfg) return null;
    try {
      // Windows의 claude 요약은 Git Bash가 필요하다: 없으면 이 호출의 요약만 건너뛴다(본 호출은 그대로)
      let gitBash = this.gitBash;
      if (this.win && cfg.kind === 'claude' && !gitBash) {
        const g = findGitBash({ env: this.env });
        if (g?.error) {
          c.sumError = `요약 건너뜀: ${g.error}`;
          this.save();
          return null;
        }
        gitBash = g?.path ?? null;
      }
      return new Summarizer({
        st: this.st,
        c,
        role,
        round: round.n,
        cfg,
        logFile: this.file(c.n, 'log'),
        root: this.ws,
        files: (k) => ({ log: this.file(c.n, `sum${k}.log`), schema: this.file(c.n, `sum${k}.schema.json`), out: this.file(c.n, `sum${k}.out.txt`), prompt: this.file(c.n, `sum${k}.prompt.txt`) }),
        save: () => this.save(),
        addCost: (usd) => this.addSumCost(c, usd),
        signal: this.signal,
        agentOpts: this.win ? { ...this.procOpts(), gitBash, env: this.env, base: this.base } : {},
        timing: this.sumTiming || {},
        ...(this.sumRun ? { run: this.sumRun } : {}),
      }).start();
    } catch {
      return null;
    }
  }

  /**
   * 계획 호출 전 비교 기준 (상태 기록 st.planBase). 처음 계획 호출 전에 한 번 구해 두고, 계획이 채택될 때까지 다시 시도에서도 같은 기준을 쓴다
   * (앞선 계획이 남긴 변경을 새 기준에 흡수하지 않는다). 기준은 Git이 무시하는 파일도 담는다(planTree). 지금 사본이 기준과 다르면 호출하지 않고 BLOCKED(바뀐 파일).
   * 사본의 파일은 되돌리거나 지우지 않는다. 상태를 구할 수 없으면 BLOCKED
   */
  planBaseline() {
    const { st } = this;
    const block = (why) => blockErr('agent', why, { round: 0, role: 'plan' });
    let cur;
    try {
      cur = planTree(st.workspace);
    } catch (e) {
      throw block(`계획 호출 전에 격리 사본 상태를 확인할 수 없음: ${e.message}`);
    }
    if (st.planBase == null) {
      st.planBase = cur;
      this.save();
      return cur;
    }
    if (cur !== st.planBase) {
      throw block(`앞선 계획 호출이 바꾼 격리 사본이 그대로 남음${changeList(st.workspace, st.planBase, cur)} (계획은 읽기만 한다. 계획 전 상태로 되돌리기 전에는 다시 계획하지 않고 승인·구현으로 넘어가지 않음)`);
    }
    return st.planBase;
  }

  /**
   * 계획 호출 뒤 격리 사본이 호출 전(pre)과 다르면 그 호출을 실패로 보고 BLOCKED(에이전트 진행 불가, 사유에 바뀐 파일).
   * 프로세스가 비정상 종료·시간 초과로 끝났어도 같은 비교를 하고, 바뀌었으면 이 사유가 그 차단보다 우선한다(r: runAgent 결과).
   * 계획은 읽기만 한다(claude는 Read·Glob·Grep, codex는 read-only) — 이 확인은 그래도 바뀐 경우를 잡는다
   */
  planWrote(c, pre, r = {}) {
    let why = null;
    try {
      const cur = planTree(this.st.workspace);
      if (cur !== pre) why = `계획 호출이 격리 사본을 바꿈${changeList(this.st.workspace, pre, cur)} (계획은 읽기만 한다. 승인·구현으로 넘어가지 않음)`;
    } catch (e) {
      why = `계획 호출 뒤 격리 사본 상태를 확인할 수 없음: ${e.message}`;
    }
    if (!why) return;
    const end = r.timedOut ? ` · 호출은 ${this.st.task.limits.callTimeoutMin}분을 넘겨 끝남` : r.failed ? ` · 호출도 실패: ${r.failed}` : '';
    const note = r.note ? ` (${r.note})` : c.error ? ` (${c.error})` : '';
    why += end + note;
    Object.assign(c, { status: 'failed', error: why });
    this.save();
    throw blockErr('agent', why, { round: 0, role: 'plan' });
  }

  accept(round, role, c, value) {
    c.status = 'ok';
    c.result = value;
    if (role === 'plan') {
      this.st.plan = { call: c.n, result: value, suggestion: null, approvedAt: null, limits: null };
      delete this.st.planBase; // 채택한 계획 호출은 사본을 바꾸지 않았다(planWrote) — 비교 기준은 더 쓰지 않는다
      return;
    }
    round[slot(role)] = c.n;
    // 충돌 해결 뒤: 합친 경로 중 남은 파일·사라진 경로를 index에 다시 반영 (무시 규칙에 걸린 채택 파일도 스냅숏에 남게)
    if (role === 'resolve') G.stagePaths(this.ws, [...(this.result(this.st.merge.call)?.changedFiles || []), ...this.st.merge.conflicts.map((x) => x.path)]);
    if (WORK(role)) round.tree = G.snapshot(this.ws);
    if (role === 'med') this.endRound(round);
  }

  /**
   * 띄운 호출의 리더(그룹) 번호와 시작 시각. Windows는 runProcess가 띄운 직후 (pid, null), 목록에서 실제 생성 시각을 조회하면 (pid, 생성 시각)으로
   * 다시 부른다 — 조회한 생성 시각만 신원 비교에 쓴다(startFrom 'os'). ps는 부르지 않는다
   */
  spawned(c, pgid, start) {
    c.pgid = pgid;
    if (this.win) {
      c.leaderStart = Number.isFinite(start) ? start : null;
      if (c.leaderStart !== null) c.startFrom = 'os';
      else delete c.startFrom;
    } else c.leaderStart = start ?? leaderStart(pgid);
    this.save();
  }

  /**
   * Windows의 공통 판정 (프로세스가 끝난 직후, 결과 저장·채택·시간 초과 판정·다음 단계보다 먼저):
   * 1) 사라진 것을 확인하지 못했으면(reaped false) 호출에 unreaped 표시를 남기고(프로세스 번호·생성 시각은 그대로) BLOCKED(reap) —
   *    종료 코드 0·유효한 반환·시간 초과여도 쓰지 않는다. 2) 서버 종료 중이면 강제 종료든 자연 종료든 결과를 쓰지 않고 끊김(interrupted)으로 BLOCKED(재시작으로 끊김).
   * POSIX(서버 종료 처리 없음)는 아무것도 하지 않는다: 지금 그대로
   */
  settle(c, r, round, role) {
    const ending = this.stopping();
    if (!this.win && !ending) return;
    if (this.win && r.reaped === false) {
      const how = ending ? '서버 종료 중 끝냈지만 ' : r.aborted ? '중단했지만 ' : r.timedOut ? `${this.st.task.limits.callTimeoutMin}분을 넘겨 끝냈지만 ` : '';
      const reason = `${how}호출 ${c.n}(${role})의 프로세스 ${c.pgid}와 자손이 사라진 것을 확인하지 못함${r.note ? ` (${r.note})` : ''} — 결과를 쓰지 않고 다음 단계를 시작하지 않음. 다시 시도하면 먼저 다시 확인한다`;
      Object.assign(c, { status: ending ? 'interrupted' : r.aborted ? 'aborted' : r.timedOut ? 'timeout' : 'failed', unreaped: true, error: reason, result: null });
      this.save();
      throw blockErr('reap', reason, { round: round.n, role });
    }
    if (ending) {
      Object.assign(c, { status: 'interrupted', result: null, ...(r.note ? { error: r.note } : {}) });
      this.save();
      throw this.shutdownStop(c, round);
    }
  }

  /** 프로세스가 끝난 뒤 공통 판정: 중단·시간 초과·실패 */
  afterProcess(c, r, round, role) {
    // note: 함께 남길 덧붙임(린트 정리 실패 등). 호출 기록 error와 차단 사유에 붙인다
    const note = r.note ? ` (${r.note})` : '';
    if (r.aborted) {
      c.status = 'aborted';
      if (r.note) c.error = r.note;
      this.save();
      if (r.reaped === false) throw blockErr('reap', `중단했지만 호출 ${c.n}의 프로세스 그룹 ${c.pgid}가 사라진 것을 확인하지 못함${note}`, { round: c.round, role: c.role });
      throw new Stop('ABORTED');
    }
    if (r.timedOut) {
      c.status = 'timeout';
      if (r.note) c.error = r.note;
      this.save();
      throw blockErr('timeout', `${role} 호출 ${c.n}이 ${this.st.task.limits.callTimeoutMin}분을 넘음${note}`, { round: round.n, role });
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
    round.snapshot = conditionRound(this.view(), round.n);
  }

  /**
   * 셸 명령 하나를 호출로 기록하며 돌린다 (검사 명령과 같은 기록·시간 한도·중단). → { c, p, mark }
   * 린트는 띄우기 직전에 작업 트리에 있는 모든 경로(무시 여부와 무관, 메타데이터 서명 포함)를 표시(mark)로 구하고, 경로 목록을 정리 기준으로
   * 호출 기록 파일(<n>.clean.json)에 저장해 둔다. 끝나면(정상 종료·실행 오류·시간 초과·중단 모두) 그 호출이 새로 만든 무시 규칙에
   * 걸리지 않는 미추적 파일·링크와 비게 된 새 폴더(캐시·보고서)를 지운다. 실제로 지운 경로는 c.cleaned.
   * 엔진이 끊겨 여기까지 오지 못하면 recover가 저장한 기준으로 같은 정리를 한다. mark.inv는 호출 뒤 기존 항목 변경 검사(lintTouched)에 쓴다.
   */
  async shellCall(round, role, command, cwd, what) {
    let mark = null;
    if (LINT(role)) {
      try {
        mark = await G.callMark(cwd);
      } catch (e) {
        throw blockErr('lint', `${what} 전에 작업 트리 경로 목록을 구할 수 없음: ${e.message}`, { round: round.n, role });
      }
    }
    this.checkShutdown();
    const c = this.newCall(round.n, role, 'shell', null, 1);
    c.usd = 0;
    if (mark) {
      try {
        writeAtomic(this.file(c.n, 'clean.json'), JSON.stringify({ cwd, ...G.markToJson(mark) }));
        c.cleanBase = true;
        this.save();
      } catch (e) {
        Object.assign(c, { status: 'failed', endedAt: now(), error: `${what} 전에 정리 기준을 저장할 수 없음: ${e.message}` });
        this.save();
        throw blockErr('lint', c.error, { round: round.n, role });
      }
    }
    fs.writeFileSync(this.file(c.n, 'prompt.txt'), command);
    // 셸: POSIX /bin/sh -c, Windows cmd.exe /d /s /c (shellCommand)
    const sh = shellCommand(command, { platform: this.platform, env: this.env });
    const p = await this.runner(c, cwd)({
      bin: sh.bin,
      args: sh.args,
      cwd,
      logFile: this.file(c.n, 'log'),
      timeoutMs: this.timeoutMs,
      signal: this.signal,
      onSpawn: (pgid, start) => this.spawned(c, pgid, start),
      capture: LINT(role),
      ...(this.win ? { ...this.procOpts(), onTrack: (ids) => this.trackedIds(c, ids), windowsVerbatimArguments: sh.windowsVerbatimArguments } : {}),
    });
    Object.assign(c, { endedAt: now(), exit: p.code, ...(p.signal ? { signal: p.signal } : {}) });
    // 그룹이 사라진 것을 확인한 호출만 정리한다(아직 쓰는 중일 수 있는 것은 건드리지 않음)
    const cleanErr = !mark
      ? null
      : p.reaped === false
        ? (c.cleanError = `린트 호출 #${c.n}의 프로세스 그룹 ${c.pgid}가 사라진 것을 확인하지 못해 새로 만든 미추적 파일을 지우지 않음`)
        : await cleanLintCall(c, cwd, mark);
    // Windows: 사라짐 미확인·서버 종료가 결과 저장·실행 불가 판정보다 먼저
    this.settle(c, { aborted: p.aborted, reaped: p.reaped, timedOut: p.timedOut, note: cleanErr }, round, role);
    // 린트는 신호로 끝난 실행도 실행 불가로 본다(출력이 잘렸을 수 있어 판정에 쓰지 않는다). 시간 초과·중단은 afterProcess가 먼저 가린다
    // Windows는 cmd.exe가 표준 오류에 낸 "명령이 아님" 진단도 근거로 (종료 코드 1이어도)
    const cant = p.interrupted
      ? p.interrupted
      : p.spawnError
      ? `${what}을 띄울 수 없음: ${p.spawnError}`
      : cantRun(p.code, this.platform, { command, stderr: p.stderrRaw })
        ? `${what}을 실행할 수 없음 (exit ${p.code}): ${p.tail.slice(-500)}`
        : LINT(role) && p.signal
          ? `${what}이 신호 ${p.signal}로 끝남: ${p.tail.slice(-500)}`
          : cleanErr;
    const note = cleanErr && cant !== cleanErr ? cleanErr : null;
    this.afterProcess(c, { aborted: p.aborted, reaped: p.reaped, timedOut: p.timedOut, failed: cant && note ? `${cant} (${note})` : cant, note }, round, role);
    c.status = 'ok';
    return { c, p, mark };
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

  /**
   * 격리 사본의 작업 트리가 회차의 가져오기 대상 트리(round.tree)와 같은지.
   * → null(같음) | { files: '바뀐 경로 목록 글' } | { error }(확인할 수 없음)
   */
  treeDrift(round) {
    try {
      const cur = G.snapshot(this.ws);
      if (cur === round.tree) return null;
      return { files: changeList(this.ws, round.tree, cur) };
    } catch (e) {
      return { error: e.message };
    }
  }

  /** 린트 호출 전 확인의 사유: 린트 탓이 아니라 그 전에 이미 회차 결과와 달라진 것 (같은 회차의 앞선 린트 호출이 있으면 그것을 적는다) */
  driftBefore(round, d) {
    if (d.error) return `린트 전에 격리 사본 상태를 확인할 수 없음: ${d.error}`;
    const prev = this.st.calls.filter((x) => x.round === round.n && x.role === 'lint').at(-1);
    const why = prev
      ? `같은 회차의 앞선 린트 호출 #${prev.n}(${prev.status}) 뒤에 남은 변경일 수 있음`
      : '린트 탓이 아님: 회차 결과를 정한 뒤(검사 뒤) 검증·중재 에이전트 등이 남긴 변경';
    return `린트 전에 격리 사본이 ${round.n}회차 결과와 다름${d.files} (${why}). 린트는 돌리지 않았고 가져오기 대상은 그대로`;
  }

  /** 린트 호출 뒤 확인의 사유: 새로 만든 미추적 파일은 이미 지웠으므로, 남은 차이는 린트가 호출 전부터 있던 파일을 바꾸거나 지운 것 */
  driftAfter(round, d) {
    if (d.error) return `린트 뒤 격리 사본 상태를 확인할 수 없음: ${d.error}`;
    return `린트 명령이 호출 전부터 있던 파일을 바꾸거나 지움${d.files} (격리 사본이 ${round.n}회차 결과와 다름. 린트가 새로 만든 미추적 파일·폴더는 앱이 지우지만, 기존 파일은 바꾸지 않아야 함. 가져오기 대상은 그대로)`;
  }

  /**
   * 린트 관문: 시작 상태 사본(작업당 한 번)과 격리 사본에서 같은 린트 명령을 돌려 새 위반을 가린다. 종료 코드는 판정에 쓰지 않는다.
   * 호출이 새로 만든 미추적 파일·폴더는 shellCall이 호출 끝에 지운다.
   * 결과 쪽 실행 전에 격리 사본이 회차의 가져오기 대상 트리와 같아야 하고(다르면 BLOCKED: 린트 전에 이미 다름),
   * 실행 뒤에도 같아야 한다(다르면 BLOCKED: 린트가 기존 파일을 바꿈). 어느 쪽도 대상 트리는 바꾸지 않는다.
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
        let pre;
        try {
          G.checkoutCopy(st.workspace, dir, 'refs/logpose/start', st.base.commit);
          roots = rootsOf(dir);
          pre = G.snapshot(dir);
        } catch (e) {
          throw block(`시작 상태 사본을 만들 수 없음: ${e.message}`, 'lintStart');
        }
        const { c, p, mark } = await this.shellCall(round, 'lintStart', cmd, dir, '린트 명령(시작 상태)');
        // 기존 파일 검사: 호출 직전에 있던 항목(무시 대상 포함)이 그대로이고, (새 미추적 항목을 지운) 호출 뒤 트리가 호출 직전 트리와 같아야 기준선으로 쓴다
        let changed = null;
        try {
          const files = await lintTouched(dir, mark.inv, pre);
          if (files) {
            changed = `린트 명령(시작 상태)이 호출 전부터 있던 파일을 바꾸거나 지움${files} (시작 상태 사본에서. 린트가 새로 만든 미추적 파일·폴더는 앱이 지우지만, 기존 파일은 바꾸지 않아야 함. 기준선은 저장하지 않았고 결과 쪽 린트는 돌리지 않음)`;
          }
        } catch (e) {
          changed = `린트(시작 상태) 뒤 시작 상태 사본 상태를 확인할 수 없음: ${e.message}`;
        }
        if (changed) {
          Object.assign(c, { status: 'failed', error: changed });
          this.save();
          throw block(changed, 'lintStart');
        }
        const lines = violationLines(p.stdoutAll, p.stderrAll);
        c.result = { exit: p.code, total: lines.length, tail: p.tail.slice(-2000) };
        fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify({ ...c.result, roots, lines, cleaned: c.cleaned ?? [] }, null, 2));
        st.lintStart = c.n;
        start = { lines, roots };
        this.save();
      } finally {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (e) {
          // Windows: 사라진 것을 확인하지 못한 프로세스가 파일을 쥐고 있으면 지우지 못한다 — 앞선 막힘(reap)을 가리지 않게
          if (!this.win) throw e;
        }
      }
    }
    const before = this.treeDrift(round);
    if (before) throw block(this.driftBefore(round, before));
    const roots = rootsOf(st.workspace);
    const { c, p, mark } = await this.shellCall(round, 'lint', cmd, st.workspace, '린트 명령');
    // 호출 전 격리 사본 = round.tree (위에서 확인). 기존 항목(무시 대상 포함) 변경과 트리 차이를 함께 본다
    let after = null;
    try {
      const files = await lintTouched(st.workspace, mark.inv, round.tree);
      if (files) after = { files };
    } catch (e) {
      after = { error: e.message };
    }
    if (after) {
      const reason = this.driftAfter(round, after);
      Object.assign(c, { status: 'failed', error: reason });
      this.save();
      throw block(reason);
    }
    const lines = violationLines(p.stdoutAll, p.stderrAll);
    const { fresh, existing } = compareLint(start.lines, lines, { startRoots: start.roots, resultRoots: roots });
    c.result = { exit: p.code, total: lines.length, new: fresh, existing: existing.length, startCall: st.lintStart };
    fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify({ ...c.result, roots, existingLines: existing, cleaned: c.cleaned ?? [], tail: p.tail.slice(-2000) }, null, 2));
    round.lint = c.n;
    this.save();
  }

  async checkStep(round) {
    const { st } = this;
    const t0 = Date.now();
    const { c, p } = await this.shellCall(round, 'check', st.task.check, this.ws, '검사 명령');
    c.result = { exit: p.code, pass: p.code === 0, tail: p.tail.slice(-2000) };
    fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify(c.result, null, 2));
    round.check = c.n;
    // 검증은 검사 뒤의 격리 사본을 본다: 가져오기 대상 회차 트리도 그 상태로
    round.tree = G.snapshot(this.ws);
    // 팀: 이번 검사가 쓴 새 파일(무시 규칙 밖)을 적어 둔다. 합칠 때 팀마다 다른 검사 산출물을 가려내는 증거(checkOutput)
    if (this.team) {
      const wrote = G.changes(this.ws, st.base.startTree, round.tree).filter((x) => x.status === 'A' && G.writtenSince(this.ws, x.path, t0)).map((x) => x.path);
      this.team.checkWrote = [...new Set([...(this.team.checkWrote || []), ...wrote])];
    }
    this.save();
  }

  // ───────────── 팀 ─────────────

  /**
   * 팀 단계: 끝나지 않은 팀(outcome 없음)마다 팀 Runner를 만들어 같은 회차 루프를 동시에 돌린다(한 팀이 막혀도 다른 팀은 끝까지).
   * 팀 사본은 처음 돌 때 시작 상태(refs/logpose/start)에서 만든다. 끝난 팀은 다시 돌지 않는다(다시 시도는 막힌 팀만 그 회차 칸부터).
   * 중단이면 ABORTED, 막힌 팀이 있으면 모두 끝난 뒤 BLOCKED(막힌 팀의 사유가 모두 같은 종류면 그 종류, 아니면 team) — blocked.teams에 팀별 사유
   */
  async runTeams() {
    const { st } = this;
    const todo = st.teams.filter((t) => t.outcome !== 'READY' && t.outcome !== 'LIMIT');
    if (!todo.length) return;
    for (const t of todo) {
      t.blocked = null;
      if (!t.rounds.length || !fs.existsSync(t.workspace)) {
        try {
          G.checkoutCopy(st.workspace, t.workspace, 'refs/logpose/start', st.base.commit);
        } catch (e) {
          throw blockErr('error', `팀 ${t.name}의 사본을 만들 수 없음: ${e.message}`, { round: null, role: null });
        }
      }
    }
    this.save();
    this.teamRunners = todo.map((t) => {
      const R = new Runner(this.dir, st, this.signal, this.opts, { team: t });
      R.gitBash = this.gitBash;
      return R;
    });
    // 팀이 끝나는 대로 결과를 기록한다(다른 팀이 도는 동안에도 화면에 그 팀이 끝났다고 보이게)
    const rs = await Promise.allSettled(
      this.teamRunners.map((R) =>
        R.loop().then(
          (v) => {
            R.team.outcome = v;
            this.save();
            return v;
          },
          (e) => {
            if (!(e instanceof Stop && e.status === 'ABORTED')) {
              R.team.blocked = teamBlocked(e);
              this.save();
            }
            throw e;
          },
        ),
      ),
    );
    let aborted = false;
    rs.forEach((r, i) => {
      const t = todo[i];
      if (r.status === 'fulfilled') {
        t.outcome = r.value;
        t.blocked = null;
        return;
      }
      const e = r.reason;
      if (e instanceof Stop && e.status === 'ABORTED') aborted = true;
      else t.blocked = teamBlocked(e);
    });
    this.save();
    // 프로세스가 사라진 것을 확인하지 못한 팀(reap)이 있으면 중단(ABORTED)보다 먼저: 사본을 쓰는 프로세스가 남았을 수 있어 막힘으로 둔다
    const reaps = st.teams.filter((t) => t.blocked?.code === 'reap');
    if (aborted && !reaps.length) throw new Stop('ABORTED');
    const bad = aborted ? reaps : st.teams.filter((t) => t.blocked);
    if (!bad.length) return;
    const codes = new Set(bad.map((t) => t.blocked.code));
    const code = codes.size === 1 ? [...codes][0] : 'team';
    const done = st.teams.filter((t) => t.outcome).map((t) => t.name);
    const head = aborted ? `중단했지만 팀 ${bad.map((t) => t.name).join(', ')}의 프로세스 정리를 확인하지 못함` : `팀 ${bad.map((t) => t.name).join(', ')} 막힘`;
    const reason = `${head} — ${bad.map((t) => `${t.name}: [${t.blocked.label}] ${t.blocked.reason}`).join(' / ')}${done.length ? ` (끝난 팀 ${done.join(', ')}은 다시 돌지 않음)` : ''}. 다시 시도하면 막힌 팀만 막힌 단계부터 이어 간다`;
    throw blockErr(code, reason, { round: null, role: null, teams: bad.map((t) => ({ name: t.name, code: t.blocked.code, label: t.blocked.label, reason: t.blocked.reason, round: t.blocked.round ?? null, role: t.blocked.role ?? null })) });
  }

  /**
   * 검사 산출물로 볼 경로인가: 어느 팀의 사본에서든 검사 명령이 직접 썼고(checkWrote), 승인된 계획의 파일에도 어느 팀의 구현·수정 반환(changedFiles·tests)에도 없는 경로.
   * 적은 글이 폴더면 그 아래도, 설명이 붙은 글이면 그 안에 든 경로도 적은 것으로 본다(잘못 빼지 않는 쪽으로)
   */
  checkOutput() {
    const { st } = this;
    const wrote = new Set(st.teams.flatMap((t) => t.checkWrote || []));
    const works = st.calls.filter((c) => c.team && c.status === 'ok' && WORK(c.role)).map((c) => c.result);
    const said = [...(st.plan?.result?.files || []).map((f) => f.path), ...works.flatMap((w) => [...w.changedFiles, ...w.tests.map((t) => t.file)])]
      .map((x) => String(x).trim().replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter(Boolean);
    return (rel) => wrote.has(rel) && !said.some((x) => x.includes(rel) || rel.startsWith(`${x.replace(/\/+$/, '')}/`));
  }

  /**
   * 합치기(전체 검증 1회차의 work 칸): 팀마다 마지막 회차 tree를 격리 사본으로 가져와 시작 상태 기준 파일 단위 3원 병합으로 격리 사본에 쓴다.
   * 합치기 기록은 앱 호출(role merge, kind app)로 남긴다(결과: 팀별 요약·바뀐 파일·충돌). 충돌이 있으면 구현 설정으로 resolve를 불러
   * 양쪽 의도를 살려 해결하게 하고(그 호출이 work 칸), 없으면 합치기 호출이 work 칸. 그 뒤는 지금 회차 루프 그대로
   */
  async mergeStep(round) {
    const { st } = this;
    if (!st.merge) {
      this.checkAbort();
      const c = this.newCall(round.n, 'merge', 'app', null, 1);
      c.usd = 0;
      try {
        const trees = this.teamTrees();
        st.teams.forEach((t, i) => {
          if (trees[i].tree === st.base.startTree) return;
          G.updateRef(t.workspace, 'refs/logpose/team', G.commitTree(t.workspace, trees[i].tree, [], `logpose 팀 ${t.name}`));
          G.fetchBranch(st.workspace, t.workspace, '+refs/logpose/team', teamRef(i));
        });
        const m = G.mergeTrees(st.workspace, st.base.startTree, trees.filter((x) => x.tree !== st.base.startTree), { byproduct: this.checkOutput() });
        // 채택된 경로를 격리 사본의 index에 올린다: 한 팀이 만든 파일을 다른 팀이 무시 규칙에 넣어도 스냅숏(저장 트리·가져오기)에 남게
        G.stagePaths(st.workspace, [...m.files.map((x) => x.path), ...m.gone]);
        const teams = st.teams.map((t, i) => {
          const last = t.rounds.filter((r) => r.work != null).map((r) => this.result(r.work)).filter(Boolean);
          return {
            name: t.name,
            conditions: t.conditions,
            outcome: t.outcome,
            summary: last.map((w) => w.summary).filter(Boolean).join(' / '),
            files: trees[i].tree === st.base.startTree ? [] : G.changes(st.workspace, st.base.startTree, trees[i].tree).map((x) => `${x.status} ${x.path}`),
          };
        });
        const summary = `팀 ${st.teams.length}개(${st.teams.map((t) => `${t.name} ${t.outcome === 'READY' ? '통합 준비됨' : '한도 도달'}`).join(', ')})의 변경 ${m.files.length}파일을 합침${m.conflicts.length ? ` · 충돌 ${m.conflicts.length}파일(${m.conflicts.map((x) => x.path).join(', ')})` : ' · 충돌 없음'}${m.dropped.length ? ` · 검사 명령이 만든 새 파일 ${m.dropped.length}개는 팀마다 내용이 달라 뺌(${m.dropped.join(', ')})` : ''}`;
        Object.assign(c, {
          status: 'ok',
          endedAt: now(),
          exit: 0,
          result: { brief: m.conflicts.length ? `팀 결과 합침 · 충돌 ${m.conflicts.length}파일` : '팀 결과 합침 · 충돌 없음', summary, changedFiles: m.files.map((x) => x.path), tests: [], outOfScope: [], blocked: false, blockedReason: '', conflicts: m.conflicts, dropped: m.dropped, teams },
        });
        fs.writeFileSync(this.file(c.n, 'json'), JSON.stringify(c.result, null, 2));
        st.merge = { call: c.n, conflicts: m.conflicts, at: now() };
        this.save();
      } catch (e) {
        Object.assign(c, { status: 'failed', endedAt: now(), error: `팀 결과를 합칠 수 없음: ${e.message}` });
        this.save();
        throw blockErr('error', c.error, { round: round.n, role: 'merge' });
      }
    }
    if (st.merge.conflicts.length) {
      await this.agentStep(round, 'resolve');
      return;
    }
    round.work = st.merge.call;
    round.tree = G.snapshot(this.ws);
    this.save();
  }
}

/** 원자 저장 (끊겨도 반쯤 쓴 파일이 남지 않게) */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * 린트 호출 c의 정리: 정리 기준(mark)으로 호출이 새로 만든 무시 규칙 밖 미추적 파일·링크와 비게 된 새 폴더를 cwd에서 지운다.
 * 실제로 지운 경로는 c.cleaned. → 실패 사유(c.cleanError에도 남김) | null
 */
async function cleanLintCall(c, cwd, mark) {
  try {
    c.cleaned = await G.removeNewUntracked(cwd, mark);
    return null;
  } catch (e) {
    c.cleanError = `린트 호출 #${c.n}이 새로 만든 미추적 파일을 지울 수 없음: ${e.message}`;
    return c.cleanError;
  }
}

/**
 * 재시작 복구 때 끊긴 린트 호출의 정리. 저장한 정리 기준이 없는(과거) 호출은 추정으로 지우지 않는다.
 * 그 호출의 프로세스 그룹이 사라졌다고 확인한 뒤에만, 역할에 맞는 사본(lint: 격리 사본, lintStart: 시작 상태 사본)에 같은 정리를 한다.
 * → 실패 사유 | null
 */
async function recoverLintClean(dir, st, c, { platform = process.platform, popt = {} } = {}) {
  if (!c.cleanBase) return null;
  if (!(await groupGone(c.pgid, callStart(c, platform), callProcOpts(c, popt)))) {
    c.cleanError = `린트 호출 #${c.n}의 프로세스 그룹 ${c.pgid}가 사라진 것을 확인하지 못해 새로 만든 미추적 파일을 지우지 않음`;
    return c.cleanError;
  }
  const cwd = c.role === 'lint' ? st.workspace : S.lintStartDir(dir, st.id);
  if (!fs.existsSync(cwd)) {
    c.cleaned = [];
    return null;
  }
  let mark;
  try {
    const j = JSON.parse(fs.readFileSync(S.callPath(dir, st.id, c.n, 'clean.json'), 'utf8'));
    // 전체 경로 목록이 없는 이전 형식(미추적 파일·폴더만)은 무시된 기존 파일을 몰라 지우면 안 된다
    if (j && !Object.hasOwn(j, 'paths')) {
      c.cleanError = `린트 호출 #${c.n}의 정리 기준이 전체 경로 목록이 없는 이전 형식이라 새로 만든 미추적 파일을 지우지 않음`;
      return c.cleanError;
    }
    mark = G.markFromJson(j);
  } catch (e) {
    c.cleanError = `린트 호출 #${c.n}의 정리 기준을 읽을 수 없어 새로 만든 미추적 파일을 지우지 않음: ${e.message}`;
    return c.cleanError;
  }
  return cleanLintCall(c, cwd, mark);
}

/** 바뀐 경로 글 (`: M a, D b 외 n개`, 없으면 '') */
function listText(all) {
  const more = all.length > 20 ? ` 외 ${all.length - 20}개` : '';
  return all.length ? `: ${all.slice(0, 20).join(', ')}${more}` : '';
}

/**
 * 계획 호출 전후 비교용 사본 tree: Git 스냅숏(추적·무시되지 않는 미추적)에 Git이 무시하는 사본 안 미추적 파일까지 경로와 내용으로 넣는다.
 * 그래서 두 tree의 차이(changeList)에 무시된 파일의 생성(A)·수정(M)·삭제(D)도 같은 목록으로 들어간다
 */
const planTree = (ws) => G.snapshot(ws, { withIgnored: true });

/** 두 tree 사이 바뀐 경로 글 */
function changeList(root, a, b) {
  return listText(G.changes(root, a, b).map((x) => `${x.status} ${x.path}`));
}

/**
 * 린트 호출(새 미추적 항목 정리 뒤)이 남긴 변경 → 바뀐 경로 글 | ''.
 * - 호출 전에 있던 항목(inv: 무시 대상·미추적 포함)의 종류·크기·수정 시각·권한·링크 대상이 바뀌었거나 없어졌으면 그 경로(M·D).
 * - 호출 전 트리(preTree)와 지금 트리의 차이 중 기존 항목이 아닌 것(지우지 못한 새 항목 등).
 *   내용이 그대로인 기존 항목이 무시 여부만 달라져 트리에 들어가거나 빠진 것은 변경으로 보지 않는다.
 */
async function lintTouched(root, inv, preTree) {
  const out = new Map((await G.inventoryChanges(root, inv)).map((x) => [x.key, `${x.status} ${x.path}`]));
  const post = G.snapshot(root);
  if (post !== preTree) {
    for (const x of G.changes(root, preTree, post)) if (!inv.has(x.path) && !out.has(x.path)) out.set(x.path, `${x.status} ${x.path}`);
  }
  return listText([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v));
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

/**
 * 한도 제안용 지난 작업 기록: 데이터 폴더의 다른 작업들의 호출(역할·종류·모델·비용·시각·회차).
 * 읽을 수 없는 상태 파일은 세어 broken으로. → { tasks: [{ id, calls }], broken }
 */
export function limitHistory(dir, exceptId) {
  const tasks = [];
  let broken = 0;
  for (const id of S.list(dir)) {
    if (id === exceptId) continue;
    let st;
    try {
      st = S.load(dir, id);
    } catch {
      broken++;
      continue;
    }
    if (!st || !Array.isArray(st.calls)) {
      if (st) broken++;
      continue;
    }
    // 객체가 아닌 항목(null 등)은 그대로 넘긴다: suggestLimits가 깨진 항목으로 세어 뺀다
    const pick = (c) => (c && typeof c === 'object' && !Array.isArray(c) ? { role: c.role, kind: c.kind, model: c.model, usd: c.usd, startedAt: c.startedAt, endedAt: c.endedAt, round: c.round, status: c.status, ...(c.team ? { team: c.team } : {}) } : c);
    tasks.push({ id, calls: st.calls.map(pick) });
  }
  return { tasks, broken };
}

/** 사용자 입력 오류 (없는 작업, 그 상태에서 할 수 없는 명령) */
export class UserError extends Error {}

function mustLoad(dir, id) {
  const st = S.load(dir, id);
  if (!st) throw new UserError(`작업 없음: ${id}`);
  return st;
}

/**
 * 서버 수명: 서버 종료가 시작되면(beginShutdown) stopping이 켜지고, 돌던 Runner마다 중단 신호를 보낸다.
 * Runner는 새 호출을 시작하지 않고, 진행 중 호출을 끝낸 뒤 결과를 쓰지 않고 멈춘다(BLOCKED 재시작으로 끊김 | 사라짐 미확인이면 reap)
 */
export function lifecycle() {
  return { stopping: false, runners: new Set(), live: new Map() };
}

/** 서버 종료 시작 (동기: 첫 대기 전에 새 호출을 막고 돌던 Runner에 알린다) */
export function beginShutdown(life) {
  life.stopping = true;
  for (const ctl of life.runners) ctl.abort();
}

/**
 * 작업을 끝(READY·LIMIT·BLOCKED·ABORTED)까지 돌린다. 중단 요청 파일을 200ms마다 본다. → 최종 상태.
 * platform·env·ops: 시험용 플랫폼 분기, life: 서버 수명(lifecycle), base: 상대 실행 파일 경로의 기준 폴더(기본 서버 작업 폴더)
 */
export async function runTask(id, { dataDir, platform, env, ops, life, base, sumTiming, sumRun, panes } = {}) {
  const dir = S.dataDir(dataDir);
  const st = mustLoad(dir, id);
  const ctl = new AbortController();
  const abortFile = S.abortPath(dir, id);
  fs.rmSync(abortFile, { force: true });
  Object.assign(st, { status: 'RUNNING', blocked: null, runner: { pid: process.pid, startedAt: now() } });
  S.save(dir, st);
  const poll = setInterval(() => fs.existsSync(abortFile) && ctl.abort(), 200);
  const R = new Runner(dir, st, ctl.signal, { platform, env, ops, life, base, sumTiming, sumRun, panes });
  life?.runners.add(ctl);
  life?.live?.set(id, R); // 서버 종료 정리가 이 Runner의 상태 기록에 새로 확인한 신원을 더해 저장한다(덮어쓰지 않게)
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
  life?.runners.delete(ctl);
  if (life?.live?.get(id) === R) life.live.delete(id);
  clearInterval(poll);
  fs.rmSync(abortFile, { force: true });
  st.runner = null;
  S.save(dir, st);
  R.finished = true; // 이 뒤 늦게 온 요약 비용은 저장된 최신 상태에 병합한다
  for (const T of R.teamRunners) T.finished = true;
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
  const from = st.status; // 가져오기 전 상태(READY | LIMIT): 가져온 뒤에도 상태 상자·남은 것을 이 기준으로 쓴다
  if (mode === 'patch') {
    const diff = G.stateDiff(origin, base.origin, G.state(origin, { exclude: st.exclude }));
    if (diff.length) throw new ImportError(`원본이 작업 시작 때와 달라 patch를 적용하지 않음 (원본은 그대로): ${diff.join('; ')}`);
    const patch = G.diffPatch(ws, base.startTree, final);
    const chk = G.applyPatch(origin, patch, { check: true });
    if (!chk.ok) throw new ImportError(`패치가 원본에 맞지 않음 (원본은 그대로): ${chk.error}`);
    const r = G.applyPatch(origin, patch);
    if (!r.ok) throw new ImportError(`패치 적용 실패: ${r.error}`);
    st.imported = { mode, from, at: now(), files: G.changes(ws, base.startTree, final).map((c) => `${c.status} ${c.path}`) };
  } else {
    const name = `logpose/${id}`;
    if (G.refSha(origin, `refs/heads/${name}`)) throw new ImportError(`원본에 ${name} 브랜치가 이미 있음`);
    let parent = base.commit;
    if (base.startTree !== base.baseTree) parent = G.commitTree(ws, base.startTree, [parent], `logpose ${id} 시작 상태`);
    if (final !== base.startTree) parent = G.commitTree(ws, final, [parent], `logpose ${id}: ${st.title}`);
    G.updateRef(ws, 'refs/logpose/import', parent);
    G.fetchBranch(origin, ws, 'refs/logpose/import', `refs/heads/${name}`);
    st.imported = { mode, from, at: now(), branch: name, commit: parent };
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
 * 사라진 것을 확인하지 못한 호출(unreaped)이 있으면 ABORTED로 바꾸기 전에 다시 확인한다(confirmUnreaped, 다시 시도와 같은 판정):
 * 확인하지 못하면 표시와 BLOCKED(reap)을 그대로 두고 UserError(사본을 정리할 수 없게 둔다). 이전에 표시가 남은 채 ABORTED가 된 작업도 다시 요청하면 확인한다.
 * → 최종 상태. 그 밖의 상태는 UserError. platform·ops: 시험용 플랫폼 분기
 */
export async function abortTask(id, { dataDir, waitMs = 60_000, platform = process.platform, ops } = {}) {
  const dir = S.dataDir(dataDir);
  await recover({ dataDir: dir, platform, ops });
  const st = mustLoad(dir, id);
  const stuck = st.calls.some((c) => c.unreaped);
  if (st.status === 'BLOCKED' || st.status === 'PLANNED' || (st.status === 'ABORTED' && stuck)) {
    if (stuck) {
      const bad = await confirmUnreaped(st, { platform, ops, save: () => S.save(dir, st) });
      if (bad) {
        if (st.status === 'BLOCKED') st.blocked = { code: 'reap', label: BLOCK_LABELS.reap, reason: bad.reason, round: bad.call.round ?? null, role: bad.call.role ?? null };
        S.save(dir, st);
        throw new UserError(`${id}: 중단할 수 없음 — ${bad.reason}`);
      }
    }
    st.status = 'ABORTED';
    S.save(dir, st);
    return st;
  }
  if (st.status !== 'RUNNING') throw new UserError(`${id}는 ${st.status} 상태라 중단할 수 없음 (RUNNING·PLANNED·BLOCKED만)`);
  requestAbort(id, { dataDir: dir });
  const end = Date.now() + waitMs;
  for (;;) {
    const cur = S.load(dir, id);
    if (cur.status !== 'RUNNING') return cur;
    if (Date.now() > end) throw new Error(`${id}: ${waitMs / 1000}초 안에 중단되지 않음`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** 승인 본문 오류 (고정 한도 변경, 잘못된 값) */
export class ApproveError extends Error {}

/**
 * 계획 승인: PLANNED 작업의 확정 한도(본문 limits: 적지 않은 항목은 제안값, 고정 항목은 바꿀 수 없음)와
 * 확정 목표(본문 goal: 적으면 그 글, 생략하면 계획의 goal. null은 오류), 계획 질문의 답(본문 answers: 질문과 같은 순서·같은 길이의 문자열 배열,
 * 빈 문자열은 답 없음. 생략하면 모두 답 없음)을 상태 기록(plan.approvedAt·plan.limits·plan.goal·plan.direction·plan.notGoals·plan.answers,
 * task.limits)에 남기고 RUNNING으로 둔다. 실행(1회차 구현)은 runTask.
 * PLANNED가 아니면 UserError, 한도·목표·답 오류는 ApproveError(상태는 그대로). → 상태
 */
export function approveTask(id, { limits, goal, answers, teams } = {}, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  const st = mustLoad(dir, id);
  if (st.status !== 'PLANNED') throw new UserError(`${id}는 ${st.status} 상태라 승인할 수 없음 (PLANNED만)`);
  if (goal !== undefined && typeof goal !== 'string') throw new ApproveError(`goal은 문자열이어야 함 (${JSON.stringify(goal)}) — 계획의 목표를 쓰려면 goal을 빼고 보낸다`);
  if (typeof goal === 'string' && !goal.trim()) throw new ApproveError('goal이 비어 있음 (계획의 목표를 쓰려면 goal을 빼고 보낸다)');
  const pr = st.plan?.result || {};
  const questions = Array.isArray(pr.questions) ? pr.questions : [];
  if (teams !== undefined && teams !== 'plan' && teams !== 'one') throw new ApproveError(`teams는 'plan'(계획대로 팀을 나눔) | 'one'(한 팀으로) (${JSON.stringify(teams)})`);
  // 계획이 둘 이상의 팀으로 나눴을 때만 고른다. 이전 기록·한 팀 계획은 지금과 같다
  const split = Array.isArray(pr.teams) && pr.teams.length > 1;
  const oneTeam = split && teams === 'one';
  if (answers !== undefined) {
    if (!Array.isArray(answers) || answers.some((a) => typeof a !== 'string')) throw new ApproveError(`answers는 문자열 배열이어야 함 (빈 문자열은 답 없음) (${String(JSON.stringify(answers)).slice(0, 200)})`);
    if (answers.length !== questions.length) throw new ApproveError(`answers는 계획의 질문 수(${questions.length})와 같은 길이여야 함 (받은 ${answers.length}개) — 답 없는 질문은 빈 문자열`);
  }
  // 계획에 목표가 없는 이전 기록은 본문 goal이 없으면 목표 없이 승인(지금과 같다)
  const finalGoal = typeof goal === 'string' ? goal.trim() : typeof pr.goal === 'string' && pr.goal.trim() ? pr.goal : null;
  // 이미 쓴 비용(계획 호출): 확정 비용 한도가 첫 구현 호출의 비용 검사를 통과해야 한다
  const spent = spentUsd(st);
  // 한 팀으로 돌리면 한 팀 제안(팀 수를 반영하지 않은 비용)을 쓴다
  const r = approveLimits(st.task, oneTeam ? (st.plan?.suggestionOne ?? st.plan?.suggestion) : st.plan?.suggestion, limits, { spent });
  if (!r.ok) throw new ApproveError(r.error);
  st.task.limits = r.limits;
  if (split) {
    st.plan.teams = oneTeam ? 'one' : 'plan';
    if (!oneTeam) {
      st.teams = pr.teams.map((t, i) => ({ name: t.name, conditions: t.conditions, files: t.files, why: t.why, workspace: S.teamDir(dir, id, i + 1), rounds: [], outcome: null, blocked: null }));
    }
  }
  Object.assign(st.plan, {
    approvedAt: now(),
    limits: r.limits,
    goal: finalGoal,
    direction: finalGoal && Array.isArray(pr.direction) ? pr.direction : [],
    notGoals: finalGoal && Array.isArray(pr.notGoals) ? pr.notGoals : [],
    answers: answers !== undefined ? answers.map((a) => a.trim()) : questions.map(() => ''),
  });
  // 만든 프로세스가 이어서 실행한다 (그 사이 recover가 끊김으로 보지 않게)
  Object.assign(st, { status: 'RUNNING', blocked: null, runner: { pid: process.pid, startedAt: now() } });
  S.save(dir, st);
  return st;
}

/** 다시 시도에서 올릴 수 있는 한도 (회차 한도는 여기서 바꾸지 않는다) */
export const RAISE_KEYS = ['maxUsd', 'callTimeoutMin'];

/**
 * BLOCKED 작업의 한도 올리기 (다시 시도 전에). limits: { maxUsd?, callTimeoutMin? } — 값마다 지금 값보다 커야 하고,
 * 비용 한도는 이미 쓴 알려진 비용 이상이어야 한다(아니면 첫 호출 전에 다시 막힌다). 작업 파일에 고정한 한도도 올릴 수 있다(사용자가 그때 정한 값).
 * 바꾼 값은 task.limits에, 바꾼 기록은 st.limitChanges에 { at, from, to }(바꾼 항목만)로 쌓는다.
 * BLOCKED가 아니면 UserError, 값 오류는 ApproveError(상태는 그대로). → 상태
 */
export function raiseLimits(id, limits, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  const st = mustLoad(dir, id);
  if (st.status !== 'BLOCKED') throw new UserError(`${id}는 ${st.status} 상태라 한도를 올려 다시 시도할 수 없음 (BLOCKED만)`);
  if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) throw new ApproveError(`limits는 { maxUsd?, callTimeoutMin? } 객체여야 함 (${JSON.stringify(limits)})`);
  const from = {};
  const to = {};
  for (const [k, v] of Object.entries(limits)) {
    if (k === 'maxRounds') throw new ApproveError('limits.maxRounds: 회차 한도는 다시 시도에서 바꾸지 않음 (maxUsd | callTimeoutMin)');
    if (!RAISE_KEYS.includes(k)) throw new ApproveError(`limits.${k}: 알 수 없는 한도 (${RAISE_KEYS.join(' | ')})`);
    const cur = st.task.limits[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new ApproveError(`limits.${k}: 양수여야 함 (${JSON.stringify(v)})`);
    if (v <= cur) throw new ApproveError(`limits.${k}: 지금 값 ${k === 'maxUsd' ? `$${cur}` : `${cur}분`}보다 커야 함 (받은 값 ${v})`);
    from[k] = cur;
    to[k] = v;
  }
  if (to.maxUsd !== undefined) {
    const spent = spentUsd(st);
    if (spent > to.maxUsd) throw new ApproveError(`limits.maxUsd: $${to.maxUsd}는 이미 쓴 비용 $${Number(spent.toFixed(7))}보다 작아 첫 호출 전에 다시 막힘 — 그 이상이어야 함`);
  }
  if (!Object.keys(to).length) return st;
  Object.assign(st.task.limits, to);
  st.limitChanges = [...(st.limitChanges || []), { at: now(), from, to }];
  S.save(dir, st);
  return st;
}

/** 다시 시도: BLOCKED 작업을 막힌 단계부터 이어 간다. limits를 주면 먼저 올린다(raiseLimits) */
export async function retryTask(id, { dataDir, limits } = {}) {
  const dir = S.dataDir(dataDir);
  await recover({ dataDir: dir });
  const st = mustLoad(dir, id);
  if (st.status !== 'BLOCKED') throw new UserError(`${id}는 ${st.status} 상태라 다시 시도할 수 없음 (BLOCKED만)`);
  if (limits !== undefined) raiseLimits(id, limits, { dataDir: dir });
  return runTask(id, { dataDir: dir });
}

/**
 * 엔진 시작 때: RUNNING인데 실행하던 엔진이 살아 있지 않은 작업 → 진행 중 호출을 interrupted로, 남은 그룹(리더 시작 시각이 기록과
 * 같을 때만)을 정리하고 BLOCKED(재시작으로 끊김). → 바꾼 작업 id 목록.
 * Windows: 정리(killStale)했거나 사라진 것(groupGone)을 확인한 호출만 끊김으로 보고, 확인하지 못한 호출이 있으면 unreaped 표시와 함께
 * BLOCKED(reap) — 다시 시도는 그 호출을 먼저 다시 확인한다. POSIX는 지금 그대로
 */
export async function recover({ dataDir, platform = process.platform, ops } = {}) {
  const dir = S.dataDir(dataDir);
  const win = platform === 'win32';
  const popt = win ? { platform, ...(ops ? { ops } : {}) } : {};
  const changed = [];
  for (const id of S.list(dir)) {
    // 파싱할 수 없는 상태 기록은 건너뛰고 나머지 작업을 계속 처리한다 (그 작업의 직접 조회는 오류를 그대로 드러낸다)
    let st;
    try {
      st = S.load(dir, id);
    } catch {
      continue;
    }
    if (!st || st.status !== 'RUNNING' || (st.runner && processAlive(st.runner.pid))) continue;
    const cut = st.calls.filter((c) => c.status === 'running');
    const cleanErrs = [];
    const unconfirmed = [];
    for (const c of cut) {
      const start = callStart(c, platform);
      // Windows: 기록한 자손(c.tracked)도 각자의 신원으로 끝내고 확인한다. 정리 중 새로 확인한 신원은 기록에 더해 저장한다
      const killed = await killStale(c.pgid, start, callProcOpts(c, popt));
      if (win && !killed && !(await groupGone(c.pgid, start, callProcOpts(c, popt)))) {
        c.unreaped = true;
        unconfirmed.push(c);
      }
      Object.assign(c, { status: 'interrupted', endedAt: now() });
      // 끊긴 린트 호출이 만든 캐시·보고서: 저장한 정리 기준으로 지운다
      if (LINT(c.role)) {
        const err = await recoverLintClean(dir, st, c, { platform, popt });
        if (err) {
          c.error = err;
          cleanErrs.push(err);
        }
      }
    }
    const last = cut.at(-1);
    const cutText = `${cut.length ? `엔진이 끊겨 진행 중이던 호출 ${cut.map((c) => `${c.n}(${c.role})`).join(', ')}이 중단됨` : '엔진이 끊김'}${cleanErrs.length ? ` (정리 실패: ${cleanErrs.join('; ')})` : ''}`;
    st.status = 'BLOCKED';
    st.blocked = unconfirmed.length
      ? {
          code: 'reap',
          label: BLOCK_LABELS.reap,
          reason: `${cutText}. 호출 ${unconfirmed.map((c) => `${c.n}(${c.role}, 프로세스 ${c.pgid}${callStart(c, platform) === null ? ', 생성 시각 모름' : ''})`).join(', ')}의 프로세스와 자손이 사라진 것을 확인하지 못함 — 다시 시도하면 먼저 다시 확인한다`,
          round: unconfirmed.at(-1).round ?? null,
          role: unconfirmed.at(-1).role ?? null,
        }
      : {
          code: 'restart',
          label: BLOCK_LABELS.restart,
          reason: cutText,
          round: last?.round ?? null,
          role: last?.role ?? null,
        };
    // 팀 작업: 끊긴 호출이 있던 팀(아직 끝나지 않은 팀)을 막힘으로 표시한다 — 다시 시도하면 그 팀만 막힌 단계부터 잇는다
    if (st.teams?.length) {
      const bad = [];
      for (const t of st.teams) {
        if (t.outcome === 'READY' || t.outcome === 'LIMIT') continue;
        const mine = cut.filter((c) => c.team === t.name);
        if (!mine.length) continue;
        const u = mine.some((c) => c.unreaped);
        t.blocked = { code: u ? 'reap' : 'restart', label: BLOCK_LABELS[u ? 'reap' : 'restart'], reason: `엔진이 끊겨 진행 중이던 호출 ${mine.map((c) => `${c.n}(${c.role})`).join(', ')}이 중단됨`, round: mine.at(-1).round ?? null, role: mine.at(-1).role ?? null };
        bad.push(t);
      }
      if (bad.length) {
        st.blocked.reason = `${st.blocked.reason} — 팀 ${bad.map((t) => t.name).join(', ')}`;
        st.blocked.teams = bad.map((t) => ({ name: t.name, ...t.blocked }));
      }
    }
    st.runner = null;
    fs.rmSync(S.abortPath(dir, id), { force: true });
    S.save(dir, st);
    changed.push(id);
  }
  return changed;
}

// ───────────── 정리 ─────────────

const CLEANABLE = new Set(['DONE', 'ABORTED']);
const cleaning = new Map(); // 작업 id → 진행 중인 정리 (같은 작업을 겹쳐 정리하지 않게)

/** 정리 미리 보기·정리의 공통 진입 검사: DONE·ABORTED이고, 사라진 것을 확인하지 못한 호출(unreaped — 사본을 쓰고 있을 수 있음)이 없을 것 */
function mustCleanable(st) {
  if (!CLEANABLE.has(st.status)) {
    const why = st.status === 'RUNNING' ? '진행 중' : st.status === 'BLOCKED' ? '다시 시도할 수 있음' : '가져오기 전 결과가 격리 사본에 있음';
    throw new UserError(`${st.id}는 ${st.status} 상태라 정리할 수 없음 (DONE·ABORTED만 — ${why})`);
  }
  const stuck = (st.calls || []).filter((c) => c.unreaped);
  if (stuck.length) {
    throw new UserError(
      `${st.id}는 호출 ${stuck.map((c) => `${c.n}(${c.role}, 프로세스 ${c.pgid})`).join(', ')}의 프로세스가 사라진 것을 확인하지 못해 정리할 수 없음 (격리 사본을 쓰고 있을 수 있음) — 작업 관리자에서 남은 프로세스를 끝낸 뒤 중단을 다시 요청하면 확인한다`,
    );
  }
}

/** 폴더 크기(바이트, 링크는 따라가지 않음). 시간 안에 다 걷지 못하거나 읽을 수 없으면 null */
async function dirBytes(dir, ms = 3000) {
  const end = Date.now() + ms;
  let total = 0;
  const walk = async (d) => {
    if (Date.now() > end) throw new Error('시간 초과');
    const ents = await fs.promises.readdir(d, { withFileTypes: true });
    for (let i = 0; i < ents.length; i += 64) {
      const part = ents.slice(i, i + 64);
      const sizes = await Promise.all(part.map((e) => (e.isDirectory() ? walk(path.join(d, e.name)).then(() => 0) : fs.promises.lstat(path.join(d, e.name)).then((s) => s.size, () => 0))));
      for (const s of sizes) total += s;
    }
  };
  try {
    await walk(dir);
    return total;
  } catch {
    return null;
  }
}

/**
 * 원본의 가져오기 브랜치를 지워도 되는지: 원본 경로가 저장소 최상위 그 자체인지 확인한 뒤 G.branchDeletable(현재 HEAD 기준).
 * 미리 보기·실행 계획·삭제 직전 검사가 모두 이것을 쓴다. → null(브랜치 없음) | { ok: true, sha } | { ok: false, reason }
 */
function importBranchCheck(origin, name) {
  if (!origin || !G.isRepoRoot(origin)) return { ok: false, reason: `원본 저장소를 찾을 수 없음 (${origin})` };
  try {
    return G.branchDeletable(origin, name);
  } catch (e) {
    return { ok: false, reason: `확인할 수 없음: ${e.message}` };
  }
}

/**
 * 정리 계획: 지울 사본 폴더와 가져오기 브랜치의 처리. 아무것도 바꾸지 않는다. 미리 보기와 실행이 같은 계획을 쓴다.
 * → { dirs: [{ what, path }](있는 것만), keep: [{ what, reason }], branch: null | { what, name, sha } (지울 브랜치와 검사한 끝 커밋) }
 * 격리 사본은 데이터 폴더의 work/<id>일 때만 지운다(상태 파일의 경로가 다른 곳을 가리키면 남기고 이유를 적는다).
 * 이전 정리에서 이미 지운 것(cleaned.removed)은 다시 보지 않는다(같은 이름의 브랜치·폴더가 새로 생겼어도 건드리지 않는다).
 */
function cleanupPlanOf(dir, st) {
  const dirs = [];
  const keep = [];
  const done = new Set(st.cleaned?.removed || []);
  const exists = (p) => !!fs.lstatSync(p, { throwIfNoEntry: false });
  const ws = path.resolve(st.workspace || S.workDir(dir, st.id));
  const wsWhat = `격리 사본 ${ws}`;
  if (!done.has(wsWhat) && exists(ws)) {
    if (ws === S.workDir(dir, st.id)) dirs.push({ what: wsWhat, path: ws });
    else keep.push({ what: wsWhat, reason: `데이터 폴더의 격리 사본 경로(${S.workDir(dir, st.id)})가 아니라 지우지 않음` });
  }
  const ls = S.lintStartDir(dir, st.id);
  const lsWhat = `시작 상태 사본 ${ls}`;
  if (!done.has(lsWhat) && exists(ls)) dirs.push({ what: lsWhat, path: ls });
  // 팀 사본: 데이터 폴더의 work/<id>.team-<k>일 때만 지운다
  (st.teams || []).forEach((t, i) => {
    const tp = path.resolve(t.workspace || S.teamDir(dir, st.id, i + 1));
    const tWhat = `팀 ${t.name} 사본 ${tp}`;
    if (done.has(tWhat) || !exists(tp)) return;
    if (tp === S.teamDir(dir, st.id, i + 1)) dirs.push({ what: tWhat, path: tp });
    else keep.push({ what: tWhat, reason: `데이터 폴더의 팀 사본 경로(${S.teamDir(dir, st.id, i + 1)})가 아니라 지우지 않음` });
  });
  let branch = null;
  const name = st.imported?.mode === 'branch' ? st.imported.branch : null;
  const what = name ? `브랜치 ${name}` : null;
  if (name && !done.has(what)) {
    const d = importBranchCheck(st.origin, name);
    if (d?.ok) branch = { what, name, sha: d.sha };
    else if (d) keep.push({ what, reason: d.reason });
    // null: 이미 없음(사용자가 지움) — 할 일 없음
  }
  return { dirs, keep, branch };
}

/**
 * 정리 미리 보기 (확인 창용): DONE·ABORTED만. 그 밖은 UserError.
 * → { id, status, cleaned, remove: [{ what, path?, bytes? , branch? }], keep: [{ what, reason }] } (bytes: 알 수 없으면 null)
 */
export async function cleanupPreview(id, { dataDir, sizeMs = 3000 } = {}) {
  const dir = S.dataDir(dataDir);
  const st = mustLoad(dir, id);
  mustCleanable(st);
  const p = cleanupPlanOf(dir, st);
  const remove = [];
  for (const d of p.dirs) remove.push({ what: d.what, path: d.path, bytes: await dirBytes(d.path, sizeMs) });
  if (p.branch) remove.push({ what: p.branch.what, branch: p.branch.name });
  return { id, status: st.status, cleaned: st.cleaned ?? null, remove, keep: p.keep };
}

/**
 * 끝난 작업(DONE·ABORTED) 정리: 격리 사본·시작 상태 사본을 지우고, branch로 가져온 원본의 logpose/<id> 브랜치가 원본의 현재 HEAD에
 * 합쳐졌으면(HEAD의 조상이면, upstream 설정과 관계없이) 지운다. 합쳐지지 않았거나 체크아웃된 브랜치는 남기고 이유를 적는다. 원본의 다른 브랜치·작업 트리·index·HEAD,
 * 작업 기록(상태·호출 로그)은 건드리지 않는다. 결과는 st.cleaned = { at, removed:[what], kept:[{ what, reason }] }.
 * 다시 부르면 남은 것만 다시 시도한다(이미 지운 것은 오류가 아니고 removed에 그대로 남는다). → 상태
 */
export async function cleanupTask(id, { dataDir } = {}) {
  const dir = S.dataDir(dataDir);
  const key = `${dir}\0${id}`;
  if (cleaning.has(key)) return cleaning.get(key);
  const p = (async () => {
    const st = mustLoad(dir, id);
    mustCleanable(st);
    const plan = cleanupPlanOf(dir, st);
    const removed = [...(st.cleaned?.removed || [])];
    const kept = [...plan.keep];
    for (const d of plan.dirs) {
      try {
        await fs.promises.rm(d.path, { recursive: true, force: true });
        removed.push(d.what);
      } catch (e) {
        kept.push({ what: d.what, reason: `지울 수 없음: ${e.message}` });
      }
    }
    if (plan.branch) {
      // 사본을 지우는 사이 원본이 바뀌었을 수 있다: 원본 위치·체크아웃·현재 HEAD·끝 커밋을 다시 확인하고, 검사한 끝 커밋일 때만 지운다
      const { what, name, sha } = plan.branch;
      const d = importBranchCheck(st.origin, name);
      if (!d) {
        // 그새 사용자가 지움 — 할 일 없음
      } else if (!d.ok) kept.push({ what, reason: d.reason });
      else if (d.sha !== sha) kept.push({ what, reason: `검사 뒤 브랜치 끝 커밋이 바뀜 (${sha.slice(0, 10)} → ${d.sha.slice(0, 10)})` });
      else {
        const r = G.deleteBranchAt(st.origin, name, sha);
        if (r.ok) removed.push(what);
        else kept.push({ what, reason: `지울 수 없음 (끝 커밋이 바뀌었을 수 있음): ${r.error}` });
      }
    }
    st.cleaned = { at: now(), removed: [...new Set(removed)], kept };
    S.save(dir, st);
    return st;
  })();
  cleaning.set(key, p);
  try {
    return await p;
  } finally {
    cleaning.delete(key);
  }
}
