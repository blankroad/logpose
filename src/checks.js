// 결정론적 검사: 에이전트가 무엇을 말했든, 코드(diff)와 계획 데이터만 보고 판정한다.
import { isNodeTest, repoPath } from './testreport.js';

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

/** 계획 항목 유형. feature·fix는 저장소에 남는 테스트 파일(testFiles)이 있어야 한다. */
export const ITEM_KINDS = ['feature', 'fix', 'refactor', 'config', 'chore'];
export const TEST_KINDS = ['feature', 'fix'];
/** 비용 상한 설정 (USD). 빈 값이면 상한 없음. */
export const BUDGET_KEYS = ['maxItemUsd', 'maxTaskUsd'];

export const DEFAULT_CONFIG = {
  model: '',
  effort: '',
  testAll: '',
  lint: '',
  lintFix: '',
  testReport: '', // 'node': 검증·재검증을 node --test 의 junit 보고로 판정한다
  maxItemUsd: '',
  maxTaskUsd: '',
  maxFailures: 3,
  maxLintFixes: 2,
  gateTimeoutSec: 600,
  docTemplate: '',
  docOutput: '',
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

/** 작업 설정 검사 (새 작업). 오류 문자열 배열. */
export function configErrors(c) {
  const errors = [];
  if (c.testReport && c.testReport !== 'node') errors.push(`testReport는 'node' 또는 빈 값이어야 함 (${c.testReport})`);
  if (c.testReport === 'node') {
    if (!normCmd(c.testAll)) errors.push('testReport=node 이면 전체 테스트 명령이 필요함 (항목 시작 기준과 재검증에 씀)');
    else if (!isNodeTest(c.testAll)) errors.push('testReport=node 이면 전체 테스트 명령은 `node --test`로 시작해야 함');
  }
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
    if (!it.verify?.trim()) errors.push(`${id}: 검증 명령 없음`);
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
    const files = it.testFiles || [];
    if (TEST_KINDS.includes(it.kind) && !files.length) {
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
    if (v && config.testReport === 'node' && !isNodeTest(v)) errors.push(`${id}: 검증 명령은 \`node --test\`로 시작해야 함 (testReport=node: 앱이 실행 보고로 판정)`);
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
