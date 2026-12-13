// 오케스트레이터: 앱이 단계마다 에이전트를 호출하고, 관문은 앱이 직접 실행해서 판정한다.
// 에이전트에게는 "다음 단계로", "완료", "승인" 같은 기능이 아예 없다.
//
//  intent ─▶ intent_review ⇄ intent_revise (자연어 수정안)
//  intent_review ─(사용자가 요구 버전 승인)─▶ planning ─▶ plan_review ─(사용자 승인)─▶ running
//  running: 항목마다  implement ─▶ verify ─▶ lint ─▶ reverify ─▶ done
//           어느 관문이든 실패 → implement (실패 +1), 실패 maxFailures회 또는 에이전트 요청 → replanning
//  replanning ─▶ plan_review ─(사용자 재승인)─▶ running
//  running/plan_review/replanning 중 "요구 변경" ─(단계 경계)─▶ intent_review ─(새 버전 승인)─▶ replanning
//  모든 항목 완료 ─▶ docs (문서 템플릿이 지정된 경우) ─▶ accept_review ─(사용자 수락)─▶ done / (반려) rejected
//  어느 단계든 abort ─▶ aborting (자식 프로세스 그룹 종료 대기) ─▶ aborted
//
// M2: 모든 실행(에이전트·관문·문서)은 원본 저장소가 아니라 격리 공간(t.workspace.path)에서 한다. 항목이 통과할 때마다
// 검증본(앱 전용 ref + 패치 파일)을 남기고, 사용자 동작 import로 통과한 변경만 원본 작업 트리에 적용한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as git from './git.js';
import { runCommand } from './gates.js';
import { identify, reapGroup, signalGroup, startOf } from './proc.js';
import * as SB from './sandbox.js';
import { StaleWriteError } from './store.js';
import {
  BUDGET_KEYS,
  DEFAULT_CONFIG,
  checkDiff,
  configErrors,
  docHeadings,
  formatViolations,
  missingHeadings,
  validatePlan,
} from './checks.js';
import * as P from './prompts.js';
import * as R from './reqs.js';
import { baselineOf, isNodeTest, judgeReport, outside, readReport, repoPath, statsLine, withNodeReport } from './testreport.js';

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
  baseline: '시작 기준',
};
const WAIT = new Set(['intent_review', 'plan_review', 'blocked', 'accept_review']);
const END = new Set(['done', 'aborted', 'rejected']);
/** 사용자가 "요구 변경"을 누를 수 있는 단계 */
const REQ_CHANGE_FROM = new Set(['running', 'plan_review', 'replanning', 'accept_review']);
/** 요구 변경 요청이 걸려 있을 때, 단계 경계에서 요구 확인으로 넘어갈 수 있는 단계 */
const REQ_CHANGE_AT = new Set(['running', 'plan_review', 'replanning', 'planning', 'docs', 'accept_review']);
/** M1b 전 완료 화면의 검증 제한 표시 */
export const VERIFY_LIMIT = '케이스 단위 실패→통과 확인은 아직 없음(검증 제한)';
const pad = (n) => String(n).padStart(4, '0');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const safeName = (s) => String(s || 'x').replace(/[^\w.-]/g, '_').slice(0, 60);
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

const BUDGET_KO = { maxItemUsd: '항목당 비용 상한', maxTaskUsd: '작업당 비용 상한' };
/** 비용 상한 입력: 빈 값이면 상한 없음(''), 아니면 0보다 큰 숫자. 잘못된 값은 조용히 버리지 않고 거부한다. */
function parseBudget(k, v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new UserError(`${BUDGET_KO[k]}은 0보다 큰 숫자(USD)여야 함 — 비우면 상한 없음 (${s})`);
  return n;
}
/** 상한 값 → 숫자 (없으면 Infinity) */
/** 항목의 testFiles를 저장소 상대 경로 한 가지 표기로 (`./test/a.js` → `test/a.js`, 중복 제거). 저장된 예전 계획 값에도 적용. */
const testFilesOf = (item) => [...new Set((item.testFiles || []).map(repoPath))];
/** 실제 경로 (없으면 그대로) */
const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};
const capOf = (v) => (typeof v === 'number' && v > 0 ? v : Infinity);
const usd = (n) => `$${(n || 0).toFixed(2)}`;
const capText = (v) => (Number.isFinite(capOf(v)) ? usd(v) : '상한 없음');

const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG);
function pickConfig(input = {}) {
  const out = {};
  for (const k of CONFIG_KEYS) {
    if (input[k] === undefined || input[k] === null) continue;
    const def = DEFAULT_CONFIG[k];
    if (BUDGET_KEYS.includes(k)) {
      out[k] = parseBudget(k, input[k]);
    } else if (typeof def === 'number') {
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
    kind: String(i.kind || '').trim(),
    reqs: (i.reqs || []).map((r) => String(r).trim()),
    acceptance: String(i.acceptance || '').trim(),
    verify: String(i.verify || '').trim(),
    tests: (i.tests || []).map((g) => String(g).trim()).filter(Boolean),
    testFiles: (i.testFiles || []).map((f) => String(f).trim()).filter(Boolean),
    allowProtected: (i.allowProtected || []).map((a) => ({ path: String(a?.path || '').trim(), reason: String(a?.reason || '').trim() })),
  };
}

/**
 * prev: 같은 id로 이어지는 이전 항목. 세션과 함께 항목 시작 시점(baseTree)·그때 잰 테스트 기준(baseline)을 유지한다
 * (재계획 승인 뒤에도 변경 검사와 testFiles 확인이 항목이 처음 시작된 시점을 기준으로 한다). 비용·호출 수도 이어 센다.
 */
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
    baseTree: prev?.baseTree || null,
    baseSeq: prev?.baseSeq || 0,
    baseline: prev?.baseline || null,
    costUsd: prev?.costUsd || 0,
    calls: prev?.calls || 0,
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
  /**
   * sandbox: { bin } 실행 경계 도구 (기본 /usr/bin/sandbox-exec). 쓸 수 없으면 에이전트·관문을 띄우지 않고 막는다 (fail-closed).
   * { testOnlyNoBoundary: true }: 시험 전용 — 경계 없이 띄운다. 경계 도구를 쓸 수 없는 검증 환경에서 가짜 백엔드의
   * 실행기·회귀 시험을 돌리려고만 쓴다. CLI·서버는 이 값을 넘기지 않는다 (운영은 항상 경계 필수).
   */
  constructor({ store, agent, templatesDir, sandbox = {} }) {
    this.store = store;
    this.sandboxBin = sandbox.bin || SB.SANDBOX_BIN;
    this.noBoundary = sandbox.testOnlyNoBoundary === true;
    this.agent = agent;
    this.templatesDir = templatesDir;
    this.active = new Map();
    this.seq = 0;
  }

  /** 에이전트·관문을 실행하는 폴더: 격리 공간 (예전 작업·도구 호출은 원본) */
  dir(t) {
    return t.workspace?.path && !t.workspace.removedAt ? t.workspace.path : t.repo;
  }

  /** 원본 상태 비교에서 뺄 경로: 앱 data 폴더가 원본 안에 있으면 그 상대 경로 */
  originExclude(repo) {
    const rel = path.relative(realOr(repo), this.store.dir);
    return rel && !outside(realOr(repo), this.store.dir) ? [rel.split(path.sep).join('/')] : [];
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
    for (const k of BUDGET_KEYS) config[k] = parseBudget(k, config[k]);
    const cfgErrors = configErrors(config);
    if (cfgErrors.length) throw new UserError(cfgErrors.join(' / '));
    if (config.docTemplate) {
      if (!config.docOutput) throw new UserError('문서 템플릿을 고르면 문서 경로도 지정해야 함');
      this.templatePath(config.docTemplate);
    }
    const rootReal = realOr(root);
    if (!outside(this.store.workDir, rootReal) || this.store.list().some((x) => x.workspace?.path && realOr(x.workspace.path) === rootReal)) {
      throw new UserError('격리 공간은 대상 저장소로 쓸 수 없음 (원본 저장소를 지정한다)');
    }
    const busy = this.store.list().find((x) => x.repo === root && !END.has(x.phase));
    if (busy) throw new UserError(`이 저장소에서 끝나지 않은 작업이 있음: ${busy.title} (중단하거나 끝낸 뒤 시작)`);
    const { model, effort, testAll, lint, lintFix, testReport, maxItemUsd, maxTaskUsd, docTemplate, docOutput } = config;
    // 격리 공간: 원본의 지금 작업 트리(커밋 안 한 변경 포함)로 만든다. 원본 상태는 가져오기 전 확인에 쓴다.
    const id = this.store.newId();
    let made;
    try {
      made = this.makeWorkspace(id, root);
    } catch (e) {
      throw new UserError(`격리 공간을 만들 수 없음: ${e.message}`);
    }
    this.store.setRepoConfig(root, { model, effort, testAll, lint, lintFix, testReport, maxItemUsd, maxTaskUsd, docTemplate, docOutput });
    const t = this.store.create({
      id,
      title: String(fields.title || '').trim() || request.split('\n')[0].slice(0, 60),
      repo: root,
      request,
      config,
      phase: 'intent',
      ...made,
    });
    this.event(t, { type: 'phase', status: 'ok', summary: `작업 생성 → 격리 공간 ${t.workspace.path} → 의도 확인 시작` });
    this.kick(t.id);
    return t;
  }

  act(id, action, body = {}) {
    const t = this.store.get(id);
    if (!t) throw new UserError('작업이 없음');
    if (this.store.takenOver(t)) throw new UserError('재시작한 다른 실행기가 이 작업을 가져감 — 이 실행기에서는 바꿀 수 없음');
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
        this.store.appendApproval(t.id, { action: 'intent-approve', version: R.approvedVersion(t), reqs: items.map((r) => r.id) });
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
      case 'req-change': {
        // 막힘(진행 불가·비용 상한 등)에서도 하던 단계가 요구를 바꿀 수 있는 단계였으면 요구 변경으로 나갈 수 있다 (M0 경로)
        const fromBlock = t.phase === 'blocked' && REQ_CHANGE_FROM.has(t.blockedFrom);
        if (!REQ_CHANGE_FROM.has(t.phase) && !fromBlock) throw new UserError(`지금 단계(${t.phase})에서는 요구를 바꿀 수 없음`);
        if (t.reqChange) throw new UserError('이미 요구 변경을 기다리는 중');
        if (fromBlock) {
          t.phase = t.blockedFrom;
          this.clearBlock(t);
        }
        t.reqChange = { at: now(), from: t.phase };
        this.event(t, { type: 'review', stage: 'intent', status: 'warn', summary: '요구 변경 요청 — 진행 중인 단계가 끝나면 요구 확인으로 돌아감' });
        break;
      }
      case 'block-replan': {
        // 진행 불가(에이전트)나 비용 상한으로 구현 중에 막힌 작업: 사용자가 재계획을 요청한다 (실패 횟수는 그대로)
        if (t.phase !== 'blocked' || t.blockedFrom !== 'running') throw new UserError('구현 중에 막힌 작업에서만 재계획을 요청할 수 있음');
        const it = t.items.find((i) => i.id === t.blockItem) || t.items.find((i) => i.stage !== 'done');
        if (!it) throw new UserError('재계획할 항목이 없음');
        const why = t.blockReason || '';
        t.phase = 'running';
        this.clearBlock(t);
        this.toReplan(t, it, `사용자가 막힘에서 재계획을 요청함 — ${why}`);
        break;
      }
      case 'budget': {
        if (END.has(t.phase)) throw new UserError('이미 끝난 작업');
        const next = {};
        for (const k of BUDGET_KEYS) if (k in body) next[k] = parseBudget(k, body[k]);
        if (!Object.keys(next).length) throw new UserError('바꿀 상한(maxItemUsd, maxTaskUsd)을 보내야 함');
        Object.assign(t.config, next);
        this.event(t, {
          type: 'review',
          status: 'ok',
          summary: `비용 상한 변경 — 항목당 ${capText(t.config.maxItemUsd)} · 작업당 ${capText(t.config.maxTaskUsd)}${t.phase === 'blocked' ? ' (막힘은 "다시 시도"로 풂)' : ''}`,
        });
        return t;
      }
      case 'req-change-cancel': {
        // 요구 변경을 없던 일로: 새 버전을 만들지 않고 하던 단계(와 보류한 계획안)로 돌아간다.
        // 수정안 호출이 연속 실패해 막힌 경우에도 쓸 수 있다 (막힘을 풀고 돌아감).
        const blocked = t.phase === 'blocked' && REQ_DRAFT.has(t.blockedFrom);
        if (!REQ_DRAFT.has(t.phase) && !blocked) throw new UserError(`지금 단계(${t.phase})에서는 할 수 없음`);
        const d = t.reqs.draft;
        if (!d?.resume) throw new UserError('요구 변경으로 연 초안이 아님 (취소할 요구 변경이 없음)');
        // 다른 화면이 이 초안을 취소하고 새 변경 초안을 열었을 수 있다: 화면이 본 초안 번호가 같아야 버린다.
        sameRev(body, d, '취소');
        if (blocked) {
          this.clearBlock(t);
          t.blockedFrom = null;
        }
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
        // 재계획 승인: 진행하던 항목의 미완료 변경을 패치로 보관하고(이미 같은 내용이면 그대로), 다음 항목이 시작되기 전에
        // 격리 공간을 마지막 검증본(없으면 시작) 상태로 되돌린다 (stepRunning → resetWorkspace). 폐기한 변경이 다음 검증본·가져오기에 섞이지 않게.
        if (p.kind === 'replan' && t.workspace && !t.workspace.removedAt) {
          const open = this.openItem(t);
          const from = open?.id || t.replan?.item || 'replan';
          const kept = this.savePartial(t, from, 'replan');
          t.workspace.reset = { at: now(), item: from, partial: kept?.n || null };
        }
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
        this.bump(t); // 새 계획: 이전 계획의 시도에서 늦게 온 응답은 반영하지 않는다
        this.store.appendApproval(t.id, { action: 'plan-approve', version: t.plan.version, kind: p.kind, items: p.items.map((i) => i.id) });
        this.event(t, { type: 'review', stage: p.kind === 'replan' ? 'replan' : 'plan', status: 'ok', summary: `계획 v${t.plan.version} 승인 → 구현 시작 (시도 ${t.attempt})` });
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
        if (END.has(t.phase) || t.phase === 'aborting') throw new UserError('이미 끝났거나 중단 중인 작업');
        t.paused = false;
        if (t.phase === 'blocked') {
          t.phase = t.blockedFrom || 'running';
          this.clearBlock(t);
          t.docAttempts = 0;
          this.bump(t);
        }
        this.event(t, { type: 'phase', status: 'ok', summary: '재개' });
        break;
      case 'abort': {
        if (END.has(t.phase)) throw new UserError('이미 끝난 작업');
        if (t.phase === 'aborting') {
          if (this.isActive(id)) throw new UserError('이미 중단하는 중 (자식 프로세스 종료 대기)');
          // 자식 종료를 확인하지 못해 멈춰 있던 중단: 남은 그룹을 다시 확인하고 마무리한다
          this.event(t, { type: 'phase', status: 'warn', summary: '중단 마무리 다시 시도 — 남은 자식 프로세스 그룹 확인' });
          this.kick(id);
          return t;
        }
        // 순서: 시도 번호를 올림(진행 중인 호출의 응답은 늦은 응답) → 단계를 aborting으로(잠금 유지) → 자식 그룹 종료 신호.
        // 루프가 모든 자식이 끝난 것을 확인한 뒤 finishAbort가 미완료 패치를 남기고 aborted로 바꾼 다음 잠금을 푼다.
        // 종료를 확인하지 못하면 aborting(잠금·기록 유지)에 머물고 사유를 보인다 → 다시 abort로 재확인.
        const abortFrom = t.phase === 'blocked' ? t.blockedFrom : t.phase;
        const abortItem = t.current?.item || (t.phase === 'blocked' ? t.blockItem : null);
        this.bump(t);
        Object.assign(t, { abortFrom, abortItem, phase: 'aborting', paused: false });
        this.store.appendApproval(t.id, { action: 'abort', from: t.abortFrom });
        const entry = this.active.get(id);
        this.event(t, {
          type: 'phase',
          status: 'fail',
          summary: entry ? '사용자가 작업을 중단함 → 진행 중인 자식 프로세스 그룹을 종료하는 중 (끝날 때까지 잠금 유지)' : '사용자가 작업을 중단함',
        });
        if (entry) entry.ctl.abort();
        else if ((t.procs || []).length) this.kick(id); // 기록된 자식 그룹이 남음: 확인·정리 뒤 마무리 (비동기, 그동안 잠금 유지)
        else this.finishAbort(t);
        return t;
      }
      case 'accept':
      case 'reject': {
        need('accept_review');
        if (action === 'reject' && !text) throw new UserError('반려 사유를 적어야 함');
        t.acceptance = { decision: action, text, at: now(), limit: VERIFY_LIMIT, checkpoints: (t.checkpoints || []).length };
        this.store.appendApproval(t.id, { action, text, limit: VERIFY_LIMIT });
        t.phase = action === 'accept' ? 'done' : 'rejected';
        t.doneAt = now();
        this.event(t, {
          type: 'review',
          status: action === 'accept' ? 'ok' : 'fail',
          summary: action === 'accept' ? `사용자 수락 → 작업 완료 (${VERIFY_LIMIT})` : `사용자 반려: ${text}`,
        });
        return t;
      }
      case 'import':
        this.importCheckpoint(t, body);
        return t;
      case 'cleanup':
        this.cleanupWorkspace(t);
        return t;
      default:
        throw new UserError(`알 수 없는 동작: ${action}`);
    }
    this.save(t);
    this.kick(t.id);
    return t;
  }

  /**
   * 서버 재시작 후: 끝나지 않은 작업마다 새 시도 번호를 가져오고(이전 프로세스의 늦은 응답은 상태를 덮지 못함),
   * 이전 실행이 남긴 자식 프로세스 그룹을 종료한 뒤, 진행 중이던 작업을 이어서 돌린다. 중단 도중 죽었으면 중단을 마무리한다.
   */
  resumeAll() {
    for (const t of this.store.list()) {
      if (END.has(t.phase)) continue;
      this.store.claim(t);
      // 이전 실행이 남긴 자식 그룹(t.procs)은 루프 시작 때 확인·종료한다(sweepProcs). 확인하지 못하면 막고 기록·잠금을 유지한다.
      // 중단 도중 죽었으면 루프가 바로 끝나고 finishAbort가 같은 확인 뒤에 마무리한다.
      if (t.phase === 'aborting') {
        this.kick(t.id);
        continue;
      }
      if (t.reqChange || (!t.paused && !WAIT.has(t.phase))) {
        this.event(t, { type: 'phase', status: 'warn', summary: `앱 재시작 → 현재 단계를 다시 실행 (시도 ${t.attempt})` });
        this.kick(t.id);
      } else if ((t.procs || []).length) this.kick(t.id);
      else this.save(t);
    }
  }

  isActive(id) {
    return this.active.has(id);
  }

  /** 진행 중인 루프(중단 마무리 포함)가 끝날 때까지 */
  settled(id) {
    return this.active.get(id)?.promise || Promise.resolve();
  }

  /**
   * 이 작업을 지금 이 실행기가 쥐고 있는가: 재시작한 다른 실행기가 서명된 더 큰 시도 번호로 가져갔으면 false.
   * 같은 실행기 안의 시도 변화(중단·재계획 등)는 메모리 번호로 판정한다(isStale). 서명 없는 lease 변경은 변조로 본다(tamperCheck).
   */
  owns(t) {
    return !this.store.takenOver(t);
  }

  /** 다른 실행기가 가져간 작업이면 격리 공간·앱 상태를 바꾸지 않는다 (늦은 응답 기록만 남김) */
  mustOwn(t) {
    if (!this.owns(t)) throw new StaleWriteError(`작업 ${t.id}: 다른 실행기가 가져간 작업 — 이 실행기는 상태를 바꾸지 않음`);
  }

  /** 시도 번호를 올린다. 디스크의 시도 기록이 앱 밖에서 바뀌어 있으면(서명 없음·틀림) 변조로 남기고 앱 기록으로 덮는다 */
  bump(t) {
    if (this.store.leaseTampered(t)) {
      const msg = '시도 기록(lease.json)이 앱 밖에서 바뀜 (서명 없음·틀림) — 앱 기록으로 덮음';
      t.tamper = [...(t.tamper || []), { at: now(), what: '시도 번호 올림', origin: [], app: [msg] }].slice(-50);
      this.event(t, { type: 'check', status: 'fail', summary: msg });
    }
    return this.store.bump(t);
  }

  // ───────────── 루프 ─────────────

  kick(id) {
    const running = this.active.get(id);
    if (running) {
      running.again = true;
      return running.promise;
    }
    const entry = { again: false, ctl: new AbortController() };
    // 루프는 첫 await 전까지 동기로 돈다(바로 에이전트를 띄울 수 있음): 중단 신호를 찾을 수 있게 먼저 등록한다
    this.active.set(id, entry);
    entry.promise = (async () => {
      try {
        do {
          entry.again = false;
          await this.loop(id);
        } while (entry.again);
      } catch (e) {
        const t = this.store.get(id);
        if (e instanceof StaleWriteError || (t && !this.owns(t))) {
          this.store.appendLate(id, { type: 'save-refused', attempt: t?.attempt, current: this.store.attemptOf(id), error: e.message }, { own: false });
        } else if (t && t.phase !== 'aborting') {
          try {
            this.block(t, `하네스 오류: ${e.message}`);
          } catch {}
        }
      } finally {
        // 중단: 루프가 끝났다 = 모든 자식 프로세스 그룹이 끝났다. 마무리(미완료 패치·aborted)한 뒤에 잠금을 푼다.
        const t = this.store.get(id);
        try {
          if (t?.phase === 'aborting' && this.owns(t)) await this.finishAbort(t);
        } catch (e) {
          console.error(e);
        }
        if (this.active.get(id) === entry) this.active.delete(id);
      }
    })();
    return entry.promise;
  }

  async loop(id) {
    for (let guard = 0; guard < 1000; guard++) {
      const t = this.store.get(id);
      if (!t || !this.owns(t)) return;
      // 남은 자식 그룹 기록(재시작 전 실행, 종료를 확인하지 못한 호출): 확인·종료 전에는 다음 단계를 띄우지 않는다
      if ((t.procs || []).length && t.phase !== 'aborting') {
        const left = await this.sweepProcs(t);
        if (left.length) {
          if (!(t.phase === 'blocked' && t.blockKind === 'procs')) this.block(t, this.procsReason(left), { kind: 'procs' });
          return;
        }
      }
      if (t.phase === 'aborting') return;
      if (!END.has(t.phase)) this.ensureWorkspace(t);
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
    this.bump(t);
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
        // 다시 시작하는 항목: 세션·시작 시점은 새로, 비용·호출 수 기록은 이어 센다
        Object.assign(it, newItem(cleanSpec(it), { costUsd: it.costUsd, calls: it.calls }));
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
    const errors = validatePlan(items, approved, frozen, t.config);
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
    if (t.workspace?.reset && !this.resetWorkspace(t)) return;
    const item = t.items.find((i) => i.stage !== 'done');
    if (!item) {
      if (t.config.docTemplate) {
        t.phase = 'docs';
        this.event(t, { type: 'phase', status: 'ok', summary: '모든 항목 완료 → 문서화' });
      } else this.toAcceptReview(t, '모든 항목 완료');
      return;
    }
    if (item.stage === 'pending') {
      item.stage = 'implement';
      item.startedAt = now();
    }
    if (!item.baseTree) {
      item.baseTree = git.snapshot(this.dir(t));
      item.baseSeq = (t.completions || []).length; // 이 시점 뒤에 완료된 다른 항목의 결과는 itemBase가 경로별로 기준에 넣는다
    }
    // 항목 시작 기준: 전체 테스트를 한 번 돌려 테스트 수·skip·todo·사전 실패를 남긴다 (같은 id로 이어지면 유지)
    if (!item.baseline && t.config.testAll) return this.measureBaseline(t, item);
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

  async measureBaseline(t, item) {
    const cmd = t.config.testAll;
    const r = await this.gate(t, item, 'baseline', cmd, { baseline: true });
    if (r.halt) return;
    // 기준 실행도 같은 작업 트리에서 돈다: 보호 파일·테스트를 바꿨으면 되돌리고 기록한다 (항목 실패로 세지는 않음)
    this.gateEnforce(t, item, 'baseline');
    if (r.report !== undefined) item.baseline = { at: now(), code: r.code, ...baselineOf(r.report), ...(r.report ? {} : { error: r.reportError }) };
    else item.baseline = { at: now(), code: r.code, failed: r.ok ? [] : [`전체 테스트 \`${cmd}\` (${r.timedOut ? '시간 초과' : `exit ${r.code}`})`] };
    this.save(t);
  }

  /**
   * 항목의 변경 검사·복구 기준. 항목 시작 tree(baseTree) 위에, 그 뒤 완료된 다른 항목의 결과를 경로별로 덮는다
   * (재계획으로 이어지는 항목 앞에 새 항목이 들어와 먼저 끝난 경우: 그 결과는 이 항목의 변경이 아니다).
   * from: 경로 → 그 경로의 기준을 준 항목 id
   * 덮은 기준(tree)은 파일 단위 규칙(테스트·보호 파일)의 판정과 복구에만 쓴다. 우회 표시는 줄 단위라, 앞 항목이 같은 파일의
   * 다른 줄만 고쳐도 이 항목이 남긴 표시가 기준에 묻히지 않게 항목의 원래 시작 tree(lines)와 비교한다
   * (앞 항목이 새로 넣은 우회 표시는 그 항목의 검사에서 이미 막혔으므로 여기서 남는 것은 이 항목 몫이다).
   */
  itemBase(t, item) {
    const later = (t.completions || []).slice(item.baseSeq || 0).filter((c) => c.item !== item.id);
    if (!item.baseTree || !later.length) return { tree: item.baseTree, lines: item.baseTree, from: new Map() };
    const { tree, paths } = git.overlay(this.dir(t), item.baseTree, later);
    return { tree, lines: item.baseTree, from: new Map([...paths].map(([p, n]) => [p, later[n].item])) };
  }

  /** 항목의 기준(itemBase)으로 변경 검사·복구 */
  itemEnforce(t, item, stage, after = git.snapshot(this.dir(t))) {
    const b = this.itemBase(t, item);
    return this.enforce(t, item, stage, b.tree, after, null, b.lines);
  }

  /** 관문 명령 뒤 변경 검사: 명령이 바꾼 보호 파일·테스트·우회 표시를 되돌린다 (명령 성공 여부와 무관) */
  gateEnforce(t, item, stage) {
    return this.itemEnforce(t, item, stage);
  }

  async doImplement(t, item) {
    const before = git.snapshot(this.dir(t));
    const res = await this.agentCall(t, {
      stage: 'implement',
      item,
      prompt: P.implement(t, item),
      schema: P.IMPLEMENT_SCHEMA,
      tools: EDIT_TOOLS,
      resume: item.sessionId,
    });
    if (res.skipped || res.halt) return; // 비용 상한(호출 안 함) · 늦은 응답 · 원본/앱 상태 변경 검출
    const after = git.snapshot(this.dir(t));
    // 호출이 실패로 끝나도 그동안 바꾼 것은 검사해 되돌린다
    const violations = this.itemEnforce(t, item, 'implement', after);
    if (!res.ok || t.phase !== 'running') {
      if (violations.length) this.noteViolations(item, 'implement', violations);
      return;
    }
    if (res.sessionId) item.sessionId = res.sessionId;
    item.resetNote = null;
    if (res.output.blocked) {
      const reason = String(res.output.blockedReason || '').trim();
      if (!reason) {
        this.fail(t, item, 'implement', '진행 불가(blocked)를 알렸지만 사유(blockedReason)가 없음 — 무엇이 왜 불가능한지 적어야 함');
        return;
      }
      // 실패 횟수를 올리지 않고 멈춘다. 사용자가 요구 변경 / 재계획 / 그대로 재시도 중에서 고른다.
      item.lastBlocked = { at: now(), reason };
      const undone = violations.length ? ` (규칙 위반 ${violations.length}건은 처리함)` : '';
      this.block(t, `${item.id} 진행 불가 — 에이전트: ${reason}${undone}`, { kind: 'agent', item: item.id });
      return;
    }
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
    // 계획의 testFiles: 저장소에 있고, 이 항목에서 만들었거나 항목 시작 때 이미 있던 파일이어야 한다 (검증 전과 완료 때 확인)
    if (stage === 'verify') {
      const { problems } = this.checkTestFiles(t, item);
      if (problems.length) return this.failTestFiles(t, item, stage, problems);
    }
    const judge = t.config.testReport === 'node' ? { testFiles: testFilesOf(item), full: stage === 'reverify' && cmd === t.config.testAll } : null;
    const r = await this.gate(t, item, stage, cmd, { judge });
    if (r.halt) return;
    // 검증 명령도 작업 트리를 바꿀 수 있다 (스냅샷 갱신, package.json 수정 등): 성공 여부와 무관하게 검사·복구
    const violations = this.gateEnforce(t, item, stage);
    if (violations.length) {
      const gateRes = r.ok ? '' : `\n(명령 자체도 실패: \`${cmd}\` → ${r.timedOut ? '시간 초과' : `exit ${r.code}`})`;
      this.fail(t, item, stage, `${STAGE_KO[stage]} 명령 뒤 규칙 위반:\n${formatViolations(violations)}${gateRes}`);
      return;
    }
    if (r.ok) {
      if (next === 'done') {
        const { problems, evidence } = this.checkTestFiles(t, item);
        if (problems.length) return this.failTestFiles(t, item, stage, problems);
        item.testEvidence = evidence;
      }
      item.marks[stage] = 'ok';
      item.stage = next;
      if (next === 'done') {
        item.doneAt = now();
        const tree = git.snapshot(this.dir(t));
        // 완료 결과: 이 항목보다 먼저 시작해 나중에 이어지는 항목(재계획)의 변경 검사 기준이 된다 (itemBase)
        t.completions = [...(t.completions || []), { item: item.id, at: item.doneAt, from: this.itemBase(t, item).tree, to: tree }];
        // 검증본: 돌아갈 지점 (격리 공간의 앱 전용 ref + 패치 파일)
        this.addCheckpoint(t, item.id, item.title, tree);
        const ev = (item.testEvidence || []).map((e) => `- ${e.file}: ${e.how}`).join('\n');
        this.event(t, { type: 'phase', item: item.id, status: 'ok', summary: `${item.id} 완료`, detail: ev ? `테스트 파일 (testFiles):\n${ev}` : undefined });
        return;
      }
      this.save(t);
      return;
    }
    const judged = r.verdict && !r.verdict.ok ? `\n실행 보고 판정 실패:\n${r.verdict.problems.map((p) => `- ${p}`).join('\n')}` : '';
    this.fail(t, item, stage, `${STAGE_KO[stage]} 실패: \`${cmd}\` → ${r.timedOut ? '시간 초과' : `exit ${r.code}`}${judged}\n${r.tail.slice(-3000)}`);
  }

  /** testFiles 확인. problems: 실패 사유, evidence: 파일별로 새로 만들었는지 기존 테스트를 재사용했는지 */
  checkTestFiles(t, item) {
    const files = testFilesOf(item);
    if (!files.length) return { problems: [], evidence: [] };
    const tree = git.snapshot(this.dir(t));
    const base = this.itemBase(t, item);
    const changed = new Set(git.changes(this.dir(t), base.tree, tree).map((c) => c.path));
    const problems = [];
    const evidence = [];
    let repoReal = this.dir(t);
    try {
      repoReal = fs.realpathSync(this.dir(t));
    } catch {}
    for (const f of files) {
      const abs = path.join(this.dir(t), f);
      let st = null;
      let real = null;
      try {
        st = fs.lstatSync(abs); // 링크 자체를 본다 (따라가지 않음)
        real = fs.realpathSync(abs); // 부모 경로의 링크까지 따라간 실제 위치
      } catch {}
      if (!st || !real) problems.push(`${f}: 파일이 없음 (계획에 경로만 적고 만들지 않음)`);
      else if (outside(repoReal, real)) problems.push(`${f}: 실제 위치가 저장소 밖 (링크된 경로: ${real}) — 저장소에 남는 테스트가 아님`);
      else if (st.isSymbolicLink()) problems.push(`${f}: 심볼릭 링크는 테스트 파일로 인정하지 않음 — 링크가 아닌 파일 경로를 적는다`);
      else if (!st.isFile()) problems.push(`${f}: 일반 파일이 아님 (디렉터리 등) — testFiles에는 테스트 파일 경로를 하나씩 적는다`);
      else if (!git.isFile(this.dir(t), tree, f)) problems.push(`${f}: 저장소에 남지 않는 파일 (.gitignore로 무시되거나 파일이 아님)`);
      else if (changed.has(f)) evidence.push({ file: f, how: '이 항목에서 추가·변경' });
      else if (git.isFile(this.dir(t), base.tree, f)) {
        const by = base.from.get(f);
        evidence.push({ file: f, how: by ? `기존 테스트 재사용 (앞선 항목 ${by} 완료 때 있던 파일)` : '기존 테스트 재사용 (항목 시작 때 있던 파일)' });
      } else problems.push(`${f}: 이 항목의 변경분에도 항목 시작 시점에도 없음`);
    }
    return { problems, evidence };
  }

  failTestFiles(t, item, stage, problems) {
    this.fail(t, item, stage, `테스트 파일 확인 실패 (계획의 testFiles):\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }

  async doLint(t, item) {
    const c = t.config;
    if (c.lintFix && !item.lintFixed) {
      if ((await this.gate(t, item, 'lint', c.lintFix, { soft: true })).halt) return;
      item.lintFixed = true;
      // 자동 수정 명령도 변경 검사를 받는다 (우회 표시를 넣거나 보호 파일을 고치는 수정기)
      const v = this.gateEnforce(t, item, 'lint');
      if (v.length) {
        this.fail(t, item, 'lint', `린트 자동 수정 명령(\`${c.lintFix}\`) 뒤 규칙 위반:\n${formatViolations(v)}`);
        return;
      }
    }
    if (!c.lint) {
      item.marks.lint = 'skip';
      item.stage = 'reverify';
      item.lintFixed = false;
      this.save(t);
      return;
    }
    const r = await this.gate(t, item, 'lint', c.lint);
    if (r.halt) return;
    const lv = this.gateEnforce(t, item, 'lint');
    if (lv.length) {
      this.fail(t, item, 'lint', `린트 명령(\`${c.lint}\`) 뒤 규칙 위반:\n${formatViolations(lv)}`);
      return;
    }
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
    if (res.skipped || res.halt) return;
    const violations = this.gateEnforce(t, item, 'lint-fix');
    if (!res.ok || t.phase !== 'running') {
      if (violations.length) this.noteViolations(item, 'lint', violations);
      return;
    }
    item.lintAttempts = (item.lintAttempts || 0) + 1;
    if (res.sessionId) item.sessionId = res.sessionId;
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
    const before = git.snapshot(this.dir(t));
    const res = await this.agentCall(t, {
      stage: 'docs',
      prompt: P.docs(t, template, t.docFailure),
      schema: P.SUMMARY_SCHEMA,
      tools: EDIT_TOOLS,
      resume: t.docSession,
    });
    if (res.skipped || res.halt) return;
    // 실패한 호출이 바꾼 것도 문서 범위 검사로 되돌린다
    this.enforce(t, null, 'docs', before, git.snapshot(this.dir(t)), [c.docOutput]);
    if (!res.ok || t.phase !== 'docs') return;
    if (res.sessionId) t.docSession = res.sessionId;
    const file = path.join(this.dir(t), c.docOutput);
    const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const missing = content ? missingHeadings(content, required) : required;
    const problem = !content ? `${c.docOutput} 파일이 없음` : missing.length ? `템플릿 제목 누락: ${missing.join(', ')}` : '';
    if (!problem) {
      this.event(t, { type: 'check', stage: 'docs', status: 'ok', summary: `${c.docOutput} 문서 검사 통과` });
      this.addCheckpoint(t, 'docs', `문서 ${c.docOutput}`, git.snapshot(this.dir(t)));
      this.toAcceptReview(t, '문서 검사 통과');
      return;
    }
    t.docAttempts = (t.docAttempts || 0) + 1;
    t.docFailure = problem;
    this.event(t, { type: 'check', stage: 'docs', status: 'fail', summary: `문서 검사 실패 (${t.docAttempts}/3): ${problem}` });
    if (t.docAttempts >= 3) this.block(t, `문서 검사 3회 실패: ${problem}`);
  }

  // ───────────── M2: 격리 공간·검증본·미완료 패치·중단·가져오기 ─────────────

  /**
   * 격리 공간을 만든다: 원본의 지금 작업 트리(앱 data가 원본 안이면 그 폴더는 뺌)를 startTree로 기록하고,
   * 원본 밖 폴더(<data>/work/<id>, data가 원본 안이면 시스템 임시 폴더)에 복제해 그 상태로 채운다.
   * 돌려주는 값: { workspace, origin } (작업에 그대로 넣는다)
   */
  makeWorkspace(id, repo) {
    const exclude = this.originExclude(repo);
    const origin = { ...git.state(repo, { exclude }), exclude, at: now() };
    const repoReal = realOr(repo);
    let dir = path.join(this.store.workDir, id);
    if (!outside(repoReal, this.store.workDir)) dir = fs.mkdtempSync(path.join(realOr(os.tmpdir()), `logpose-work-${id}-`));
    fs.rmSync(dir, { recursive: true, force: true });
    const { head } = git.createWorkspace(repo, dir, origin.tree);
    const ws = realOr(dir);
    // 시작 커밋: 원본 HEAD 위에 작업 시작 때의 작업 트리 (같으면 HEAD 그대로). 검증본 커밋의 첫 부모, 전용 브랜치 인계의 바탕.
    const headTree = head ? git.refSha(ws, `${head}^{tree}`) : null;
    const startCommit = headTree === origin.tree ? head : git.commitTree(ws, origin.tree, [head], 'logpose: 작업 시작 때 작업 트리 (커밋하지 않은 변경 포함)');
    git.updateRef(ws, 'refs/logpose/start', startCommit);
    return { workspace: { path: ws, at: now(), startTree: origin.tree, startCommit, head }, origin, checkpoints: [], partials: [], imports: [] };
  }

  /** 예전 작업(격리 공간 없이 만든 작업): 처음 돌 때 지금 원본 상태로 만든다 */
  ensureWorkspace(t) {
    if (t.workspace) return;
    const made = this.makeWorkspace(t.id, t.repo);
    Object.assign(t, made);
    this.event(t, { type: 'phase', status: 'warn', summary: `격리 공간이 없는 예전 작업 → 지금 원본 상태로 격리 공간을 만듦 (${t.workspace.path})` });
  }

  /** 진행 중인 항목 (시작한, 끝나지 않은 첫 항목) */
  openItem(t) {
    return t.items.find((i) => i.stage !== 'done' && i.stage !== 'pending') || null;
  }

  /** 검증본 기준 tree: 마지막 검증본, 없으면 작업 시작 때 */
  lastTree(t) {
    return (t.checkpoints || []).at(-1)?.tree || t.workspace?.startTree;
  }

  /** 항목 통과 → 검증본: 격리 공간에 커밋 객체 + 앱 전용 ref, data에 패치 파일 (누적·항목) */
  addCheckpoint(t, itemId, title, tree) {
    if (!t.workspace || t.workspace.removedAt) return null;
    this.mustOwn(t);
    const ws = this.dir(t);
    const prev = (t.checkpoints || []).at(-1);
    const n = (t.checkpoints || []).length + 1;
    const name = `${pad(n)}-${safeName(itemId)}`;
    const commit = git.commitTree(ws, tree, [prev?.commit || t.workspace.startCommit], `logpose ${itemId}: ${title || ''}`.trim());
    const ref = `refs/logpose/checkpoints/${name}`;
    git.updateRef(ws, ref, commit);
    const start = t.workspace.startTree;
    const from = prev?.tree || start;
    const files = { all: `checkpoints/${name}.patch`, item: `checkpoints/${name}.item.patch` };
    const all = git.diffPatch(ws, start, tree);
    const one = git.diffPatch(ws, from, tree);
    this.store.writeFile(this.store.taskFile(t.id, files.all), all);
    this.store.writeFile(this.store.taskFile(t.id, files.item), one);
    // 패치 무결성: 내보내기·표시 전에 이 해시와 대조한다 (from: 항목 패치의 기준 tree, 다시 만들 때 씀)
    const hash = { all: sha256(all), item: sha256(one) };
    const cp = { n, item: itemId, title, at: now(), tree, commit, ref, from, files: git.changes(ws, from, tree), filesAll: git.changes(ws, start, tree), patch: files, hash };
    t.checkpoints = [...(t.checkpoints || []), cp];
    this.event(t, { type: 'checkpoint', item: itemId, status: 'ok', summary: `검증본 ${n} 저장 (${itemId}) — 변경 ${cp.files.length}개, 시작 대비 ${cp.filesAll.length}개`, detail: `ref ${ref}\ncommit ${commit}` });
    return cp;
  }

  /** 미완료 변경 보관: 마지막 검증본 대비 격리 공간 diff를 패치 파일로 (변경이 없거나 직전 보관본과 같으면 생략) */
  savePartial(t, itemId, reason) {
    if (!t.workspace || t.workspace.removedAt || !fs.existsSync(this.dir(t))) return null;
    this.mustOwn(t);
    const ws = this.dir(t);
    const tree = git.snapshot(ws);
    const baseTree = this.lastTree(t);
    if (tree === baseTree) return null;
    const prev = (t.partials || []).at(-1);
    if (prev && prev.tree === tree && prev.item === itemId) {
      // 같은 내용이라 다시 보관하지 않음: 기존 패치가 온전한지 확인하고(되살림), 되살릴 수 없으면 새로 보관한다
      if (this.ensurePatch(t, 'partial', prev).ok) return null;
    }
    const n = (t.partials || []).length + 1;
    const file = `partials/${pad(n)}-${safeName(itemId)}-${reason}.patch`;
    const bytes = git.diffPatch(ws, baseTree, tree);
    this.store.writeFile(this.store.taskFile(t.id, file), bytes);
    const base = (t.checkpoints || []).at(-1)?.n || 0;
    const entry = { n, item: itemId, reason, at: now(), base, baseTree, tree, files: git.changes(ws, baseTree, tree), patch: file, hash: sha256(bytes) };
    t.partials = [...(t.partials || []), entry];
    const why = { abort: '중단', blocked: '막힘', replan: '재계획' }[reason] || reason;
    this.event(t, { type: 'checkpoint', item: itemId, status: 'warn', summary: `미완료 패치 ${n} 보관 (${itemId}, ${why}) — ${base ? `검증본 ${base}` : '작업 시작'} 대비 변경 ${entry.files.length}개` });
    return entry;
  }

  /** 마지막 항목(과 문서) 뒤: 사용자 수락 대기. M1b 전이라 검증 제한을 함께 보인다 */
  toAcceptReview(t, why) {
    t.phase = 'accept_review';
    t.checkedAt = now();
    this.event(t, { type: 'phase', status: 'warn', summary: `${why} → 사용자 수락 대기 — ${VERIFY_LIMIT}` });
  }

  /**
   * 중단 마무리: 모든 자식 프로세스 그룹이 끝난 뒤에 부른다 (루프가 끝났거나 진행 중인 호출이 없을 때).
   * 남은 그룹이 있으면(기록 기준) 강제로 종료하고, 미완료 패치를 남긴 뒤 aborted로 바꾼다. 잠금은 이 다음에 풀린다.
   */
  finishAbort(t) {
    if ((t.procs || []).length) return this.finishAbortAfterSweep(t);
    return this.finalizeAbort(t);
  }

  /** 기록된 자식 그룹을 확인·종료한 뒤 마무리. 확인하지 못한 그룹이 남으면 aborting(잠금·기록 유지)에 머문다 */
  async finishAbortAfterSweep(t) {
    const left = await this.sweepProcs(t, '중단 중 남은');
    if (left.length) {
      const reason = this.procsReason(left);
      t.abortWait = { at: now(), reason, pgids: left.map((p) => p.pgid) };
      this.event(t, { type: 'phase', status: 'fail', summary: `중단을 마치지 못함 — ${reason} (다시 "중단"을 누르면 다시 확인)` });
      return false;
    }
    this.finalizeAbort(t);
    return true;
  }

  finalizeAbort(t) {
    t.abortWait = null;
    const from = t.abortFrom;
    const it = from === 'running' ? t.items.find((i) => i.id === t.abortItem) || this.openItem(t) : null;
    try {
      if (it) this.savePartial(t, it.id, 'abort');
      else if (from === 'docs') this.savePartial(t, 'docs', 'abort');
    } catch (e) {
      this.event(t, { type: 'check', status: 'fail', summary: `미완료 패치를 저장하지 못함: ${e.message}` });
    }
    t.current = null;
    t.phase = 'aborted';
    t.abortedAt = now();
    this.event(t, {
      type: 'phase',
      status: 'fail',
      summary: '중단 완료 — 자식 프로세스 종료 확인 → 잠금 해제',
    });
    return true;
  }

  /**
   * 기록된 자식 그룹(t.procs)을 확인한다: 없어졌으면 기록을 지우고, 우리 그룹이 남아 있으면 SIGKILL 뒤 사라질 때까지 기다리고,
   * 우리 것인지 확인할 수 없으면(ps를 쓸 수 없음 등) 신호를 보내지 않는다. 확인하지 못한 기록을 돌려준다(기록은 유지).
   */
  async sweepProcs(t, who = '이전 실행이 남긴') {
    const list = t.procs || [];
    if (!list.length) return [];
    const left = [];
    let killed = 0;
    const roots = t.workspace?.path ? [realOr(t.workspace.path)] : [];
    for (const p of list) {
      const { state, why } = identify(p, { roots });
      if (state === 'gone') continue;
      if (state === 'unknown') {
        left.push({ ...p, unknown: true, why });
        continue;
      }
      signalGroup(p.pgid, 'SIGKILL');
      killed += 1;
      if (!(await reapGroup(p.pgid))) left.push({ ...p, unknown: false, why: `${why} — SIGKILL 뒤에도 남음` });
    }
    t.procs = left;
    if (killed) this.event(t, { type: 'phase', status: 'warn', summary: `${who} 자식 프로세스 ${killed}개 종료 (기록 ${list.length}건)` });
    else this.save(t);
    return left;
  }

  procsReason(left) {
    const unknown = left.filter((p) => p.unknown);
    return (
      `자식 프로세스 그룹 ${left.map((p) => `${p.pgid}(${p.kind})`).join(', ')}의 종료를 확인하지 못함 — ` +
      (unknown.length ? '우리 그룹인지 확인할 수 없어 신호를 보내지 않음' : 'SIGKILL 뒤에도 남아 있음') +
      ` → 기록·잠금 유지 [${left.map((p) => p.why).filter(Boolean).join(' / ')}]`
    );
  }

  /**
   * 재계획 승인 뒤 첫 항목 전: 격리 공간을 마지막 검증본(없으면 시작) 상태로 되돌린다. 되돌리기 전에 지금 변경이 미완료 패치로
   * 남아 있는지(파일까지) 확인하고, 없으면 지금 보관한다. 보관하지 못하면 되돌리지 않고 막는다.
   * 이어지는 항목(같은 id)의 세션에는 되돌렸다는 사실을 다음 구현 프롬프트로 알린다(resetNote).
   */
  resetWorkspace(t) {
    this.mustOwn(t);
    const r = t.workspace.reset;
    const ws = this.dir(t);
    const target = this.lastTree(t);
    const cur = git.snapshot(ws);
    if (cur !== target) {
      // 지금 변경을 담은 미완료 패치가 기록한 해시대로 온전해야(또는 되살린 뒤) 되돌린다
      let kept = (t.partials || []).findLast((p) => p.tree === cur) || null;
      let check = kept ? this.ensurePatch(t, 'partial', kept) : null;
      if (!kept) {
        kept = this.savePartial(t, r.item || 'replan', 'replan');
        check = kept ? this.ensurePatch(t, 'partial', kept) : { ok: false, reason: '미완료 변경을 패치로 보관하지 못함' };
      }
      if (!check.ok) {
        this.block(t, `${check.reason} — 재계획 전 미완료 변경의 복구 원본이 격리 공간뿐이라 되돌리지 않음 (패치를 확인한 뒤 다시 시도)`);
        return false;
      }
      git.resetTree(ws, cur, target);
      const after = git.snapshot(ws);
      if (after !== target) {
        this.block(t, `격리 공간을 검증본 상태로 되돌리지 못함 (기대 ${target.slice(0, 10)}, 지금 ${after.slice(0, 10)})`);
        return false;
      }
      const cp = (t.checkpoints || []).at(-1);
      for (const i of t.items) {
        if (i.stage !== 'done' && i.sessionId) i.resetNote = `재계획 승인으로 이 항목의 이전 미완료 변경을 되돌렸다 (미완료 패치 ${kept.n}에 보관). 격리 공간의 지금 파일을 다시 읽고 구현한다.`;
      }
      t.workspace.reset = null;
      this.event(t, {
        type: 'checkpoint',
        status: 'warn',
        summary: `재계획 승인 → 격리 공간을 ${cp ? `검증본 ${cp.n}(${cp.item})` : '작업 시작'} 상태로 되돌림 — 미완료 변경은 미완료 패치 ${kept.n}에만 남음 (검증본·가져오기에 들어가지 않음)`,
      });
      return true;
    }
    t.workspace.reset = null;
    this.save(t);
    return true;
  }

  /** 검증본 고르기: n(번호) 또는 'last' */
  pickCheckpoint(t, which) {
    const list = t.checkpoints || [];
    if (!list.length) throw new UserError('가져올 검증본이 없음 (통과한 항목이 없음)');
    if (which === undefined || which === null || which === '' || which === 'last') return list.at(-1);
    const cp = list.find((c) => c.n === Number(which));
    if (!cp) throw new UserError(`없는 검증본: ${which}`);
    return cp;
  }

  /**
   * 가져오기: 검증본 하나(또는 마지막)의 통과한 변경만 원본에 적용한다.
   * 적용 전 확인: 원본의 HEAD·브랜치·index·작업 트리가 작업 시작 때(가져온 뒤면 가져온 상태)와 같은가.
   * 다르거나 패치가 깨끗이 적용되지 않으면 아무것도 쓰지 않고 거부한다 (git apply는 전부 적용하거나 하나도 하지 않음).
   * mode 'patch'(기본): 작업 트리 파일만 바꾼다 (index·HEAD 불변). 'branch': logpose/<작업> 브랜치에 커밋 (현재 브랜치·작업 트리 불변).
   */
  importCheckpoint(t, body = {}) {
    if (this.isActive(t.id)) throw new UserError('진행 중인 단계가 있어 가져올 수 없음 (끝나거나 멈춘 뒤에)');
    if (t.phase === 'aborting') throw new UserError('중단하는 중');
    const cp = this.pickCheckpoint(t, body.checkpoint);
    if (!t.workspace || t.workspace.removedAt || !fs.existsSync(t.workspace.path)) {
      throw new UserError('격리 공간을 정리함 — 가져올 수 없음. 내보낸 패치 파일을 직접 적용한다');
    }
    const mode = body.mode || 'patch';
    if (!['patch', 'branch'].includes(mode)) throw new UserError(`가져오기 방식은 patch 또는 branch: ${mode}`);
    if (body.cleanup && !END.has(t.phase)) throw new UserError('격리 공간 정리는 끝난 작업에서만 (수락·반려·중단 뒤)');
    // 수정 3차: 함께 요청한 정리의 선행 조건(패치 복구 가능성 포함)은 원본에 쓰기 전에 확인한다 — 실패하면 아무것도 적용하지 않음
    if (body.cleanup) {
      const why = this.cleanupBlockers(t);
      if (why) {
        this.save(t);
        throw new UserError(`${why} — 함께 요청한 격리 공간 정리를 할 수 없어 가져오지 않음 (원본 그대로). 정리 없이 가져오거나 패치를 확인한 뒤 다시`);
      }
    }
    const ws = t.workspace.path;
    const expected = t.origin;
    const cur = git.state(t.repo, { exclude: expected.exclude || [] });
    const diff = git.stateDiff(t.repo, expected, cur);
    if (diff.length) throw new UserError(`원본 저장소가 작업 시작 때(또는 마지막 가져오기 때)와 다름 — 적용하지 않음: ${diff.join(' / ')}`);
    const rec = { at: now(), checkpoint: cp.n, item: cp.item, mode, tree: cp.tree };
    // 검증본 커밋·ref 확인: 기록한 커밋이 기록한 tree를 가리키는지 (격리 공간의 ref가 바뀌었으면 기록한 커밋으로 되돌린다)
    if (git.refSha(ws, `${cp.commit}^{tree}`) !== cp.tree) throw new UserError(`검증본 ${cp.n}의 커밋이 기록한 tree와 다름 — 가져오지 않음`);
    if (git.refSha(ws, cp.ref) !== cp.commit) git.updateRef(ws, cp.ref, cp.commit);
    if (mode === 'patch') {
      const base = expected.applied || t.workspace.startTree;
      const patch = git.diffPatch(ws, base, cp.tree); // 바이트 그대로 (Buffer)
      // 격리된 후보: 지금 원본 tree에 패치를 임시 index로만 적용해 결과가 고른 검증본 tree와 정확히 같은지 먼저 본다
      const cand = this.candidateTree(t.repo, cur.tree, patch);
      if (!cand.ok) throw new UserError(`패치를 깨끗이 적용할 수 없음 — 적용하지 않음 (원본 그대로): ${cand.error}`);
      if (cand.tree !== cp.tree) throw new UserError(`적용 결과가 검증본 ${cp.n}과 다름 (후보 ${cand.tree.slice(0, 10)} ≠ ${cp.tree.slice(0, 10)}) — 적용하지 않음 (원본 그대로)`);
      const chk = git.applyPatch(t.repo, patch, { check: true });
      if (!chk.ok) throw new UserError(`패치를 깨끗이 적용할 수 없음 — 적용하지 않음 (원본 그대로): ${chk.error}`);
      const res = git.applyPatch(t.repo, patch);
      if (!res.ok) throw new UserError(`패치 적용 실패 (git apply는 부분 적용하지 않음): ${res.error}`);
      const after = git.state(t.repo, { exclude: expected.exclude || [] });
      rec.files = git.changes(ws, base, cp.tree);
      rec.matches = after.tree === cp.tree;
      if (!rec.matches) {
        // 후보는 맞았는데 실제 작업 트리 결과가 다름 (적용 중 원본이 바뀜 등): 되돌리고 실패로 남긴다
        const back = git.applyPatch(t.repo, patch, { reverse: true });
        const now2 = git.state(t.repo, { exclude: expected.exclude || [] });
        this.event(t, {
          type: 'review',
          status: 'fail',
          summary: `가져오기 실패: 적용 뒤 원본 작업 트리가 검증본 ${cp.n}과 다름 → ${back.ok && now2.tree === cur.tree ? '적용을 되돌림 (원본 그대로)' : `되돌리지 못함 — 원본을 확인해야 함: ${back.error || git.stateDiff(t.repo, cur, now2).join(' / ')}`}`,
        });
        throw new UserError(`적용 결과가 검증본 ${cp.n}과 달라 가져오기를 기록하지 않음`);
      }
      if (after.head !== cur.head || after.branch !== cur.branch || after.index !== cur.index) rec.warning = '가져오기 뒤 HEAD·브랜치·index가 달라짐';
      t.origin = { ...expected, ...after, exclude: expected.exclude, applied: cp.tree };
    } else {
      const name = `logpose/${t.id}`;
      const ref = `refs/heads/${name}`;
      const existing = git.refSha(t.repo, ref);
      const ours = (t.imports || []).some((i) => i.branch === name && i.commit === existing);
      if (existing && !ours) throw new UserError(`브랜치 ${name}가 이미 있음 (이 작업이 만든 것이 아님) — 덮지 않음`);
      git.fetchBranch(t.repo, ws, cp.ref, ref);
      const after = git.state(t.repo, { exclude: expected.exclude || [] });
      if (git.stateDiff(t.repo, cur, after).length) rec.warning = `브랜치 인계 뒤 원본 상태가 달라짐: ${git.stateDiff(t.repo, cur, after).join(' / ')}`;
      Object.assign(rec, { branch: name, commit: git.refSha(t.repo, ref) });
    }
    t.imports = [...(t.imports || []), rec];
    this.store.appendApproval(t.id, { action: 'import', checkpoint: cp.n, item: cp.item, mode, branch: rec.branch });
    this.event(t, {
      type: 'review',
      status: rec.warning ? 'warn' : 'ok',
      summary:
        mode === 'patch'
          ? `가져오기: 검증본 ${cp.n}(${cp.item})의 변경 ${rec.files.length}개를 원본 작업 트리에 적용 (index·HEAD 그대로)${rec.warning ? ` — ${rec.warning}` : ''}`
          : `가져오기: 검증본 ${cp.n}(${cp.item})을 브랜치 ${rec.branch}로 인계 (현재 브랜치·작업 트리 그대로)${rec.warning ? ` — ${rec.warning}` : ''}`,
    });
    if (body.cleanup) {
      // 적용은 끝났다: 정리가 실패해도 가져오기는 성공으로 남기고, 정리 결과를 기록·응답에 함께 남긴다
      try {
        this.cleanupWorkspace(t);
        rec.cleanup = { ok: true };
      } catch (e) {
        rec.cleanup = { ok: false, error: e.message };
        this.event(t, { type: 'review', status: 'fail', summary: `가져오기는 끝남 (원본에 적용됨) — 함께 요청한 격리 공간 정리 실패: ${e.message}` });
      }
      this.save(t);
    }
    return rec;
  }

  /** 격리된 후보 tree (시험이 불일치 경로를 확인할 때 바꿔 끼울 수 있게 메서드로 둔다) */
  candidateTree(repo, tree, patch) {
    return git.applyToTree(repo, tree, patch);
  }

  /** 격리 공간 정리 (끝난 작업만). 검증본·미완료 패치 파일은 data에 남는다 */
  /** 정리의 알려진 선행 조건. 막는 사유(문자열) 또는 null. 패치는 되살릴 수 있으면 되살린다 */
  cleanupBlockers(t) {
    if (!END.has(t.phase)) return '끝난 작업(수락·반려·중단)만 격리 공간을 정리할 수 있음';
    if (this.isActive(t.id)) return '진행 중인 단계가 있음';
    if (!t.workspace || t.workspace.removedAt) return '정리할 격리 공간이 없음';
    // 격리 공간은 패치를 다시 만들 수 있는 마지막 원본: 모든 패치가 기록한 해시와 같을 때(또는 되살린 뒤)만 지운다
    const bad = this.verifyPatches(t);
    if (bad.length) return `${bad.join(' / ')} — 격리 공간을 정리하지 않음 (패치를 다시 만들 수 있는 마지막 원본)`;
    return null;
  }

  /** 격리 공간 폴더 삭제 (시험이 파일시스템 오류를 흉내 낼 때 바꿔 끼운다) */
  removeWorkspace(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  cleanupWorkspace(t) {
    const why = this.cleanupBlockers(t);
    if (why) {
      this.save(t);
      throw new UserError(why);
    }
    this.removeWorkspace(t.workspace.path);
    t.workspace.removedAt = now();
    this.event(t, { type: 'phase', status: 'ok', summary: `격리 공간 정리 (${t.workspace.path}) — 검증본·미완료 패치 파일은 남음` });
  }

  /** 검증본·미완료 패치의 패치 파일 경로. scope: 'all'(시작 대비 누적, 기본) | 'item'(직전 검증본 대비) */
  patchFile(t, kind, n, scope = 'all') {
    const list = kind === 'checkpoint' ? t.checkpoints : kind === 'partial' ? t.partials : null;
    const e = (list || []).find((x) => x.n === Number(n));
    if (!e) return null;
    const rel = kind === 'checkpoint' ? (scope === 'item' ? e.patch.item : e.patch.all) : e.patch;
    return this.store.taskFile(t.id, rel);
  }

  /**
   * 화면·API: 검증본/미완료 패치 열기 → { entry, files, diff(화면용 문자열), bytes(내려받기용 원본 바이트), file }
   * 내보내기·표시 전에 패치 파일이 기록한 해시와 같은지 확인한다. 다르면 격리 공간의 tree에서 다시 만들어 해시가 맞을 때만
   * 되살리고(이벤트), 그럴 수 없으면 내보내지 않는다(UserError).
   */
  view(id, kind, n, scope = 'all') {
    const t = typeof id === 'string' ? this.store.get(id) : id;
    if (!t) return null;
    const list = kind === 'checkpoint' ? t.checkpoints : t.partials;
    const entry = (list || []).find((x) => x.n === Number(n));
    if (!entry) return null;
    const file = this.patchFile(t, kind, n, scope);
    const bytes = this.patchBytes(t, kind, entry, scope, file);
    const files = kind === 'checkpoint' && scope !== 'item' ? entry.filesAll : entry.files;
    return { entry, files, diff: bytes.toString('utf8'), bytes, file };
  }

  patchBytes(t, kind, entry, scope, file) {
    const r = this.ensurePatch(t, kind, entry, scope, file);
    if (!r.ok) throw new UserError(`${r.reason} — 내보내지 않음`);
    return r.bytes;
  }

  /**
   * 패치 파일 무결성 (수정 2차): 기록한 해시와 같은지 확인하고, 다르거나 없으면 격리 공간의 tree에서 다시 만들어 해시가 맞을 때만
   * 되살린다(이벤트). 되살릴 수 없으면 { ok:false, reason } — 호출부(열기·내려받기·되돌리기·중복 판정·정리)는 현 상태를 보존한다.
   */
  ensurePatch(t, kind, entry, scope = 'all', file = this.patchFile(t, kind, entry.n, scope)) {
    const want = kind === 'checkpoint' ? entry.hash?.[scope === 'item' ? 'item' : 'all'] : entry.hash;
    let bytes = null;
    try {
      bytes = fs.readFileSync(file);
    } catch {}
    if (!want) return bytes ? { ok: true, bytes } : { ok: false, reason: `${this.patchLabel(kind, entry)} 패치 파일이 없음 (예전 기록, 해시 없음)` };
    if (bytes && sha256(bytes) === want) return { ok: true, bytes };
    const what = bytes ? '내용이 바뀜' : '없음';
    const label = this.patchLabel(kind, entry);
    let again = null;
    try {
      again = this.regeneratePatch(t, kind, entry, scope);
    } catch {}
    if (again && sha256(again) === want) {
      this.store.writeFile(file, again);
      this.event(t, { type: 'check', status: 'fail', summary: `${label} 패치 파일이 기록과 달라(${what}) 격리 공간에서 다시 만듦` });
      return { ok: true, bytes: again, restored: true };
    }
    const ws = t.workspace && !t.workspace.removedAt && fs.existsSync(t.workspace.path);
    return { ok: false, reason: `${label} 패치 파일이 기록한 해시와 다름 (${what}) — 되살릴 수 없음${ws ? '' : ' (격리 공간이 없음)'}` };
  }

  patchLabel(kind, entry) {
    return `${kind === 'checkpoint' ? '검증본' : '미완료 패치'} ${entry.n}`;
  }

  /** 격리 공간의 tree에서 패치를 다시 만든다 (없으면 null). 시험이 "다시 만들 수 없음"을 흉내 낼 때 바꿔 끼운다 */
  regeneratePatch(t, kind, entry, scope = 'all') {
    if (!t.workspace || t.workspace.removedAt || !fs.existsSync(t.workspace.path)) return null;
    const [a, b] =
      kind === 'checkpoint' ? [scope === 'item' ? entry.from || t.workspace.startTree : t.workspace.startTree, entry.tree] : [entry.baseTree, entry.tree];
    return git.diffPatch(t.workspace.path, a, b);
  }

  /** 기록한 모든 검증본·미완료 패치 확인 (되살릴 수 있으면 되살림). 되살릴 수 없는 것의 사유 목록 */
  verifyPatches(t) {
    const bad = [];
    for (const cp of t.checkpoints || []) for (const scope of ['all', 'item']) {
      const r = this.ensurePatch(t, 'checkpoint', cp, scope);
      if (!r.ok) bad.push(`${r.reason}${scope === 'item' ? ' (항목 패치)' : ''}`);
    }
    for (const p of t.partials || []) {
      const r = this.ensurePatch(t, 'partial', p);
      if (!r.ok) bad.push(r.reason);
    }
    return bad;
  }

  // ───────────── 도구 ─────────────

  /**
   * still: 응답이 왔을 때 이 호출이 아직 유효한지 (없으면 항상 유효). 무효면 응답(성공·실패 모두)을 버리고
   * 작업 상태(오류 횟수, 막힘, 피드백 전달 표시, 진행 표시)를 바꾸지 않는다. 비용만 기록한다.
   */
  async agentCall(t, { stage, item, prompt, schema, tools, resume, still }) {
    // 비용 상한: 남은 상한(작업·항목 중 작은 값)이 없으면 호출하지 않고 막는다. 있으면 그만큼만 쓰도록 넘긴다.
    const left = this.budgetLeft(t, item);
    if (left < 1e-6) {
      this.block(t, `비용 상한에 닿아 ${STAGE_KO[stage]} 호출을 하지 않음 — ${this.budgetText(t, item)}`, { kind: 'budget', item: item?.id || null });
      return { ok: false, skipped: true, error: '비용 상한' };
    }
    // 실행 경계: 원본·앱 상태 쓰기를 OS가 막는 환경이 아니면 띄우지 않는다 (보호되지 않은 실행 금지)
    const sandbox = this.boundary(t);
    if (sandbox.error) {
      this.block(t, `실행 경계 없이 ${STAGE_KO[stage]} 에이전트를 띄우지 않음: ${sandbox.error}`, { kind: 'sandbox', item: item?.id || null });
      return { ok: false, skipped: true, halt: true, error: sandbox.error };
    }
    // 실제 남은 예산을 넘지 않게 백만분의 1달러 단위로 내림한다 (올려 맞추지 않는다. 그보다 작은 잔액은 위에서 막음)
    const maxBudgetUsd = Number.isFinite(left) ? Math.floor(left * 1e6) / 1e6 : undefined;
    // 수정안 호출은 초안 전용 세션이라 계획 대화에 남지 않는다: 여기서 피드백을 쓰면 계획에 전달되지 않고 사라지므로 소모하지 않는다.
    // excluded: 요구 승인 때 폐기된 요구를 가리켜 에이전트 입력에서 뺀 피드백 (사용자 기록에만 남음)
    const fb = stage === 'intent-revise' ? [] : t.feedback.filter((f) => !f.consumed && !f.excluded);
    if (fb.length) {
      prompt += P.feedbackBlock(fb.map((f) => f.text), { reqsLocked: stage !== 'intent' });
      for (const f of fb) Object.assign(f, { consumed: true, consumedAt: now(), consumedBy: stage });
    }
    const att = t.attempt;
    const call = `${t.id}:${att}.${++this.seq}`;
    const cur = { stage, item: item?.id || null, startedAt: now(), call };
    t.current = cur;
    this.event(t, { type: 'agent', stage, item: item?.id, status: 'run', call, summary: `${STAGE_KO[stage]} — 에이전트 호출 (${call})` });
    const watch = this.watch(t);
    let res;
    try {
      res = await this.agent.run({
        cwd: this.dir(t),
        prompt,
        schema,
        tools,
        resume,
        model: t.config.model,
        effort: t.config.effort,
        system: P.SYSTEM,
        maxBudgetUsd,
        protect: this.protectPaths(t),
        sandbox,
        ...this.procHooks(t, 'agent'),
        stage,
        item,
        task: t,
      });
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    // 늦은 응답: 호출 뒤 중단·재시작·재계획으로 시도 번호가 바뀌었으면 상태를 바꾸지 않고 기록만 남긴다
    if (this.isStale(t, att)) {
      if (this.owns(t)) {
        if (t.current === cur) t.current = null;
        for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null });
        t.costUsd = (t.costUsd || 0) + (res.costUsd || 0); // 실제로 쓴 비용은 누적한다
        this.tamperCheck(t, watch, `${STAGE_KO[stage]} 호출(늦은 응답)`, { block: false });
      }
      this.late(t, { call, stage, item: item?.id, attempt: att, ok: Boolean(res.ok), summary: res.ok ? P.summarize(stage, res.output) : res.error, costUsd: res.costUsd || 0 });
      return { ok: false, stale: true, halt: true, error: '이전 시도의 늦은 응답' };
    }
    if (t.current === cur) t.current = null;
    t.costUsd = (t.costUsd || 0) + (res.costUsd || 0);
    if (item) {
      item.costUsd = (item.costUsd || 0) + (res.costUsd || 0);
      item.calls = (item.calls || 0) + 1;
    }
    if (still && !still()) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null });
      this.event(t, {
        type: 'agent',
        stage,
        item: item?.id,
        status: 'warn',
        call,
        summary: `${STAGE_KO[stage]} — 취소된 호출의 응답(${res.ok ? '성공' : '실패'})을 버림`,
        costUsd: res.costUsd || 0,
      });
      return { ok: false, stale: true, error: '취소된 호출' };
    }
    // 쓰기 거부 검출: 원본 저장소·앱 상태가 바뀌었으면 응답을 쓰지 않고 막는다
    if (this.tamperCheck(t, watch, `${STAGE_KO[stage]} 호출`, { item: item?.id })) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null });
      return { ok: false, tampered: true, halt: true, error: '원본·앱 상태 변경 검출' };
    }
    // 자식 그룹이 끝났는지 확인하지 못함: 남은 프로세스가 격리 공간을 계속 바꿀 수 있으니 결과를 쓰지 않고 막는다 (기록 유지)
    if (res.reaped === false) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null });
      this.block(t, `${STAGE_KO[stage]} 호출 뒤 ${this.procsReason((t.procs || []).filter((p) => p.stuck))}`, { kind: 'procs', item: item?.id || null });
      return { ok: false, halt: true, error: '자식 프로세스 종료 미확인' };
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
      call,
      summary: res.ok ? P.summarize(stage, res.output) : res.error,
      costUsd: res.costUsd || 0,
    });
    if (!res.ok && t.agentErrors >= 2) this.block(t, `에이전트 호출 실패 (${STAGE_KO[stage]}): ${res.error}`);
    return res;
  }

  // ───────────── M2: 시도·자식 프로세스·쓰기 거부 ─────────────

  /** 호출 때의 시도 번호(att)가 지금과 다르면 늦은 응답 */
  isStale(t, att) {
    return t.attempt !== att || !this.owns(t);
  }

  /** 늦은 응답 기록: 시도 번호를 쥐고 있으면 이벤트로도, 잃었으면(재시작한 다른 실행기) late.jsonl에만 */
  late(t, rec) {
    const current = this.store.attemptOf(t.id) ?? t.attempt;
    const own = this.owns(t);
    this.store.appendLate(t.id, { ...rec, current }, { own });
    if (!own) return;
    this.event(t, {
      type: 'late',
      stage: rec.stage,
      item: rec.item,
      status: 'warn',
      call: rec.call,
      summary: `${STAGE_KO[rec.stage] || rec.stage} — 이전 시도(${rec.attempt})의 응답이 늦게 도착 — 상태에 반영하지 않음 (현재 시도 ${current}, 응답 ${rec.ok ? '성공' : '실패'})`,
      detail: rec.summary ? String(rec.summary).slice(0, 1500) : undefined,
      costUsd: rec.costUsd || undefined,
    });
  }

  /** 자식 프로세스 기록: 중단 신호와 pgid 기록 (앱이 죽었다 살아나면 resumeAll이 남은 그룹을 종료) */
  procHooks(t, kind) {
    const signal = this.active.get(t.id)?.ctl.signal;
    const persist = () => {
      try {
        if (this.owns(t)) this.save(t);
      } catch {}
    };
    return {
      signal,
      // match: 재시작 때 남은 그룹이 우리가 띄운 명령인지 대조할 이름 (백엔드·관문이 알려 줌)
      onSpawn: (pgid, match = '') => {
        // 신원: 리더 시작 시각 (exec로 실행 파일이 바뀌어도 그대로). match는 진단용
        t.procs = [...(t.procs || []), { pgid, kind, match, at: now(), start: startOf(pgid) }];
        persist();
      },
      // reaped=false: 그룹이 끝났는지 확인하지 못함 → 기록을 지우지 않고 표시만 (재확인·잠금 유지)
      onExit: (pgid, reaped = true) => {
        if (reaped === false) {
          t.procs = (t.procs || []).map((p) => (p.pgid === pgid ? { ...p, stuck: now(), leaderExited: true } : p));
          try {
            if (this.owns(t)) this.event(t, { type: 'phase', status: 'fail', summary: `자식 프로세스 그룹 ${pgid}(${kind}) 종료를 확인하지 못함 — 기록·잠금 유지` });
          } catch {}
          return;
        }
        t.procs = (t.procs || []).filter((p) => p.pgid !== pgid);
        persist();
      },
    };
  }

  /**
   * 실행 경계 (src/sandbox.js): 원본 저장소·원본의 git 폴더·앱 data 폴더 쓰기 거부, 시도 기록 서명 키 읽기 거부,
   * 격리 공간(과 allow: 관문의 실행 보고 폴더) 쓰기 허용, 격리 공간의 앱 전용 ref(refs/logpose) 쓰기 거부.
   * 쓸 수 없는 환경이면 { error }.
   */
  boundary(t, allow = []) {
    if (this.noBoundary) return { none: true }; // 시험 전용 (생성자 주석)
    const a = SB.available(this.sandboxBin);
    if (!a.ok) return { error: a.reason };
    const ws = this.dir(t);
    if (!t.workspace || t.workspace.removedAt || realOr(ws) === realOr(t.repo)) return { error: '격리 공간이 없음' };
    let common = null;
    try {
      common = realOr(git.commonDir(t.repo));
    } catch {}
    const wsReal = realOr(ws);
    return {
      bin: this.sandboxBin,
      profile: SB.profile({
        deny: [realOr(t.repo), common, this.store.dir].filter(Boolean),
        allow: [wsReal, ...allow.map(realOr)],
        denyInAllow: [path.join(wsReal, '.git', 'refs', 'logpose')],
        denyRead: [this.store.keyFile],
      }),
    };
  }

  /** 에이전트가 쓰면 안 되는 경로: 원본 저장소, 앱 상태(작업 기록·설정), 이 작업의 승인 기록 */
  protectPaths(t) {
    return [
      { path: realOr(t.repo), dir: true },
      { path: this.store.tasksDir, dir: true },
      { path: this.store.reposFile, dir: false },
      { path: this.store.approvalsFile(t.id), dir: false },
    ];
  }

  /** 호출 전 지문: 원본 상태와 앱 상태 */
  watch(t) {
    if (!t.origin) return null;
    return { origin: git.state(t.repo, { exclude: t.origin.exclude || [] }), app: this.store.fingerprint() };
  }

  /**
   * 호출 뒤 검사: 원본 저장소(HEAD·브랜치·index·작업 트리)나 앱 상태가 호출 전과 다르면 막고 사유를 보인다.
   * 앱 상태는 앱이 기억한 내용으로 되돌린다(작업 기록은 막힘을 저장하며 다시 씀). 원본은 사용자 판단에 맡기고 건드리지 않는다.
   * 바뀐 것이 있으면 true.
   */
  tamperCheck(t, before, what, { item = null, block = true } = {}) {
    if (!before) return false;
    let origin = [];
    try {
      origin = git.stateDiff(t.repo, before.origin, git.state(t.repo, { exclude: t.origin.exclude || [] }));
    } catch (e) {
      origin = [`원본 상태를 읽을 수 없음: ${e.message}`];
    }
    const app = this.store.tampered(before.app);
    if (!origin.length && !app.length) return false;
    this.store.repair(app);
    const reason = [
      origin.length ? `${what} 뒤 원본 저장소가 바뀜 (에이전트·관문 쓰기 의심, 직접 고쳤다면 확인 뒤 "다시 시도"): ${origin.join(' / ')}` : '',
      app.length ? `${what} 뒤 앱 상태가 바뀜 (앱 기록으로 되돌림): ${app.map((a) => a.message).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    t.tamper = [...(t.tamper || []), { at: now(), what, origin, app: app.map((a) => a.message) }].slice(-50);
    if (block) this.block(t, reason, { kind: 'tamper', item });
    else this.event(t, { type: 'check', status: 'fail', summary: reason });
    return true;
  }

  /** 남은 비용 상한 (USD). 작업 상한과 항목 상한(항목 호출일 때) 중 작은 값. 상한이 없으면 Infinity. */
  budgetLeft(t, item) {
    const task = capOf(t.config.maxTaskUsd) - (t.costUsd || 0);
    const own = item ? capOf(t.config.maxItemUsd) - (item.costUsd || 0) : Infinity;
    return Math.min(task, own);
  }

  budgetText(t, item) {
    const a = `작업 누적 ${usd(t.costUsd)} / ${capText(t.config.maxTaskUsd)}`;
    return item ? `${a} · ${item.id} 누적 ${usd(item.costUsd)} / ${capText(t.config.maxItemUsd)}` : a;
  }

  /**
   * 관문 명령을 실행한다.
   * judge: testReport=node일 때 실행 보고로 판정 ({testFiles, full}). 종료 코드 0이어도 판정이 실패면 실패.
   * baseline: 항목 시작 기준 측정 (판정 없이 보고만 읽음).
   * r.report: 보고를 붙였으면 해석 결과(해석 불가면 null), 붙이지 않았으면 undefined.
   */
  async gate(t, item, stage, cmd, { soft = false, judge = null, baseline = false } = {}) {
    const logFile = this.store.logFile(t, `${item.id}-${stage}`);
    const node = (judge || baseline) && t.config.testReport === 'node';
    const where = node ? (isNodeTest(cmd) ? this.reportPath(t, logFile) : { error: '`node --test`로 시작하지 않는 명령이라 실행 보고를 붙일 수 없음' }) : null;
    const reportFile = where?.file || null;
    const att = t.attempt;
    const call = `${t.id}:${att}.${++this.seq}`;
    // 실행 경계: 격리 공간과 이번 실행 보고 폴더에만 쓸 수 있다
    const sandbox = this.boundary(t, reportFile ? [path.dirname(reportFile)] : []);
    if (sandbox.error) {
      this.block(t, `실행 경계 없이 ${STAGE_KO[stage] || stage} 명령을 띄우지 않음: ${sandbox.error}`, { kind: 'sandbox', item: item.id });
      return { ok: false, halt: true, skipped: true, code: -1, tail: '', durationMs: 0, logFile };
    }
    const watch = this.watch(t);
    const r = await runCommand(reportFile ? withNodeReport(cmd, reportFile) : cmd, this.dir(t), {
      timeoutMs: t.config.gateTimeoutSec * 1000,
      logFile,
      sandbox,
      ...this.procHooks(t, 'gate'),
    });
    // 중단·재시작 뒤 끝난 관문(중단으로 종료된 경우 포함)의 결과는 판정하지 않고 기록만 남긴다
    if (this.isStale(t, att)) {
      if (this.owns(t)) this.tamperCheck(t, watch, `${STAGE_KO[stage]} 명령(늦은 결과)`, { block: false });
      this.late(t, { call, stage, item: item.id, attempt: att, ok: r.ok, summary: `\`${cmd}\` → ${r.aborted ? '중단으로 종료' : `exit ${r.code}`}` });
      return { ...r, ok: false, stale: true, halt: true };
    }
    // 관문 명령(에이전트가 쓴 코드를 실행)도 원본·앱 상태를 바꾸지 못한다
    if (this.tamperCheck(t, watch, `${STAGE_KO[stage]} 명령`, { item: item.id })) return { ...r, ok: false, halt: true, tampered: true };
    if (r.reaped === false) {
      this.block(t, `${STAGE_KO[stage]} 명령 뒤 ${this.procsReason((t.procs || []).filter((p) => p.stuck))}`, { kind: 'procs', item: item.id });
      return { ...r, ok: false, halt: true };
    }
    if (node) {
      const unsafe = reportFile ? this.safeReport(t, reportFile) : null;
      r.report = reportFile && !unsafe ? readReport(reportFile, this.dir(t)) : null;
      if (!r.report) {
        const last = r.tail.trim().split('\n').filter(Boolean).slice(-2).join(' / ');
        r.reportError = where.error || unsafe || `보고 파일이 없거나 해석할 수 없음 (${r.timedOut ? '시간 초과' : `exit ${r.code}`})${last ? `: ${last.slice(0, 300)}` : ''}`;
      }
    }
    if (judge && node) {
      r.verdict = reportFile
        ? judgeReport({ report: r.report, baseline: item.baseline, ...judge })
        : { ok: false, problems: [r.reportError], stats: null };
      r.ok = r.ok && r.verdict.ok;
    }
    // 통과 기록에 사전 실패(항목 시작 때 이미 실패하던 테스트)를 남긴다. 원인 분류(케이스 실행 확인)는 M1b.
    const pre = r.ok && !baseline && (stage === 'verify' || stage === 'reverify') ? item.baseline?.failed || [] : [];
    const bl = baseline && r.report !== undefined ? baselineOf(r.report) : null;
    const baseFailed = baseline ? (bl ? bl.failed : r.ok ? [] : ['전체 테스트 명령']) : [];
    const exit = r.timedOut ? '시간 초과' : `exit ${r.code}`;
    const parts = [
      r.verdict ? statsLine(r.verdict.stats) : '',
      bl ? (r.report ? `케이스 ${bl.tests} · skip ${bl.skipped.length} · todo ${bl.todo.length}` : '기준 보고 없음 — 이 기준으로는 검증을 통과시키지 않음') : '',
      r.verdict && !r.verdict.ok ? `보고 판정 실패 ${r.verdict.problems.length}건` : '',
      pre.length ? `사전 실패 ${pre.length}건 (원인 미분류)` : '',
      baseFailed.length ? `이미 실패 중 ${baseFailed.length}건 (원인 미분류)` : '',
    ].filter(Boolean);
    const detail = [
      bl && !r.report ? `기준 보고 없음: ${r.reportError}` : '',
      r.verdict?.problems.length ? `실행 보고 판정:\n${r.verdict.problems.map((p) => `- ${p}`).join('\n')}` : '',
      pre.length ? `사전 실패 — 항목 시작 때 이미 실패하던 테스트 (원인 미분류):\n${pre.map((x) => `- ${x}`).join('\n')}` : '',
      baseFailed.length ? `항목 시작 때 이미 실패 중 (원인 미분류):\n${baseFailed.map((x) => `- ${x}`).join('\n')}` : '',
      r.tail.slice(-4000),
    ].filter(Boolean);
    this.event(t, {
      type: baseline ? 'baseline' : 'gate',
      stage,
      item: item.id,
      status: r.ok ? 'ok' : soft || baseline ? 'warn' : 'fail',
      cmd,
      code: r.code,
      summary: `${baseline ? '항목 시작 기준 — ' : ''}\`${cmd}\` → ${exit}${parts.length ? ` · ${parts.join(' · ')}` : ''} (${(r.durationMs / 1000).toFixed(1)}초)`,
      detail: detail.join('\n\n'),
      log: r.logFile,
      report: reportFile || undefined,
      stats: r.verdict?.stats || undefined,
      unclassified: pre.length ? pre : baseFailed.length ? baseFailed : undefined,
    });
    return r;
  }

  /**
   * 실행 보고(junit) 파일 위치. 테스트가 고쳐 쓸 수 없게 대상 저장소 밖이어야 한다:
   * 앱 로그 폴더가 저장소 안이면(앱 data 폴더를 저장소 안에 둔 경우, 앱 자신을 고치는 경우) 시스템 임시 폴더를 쓴다.
   * 실제 위치(심볼릭 링크를 따라간 경로)로 확인하고, 둘 다 안 되면 { error }.
   * 실행마다 새 폴더(mkdtemp, 이름 충돌 없음·소유자만 접근)를 만들어 그 안에 쓰므로, 미리 깔아 둔 링크를 Node가 따라 쓰지 않는다.
   * 실행 뒤에는 safeReport로 목적지가 저장소 밖 일반 파일인지 다시 확인한다.
   * M2: 관문은 격리 공간에서 돈다. 보고 폴더는 격리 공간과 원본 저장소 모두의 밖이어야 한다.
   */
  reportPath(t, logFile) {
    const roots = [...new Set([realOr(this.dir(t)), realOr(t.repo)])];
    const out = (p) => roots.every((r) => outside(r, p));
    const name = path.basename(logFile).replace(/\.log$/, '.junit.xml');
    const parents = [path.dirname(logFile), os.tmpdir()];
    for (const p of parents) {
      try {
        fs.mkdirSync(p, { recursive: true });
        if (!out(fs.realpathSync(p))) continue;
        const dir = fs.mkdtempSync(path.join(fs.realpathSync(p), `logpose-report-${name.replace(/\.junit\.xml$/, '')}-`));
        if (!out(fs.realpathSync(dir))) continue;
        return { file: path.join(dir, name) };
      } catch {}
    }
    return { error: `실행 보고를 대상 저장소 밖에 쓸 곳이 없음 (${parents.join(', ')}가 저장소 안이거나 만들 수 없음) — 보고 없이는 통과시키지 않음` };
  }

  /** 실행 뒤 보고 파일 확인: 링크가 아닌 일반 파일이고 실제 위치가 저장소 밖이어야 읽는다. 문제면 사유 문자열. */
  safeReport(t, file) {
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink() || !st.isFile()) return `보고 파일이 일반 파일이 아님 (${file})`;
      const real = fs.realpathSync(file);
      if (![realOr(this.dir(t)), realOr(t.repo)].every((r) => outside(r, real))) return `보고 파일의 실제 위치가 저장소 안 (${file})`;
      return null;
    } catch {
      return null; // 없음: readReport가 null → 보고 없음으로 처리
    }
  }

  /** 실패한 호출에서 되돌린 위반을 다음 구현 프롬프트에 알린다 (실패 횟수는 에이전트 오류로만 센다). */
  noteViolations(item, stage, violations) {
    item.lastFailure = { stage, message: `직전 호출이 실패로 끝났고, 그동안 바꾼 것 중 규칙 위반이 있었다:\n${formatViolations(violations)}`, at: now() };
  }

  /**
   * base 이후 바뀐 것을 규칙에 대어 보고, 되돌릴 것은 되돌린다. 위반은 작업 단위 기록(t.violations)에도 남는다 (재계획 뒤에도 보임).
   * linesBase: 우회 표시(추가된 줄)를 비교할 tree (기본은 base)
   */
  enforce(t, item, stage, base, after, onlyPaths = null, linesBase = base) {
    this.mustOwn(t); // 되돌리기는 격리 공간을 바꾼다
    const c = t.config;
    const violations = checkDiff({
      changes: git.changes(this.dir(t), base, after),
      added: git.addedLines(this.dir(t), linesBase, after),
      testGlobs: c.testGlobs,
      allowedTests: [...(item?.tests || []), ...(item ? testFilesOf(item) : [])],
      protectedGlobs: c.protected,
      allowProtected: (item?.allowProtected || []).map((a) => a.path),
      suppressions: c.suppressions,
      suppressionAllow: c.suppressionAllow,
      onlyPaths,
    });
    for (const v of violations) if (v.restore) git.restoreFile(this.dir(t), base, v.file);
    if (violations.length) {
      t.violations = [
        ...(t.violations || []),
        {
          at: now(),
          item: item?.id || null,
          stage,
          plan: t.plan.version,
          list: violations.map(({ kind, file, line, text, restore }) => ({ kind, file, line, text, restore })),
        },
      ].slice(-200);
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
    // 이 항목의 미완료 변경을 보관하고, 새 시도로 (이전 시도의 늦은 응답은 반영하지 않음)
    this.savePartial(t, item.id, 'replan');
    this.bump(t);
    t.replan = { item: item.id, reason, at: now(), history: item.history.slice(-5) };
    t.phase = 'replanning';
    this.event(t, { type: 'phase', stage: 'replan', item: item.id, status: 'warn', summary: `재계획: ${reason}` });
  }

  /**
   * 막는다. kind: 'agent'(에이전트가 진행 불가를 알림) | 'budget'(비용 상한) | 'error'(호출 실패·하네스 오류 등).
   * item: 막힌 항목 (재계획 요청에 씀).
   */
  block(t, reason, { kind = 'error', item = null } = {}) {
    if (t.phase === 'aborting') return; // 중단 중에는 막힘으로 바꾸지 않는다
    if (t.phase !== 'blocked') t.blockedFrom = t.phase;
    // 진행 중이던 항목(또는 문서)의 미완료 변경을 보관한다
    if (t.blockedFrom === 'running') {
      const it = t.items.find((i) => i.id === item) || this.openItem(t);
      if (it) this.savePartial(t, it.id, 'blocked');
    } else if (t.blockedFrom === 'docs') this.savePartial(t, 'docs', 'blocked');
    t.phase = 'blocked';
    t.blockReason = reason;
    t.blockKind = kind;
    t.blockItem = item;
    this.event(t, { type: 'phase', item: item || undefined, status: 'fail', summary: `막힘: ${reason}` });
  }

  clearBlock(t) {
    Object.assign(t, { blockReason: null, blockKind: null, blockItem: null, agentErrors: 0 });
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
