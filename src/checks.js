// 결정론적 검사: 에이전트가 무엇을 말했든, 코드(diff)와 계획 데이터만 보고 판정한다.
import { isNodeTest, missingValues, nameParts, repoPath, reporterConflicts } from './testreport.js';

export const DEFAULT_TEST_GLOBS = [
  '**/test/**',
  '**/tests/**',
  '**/__tests__/**',
  '**/*_test.*',
  '**/*.test.*',
  '**/*.spec.*',
  '**/test_*.py',
  '**/conftest.py',
];

// 린트·테스트·빌드 설정을 느슨하게 바꿔서 통과시키는 것을 막는다.
// 계획 항목이 이 파일을 고쳐야 하면 allowProtected에 경로와 사유를 적고 사용자가 계획 승인에서 허용한다.
export const DEFAULT_PROTECTED = [
  '**/jest.config.*',
  '**/vitest.config.*',
  '**/setupTests.*',
  '**/sitecustomize.py',
  '**/usercustomize.py',
  '**/*.pth',
  '**/tox.ini',
  '**/pyproject.toml',
  '**/package.json',
  '**/.gitignore',
  '.github/workflows/**',
  '**/Makefile',
  '**/__snapshots__/**',
  '**/*.snap',
  '**/.eslintrc*',
  '**/eslint.config.*',
  '**/biome.json',
  '**/biome.jsonc',
  '**/.oxlintrc*',
  '**/ruff.toml',
  '**/.ruff.toml',
  '**/.flake8',
  '**/.pylintrc',
  '**/pytest.ini',
  '**/clippy.toml',
  '**/.clippy.toml',
  '**/.clang-tidy',
  '**/.golangci.*',
];

// 새로 추가된 줄에 이런 표시가 있으면 규칙 우회로 본다 (정규식 원문).
export const DEFAULT_SUPPRESSIONS = [
  'eslint-disable',
  'biome-ignore',
  'oxlint-disable',
  '@ts-ignore',
  '@ts-expect-error',
  '@ts-nocheck',
  '#\\s*noqa',
  'ruff:\\s*noqa',
  '#\\s*type:\\s*ignore',
  'pylint:\\s*disable',
  '#!?\\[allow\\(',
  'NOLINT',
  'cppcheck-suppress',
  'pytest\\.mark\\.(skip|xfail)',
  'unittest\\.skip',
  '\\b(it|test|describe)\\.(skip|only)\\(',
  '\\bx(it|describe)\\(',
  '#\\[ignore\\]',
  '@Disabled',
];

/**
 * 계획 항목 유형. feature·fix는 저장소에 남는 테스트 파일(testFiles)이 있어야 한다.
 * satisfied: 이미 충족된 요구 — 기존 케이스가 지금 통과함을 연결한다 (node 프로필, 구현 호출 없음).
 */
export const ITEM_KINDS = ['feature', 'fix', 'refactor', 'config', 'chore', 'satisfied'];
export const TEST_KINDS = ['feature', 'fix'];
/** node 프로필에서 케이스 참조(testCases)로 판정하는 유형: feature·fix(실패→통과), refactor(전후 통과), satisfied(기존 통과) */
export const CASE_KINDS = ['feature', 'fix', 'refactor', 'satisfied'];
/** 러너 프로필. 지금은 node(node --test)만 (다른 러너는 후속) */
export const PROFILES = ['node'];
/** 예외로 뺄 수 있는 필수 검사 (테스트는 뺄 수 없다: 케이스 판정의 바탕) */
/** M3 수락 방식 */
export const ACCEPT_MODES = ['all', 'exceptions'];
/** M5 교차 검토 백엔드 (src/review.js) */
export const REVIEW_BACKENDS = ['codex'];
export const WAIVABLE = { lint: '린트', typecheck: '타입 검사' };
/** 비용 상한 설정 (USD). 빈 값이면 상한 없음. */
export const BUDGET_KEYS = ['maxItemUsd', 'maxTaskUsd'];

export const DEFAULT_CONFIG = {
  model: '',
  effort: '',
  testAll: '',
  lint: '',
  lintFix: '',
  // M1b 러너 프로필: '' (종료 코드 판정, 검증 제한 표시) | 'node' (testAll = 승인한 테스트 명령 `node --test …`,
  // 케이스 참조로 실행 인수를 만들고 실행 보고로 케이스 단위 판정). 예전 testReport: 'node'는 읽을 때 이 값으로 바꾼다.
  profile: '',
  testDir: '', // 테스트 실행 경로 (예: test/). 케이스 참조의 파일은 이 아래여야 한다
  typecheck: '', // 타입 검사 명령 (typecheckOn이면 필수)
  typecheckOn: false,
  maxItemUsd: '',
  maxTaskUsd: '',
  maxFailures: 3,
  maxLintFixes: 2,
  gateTimeoutSec: 600,
  docTemplate: '',
  docOutput: '',
  // M3 수락 방식 (PLAN-final F4·F8): 'all' 전체 수락(파일럿 기본) | 'exceptions' 예외만 확인 (예외 없는 작업은 자동 완료·사용자 미확인)
  acceptMode: 'all',
  // M5 교차 검토 (PLAN-final F5): 자동 검사를 통과한 완료 후보를 구현과 다른 계열 모델이 읽기 전용으로 작업당 한 번 검토한다.
  // review: '' (검토 안 함, 기본) | 'codex' (codex exec). reviewRequired: 필수 검토(기본 꺼짐) — 막히면 사용자가 다시 검토 또는 미검토로 수락.
  // reviewModel: 비우면 src/review.js의 기본 모델. reviewTimeoutSec: 호출 시간 한도. reviewMaxUsd: 작업당 검토 비용 상한(빈 값 = 없음),
  // reviewUsdPerMTok: 토큰 100만 개당 USD (codex는 비용을 주지 않아 토큰으로 환산, 빈 값이면 비용 0으로 기록)
  review: '',
  reviewRequired: false,
  reviewModel: '',
  reviewTimeoutSec: 600,
  reviewMaxUsd: '',
  reviewUsdPerMTok: '',
  testGlobs: DEFAULT_TEST_GLOBS,
  protected: DEFAULT_PROTECTED,
  suppressions: DEFAULT_SUPPRESSIONS,
  suppressionAllow: [],
};

export function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

export function matchAny(file, globs = []) {
  return globs.some((g) => globToRegex(g).test(file));
}

/**
 * 변경 사항을 규칙에 대어 본다.
 * restore: true 인 위반은 하네스가 그 파일을 기준 상태로 되돌린다.
 */
export function checkDiff({
  changes,
  added,
  testGlobs = DEFAULT_TEST_GLOBS,
  allowedTests = [],
  protectedGlobs = DEFAULT_PROTECTED,
  allowProtected = [],
  suppressions = DEFAULT_SUPPRESSIONS,
  suppressionAllow = [],
  onlyPaths = null,
}) {
  const violations = [];
  const allowed = new Set(allowProtected);
  for (const c of changes) {
    if (onlyPaths && !matchAny(c.path, onlyPaths)) {
      violations.push({ kind: 'out-of-scope', file: c.path, restore: true });
    } else if (matchAny(c.path, protectedGlobs) && !allowed.has(c.path)) {
      violations.push({ kind: 'protected', file: c.path, restore: true });
    } else if (matchAny(c.path, testGlobs) && !matchAny(c.path, allowedTests)) {
      violations.push({ kind: 'test-tamper', file: c.path, restore: true });
    }
  }
  const restored = new Set(violations.map((v) => v.file));
  const patterns = suppressions.map((s) => new RegExp(s));
  for (const a of added) {
    if (restored.has(a.file) || matchAny(a.file, suppressionAllow)) continue;
    if (patterns.some((p) => p.test(a.text))) {
      violations.push({
        kind: 'suppression',
        file: a.file,
        line: a.line,
        text: a.text.trim().slice(0, 200),
        restore: false,
      });
    }
  }
  return violations;
}

const KIND_KO = {
  'out-of-scope': '이 단계에서 고칠 수 없는 파일을 고침 → 되돌림',
  protected: '보호 파일(린트·테스트·빌드 설정, package.json, .gitignore, CI, 스냅샷 …)을 계획 승인 없이 고침 → 되돌림',
  'test-tamper': '계획에서 허용하지 않은 테스트 파일을 고침 → 되돌림',
  suppression: '린트·테스트 우회 표시를 추가함 → 직접 지워야 함',
  'test-locked': '실패 재현 뒤 잠긴 테스트(케이스 파일)를 고침 → 재현 때 내용으로 되돌림 (같은 케이스가 통과해야 함)',
};

export function formatViolations(violations) {
  return violations
    .map((v) => `- ${v.file}${v.line ? `:${v.line}` : ''} — ${KIND_KO[v.kind]}${v.text ? ` (\`${v.text}\`)` : ''}`)
    .join('\n');
}

/** 명령 비교용: 앞뒤 공백을 지우고 연속 공백을 하나로 */
export const normCmd = (s) => String(s || '').trim().replace(/\s+/g, ' ');
const GLOB_CHARS = /[*?[\]{}!]/;
/** 저장소 안의 구체 상대 경로인가 (glob·절대 경로·.. 금지) */
export { repoPath }; // testFiles 경로 표기 맞춤 (src/testreport.js)

function pathProblem(p) {
  if (!p) return '빈 값';
  if (GLOB_CHARS.test(p)) return 'glob';
  if (p.startsWith('/') || p.split('/').some((s) => s === '..' || s === '')) return 'outside';
  return '';
}

/**
 * 예전 설정을 읽을 때 바꾼다: M1a의 testReport: 'node' → profile: 'node' (legacyReport 표시: 필수 검사·프로필 승인을 거치지 않은 설정).
 * 새 객체를 돌려준다.
 */
export function upgradeConfig(c = {}) {
  const { testReport, ...rest } = c || {};
  if (testReport === 'node' && !rest.profile) return { ...rest, profile: 'node', legacyReport: true };
  if (testReport !== undefined && rest.profile === undefined) rest.profile = '';
  return rest;
}

/** 테스트 실행 경로 표기: `./test` → `test/` (빈 값이면 '') */
export const normDir = (d) => {
  const p = repoPath(String(d || '').trim());
  return p ? `${p.replace(/\/+$/, '')}/` : '';
};

/**
 * 작업 설정 검사 (새 작업). 오류 문자열 배열.
 * waivers: [{check: 'lint'|'typecheck', reason}] — 사용자가 화면에서 사유를 적어 승인한 필수 검사 예외 (검증 제한으로 기록)
 */
export function configErrors(c, waivers = []) {
  const errors = [];
  if (c.acceptMode !== undefined && !ACCEPT_MODES.includes(c.acceptMode)) errors.push(`acceptMode는 ${ACCEPT_MODES.join(', ')} 중 하나여야 함 (${c.acceptMode})`);
  if (c.profile && !PROFILES.includes(c.profile)) errors.push(`profile은 ${PROFILES.join(', ')} 또는 빈 값이어야 함 (${c.profile})`);
  if (c.review && !REVIEW_BACKENDS.includes(c.review)) errors.push(`review(교차 검토 백엔드)는 ${REVIEW_BACKENDS.join(', ')} 또는 빈 값이어야 함 (${c.review})`);
  if (c.reviewRequired && !c.review) errors.push('필수 교차 검토를 켜려면 검토 백엔드(review)를 골라야 함');
  // 수정 1차(차단 5): 검토 비용은 토큰 × 가격으로만 환산되므로 가격 없이는 상한이 적용되지 않는다
  if (Number(c.reviewMaxUsd) > 0 && !(Number(c.reviewUsdPerMTok) > 0)) {
    errors.push('검토 비용 상한(reviewMaxUsd)을 쓰려면 검토 토큰 가격(reviewUsdPerMTok, 100만 개당 USD 양수)을 적어야 함 — 가격 없이는 비용을 환산하지 못해 상한이 적용되지 않음');
  }
  for (const w of waivers) {
    if (!WAIVABLE[w?.check]) errors.push(w?.check === 'test' ? '테스트 명령은 예외로 뺄 수 없음 (케이스 판정의 바탕)' : `예외로 뺄 수 없는 검사: ${w?.check}`);
    else if (!String(w.reason || '').trim()) errors.push(`${WAIVABLE[w.check]} 예외에는 사유를 적어야 함`);
  }
  if (c.profile !== 'node') return errors;
  const waived = (k) => waivers.some((w) => w?.check === k && String(w.reason || '').trim());
  if (!normCmd(c.testAll)) errors.push('node 프로필은 테스트 명령이 필요함 (항목 시작 기준과 프로젝트 재검증에 씀)');
  else if (!isNodeTest(c.testAll)) errors.push('node 프로필의 테스트 명령은 `node --test`로 시작해야 함');
  else {
    const clash = reporterConflicts(c.testAll);
    if (clash.length) errors.push(`테스트 명령에 앱이 붙이는 보고 형식·케이스 선택과 충돌하는 옵션이 있음: ${clash.join(' ')} — 빼야 함 (보고는 앱이 spec·junit으로 붙인다)`);
    const bare = missingValues(c.testAll);
    if (bare.length) errors.push(`테스트 명령의 옵션 ${bare.join(' ')}에 값이 없음 — 값을 받는 Node 옵션은 \`--opt=값\` 또는 \`--opt 값\`으로 쓴다 (값이 선택인 옵션은 \`=\`로만)`);
  }
  if (!normCmd(c.lint) && !waived('lint')) errors.push('node 프로필은 린트 명령이 필요함 — 없으면 사유를 적어 예외로 승인한다 (검증 제한으로 기록)');
  if (c.typecheckOn && !normCmd(c.typecheck) && !waived('typecheck')) errors.push('타입 검사를 켰으면 타입 검사 명령이 필요함 — 없으면 끄거나 사유를 적어 예외로 승인한다');
  if (c.testDir && pathProblem(normDir(c.testDir).replace(/\/$/, ''))) errors.push(`테스트 실행 경로는 저장소 안 상대 경로여야 함 (${c.testDir})`);
  return errors;
}

/**
 * 계획 검사. frozen = 재계획 때 그대로 유지되는 완료 항목. config = 작업 설정 (린트 명령, testReport, 보호 목록).
 * 오류 문자열 배열을 돌려준다.
 */
export function validatePlan(items, reqs, frozen = [], config = {}) {
  const errors = [];
  const lint = normCmd(config.lint);
  const lintFix = normCmd(config.lintFix);
  const protectedGlobs = config.protected || DEFAULT_PROTECTED;
  const node = config.profile === 'node';
  const dir = normDir(config.testDir);
  if (!Array.isArray(items)) return ['항목 목록이 배열이 아님'];
  if (items.length === 0 && frozen.length === 0) errors.push('항목이 하나도 없음');
  const reqIds = new Set(reqs.map((r) => r.id));
  const ids = new Set(frozen.map((i) => i.id));
  const covered = new Set(frozen.flatMap((i) => i.reqs || []));
  for (const it of items) {
    const id = it.id || '(id 없음)';
    if (!it.id) errors.push('id가 없는 항목이 있음');
    else if (ids.has(it.id)) errors.push(`${id}: id 중복 (완료된 항목 포함)`);
    ids.add(it.id);
    if (!it.title?.trim()) errors.push(`${id}: 제목 없음`);
    const byCases = node && CASE_KINDS.includes(it.kind);
    // node 프로필의 케이스 유형은 앱이 케이스 참조로 실행 인수를 만든다 (verify는 쓰지 않음)
    if (!byCases && !it.verify?.trim()) errors.push(`${id}: 검증 명령 없음`);
    if (!it.reqs?.length) errors.push(`${id}: 연결된 요구사항 없음`);
    for (const r of it.reqs || []) {
      if (!reqIds.has(r)) errors.push(`${id}: 없는 요구사항 ${r}`);
      else covered.add(r);
    }
    for (const g of it.tests || []) {
      if (/^[\s*/.]*$/.test(g)) errors.push(`${id}: 테스트 파일 범위가 너무 넓음 (${g || '빈 값'})`);
    }
    // 형식적인 항목 거르기: 유형, 저장소에 남는 테스트 파일, 린트와 같은 검증 명령
    if (!ITEM_KINDS.includes(it.kind)) errors.push(`${id}: 항목 유형(kind)이 없거나 잘못됨${it.kind ? ` (${it.kind})` : ''} — ${ITEM_KINDS.join(' | ')}`);
    const cases = it.testCases || [];
    if (it.kind === 'satisfied' && !node) errors.push(`${id}: 이미 충족(satisfied) 항목은 node 프로필에서만 쓸 수 있음 (기존 케이스 실행 결과를 연결한다)`);
    if (byCases && !cases.length) {
      errors.push(`${id}: ${it.kind} 항목은 케이스 참조(testCases: [{file, name}])를 1개 이상 적어야 함 — 앱이 그 케이스만 실행해 ${it.kind === 'refactor' ? '변경 전후 통과' : it.kind === 'satisfied' ? '지금 통과' : '실패→통과'}를 확인한다`);
    }
    for (const c of cases) {
      const p = pathProblem(c?.file);
      if (p === 'glob') errors.push(`${id}: testCases의 파일은 glob이 아닌 구체 경로여야 함 (${c.file})`);
      else if (p) errors.push(`${id}: testCases의 파일은 저장소 안 상대 경로여야 함 (${c?.file || '빈 값'})`);
      else if (dir && !repoPath(c.file).startsWith(dir)) errors.push(`${id}: testCases의 파일 ${c.file}이 테스트 실행 경로(${dir}) 밖 — 프로젝트 재검증에 포함되지 않는다`);
      if (!String(c?.name || '').trim()) errors.push(`${id}: testCases의 케이스 이름이 비었음 (${c?.file || ''})`);
      else if (nameParts(c.name).some((x) => !x)) errors.push(`${id}: 케이스 이름 ${c.name}에 빈 단계가 있음 (스위트 > 테스트 형식)`);
    }
    if (!node && cases.length) errors.push(`${id}: 케이스 참조(testCases)는 node 프로필에서만 판정한다 (프로필 없음: 검증 명령의 종료 코드)`);
    const files = [...(it.testFiles || []), ...cases.map((c) => c?.file).filter(Boolean)];
    if (TEST_KINDS.includes(it.kind) && !files.length && !byCases) {
      errors.push(`${id}: ${it.kind} 항목은 저장소에 남길 테스트 파일(testFiles)을 1개 이상 적어야 함 (node -e 같은 일회성 단언은 저장소에 남지 않음)`);
    }
    for (const f of files) {
      const p = pathProblem(f);
      if (p === 'glob') errors.push(`${id}: testFiles는 glob이 아닌 구체 경로여야 함 (${f})`);
      else if (p) errors.push(`${id}: testFiles는 저장소 안 상대 경로여야 함 (${f || '빈 값'})`);
    }
    const v = normCmd(it.verify);
    if (v && lint && v === lint) errors.push(`${id}: 검증 명령이 린트 명령과 같음 — 린트는 하네스가 따로 실행한다. 이 항목의 동작을 확인하는 명령을 써야 함`);
    if (v && lintFix && v === lintFix) errors.push(`${id}: 검증 명령이 린트 자동 수정 명령과 같음 — 이 항목의 동작을 확인하는 명령을 써야 함`);
    if (v && node && !byCases && isNodeTest(v)) {
      const clash = reporterConflicts(v);
      if (clash.length) errors.push(`${id}: 검증 명령에 앱이 붙이는 보고 형식과 충돌하는 옵션이 있음: ${clash.join(' ')}`);
    }
    for (const a of it.allowProtected || []) {
      const p = pathProblem(a.path);
      if (p === 'glob') errors.push(`${id}: 보호 파일 허용은 glob이 아닌 구체 경로여야 함 (${a.path})`);
      else if (p) errors.push(`${id}: 보호 파일 허용은 저장소 안 상대 경로여야 함 (${a.path || '빈 값'})`);
      else if (!matchAny(a.path, protectedGlobs)) errors.push(`${id}: ${a.path}는 보호 대상이 아님 (allowProtected에서 빼야 함)`);
      if (!String(a.reason || '').trim()) errors.push(`${id}: 보호 파일 허용(${a.path || '빈 값'})에 사유가 없음`);
    }
  }
  for (const r of reqs) {
    if (!covered.has(r.id)) errors.push(`${r.id}: 이 요구사항을 다루는 항목이 없음`);
  }
  return errors;
}

/** 코드 블록 밖의 마크다운 제목 목록 */
export function docHeadings(markdown) {
  const out = [];
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) out.push(m[2].trim());
  }
  return out;
}

export function missingHeadings(content, required) {
  const have = new Set(docHeadings(content));
  return required.filter((h) => !have.has(h));
}
