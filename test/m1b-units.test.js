// M1b 단위 시험: 실행 인수 구성(이름 패턴 이스케이프·정확 일치), 케이스 분류, 오류 안내(위치·규칙·해결법), 프로필 설정 검사.
// 패턴과 분류는 실제 node --test로 확인한다 (임시 폴더).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configErrors, upgradeConfig, validatePlan } from '../src/checks.js';
import * as git from '../src/git.js';
import { failureDiag, formatDiags, outputDiag, parseDiagnostics } from '../src/diag.js';
import {
  CASE_KO,
  caseCommand,
  caseId,
  classifyCases,
  judgeReport,
  namePattern,
  parseJUnit,
  reporterConflicts,
  resolveProbe,
  testFlags,
  withNodeReport,
} from '../src/testreport.js';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'logpose-m1b-')));
const put = (f, c) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), c);
};
/** 실제 node --test를 junit 보고와 함께 돌린다 (관문과 같은 방식: 독립 실행) */
function run(cmd) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'logpose-m1b-r-')), 'r.junit.xml');
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const p = spawnSync('/bin/sh', ['-c', withNodeReport(cmd, file)], { cwd: dir, env, encoding: 'utf8' });
  let report = null;
  try {
    report = parseJUnit(fs.readFileSync(file, 'utf8'), dir);
  } catch {}
  return { report, code: p.status, tail: `${p.stdout}${p.stderr}` };
}

const T = (name, body = '') => `test(${JSON.stringify(name)}, () => {${body}});\n`;
const HEAD = "import { test, describe } from 'node:test';\nimport assert from 'node:assert/strict';\n";

// ───────────── 조건 2: 실행 인수 구성 ─────────────

test('M1b-2: 이름 패턴은 정규식 특수 문자를 이스케이프하고 전체 경로를 정확히 맞춘다 (실제 node --test)', () => {
  const special = 'slugify("A.b") (c) [x] * + ? ^ $ | \\ / {1} \'s';
  put(
    'test/p.test.js',
    `${HEAD}${T('add', 'assert.equal(1, 2)')}${T('add more')}${T('x add')}${T(special)}${T('a.c')}` +
      "describe('suite one', () => { test('inner', () => {}); describe('deep', () => { test('leaf', () => {}); }); });\n" +
      "test('suite one inner', () => {});\n",
  );
  assert.equal(namePattern('add'), '^add$');
  assert.equal(namePattern('suite one > deep > leaf'), '^suite one deep leaf$');
  assert.equal(namePattern('a.c'), '^a\\.c$');
  const ran = (name) => {
    const r = run(caseCommand('node --test', [{ file: 'test/p.test.js', name }]));
    return r.report.cases.filter((c) => !c.fileLevel).map((c) => [...c.suites, c.name].join(' > '));
  };
  assert.deepEqual(ran('add'), ['add'], "'add more'·'x add'는 돌지 않음 (정확 일치)");
  assert.deepEqual(ran(special), [special], '특수 문자 이름도 그 케이스만');
  assert.deepEqual(ran('a.c'), ['a.c']);
  assert.deepEqual(ran('suite one > deep > leaf'), ['suite one > deep > leaf']);
  // Node는 조상 이름을 공백으로 이어 맞춘다: 'suite one inner'(최상위)와 'suite one > inner'(중첩)는 같은 패턴이 된다.
  // 실행은 둘 다 되지만, 분류는 junit의 스위트 구조로 정확히 그 케이스만 본다.
  const both = run(caseCommand('node --test', [{ file: 'test/p.test.js', name: 'suite one > inner' }]));
  const [c] = classifyCases({ report: both.report, targets: [{ file: 'test/p.test.js', name: 'suite one > inner' }], exit: both.code, root: dir });
  assert.equal(c.status, 'pass');
  assert.equal(c.id, 'test/p.test.js › suite one › inner');
});

test('M1b-2: 실행 인수는 승인한 테스트 명령의 옵션만 쓰고 경로는 빼며, 앱이 파일·패턴을 붙인다', () => {
  assert.deepEqual(testFlags("node --test --experimental-strip-types --import=tsx 'test/*.test.js' test/x.js"), ['--experimental-strip-types', '--import=tsx']);
  const cmd = caseCommand("node --test --import=tsx 'test/*.test.js'", [
    { file: 'test/a.test.js', name: "it's" },
    { file: 'test/b test.js', name: 'b' },
    { file: './test/a.test.js', name: 'c' },
  ]);
  assert.equal(cmd, "node --test '--import=tsx' '--test-name-pattern=^it'\\''s$' '--test-name-pattern=^b$' '--test-name-pattern=^c$' 'test/a.test.js' 'test/b test.js'");
  assert.equal(caseId('./test/a.test.js', 'g > x'), 'test/a.test.js › g › x', 'junit 케이스 식별자와 같은 형식');
  assert.throws(() => caseCommand('npm test', [{ file: 'a', name: 'b' }]), /node --test/);
});

test('M1b-8: 사용자가 넣은 reporter·이름 패턴 옵션은 앱이 붙이는 보고·케이스 선택과 충돌하므로 찾아낸다', () => {
  assert.deepEqual(reporterConflicts('node --test'), []);
  assert.deepEqual(reporterConflicts('node --test --test-reporter=tap'), ['--test-reporter=tap']);
  assert.deepEqual(reporterConflicts('node --test --test-reporter tap --test-reporter-destination=out.txt'), ['--test-reporter', '--test-reporter-destination=out.txt']);
  assert.deepEqual(reporterConflicts('node --test --test-name-pattern=x --test-only --test-skip-pattern=y --watch'), [
    '--test-name-pattern=x',
    '--test-only',
    '--test-skip-pattern=y',
    '--watch',
  ]);
  assert.throws(() => withNodeReport('node --test --test-reporter=dot', '/x/r.xml'), /reporter/);
});

// ───────────── 조건 3: 결과 분류 ─────────────

test('M1b-3: 파일 없음·실행 오류(구문·import·예외·조기 종료)·대상 0건·단언 실패·통과를 구분한다 (실제 node --test)', () => {
  put('test/ok.test.js', `${HEAD}${T('passes')}${T('asserts', 'assert.equal(1 + 1, 3)')}${T('throws', 'null.x')}${T('skipped')}`.replace("test(\"skipped\", ()", 'test("skipped", { skip: true }, ()'));
  put('test/syntax.test.js', `${HEAD}${T('a')}syntax error here\n`);
  put('test/import.test.js', `import { nothing } from '../missing.js';\n${HEAD}${T('a')}`);
  put('test/exit.test.js', `${HEAD}${T('a', 'process.exit(0)')}`);
  const targets = [
    { file: 'test/ok.test.js', name: 'passes' },
    { file: 'test/ok.test.js', name: 'asserts' },
    { file: 'test/ok.test.js', name: 'throws' },
    { file: 'test/ok.test.js', name: 'typo' },
    { file: 'test/ok.test.js', name: 'skipped' },
    { file: 'test/syntax.test.js', name: 'a' },
    { file: 'test/import.test.js', name: 'a' },
    { file: 'test/exit.test.js', name: 'a' },
    { file: 'test/none.test.js', name: 'a' },
  ];
  const present = targets.filter((t) => fs.existsSync(path.join(dir, t.file)));
  const r = run(caseCommand('node --test', present));
  const got = classifyCases({ report: r.report, targets, missing: ['test/none.test.js'], exit: r.code, tail: r.tail, root: dir });
  const by = Object.fromEntries(got.map((c) => [`${c.file}:${c.name}`, c]));
  assert.equal(by['test/ok.test.js:passes'].status, 'pass');
  assert.equal(by['test/ok.test.js:asserts'].status, 'fail', '단언 실패만 fail');
  assert.match(by['test/ok.test.js:asserts'].diag.message, /AssertionError/);
  assert.equal(by['test/ok.test.js:asserts'].diag.line, 4, '위치: 단언한 줄');
  assert.equal(by['test/ok.test.js:asserts'].diag.file, 'test/ok.test.js');
  assert.match(by['test/ok.test.js:asserts'].diag.hint, /expected: 3[\s\S]*actual: 2|actual: 2[\s\S]*expected: 3/);
  assert.equal(by['test/ok.test.js:throws'].status, 'error', '단언이 아닌 예외는 실행 오류');
  assert.match(by['test/ok.test.js:throws'].why, /TypeError/);
  assert.equal(by['test/ok.test.js:typo'].status, 'none', '파일은 돌았지만 이름이 맞는 케이스가 없음');
  assert.equal(by['test/ok.test.js:skipped'].status, 'none', 'skip은 실행되지 않음');
  assert.match(by['test/ok.test.js:skipped'].why, /skip/);
  assert.equal(by['test/syntax.test.js:a'].status, 'error');
  assert.match(by['test/syntax.test.js:a'].why, /불러오지 못함|로드/);
  assert.equal(by['test/syntax.test.js:a'].diag.file, 'test/syntax.test.js', '구문 오류 위치는 출력에서');
  assert.equal(by['test/syntax.test.js:a'].diag.line, 4);
  assert.match(by['test/syntax.test.js:a'].diag.message, /SyntaxError/);
  assert.equal(by['test/import.test.js:a'].status, 'error');
  assert.equal(by['test/none.test.js:a'].status, 'missing');
  // 조기 종료: 이름 패턴 실행만으로는 "대상 0건"과 같은 모양(파일 단위 통과)이라 확인 실행으로 가린다
  assert.equal(by['test/exit.test.js:a'].ambiguous, true);
  const probeExit = run('node --test test/exit.test.js');
  assert.equal(resolveProbe(by['test/exit.test.js:a'], probeExit.report).status, 'error');
  assert.match(resolveProbe(by['test/exit.test.js:a'], probeExit.report).why, /조기 종료/);
  assert.equal(by['test/ok.test.js:typo'].ambiguous, undefined, '같은 파일의 다른 케이스가 보고되면 대상 0건이 확실함');
  assert.match(by['test/ok.test.js:typo'].why, /passes/, '있는 케이스 이름을 알려 준다');
  for (const s of ['missing', 'error', 'none', 'fail', 'pass']) assert.ok(CASE_KO[s]);
  assert.deepEqual(
    ['파일 없음', '실행 오류', '대상 0건', '단언 실패', '통과'],
    ['missing', 'error', 'none', 'fail', 'pass'].map((s) => CASE_KO[s]),
  );
});

test('M1b-3: 이름 패턴에 맞는 케이스가 하나도 없는 파일은 확인 실행에서 다른 케이스가 보이면 대상 0건이다', () => {
  put('test/only.test.js', `${HEAD}${T('real one')}`);
  const r = run(caseCommand('node --test', [{ file: 'test/only.test.js', name: 'ghost' }]));
  const [c] = classifyCases({ report: r.report, targets: [{ file: 'test/only.test.js', name: 'ghost' }], exit: r.code, root: dir });
  assert.equal(c.ambiguous, true);
  const p = resolveProbe(c, run('node --test test/only.test.js').report);
  assert.equal(p.status, 'none');
  assert.match(p.why, /real one/);
});

test('M1b-3: 보고가 없으면(시간 초과·비정상 종료) 실행 오류다', () => {
  const [c] = classifyCases({ report: null, targets: [{ file: 'test/a.test.js', name: 'a' }], exit: 137, timedOut: true, root: dir });
  assert.equal(c.status, 'error');
  assert.match(c.why, /시간 초과/);
});

test('M1b-6: 전체 실행 판정은 사용자가 승인한 기존 실패만 허용하고, 새 실패는 막는다', () => {
  const r = parseJUnit(
    `<testsuites><testcase name="old" file="/r/test/a.test.js"><failure type="testCodeFailure" message="x">AssertionError</failure></testcase><testcase name="ok" file="/r/test/a.test.js"/></testsuites>`,
    '/r',
  );
  const base = { tests: 2, files: { 'test/a.test.js': 2 }, skipped: [], todo: [], failed: ['test/a.test.js › old'] };
  assert.equal(judgeReport({ report: r, baseline: base, full: true }).ok, false);
  assert.equal(judgeReport({ report: r, baseline: base, full: true, allowFail: ['test/a.test.js › old'] }).ok, true);
  assert.equal(judgeReport({ report: r, baseline: base, full: true, allowFail: ['test/a.test.js › other'] }).ok, false);
});

// ───────────── 조건 7: 오류 안내 ─────────────

test('M1b-7: 린트·타입 검사 출력에서 위치·규칙·도구의 해결법을 읽는다 (eslint stylish·unix·tsc·help)', () => {
  const root = '/repo';
  const eslint = [
    '',
    '/repo/src/slugify.js',
    "  2:21  error  Unnecessary escape character: \\s  no-useless-escape",
    "  5:7   warning  'x' is assigned a value but never used  no-unused-vars",
    '',
    '✖ 2 problems (1 error, 1 warning)',
    '  1 error and 0 warnings potentially fixable with the `--fix` option.',
  ].join('\n');
  const d = parseDiagnostics(eslint, root);
  assert.deepEqual(
    d.map((x) => [x.file, x.line, x.col, x.rule, x.severity]),
    [
      ['src/slugify.js', 2, 21, 'no-useless-escape', 'error'],
      ['src/slugify.js', 5, 7, 'no-unused-vars', 'warning'],
    ],
  );
  assert.match(d[0].hint, /--fix/, '도구가 알려 준 자동 수정 안내');
  const unix = parseDiagnostics('src/a.js:3:9: Unexpected var, use let or const instead. [no-var]\nsrc/b.py:1:1: F401 `os` imported but unused\n  help: Remove unused import: `os`\n', root);
  assert.deepEqual(unix.map((x) => [x.file, x.line, x.rule]), [
    ['src/a.js', 3, 'no-var'],
    ['src/b.py', 1, 'F401'],
  ]);
  assert.match(unix[1].hint, /Remove unused import/);
  const tsc = parseDiagnostics("src/x.ts(4,10): error TS2322: Type 'string' is not assignable to type 'number'.\nsrc/y.ts:2:1 - error TS2304: Cannot find name 'foo'.\n", root);
  assert.deepEqual(tsc.map((x) => [x.file, x.line, x.col, x.rule]), [
    ['src/x.ts', 4, 10, 'TS2322'],
    ['src/y.ts', 2, 1, 'TS2304'],
  ]);
  const text = formatDiags(d);
  assert.match(text, /src\/slugify\.js:2:21 · no-useless-escape · Unnecessary escape character/);
  assert.match(text, /해결법: .*--fix/);
});

test('M1b-7: 테스트 실패는 junit 본문의 스택에서 저장소 안 위치를, 구문 오류는 출력에서 위치를 찾는다', () => {
  const c = {
    file: 'test/a.test.js',
    failure: {
      type: 'testCodeFailure',
      message: '1 == 2',
      text: "cause: AssertionError [ERR_ASSERTION]: 1 == 2\n at TestContext.<anonymous> (file:///repo/test/a.test.js:7:12)\n at node:internal/x:1:1 {\n code: 'ERR_ASSERTION',\n actual: 1,\n expected: 2,\n operator: '=='\n}",
    },
  };
  const d = failureDiag(c, '/repo');
  assert.deepEqual([d.file, d.line, d.col, d.rule], ['test/a.test.js', 7, 12, 'ERR_ASSERTION']);
  assert.match(d.hint, /expected: 2/);
  const o = outputDiag('file:///repo/test/s.test.js:3\nsyntax error here\n       ^^^^^\n\nSyntaxError: Unexpected identifier \'error\'\n    at compile (node:internal/x:1:1)', '/repo', 'test/s.test.js');
  assert.deepEqual([o.file, o.line], ['test/s.test.js', 3]);
  assert.match(o.message, /SyntaxError: Unexpected identifier/);
});

// ───────────── 조건 1: 프로필 설정 ─────────────

test('M1b-1: node 프로필은 테스트·린트(타입 검사를 켰으면 타입 검사) 명령이 있어야 하고, 빠진 검사는 사유 있는 예외로만 진행한다', () => {
  const base = { profile: 'node', testAll: 'node --test', lint: 'node lint.js', testDir: 'test/' };
  assert.deepEqual(configErrors(base), []);
  assert.match(configErrors({ ...base, testAll: '' }).join('\n'), /테스트 명령이 필요함/);
  assert.match(configErrors({ ...base, testAll: 'npm test' }).join('\n'), /`node --test`로 시작해야 함/);
  assert.match(configErrors({ ...base, lint: '' }).join('\n'), /린트 명령이 필요함/);
  assert.deepEqual(configErrors({ ...base, lint: '' }, [{ check: 'lint', reason: '이 저장소에는 린트가 없음' }]), []);
  assert.match(configErrors({ ...base, lint: '' }, [{ check: 'lint', reason: ' ' }]).join('\n'), /사유/);
  assert.match(configErrors({ ...base, typecheckOn: true }).join('\n'), /타입 검사 명령이 필요함/);
  assert.deepEqual(configErrors({ ...base, typecheckOn: true, typecheck: 'npx tsc --noEmit' }), []);
  assert.match(configErrors({ ...base, testAll: 'node --test --test-reporter=tap' }).join('\n'), /--test-reporter=tap/);
  assert.match(configErrors({ ...base, testDir: '../x' }).join('\n'), /테스트 실행 경로/);
  assert.match(configErrors({ profile: 'jest' }).join('\n'), /profile/);
  assert.match(configErrors({ ...base, lint: '' }, [{ check: 'test', reason: 'x' }]).join('\n'), /테스트 명령은 예외로 뺄 수 없음/);
  // 프로필 없음(종료 코드)은 예전처럼 아무 명령 없이도 만든다
  assert.deepEqual(configErrors({ profile: '' }), []);
});

test('M1b-1: 예전 설정 testReport: node는 읽을 때 node 프로필로 바꾼다', () => {
  assert.deepEqual(upgradeConfig({ testReport: 'node', testAll: 'node --test', lint: '' }), { profile: 'node', testAll: 'node --test', lint: '', legacyReport: true });
  assert.deepEqual(upgradeConfig({ testReport: '', testAll: 'x' }), { profile: '', testAll: 'x' });
  assert.deepEqual(upgradeConfig({ profile: 'node', testAll: 'node --test' }), { profile: 'node', testAll: 'node --test' });
});

test('M1b-2·4: node 프로필 계획 — feature·fix·refactor·satisfied는 케이스 참조(testCases)가 있어야 하고, 검증 명령은 앱이 만든다', () => {
  const reqs = [{ id: 'REQ-1', text: 'x' }];
  const cfg = { profile: 'node', testAll: 'node --test', lint: 'node lint.js', testDir: 'test/' };
  const it = (over) => ({ id: 'T1', title: 't', kind: 'feature', reqs: ['REQ-1'], verify: '', tests: [], testFiles: [], testCases: [{ file: 'test/a.test.js', name: 'slugify > lower' }], allowProtected: [], ...over });
  assert.deepEqual(validatePlan([it()], reqs, [], cfg), [], 'verify 없이도 된다 (앱이 실행 인수를 만든다)');
  assert.match(validatePlan([it({ testCases: [] })], reqs, [], cfg).join('\n'), /T1: feature 항목은 케이스 참조\(testCases/);
  assert.match(validatePlan([it({ kind: 'refactor', testCases: [] })], reqs, [], cfg).join('\n'), /refactor 항목은 케이스 참조/);
  assert.match(validatePlan([it({ testCases: [{ file: 'src/a.test.js', name: 'x' }] })], reqs, [], cfg).join('\n'), /테스트 실행 경로\(test\/\) 밖/);
  assert.match(validatePlan([it({ testCases: [{ file: 'test/*.js', name: 'x' }] })], reqs, [], cfg).join('\n'), /glob/);
  assert.match(validatePlan([it({ testCases: [{ file: 'test/a.test.js', name: ' ' }] })], reqs, [], cfg).join('\n'), /이름/);
  assert.match(validatePlan([it({ testCases: [{ file: 'test/a.test.js', name: 'a >  > b' }] })], reqs, [], cfg).join('\n'), /빈 단계/);
  assert.match(validatePlan([it({ kind: 'config', testCases: [], verify: '' })], reqs, [], cfg).join('\n'), /검증 명령 없음/, 'config는 재현 가능한 검사 명령');
  assert.deepEqual(validatePlan([it({ kind: 'config', testCases: [], verify: 'node scripts/check-config.js' })], reqs, [], cfg), []);
  assert.match(validatePlan([it({ kind: 'chore', testCases: [], verify: 'node --test --test-reporter=tap' })], reqs, [], cfg).join('\n'), /--test-reporter=tap/);
  assert.match(validatePlan([it({ kind: 'satisfied' })], reqs, [], { lint: '' }).join('\n'), /satisfied.*node 프로필/);
});

test('수정3-3 단위: git.checkoutTree·pickPaths는 파일↔디렉터리 교체를 양방향으로 왕복하고 저장소 index·무시 파일을 건드리지 않는다', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-m1b-tree-'));
  const sh = (cmd) => spawnSync('/bin/sh', ['-c', cmd], { cwd: d, encoding: 'utf8' });
  fs.writeFileSync(path.join(d, '.gitignore'), 'build/\n');
  fs.writeFileSync(path.join(d, 'config'), 'x\n');
  fs.writeFileSync(path.join(d, 'a.js'), 'a\n');
  sh('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init');
  const A = git.snapshot(d);
  fs.rmSync(path.join(d, 'config'));
  fs.mkdirSync(path.join(d, 'config/sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'config/sub/default.cjs'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(d, 'a.js'), 'a2\n');
  fs.mkdirSync(path.join(d, 'build'));
  fs.writeFileSync(path.join(d, 'build/out.txt'), 'ignored\n');
  sh('git add a.js'); // 사용자가 스테이징한 상태도 그대로여야 함
  const B = git.snapshot(d);
  const idx = () => sh('git ls-files -s').stdout;
  const before = idx();
  git.checkoutTree(d, B, A); // 디렉터리 → 파일
  assert.equal(fs.readFileSync(path.join(d, 'config'), 'utf8'), 'x\n');
  assert.equal(fs.readFileSync(path.join(d, 'a.js'), 'utf8'), 'a\n');
  assert.equal(git.snapshot(d), A);
  git.checkoutTree(d, A, B); // 파일 → 디렉터리
  assert.equal(fs.readFileSync(path.join(d, 'config/sub/default.cjs'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(git.snapshot(d), B);
  assert.equal(idx(), before, '저장소 index 그대로');
  assert.equal(fs.readFileSync(path.join(d, 'build/out.txt'), 'utf8'), 'ignored\n', '무시 파일 그대로');
  // pickPaths: A에 a.js만 B 내용으로 (config는 A 그대로), 없는 경로는 지움
  const P = git.pickPaths(d, A, B, new Set(['a.js']));
  assert.deepEqual(git.changes(d, A, P).map((c) => c.path), ['a.js']);
  const Q = git.pickPaths(d, B, A, new Set(['config/sub/default.cjs']));
  assert.deepEqual(git.changes(d, B, Q).map((c) => [c.path, c.status]), [['config/sub/default.cjs', 'D']]);
  assert.equal(git.pickPaths(d, A, B, new Set()), A);
});

test('수정4-2 단위: 파일↔디렉터리 왕복에서 전환에 걸리는 무시 파일을 찾아 보존·복원한다', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-m1b-ign-'));
  const sh = (cmd) => spawnSync('/bin/sh', ['-c', cmd], { cwd: d, encoding: 'utf8' });
  fs.writeFileSync(path.join(d, '.gitignore'), 'config/local.env\nbuild/\n');
  fs.writeFileSync(path.join(d, 'config'), 'x\n');
  sh('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init');
  const base = git.snapshot(d);
  fs.rmSync(path.join(d, 'config'));
  fs.mkdirSync(path.join(d, 'config'));
  fs.writeFileSync(path.join(d, 'config/default.cjs'), '1\n');
  fs.writeFileSync(path.join(d, 'config/local.env'), 'S=1\n');
  fs.mkdirSync(path.join(d, 'build'));
  fs.writeFileSync(path.join(d, 'build/out'), 'o\n');
  const cur = git.snapshot(d);
  assert.deepEqual(git.ignoredConflicts(d, base), ['config/local.env']);
  assert.deepEqual(git.ignoredConflicts(d, cur), []);
  const kept = git.stashPaths(d, git.ignoredConflicts(d, base));
  git.checkoutTree(d, cur, base);
  assert.equal(fs.readFileSync(path.join(d, 'config'), 'utf8'), 'x\n');
  git.checkoutTree(d, git.snapshot(d), cur);
  git.unstashPaths(d, kept);
  assert.equal(fs.readFileSync(path.join(d, 'config/local.env'), 'utf8'), 'S=1\n', '보존·복원');
  assert.equal(fs.readFileSync(path.join(d, 'build/out'), 'utf8'), 'o\n', '걸리지 않는 무시 파일 그대로');
  assert.equal(git.snapshot(d), cur);
});

test('메인2 단위: 무시된 일반 파일 자리에 to의 디렉터리가 들어오는 전환(파일 → 디렉터리)도 찾아 보존·복원한다', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-m1b-ign2-'));
  const sh = (cmd) => spawnSync('/bin/sh', ['-c', cmd], { cwd: d, encoding: 'utf8' });
  fs.writeFileSync(path.join(d, '.gitignore'), 'config\nfixtures/data\n');
  fs.mkdirSync(path.join(d, 'config'));
  fs.writeFileSync(path.join(d, 'config/default.cjs'), '1\n');
  fs.mkdirSync(path.join(d, 'fixtures/data'), { recursive: true });
  fs.writeFileSync(path.join(d, 'fixtures/data/a.json'), '{}\n');
  fs.writeFileSync(path.join(d, 'a.js'), 'a\n');
  sh('git init -q && git add -A && git add -f config/default.cjs fixtures/data/a.json && git -c user.name=t -c user.email=t@t commit -qm init');
  const to = sh('git rev-parse HEAD^{tree}').stdout.trim();
  sh('git rm -rq --cached config fixtures/data && git -c user.name=t -c user.email=t@t commit -qm rm');
  fs.rmSync(path.join(d, 'config'), { recursive: true });
  fs.writeFileSync(path.join(d, 'config'), 'LOCAL=1\n'); // 무시된 일반 파일
  fs.rmSync(path.join(d, 'fixtures/data'), { recursive: true });
  fs.writeFileSync(path.join(d, 'fixtures/data'), 'local\n'); // 무시된 디렉터리 패턴과 같은 이름의 일반 파일
  const cur = git.snapshot(d);
  assert.deepEqual(git.ignoredConflicts(d, to), ['config', 'fixtures/data']);
  const kept = git.stashPaths(d, git.ignoredConflicts(d, to));
  git.checkoutTree(d, cur, to);
  assert.equal(fs.readFileSync(path.join(d, 'config/default.cjs'), 'utf8'), '1\n');
  git.checkoutTree(d, git.snapshot(d), cur);
  git.unstashPaths(d, kept);
  assert.equal(fs.readFileSync(path.join(d, 'config'), 'utf8'), 'LOCAL=1\n', '무시된 일반 파일 보존·복원');
  assert.equal(fs.readFileSync(path.join(d, 'fixtures/data'), 'utf8'), 'local\n');
  assert.equal(git.snapshot(d), cur);
});
