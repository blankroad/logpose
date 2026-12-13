// 오케스트레이터: 앱이 단계마다 에이전트를 호출하고, 관문은 앱이 직접 실행해서 판정한다.
// 에이전트에게는 "다음 단계로", "완료", "승인" 같은 기능이 아예 없다.
//
//  intent ─▶ intent_review ─(사용자 확인)─▶ planning ─▶ plan_review ─(사용자 승인)─▶ running
//  running: 항목마다  implement ─▶ verify ─▶ lint ─▶ reverify ─▶ done
//           어느 관문이든 실패 → implement (실패 +1), 실패 maxFailures회 또는 에이전트 요청 → replanning
//  replanning ─▶ plan_review ─(사용자 재승인)─▶ running
//  모든 항목 완료 ─▶ docs (문서 템플릿이 지정된 경우) ─▶ done
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as git from './git.js';
import { runCommand } from './gates.js';
import {
  DEFAULT_CONFIG,
  checkDiff,
  docHeadings,
  formatViolations,
  missingHeadings,
  validatePlan,
} from './checks.js';
import * as P from './prompts.js';

export const READ_TOOLS = ['Read', 'Grep', 'Glob'];
export const EDIT_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];
export const ITEM_STAGES = ['implement', 'verify', 'lint', 'reverify'];
export const STAGE_KO = {
  intent: '의도 확인',
  plan: '계획',
  replan: '재계획',
  implement: '구현',
  verify: '검증',
  lint: '린트',
  'lint-fix': '린트 수정',
  reverify: '재검증',
  docs: '문서화',
};
const WAIT = new Set(['intent_review', 'plan_review', 'blocked']);
const END = new Set(['done', 'aborted']);
const now = () => new Date().toISOString();

export class UserError extends Error {}

const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);
function pickConfig(input = {}) {
  const out = {};
  for (const k of CONFIG_KEYS) {
    if (input[k] === undefined || input[k] === null) continue;
    const def = DEFAULT_CONFIG[k];
    if (typeof def === 'number') {
      const n = Number(input[k]);
      if (Number.isFinite(n) && n > 0) out[k] = n;
    } else if (Array.isArray(def)) {
      if (Array.isArray(input[k])) out[k] = input[k].map(String).filter(Boolean);
    } else {
      out[k] = String(input[k]).trim();
    }
  }
  return out;
}

function cleanSpec(i) {
  return {
    id: String(i.id || '').trim(),
    title: String(i.title || '').trim(),
    reqs: (i.reqs || []).map((r) => String(r).trim()),
    acceptance: String(i.acceptance || '').trim(),
    verify: String(i.verify || '').trim(),
    tests: (i.tests || []).map((g) => String(g).trim()).filter(Boolean),
  };
}

function newItem(spec, prev) {
  return {
    ...spec,
    stage: 'pending',
    marks: {},
    fails: {},
    failures: 0,
    history: [],
    lastFailure: null,
    lastSummary: '',
    sessionId: prev?.sessionId || null,
    baseTree: null,
  };
}

export function progress(t) {
  const total = t.items.length * ITEM_STAGES.length;
  let done = 0;
  for (const i of t.items) {
    if (i.stage === 'done') done += ITEM_STAGES.length;
    else done += ITEM_STAGES.filter((s) => i.marks[s] === 'ok' || i.marks[s] === 'skip').length;
  }
  return { items: t.items.length, itemsDone: t.items.filter((i) => i.stage === 'done').length, stages: total, stagesDone: done };
}

export class Runner {
  constructor({ store, agent, templatesDir }) {
    this.store = store;
    this.agent = agent;
    this.templatesDir = templatesDir;
    this.active = new Map();
  }

  // ───────────── 사용자 쪽 동작 (UI/API에서 호출) ─────────────

  create(fields) {
    const raw = String(fields.repo || '').trim().replace(/^~(?=\/|$)/, os.homedir());
    if (!raw) throw new UserError('저장소 경로를 입력해야 함');
    const repo = path.resolve(raw);
    if (!fs.existsSync(repo)) throw new UserError(`경로가 없음: ${repo}`);
    const root = git.toplevel(repo);
    if (!root) throw new UserError('git 저장소가 아님 (하네스는 git diff로 변경을 검사함)');
    if (fs.realpathSync(root) !== fs.realpathSync(repo)) throw new UserError(`git 저장소 최상위 경로를 지정해야 함: ${root}`);
    const request = String(fields.request || '').trim();
    if (!request) throw new UserError('요청 내용을 입력해야 함');
    const config = { ...DEFAULT_CONFIG, ...this.store.repoConfig(root), ...pickConfig(fields.config) };
    if (config.docTemplate) {
      if (!config.docOutput) throw new UserError('문서 템플릿을 고르면 문서 경로도 지정해야 함');
      this.templatePath(config.docTemplate);
    }
    const busy = this.store.list().find((x) => x.repo === root && !END.has(x.phase));
    if (busy) throw new UserError(`이 저장소에서 끝나지 않은 작업이 있음: ${busy.title} (중단하거나 끝낸 뒤 시작)`);
    const { model, effort, testAll, lint, lintFix, docTemplate, docOutput } = config;
    this.store.setRepoConfig(root, { model, effort, testAll, lint, lintFix, docTemplate, docOutput });
    const t = this.store.create({
      title: String(fields.title || '').trim() || request.split('\n')[0].slice(0, 60),
      repo: root,
      request,
      config,
      phase: 'intent',
    });
    this.event(t, { type: 'phase', status: 'ok', summary: '작업 생성 → 의도 확인 시작' });
    this.kick(t.id);
    return t;
  }

  act(id, action, body = {}) {
    const t = this.store.get(id);
    if (!t) throw new UserError('작업이 없음');
    const need = (phase) => {
      if (t.phase !== phase) throw new UserError(`지금 단계(${t.phase})에서는 할 수 없음`);
    };
    const text = String(body.text || body.feedback || '').trim();
    switch (action) {
      case 'intent-approve':
        need('intent_review');
        if (text) this.addFeedback(t, text);
        t.phase = 'planning';
        this.event(t, { type: 'review', stage: 'intent', status: 'ok', summary: '사용자가 의도를 확인함 → 계획 시작' });
        break;
      case 'intent-reject':
        need('intent_review');
        if (!text) throw new UserError('무엇을 고칠지 적어야 함');
        this.addFeedback(t, text);
        t.phase = 'intent';
        this.event(t, { type: 'review', stage: 'intent', status: 'fail', summary: '사용자가 의도 수정을 요청함' });
        break;
      case 'plan-approve': {
        need('plan_review');
        const p = t.pendingPlan;
        if (p.errors.length) throw new UserError('계획 검사 오류가 남아 있어 승인할 수 없음. 수정을 요청해야 함');
        const done = t.items.filter((i) => i.stage === 'done');
        const prev = new Map(t.items.map((i) => [i.id, i]));
        const fresh = p.items.filter((i) => !done.some((d) => d.id === i.id)).map((i) => newItem(i, prev.get(i.id)));
        t.items = [...done, ...fresh];
        t.plan.version += 1;
        t.plan.history.push({
          version: t.plan.version,
          kind: p.kind,
          reason: p.reason,
          trigger: p.trigger?.reason || '',
          notes: p.notes,
          items: p.items,
          at: now(),
        });
        t.pendingPlan = null;
        t.replan = null;
        t.phase = 'running';
        this.event(t, { type: 'review', stage: p.kind === 'replan' ? 'replan' : 'plan', status: 'ok', summary: `계획 v${t.plan.version} 승인 → 구현 시작` });
        break;
      }
      case 'plan-reject': {
        need('plan_review');
        if (!text) throw new UserError('무엇을 고칠지 적어야 함');
        this.addFeedback(t, text);
        const kind = t.pendingPlan.kind;
        t.pendingPlan = null;
        t.phase = body.toIntent ? 'intent' : kind === 'replan' ? 'replanning' : 'planning';
        this.event(t, { type: 'review', stage: 'plan', status: 'fail', summary: body.toIntent ? '사용자가 의도부터 다시 하기로 함' : '사용자가 계획 수정을 요청함' });
        break;
      }
      case 'feedback':
        if (!text) throw new UserError('내용을 적어야 함');
        this.addFeedback(t, text);
        this.save(t);
        return t;
      case 'pause':
        t.paused = true;
        this.event(t, { type: 'phase', status: 'warn', summary: '일시정지 (진행 중인 단계가 끝나면 멈춤)' });
        return t;
      case 'resume':
        t.paused = false;
        if (t.phase === 'blocked') {
          t.phase = t.blockedFrom || 'running';
          t.blockReason = null;
          t.agentErrors = 0;
          t.docAttempts = 0;
        }
        this.event(t, { type: 'phase', status: 'ok', summary: '재개' });
        break;
      case 'abort':
        if (END.has(t.phase)) throw new UserError('이미 끝난 작업');
        t.phase = 'aborted';
        t.paused = false;
        this.event(t, { type: 'phase', status: 'fail', summary: '사용자가 작업을 중단함 (진행 중인 에이전트 호출은 끝까지 돈 뒤 멈춤)' });
        return t;
      default:
        throw new UserError(`알 수 없는 동작: ${action}`);
    }
    this.save(t);
    this.kick(t.id);
    return t;
  }

  /** 서버 재시작 후, 진행 중이던 작업을 이어서 돌린다. */
  resumeAll() {
    for (const t of this.store.list()) {
      if (!t.paused && !WAIT.has(t.phase) && !END.has(t.phase)) {
        this.event(t, { type: 'phase', status: 'warn', summary: '앱 재시작 → 현재 단계를 다시 실행' });
        this.kick(t.id);
      }
    }
  }

  isActive(id) {
    return this.active.has(id);
  }

  // ───────────── 루프 ─────────────

  kick(id) {
    const running = this.active.get(id);
    if (running) {
      running.again = true;
      return running.promise;
    }
    const entry = { again: false };
    entry.promise = (async () => {
      try {
        do {
          entry.again = false;
          await this.loop(id);
        } while (entry.again);
      } catch (e) {
        const t = this.store.get(id);
        if (t) this.block(t, `하네스 오류: ${e.message}`);
      } finally {
        this.active.delete(id);
      }
    })();
    this.active.set(id, entry);
    return entry.promise;
  }

  async loop(id) {
    for (let guard = 0; guard < 1000; guard++) {
      const t = this.store.get(id);
      if (!t || t.paused || WAIT.has(t.phase) || END.has(t.phase)) return;
      await this.step(t);
    }
    throw new Error('단계 전환이 1000회를 넘음 (루프 의심)');
  }

  async step(t) {
    switch (t.phase) {
      case 'intent':
        return this.stepIntent(t);
      case 'planning':
        return this.stepPlan(t, 'plan');
      case 'replanning':
        return this.stepPlan(t, 'replan');
      case 'running':
        return this.stepRunning(t);
      case 'docs':
        return this.stepDocs(t);
      default:
        throw new Error(`알 수 없는 단계: ${t.phase}`);
    }
  }

  async stepIntent(t) {
    const res = await this.agentCall(t, {
      stage: 'intent',
      prompt: P.intent(t),
      schema: P.INTENT_SCHEMA,
      tools: READ_TOOLS,
      resume: t.planSession,
    });
    if (!res.ok || t.phase !== 'intent') return;
    if (res.sessionId) t.planSession = res.sessionId;
    const seen = new Set();
    const reqs = (res.output.reqs || []).map((r, n) => {
      let id = String(r.id || '').trim() || `REQ-${n + 1}`;
      if (seen.has(id)) id = `REQ-${n + 1}`;
      seen.add(id);
      return { id, text: String(r.text || '').trim() };
    });
    t.intent = { ...res.output, reqs };
    t.phase = 'intent_review';
    this.event(t, { type: 'review', stage: 'intent', status: 'warn', summary: '의도 확인 대기 — 에이전트가 이해한 내용을 확인해 주세요' });
  }

  async stepPlan(t, kind) {
    const phase = t.phase;
    const frozen = kind === 'replan' ? t.items.filter((i) => i.stage === 'done') : [];
    let prompt = kind === 'replan' ? P.replan(t, frozen) : P.plan(t);
    if (t.planErrors?.length) prompt += P.fixErrors(t.planErrors);
    const res = await this.agentCall(t, {
      stage: kind,
      prompt,
      schema: kind === 'replan' ? P.REPLAN_SCHEMA : P.PLAN_SCHEMA,
      tools: READ_TOOLS,
      resume: t.planSession,
    });
    if (!res.ok || t.phase !== phase) return;
    if (res.sessionId) t.planSession = res.sessionId;
    const items = (res.output.items || []).map(cleanSpec);
    const errors = validatePlan(items, t.intent.reqs, frozen);
    if (errors.length && (t.planAttempts || 0) < 2) {
      t.planAttempts = (t.planAttempts || 0) + 1;
      t.planErrors = errors;
      this.event(t, {
        type: 'check',
        stage: kind,
        status: 'fail',
        summary: `계획 검사 실패 ${errors.length}건 → 에이전트에게 다시 요청 (${t.planAttempts}/2)`,
        detail: errors.join('\n'),
      });
      return;
    }
    t.planAttempts = 0;
    t.planErrors = null;
    t.pendingPlan = {
      kind,
      items,
      errors,
      notes: res.output.notes || '',
      reason: kind === 'replan' ? res.output.reason || '' : '',
      trigger: kind === 'replan' ? t.replan : null,
    };
    t.phase = 'plan_review';
    this.event(t, {
      type: 'review',
      stage: kind,
      status: errors.length ? 'fail' : 'warn',
      summary: errors.length ? `계획 검사 오류 ${errors.length}건 — 승인 불가, 수정 요청 필요` : '계획 승인 대기',
      detail: errors.join('\n') || undefined,
    });
  }

  async stepRunning(t) {
    const item = t.items.find((i) => i.stage !== 'done');
    if (!item) {
      if (t.config.docTemplate) {
        t.phase = 'docs';
        this.event(t, { type: 'phase', status: 'ok', summary: '모든 항목 완료 → 문서화' });
      } else {
        t.phase = 'done';
        t.doneAt = now();
        this.event(t, { type: 'phase', status: 'ok', summary: '모든 항목 완료' });
      }
      return;
    }
    if (item.stage === 'pending') {
      item.stage = 'implement';
      item.startedAt = now();
    }
    if (!item.baseTree) item.baseTree = git.snapshot(t.repo);
    switch (item.stage) {
      case 'implement':
        return this.doImplement(t, item);
      case 'verify':
        return this.doGate(t, item, 'verify', item.verify, 'lint');
      case 'lint':
        return this.doLint(t, item);
      case 'reverify':
        return this.doGate(t, item, 'reverify', t.config.testAll || item.verify, 'done');
      default:
        throw new Error(`알 수 없는 항목 단계: ${item.stage}`);
    }
  }

  async doImplement(t, item) {
    const before = git.snapshot(t.repo);
    const res = await this.agentCall(t, {
      stage: 'implement',
      item,
      prompt: P.implement(t, item),
      schema: P.IMPLEMENT_SCHEMA,
      tools: EDIT_TOOLS,
      resume: item.sessionId,
    });
    if (!res.ok || t.phase !== 'running') return;
    if (res.sessionId) item.sessionId = res.sessionId;
    const after = git.snapshot(t.repo);
    const violations = this.enforce(t, item, 'implement', item.baseTree, after);
    if (res.output.needsReplan) {
      this.toReplan(t, item, `${item.id} 구현 중 에이전트가 재계획을 요청함: ${res.output.replanReason || '사유 없음'}`);
      return;
    }
    if (violations.length) {
      this.fail(t, item, 'implement', `하네스 규칙 위반:\n${formatViolations(violations)}`);
      return;
    }
    if (before === after) {
      this.event(t, { type: 'check', stage: 'implement', item: item.id, status: 'warn', summary: '이번 구현 호출에서 바뀐 코드가 없음' });
    }
    item.marks.implement = 'ok';
    item.lastFailure = null;
    item.lastSummary = res.output.summary || '';
    item.stage = 'verify';
    this.save(t);
  }

  async doGate(t, item, stage, cmd, next) {
    const r = await this.gate(t, item, stage, cmd);
    if (r.ok) {
      item.marks[stage] = 'ok';
      item.stage = next;
      if (next === 'done') {
        item.doneAt = now();
        this.event(t, { type: 'phase', item: item.id, status: 'ok', summary: `${item.id} 완료` });
        return;
      }
      this.save(t);
      return;
    }
    this.fail(t, item, stage, `${STAGE_KO[stage]} 실패: \`${cmd}\` → ${r.timedOut ? '시간 초과' : `exit ${r.code}`}\n${r.tail.slice(-3000)}`);
  }

  async doLint(t, item) {
    const c = t.config;
    if (c.lintFix && !item.lintFixed) {
      await this.gate(t, item, 'lint', c.lintFix, { soft: true });
      item.lintFixed = true;
    }
    if (!c.lint) {
      item.marks.lint = 'skip';
      item.stage = 'reverify';
      item.lintFixed = false;
      this.save(t);
      return;
    }
    const r = await this.gate(t, item, 'lint', c.lint);
    if (r.ok) {
      item.marks.lint = 'ok';
      item.stage = 'reverify';
      item.lintAttempts = 0;
      item.lintFixed = false;
      this.save(t);
      return;
    }
    if ((item.lintAttempts || 0) >= c.maxLintFixes) {
      this.fail(t, item, 'lint', `린트 실패가 ${c.maxLintFixes}번 고친 뒤에도 남음: \`${c.lint}\`\n${r.tail.slice(-3000)}`);
      return;
    }
    const res = await this.agentCall(t, {
      stage: 'lint-fix',
      item,
      prompt: P.lintFix(t, item, c.lint, r.tail),
      schema: P.SUMMARY_SCHEMA,
      tools: EDIT_TOOLS,
      resume: item.sessionId,
    });
    if (!res.ok || t.phase !== 'running') return;
    item.lintAttempts = (item.lintAttempts || 0) + 1;
    if (res.sessionId) item.sessionId = res.sessionId;
    const violations = this.enforce(t, item, 'lint-fix', item.baseTree, git.snapshot(t.repo));
    if (violations.length) {
      this.fail(t, item, 'lint', `린트 수정 중 규칙 위반:\n${formatViolations(violations)}`);
      return;
    }
    item.lintFixed = false;
    this.save(t);
  }

  async stepDocs(t) {
    const c = t.config;
    const template = fs.readFileSync(this.templatePath(c.docTemplate), 'utf8');
    const required = docHeadings(template);
    const before = git.snapshot(t.repo);
    const res = await this.agentCall(t, {
      stage: 'docs',
      prompt: P.docs(t, template, t.docFailure),
      schema: P.SUMMARY_SCHEMA,
      tools: EDIT_TOOLS,
      resume: t.docSession,
    });
    if (!res.ok || t.phase !== 'docs') return;
    if (res.sessionId) t.docSession = res.sessionId;
    this.enforce(t, null, 'docs', before, git.snapshot(t.repo), [c.docOutput]);
    const file = path.join(t.repo, c.docOutput);
    const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const missing = content ? missingHeadings(content, required) : required;
    const problem = !content ? `${c.docOutput} 파일이 없음` : missing.length ? `템플릿 제목 누락: ${missing.join(', ')}` : '';
    if (!problem) {
      t.phase = 'done';
      t.doneAt = now();
      this.event(t, { type: 'check', stage: 'docs', status: 'ok', summary: `${c.docOutput} 문서 검사 통과 → 작업 완료` });
      return;
    }
    t.docAttempts = (t.docAttempts || 0) + 1;
    t.docFailure = problem;
    this.event(t, { type: 'check', stage: 'docs', status: 'fail', summary: `문서 검사 실패 (${t.docAttempts}/3): ${problem}` });
    if (t.docAttempts >= 3) this.block(t, `문서 검사 3회 실패: ${problem}`);
  }

  // ───────────── 도구 ─────────────

  async agentCall(t, { stage, item, prompt, schema, tools, resume }) {
    const fb = t.feedback.filter((f) => !f.consumed);
    if (fb.length) {
      prompt += P.feedbackBlock(fb.map((f) => f.text));
      for (const f of fb) Object.assign(f, { consumed: true, consumedAt: now(), consumedBy: stage });
    }
    t.current = { stage, item: item?.id || null, startedAt: now() };
    this.event(t, { type: 'agent', stage, item: item?.id, status: 'run', summary: `${STAGE_KO[stage]} — 에이전트 호출` });
    let res;
    try {
      res = await this.agent.run({
        cwd: t.repo,
        prompt,
        schema,
        tools,
        resume,
        model: t.config.model,
        effort: t.config.effort,
        system: P.SYSTEM,
        stage,
        item,
        task: t,
      });
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    t.current = null;
    t.costUsd = (t.costUsd || 0) + (res.costUsd || 0);
    if (!res.ok) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null });
    }
    t.agentErrors = res.ok ? 0 : (t.agentErrors || 0) + 1;
    this.event(t, {
      type: 'agent',
      stage,
      item: item?.id,
      status: res.ok ? 'ok' : 'fail',
      summary: res.ok ? P.summarize(stage, res.output) : res.error,
      costUsd: res.costUsd || 0,
    });
    if (!res.ok && t.agentErrors >= 2) this.block(t, `에이전트 호출 실패 (${STAGE_KO[stage]}): ${res.error}`);
    return res;
  }

  async gate(t, item, stage, cmd, { soft = false } = {}) {
    const r = await runCommand(cmd, t.repo, {
      timeoutMs: t.config.gateTimeoutSec * 1000,
      logFile: this.store.logFile(t, `${item.id}-${stage}`),
    });
    this.event(t, {
      type: 'gate',
      stage,
      item: item.id,
      status: r.ok ? 'ok' : soft ? 'warn' : 'fail',
      cmd,
      code: r.code,
      summary: `\`${cmd}\` → ${r.timedOut ? '시간 초과' : `exit ${r.code}`} (${(r.durationMs / 1000).toFixed(1)}초)`,
      detail: r.tail.slice(-4000),
      log: r.logFile,
    });
    return r;
  }

  /** base 이후 바뀐 것을 규칙에 대어 보고, 되돌릴 것은 되돌린다. */
  enforce(t, item, stage, base, after, onlyPaths = null) {
    const c = t.config;
    const violations = checkDiff({
      changes: git.changes(t.repo, base, after),
      added: git.addedLines(t.repo, base, after),
      testGlobs: c.testGlobs,
      allowedTests: item?.tests || [],
      protectedGlobs: c.protected,
      suppressions: c.suppressions,
      suppressionAllow: c.suppressionAllow,
      onlyPaths,
    });
    for (const v of violations) if (v.restore) git.restoreFile(t.repo, base, v.file);
    if (violations.length) {
      this.event(t, {
        type: 'check',
        stage,
        item: item?.id,
        status: 'fail',
        summary: `규칙 위반 ${violations.length}건 (되돌림 ${violations.filter((v) => v.restore).length}건)`,
        detail: formatViolations(violations),
      });
    }
    return violations;
  }

  fail(t, item, stage, message) {
    item.failures += 1;
    item.fails[stage] = (item.fails[stage] || 0) + 1;
    item.lastFailure = { stage, message: message.slice(0, 6000), at: now() };
    item.history.push({ at: now(), stage, message: message.slice(0, 1500) });
    item.marks = { [stage]: 'fail' };
    item.stage = 'implement';
    item.lintAttempts = 0;
    item.lintFixed = false;
    const max = t.config.maxFailures;
    this.event(t, {
      type: 'fail',
      stage,
      item: item.id,
      status: 'fail',
      summary: `${item.id} ${STAGE_KO[stage]} 실패 (누적 ${item.failures}/${max}) → 구현으로 되돌아감`,
    });
    if (item.failures >= max) this.toReplan(t, item, `${item.id}가 ${item.failures}회 실패함`);
  }

  toReplan(t, item, reason) {
    t.replan = { item: item.id, reason, at: now(), history: item.history.slice(-5) };
    t.phase = 'replanning';
    this.event(t, { type: 'phase', stage: 'replan', item: item.id, status: 'warn', summary: `재계획: ${reason}` });
  }

  block(t, reason) {
    if (t.phase !== 'blocked') t.blockedFrom = t.phase;
    t.phase = 'blocked';
    t.blockReason = reason;
    this.event(t, { type: 'phase', status: 'fail', summary: `막힘: ${reason}` });
  }

  addFeedback(t, text) {
    t.feedback.push({ at: now(), text, consumed: false });
  }

  templatePath(name) {
    const p = path.isAbsolute(name) ? name : path.join(this.templatesDir, name);
    if (!path.isAbsolute(name) && path.dirname(path.resolve(p)) !== path.resolve(this.templatesDir)) {
      throw new UserError(`템플릿 이름이 잘못됨: ${name}`);
    }
    if (!fs.existsSync(p)) throw new UserError(`문서 템플릿이 없음: ${p}`);
    return p;
  }

  event(t, ev) {
    t.events.push({ at: now(), ...ev });
    this.save(t);
  }

  save(t) {
    this.store.save(t);
  }
}
