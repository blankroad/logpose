import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDiff, docHeadings, globToRegex, missingHeadings, validatePlan } from '../src/checks.js';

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
  const errs = validatePlan([{ id: 'T2', title: 'b', reqs: ['REQ-2'], verify: 'x', tests: [] }], [{ id: 'REQ-1' }, { id: 'REQ-2' }], [
    { id: 'T1', reqs: ['REQ-1'] },
  ]);
  assert.deepEqual(errs, []);
});

test('문서 제목 검사는 코드 블록을 무시한다', () => {
  const tpl = '# 개요\n\n```\n# 코드 안 제목\n```\n## 설계\n';
  assert.deepEqual(docHeadings(tpl), ['개요', '설계']);
  assert.deepEqual(missingHeadings('# 개요\n내용', ['개요', '설계']), ['설계']);
});
