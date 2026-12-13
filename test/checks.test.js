import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PROTECTED, checkDiff, configErrors, docHeadings, globToRegex, matchAny, missingHeadings, repoPath, validatePlan } from '../src/checks.js';

test('glob: ** 는 0개 이상의 디렉터리', () => {
  assert.ok(globToRegex('**/tests/**').test('tests/a.py'));
  assert.ok(globToRegex('**/tests/**').test('pkg/tests/sub/a.py'));
  assert.ok(globToRegex('**/*.test.*').test('src/a.test.js'));
  assert.ok(!globToRegex('**/*.test.*').test('src/attest.js'));
  assert.ok(globToRegex('docs/design.md').test('docs/design.md'));
  assert.ok(!globToRegex('docs/design.md').test('docs/designXmd'));
});

test('checkDiff: 허용 안 된 테스트 수정, 보호 파일, 우회 표시', () => {
  const v = checkDiff({
    changes: [
      { status: 'M', path: 'tests/test_old.py' },
      { status: 'A', path: 'tests/test_new.py' },
      { status: 'M', path: 'ruff.toml' },
      { status: 'M', path: 'src/a.py' },
    ],
    added: [
      { file: 'src/a.py', line: 3, text: 'x = 1  # noqa: E501' },
      { file: 'src/a.py', line: 4, text: 'y = 2' },
      { file: 'tests/test_old.py', line: 1, text: '@pytest.mark.skip' },
    ],
    allowedTests: ['tests/test_new.py'],
  });
  const kinds = v.map((x) => `${x.kind}:${x.file}`).sort();
  assert.deepEqual(kinds, ['protected:ruff.toml', 'suppression:src/a.py', 'test-tamper:tests/test_old.py']);
  assert.equal(v.find((x) => x.kind === 'suppression').restore, false);
});

test('checkDiff: onlyPaths 밖은 되돌림 대상', () => {
  const v = checkDiff({ changes: [{ status: 'M', path: 'src/a.js' }, { status: 'A', path: 'docs/x.md' }], added: [], onlyPaths: ['docs/x.md'] });
  assert.deepEqual(v.map((x) => [x.kind, x.file, x.restore]), [['out-of-scope', 'src/a.js', true]]);
});

test('validatePlan: 요구사항 누락·잘못된 참조·너무 넓은 테스트 범위', () => {
  const reqs = [{ id: 'REQ-1' }, { id: 'REQ-2' }];
  const errs = validatePlan(
    [
      { id: 'T1', title: 'a', reqs: ['REQ-1', 'REQ-9'], verify: 'npm test', tests: ['**'] },
      { id: 'T1', title: '', reqs: [], verify: '', tests: [] },
    ],
    reqs,
  );
  const joined = errs.join('\n');
  assert.match(joined, /REQ-9/);
  assert.match(joined, /REQ-2: 이 요구사항을 다루는 항목이 없음/);
  assert.match(joined, /너무 넓음/);
  assert.match(joined, /id 중복/);
  assert.match(joined, /검증 명령 없음/);
});

test('validatePlan: 재계획에서는 완료 항목이 요구사항을 덮는다', () => {
  const errs = validatePlan([{ id: 'T2', title: 'b', reqs: ['REQ-2'], verify: 'x', tests: [], kind: 'chore', testFiles: [] }], [{ id: 'REQ-1' }, { id: 'REQ-2' }], [
    { id: 'T1', reqs: ['REQ-1'] },
  ]);
  assert.deepEqual(errs, []);
});

const it = (over) => ({ id: 'T1', title: 'a', reqs: ['REQ-1'], verify: 'node --test test/a.test.js', tests: [], kind: 'feature', testFiles: ['test/a.test.js'], allowProtected: [], ...over });

test('M1a-1: 항목 유형(kind)이 있어야 하고, feature·fix는 구체 경로의 testFiles가 1개 이상이어야 한다', () => {
  const reqs = [{ id: 'REQ-1' }];
  assert.deepEqual(validatePlan([it()], reqs), []);
  assert.deepEqual(validatePlan([it({ kind: 'refactor', testFiles: [] })], reqs), [], '리팩터링·설정·잡일은 testFiles 없어도 됨');
  const errs = (over) => validatePlan([it(over)], reqs).join('\n');
  assert.match(errs({ kind: '' }), /T1: 항목 유형\(kind\)이 없거나 잘못됨/);
  assert.match(errs({ kind: 'magic' }), /항목 유형\(kind\)이 없거나 잘못됨 \(magic\)/);
  assert.match(errs({ kind: 'feature', testFiles: [] }), /T1: feature 항목은 저장소에 남길 테스트 파일\(testFiles\)을 1개 이상 적어야 함/);
  assert.match(errs({ kind: 'fix', testFiles: undefined }), /fix 항목은 저장소에 남길 테스트 파일/);
  assert.match(errs({ testFiles: ['test/*.test.js'] }), /testFiles는 glob이 아닌 구체 경로여야 함 \(test\/\*\.test\.js\)/);
  assert.match(errs({ testFiles: ['../x.test.js'] }), /저장소 안 상대 경로여야 함/);
  assert.match(errs({ testFiles: ['/abs/x.test.js'] }), /저장소 안 상대 경로여야 함/);
});

test('수정3차: repoPath는 ./ 와 겹친 / 를 저장소 상대 경로로 맞추고, 계획 검사는 ./ 표기를 받되 절대·상위·glob은 계속 거절한다', () => {
  assert.equal(repoPath('./test/a.test.js'), 'test/a.test.js');
  assert.equal(repoPath('././test/./a.test.js'), 'test/a.test.js');
  assert.equal(repoPath('test//a.test.js'), 'test/a.test.js');
  assert.equal(repoPath('test/a.test.js'), 'test/a.test.js');
  assert.equal(repoPath('../x.test.js'), '../x.test.js', '상위 경로는 바꾸지 않음 (계획 검사가 거절)');
  assert.equal(repoPath('test/../../x.js'), 'test/../../x.js');
  const reqs = [{ id: 'REQ-1' }];
  const errs = (over) => validatePlan([it(over)], reqs).join('\n');
  assert.equal(errs({ testFiles: ['./test/a.test.js'] }), '');
  assert.match(errs({ testFiles: ['./../x.test.js'] }), /저장소 안 상대 경로여야 함/);
  assert.match(errs({ testFiles: ['./test/*.test.js'] }), /glob이 아닌 구체 경로/);
  assert.match(errs({ testFiles: ['/abs/x.test.js'] }), /저장소 안 상대 경로여야 함/);
});

test('M1a-3: 검증 명령이 린트·린트 자동 수정 명령과 같으면(공백 정규화) 거절한다', () => {
  const reqs = [{ id: 'REQ-1' }];
  const cfg = { lint: 'node  lint.js', lintFix: 'node lint.js --fix' };
  assert.match(validatePlan([it({ kind: 'chore', testFiles: [], verify: ' node lint.js ' })], reqs, [], cfg).join('\n'), /T1: 검증 명령이 린트 명령과 같음/);
  assert.match(validatePlan([it({ kind: 'chore', testFiles: [], verify: 'node lint.js\t--fix' })], reqs, [], cfg).join('\n'), /린트 자동 수정 명령과 같음/);
  assert.deepEqual(validatePlan([it({ verify: 'node --test test/a.test.js' })], reqs, [], cfg), []);
});

test('M1a-6 (M1b 프로필): node 프로필 — 검증 명령으로 판정하는 항목의 node --test 명령에 reporter 옵션을 넣을 수 없고, 프로필은 node --test 테스트 명령이 필요하다', () => {
  const reqs = [{ id: 'REQ-1' }];
  const cfg = { profile: 'node', lint: 'node lint.js' };
  assert.deepEqual(validatePlan([it({ kind: 'chore' })], reqs, [], cfg), []);
  assert.deepEqual(validatePlan([it({ kind: 'config', testFiles: [], verify: 'npm run check-config' })], reqs, [], cfg), [], 'config는 재현 가능한 검사 명령 (종료 코드)');
  assert.match(validatePlan([it({ kind: 'chore', verify: 'node --test --test-reporter=tap' })], reqs, [], cfg).join('\n'), /보고 형식과 충돌하는 옵션.*--test-reporter=tap/);
  assert.match(validatePlan([it()], reqs, [], cfg).join('\n'), /T1: feature 항목은 케이스 참조\(testCases/);
  assert.deepEqual(configErrors({ profile: 'node', testAll: 'node --test', lint: 'x' }), []);
  assert.match(configErrors({ profile: 'node', testAll: 'npm test', lint: 'x' }).join('\n'), /테스트 명령은 `node --test`로 시작해야 함/);
  assert.match(configErrors({ profile: 'node', testAll: '', lint: 'x' }).join('\n'), /테스트 명령이 필요함/);
  assert.match(configErrors({ profile: 'jest' }).join('\n'), /profile은 node 또는 빈 값/);
});

test('M1a-9·10: 보호 범위 확대, 계획에서 사유와 함께 허용한 경로만 고칠 수 있다', () => {
  for (const f of [
    'jest.config.js',
    'web/vitest.config.ts',
    'src/setupTests.ts',
    'sitecustomize.py',
    'lib/usercustomize.py',
    'site-packages/evil.pth',
    'tox.ini',
    'pyproject.toml',
    'package.json',
    'pkg/a/package.json',
    '.gitignore',
    'sub/.gitignore',
    '.github/workflows/ci.yml',
    'Makefile',
    'src/__snapshots__/a.js.snap',
    'ui/b.snap',
  ]) {
    assert.ok(matchAny(f, DEFAULT_PROTECTED), `${f} 보호`);
  }
  assert.ok(!matchAny('src/package.js', DEFAULT_PROTECTED));
  const v = checkDiff({
    changes: [
      { status: 'M', path: 'package.json' },
      { status: 'M', path: '.gitignore' },
    ],
    added: [],
    allowProtected: ['.gitignore'],
  });
  assert.deepEqual(v.map((x) => [x.kind, x.file, x.restore]), [['protected', 'package.json', true]]);

  const reqs = [{ id: 'REQ-1' }];
  assert.deepEqual(validatePlan([it({ allowProtected: [{ path: 'package.json', reason: '의존성 없는 test 스크립트 추가' }] })], reqs), []);
  const errs = validatePlan(
    [it({ allowProtected: [{ path: 'package.json', reason: '' }, { path: '**/*.snap', reason: '스냅샷 갱신' }, { path: 'src/a.js', reason: '보호 대상 아님' }] })],
    reqs,
  ).join('\n');
  assert.match(errs, /T1: 보호 파일 허용\(package\.json\)에 사유가 없음/);
  assert.match(errs, /보호 파일 허용은 glob이 아닌 구체 경로여야 함 \(\*\*\/\*\.snap\)/);
  assert.match(errs, /src\/a\.js는 보호 대상이 아님/);
});

test('문서 제목 검사는 코드 블록을 무시한다', () => {
  const tpl = '# 개요\n\n```\n# 코드 안 제목\n```\n## 설계\n';
  assert.deepEqual(docHeadings(tpl), ['개요', '설계']);
  assert.deepEqual(missingHeadings('# 개요\n내용', ['개요', '설계']), ['설계']);
});
