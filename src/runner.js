// 오케스트레이터: 앱이 단계마다 에이전트를 호출하고, 관문은 앱이 직접 실행해서 판정한다.
// 에이전트에게는 "다음 단계로", "완료", "승인" 같은 기능이 아예 없다.
//
//  intent ─▶ intent_review ⇄ intent_revise (자연어 수정안)
//  intent_review ─(사용자가 요구 버전 승인)─▶ planning ─▶ plan_review ─(사용자 승인)─▶ running
//  running: 항목마다  implement ─▶ verify ─▶ lint ─▶ reverify ─▶ done
//           어느 관문이든 실패 → implement (실패 +1), 실패 maxFailures회 또는 에이전트 요청 → replanning
//  replanning ─▶ plan_review ─(사용자 재승인)─▶ running
//  running/plan_review/replanning 중 "요구 변경" ─(단계 경계)─▶ intent_review ─(새 버전 승인)─▶ replanning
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
import * as R from './reqs.js';

export const READ_TOOLS = ['Read', 'Grep', 'Glob'];
export const EDIT_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];
export const ITEM_STAGES = ['implement', 'verify', 'lint', 'reverify'];
export const STAGE_KO = {
  intent: '의도 확인',
  'intent-revise': '요구 수정안',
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
/** 사용자가 "요구 변경"을 누를 수 있는 단계 */
const REQ_CHANGE_FROM = new Set(['running', 'plan_review', 'replanning']);
/** 요구 변경 요청이 걸려 있을 때, 단계 경계에서 요구 확인으로 넘어갈 수 있는 단계 */
const REQ_CHANGE_AT = new Set(['running', 'plan_review', 'replanning', 'planning', 'docs']);
/** 요구 초안을 다루는 단계 (의도 확인 대기, 수정안 생성 중) */
const REQ_DRAFT = new Set(['intent_review', 'intent_revise']);
const now = () => new Date().toISOString();

export class UserError extends Error {}

/**
 * 초안을 바꾸는 요청(승인·체크·채택)은 화면이 본 초안 번호(정수)를 함께 보내야 한다.
 * 다른 화면에서 초안이 바뀌었으면 사용자가 보지 않은 상태에 결정이 적용되므로 거부한다.
 */
function sameRev(body, d, what) {
  if (!Number.isInteger(body.rev) || body.rev !== d.rev) {
    const seen = Number.isInteger(body.rev) ? body.rev : '번호 없음';
    throw new UserError(`화면의 요구 초안(${seen})이 최신 초안(${d.rev})이 아님. 새로 본 뒤 다시 ${what}해야 함`);
  }
}

/** 계획 승인·반려는 화면이 본 계획안 식별자를 함께 보내야 한다. 다르면 새 계획안은 승인 대기로 그대로 둔다. */
function samePlan(body, p) {
  if (typeof body.plan !== 'string' || body.plan !== p.id) {
    throw new UserError('화면의 계획안이 지금 승인 대기 중인 계획안이 아님 (새 계획안이 도착함). 새로 본 뒤 다시 결정해야 함');
  }
}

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
    // 의도 확인 대기인데 초안이 없으면(예전 데이터 등) 빈 초안을 열어 수정 요청으로 요구를 채울 수 있게 한다.
    if (REQ_DRAFT.has(t.phase) && !t.reqs.draft) R.openDraft(t, []);
    switch (action) {
      case 'intent-approve': {
        if (t.phase === 'intent_revise') throw new UserError('요구 수정안을 만드는 중이라 승인할 수 없음');
        need('intent_review');
        // 승인에 붙인 글이 피드백으로 새어 계획에만 전달되던 경로를 막는다. 요구는 초안으로만 바꾼다.
        if (text) throw new UserError('승인에는 글을 붙일 수 없음. 요구를 고치려면 "수정안 받기"를, 계획에 전할 말은 피드백을 쓴다');
        const d = t.reqs.draft;
        sameRev(body, d, '승인');
        const open = R.undecided(d);
        if (open.length) throw new UserError(`채택/거절하지 않은 변경이 남아 있음: ${open.map((c) => c.id).join(', ')}`);
        const items = R.activeItems(d);
        if (!items.length) throw new UserError('남은 요구가 없음 (모두 체크 해제됨)');
        this.approveReqs(t, d, items);
        break;
      }
      case 'intent-reject':
        need('intent_review');
        if (!text) throw new UserError('무엇을 고칠지 적어야 함');
        this.addFeedback(t, text);
        t.phase = 'intent';
        this.event(t, { type: 'review', stage: 'intent', status: 'fail', summary: '사용자가 의도를 처음부터 다시 확인하도록 요청함' });
        break;
      case 'req-toggle': {
        need('intent_review');
        const d = t.reqs.draft;
        sameRev(body, d, '체크');
        const r = d.items.find((x) => x.id === body.id);
        if (!r) throw new UserError(`초안에 없는 요구: ${body.id}`);
        r.on = typeof body.on === 'boolean' ? body.on : !r.on;
        R.bump(t);
        this.event(t, { type: 'review', stage: 'intent', status: 'ok', summary: `${r.id} ${r.on ? '다시 포함' : '체크 해제 (승인하면 빠짐)'}` });
        return t;
      }
      case 'req-revise': {
        need('intent_review');
        if (!text) throw new UserError('어떻게 고칠지 적어야 함');
        const d = t.reqs.draft;
        const open = R.undecided(d);
        if (open.length) throw new UserError(`이전 수정안의 변경을 먼저 채택하거나 거절해야 함: ${open.map((c) => c.id).join(', ')}`);
        if (d.pending) d.revisions.push(R.closePending(d.pending));
        d.pending = { request: text, status: 'running', at: now(), baseItems: d.items.map((r) => ({ ...r })), proposal: [], changes: [], notes: '' };
        R.bump(t);
        d.pending.token = t.reqs.rev; // 이 수정안 호출의 표: 취소되거나 새 요청으로 바뀌면 응답을 버린다
        t.phase = 'intent_revise';
        this.event(t, { type: 'review', stage: 'intent-revise', status: 'run', summary: '사용자가 요구 수정을 요청함 → 에이전트에게 수정안을 받음' });
        break;
      }
      case 'req-adopt': {
        need('intent_review');
        const d = t.reqs.draft;
        sameRev(body, d, '채택·거절');
        if (d.pending?.status !== 'ready') throw new UserError('결정할 수정안이 없음');
        // 같은 REQ ID라도 다른 수정안의 변경일 수 있다: 화면이 본 수정안의 표가 지금 수정안의 표와 같아야 한다.
        if (!Number.isInteger(body.token) || body.token !== d.pending.token) {
          throw new UserError('화면의 수정안이 지금 수정안이 아님 (다른 화면에서 새 수정안을 받음). 새로 본 뒤 다시 골라야 함');
        }
        const c = d.pending.changes.find((x) => x.id === body.id && x.kind !== 'same');
        if (!c) throw new UserError(`수정안에 없는 변경: ${body.id}`);
        if (typeof body.adopt !== 'boolean') throw new UserError('adopt(true/false)를 보내야 함');
        c.decision = body.adopt ? 'adopt' : 'reject';
        R.applyPending(d);
        R.bump(t);
        this.event(t, { type: 'review', stage: 'intent-revise', status: 'ok', summary: `${c.id} ${R.KIND_KO[c.kind]} ${body.adopt ? '채택' : '거절'}` });
        return t;
      }
      case 'req-change':
        if (!REQ_CHANGE_FROM.has(t.phase)) throw new UserError(`지금 단계(${t.phase})에서는 요구를 바꿀 수 없음`);
        if (t.reqChange) throw new UserError('이미 요구 변경을 기다리는 중');
        t.reqChange = { at: now(), from: t.phase };
        this.event(t, { type: 'review', stage: 'intent', status: 'warn', summary: '요구 변경 요청 — 진행 중인 단계가 끝나면 요구 확인으로 돌아감' });
        break;
      case 'req-change-cancel': {
        // 요구 변경을 없던 일로: 새 버전을 만들지 않고 하던 단계(와 보류한 계획안)로 돌아간다.
        // 수정안 호출이 연속 실패해 막힌 경우에도 쓸 수 있다 (막힘을 풀고 돌아감).
        const blocked = t.phase === 'blocked' && REQ_DRAFT.has(t.blockedFrom);
        if (!REQ_DRAFT.has(t.phase) && !blocked) throw new UserError(`지금 단계(${t.phase})에서는 할 수 없음`);
        const d = t.reqs.draft;
        if (!d?.resume) throw new UserError('요구 변경으로 연 초안이 아님 (취소할 요구 변경이 없음)');
        // 다른 화면이 이 초안을 취소하고 새 변경 초안을 열었을 수 있다: 화면이 본 초안 번호가 같아야 버린다.
        sameRev(body, d, '취소');
        if (blocked) Object.assign(t, { blockReason: null, blockedFrom: null, agentErrors: 0 });
        // 요구 변경 화면(초안·의도 단계)에서 받은 피드백은 검사 없이 들어왔다: 유지되는 승인본에 대조해 거른다.
        this.screenFeedback(t, d, R.approvedReqs(t), R.approvedVersion(t), '요구 변경 취소');
        t.reqs.draft = null;
        t.phase = d.resume.phase;
        t.pendingPlan = d.resume.pendingPlan || null;
        // 변경 중 "다시 이해시키기"로 받은 의도는 승인되지 않았다: 변경 전 의도로 돌리고, 그 대화가 담긴 계획 세션은 끊는다.
        if ('intent' in d.resume) t.intent = d.resume.intent;
        if (d.resume.reintent) {
          t.planSession = null;
          t.reqs.seen = [];
        }
        this.dropStaleSession(t, R.approvedReqs(t));
        this.event(t, { type: 'review', stage: 'intent', status: 'warn', summary: `요구 변경 취소 — 요구 버전 ${R.approvedVersion(t)} 유지, 하던 단계로 돌아감` });
        break;
      }
      case 'plan-approve': {
        need('plan_review');
        const p = t.pendingPlan;
        samePlan(body, p);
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
        samePlan(body, t.pendingPlan);
        if (!text) throw new UserError('무엇을 고칠지 적어야 함');
        if (!body.toIntent) this.checkFeedback(t, text);
        this.addFeedback(t, text);
        const kind = t.pendingPlan.kind;
        t.pendingPlan = null;
        t.phase = body.toIntent ? 'intent' : kind === 'replan' ? 'replanning' : 'planning';
        this.event(t, { type: 'review', stage: 'plan', status: 'fail', summary: body.toIntent ? '사용자가 의도부터 다시 하기로 함' : '사용자가 계획 수정을 요청함' });
        break;
      }
      case 'feedback':
        if (!text) throw new UserError('내용을 적어야 함');
        this.checkFeedback(t, text);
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
      if (END.has(t.phase)) continue;
      if (t.reqChange || (!t.paused && !WAIT.has(t.phase))) {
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
      if (!t) return;
      if (t.reqChange) this.openReqChange(t);
      if (t.paused || WAIT.has(t.phase) || END.has(t.phase)) return;
      await this.step(t);
    }
    throw new Error('단계 전환이 1000회를 넘음 (루프 의심)');
  }

  async step(t) {
    switch (t.phase) {
      case 'intent':
        return this.stepIntent(t);
      case 'intent_revise':
        return this.stepRevise(t);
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
    // 요구 변경 중의 의도 호출: 계획 세션에 승인되지 않은 이해가 섞이므로, 취소하면 그 세션을 끊도록 표시한다.
    const change = t.reqs.draft?.resume;
    if (change) change.reintent = true;
    const fresh = !t.planSession;
    const res = await this.agentCall(t, {
      stage: 'intent',
      prompt: P.intent(t),
      schema: P.INTENT_SCHEMA,
      tools: READ_TOOLS,
      resume: t.planSession,
    });
    if (!res.ok || t.phase !== 'intent') return;
    if (res.sessionId) t.planSession = res.sessionId;
    const reqs = R.cleanReqs(res.output.reqs);
    R.markSeen(t, reqs, fresh);
    const { reqs: _, ...rest } = res.output;
    // basis: 재진술을 쓸 때 에이전트가 낸 요구. 승인본에서 이 중 하나라도 빠지거나 바뀌면 재진술을 계획에 넣지 않는다.
    t.intent = { ...rest, basis: reqs };
    R.openDraft(t, reqs, { resume: t.reqs.draft?.resume || null });
    t.phase = 'intent_review';
    this.event(t, { type: 'review', stage: 'intent', status: 'warn', summary: '의도 확인 대기 — 에이전트가 이해한 내용을 확인해 주세요' });
  }

  /**
   * 자연어 수정 요청 → 에이전트 수정안 → ID별 변경 목록 (모두 미채택). 초안은 사용자가 채택한 변경만큼만 바뀐다.
   * 수정안 호출은 계획 세션을 이어 쓰지 않고 초안 전용 세션(draft.reviseSession)을 쓴다. 그래서 채택하지 않았거나
   * 취소한 제안이 계획 대화에 섞이지 않는다. 호출 중 취소·새 요청이 있으면 token이 달라져 응답을 버린다.
   */
  async stepRevise(t) {
    const d = t.reqs.draft;
    const p = d.pending;
    const token = p.token;
    const base = p.baseItems.filter((r) => r.on).map(({ id, text }) => ({ id, text }));
    const res = await this.agentCall(t, {
      stage: 'intent-revise',
      prompt: P.reviseReqs(t, base, p.request),
      schema: P.REVISE_SCHEMA,
      tools: READ_TOOLS,
      resume: d.reviseSession,
      still: () => t.phase === 'intent_revise' && t.reqs.draft === d && d.pending === p && p.token === token,
    });
    if (!res.ok) return;
    if (res.sessionId) d.reviseSession = res.sessionId;
    const { proposal, changes } = R.proposeChanges(t, base, res.output.reqs);
    Object.assign(p, { status: 'ready', proposal, changes, notes: String(res.output.notes || '').trim(), doneAt: now() });
    R.bump(t);
    t.phase = 'intent_review';
    const n = R.undecided(d).length;
    this.event(t, {
      type: 'review',
      stage: 'intent-revise',
      status: 'warn',
      summary: n ? `수정안 도착 — 변경 ${n}건, 모두 미채택. 하나씩 채택하거나 거절해 주세요` : '수정안 도착 — 바뀐 요구 없음',
    });
  }

  /** 요구 변경 요청을 단계 경계에서 연다: 현재 승인본을 초안으로 놓고 요구 확인 대기로. */
  openReqChange(t) {
    if (END.has(t.phase)) {
      t.reqChange = null;
      this.event(t, { type: 'review', stage: 'intent', status: 'warn', summary: '작업이 이미 끝나 요구 변경을 적용하지 않음' });
      return;
    }
    if (!REQ_CHANGE_AT.has(t.phase)) return; // blocked 등: 재개된 뒤 경계에서 연다
    // intent: 변경 전 의도(재진술·기준 요구). 변경 중 "다시 이해시키기"가 t.intent를 덮어써도 취소하면 이것으로 돌린다.
    const resume = { phase: t.phase, pendingPlan: t.pendingPlan, intent: t.intent };
    const cur = R.approvedReqs(t);
    t.reqChange = null;
    t.pendingPlan = null;
    R.openDraft(t, cur, { resume });
    t.phase = 'intent_review';
    this.event(t, {
      type: 'review',
      stage: 'intent',
      status: 'warn',
      summary: `요구 변경 — 요구 버전 ${R.approvedVersion(t)}을 초안으로 엶. 새 버전을 승인하면 재계획함`,
    });
  }

  /** 계획 세션이 승인본에 없는 요구(삭제·변경 전 문구)를 봤으면 그 세션을 버린다. */
  dropStaleSession(t, items) {
    if (R.seenAllIn(t.reqs.seen, items)) return false;
    t.planSession = null;
    t.reqs.seen = [];
    return true;
  }

  /**
   * 초안을 요구 버전으로 승인하고 다음 단계를 정한다. 내용이 같아도 버전(승인 시각·수정 결정)을 남긴다.
   * 요구 변경으로 연 초안이거나 이미 승인된 계획이 있으면 재계획으로 가서 계획을 다시 승인받는다.
   * (하던 단계로 그대로 돌아가려면 req-change-cancel)
   */
  approveReqs(t, d, items) {
    const diff = R.diffReqs(R.approvedReqs(t), items).filter((c) => c.kind !== 'same');
    if (d.pending) d.revisions.push(R.closePending(d.pending));
    const replan = t.plan.version > 0 || Boolean(d.resume);
    const version = R.approvedVersion(t) + 1;
    this.screenFeedback(t, d, items, version);
    t.reqs.draft = null;
    t.reqs.approved.push({ version, at: now(), items, diff, revisions: d.revisions });
    this.dropStaleSession(t, items);
    if (diff.length) t.docSession = null;
    // 바뀌거나 삭제된 요구에 연결된 항목: 세션을 끊고, 완료 항목은 완료 고정을 풀어 재계획 대상으로 돌린다.
    // reqStale: 그 항목의 제목·검증 명령은 바뀌기 전 요구에 맞춰 쓴 것이라 에이전트 입력에서 내용을 뺀다 (사용자 화면에는 그대로).
    const touched = new Set(diff.filter((c) => c.kind !== 'add').map((c) => c.id));
    const linked = (i) => (i.reqs || []).some((r) => touched.has(r));
    const reopened = [];
    for (const it of t.items) {
      if (!linked(it)) continue;
      if (it.stage === 'done') {
        Object.assign(it, newItem(cleanSpec(it), null));
        reopened.push(it.id);
      }
      it.sessionId = null;
      it.reqStale = true;
    }
    t.pendingPlan = null;
    t.planErrors = null;
    t.planAttempts = 0;
    const summary = R.diffSummary(diff);
    if (replan) {
      const why = `요구가 버전 ${version}으로 승인됨 (${summary})${reopened.length ? ` — 완료 고정을 푼 항목: ${reopened.join(', ')}` : ''}`;
      // 승인 대기 중이던 계획안: 재계획 문맥으로 넘긴다. 바뀌거나 삭제된 요구에 연결된 항목은 내용을 빼도록 표시한다.
      const held = (d.resume?.pendingPlan?.items || t.replan?.held || []).map((i) => (linked(i) ? { ...i, reqStale: true } : i));
      const prev = t.replan;
      // 요구가 바뀌었으면 이전 재계획 사유·실패 이력은 폐기된 요구를 담고 있을 수 있어 에이전트 입력에서 뺀다.
      // 원문은 prior에 남겨 사용자가 볼 수 있게 한다 (기록 탭의 이벤트에도 그대로 있다).
      const keepPrev = !diff.length && prev;
      t.replan = {
        item: keepPrev ? prev.item : null,
        reason: keepPrev && prev.reason ? `${why} / 이전 사유: ${prev.reason}` : why,
        at: now(),
        history: keepPrev ? prev.history || [] : [],
        held: held.length ? held : null,
        prior: diff.length && prev ? { item: prev.item, reason: prev.reason, at: prev.at, history: prev.history || [], prior: prev.prior } : prev?.prior,
      };
      t.phase = 'replanning';
    } else {
      t.phase = 'planning';
    }
    const ids = diff.map((c) => `${c.id} ${R.KIND_KO[c.kind]}`).join(', ');
    this.event(t, {
      type: 'review',
      stage: 'intent',
      status: 'ok',
      summary: `요구 버전 ${version} 승인 (${summary}) → ${replan ? '재계획' : '계획'} 시작`,
      detail: `${ids || '바뀐 요구 없음'}${reopened.length ? `\n완료 고정 해제: ${reopened.join(', ')}` : ''}`,
    });
  }

  async stepPlan(t, kind) {
    const phase = t.phase;
    const frozen = kind === 'replan' ? t.items.filter((i) => i.stage === 'done') : [];
    let prompt = kind === 'replan' ? P.replan(t, frozen) : P.plan(t);
    if (t.planErrors?.length) prompt += P.fixErrors(t.planErrors);
    const fresh = !t.planSession;
    const res = await this.agentCall(t, {
      stage: kind,
      prompt,
      schema: kind === 'replan' ? P.REPLAN_SCHEMA : P.PLAN_SCHEMA,
      tools: READ_TOOLS,
      resume: t.planSession,
    });
    if (!res.ok || t.phase !== phase) return;
    if (res.sessionId) t.planSession = res.sessionId;
    const approved = R.approvedReqs(t);
    R.markSeen(t, approved, fresh);
    const items = (res.output.items || []).map(cleanSpec);
    const errors = validatePlan(items, approved, frozen);
    if (errors.length && (t.planAttempts || 0) < 2) {
      t.planAttempts = (t.planAttempts || 0) + 1;
      // 사용자에게 보이는 기록은 원문 그대로, 에이전트에게 보내는 재시도 이유는 승인본 기준으로 (승인본에 없는 ID를 되풀이하지 않는다)
      const ids = approved.map((r) => r.id).join(', ');
      t.planErrors = errors.map((e) => e.replace(/없는 요구사항 \S+/, `승인본에 없는 요구 ID를 참조함 (쓸 수 있는 ID: ${ids})`));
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
      id: R.newPlanId(t),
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

  /**
   * still: 응답이 왔을 때 이 호출이 아직 유효한지 (없으면 항상 유효). 무효면 응답(성공·실패 모두)을 버리고
   * 작업 상태(오류 횟수, 막힘, 피드백 전달 표시, 진행 표시)를 바꾸지 않는다. 비용만 기록한다.
   */
  async agentCall(t, { stage, item, prompt, schema, tools, resume, still }) {
    // 수정안 호출은 초안 전용 세션이라 계획 대화에 남지 않는다: 여기서 피드백을 쓰면 계획에 전달되지 않고 사라지므로 소모하지 않는다.
    // excluded: 요구 승인 때 폐기된 요구를 가리켜 에이전트 입력에서 뺀 피드백 (사용자 기록에만 남음)
    const fb = stage === 'intent-revise' ? [] : t.feedback.filter((f) => !f.consumed && !f.excluded);
    if (fb.length) {
      prompt += P.feedbackBlock(fb.map((f) => f.text), { reqsLocked: stage !== 'intent' });
      for (const f of fb) Object.assign(f, { consumed: true, consumedAt: now(), consumedBy: stage });
    }
    const cur = { stage, item: item?.id || null, startedAt: now() };
    t.current = cur;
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
    if (t.current === cur) t.current = null;
    t.costUsd = (t.costUsd || 0) + (res.costUsd || 0);
    if (still && !still()) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null });
      this.event(t, {
        type: 'agent',
        stage,
        item: item?.id,
        status: 'warn',
        summary: `${STAGE_KO[stage]} — 취소된 호출의 응답(${res.ok ? '성공' : '실패'})을 버림`,
        costUsd: res.costUsd || 0,
      });
      return { ok: false, stale: true, error: '취소된 호출' };
    }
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

  /**
   * 승인본이 정해진 뒤(초안·의도 확인 단계가 아닐 때) 받는 피드백: 승인본에 없는 요구 ID를 가리키면 받지 않는다.
   * 요구는 피드백이 아니라 "요구 변경"으로만 바꾼다.
   */
  checkFeedback(t, text) {
    if (REQ_DRAFT.has(t.phase) || t.phase === 'intent' || !R.approvedVersion(t)) return;
    const gone = R.foreignRefs(t, text, R.approvedReqs(t));
    if (gone.length) {
      throw new UserError(
        `승인된 요구에 없는 ${gone.join(', ')}를 가리키는 피드백은 받을 수 없음. 요구를 바꾸려면 "요구 변경"을 쓴다. ` +
          '삭제된 요구 때문에 남은 코드를 정리하라는 말이면 ID 없이 내용으로 적는다 (예: "음수 검사 코드는 지워")',
      );
    }
  }

  /**
   * 요구 승인·요구 변경 취소 경계: 아직 전달하지 않은 피드백 중 items(이번 승인본, 취소면 유지되는 승인본)에 없는
   * 요구(ID 또는 폐기된 문구)를 가리키는 글은 에이전트 입력에서 뺀다 (excluded 표시). 글은 사용자 기록에 그대로 남고,
   * 나머지 피드백은 그대로 전달된다. when: 어느 경계에서 뺐는지 ('승인' | '요구 변경 취소').
   */
  screenFeedback(t, d, items, version, when = '승인') {
    // 폐기된 문구: 이전 승인본·초안(해제 행 포함)에 있었지만 이번 승인본에는 없는 요구 문장 (짧은 문장은 오탐이 많아 뺌)
    const live = new Set(items.map((r) => r.text));
    const old = [...t.reqs.approved.flatMap((v) => v.items), ...d.items].map((r) => r.text);
    const goneTexts = [...new Set(old)].filter((x) => x && x.length >= 6 && !live.has(x));
    const dropped = [];
    for (const f of t.feedback) {
      if (f.consumed || f.excluded) continue;
      const ids = R.foreignRefs(t, f.text, items, d.items);
      const texts = goneTexts.filter((x) => f.text.includes(x));
      if (!ids.length && !texts.length) continue;
      f.excluded = { at: now(), version, when, reason: ids.length ? `승인본에 없는 요구 참조: ${ids.join(', ')}` : '폐기된 요구 문구 포함' };
      dropped.push(f);
    }
    if (!dropped.length) return;
    this.event(t, {
      type: 'review',
      stage: 'intent',
      status: 'warn',
      summary: `${when === '승인' ? '' : `${when} — `}대기 중인 피드백 ${dropped.length}건을 에이전트 입력에서 뺌 — ${dropped.map((f) => f.excluded.reason).join(' / ')}`,
      detail: dropped.map((f) => `- ${f.text}`).join('\n'),
    });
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
