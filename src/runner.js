// 오케스트레이터: 앱이 단계마다 에이전트를 호출하고, 관문은 앱이 직접 실행해서 판정한다.
// 에이전트에게는 "다음 단계로", "완료", "승인" 같은 기능이 아예 없다.
//
//  intent ─▶ intent_review ⇄ intent_revise (자연어 수정안)
//  intent_review ─(사용자가 요구 버전 승인)─▶ planning ─▶ plan_review ─(사용자 승인)─▶ running
//  running: 항목마다  implement ─▶ verify ─▶ lint ─▶ reverify ─▶ done
//           어느 관문이든 실패 → implement (실패 +1), 실패 maxFailures회 또는 에이전트 요청 → replanning
//  replanning ─▶ plan_review ─(사용자 재승인)─▶ running
//  running/plan_review/replanning 중 "요구 변경" ─(단계 경계)─▶ intent_review ─(새 버전 승인)─▶ replanning
//  모든 항목 완료 ─▶ docs (문서 양식이 지정된 경우, M4: 양식 세트의 산출 파일만 쓰고 앱이 섹션·참조를 검사) ─▶ accept_review ─(사용자 수락)─▶ done / (반려) rejected
//  M5: 교차 검토를 켠 저장소는 accept_review 전에 review (완료 후보 = 마지막 검증본을 다른 계열 모델이 읽기 전용으로 한 번 검토,
//      근거 무효·검토 불가는 자동 재시도 1회). 판정은 검증본 tree에 묶이고, 변경본이 바뀌면 만료되어 다시 검토한다.
//  어느 단계든 abort ─▶ aborting (자식 프로세스 그룹 종료 대기) ─▶ aborted
//
// M2: 모든 실행(에이전트·관문·문서)은 원본 저장소가 아니라 격리 공간(t.workspace.path)에서 한다. 항목이 통과할 때마다
// 검증본(앱 전용 ref + 패치 파일)을 남기고, 사용자 동작 import로 통과한 변경만 원본 작업 트리에 적용한다.
// M3: 시도(t.attempt)마다 실행 기록(t.runs: 그때의 요구·계획 버전, 호출·관문 로그와 검사한 코드 tree, 검증본, 요약)을 남긴다.
// 항목 피드백은 그 항목의 다음 호출에만, 에이전트의 후속 제안(t.followups)은 기록만 하고 사용자가 채택해 요구·계획을 다시
// 승인해야 작업 대상이 된다. 수락 방식(config.acceptMode): all(기본, 전체 수락) | exceptions(예외 없는 작업은 자동 완료·사용자 미확인).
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
  CASE_KINDS,
  DEFAULT_CONFIG,
  WAIVABLE,
  checkDiff,
  configErrors,
  formatViolations,
  matchAny,
  normDir,
  upgradeConfig,
  validatePlan,
} from './checks.js';
import { formatDiag, formatDiags, parseDiagnostics } from './diag.js';
import { DocSetError, checkDocs, formatDocProblems, loadDocSet, resolveDocSet } from './docset.js';
import * as P from './prompts.js';
import * as R from './reqs.js';
import { EXCEPTION_KO, acceptExceptions, openFollowups, reviewState } from './ledger.js';
import { DEFAULT_REVIEW_MODEL, VERDICT_KO, classifyReview, reviewPrompt } from './review.js';
import {
  CASE_KO,
  baselineOf,
  caseCommand,
  caseId,
  classifyCases,
  classifyFailures,
  isNodeTest,
  judgeReport,
  outside,
  readReport,
  repoPath,
  fileCommand,
  resolveProbe,
  statsLine,
  withNodeReport,
} from './testreport.js';

export const READ_TOOLS = ['Read', 'Grep', 'Glob'];
export const EDIT_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];
/** red: 실패 재현 (node 프로필의 케이스 항목 — feature·fix는 단언 실패, refactor는 변경 전 통과, satisfied는 지금 통과). 그 밖 항목은 skip */
export const ITEM_STAGES = ['red', 'implement', 'verify', 'lint', 'reverify'];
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
  red: '실패 재현',
  prepare: '테스트 준비',
};
const WAIT = new Set(['intent_review', 'plan_review', 'blocked', 'accept_review']);
const END = new Set(['done', 'aborted', 'rejected']);
/** 사용자가 "요구 변경"을 누를 수 있는 단계 */
const REQ_CHANGE_FROM = new Set(['running', 'plan_review', 'replanning', 'accept_review']);
/** 요구 변경 요청이 걸려 있을 때, 단계 경계에서 요구 확인으로 넘어갈 수 있는 단계 */
const REQ_CHANGE_AT = new Set(['running', 'plan_review', 'replanning', 'planning', 'docs', 'accept_review']);
/** 프로필 없는 작업(종료 코드 판정)의 검증 제한 표시. node 프로필 작업은 실제로 기록된 제한(limits)만 보인다 (limitText) */
export const VERIFY_LIMIT = '케이스 단위 실패→통과 확인은 아직 없음(검증 제한)';
/** 항목 증거 유형 (PLAN-final F2: 유형별로 따로 집계) */
export const EVIDENCE_KO = {
  'fail-to-pass': '실패→통과',
  'same-before-after': '변경 전후 통과',
  'check-command': '검사 명령',
  'existing-result': '기존 검사 결과',
  'no-case': '케이스 확인 없음',
};
const LIMIT_KO = { 'missing-check': '필수 검사 없음', prefail: '기존 실패 승인', 'no-case': '케이스 확인 없음', legacy: '예전 설정' };

/** 작업의 검증 제한 문구. 프로필 없음 → VERIFY_LIMIT, node 프로필 → 기록된 제한(없으면 null) */
export function limitText(t) {
  if (t.config?.profile !== 'node') return VERIFY_LIMIT;
  const lines = [];
  if (t.config.legacyReport) lines.push('예전 설정(testReport)에서 변환한 작업 — 프로필 승인·필수 검사 확인을 거치지 않음');
  for (const l of t.limits || []) {
    if (l.kind === 'missing-check') lines.push(`${WAIVABLE[l.check] || l.check} 없음 — 사유: ${l.reason}`);
    else if (l.kind === 'prefail') lines.push(`기존 실패 ${l.cases.length}건 허용 (${l.cases.join(', ')}) — 사유: ${l.reason}`);
    else if (l.kind === 'no-case') lines.push(`${l.item}: 케이스 단위 확인 없이 완료 — ${l.reason}`);
  }
  return lines.length ? `검증 제한: ${lines.join(' / ')}` : null;
}

/** 유형별 증거 집계 (완료 항목) + 기록된 검증 제한 수 */
export function evidenceTally(t) {
  const out = Object.fromEntries(Object.keys(EVIDENCE_KO).map((k) => [k, 0]));
  for (const i of t.items || []) if (i.stage === 'done' && i.evidence?.type in out) out[i.evidence.type] += 1;
  out.limits = (t.limits || []).length + (t.config?.legacyReport ? 1 : 0);
  return out;
}
/** 실패 사유에 붙이는 케이스 분류 목록 */
/** M4: 문서 검사 결과 표 (파일마다 섹션 통과 수와 찾은 참조) */
function docCheckLines(check) {
  return check.files
    .map((f) => {
      if (!f.exists) return `- ${f.path}: 파일 없음`;
      const ok = f.sections.filter((s) => s.ok).length;
      const refs = [`요구 ${f.refs.req.join(', ') || '-'}`, `코드 ${f.refs.code.join(', ') || '-'}`, `테스트 ${f.refs.test.join(', ') || '-'}`].join(' · ');
      return `- ${f.path}: 필수 섹션 ${ok}/${f.sections.length} · ${refs}`;
    })
    .join('\n');
}

function formatCases(cases) {
  return cases
    .map((c) => `- ${c.id} — ${CASE_KO[c.status]}: ${c.why}${c.diag ? `\n  위치: ${formatDiag(c.why.includes(c.diag.message) ? { ...c.diag, message: '' } : c.diag)}` : ''}`)
    .join('\n');
}
const tally = (cases) =>
  Object.entries(cases.reduce((m, c) => ((m[c.status] = (m[c.status] || 0) + 1), m), {}))
    .map(([k, n]) => `${CASE_KO[k]} ${n}`)
    .join(' · ');
const pad = (n) => String(n).padStart(4, '0');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const safeName = (s) => String(s || 'x').replace(/[^\w.-]/g, '_').slice(0, 60);
/** 요구 초안을 다루는 단계 (의도 확인 대기, 수정안 생성 중) */
const REQ_DRAFT = new Set(['intent_review', 'intent_revise']);
const now = () => new Date().toISOString();
/** M3: 작업당 실행 기록(시도) 수, 시도당 로그·요약 수 상한 (작업 JSON 크기) */
const MAX_RUNS = 200;
const MAX_RUN_LOGS = 400;
const MAX_RUN_SUMMARIES = 100;
/** 수락 방식: all(전체 수락, 기본·예전 작업) | exceptions(예외만 확인) */
const acceptModeOf = (t) => (t.config?.acceptMode === 'exceptions' ? 'exceptions' : 'all');
export const FOLLOWUP_KO = { proposed: '미결정', adopted: '채택 (요구 변경 대기)', drafted: '요구 초안에 들어감', approved: '요구 승인됨 (계획 승인 대기)', active: '활성 (계획에 연결)', dismissed: '접음', dropped: '요구 승인 때 빠짐' };
/** 시도 하나의 실행 기록: 그때의 요구·계획 버전, 에이전트 호출 수·비용, 로그(관문·에이전트), 검증본, 요약 */
const newRun = (attempt, why, phase, reqVersion, planVersion) => ({ attempt, at: now(), why, phase, reqVersion, planVersion, calls: 0, costUsd: 0, logs: [], checkpoints: [], summaries: [] });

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

const BUDGET_KO = { maxItemUsd: '항목당 비용 상한', maxTaskUsd: '작업당 비용 상한', reviewMaxUsd: '검토 비용 상한', reviewUsdPerMTok: '검토 토큰 가격(100만 개당 USD)' };
/** M5: 빈 값 또는 0보다 큰 숫자인 검토 설정 */
const REVIEW_NUM_KEYS = ['reviewMaxUsd', 'reviewUsdPerMTok'];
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
const testFilesOf = (item) => [...new Set([...(item.testFiles || []), ...(item.testCases || []).map((c) => c.file)].map(repoPath))];
/** 케이스 판정 항목인가: node 프로필 + 케이스 유형 + 케이스 참조가 있음 (예전 계획 항목은 아님) */
const TEST_ITEM = new Set(['feature', 'fix']);
const caseMode = (t, item) => t.config.profile === 'node' && CASE_KINDS.includes(item.kind) && (item.testCases || []).length > 0;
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
    if (BUDGET_KEYS.includes(k) || REVIEW_NUM_KEYS.includes(k)) {
      out[k] = parseBudget(k, input[k]);
    } else if (typeof def === 'number') {
      const n = Number(input[k]);
      if (Number.isFinite(n) && n > 0) out[k] = n;
    } else if (Array.isArray(def)) {
      if (Array.isArray(input[k])) out[k] = input[k].map(String).filter(Boolean);
    } else if (typeof def === 'boolean') {
      out[k] = input[k] === true || ['1', 'true', 'on'].includes(String(input[k]));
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
    // 케이스 참조: name은 node --test의 테스트 이름 전체 경로 (`스위트 > 테스트`). 앱이 이것으로 실행 인수를 만든다
    testCases: (i.testCases || []).map((c) => ({ file: String(c?.file || '').trim(), name: String(c?.name || '').trim() })),
    allowProtected: (i.allowProtected || []).map((a) => ({ path: String(a?.path || '').trim(), reason: String(a?.reason || '').trim() })),
  };
}

/**
 * prev: 같은 id로 이어지는 이전 항목. 세션과 함께 항목 시작 시점(baseTree)·그때 잰 테스트 기준(baseline)을 유지한다
 * (재계획 승인 뒤에도 변경 검사와 testFiles 확인이 항목이 처음 시작된 시점을 기준으로 한다). 비용·호출 수도 이어 센다.
 */
/** 수정 2차: 항목 의견의 대상 대조에 쓰는 작업 내용 (계획이 정한 필드만, 실행 상태는 제외) */
const CONTENT_KO = { title: '제목', acceptance: '완료 조건', verify: '검증 명령', tests: '테스트', testFiles: '테스트 파일', testCases: '테스트 케이스' };
function itemContent(it) {
  const c = cleanSpec(it);
  return { title: c.title, acceptance: c.acceptance, verify: c.verify, tests: c.tests, testFiles: c.testFiles, testCases: c.testCases };
}
/**
 * 수정 3차: 대조용 정규형. 테스트 범위·테스트 파일·테스트 케이스는 순서에 뜻이 없는 목록(허용 범위는 matchAny, 케이스는 집합)이라
 * 중복을 없애고 정렬해 비교한다. 저장값(의견의 target.content, 이미 저장된 예전 의견 포함)과 지금 항목 양쪽에 같은 기준을 쓰고,
 * 계획·실행에 쓰는 순서는 건드리지 않는다 (비교할 때만 만든다).
 */
const SET_KEYS = new Set(['tests', 'testFiles', 'testCases']);
function contentKey(c, k) {
  const v = c?.[k] ?? null;
  if (!SET_KEYS.has(k) || !Array.isArray(v)) return JSON.stringify(v);
  const keys = v.map((x) => (k === 'testCases' ? JSON.stringify([String(x?.file ?? ''), String(x?.name ?? '')]) : JSON.stringify(String(x))));
  return `[${[...new Set(keys)].sort().join(',')}]`;
}
const contentDiff = (a, b) =>
  Object.keys(CONTENT_KO)
    .filter((k) => contentKey(a, k) !== contentKey(b, k))
    .map((k) => CONTENT_KO[k])
    .join('·');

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
   * sandbox: { bin } 실행 경계 도구 (기본 macOS /usr/bin/sandbox-exec, Linux PATH의 bwrap). 쓸 수 없으면 에이전트·관문을 띄우지 않고 막는다 (fail-closed).
   * { testOnlyNoBoundary: true }: 시험 전용 — 경계 없이 띄운다. 경계 도구를 쓸 수 없는 검증 환경에서 가짜 백엔드의
   * 실행기·회귀 시험을 돌리려고만 쓴다. CLI·서버는 이 값을 넘기지 않는다 (운영은 항상 경계 필수).
   * reviewer: M5 교차 검토 백엔드 (src/review.js의 run() 모양, 예: CodexReviewer). 없으면 검토를 켠 작업은 검토 불가로 분류된다.
   * 실행기는 스스로 실제 codex를 띄우지 않는다: 서버(createServer)가 비어 있으면(undefined) codex exec 백엔드를 붙이고, null이면 그대로 둔다.
   */
  constructor({ store, agent, reviewer, templatesDir, sandbox = {} }) {
    this.store = store;
    this.reviewer = reviewer;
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
    const input = upgradeConfig(fields.config || {});
    const config = { ...DEFAULT_CONFIG, ...this.store.repoConfig(root), ...pickConfig(input) };
    // 새 작업은 화면에서 고르고 승인한 설정이 기준이다 (예전 설정에서 바꾼 표시는 남기지 않음)
    delete config.legacyReport;
    for (const k of [...BUDGET_KEYS, ...REVIEW_NUM_KEYS]) config[k] = parseBudget(k, config[k]);
    config.testDir = normDir(config.testDir);
    config.acceptMode ||= 'all';
    config.review ||= '';
    config.reviewRequired = config.reviewRequired === true;
    // 필수 검사 예외: 빈 명령만 뺄 수 있고 사유가 있어야 한다 (검증 제한으로 기록)
    const waivers = (Array.isArray(fields.waivers) ? fields.waivers : [])
      .map((w) => ({ check: String(w?.check || '').trim(), reason: String(w?.reason || '').trim() }))
      .filter((w) => w.check && (w.check !== 'lint' || !config.lint) && (w.check !== 'typecheck' || !config.typecheck));
    const cfgErrors = configErrors(config, waivers);
    if (cfgErrors.length) throw new UserError(cfgErrors.join(' / '));
    if (config.profile === 'node' && fields.approveProfile !== true) {
      throw new UserError('node 프로필의 테스트·린트·타입 검사 명령과 실행 경로를 확인하고 승인해야 작업을 만들 수 있음 (approveProfile)');
    }
    // M4: 문서 양식 세트를 문서 경로로 풀어 둔다 (산출 경로 = 문서 단계의 쓰기 범위). 양식을 고르지 않으면 문서 단계가 없다.
    const docSet = config.docTemplate ? this.resolveDocs(config) : null;
    const rootReal = realOr(root);
    if (!outside(this.store.workDir, rootReal) || this.store.list().some((x) => x.workspace?.path && realOr(x.workspace.path) === rootReal)) {
      throw new UserError('격리 공간은 대상 저장소로 쓸 수 없음 (원본 저장소를 지정한다)');
    }
    const busy = this.store.list().find((x) => x.repo === root && !END.has(x.phase));
    if (busy) throw new UserError(`이 저장소에서 끝나지 않은 작업이 있음: ${busy.title} (중단하거나 끝낸 뒤 시작)`);
    const { model, effort, testAll, lint, lintFix, profile, testDir, typecheck, typecheckOn, maxItemUsd, maxTaskUsd, docTemplate, docOutput, acceptMode } = config;
    const { review, reviewRequired, reviewModel, reviewTimeoutSec, reviewMaxUsd, reviewUsdPerMTok } = config;
    // 격리 공간: 원본의 지금 작업 트리(커밋 안 한 변경 포함)로 만든다. 원본 상태는 가져오기 전 확인에 쓴다.
    const id = this.store.newId();
    let made;
    try {
      made = this.makeWorkspace(id, root);
    } catch (e) {
      throw new UserError(`격리 공간을 만들 수 없음: ${e.message}`);
    }
    this.store.setRepoConfig(root, {
      model,
      effort,
      testAll,
      lint,
      lintFix,
      profile,
      testDir,
      typecheck,
      typecheckOn,
      maxItemUsd,
      maxTaskUsd,
      docTemplate,
      docOutput,
      acceptMode,
      // M5: 저장소별 교차 검토 설정 (필수 여부·모델·시간·비용 한도)
      review,
      reviewRequired,
      reviewModel,
      reviewTimeoutSec,
      reviewMaxUsd,
      reviewUsdPerMTok,
    });
    const at = now();
    const node = profile === 'node';
    const t = this.store.create({
      id,
      title: String(fields.title || '').trim() || request.split('\n')[0].slice(0, 60),
      repo: root,
      request,
      config,
      phase: 'intent',
      limits: node ? waivers.map((w) => ({ at, kind: 'missing-check', check: w.check, reason: w.reason })) : [],
      profileApproval: node && fields.approveProfile === true ? { at, profile, testAll, testDir, lint, typecheck, typecheckOn, waivers } : null,
      runs: [newRun(1, '작업 생성', 'intent', 0, 0)],
      followups: [],
      dissents: [],
      docSet,
      // M5: 교차 검토 판정 이력과 검사별 발동 기록 (제약 재평가용)
      review: { history: [], pending: null, costUsd: 0, calls: 0, tokens: { input: 0, output: 0 } },
      // retries: 실패 뒤 실제로 다시 실행한 횟수 (항목·문서). 수정 1차부터 기록 — 없으면 예전 기록이라 재시도를 모른다
      triggers: { violations: {}, fails: {}, cases: {}, retries: {} },
      ...made,
    });
    if (docSet) this.store.appendApproval(t.id, { action: 'doc-scope', set: docSet.name, paths: docSet.files.map((f) => f.path) });
    if (t.profileApproval) this.store.appendApproval(t.id, { action: 'profile-approve', profile, testAll, testDir, lint, typecheck, typecheckOn, waivers });
    const how = node
      ? `node 프로필 (테스트 \`${testAll}\`${testDir ? ` · 실행 경로 ${testDir}` : ''} · 린트 ${lint ? `\`${lint}\`` : '없음(예외)'}${typecheckOn ? ` · 타입 검사 ${typecheck ? `\`${typecheck}\`` : '없음(예외)'}` : ''})`
      : '프로필 없음 (종료 코드 판정 — 검증 제한)';
    const docLine = docSet ? `문서 양식 ${docSet.title} — 산출 경로(문서 단계의 쓰기 범위): ${docSet.files.map((f) => f.path).join(', ')}` : '';
    const reviewLine = review
      ? `교차 검토 ${review}:${reviewModel || DEFAULT_REVIEW_MODEL} (${reviewRequired ? '필수' : '선택'}, 시간 한도 ${reviewTimeoutSec}초, 비용 상한 ${capText(reviewMaxUsd)})`
      : '';
    this.event(t, { type: 'phase', status: 'ok', summary: `작업 생성 — ${how} → 격리 공간 ${t.workspace.path} → 의도 확인 시작`, detail: [limitText(t), docLine, reviewLine].filter(Boolean).join('\n') || undefined });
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
        // 이 초안에 넣었던 후속 제안은 다시 미결정으로
        for (const f of t.followups || []) {
          if (f.status !== 'drafted' && f.status !== 'adopted') continue;
          f.status = 'proposed';
          delete f.reqId;
          delete f.draftRev;
          delete f.adoptedAt;
        }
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
        // 수정 1차: 이 계획에서 같은 ID가 다른 항목이 된 항목 의견은 보류
        this.holdItemFeedback(t, `계획 v${t.plan.version} 승인`);
        // 요구가 승인된 후속 제안: 이 계획이 그 요구를 항목에 연결했으면 활성
        for (const f of t.followups || []) {
          if (f.status === 'approved' && t.items.some((i) => (i.reqs || []).includes(f.reqId))) Object.assign(f, { status: 'active', planVersion: t.plan.version, activeAt: now() });
        }
        this.bump(t, `계획 v${t.plan.version} 승인${p.kind === 'replan' ? ' (재계획안)' : ''}`); // 새 계획: 이전 계획의 시도에서 늦게 온 응답은 반영하지 않는다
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
      case 'feedback': {
        if (!text) throw new UserError('내용을 적어야 함');
        // M3: 항목 의견 — 지금 계획에 있는 끝나지 않은 항목에만, 그 항목의 다음 호출에만 전달된다
        const target = String(body.item || '').trim();
        if (target) {
          // 계획 확인 중이면 화면이 보여 주는 계획안의 항목(승인되면 그 항목의 첫 호출에 전달), 아니면 승인된 계획의 항목
          const pending = t.phase === 'plan_review' ? t.pendingPlan?.items.find((i) => i.id === target) : null;
          const it = pending || t.items.find((i) => i.id === target);
          if (!it) throw new UserError(`지금 계획에 없는 항목: ${target}`);
          if (it.stage === 'done') throw new UserError(`${target}는 이미 완료된 항목 — 의견을 전달할 다음 호출이 없음 (작업 전체 피드백이나 요구 변경을 쓴다)`);
          this.checkFeedback(t, text);
          // 수정 1차: 고른 항목이 무엇이었는지(요구 연결·요구 문장·유형·제목, 계획안) 함께 남긴다. 계획이 바뀌어 같은 ID가
          // 다른 항목이 되면 전달하지 않고 보류한다 (holdItemFeedback)
          const plan = pending ? t.pendingPlan.id : `v${t.plan.version}`;
          this.addFeedback(t, text, target, { ...this.itemTarget(t, it), title: it.title, plan });
          this.save(t);
          return t;
        }
        this.checkFeedback(t, text);
        this.addFeedback(t, text, null);
        this.save(t);
        return t;
      }
      case 'pause':
        t.paused = true;
        this.event(t, { type: 'phase', status: 'warn', summary: '일시정지 (진행 중인 단계가 끝나면 멈춤)' });
        return t;
      case 'resume':
        if (END.has(t.phase) || t.phase === 'aborting') throw new UserError('이미 끝났거나 중단 중인 작업');
        t.paused = false;
        if (t.phase === 'blocked') {
          // 시작 기준을 잴 수 없었거나 기존 실패로 막혔으면: 다시 시도 = 시작 기준을 다시 잰다 (환경 문제를 고친 뒤)
          if (['baseline', 'prefail'].includes(t.blockKind)) {
            const it = t.items.find((i) => i.id === t.blockItem);
            if (it) it.baseline = null;
          }
          t.phase = t.blockedFrom || 'running';
          const why = `막힘 해제 — 다시 시도 (${t.blockKind || 'error'})`;
          this.clearBlock(t);
          t.docAttempts = 0;
          this.bump(t, why);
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
        this.bump(t, '사용자 중단');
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
      case 'prefail-waive': {
        // 기존 실패(항목 시작 때 이미 실패하던 케이스)로 막힌 작업: 사용자가 사유를 적어 그 케이스만 허용한다 → 검증 제한으로 기록
        if (t.phase !== 'blocked' || t.blockKind !== 'prefail') throw new UserError('기존 실패로 막힌 작업에서만 예외를 승인할 수 있음');
        if (!text) throw new UserError('기존 실패를 허용하는 사유를 적어야 함 (검증 제한으로 기록됨)');
        const it = t.items.find((i) => i.id === t.blockItem);
        const cases = it ? this.prefails(t, it).map((c) => c.id) : [];
        if (!cases.length) throw new UserError('허용할 기존 실패가 없음 (다시 시도로 시작 기준을 다시 잰다)');
        t.limits = [...(t.limits || []), { at: now(), kind: 'prefail', item: it.id, cases, reason: text }];
        this.store.appendApproval(t.id, { action: 'prefail-waive', item: it.id, cases, reason: text });
        t.phase = t.blockedFrom || 'running';
        this.clearBlock(t);
        this.bump(t, `기존 실패 예외 승인 (${it.id})`);
        this.event(t, { type: 'review', item: it.id, status: 'warn', summary: `기존 실패 ${cases.length}건을 사유와 함께 허용 (검증 제한) — ${text}`, detail: cases.map((c) => `- ${c}`).join('\n') });
        break;
      }
      case 'accept':
      case 'reject': {
        // 예외만 확인 설정에서 자동 완료된 작업(사용자 미확인)은 나중에 사용자가 확인해 수락·반려할 수 있다
        const late = t.phase === 'done' && t.acceptance?.decision === 'auto';
        if (!late) need('accept_review');
        if (action === 'reject' && !text) throw new UserError('반려 사유를 적어야 함');
        // M5: 교차 검토가 완료를 보류하면(유효한 이견·필수 검토 막힘·판정 만료) 수락할 수 없다. 반려는 언제나 할 수 있다
        if (action === 'accept' && !late) {
          const hold = this.reviewHold(t);
          if (hold) throw new UserError(hold);
        }
        this.decide(t, action, text, { late });
        return t;
      }
      case 'review-retry': {
        // M5: 사용자가 다시 검토를 요청한다 (막힘·만료·미검토·통과 뒤). 새 판정은 자동 재시도 1회를 다시 갖는다.
        // 수정 1차(차단 1): 같은 변경본에 미해결 유효한 이견이 있으면 다시 검토로 보류를 우회할 수 없다 (수정 또는 사유 있는 수용)
        need('accept_review');
        if (!t.config.review) throw new UserError('이 작업은 교차 검토를 쓰지 않음');
        const od = reviewState(t).openDissent;
        if (od) throw new UserError(`같은 변경본에 미해결 유효한 이견이 있어 다시 검토할 수 없음 (판정 ${od.n}) — 요구 변경으로 수정하거나 사유를 적어 "이견 수용"`);
        this.openReview(t, '사용자가 다시 검토를 요청함', 'user');
        this.store.appendApproval(t.id, { action: 'review-retry', tree: t.review.pending.tree, checkpoint: t.review.pending.checkpoint });
        break;
      }
      case 'review-waive': {
        // M5: 필수 검토가 막힌 완료 후보를 사유와 함께 미검토로 수락한다 (미검토 이력은 완료 뒤에도 남음)
        need('accept_review');
        const rs = reviewState(t);
        // 수정 2차(차단 1): 모든 수락 경로에 같은 보류 규칙 — 같은 변경본에 미해결 유효한 이견이 있으면 마지막 판정이 막힘이어도 미검토 수락 불가
        if (rs.openDissent) throw new UserError(`같은 변경본에 미해결 유효한 이견이 있어 미검토로 수락할 수 없음 (판정 ${rs.openDissent.n}) — 요구 변경으로 수정하거나 사유를 적어 "이견 수용"`);
        const cur = rs.current;
        if (!cur || cur.expired || !cur.blocked || cur.unreviewed) throw new UserError('필수 검토가 막힌 완료 후보에서만 미검토로 수락할 수 있음');
        if (!text) throw new UserError('미검토로 수락하는 사유를 적어야 함 (미검토 이력으로 남음)');
        const v = t.review.history.at(-1);
        v.unreviewed = { by: 'user', text, at: now() };
        this.store.appendApproval(t.id, { action: 'review-waive', text, n: v.n, kind: v.kind, reason: v.reason, tree: v.tree });
        this.event(t, { type: 'review', stage: 'review', status: 'warn', summary: `필수 검토 막힘을 미검토로 수락 — ${text}`, detail: `${VERDICT_KO[v.kind]}: ${v.reason}` });
        t.acceptCheck = { ...(t.acceptCheck || { at: now(), mode: acceptModeOf(t) }), exceptions: acceptExceptions(t) };
        this.decide(t, 'accept', text, { late: false });
        return t;
      }
      case 'review-accept': {
        // M5: 유효한 이견을 사용자가 사유와 함께 수용하고 수락한다 (수정하려면 요구 변경)
        need('accept_review');
        const od = reviewState(t).openDissent;
        if (!od) throw new UserError('수용할 유효한 이견이 없음');
        if (!text) throw new UserError('이견을 수용하는 사유를 적어야 함');
        const v = t.review.history.find((h) => h.n === od.n);
        v.dissentAccepted = { text, at: now() };
        this.store.appendApproval(t.id, { action: 'review-accept', text, n: v.n, dissents: v.dissents.filter((d) => d.valid).map((d) => `${d.file}:${d.line}`), tree: v.tree });
        this.event(t, { type: 'review', stage: 'review', status: 'warn', summary: `교차 검토 이견을 사유와 함께 수용 — ${text}` });
        t.acceptCheck = { ...(t.acceptCheck || { at: now(), mode: acceptModeOf(t) }), exceptions: acceptExceptions(t) };
        this.decide(t, 'accept', text, { late: false });
        return t;
      }
      case 'followup-adopt': {
        // 후속 제안 채택 = 요구 변경 시작. 다음 요구 초안에 새 요구로 들어가고, 요구 버전과 계획을 다시 승인해야 활성화된다.
        const f = this.followup(t, body.id);
        if (f.status !== 'proposed') throw new UserError(`${f.id}는 지금 채택할 수 없음 (${FOLLOWUP_KO[f.status] || f.status})`);
        const draftOpen = t.phase === 'intent_review' && t.reqs.draft?.resume;
        const fromBlock = t.phase === 'blocked' && REQ_CHANGE_FROM.has(t.blockedFrom);
        if (!draftOpen && !REQ_CHANGE_FROM.has(t.phase) && !fromBlock) throw new UserError(`지금 단계(${t.phase})에서는 요구를 바꿀 수 없어 후속 제안을 채택할 수 없음`);
        Object.assign(f, { status: 'adopted', adoptedAt: now() });
        this.store.appendApproval(t.id, { action: 'followup-adopt', id: f.id, text: f.text });
        if (draftOpen) {
          this.draftFollowups(t);
          R.bump(t);
          this.event(t, { type: 'review', stage: 'intent', status: 'ok', summary: `후속 제안 ${f.id} 채택 → 요구 초안에 ${f.reqId}로 추가 (승인해야 반영)` });
          return t;
        }
        if (fromBlock) {
          t.phase = t.blockedFrom;
          this.clearBlock(t);
        }
        if (!t.reqChange) t.reqChange = { at: now(), from: t.phase };
        this.event(t, { type: 'review', stage: 'intent', status: 'warn', summary: `후속 제안 ${f.id} 채택 → 요구 변경 (진행 중인 단계가 끝나면 요구 확인으로 돌아감)` });
        break;
      }
      case 'followup-dismiss': {
        const f = this.followup(t, body.id);
        if (f.status !== 'proposed') throw new UserError(`${f.id}는 지금 접을 수 없음 (${FOLLOWUP_KO[f.status] || f.status})`);
        Object.assign(f, { status: 'dismissed', dismissedAt: now(), note: text || '' });
        this.store.appendApproval(t.id, { action: 'followup-dismiss', id: f.id, text });
        this.event(t, { type: 'review', status: 'ok', summary: `후속 제안 ${f.id} 접음${text ? ` — ${text}` : ''}` });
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
      this.startRun(t, '앱 재시작');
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
  bump(t, why = '') {
    if (this.store.leaseTampered(t)) {
      const msg = '시도 기록(lease.json)이 앱 밖에서 바뀜 (서명 없음·틀림) — 앱 기록으로 덮음';
      t.tamper = [...(t.tamper || []), { at: now(), what: '시도 번호 올림', origin: [], app: [msg] }].slice(-50);
      this.event(t, { type: 'check', status: 'fail', summary: msg });
    }
    const n = this.store.bump(t);
    this.startRun(t, why);
    return n;
  }

  /** M3: 새 시도의 실행 기록을 연다 (그때의 요구·계획 버전). 시도 번호가 오를 때마다 (bump·재시작) */
  startRun(t, why) {
    const runs = (t.runs ||= []);
    if (runs.length && runs.at(-1).attempt === t.attempt) return runs.at(-1);
    runs.push(newRun(t.attempt, why || '새 시도', t.phase, R.approvedVersion(t), t.plan?.version || 0));
    if (runs.length > MAX_RUNS) t.runs = runs.slice(-MAX_RUNS);
    return t.runs.at(-1);
  }

  /** 지금 시도의 실행 기록 (예전 작업처럼 없으면 연다) */
  run(t) {
    const last = t.runs?.at(-1);
    return last && last.attempt === t.attempt ? last : this.startRun(t, '기록 시작 (이 시도 전의 기록 없음)');
  }

  /** 수정 1차: 지금 승인된 요구·계획 버전 (시도 안에서 바뀔 수 있어 로그·요약마다 남긴다) */
  versions(t) {
    return { reqVersion: R.approvedVersion(t), planVersion: t.plan?.version || 0 };
  }

  /** 실행 기록에 로그 한 줄 (관문 명령·에이전트 호출). 버전은 호출·검사 시작 때 값을 넘기면 그것을 쓴다 */
  runLog(t, entry) {
    const r = this.run(t);
    r.logs.push({ at: now(), ...this.versions(t), ...entry });
    if (r.logs.length > MAX_RUN_LOGS) r.logs = r.logs.slice(-MAX_RUN_LOGS);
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
      case 'review':
        return this.stepReview(t);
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
    this.bump(t, `요구 변경 (요구 v${R.approvedVersion(t)}에서)`);
    t.reqChange = null;
    t.pendingPlan = null;
    R.openDraft(t, cur, { resume });
    this.draftFollowups(t);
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
    // 후속 제안: 이 버전에 들어갔으면 요구 승인됨 (계획 승인 뒤 활성), 초안에서 빠졌으면 제외
    for (const f of t.followups || []) {
      if (f.status !== 'drafted') continue;
      const live = items.find((r) => r.id === f.reqId);
      Object.assign(f, live ? { status: 'approved', reqVersion: version, reqText: live.text } : { status: 'dropped', droppedAt: now() });
    }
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
        // 새 문서 단계: 이전 문서 단계(요구 변경 전 구현)의 불일치 보고·검사 결과는 지금 코드와 맞지 않아 새로 받는다
        t.docMismatches = [];
        t.docCheck = null;
        delete t.docRetryArmed; // 새 문서 단계의 첫 실행은 재시도가 아님
        this.event(t, { type: 'phase', status: 'ok', summary: '모든 항목 완료 → 문서화' });
      } else this.toCandidate(t, '모든 항목 완료');
      return;
    }
    if (item.stage === 'pending') {
      // node 프로필의 케이스 항목은 실패 재현부터 (그 밖은 실패 재현 단계 없음)
      item.stage = caseMode(t, item) ? 'red' : 'implement';
      if (item.stage !== 'red') item.marks.red = 'skip';
      item.startedAt = now();
    }
    if (!item.baseTree) {
      item.baseTree = git.snapshot(this.dir(t));
      item.baseSeq = (t.completions || []).length; // 이 시점 뒤에 완료된 다른 항목의 결과는 itemBase가 경로별로 기준에 넣는다
    }
    // 항목 시작 기준: 전체 테스트를 한 번 돌려 테스트 수·skip·todo·사전 실패를 남긴다 (같은 id로 이어지면 유지)
    if (!item.baseline && t.config.testAll) return this.measureBaseline(t, item);
    // node 프로필: 시작 기준을 잴 수 없거나 기존 실패(이 항목의 대상이 아닌 케이스)가 있으면 기본 차단한다
    if (t.config.profile === 'node' && !this.baselineOk(t, item)) return;
    // 재시도 집계는 실제 호출·검사가 시작될 때 (noteRetryStart — agentCall·gate). 예산·실행 경계에 막히면 표시를 보존한다 (수정 2차)
    switch (item.stage) {
      case 'red':
        return this.doRed(t, item);
      case 'implement':
        return this.doImplement(t, item);
      case 'verify':
        return this.doGate(t, item, 'verify', item.verify, 'lint');
      case 'lint':
        return this.doLint(t, item);
      case 'reverify':
        if (t.config.profile === 'node') return this.doReverify(t, item);
        return this.doGate(t, item, 'reverify', t.config.testAll || item.verify, 'done');
      default:
        throw new Error(`알 수 없는 항목 단계: ${item.stage}`);
    }
  }

  /**
   * 시작 기준의 실패 케이스가 지금 이 항목의 대상인가 (실패 재현 후보). 기준은 같은 id로 재계획해도 이어받으므로,
   * 측정 때 적은 target이 아니라 지금 항목의 케이스 참조·테스트 파일로 다시 판정한다 (수정 1차).
   */
  isTarget(t, item, c) {
    if (!caseMode(t, item)) return false;
    return item.testCases.some((x) => caseId(x.file, x.name) === c.id) || Boolean(c.fileLevel && testFilesOf(item).includes(c.file));
  }

  /** 기존 실패: 시작 기준에서 실패한 케이스 중 지금 이 항목의 대상이 아니고 아직 허용하지 않은 것 */
  prefails(t, item) {
    const waived = new Set(this.waivedCases(t, item));
    return (item.baseline?.failedCases || []).filter((c) => !this.isTarget(t, item, c) && !waived.has(c.id));
  }

  /**
   * node 프로필의 시작 기준 확인. 보고가 없으면(시간 초과·보고 해석 불가) 막고 "다시 시도"로 다시 잰다 (blockKind 'baseline').
   * 기존 실패가 있으면 케이스 단위 분류와 함께 막는다 (blockKind 'prefail'): 다시 시도 = 다시 잼, 예외 승인 = prefail-waive {text}.
   */
  baselineOk(t, item) {
    const b = item.baseline;
    if (!b || b.at === undefined) return true;
    if (b.error) {
      this.block(t, `${item.id} 시작 기준을 잴 수 없음 — ${b.error}. 원인을 없앤 뒤 "다시 시도"하면 다시 잰다 (기준 없이 진행하지 않음)`, { kind: 'baseline', item: item.id });
      return false;
    }
    const pf = this.prefails(t, item);
    if (pf.length) {
      this.block(
        t,
        `${item.id} 시작 때 이미 실패하던 케이스 ${pf.length}건 (기존 실패, 기본 차단):\n${pf.map((c) => `- ${c.id} · ${CASE_KO[c.status]}${c.diag?.line ? ` · ${c.diag.file}:${c.diag.line}` : ''} — ${c.why}`).join('\n')}\n고친 뒤 "다시 시도"(다시 잼)하거나, 사유를 적어 예외로 승인한다 (검증 제한으로 기록)`,
        { kind: 'prefail', item: item.id },
      );
      return false;
    }
    return true;
  }

  async measureBaseline(t, item) {
    const cmd = t.config.testAll;
    const r = await this.gate(t, item, 'baseline', cmd, { baseline: true });
    if (r.halt) return;
    // 기준 실행도 같은 작업 트리에서 돈다: 보호 파일·테스트를 바꿨으면 되돌리고 기록한다 (항목 실패로 세지는 않음)
    this.gateEnforce(t, item, 'baseline');
    if (r.report !== undefined) {
      item.baseline = { at: now(), code: r.code, ...baselineOf(r.report), ...(r.report ? { failedCases: r.failedCases || [] } : { error: r.reportError }) };
    } else if (t.config.profile === 'node') item.baseline = { at: now(), code: r.code, error: r.reportError || '실행 보고를 붙이지 못함' };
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

  /** 항목의 기준(itemBase)으로 변경 검사·복구. 실패 재현 뒤에는 케이스 파일을 재현 때 내용으로 잠근다 */
  itemEnforce(t, item, stage, after = git.snapshot(this.dir(t))) {
    return [...this.generalEnforce(t, item, stage, after), ...this.enforceLock(t, item, stage)];
  }

  /** 일반 변경 검사 (항목 기준 대비: 테스트 경로·보호 파일·우회 표시). 잠금 검사는 따로 (enforceLock) */
  generalEnforce(t, item, stage, after = git.snapshot(this.dir(t))) {
    const b = this.itemBase(t, item);
    return this.enforce(t, item, stage, b.tree, after, null, b.lines);
  }

  /**
   * 실패 재현(또는 변경 전 통과) 뒤 케이스 파일 잠금: 재현한 테스트를 약하게 고쳐 "같은 케이스"를 통과시키지 못하게,
   * 바뀐 케이스 파일은 재현 때 tree로 되돌리고 위반으로 센다. 테스트를 바꿔야 하면 재계획(같은 id → 다시 실패 재현).
   */
  enforceLock(t, item, stage) {
    if (!item?.red?.tree || !caseMode(t, item)) return [];
    const locked = new Set(item.testCases.map((c) => repoPath(c.file)));
    const ws = this.dir(t);
    const changed = git.changes(ws, item.red.tree, git.snapshot(ws)).filter((c) => locked.has(c.path));
    if (!changed.length) return [];
    for (const c of changed) git.restoreFile(ws, item.red.tree, c.path);
    const violations = changed.map((c) => ({ kind: 'test-locked', file: c.path, restore: true }));
    this.recordViolations(t, item, stage, violations);
    return violations;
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
      this.noteDissent(t, item, 'blocked', reason);
      const undone = violations.length ? ` (규칙 위반 ${violations.length}건은 처리함)` : '';
      this.block(t, `${item.id} 진행 불가 — 에이전트: ${reason}${undone}`, { kind: 'agent', item: item.id });
      return;
    }
    if (res.output.needsReplan) {
      this.noteDissent(t, item, 'replan', res.output.replanReason || '사유 없음');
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
    // node 프로필의 케이스 항목: 검증은 앱이 케이스 참조로 만든 실행 인수로 같은 케이스를 돌린다
    if (stage === 'verify' && caseMode(t, item)) return this.doVerifyCases(t, item);
    // 계획의 testFiles: 저장소에 있고, 이 항목에서 만들었거나 항목 시작 때 이미 있던 파일이어야 한다 (검증 전과 완료 때 확인)
    if (stage === 'verify') {
      const { problems } = this.checkTestFiles(t, item);
      if (problems.length) return this.failTestFiles(t, item, stage, problems);
    }
    // node 프로필: node --test 명령이면 실행 보고로 판정 (그 밖의 검사 명령은 종료 코드 — config의 재현 가능한 검사 명령)
    const judge = t.config.profile === 'node' && isNodeTest(cmd) ? { testFiles: testFilesOf(item), full: stage === 'reverify' && cmd === t.config.testAll } : null;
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
      if (stage === 'verify') item.check = { at: now(), cmd, code: r.code, stats: r.verdict?.stats };
      if (next === 'done') return this.completeItem(t, item);
      item.marks[stage] = 'ok';
      item.stage = next;
      this.save(t);
      return;
    }
    const judged = r.verdict && !r.verdict.ok ? `\n실행 보고 판정 실패:\n${r.verdict.problems.map((p) => `- ${p}`).join('\n')}` : '';
    this.fail(t, item, stage, `${STAGE_KO[stage]} 실패: \`${cmd}\` → ${r.timedOut ? '시간 초과' : `exit ${r.code}`}${judged}\n${r.tail.slice(-3000)}`);
  }

  /** 항목 완료: testFiles 확인 → 증거 기록 → 완료 결과·검증본. recheck: 재검증에서 다시 돌린 같은 케이스 */
  completeItem(t, item, recheck = null) {
    const { problems, evidence } = this.checkTestFiles(t, item);
    if (problems.length) return this.failTestFiles(t, item, 'reverify', problems);
    item.testEvidence = evidence;
    item.evidence = this.evidenceOf(t, item, recheck);
    if (item.evidence.type === 'no-case' && t.config.profile === 'node') {
      t.limits = [...(t.limits || []), { at: now(), kind: 'no-case', item: item.id, reason: '케이스 참조(testCases)가 없는 예전 계획 항목 — 검증 명령의 실행 보고로만 판정' }];
    }
    item.marks.reverify = 'ok';
    item.stage = 'done';
    item.doneAt = now();
    const tree = git.snapshot(this.dir(t));
    // 완료 결과: 이 항목보다 먼저 시작해 나중에 이어지는 항목(재계획)의 변경 검사 기준이 된다 (itemBase)
    t.completions = [...(t.completions || []), { item: item.id, at: item.doneAt, from: this.itemBase(t, item).tree, to: tree }];
    // 검증본: 돌아갈 지점 (격리 공간의 앱 전용 ref + 패치 파일)
    this.addCheckpoint(t, item.id, item.title, tree);
    const ev = (item.testEvidence || []).map((e) => `- ${e.file}: ${e.how}`).join('\n');
    const proof = this.evidenceText(item.evidence);
    this.event(t, {
      type: 'phase',
      item: item.id,
      status: 'ok',
      summary: `${item.id} 완료 — 증거: ${EVIDENCE_KO[item.evidence.type]}`,
      detail: [proof, ev ? `테스트 파일 (testFiles):\n${ev}` : ''].filter(Boolean).join('\n\n') || undefined,
      evidence: item.evidence.type,
    });
  }

  /** 유형별 증거 (PLAN-final F2) */
  evidenceOf(t, item, recheck) {
    const pick = (cs) => (cs || []).map(({ id, file, name, status, why }) => ({ id, file, name, status, why }));
    if (caseMode(t, item)) {
      const red = pick(item.red?.cases);
      const green = pick(item.green?.cases);
      const again = pick(recheck);
      if (item.kind === 'refactor') return { type: 'same-before-after', before: red, green, recheck: again };
      if (item.kind === 'satisfied') return { type: 'existing-result', cases: red, recheck: again };
      return { type: 'fail-to-pass', source: item.red?.source, red, green, recheck: again };
    }
    if (['config', 'chore'].includes(item.kind)) return { type: 'check-command', cmd: item.check?.cmd || item.verify, code: item.check?.code ?? null, stats: item.check?.stats };
    return { type: 'no-case', cmd: item.check?.cmd || item.verify, code: item.check?.code ?? null };
  }

  evidenceText(e) {
    const ids = (cs, st) => (cs || []).map((c) => `- ${c.id} (${st || CASE_KO[c.status]})`).join('\n');
    if (e.type === 'fail-to-pass') {
      return `실패→통과 (${e.source === 'start' ? '항목 시작 기준에서 실패' : '테스트 준비 뒤 실패'}):\n실패 재현\n${ids(e.red)}\n검증\n${ids(e.green)}\n재검증\n${ids(e.recheck)}`;
    }
    if (e.type === 'same-before-after') return `변경 전후 같은 케이스 통과:\n변경 전\n${ids(e.before)}\n변경 뒤\n${ids(e.green)}\n재검증\n${ids(e.recheck)}`;
    if (e.type === 'existing-result') return `이미 충족 — 기존 케이스가 지금 통과:\n${ids(e.cases)}\n재검증\n${ids(e.recheck)}`;
    return `검사 명령 \`${e.cmd}\` → exit ${e.code}`;
  }

  /** 지정 케이스 실행 결과 기록 (분류 표) */
  casesEvent(t, item, stage, label, cases, status, cmd) {
    this.event(t, {
      type: 'cases',
      stage,
      item: item.id,
      status,
      cmd: cmd || undefined,
      summary: `${label}: ${tally(cases)} (지정 케이스 ${cases.length}건)`,
      detail: formatCases(cases),
      cases,
    });
  }

  /**
   * 지정 케이스(testCases)를 실행해 분류한다. 실행 인수는 앱이 승인한 테스트 명령의 옵션과 케이스 참조로 만든다 (caseCommand).
   * 없는 파일은 실행하지 않고 "파일 없음". 케이스 없이 파일 단위로만 끝난 파일은 이름 패턴 없는 확인 실행으로 대상 0건과 조기 종료를 가린다.
   * 실행 뒤 변경 검사(테스트가 파일을 바꿈)는 결과의 violations로.
   */
  async runCases(t, item, stage, label, { enforce = true } = {}) {
    const ws = this.dir(t);
    const targets = item.testCases.map((c) => ({ file: repoPath(c.file), name: c.name }));
    const missing = [...new Set(targets.map((c) => c.file))].filter((f) => {
      try {
        return !fs.lstatSync(path.join(ws, f)).isFile();
      } catch {
        return true;
      }
    });
    const present = targets.filter((c) => !missing.includes(c.file));
    let r = { report: null, code: 0, tail: '', timedOut: false };
    let cmd = '';
    if (present.length) {
      cmd = caseCommand(t.config.testAll, present);
      r = await this.gate(t, item, stage, cmd, { report: true, soft: true, label: `${label} — 케이스 실행` });
      if (r.halt) return { halt: true };
    }
    let cases = classifyCases({ report: r.report, targets, missing, exit: r.code, timedOut: r.timedOut, tail: r.tail, root: ws });
    for (const f of new Set(cases.filter((c) => c.ambiguous).map((c) => c.file))) {
      const p = await this.gate(t, item, stage, fileCommand(t.config.testAll, [f]), { report: true, soft: true, label: `${label} — 대상 확인 실행 (이름 패턴 없이, 동적 하위 케이스의 부모 포함)` });
      if (p.halt) return { halt: true };
      cases = cases.map((c) => (c.ambiguous && c.file === f ? resolveProbe(c, p.report, ws) : c));
    }
    return { cases, cmd, violations: enforce ? this.gateEnforce(t, item, stage) : [] };
  }

  /**
   * 실패 재현 단계 (node 프로필의 케이스 항목).
   * feature·fix: 지정 케이스가 모두 단언 실패여야 한다. 항목 시작 상태에서 이미 그러면 그대로(source 'start'),
   *   아니면 테스트 준비 호출(같은 세션, 승인된 테스트 파일만 쓸 수 있음)로 테스트를 쓰게 하고 다시 확인한다(source 'prepare').
   *   준비 뒤에도 재현되지 않으면 실패 +1 (분류·사유를 다음 준비 호출에 알림).
   * refactor: 지정 케이스가 변경 전에 모두 통과해야 한다. satisfied: 지금 모두 통과해야 한다 (구현·검증 없이 린트·재검증으로).
   *   통과하지 않으면 계획이 틀린 것이라 재계획한다.
   * 확인한 시점의 tree(red.tree)로 케이스 파일을 잠근다 (enforceLock).
   */
  async doRed(t, item) {
    const ws = this.dir(t);
    if (TEST_ITEM.has(item.kind)) {
      const prepared = Boolean(item.prepNext);
      if (prepared) {
        const p = await this.doPrepare(t, item);
        if (p.stop) return;
        if (p.violations.length) {
          return this.fail(t, item, 'red', `테스트 준비 호출의 규칙 위반 — 승인된 테스트 파일(${this.prepPaths(item).join(', ')})만 쓸 수 있음:\n${formatViolations(p.violations)}`, { to: 'red' });
        }
      }
      const run = await this.runCases(t, item, 'red', '실패 재현');
      if (run.halt) return;
      if (run.violations.length) return this.fail(t, item, 'red', `실패 재현 실행 뒤 규칙 위반:\n${formatViolations(run.violations)}`, { to: 'red' });
      const ok = run.cases.every((c) => c.status === 'fail');
      this.casesEvent(t, item, 'red', ok ? '실패 재현 확인' : prepared ? '실패 재현 안 됨' : '항목 시작 상태 — 아직 재현 안 됨 (테스트 준비 호출로)', run.cases, ok ? 'ok' : prepared ? 'fail' : 'warn', run.cmd);
      let cases = run.cases;
      if (ok && prepared && t.config.lintFix) {
        // 잠그기 전에 승인한 린트 자동 수정을 준비한 테스트에 돌린다: 잠근 뒤에는 고칠 수 없으므로 (수정 1차).
        // 고친 내용이 있으면 같은 케이스가 여전히 단언 실패인지 다시 확인하고 그 상태로 잠근다
        const fx = await this.redLintFix(t, item);
        if (fx.halt) return;
        if (fx.fail) return this.fail(t, item, 'red', fx.fail, { to: 'red', cases: fx.cases });
        if (fx.cases) cases = fx.cases;
      }
      if (ok) {
        item.red = { at: now(), source: prepared ? 'prepare' : 'start', cases, tree: git.snapshot(ws) };
        item.prepNext = false;
        item.marks.red = 'ok';
        item.lastFailure = null;
        item.stage = 'implement';
        this.save(t);
        return;
      }
      if (!prepared) {
        // 항목 시작 상태: 테스트를 아직 쓰지 않았으니 실패로 세지 않고 준비 호출로 넘어간다
        item.prepNext = true;
        item.lastFailure = { stage: 'red', message: `항목 시작 상태에서 지정 케이스 결과:\n${formatCases(run.cases)}`, at: now(), cases: run.cases };
        this.save(t);
        return;
      }
      return this.fail(
        t,
        item,
        'red',
        `실패 재현 안 됨 — 지정 케이스가 모두 단언 실패여야 한다 (단언 실패만 "실패 재현"으로 인정, 파일 없음·실행 오류·대상 0건·통과는 인정하지 않음):\n${formatCases(run.cases)}`,
        { to: 'red', cases: run.cases },
      );
    }
    const refactor = item.kind === 'refactor';
    const run = await this.runCases(t, item, 'red', refactor ? '변경 전 통과 확인' : '기존 검사 결과 확인');
    if (run.halt) return;
    if (run.violations.length) return this.fail(t, item, 'red', `${STAGE_KO.red} 실행 뒤 규칙 위반:\n${formatViolations(run.violations)}`, { to: 'red' });
    const ok = run.cases.every((c) => c.status === 'pass');
    this.casesEvent(t, item, 'red', refactor ? '변경 전 통과 확인' : '기존 검사 결과 확인', run.cases, ok ? 'ok' : 'fail', run.cmd);
    if (!ok) {
      const what = refactor ? '리팩터링 항목의 지정 케이스가 변경 전에 통과하지 않음' : '이미 충족(satisfied) 항목의 지정 케이스가 지금 통과하지 않음';
      return this.toReplan(t, item, `${item.id} ${what} — 계획을 고쳐야 함:\n${formatCases(run.cases)}`);
    }
    item.red = { at: now(), source: 'start', cases: run.cases, tree: git.snapshot(ws) };
    item.marks.red = 'ok';
    if (refactor) item.stage = 'implement';
    else {
      // 이미 충족: 구현·검증 호출 없이 린트·재검증(같은 케이스 + 프로젝트)으로
      Object.assign(item.marks, { implement: 'skip', verify: 'skip' });
      item.green = { at: now(), cases: run.cases };
      item.stage = 'lint';
    }
    this.save(t);
  }

  /**
   * 실패 재현 단계의 린트 자동 수정 (잠그기 전). 승인된 테스트 경로 밖의 변경은 되돌린다(린트 단계에서 다시 돈다).
   * 테스트가 바뀌었으면 같은 케이스를 다시 실행해 모두 단언 실패인지 확인한다.
   * { halt } | { fail: 메시지, cases } | { cases?: 다시 확인한 분류 }
   */
  async redLintFix(t, item) {
    const ws = this.dir(t);
    const before = git.snapshot(ws);
    const g = await this.gate(t, item, 'red', t.config.lintFix, { soft: true, label: '린트 자동 수정 — 준비한 테스트 (잠그기 전)' });
    if (g.halt) return { halt: true };
    const v = this.enforce(t, item, 'red', before, git.snapshot(ws), this.prepPaths(item));
    const bad = v.filter((x) => x.kind !== 'out-of-scope');
    if (bad.length) return { fail: `린트 자동 수정(\`${t.config.lintFix}\`) 뒤 규칙 위반:\n${formatViolations(bad)}` };
    if (!git.changes(ws, before, git.snapshot(ws)).length) return {};
    const run = await this.runCases(t, item, 'red', '린트 자동 수정 뒤 실패 재현 다시 확인');
    if (run.halt) return { halt: true };
    if (run.violations.length) return { fail: `실패 재현 실행 뒤 규칙 위반:\n${formatViolations(run.violations)}` };
    const ok = run.cases.every((c) => c.status === 'fail');
    this.casesEvent(t, item, 'red', '린트 자동 수정 뒤 실패 재현 다시 확인', run.cases, ok ? 'ok' : 'fail', run.cmd);
    if (!ok) return { fail: `린트 자동 수정 뒤 실패 재현이 깨짐 — 지정 케이스가 모두 단언 실패여야 한다:\n${formatCases(run.cases)}`, cases: run.cases };
    return { cases: run.cases };
  }

  /**
   * 잠근 케이스 파일을 린트 수정(승인한 자동 수정 명령 또는 린트 수정 호출)이 바꿨을 때 (수정 1·2차).
   * 호출부가 일반 변경 검사(보호 파일·테스트 경로·우회 표시)를 먼저 돌린 뒤 부른다 — 그 검사를 통과해 남은 변경만 다룬다.
   * 잠근 시점의 코드(구현 제외)에 ① 바뀐 케이스 파일과 ② 이번 린트 수정(before 이후)이 바꾼 승인된 테스트 경로(testFiles·tests)를
   * 얹어 같은 케이스를 다시 실행한다. 나머지 차이(구현)는 작업 트리만 잠시 잠근 시점 내용으로 돌렸다가 되살린다 — 임시 index로
   * tree 단위로 바꾸므로(git.checkoutTree) 파일↔디렉터리 교체도 왕복되고 격리 공간의 index는 건드리지 않는다
   * (git diff --check 같은 린트가 보는 상태를 바꾸지 않음). 되살릴 때는 재확인 실행이 바꾼 파일까지 재확인 직전 상태로
   * 돌린다 — 중단(halt)·예외여도 (미완료 패치에 임시 변경이 들어가지 않게, 수정 3차).
   * gv: 호출부의 일반 변경 검사 위반. 바뀐 케이스 파일이나 함께 얹을 보조 파일에 위반이 남아 있으면(되돌리지 않는 우회 표시 등)
   * 그 변경으로 다시 잠그지 않는다 — 다음 호출이 위반 없이 다시 고칠 수 있게 (수정 3차).
   * 거절(위반·재현 깨짐)할 때는 케이스 파일(잠근 내용)과 같은 호출이 바꾼 보조 파일(호출 전 내용)을 함께 되돌려 서로 맞는 상태로 둔다 (수정 4차).
   * 파일↔디렉터리 전환이 그 자리의 무시된 로컬 파일을 지우게 되면: 재확인 왕복은 그 파일을 보존했다가 되살리고,
   * 거절 원복은 전환하지 않고 사유와 함께 막는다 (수정 4차).
   * 실패 재현(feature·fix: 단언 실패, refactor·satisfied: 통과)이 그대로면 그 상태로 다시 잠그고, 아니면 케이스 파일을 잠근 내용으로
   * 되돌리고 위반으로 센다. 구현을 포함한 tree의 결과는 실패 재현으로 기록하지 않는다.
   * { ok: true } | { ok: false, message, cases } | { halt: true }
   */
  async relock(t, item, stage, what, before = null, gv = []) {
    if (!item?.red?.tree || !caseMode(t, item)) return { ok: true };
    const ws = this.dir(t);
    const locked = new Set(item.testCases.map((c) => repoPath(c.file)));
    const cur = git.snapshot(ws);
    const diff = git.changes(ws, item.red.tree, cur).map((c) => c.path);
    const changed = diff.filter((f) => locked.has(f));
    const approved = (f) => testFilesOf(item).includes(f) || matchAny(f, item.tests || []);
    const helpers = before ? git.changes(ws, before, cur).map((c) => c.path).filter((f) => approved(f) && !locked.has(f)) : [];
    // 일반 변경 검사(보호 파일 등)가 이 호출의 잠긴 케이스·승인 테스트 변경을 하나라도 되돌렸으면, 같은 호출의 나머지
    // 테스트 변경(케이스·보조 파일)도 받지 않고 함께 되돌린다 — 일부만 돌아가 서로 맞지 않게 되지 않도록 (메인 수정)
    const undone = [...new Set(gv.filter((v) => v.restore && (locked.has(v.file) || approved(v.file))).map((v) => v.file))];
    if (!changed.length && !(undone.length && helpers.length)) return { ok: true };
    const apply = new Set([...changed, ...helpers]);
    // 거절: 케이스 파일은 잠근 내용, 함께 바꾼 보조 파일은 이 호출 전 내용으로 한꺼번에 (작업 트리만, index 그대로)
    const reject = () => {
      const target = git.pickPaths(ws, git.pickPaths(ws, cur, item.red.tree, new Set(changed)), before || cur, new Set(helpers));
      const lost = git.ignoredConflicts(ws, target);
      if (lost.length) {
        this.block(
          t,
          `${what}을 되돌리려면 파일↔디렉터리 전환이 필요하지만 그 자리의 무시된 로컬 파일이 지워짐: ${lost.join(', ')} — 옮기거나 지운 뒤 다시 시도 (되돌리지 않음: ${[...apply].join(', ')})`,
          { item: item.id },
        );
        return null;
      }
      git.checkoutTree(ws, git.snapshot(ws), target);
      const violations = changed.map((f) => ({ kind: 'test-locked', file: f, restore: true }));
      this.recordViolations(t, item, stage, violations);
      const also = helpers.length ? `\n같은 호출이 바꾼 승인 테스트도 호출 전 내용으로 되돌림: ${helpers.join(', ')}` : '';
      return `${formatViolations(violations)}${also}`;
    };
    if (undone.length) {
      const done = reject();
      if (done === null) return { halt: true };
      return {
        ok: false,
        message: `${what}이 바꾼 테스트 일부(${undone.join(', ')})가 변경 검사로 되돌려져, 같은 호출의 나머지 테스트 변경도 다시 잠그지 않고 함께 되돌림 (케이스는 잠근 내용, 함께 바꾼 승인 테스트도 호출 전 내용으로 되돌림: ${helpers.join(', ') || '없음'}):\n${done}`,
      };
    }
    const bad = gv.filter((v) => apply.has(v.file));
    if (bad.length) {
      const files = [...new Set(bad.map((v) => v.file))].join(', ');
      const done = reject();
      if (done === null) return { halt: true };
      return {
        ok: false,
        message: `${what}이 바꾼 테스트(${files})에 변경 검사 위반이 남아 있어 다시 잠그지 않음 → 잠근(호출 전) 내용으로 되돌림 (위반 없이 다시 고친다):\n${done}`,
      };
    }
    const label = `${what}한 잠긴 테스트 — 실패 재현 다시 확인 (구현 제외${helpers.length ? `, 함께 바꾼 승인 테스트 ${helpers.join(', ')} 포함` : ''})`;
    const probe = git.pickPaths(ws, item.red.tree, cur, apply); // 잠근 tree + 바뀐 케이스 파일·보조 파일 (구현 제외)
    let run;
    const touched = new Set();
    const kept = git.stashPaths(ws, git.ignoredConflicts(ws, probe)); // 전환이 지울 무시된 로컬 파일은 잠시 보존
    try {
      git.checkoutTree(ws, cur, probe); // 작업 트리만 (index 그대로)
      run = await this.runCases(t, item, 'red', label, { enforce: false });
    } finally {
      // 중단·예외여도: 재확인 실행이 바꾼 파일까지 작업 트리를 재확인 직전(cur)으로 되살린다
      const after = git.snapshot(ws);
      for (const c of git.changes(ws, probe, after)) touched.add(c.path);
      git.checkoutTree(ws, after, cur);
      git.unstashPaths(ws, kept);
    }
    if (run.halt) return { halt: true };
    const want = TEST_ITEM.has(item.kind) ? 'fail' : 'pass';
    const ok = !touched.size && run.cases.every((c) => c.status === want);
    this.casesEvent(t, item, 'red', label, run.cases, ok ? 'ok' : 'fail', run.cmd);
    if (ok) {
      item.red = { ...item.red, tree: probe, cases: run.cases, relocked: [...(item.red.relocked || []), { at: now(), stage, what, files: changed, helpers }] };
      this.save(t);
      return { ok: true };
    }
    const done = reject();
    if (done === null) return { halt: true };
    const need = want === 'fail' ? '단언 실패' : '통과';
    return {
      ok: false,
      cases: run.cases,
      message: `${what}이 잠긴 테스트를 바꿨지만, 구현을 뺀 코드에서 지정 케이스가 모두 ${need}가 아님${touched.size ? ' (실행이 파일을 바꿈)' : ''} → 잠근 내용으로 되돌림:\n${formatCases(run.cases)}\n${done}`,
    };
  }

  /** 테스트 준비 호출이 쓸 수 있는 경로: 이 항목의 테스트 파일(testFiles·케이스 파일)과 tests */
  prepPaths(item) {
    return [...new Set([...testFilesOf(item), ...(item.tests || [])])];
  }

  /**
   * 테스트 준비 호출 (선택: 항목 시작 상태에서 재현되지 않을 때만). 구현과 같은 세션을 쓰고, 승인된 테스트 파일 밖의 변경은 되돌린다.
   * { stop: true } — 호출 안 함·실패·막힘·재계획 / { violations } — 규칙 위반 (호출부가 실패로 센다)
   */
  async doPrepare(t, item) {
    const res = await this.agentCall(t, { stage: 'prepare', item, prompt: P.prepare(t, item), schema: P.IMPLEMENT_SCHEMA, tools: EDIT_TOOLS, resume: item.sessionId });
    if (res.skipped || res.halt) return { stop: true };
    const b = this.itemBase(t, item);
    const violations = this.enforce(t, item, 'prepare', b.tree, git.snapshot(this.dir(t)), this.prepPaths(item), b.lines);
    if (!res.ok || t.phase !== 'running') {
      if (violations.length) this.noteViolations(item, 'red', violations);
      return { stop: true };
    }
    if (res.sessionId) item.sessionId = res.sessionId;
    item.resetNote = null;
    if (res.output.blocked) {
      const reason = String(res.output.blockedReason || '').trim();
      if (!reason) {
        this.fail(t, item, 'red', '진행 불가(blocked)를 알렸지만 사유(blockedReason)가 없음 — 무엇이 왜 불가능한지 적어야 함', { to: 'red' });
        return { stop: true };
      }
      item.lastBlocked = { at: now(), reason };
      this.noteDissent(t, item, 'blocked', reason);
      this.block(t, `${item.id} 진행 불가 (테스트 준비) — 에이전트: ${reason}`, { kind: 'agent', item: item.id });
      return { stop: true };
    }
    if (res.output.needsReplan) {
      this.noteDissent(t, item, 'replan', res.output.replanReason || '사유 없음');
      this.toReplan(t, item, `${item.id} 테스트 준비 중 에이전트가 재계획을 요청함: ${res.output.replanReason || '사유 없음'}`);
      return { stop: true };
    }
    item.lastSummary = res.output.summary || '';
    return { violations };
  }

  /** 검증 (케이스 항목): 같은 케이스가 모두 통과해야 한다 */
  async doVerifyCases(t, item) {
    const { problems } = this.checkTestFiles(t, item);
    if (problems.length) return this.failTestFiles(t, item, 'verify', problems);
    const run = await this.runCases(t, item, 'verify', '검증 — 같은 케이스');
    if (run.halt) return;
    if (run.violations.length) return this.fail(t, item, 'verify', `검증 실행 뒤 규칙 위반:\n${formatViolations(run.violations)}`);
    const ok = run.cases.every((c) => c.status === 'pass');
    this.casesEvent(t, item, 'verify', '검증 — 같은 케이스', run.cases, ok ? 'ok' : 'fail', run.cmd);
    if (!ok) return this.fail(t, item, 'verify', `검증 실패 — 지정 케이스가 모두 통과해야 함:\n${formatCases(run.cases)}`, { cases: run.cases });
    item.green = { at: now(), cases: run.cases };
    item.marks.verify = 'ok';
    item.stage = 'lint';
    this.save(t);
  }

  /**
   * 재검증 (node 프로필): 린트(수정) 뒤 ① 항목 재검증 — 같은 케이스(케이스 항목) 또는 항목 검사 명령,
   * ② 프로젝트 재검증 — 전체 테스트(시작 기준과 비교, 승인한 기존 실패만 허용)와 타입 검사(켰을 때).
   * 모두 돌리고 실패를 함께 알린다 (린트 수정이 만든 회귀가 어디서 드러났는지 보이게).
   */
  async doReverify(t, item) {
    const c = t.config;
    const problems = [];
    const diags = [];
    let recheck = null;
    const exit = (r) => (r.timedOut ? '시간 초과' : `exit ${r.code}`);
    const verdict = (r) => (r.verdict && !r.verdict.ok ? `\n${r.verdict.problems.map((p) => `- ${p}`).join('\n')}` : '');
    // 전체 실행에서 드러난 실패 케이스 (승인한 기존 실패 제외): 분류·위치를 실패 기록과 다음 구현 프롬프트로
    const fails = [];
    const newFails = (r) => (r.failedCases || []).filter((x) => !x.waived);
    const casesOf = (r) => (newFails(r).length ? `\n실패한 케이스 (케이스 단위 분류):\n${formatCases(newFails(r))}` : '');
    if (caseMode(t, item)) {
      const run = await this.runCases(t, item, 'reverify', '항목 재검증 — 같은 케이스');
      if (run.halt) return;
      if (run.violations.length) return this.fail(t, item, 'reverify', `항목 재검증 실행 뒤 규칙 위반:\n${formatViolations(run.violations)}`);
      const ok = run.cases.every((x) => x.status === 'pass');
      this.casesEvent(t, item, 'reverify', '항목 재검증 — 같은 케이스', run.cases, ok ? 'ok' : 'fail', run.cmd);
      recheck = run.cases;
      if (!ok) problems.push(`항목 재검증 (같은 케이스) 실패:\n${formatCases(run.cases)}`);
    } else if (item.verify) {
      const judge = isNodeTest(item.verify) ? { testFiles: testFilesOf(item) } : null;
      const r = await this.gate(t, item, 'reverify', item.verify, { judge, label: '항목 재검증' });
      if (r.halt) return;
      const v = this.gateEnforce(t, item, 'reverify');
      if (v.length) return this.fail(t, item, 'reverify', `항목 재검증 명령 뒤 규칙 위반:\n${formatViolations(v)}`);
      if (!r.ok) {
        fails.push(...newFails(r));
        problems.push(`항목 재검증 실패: \`${item.verify}\` → ${exit(r)}${verdict(r)}${casesOf(r)}\n${r.tail.slice(-1500)}`);
      }
    }
    const full = await this.gate(t, item, 'reverify', c.testAll, { judge: { testFiles: testFilesOf(item), full: true }, label: '프로젝트 재검증 — 전체 테스트' });
    if (full.halt) return;
    const fv = this.gateEnforce(t, item, 'reverify');
    if (fv.length) return this.fail(t, item, 'reverify', `프로젝트 재검증 명령 뒤 규칙 위반:\n${formatViolations(fv)}`);
    if (!full.ok) {
      fails.push(...newFails(full));
      problems.push(`프로젝트 재검증 (전체 테스트) 실패: \`${c.testAll}\` → ${exit(full)}${verdict(full)}${casesOf(full)}`);
    }
    if (c.typecheckOn && c.typecheck) {
      const tc = await this.gate(t, item, 'reverify', c.typecheck, { diag: true, label: '프로젝트 재검증 — 타입 검사' });
      if (tc.halt) return;
      const tv = this.gateEnforce(t, item, 'reverify');
      if (tv.length) return this.fail(t, item, 'reverify', `타입 검사 명령 뒤 규칙 위반:\n${formatViolations(tv)}`);
      if (!tc.ok) {
        diags.push(...(tc.diags || []));
        problems.push(`프로젝트 재검증 (타입 검사) 실패: \`${c.typecheck}\` → ${exit(tc)}\n${tc.diags?.length ? `위치·규칙·해결법:\n${formatDiags(tc.diags)}` : tc.tail.slice(-1500)}`);
      }
    }
    if (problems.length) {
      const cases = [...(recheck || []).filter((x) => x.status !== 'pass'), ...fails.filter((x) => !(recheck || []).some((y) => y.id === x.id))];
      return this.fail(t, item, 'reverify', problems.join('\n\n'), { cases, diags: [...cases.map((x) => x.diag).filter(Boolean), ...diags] });
    }
    return this.completeItem(t, item, recheck);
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
      const before = git.snapshot(this.dir(t));
      if ((await this.gate(t, item, 'lint', c.lintFix, { soft: true })).halt) return;
      item.lintFixed = true;
      // 자동 수정 명령도 변경 검사를 받는다 (우회 표시를 넣거나 보호 파일을 고치는 수정기). 일반 검사를 먼저 하고,
      // 그 검사를 통과해 남은 잠긴 테스트 변경만 재확인해 잠금에 반영한 뒤 잠금 검사를 한다 (수정 2차)
      const gv = this.generalEnforce(t, item, 'lint');
      const rl = await this.relock(t, item, 'lint', '린트 자동 수정', before, gv);
      if (rl.halt) return;
      const v = [...gv, ...this.enforceLock(t, item, 'lint')];
      if (!rl.ok) return this.fail(t, item, 'lint', `${rl.message}${gv.length ? `\n${formatViolations(gv)}` : ''}`, { cases: rl.cases });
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
    const r = await this.gate(t, item, 'lint', c.lint, { diag: true });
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
      const where = r.diags?.length ? `\n위치·규칙·해결법:\n${formatDiags(r.diags)}` : '';
      this.fail(t, item, 'lint', `린트 실패가 ${c.maxLintFixes}번 고친 뒤에도 남음: \`${c.lint}\`${where}\n${r.tail.slice(-3000)}`, { diags: r.diags });
      return;
    }
    const beforeFix = git.snapshot(this.dir(t));
    const res = await this.agentCall(t, {
      stage: 'lint-fix',
      item,
      prompt: P.lintFix(t, item, c.lint, r.tail, r.diags),
      schema: P.SUMMARY_SCHEMA,
      tools: EDIT_TOOLS,
      resume: item.sessionId,
    });
    if (res.skipped || res.halt) return;
    // 일반 변경 검사 → (호출이 성공했으면) 남은 잠긴 테스트 변경의 재확인·재잠금 → 잠금 검사 (수정 2차)
    const gv = this.generalEnforce(t, item, 'lint-fix');
    let rl = { ok: true };
    if (res.ok && t.phase === 'running') {
      rl = await this.relock(t, item, 'lint-fix', '린트 수정', beforeFix, gv);
      if (rl.halt) return;
    }
    const violations = [...gv, ...this.enforceLock(t, item, 'lint-fix')];
    if (!rl.ok) {
      item.lintAttempts = (item.lintAttempts || 0) + 1;
      return this.fail(t, item, 'lint', `${rl.message}${violations.length ? `\n${formatViolations(violations)}` : ''}`, { cases: rl.cases });
    }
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

  /** M4: 설정의 양식·문서 경로 → 풀린 세트 (작업 생성 때 검사, 예전 작업은 문서 단계에서) */
  resolveDocs(config) {
    try {
      return resolveDocSet(loadDocSet(this.templatesDir, config.docTemplate), config.docOutput, { protectedGlobs: config.protected, testGlobs: config.testGlobs });
    } catch (e) {
      if (e instanceof DocSetError) throw new UserError(e.message);
      throw e;
    }
  }

  /** M4: 양식 파일을 산출 경로에 놓는다 (없는 파일만, 예전 단일 템플릿은 프롬프트로 주므로 놓지 않음). 놓은 경로 목록 */
  seedDocs(t, set) {
    if (set.legacy) return [];
    const ws = this.dir(t);
    const seeded = [];
    for (const f of set.files) {
      const dst = path.join(ws, f.path);
      if (fs.existsSync(dst)) continue;
      const src = path.join(this.templatesDir, set.name, f.template);
      if (!fs.existsSync(src)) throw new UserError(`양식 파일이 없음: ${src}`);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      seeded.push(f.path);
    }
    return seeded;
  }

  /**
   * 문서 단계 (M4). 양식 세트의 산출 파일만 쓸 수 있고(밖은 되돌림 + 실패, M1a 변경 검사), 앱이 산출 파일·필수 섹션 본문·
   * 참조(승인 요구 ID·코드 경로·테스트 경로)를 검사한다. 에이전트가 요구와 구현이 다르다고 보고하면(mismatches)
   * 수락 보류 예외로 남겨 사용자 판단을 기다린다 (M3 경로).
   */
  async stepDocs(t) {
    let set;
    try {
      if (!t.docSet) t.docSet = this.resolveDocs(t.config); // 예전 작업: 지금 설정으로 푼다
      set = t.docSet;
      const seeded = this.seedDocs(t, set);
      if (seeded.length) this.event(t, { type: 'check', stage: 'docs', status: 'ok', summary: `양식 파일을 산출 경로에 놓음: ${seeded.join(', ')}` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      return this.block(t, `문서 양식을 쓸 수 없음 — ${e.message}`);
    }
    const ws = this.dir(t);
    const paths = set.files.map((f) => f.path);
    const legacyTemplate = set.legacy ? fs.readFileSync(set.files[0].template, 'utf8') : '';
    const changed = git.changes(ws, t.workspace?.startTree || git.snapshot(ws), git.snapshot(ws)).filter((c) => !paths.includes(c.path));
    const before = git.snapshot(ws);
    const res = await this.agentCall(t, {
      stage: 'docs',
      prompt: P.docs(t, set, { template: legacyTemplate, failure: t.docFailure, changed }),
      schema: P.DOCS_SCHEMA,
      tools: EDIT_TOOLS,
      resume: t.docSession,
    });
    if (res.skipped || res.halt) return;
    // 실패한 호출이 바꾼 것도 문서 범위 검사로 되돌린다 (산출 문서 안의 글은 코드가 아니라 우회 표시 검사에서 뺀다)
    const violations = this.enforce(t, null, 'docs', before, git.snapshot(ws), paths, before, { suppressionAllow: paths });
    if (!res.ok || t.phase !== 'docs') return;
    if (res.sessionId) t.docSession = res.sessionId;
    this.noteMismatches(t, res.output?.mismatches);
    const after = git.snapshot(ws);
    const check = checkDocs({
      files: set.files.map((f) => {
        const file = path.join(ws, f.path);
        return { ...f, content: git.isFile(ws, after, f.path) ? fs.readFileSync(file, 'utf8') : null };
      }),
      approvedIds: R.approvedReqs(t).map((r) => r.id),
      knownIds: [...new Set((t.reqs?.approved || []).flatMap((v) => v.items.map((r) => r.id)))],
      isFile: (p) => git.isFile(ws, after, p),
      testGlobs: t.config.testGlobs,
      // 수정 1차: 승인 계획의 테스트 파일(testFiles·testCases)은 테스트 glob 밖이어도 테스트 경로 (파일 존재는 그대로 확인)
      testPaths: t.items.flatMap(testFilesOf),
    });
    const scope = violations.filter((v) => v.restore);
    if (scope.length) check.problems.push({ file: '(문서 범위)', kind: 'out-of-scope', text: `산출 경로 밖 변경을 되돌림: ${[...new Set(scope.map((v) => v.file))].join(', ')}` });
    check.ok = !check.problems.length;
    t.docCheck = { at: now(), ...check };
    if (check.ok) {
      this.event(t, { type: 'check', stage: 'docs', status: 'ok', summary: `문서 검사 통과 — ${set.title}: ${paths.join(', ')}`, detail: docCheckLines(check) });
      this.addCheckpoint(t, 'docs', `문서 ${paths.join(', ')}`, after);
      t.docFailure = null;
      this.toCandidate(t, '문서 검사 통과');
      return;
    }
    const problem = formatDocProblems(check.problems);
    t.docAttempts = (t.docAttempts || 0) + 1;
    this.trigger(t, 'fails', 'docs');
    t.docFailure = problem;
    const short = check.problems.map((p) => `${p.file}: ${p.text}`).join(' / ');
    this.event(t, { type: 'check', stage: 'docs', status: 'fail', summary: `문서 검사 실패 (${t.docAttempts}/3): ${short.length > 600 ? `${short.slice(0, 600)}…` : short}`, detail: `${problem}\n\n${docCheckLines(check)}` });
    // 다음 문서 실행(자동 재시도 또는 막힘 뒤 사용자 재개)이 실제로 시작될 때 재시도로 센다 (수정 2차: 막힘 뒤 재개 포함)
    t.docRetryArmed = true;
    if (t.docAttempts >= 3) this.block(t, `문서 검사 3회 실패: ${short.length > 600 ? `${short.slice(0, 600)}…` : short}`);
  }

  /**
   * 제약 기록의 재시도 (수정 2차): 실패 뒤 같은 항목·문서 단계의 호출이나 검사가 실제로 시작될 때만 센다.
   * 비용 상한·실행 경계에 막혀 시작하지 못하면 표시를 남겨 두고, 실제로 시작할 때 센다.
   */
  noteRetryStart(t, item, stage) {
    if (stage === 'docs') {
      if (!t.docRetryArmed) return;
      delete t.docRetryArmed;
      this.trigger(t, 'retries', 'docs');
    } else if (item?.retryArmed) {
      delete item.retryArmed;
      this.trigger(t, 'retries', 'items');
    }
  }

  /** M4: 문서 단계 에이전트가 보고한 요구·구현 불일치 → 수락 보류 예외 (ledger.acceptExceptions의 doc-mismatch) */
  noteMismatches(t, list) {
    const got = (Array.isArray(list) ? list : [])
      .map((m) => ({ req: String(m?.req || '').trim(), detail: String(m?.detail || '').trim().slice(0, 1000) }))
      .filter((m) => m.detail);
    if (!got.length) return;
    const have = new Set((t.docMismatches || []).map((m) => `${m.req}\n${m.detail}`));
    const fresh = got.filter((m) => !have.has(`${m.req}\n${m.detail}`)).map((m) => ({ ...m, at: now(), attempt: t.attempt }));
    if (!fresh.length) return;
    t.docMismatches = [...(t.docMismatches || []), ...fresh];
    this.event(t, {
      type: 'review',
      stage: 'docs',
      status: 'warn',
      summary: `문서 단계 에이전트가 요구·구현 불일치 ${fresh.length}건 보고 — 완료를 사용자 판단까지 보류`,
      detail: fresh.map((m) => `- ${m.req || '(요구 미지정)'}: ${m.detail}`).join('\n'),
    });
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
    const cp = { n, item: itemId, title, at: now(), attempt: t.attempt, tree, commit, ref, from, files: git.changes(ws, from, tree), filesAll: git.changes(ws, start, tree), patch: files, hash };
    t.checkpoints = [...(t.checkpoints || []), cp];
    this.run(t).checkpoints.push({ n, item: itemId, tree, commit, at: cp.at });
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

  /** 사용자 수락·반려 기록 (수락 화면·자동 완료 뒤 확인·M5 미검토 수락·이견 수용 수락 공통) */
  decide(t, action, text, { late = false } = {}) {
    const limit = limitText(t);
    const check = t.acceptCheck || { mode: acceptModeOf(t), exceptions: acceptExceptions(t) };
    const review = this.reviewSummary(t);
    t.acceptance = {
      decision: action,
      text,
      at: now(),
      mode: check.mode,
      exceptions: check.exceptions,
      limit,
      evidence: evidenceTally(t),
      checkpoints: (t.checkpoints || []).length,
      ...(review ? { review } : {}),
      ...(late ? { late: true, autoAt: t.acceptance.at } : {}),
    };
    this.store.appendApproval(t.id, { action, text, limit, evidence: t.acceptance.evidence, mode: check.mode, exceptions: check.exceptions, ...(review ? { review } : {}), ...(late ? { late: true } : {}) });
    t.phase = action === 'accept' ? 'done' : 'rejected';
    if (!late || action === 'reject') t.doneAt = now();
    const after = late ? ' (자동 완료 뒤 사용자 확인)' : '';
    this.event(t, {
      type: 'review',
      status: action === 'accept' ? 'ok' : 'fail',
      summary: action === 'accept' ? `사용자 수락 → 작업 완료${after}${limit ? ` (${limit})` : ''}` : `사용자 반려${after}: ${text}`,
    });
  }

  // ───────────── M5: 교차 검토 ─────────────

  /** 제약 기록: 검사별 발동 횟수 (작업 단위, 재계획·요구 변경 뒤에도 유지) */
  trigger(t, group, key, n = 1) {
    t.triggers ||= { violations: {}, fails: {}, cases: {}, retries: {} };
    const g = (t.triggers[group] ||= {});
    g[key] = (g[key] || 0) + n;
  }

  /** 수락 기록에 붙이는 판정 요약 (검토를 쓰지 않았고 이력도 없으면 null) */
  reviewSummary(t) {
    const s = reviewState(t);
    const c = s.current;
    if (!s.enabled && !c) return null;
    if (!c) return { kind: null, backend: s.backend, model: s.model, required: s.required };
    return {
      n: c.n,
      kind: c.kind,
      backend: c.backend,
      model: c.model,
      required: c.required,
      tree: c.tree,
      checkpoint: c.checkpoint,
      expired: c.expired,
      dissents: (c.dissents || []).filter((d) => d.valid).map((d) => `${d.file}:${d.line}`),
      unreviewed: c.unreviewed || null,
      dissentAccepted: c.dissentAccepted || null,
    };
  }

  /** 교차 검토가 완료(수락)를 보류하는 사유 (없으면 null) */
  reviewHold(t) {
    if (!t.config.review) return null;
    const rs = reviewState(t);
    const cur = rs.current;
    if (rs.openDissent) return `교차 검토의 유효한 이견이 남아 있음 (판정 ${rs.openDissent.n}, 같은 변경본) — 요구 변경으로 수정하거나, 사유를 적어 "이견 수용"으로 수락`;
    if (!cur) return '교차 검토 판정이 없음 — "다시 검토"로 검토해야 수락할 수 있음';
    if (cur.expired) return `교차 검토 판정이 만료됨 (${cur.expiredWhy}) — "다시 검토"로 지금 변경본을 검토해야 함`;
    if (cur.kind === 'valid' && !cur.dissentAccepted) return '교차 검토의 유효한 이견이 남아 있음 — 요구 변경으로 수정하거나, 사유를 적어 "이견 수용"으로 수락';
    if (cur.blocked && !cur.unreviewed) return '필수 검토가 막혀 있음 — "다시 검토" 또는 사유를 적어 "미검토로 수락"';
    return null;
  }

  /**
   * 완료 후보: 자동 검사(와 문서 검사)를 모두 통과한 마지막 검증본. 교차 검토를 켰으면 그 tree의 판정이 없을 때만 검토하고(작업당 한 번),
   * 같은 변경본의 판정이 있으면 그대로 쓴다. 검토 뒤 변경본이 바뀌었으면 이전 판정을 만료로 기록하고 다시 검토한다.
   */
  toCandidate(t, why) {
    if (!t.config.review) return this.toAcceptReview(t, why);
    t.review ||= { history: [], pending: null, costUsd: 0, calls: 0, tokens: { input: 0, output: 0 } };
    const last = t.review.history.at(-1);
    if (last && !last.expired && last.tree === this.lastTree(t)) return this.toAcceptReview(t, `${why} (같은 변경본의 교차 검토 판정 ${VERDICT_KO[last.kind]} 유지)`);
    this.openReview(t, why, 'auto');
  }

  /** 검토를 연다 (완료 후보 또는 사용자 "다시 검토"). 이전 판정의 tree가 지금 변경본과 다르면 만료로 기록한다 */
  openReview(t, why, by) {
    const tree = this.lastTree(t);
    const n = (t.checkpoints || []).at(-1)?.n || 0;
    for (const h of t.review.history) {
      if (h.expired || h.tree === tree) continue;
      h.expired = { at: now(), reason: `검토 뒤 변경본이 바뀜 (검증본 ${h.checkpoint} → ${n})`, tree };
      this.event(t, { type: 'review', stage: 'review', status: 'warn', summary: `교차 검토 판정 만료 — 판정 ${h.n}(${VERDICT_KO[h.kind]}, 검증본 ${h.checkpoint}) 뒤 변경본이 바뀜 → 다시 검토` });
    }
    t.review.pending = { tree, checkpoint: n, at: now(), why, by, attempts: [] };
    t.phase = 'review';
    this.event(t, { type: 'phase', stage: 'review', status: 'ok', summary: `${why} → 교차 검토 (${t.config.review}:${t.config.reviewModel || DEFAULT_REVIEW_MODEL}, 검증본 ${n}${t.config.reviewRequired ? ', 필수' : ''})` });
  }

  /** 검토에 넘기는 검사 증거: 완료 항목마다 유형·증거(케이스 결과·검사 명령)와 문서 검사 결과 */
  reviewEvidence(t) {
    const lines = [];
    for (const i of t.items.filter((x) => x.stage === 'done')) {
      const e = i.evidence;
      lines.push(`- ${i.id} (${i.kind || '유형 없음'}) ${i.title} — 요구 ${(i.reqs || []).join(', ')} · 증거: ${e ? EVIDENCE_KO[e.type] : '없음'}`);
      if (e) lines.push(...this.evidenceText(e).split('\n').map((l) => `    ${l}`));
    }
    if (t.docCheck?.ok) lines.push(`- 문서 검사 통과: ${(t.docSet?.files || []).map((f) => f.path).join(', ')}`);
    return lines.join('\n');
  }

  /**
   * 교차 검토 한 번 (M5). 승인 요구·검증본 diff(시작 → 완료 후보)·검사 증거만 넘기고, 읽기 전용으로 격리 공간에서 돌린다.
   * 분류: 통과·유효한 이견(인용 위치가 변경본에 있음)·근거 무효·검토 불가. 근거 무효·검토 불가는 자동 재시도 최대 1회.
   * 그 뒤에도 막히면 필수 검토는 사용자 결정(다시 검토·사유를 적은 미검토 수락)까지 완료를 보류하고, 필수가 아니면 미검토로 남기고 진행한다.
   * 유효한 이견은 자동 재구현하지 않는다 (수정은 사용자가 요구 변경으로, 아니면 사유를 적어 수용).
   */
  async stepReview(t) {
    const p = t.review?.pending;
    if (!p) return this.toCandidate(t, '교차 검토 다시 열기');
    const c = t.config;
    const ws = this.dir(t);
    // 검토 중 변경본이 바뀌었으면(예전 기록과 섞임 등) 지금 변경본으로 다시 연다
    if (p.tree !== this.lastTree(t)) return this.openReview(t, p.why, p.by);
    const start = t.workspace?.startTree || p.tree;
    const changed = git.changes(ws, start, p.tree);
    const cap = capOf(c.reviewMaxUsd);
    let skip = null;
    if (!this.reviewer) skip = '검토 백엔드가 없음 (실행기에 검토 백엔드를 넘기지 않음)';
    // 수정 2차(차단 3): 예전에 저장된 설정처럼 상한은 있는데 양수 토큰 가격이 없으면 비용을 환산할 수 없어 상한을 적용하지 못한다 → 부르지 않음
    else if (Number.isFinite(cap) && !(Number(c.reviewUsdPerMTok) > 0)) skip = `검토 비용 상한(${usd(cap)})을 적용할 수 없어 부르지 않음 — 저장된 설정에 검토 토큰 가격(reviewUsdPerMTok)이 없음`;
    else if ((t.review.costUsd || 0) >= cap) skip = `검토 비용 상한에 닿아 부르지 않음 — 검토 누적 ${usd(t.review.costUsd)} / ${usd(cap)}`;
    const att = t.attempt;
    const call = `${t.id}:${att}.${++this.seq}`;
    let res;
    let log = null;
    if (skip) res = { ok: false, kind: 'skip', error: skip };
    else {
      const diff = git.diffPatch(ws, start, p.tree).toString('utf8');
      const prompt = reviewPrompt({
        reqVersion: R.approvedVersion(t),
        reqs: R.approvedReqs(t),
        diff,
        changed,
        evidence: this.reviewEvidence(t),
        limit: limitText(t),
        checkpoint: p.checkpoint,
      });
      const before = git.snapshot(ws);
      const watch = this.watch(t);
      const cur = { stage: 'review', item: null, startedAt: now(), call };
      t.current = cur;
      this.event(t, { type: 'agent', stage: 'review', status: 'run', call, summary: `교차 검토 — ${c.review}:${c.reviewModel || DEFAULT_REVIEW_MODEL} 호출 (${call}, 시도 ${p.attempts.length + 1})` });
      try {
        res = await this.reviewer.run({
          cwd: ws,
          prompt,
          model: c.reviewModel || DEFAULT_REVIEW_MODEL,
          timeoutMs: Math.max(1, Number(c.reviewTimeoutSec) || 600) * 1000,
          usdPerMTok: c.reviewUsdPerMTok,
          ...this.procHooks(t, 'review'),
        });
      } catch (e) {
        res = { ok: false, kind: 'spawn', error: e.message };
      }
      const costUsd = res.costUsd || 0;
      if (this.isStale(t, att)) {
        if (this.owns(t)) {
          if (t.current === cur) t.current = null;
          t.review.costUsd = (t.review.costUsd || 0) + costUsd;
        }
        this.late(t, { call, stage: 'review', attempt: att, ok: Boolean(res.ok), summary: res.ok ? res.output.summary : res.error, costUsd });
        return;
      }
      if (t.current === cur) t.current = null;
      t.review.costUsd = (t.review.costUsd || 0) + costUsd;
      t.review.calls = (t.review.calls || 0) + 1;
      t.review.tokens = { input: (t.review.tokens?.input || 0) + (res.tokens?.input || 0), output: (t.review.tokens?.output || 0) + (res.tokens?.output || 0) };
      log = this.reviewLog(t, { call, prompt, res });
      // 원본·앱 상태가 바뀌었으면 막는다 (M2 쓰기 거부 검사)
      if (this.tamperCheck(t, watch, '교차 검토 호출')) return;
      if (res.reaped === false) {
        this.block(t, `교차 검토 호출 뒤 ${this.procsReason((t.procs || []).filter((x) => x.stuck))}`, { kind: 'procs' });
        return;
      }
      // 읽기 전용 검토가 격리 공간을 바꿨으면 되돌리고 검토 불가로 (그 판정은 믿지 않는다)
      const after = git.snapshot(ws);
      if (after !== before) {
        const touched = git.changes(ws, before, after);
        for (const f of touched) git.restoreFile(ws, before, f.path);
        res = { ...res, ok: false, kind: 'write', error: `검토가 격리 공간을 바꿈 (되돌림): ${touched.map((f) => f.path).join(', ')}` };
      }
      // 수정 1차(차단 5): 비용 상한이 있으면 응답 뒤에 안 비용으로 판정한다. CLI는 사용량을 응답 뒤에 알려 주므로 호출 중 청구를
      // 미리 막지는 못한다 — 대신 상한을 넘긴 응답·환산 근거(토큰 사용량)가 없는 응답은 통과·이견으로 쓰지 않고, 관측 비용은 그대로 둔다
      if (Number.isFinite(cap) && res.ok) {
        if (res.usage === false) res = { ...res, ok: false, kind: 'cost', error: '비용 환산 근거 없음 — codex가 토큰 사용량을 알려 주지 않아 검토 비용 상한을 확인할 수 없음 (이 응답은 판정으로 쓰지 않음)' };
        else if (t.review.costUsd > cap) res = { ...res, ok: false, kind: 'cost', error: `검토 비용 상한 초과 (검토 누적 ${usd(t.review.costUsd)} > ${usd(cap)}) — 이 응답은 판정으로 쓰지 않음` };
      }
    }
    const cls = classifyReview(res, { changed, read: (f) => git.readBlob(ws, p.tree, f), readStart: (f) => git.readBlob(ws, start, f) });
    const attempt = { at: now(), call, kind: cls.kind, reason: cls.reason, error: res.ok ? null : res.kind || 'error', costUsd: res.costUsd || 0, tokens: res.tokens || null, sessionId: res.sessionId || null, log };
    p.attempts.push(attempt);
    this.runLog(t, { kind: 'review', stage: 'review', item: null, call, status: cls.kind, tree: p.tree, log });
    const detail = [
      cls.summary ? `요약: ${cls.summary}` : '',
      // 수정 2차(차단 4): 지운 파일의 인용은 지금 변경본의 근거와 구분해 "삭제된 근거"로
      cls.dissents.map((d) => `- ${d.valid ? (d.deleted ? '유효 (삭제된 근거 — 지우기 전 내용)' : d.changed === false ? '유효 (바뀌지 않은 파일)' : '유효') : '근거 무효'} ${d.file}:${d.line} — ${d.issue}${d.req ? ` (${d.req})` : ''}${d.valid ? '' : ` [${d.why}]`}`).join('\n'),
    ]
      .filter(Boolean)
      .join('\n');
    // 상한에 닿았거나(부르지 않음·초과·환산 근거 없음) 백엔드가 없으면 자동 재시도하지 않는다
    const retryable = (cls.kind === 'invalid' || cls.kind === 'unavailable') && res.kind !== 'skip' && res.kind !== 'cost' && !((t.review.costUsd || 0) >= cap);
    if (retryable && p.attempts.length < 2) {
      this.event(t, { type: 'review', stage: 'review', status: 'warn', call, summary: `교차 검토 ${VERDICT_KO[cls.kind]}: ${cls.reason} → 자동 재시도 1회`, detail: detail || undefined, costUsd: attempt.costUsd });
      return; // 단계는 review 그대로: 루프가 한 번 더 부른다
    }
    const required = Boolean(c.reviewRequired);
    const blockedKind = cls.kind === 'invalid' || cls.kind === 'unavailable';
    const v = {
      n: t.review.history.length + 1,
      at: now(),
      tree: p.tree,
      checkpoint: p.checkpoint,
      backend: c.review,
      model: c.reviewModel || DEFAULT_REVIEW_MODEL,
      required,
      why: p.why,
      retry: p.by === 'user' ? 'user' : null,
      kind: cls.kind,
      reason: cls.reason,
      summary: cls.summary,
      dissents: cls.dissents,
      attempts: p.attempts,
      blocked: blockedKind && required,
      unreviewed: blockedKind && !required ? { by: 'auto', text: '필수 검토가 아님 — 미검토로 진행', at: now() } : null,
      dissentAccepted: null,
      expired: null,
    };
    t.review.history.push(v);
    t.review.pending = null;
    const head = {
      pass: '교차 검토 통과',
      valid: `교차 검토 유효한 이견 — 완료 보류 (자동 재구현하지 않음: 요구 변경으로 수정하거나 사유를 적어 수용)`,
      invalid: required ? '교차 검토 근거 무효 (재시도 뒤에도) — 필수 검토 막힘: 다시 검토 또는 사유를 적어 미검토로 수락' : '교차 검토 근거 무효 (재시도 뒤에도) — 필수 아님: 미검토로 진행',
      unavailable: required ? '교차 검토 불가 — 필수 검토 막힘: 다시 검토 또는 사유를 적어 미검토로 수락' : '교차 검토 불가 — 필수 아님: 미검토로 진행',
    }[cls.kind];
    this.event(t, { type: 'review', stage: 'review', status: cls.kind === 'pass' ? 'ok' : 'warn', call, summary: `${head} — ${cls.reason}`, detail: detail || undefined, costUsd: attempt.costUsd });
    this.toAcceptReview(t, `${p.why} → 교차 검토 ${VERDICT_KO[cls.kind]}`);
  }

  /** 검토 호출 로그 (프롬프트·응답)를 관문 로그와 같은 폴더에. 파일 이름 (못 쓰면 null) */
  reviewLog(t, { call, prompt, res }) {
    try {
      const file = this.store.logFile(t, 'review');
      const out = res.ok ? JSON.stringify(res.output, null, 2) : `오류 (${res.kind || 'error'}): ${res.error || ''}${res.raw ? `\n\n원문:\n${res.raw}` : ''}`;
      const head = [`호출 ${call}`, `교차 검토 ${t.config.review}:${t.config.reviewModel || DEFAULT_REVIEW_MODEL}`, `비용 ${usd(res.costUsd)} · 토큰 입력 ${res.tokens?.input || 0} / 출력 ${res.tokens?.output || 0}${res.sessionId ? ` · 스레드 ${res.sessionId}` : ''}`];
      fs.writeFileSync(file, `${head.join('\n')}\n\n## 프롬프트\n${prompt}\n\n## 응답 (${res.ok ? '성공' : '실패'})\n${out}\n`);
      return path.basename(file);
    } catch {
      return null;
    }
  }

  /** 마지막 항목(과 문서) 뒤: 사용자 수락 대기. 기록된 검증 제한(프로필 없음이면 케이스 확인 없음)과 유형별 증거 집계를 함께 보인다 */
  toAcceptReview(t, why) {
    t.phase = 'accept_review';
    t.checkedAt = now();
    const limit = limitText(t);
    const n = evidenceTally(t);
    const counts = Object.entries(EVIDENCE_KO)
      .filter(([k]) => n[k])
      .map(([k, ko]) => `${ko} ${n[k]}`)
      .join(' · ');
    // M3 (F4·F8): 수락을 사용자 판단까지 보류하는 예외를 분류해 남긴다. 예외만 확인 설정이어도 예외가 있으면 보류한다.
    const mode = acceptModeOf(t);
    const exceptions = acceptExceptions(t);
    t.acceptCheck = { at: now(), mode, exceptions };
    const held = exceptions.length ? `수락 보류 예외 ${exceptions.length}건 (설정과 무관하게 사용자 판단까지 보류):\n${exceptions.map((e) => `- ${EXCEPTION_KO[e.kind]}: ${e.text}`).join('\n')}` : '';
    this.event(t, {
      type: 'phase',
      status: 'warn',
      summary: `${why} → 사용자 수락 대기 — ${limit || '케이스 단위 실패→통과 확인 적용'}`,
      detail: [counts ? `유형별 증거: ${counts}` : '', held].filter(Boolean).join('\n\n') || undefined,
    });
    if (mode !== 'exceptions' || exceptions.length) return;
    // 예외만 확인 + 예외 없음: 자동 완료, 사용자 미확인으로 표시 (나중에 사용자가 확인해 수락·반려할 수 있다)
    t.acceptance = { decision: 'auto', unconfirmed: true, text: '', at: now(), mode, exceptions, limit, evidence: n, checkpoints: (t.checkpoints || []).length };
    this.store.appendApproval(t.id, { action: 'auto-complete', mode, exceptions, limit, evidence: n });
    t.phase = 'done';
    t.doneAt = now();
    this.event(t, { type: 'review', status: 'ok', summary: '예외 없음 → 자동 완료 (예외만 확인 설정) — 사용자 미확인' });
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
    this.noteRetryStart(t, item, stage);
    // 실제 남은 예산을 넘지 않게 백만분의 1달러 단위로 내림한다 (올려 맞추지 않는다. 그보다 작은 잔액은 위에서 막음)
    const maxBudgetUsd = Number.isFinite(left) ? Math.floor(left * 1e6) / 1e6 : undefined;
    // 수정안 호출은 초안 전용 세션이라 계획 대화에 남지 않는다: 여기서 피드백을 쓰면 계획에 전달되지 않고 사라지므로 소모하지 않는다.
    // excluded: 요구 승인 때 폐기된 요구를 가리켜 에이전트 입력에서 뺀 피드백 (사용자 기록에만 남음)
    // M3: 항목에 단 의견(f.item)은 그 항목의 호출에만 붙인다. 작업 전체 피드백은 지금처럼 다음 호출에.
    if (item && stage !== 'intent-revise') this.holdItemFeedback(t, `${STAGE_KO[stage]} 호출 전`);
    const fb = stage === 'intent-revise' ? [] : t.feedback.filter((f) => !f.consumed && !f.excluded && !f.held && (!f.item || f.item === item?.id));
    const general = fb.filter((f) => !f.item);
    const scoped = fb.filter((f) => f.item);
    if (general.length) prompt += P.feedbackBlock(general.map((f) => f.text), { reqsLocked: stage !== 'intent' });
    if (scoped.length) prompt += P.feedbackBlock(scoped.map((f) => f.text), { reqsLocked: true, item: item.id });
    for (const f of fb) Object.assign(f, { consumed: true, consumedAt: now(), consumedBy: stage, consumedItem: item?.id || null });
    const att = t.attempt;
    const call = `${t.id}:${att}.${++this.seq}`;
    // 수정 1차: 이 호출이 본 요구·계획 버전 (계획·재계획 호출은 만들 계획안 번호도)
    const ver = { ...this.versions(t), ...(stage === 'plan' || stage === 'replan' ? { planFor: (t.plan?.version || 0) + 1 } : {}) };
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
        for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null, consumedItem: null });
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
    // M3: 이 시도의 호출 수·비용과 호출 로그(프롬프트·응답)를 남긴다
    const run = this.run(t);
    run.calls += 1;
    run.costUsd += res.costUsd || 0;
    this.runLog(t, { ...ver, kind: 'agent', stage, item: item?.id || null, call, status: res.ok ? 'ok' : 'fail', log: this.agentLog(t, { call, stage, item, prompt, res, ver }) });
    if (still && !still()) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null, consumedItem: null });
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
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null, consumedItem: null });
      return { ok: false, tampered: true, halt: true, error: '원본·앱 상태 변경 검출' };
    }
    // 자식 그룹이 끝났는지 확인하지 못함: 남은 프로세스가 격리 공간을 계속 바꿀 수 있으니 결과를 쓰지 않고 막는다 (기록 유지)
    if (res.reaped === false) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null, consumedItem: null });
      this.block(t, `${STAGE_KO[stage]} 호출 뒤 ${this.procsReason((t.procs || []).filter((p) => p.stuck))}`, { kind: 'procs', item: item?.id || null });
      return { ok: false, halt: true, error: '자식 프로세스 종료 미확인' };
    }
    if (!res.ok) {
      for (const f of fb) Object.assign(f, { consumed: false, consumedAt: null, consumedBy: null, consumedItem: null });
    }
    t.agentErrors = res.ok ? 0 : (t.agentErrors || 0) + 1;
    if (res.ok) {
      const text = P.summarize(stage, res.output);
      if (text) {
        run.summaries.push({ at: now(), ...ver, stage, item: item?.id || null, text: String(text).slice(0, 1000) });
        if (run.summaries.length > MAX_RUN_SUMMARIES) run.summaries = run.summaries.slice(-MAX_RUN_SUMMARIES);
      }
      this.recordFollowups(t, item, stage, call, res.output?.followups);
    }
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

  /** M3: 에이전트 호출 로그 (프롬프트·응답)를 관문 로그와 같은 폴더에 쓴다. 돌려주는 값: 파일 이름 (못 쓰면 null) */
  agentLog(t, { call, stage, item, prompt, res, ver = this.versions(t) }) {
    try {
      const file = this.store.logFile(t, `${item?.id || 'task'}-${stage}-agent`);
      const out = res.ok ? JSON.stringify(res.output, null, 2) : `오류: ${res.error || ''}`;
      const head = [`호출 ${call}`, `단계 ${STAGE_KO[stage] || stage}${item ? ` · 항목 ${item.id}` : ''}`, `시도 ${t.attempt} · 요구 v${ver.reqVersion} · 계획 v${ver.planVersion}${ver.planFor ? ` (계획안 v${ver.planFor}을 만드는 호출)` : ''}`, `비용 ${usd(res.costUsd)}${res.sessionId ? ` · 세션 ${res.sessionId}` : ''}`];
      fs.writeFileSync(file, `${head.join('\n')}\n\n## 프롬프트\n${prompt}\n\n## 응답 (${res.ok ? '성공' : '실패'})\n${out}\n`);
      return path.basename(file);
    } catch {
      return null;
    }
  }

  /** M3: 에이전트의 범위 확대 제안: 기록만 한다 (사용자가 채택해 요구·계획을 다시 승인해야 작업 대상이 됨) */
  recordFollowups(t, item, stage, call, list) {
    const texts = (Array.isArray(list) ? list : []).map((x) => String(x || '').trim()).filter(Boolean);
    if (!texts.length) return;
    t.followups ||= [];
    const open = new Set(openFollowups(t).map((f) => f.text));
    const added = [];
    for (const text of texts) {
      if (open.has(text)) continue;
      open.add(text);
      const f = { id: `F-${t.followups.length + 1}`, at: now(), item: item?.id || null, stage, call, text: text.slice(0, 2000), status: 'proposed' };
      t.followups.push(f);
      added.push(f);
    }
    if (!added.length) return;
    this.event(t, {
      type: 'review',
      stage,
      item: item?.id,
      status: 'warn',
      summary: `에이전트 후속 제안 ${added.length}건 기록 — 채택해 요구·계획을 다시 승인하기 전에는 작업 대상이 아님`,
      detail: added.map((f) => `- ${f.id}: ${f.text}`).join('\n'),
    });
  }

  /** M3: 에이전트가 사유를 들어 낸 이견 (진행 불가·재계획 요청). 수락 보류 예외로 센다 */
  noteDissent(t, item, kind, reason) {
    t.dissents = [...(t.dissents || []), { at: now(), item: item?.id || null, kind, reason: String(reason || '').slice(0, 1000) }];
  }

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
      ...SB.rules({
        deny: [realOr(t.repo), common, realOr(this.store.dir)].filter(Boolean),
        allow: [wsReal, ...allow.map(realOr)],
        denyInAllow: [path.join(wsReal, '.git', 'refs', 'logpose')],
        denyRead: [realOr(this.store.keyFile)],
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
   * judge: node 프로필에서 실행 보고로 판정 ({testFiles, full}). 종료 코드 0이어도 판정이 실패면 실패.
   * baseline: 항목 시작 기준 측정 (판정 없이 보고만 읽음). node 프로필이면 실패 케이스를 케이스 단위로 분류한다 (r.failedCases).
   * report: 보고만 붙인다 (케이스 실행·확인 실행: 분류는 호출부). diag: 출력에서 위치·규칙·해결법을 읽는다 (린트·타입 검사).
   * label: 기록에 붙이는 이름 (예: 항목 재검증). r.report: 보고를 붙였으면 해석 결과(해석 불가면 null), 붙이지 않았으면 undefined.
   */
  async gate(t, item, stage, cmd, { soft = false, judge = null, baseline = false, report = false, diag = false, label = '' } = {}) {
    const logFile = this.store.logFile(t, `${item.id}-${stage}`);
    const profile = t.config.profile === 'node';
    const node = (judge || baseline || report) && profile;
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
    this.noteRetryStart(t, item, stage);
    const watch = this.watch(t);
    // M3: 검사한 코드 버전 (명령을 돌리기 직전 격리 공간의 tree)와 그때의 요구·계획 버전
    const ver = this.versions(t);
    let tree = null;
    try {
      tree = git.snapshot(this.dir(t));
    } catch {}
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
        ? judgeReport({ report: r.report, baseline: item.baseline, allowFail: this.waivedCases(t, item), ...judge })
        : { ok: false, problems: [r.reportError], stats: null };
      // 승인한 기존 실패만 남은 실행: node --test는 실패가 있으면 exit 1로 끝난다 → 보고 판정이 통과면 통과
      const onlyWaived = r.verdict.ok && r.verdict.stats?.waived && r.code === 1 && !r.timedOut && !r.aborted;
      r.ok = (r.ok || Boolean(onlyWaived)) && r.verdict.ok;
    }
    // 프로필 없음(종료 코드): 통과 기록에 사전 실패(항목 시작 때 이미 실패하던 테스트)를 남긴다 — 케이스가 없어 원인은 미분류.
    // node 프로필: 시작 기준의 실패를 케이스 단위로 분류한다 (단언 실패 / 실행 오류), 원인 미분류 표시는 없다.
    const pre = !profile && r.ok && !baseline && (stage === 'verify' || stage === 'reverify') ? item.baseline?.failed || [] : [];
    const bl = baseline && r.report !== undefined ? baselineOf(r.report) : null;
    const baseFailed = baseline && !profile ? (bl ? bl.failed : r.ok ? [] : ['전체 테스트 명령']) : [];
    if (baseline && profile && r.report) {
      r.failedCases = classifyFailures(r.report, this.dir(t), r.tail).map((c) => ({ ...c, target: this.isTarget(t, item, c) }));
    }
    // 판정한 실행(검증·재검증의 node --test)의 실패도 케이스 단위로 분류한다: 위치·규칙을 실패 기록·화면·다음 구현 프롬프트로 (수정 1차)
    const waived = new Set(this.waivedCases(t, item));
    if (!baseline && judge && profile && r.report) {
      r.failedCases = classifyFailures(r.report, this.dir(t), r.tail).map((c) => (waived.has(c.id) ? { ...c, waived: true } : c));
    }
    const fc = baseline ? r.failedCases || [] : [];
    const prior = fc.filter((c) => !c.target);
    const ran = !baseline ? (r.failedCases || []).filter((c) => !c.waived) : [];
    if (diag) r.diags = parseDiagnostics(r.tail, this.dir(t));
    const exit = r.timedOut ? '시간 초과' : `exit ${r.code}`;
    const parts = [
      label,
      r.verdict ? statsLine(r.verdict.stats) : '',
      bl ? (r.report ? `케이스 ${bl.tests} · skip ${bl.skipped.length} · todo ${bl.todo.length}` : '기준 보고 없음 — 이 기준으로는 검증을 통과시키지 않음') : '',
      r.verdict && !r.verdict.ok ? `보고 판정 실패 ${r.verdict.problems.length}건` : '',
      pre.length ? `사전 실패 ${pre.length}건 (원인 미분류)` : '',
      baseFailed.length ? `이미 실패 중 ${baseFailed.length}건 (원인 미분류)` : '',
      prior.length ? `기존 실패 ${prior.length}건 (${tally(prior)})${prior.every((c) => waived.has(c.id)) ? ' — 승인한 예외' : ''}` : '',
      fc.length - prior.length ? `대상 케이스 실패 ${fc.length - prior.length}건 (실패 재현 후보)` : '',
      ran.length ? `실패 케이스 ${ran.length}건 (${tally(ran)})` : '',
      r.diags?.length ? `진단 ${r.diags.length}건` : '',
    ].filter(Boolean);
    const detail = [
      bl && !r.report ? `기준 보고 없음: ${r.reportError}` : '',
      r.verdict?.problems.length ? `실행 보고 판정:\n${r.verdict.problems.map((p) => `- ${p}`).join('\n')}` : '',
      pre.length ? `사전 실패 — 항목 시작 때 이미 실패하던 테스트 (원인 미분류):\n${pre.map((x) => `- ${x}`).join('\n')}` : '',
      baseFailed.length ? `항목 시작 때 이미 실패 중 (원인 미분류):\n${baseFailed.map((x) => `- ${x}`).join('\n')}` : '',
      fc.length ? `항목 시작 때 실패한 케이스 (케이스 단위 분류):\n${formatCases(fc)}` : '',
      ran.length ? `실패한 케이스 (케이스 단위 분류):\n${formatCases(ran)}` : '',
      r.diags?.length ? `위치·규칙·해결법:\n${formatDiags(r.diags)}` : '',
      r.tail.slice(-4000),
    ].filter(Boolean);
    this.runLog(t, { ...ver, kind: baseline ? 'baseline' : 'gate', stage, item: item.id, call, cmd, code: r.code, status: r.ok ? 'ok' : soft || baseline ? 'warn' : 'fail', tree, log: path.basename(r.logFile) });
    this.event(t, {
      type: baseline ? 'baseline' : 'gate',
      stage,
      item: item.id,
      tree: tree || undefined,
      status: r.ok ? 'ok' : soft || baseline ? 'warn' : 'fail',
      cmd,
      code: r.code,
      summary: `${baseline ? '항목 시작 기준 — ' : ''}\`${cmd}\` → ${exit}${parts.length ? ` · ${parts.join(' · ')}` : ''} (${(r.durationMs / 1000).toFixed(1)}초)`,
      detail: detail.join('\n\n'),
      log: r.logFile,
      report: reportFile || undefined,
      stats: r.verdict?.stats || undefined,
      unclassified: pre.length ? pre : baseFailed.length ? baseFailed : undefined,
      failedCases: fc.length ? fc : ran.length ? ran : undefined,
      diags: r.diags?.length ? r.diags : undefined,
    });
    return r;
  }

  /**
   * 사용자가 사유를 적어 허용한 기존 실패 케이스 (검증 제한). item을 주면 그 항목 시작 기준에서도 실패한 케이스로 한정한다:
   * 한 번 고쳐진 뒤 다른 항목에서 다시 깨진 케이스는 예전 예외로 통과시키지 않는다 (수정 1차).
   */
  waivedCases(t, item) {
    const all = (t.limits || []).filter((l) => l.kind === 'prefail').flatMap((l) => l.cases);
    if (!item) return all;
    const atStart = new Set((item.baseline?.failedCases || []).map((c) => c.id));
    return all.filter((id) => atStart.has(id));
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
  enforce(t, item, stage, base, after, onlyPaths = null, linesBase = base, { suppressionAllow = [] } = {}) {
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
      suppressionAllow: [...(c.suppressionAllow || []), ...suppressionAllow],
      onlyPaths,
    });
    for (const v of violations) if (v.restore) git.restoreFile(this.dir(t), base, v.file);
    this.recordViolations(t, item, stage, violations);
    return violations;
  }

  /** 위반 기록: 작업 단위 기록(t.violations, 재계획 뒤에도 보임)과 이벤트 */
  recordViolations(t, item, stage, violations) {
    for (const v of violations) this.trigger(t, 'violations', v.kind);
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
  }

  /**
   * 실패 +1. to: 돌아갈 단계 (기본 구현, 실패 재현 단계의 실패는 실패 재현으로). cases·diags: 케이스 분류와 위치·규칙·해결법 —
   * 다음 프롬프트와 화면, 이력에 그대로 남긴다 (이전 실패 세부 정보 보존: 메시지 전문 6000자·분류·진단).
   */
  fail(t, item, stage, message, { to = 'implement', cases, diags } = {}) {
    // 이미 충족(satisfied) 항목은 구현할 것이 없다: 린트·재검증에서 실패하면 구현 대신 기존 결과(지정 케이스 통과)를 다시 확인한다.
    // 다시 확인해 통과하지 않으면 실패 재현 단계가 재계획한다 (수정 1차)
    if (item.kind === 'satisfied' && caseMode(t, item) && to === 'implement') to = 'red';
    item.failures += 1;
    item.fails[stage] = (item.fails[stage] || 0) + 1;
    // M5 제약 기록: 판정 실패 단계와 실패 케이스 분류 (항목이 재계획으로 바뀌어도 작업 단위로 남음)
    this.trigger(t, 'fails', stage);
    for (const c of cases || []) if (c.status && c.status !== 'pass') this.trigger(t, 'cases', c.status);
    const ds = diags?.length ? diags : (cases || []).map((c) => c.diag).filter(Boolean);
    const extra = { ...(cases?.length ? { cases } : {}), ...(ds.length ? { diags: ds } : {}) };
    item.lastFailure = { stage, message: message.slice(0, 6000), at: now(), ...extra };
    item.history.push({ at: now(), stage, message: message.slice(0, 6000), ...extra });
    item.marks = { ...(item.marks.red && stage !== 'red' ? { red: item.marks.red } : {}), [stage]: 'fail' };
    item.stage = to;
    item.lintAttempts = 0;
    item.lintFixed = false;
    const max = t.config.maxFailures;
    this.event(t, {
      type: 'fail',
      stage,
      item: item.id,
      status: 'fail',
      summary: `${item.id} ${STAGE_KO[stage]} 실패 (누적 ${item.failures}/${max}) → ${STAGE_KO[to]}${to === 'red' ? (TEST_ITEM.has(item.kind) ? '(테스트 준비)' : '(기존 결과 다시 확인)') : ''}으로 되돌아감`,
      diags: item.lastFailure.diags,
    });
    if (item.failures >= max) {
      delete item.retryArmed;
      this.toReplan(t, item, `${item.id}가 ${item.failures}회 실패함`);
    } else item.retryArmed = stage; // 다음 실행 때 재시도로 셈 (stepRunning)
  }

  toReplan(t, item, reason) {
    // 이 항목의 미완료 변경을 보관하고, 새 시도로 (이전 시도의 늦은 응답은 반영하지 않음)
    this.savePartial(t, item.id, 'replan');
    this.bump(t, `재계획: ${reason}`.slice(0, 300));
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

  addFeedback(t, text, item = null, target = null) {
    t.feedback.push({ at: now(), text, consumed: false, ...(item ? { item } : {}), ...(target ? { target } : {}) });
  }

  /**
   * 항목의 정체: 연결 요구(정렬)와 그 요구의 승인 문장, 유형, 작업 내용(수정 2차: 제목·완료 조건·검증 명령·테스트·케이스).
   * 같은 ID라도 이것이 다르면 다른 항목이다 — 같은 요구·유형에 연결된 항목끼리는 작업 내용으로만 구분된다.
   */
  itemTarget(t, it) {
    const reqs = [...new Set((it.reqs || []).map(String))].sort();
    const texts = new Map(R.approvedReqs(t).map((r) => [r.id, r.text]));
    return { reqs, reqTexts: reqs.map((id) => texts.get(id) ?? null), kind: it.kind || '', content: itemContent(it) };
  }

  /**
   * 수정 1차: 아직 전달하지 않은 항목 의견 중, 그 ID의 지금 항목이 의견을 단 항목과 같은지 확인할 수 없는 것은 보류한다
   * (계획에서 빠짐, 같은 ID가 다른 요구·유형으로 바뀜, 연결 요구의 문장이 바뀜, 수정 2차: 작업 내용이 바뀜). 보류한 의견은 어느 호출에도 전달하지 않고 기록에 남긴다.
   */
  holdItemFeedback(t, when) {
    // 항목 호출은 실행 중에만 있다. 계획 확인·재계획 중에는 새 계획이 승인될 때(plan-approve → running) 판정한다
    if (t.phase !== 'running') return [];
    const held = [];
    for (const f of t.feedback || []) {
      if (!f.item || !f.target || f.consumed || f.excluded || f.held) continue;
      const it = t.items.find((i) => i.id === f.item);
      let reason = '';
      if (!it) reason = '그 ID의 항목이 지금 계획에 없음';
      else {
        const now_ = this.itemTarget(t, it);
        if (now_.kind !== f.target.kind || now_.reqs.join('\u0000') !== f.target.reqs.join('\u0000')) reason = '같은 ID의 항목이 다른 요구·유형으로 바뀜';
        else if (f.target.reqTexts && now_.reqTexts.join('\u0000') !== f.target.reqTexts.join('\u0000')) reason = '연결 요구의 문장이 바뀜';
        // 수정 2차: 요구·유형이 같아도 작업 내용이 다르면 다른 항목 (내용을 기록하지 않은 예전 의견은 이 대조를 건너뛴다)
        else if (f.target.content && contentDiff(f.target.content, now_.content)) reason = `같은 ID의 항목이 다른 작업 내용으로 바뀜 (${contentDiff(f.target.content, now_.content)})`;
      }
      if (!reason) continue;
      f.held = { at: now(), when, reason, plan: t.plan.version };
      held.push(f);
    }
    if (held.length) {
      this.event(t, {
        type: 'review',
        status: 'warn',
        summary: `항목 의견 ${held.length}건 전달 보류 (${when}) — ${held.map((f) => `${f.item}: ${f.held.reason}`).join(' / ')}`,
        detail: held.map((f) => `- [${f.item}] ${f.text}`).join('\n'),
      });
    }
    return held;
  }

  followup(t, id) {
    const f = (t.followups || []).find((x) => x.id === id);
    if (!f) throw new UserError(`없는 후속 제안: ${id}`);
    return f;
  }

  /** 채택한 후속 제안을 열린 요구 초안에 새 요구로 넣는다 (아직 승인 전: 초안의 체크를 풀면 승인 때 빠짐) */
  draftFollowups(t) {
    const d = t.reqs.draft;
    if (!d) return;
    for (const f of t.followups || []) {
      if (f.status !== 'adopted') continue;
      const id = R.nextId([...d.items.map((r) => r.id), ...t.reqs.approved.flatMap((v) => v.items.map((r) => r.id))]);
      d.items.push({ id, text: f.text, on: true, followup: f.id });
      Object.assign(f, { status: 'drafted', reqId: id, draftRev: d.rev });
    }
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

  event(t, ev) {
    t.events.push({ at: now(), attempt: t.attempt, ...ev });
    this.save(t);
  }

  save(t) {
    this.store.save(t);
  }
}
