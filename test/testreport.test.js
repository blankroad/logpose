// 기계가 읽는 테스트 보고(node --test 의 junit)로 판정한다: 종료 코드만으로 통과시키지 않는다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { baselineOf, isNodeTest, judgeReport, outside, parseJUnit, readReport, withNodeReport } from '../src/testreport.js';

const REPO = '/r';
const xml = (body) => `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${body}\n\t<!-- tests 1 -->\n</testsuites>\n`;
const tc = (name, file, inner = '') =>
  inner ? `<testcase name="${name}" time="0.1" classname="test" file="${file}">${inner}</testcase>` : `<testcase name="${name}" time="0.1" classname="test" file="${file}"/>`;

test('보고 형식: node --test 로 시작하는 명령에만 junit 보고를 붙인다', () => {
  assert.ok(isNodeTest('node --test'));
  assert.ok(isNodeTest('  node   --test test/a.test.js'));
  assert.ok(!isNodeTest('node -e "1"'));
  assert.ok(!isNodeTest('npm test'));
  assert.ok(!isNodeTest('node --test-reporter=tap --test x'));
  assert.ok(!isNodeTest('NODE_OPTIONS=x node --test'));
  const cmd = withNodeReport('node --test test/a.test.js', "/data/logs/0001-T1 it's.junit.xml");
  assert.equal(
    cmd,
    "node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination='/data/logs/0001-T1 it'\\''s.junit.xml' test/a.test.js",
  );
  assert.throws(() => withNodeReport('npm test', '/x'), /node --test/);
});

test('junit 해석: 중첩 스위트·skip·todo·실패·이름 속 > 문자, 파일 단위 결과 표시', () => {
  const r = parseJUnit(
    xml(
      [
        tc('a pass', '/r/test/a.test.js'),
        tc('a skip', '/r/test/a.test.js', '<skipped type="skipped" message="true"/>'),
        tc('a todo', '/r/test/a.test.js', '<skipped type="todo" message="true"/>'),
        '<testsuite name="grp &amp; &quot;q&quot;" time="0" tests="2" failures="1">',
        tc('1 > 0', '/r/test/a.test.js'),
        tc('inner fail', '/r/test/a.test.js', '<failure type="testCodeFailure" message="1 == 2">Error &lt;x></failure>'),
        '</testsuite>',
        tc('test/exit.test.js', '/r/test/exit.test.js'),
      ].join('\n'),
    ),
    REPO,
  );
  assert.deepEqual(
    r.cases.map((c) => [c.id, c.status, c.fileLevel]),
    [
      ['test/a.test.js › a pass', 'pass', false],
      ['test/a.test.js › a skip', 'skip', false],
      ['test/a.test.js › a todo', 'todo', false],
      ['test/a.test.js › grp & "q" › 1 > 0', 'pass', false],
      ['test/a.test.js › grp & "q" › inner fail', 'fail', false],
      ['test/exit.test.js › test/exit.test.js', 'pass', true],
    ],
  );
  assert.equal(parseJUnit('', REPO), null, '빈 파일은 해석 불가');
  assert.equal(parseJUnit('<?xml version="1.0"?>\n<testsuites>\n<testcase name="a" file="/r/a.js"/>', REPO), null, '닫히지 않은 보고는 해석 불가');
  assert.equal(parseJUnit('not xml at all', REPO), null);
});

test('판정: 보고가 없으면 실패, 항목 테스트 파일에서 통과 케이스가 있어야 하고, 새 skip·todo는 실패', () => {
  const base = baselineOf(
    parseJUnit(xml([tc('old', '/r/test/old.test.js'), tc('old skip', '/r/test/old.test.js', '<skipped type="skipped"/>')].join('\n')), REPO),
  );
  assert.deepEqual(base, { tests: 2, files: { 'test/old.test.js': 2 }, skipped: ['test/old.test.js › old skip'], todo: [], failed: [] });

  const none = judgeReport({ report: null, baseline: base, testFiles: [] });
  assert.equal(none.ok, false);
  assert.match(none.problems.join('\n'), /보고 파일이 없거나 해석할 수 없음/);

  const good = parseJUnit(
    xml([tc('old', '/r/test/old.test.js'), tc('old skip', '/r/test/old.test.js', '<skipped type="skipped"/>'), tc('new', '/r/test/new.test.js')].join('\n')),
    REPO,
  );
  const ok = judgeReport({ report: good, baseline: base, testFiles: ['test/new.test.js'], full: true });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.stats, { tests: 3, pass: 2, fail: 0, skip: 1, todo: 0, fileLevel: 0 });

  const missing = judgeReport({ report: good, baseline: base, testFiles: ['test/other.test.js'] });
  assert.match(missing.problems.join('\n'), /test\/other\.test\.js: 실행돼 통과한 테스트 케이스가 없음 — 이 파일이 실행되지 않음/);

  const skips = parseJUnit(
    xml(
      [
        tc('old', '/r/test/old.test.js'),
        tc('old skip', '/r/test/old.test.js', '<skipped type="skipped"/>'),
        tc('new', '/r/test/new.test.js'),
        tc('new skip', '/r/test/new.test.js', '<skipped type="skipped"/>'),
        tc('new todo', '/r/test/new.test.js', '<skipped type="todo"/>'),
      ].join('\n'),
    ),
    REPO,
  );
  const s = judgeReport({ report: skips, baseline: base, testFiles: ['test/new.test.js'] });
  assert.equal(s.ok, false);
  assert.match(s.problems.join('\n'), /새 skip 1건: test\/new\.test\.js › new skip/);
  assert.match(s.problems.join('\n'), /새 todo 1건: test\/new\.test\.js › new todo/);
});

test('판정: 실패 케이스가 있으면 종료 코드와 상관없이 실패, 전체 실행의 테스트 수가 줄면 실패, process.exit 조기 종료는 케이스로 세지 않음', () => {
  const base = { tests: 3, files: { 'test/a.test.js': 3 }, skipped: [], todo: [], failed: ['test/a.test.js › broken'] };
  const failing = parseJUnit(xml([tc('x', '/r/test/a.test.js'), tc('y', '/r/test/a.test.js', '<failure message="no"/>')].join('\n')), REPO);
  const f = judgeReport({ report: failing, baseline: base, testFiles: [] });
  assert.match(f.problems.join('\n'), /실패한 테스트 1건: test\/a\.test\.js › y/);

  // 구현 코드가 테스트 중 process.exit(0)을 부르면 그 파일은 케이스 없이 파일 하나짜리 "통과"로 보고된다
  const exited = parseJUnit(xml(tc('test/a.test.js', '/r/test/a.test.js')), REPO);
  const e = judgeReport({ report: exited, baseline: base, testFiles: ['test/a.test.js'], full: true });
  const msg = e.problems.join('\n');
  assert.equal(e.ok, false);
  assert.match(msg, /test\/a\.test\.js: 실행돼 통과한 테스트 케이스가 없음 — 케이스 보고 없이 파일 단위로만 끝남/);
  assert.match(msg, /통과한 테스트 케이스가 하나도 없음/);
  assert.match(msg, /테스트 수가 항목 시작 때 3개에서 0개로 줄었음/);
  assert.match(msg, /test\/a\.test\.js: 항목 시작 때 케이스 3개가 있었으나 지금은 케이스 보고가 없음/);
  assert.equal(e.stats.fileLevel, 1);

  // 부분 실행(검증 명령)은 전체 수 비교를 하지 않는다
  const sub = parseJUnit(xml(tc('only', '/r/test/b.test.js')), REPO);
  assert.equal(judgeReport({ report: sub, baseline: base, testFiles: ['test/b.test.js'] }).ok, true);
});

const EMPTY_BASE = { tests: 0, files: {}, skipped: [], todo: [], failed: [] };

test('수정1차-3: 구조가 깨진 junit(닫히지 않은 스위트, 짝 없는 닫기, 중첩 케이스, 루트 뒤 내용)은 해석 불가', () => {
  const bad = [
    '<testsuites><testsuite name="s"><testcase name="pass" file="/r/t.js"/></testsuites>',
    '<testsuites><testcase name="pass" file="/r/t.js"/></testsuite></testsuites>',
    '<testsuites><testcase name="a" file="/r/t.js"><testcase name="b" file="/r/t.js"/></testcase></testsuites>',
    '<testsuites><testcase name="a" file="/r/t.js"/></testsuites><testcase name="b" file="/r/t.js"/>',
    '<testsuites><testsuites><testcase name="a" file="/r/t.js"/></testsuites></testsuites>',
  ];
  for (const x of bad) {
    assert.equal(parseJUnit(x, REPO), null, x);
    assert.equal(judgeReport({ report: parseJUnit(x, REPO), baseline: EMPTY_BASE, testFiles: ['t.js'] }).ok, false);
  }
});

test('수정1차-3: 시작 기준이 없거나 보고를 읽지 못한 기준이면 0건으로 보지 않고 실패 사유를 남긴다', () => {
  const r = parseJUnit(xml(tc('a', '/r/test/a.test.js')), REPO);
  const missing = judgeReport({ report: r, baseline: { ...baselineOf(null), error: "보고 파일이 없거나 해석할 수 없음 (exit 1): Could not find 'test/a.test.js'" }, testFiles: ['test/a.test.js'] });
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join('\n'), /항목 시작 기준을 알 수 없어 비교할 수 없음 — 보고 파일이 없거나 해석할 수 없음 \(exit 1\): Could not find/);
  const none = judgeReport({ report: r, baseline: null, testFiles: ['test/a.test.js'] });
  assert.match(none.problems.join('\n'), /항목 시작 기준을 알 수 없어 비교할 수 없음 — 기준이 기록되지 않음/);
});

test('수정1차-4: 같은 이름 케이스의 skip·todo는 식별자별 건수로 비교한다', () => {
  const dup = (statuses) =>
    parseJUnit(
      xml(statuses.map((s) => tc('duplicate', '/r/test/d.test.js', s === 'skip' ? '<skipped type="skipped"/>' : s === 'todo' ? '<skipped type="todo"/>' : '')).join('\n')),
      REPO,
    );
  const base = baselineOf(dup(['skip', 'pass', 'todo', 'pass']));
  assert.deepEqual(base.skipped, ['test/d.test.js › duplicate']);
  assert.equal(judgeReport({ report: dup(['skip', 'pass', 'todo', 'pass']), baseline: base }).ok, true, '같은 건수면 통과');
  const more = judgeReport({ report: dup(['skip', 'skip', 'todo', 'todo']), baseline: base });
  assert.match(more.problems.join('\n'), /새 skip 1건: test\/d\.test\.js › duplicate/);
  assert.match(more.problems.join('\n'), /새 todo 1건: test\/d\.test\.js › duplicate/);
});

test('수정2차-3: 주석 안 태그는 케이스가 아니고, 짝 없는 상태 닫기·잘못된 중첩·닫히지 않은 주석·루트 밖 글자는 해석 불가', () => {
  const comment = parseJUnit('<testsuites><!-- <testcase name="p" file="/r/p.js"/> --></testsuites>', REPO);
  assert.deepEqual(comment, { cases: [] });
  assert.equal(judgeReport({ report: comment, baseline: EMPTY_BASE, testFiles: ['p.js'] }).ok, false);
  const bad = [
    '<testsuites><testcase name="p" file="/r/p.js"/></error></testsuites>',
    '<testsuites><testcase name="p" file="/r/p.js"><failure message="x"></testcase></failure></testsuites>',
    '<testsuites><failure/><testcase name="p" file="/r/p.js"/></testsuites>',
    '<testsuites><testcase name="p" file="/r/p.js"><skipped><testcase name="q" file="/r/p.js"/></skipped></testcase></testsuites>',
    '<testsuites><!-- 닫히지 않은 주석 <testcase name="p" file="/r/p.js"/></testsuites>',
    '<testsuites><x><testcase name="p" file="/r/p.js"/></testsuites></x>',
    '<testsuites><testcase name="p" file="/r/p.js"/></testsuites>trailing',
    'junk<testsuites><testcase name="p" file="/r/p.js"/></testsuites>',
    '<testsuites><testcase name="p" file="/r/p.js"/><</testsuites>',
    '<testsuites><testcase name="p" file="/r/p.js"/></testcase x="1"></testsuites>',
  ];
  for (const x of bad) {
    assert.equal(parseJUnit(x, REPO), null, x);
    assert.equal(judgeReport({ report: parseJUnit(x, REPO), baseline: EMPTY_BASE, testFiles: ['p.js'] }).ok, false, x);
  }
  // 정상 보고: 선언·주석·실패 내용의 이스케이프된 글자, skip·todo
  const good = parseJUnit(
    '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n\t<testsuite name="s">\n' +
      '\t\t<testcase name="f" file="/r/a.js"><failure type="testCodeFailure" message="a &lt;b&gt; > c">\n&lt;!-- 주석 아님 --&gt; at x (/r/a.js:1:1)\n</failure></testcase>\n' +
      '\t\t<testcase name="k" file="/r/a.js"><skipped type="skipped" message="skip"/></testcase>\n' +
      '\t\t<testcase name="t" file="/r/a.js"><skipped type="todo" message="todo"/></testcase>\n' +
      '\t</testsuite>\n\t<!-- tests 3 -->\n</testsuites>\n',
    REPO,
  );
  assert.deepEqual(
    good.cases.map((c) => [c.id, c.status]),
    [
      ['a.js › s › f', 'fail'],
      ['a.js › s › k', 'skip'],
      ['a.js › s › t', 'todo'],
    ],
  );
  assert.deepEqual(parseJUnit('<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n\t<!-- tests 0 -->\n</testsuites>\n', REPO), { cases: [] });
});

test('수정3차: 판정의 testFiles도 ./ 표기를 저장소 상대 경로로 맞춘다', () => {
  const r = parseJUnit(xml(tc('a', '/r/test/a.test.js')), REPO);
  assert.equal(judgeReport({ report: r, baseline: EMPTY_BASE, testFiles: ['./test/a.test.js'] }).ok, true);
  assert.equal(judgeReport({ report: r, baseline: EMPTY_BASE, testFiles: ['./test/b.test.js'] }).ok, false);
});

test('수정1차-후속: 저장소 밖 판정은 .. 경로 요소만 보고, ..로 시작하는 파일명은 저장소 안으로 본다', () => {
  assert.equal(outside('/r', '/r/test/..valid.test.mjs'), false);
  assert.equal(outside('/r', '/r/..x'), false);
  assert.equal(outside('/r', '/other/x'), true);
  assert.equal(outside('/r', '/r'), false);
  assert.equal(outside('/r', '/r2/x'), true);
  const r = parseJUnit(xml(tc('a', '/r/test/..valid.test.mjs')), REPO);
  assert.equal(r.cases[0].file, 'test/..valid.test.mjs');
});

test('수정1차-3: 실제 node --test 보고에서 스위트 안 실패 케이스를 사전 실패로 인식한다', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-junit-')));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(
    path.join(dir, 'test', 'a.test.mjs'),
    "import { test, describe } from 'node:test';\nimport assert from 'node:assert';\ndescribe('grp', () => {\n  test('ok', () => {});\n  test('broken', () => assert.equal(1, 2));\n});\n",
  );
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'todo-junit-out-')), 'r.xml');
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const r = spawnSync('/bin/sh', ['-c', withNodeReport('node --test test/a.test.mjs', out)], { cwd: dir, env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  const rep = readReport(out, dir);
  assert.ok(rep, '실제 보고는 해석 가능');
  assert.deepEqual(baselineOf(rep).failed, ['test/a.test.mjs › grp › broken']);
  assert.deepEqual(baselineOf(rep).files, { 'test/a.test.mjs': 2 });
});
