// 결정론적 검사: 에이전트가 무엇을 말했든, 코드(diff)와 계획 데이터만 보고 판정한다.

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

// 린트·테스트 설정을 느슨하게 바꿔서 통과시키는 것을 막는다.
export const DEFAULT_PROTECTED = [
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

export const DEFAULT_CONFIG = {
  model: '',
  effort: '',
  testAll: '',
  lint: '',
  lintFix: '',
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
  suppressions = DEFAULT_SUPPRESSIONS,
  suppressionAllow = [],
  onlyPaths = null,
}) {
  const violations = [];
  for (const c of changes) {
    if (onlyPaths && !matchAny(c.path, onlyPaths)) {
      violations.push({ kind: 'out-of-scope', file: c.path, restore: true });
    } else if (matchAny(c.path, protectedGlobs)) {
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
  protected: '린트·테스트 설정 파일을 고침 → 되돌림',
  'test-tamper': '계획에서 허용하지 않은 테스트 파일을 고침 → 되돌림',
  suppression: '린트·테스트 우회 표시를 추가함 → 직접 지워야 함',
};

export function formatViolations(violations) {
  return violations
    .map((v) => `- ${v.file}${v.line ? `:${v.line}` : ''} — ${KIND_KO[v.kind]}${v.text ? ` (\`${v.text}\`)` : ''}`)
    .join('\n');
}

/** 계획 검사. frozen = 재계획 때 그대로 유지되는 완료 항목. 오류 문자열 배열을 돌려준다. */
export function validatePlan(items, reqs, frozen = []) {
  const errors = [];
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
