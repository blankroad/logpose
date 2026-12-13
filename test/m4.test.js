// M4: 지정 양식(폴더 + 매니페스트)으로 문서 만들기. 단위(양식 읽기·산출 경로·섹션·참조 검사)와 가짜 에이전트 시연.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROTECTED, DEFAULT_TEST_GLOBS } from '../src/checks.js';
import { checkDocs, docRefs, listDocSets, loadDocSet, parseSections, resolveDocSet } from '../src/docset.js';
import { acceptExceptions } from '../src/ledger.js';
import { Runner } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { TEST_SANDBOX } from './support/boundary.js';
import * as git from '../src/git.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const templatesDir = path.join(root, 'templates', 'docs');
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const GLOBS = { protectedGlobs: DEFAULT_PROTECTED, testGlobs: DEFAULT_TEST_GLOBS };

function makeRepo(files) {
  const dir = tmp('todo-m4-');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  execSync('git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm init', { cwd: dir });
  return dir;
}

class FakeAgent {
  constructor(script) {
    this.script = script;
    this.calls = [];
  }
  async run(call) {
    this.calls.push({ stage: call.stage, item: call.item?.id, prompt: call.prompt, schema: call.schema, resume: call.resume });
    const queue = this.script[call.stage];
    if (!queue?.length) throw new Error(`가짜 에이전트: ${call.stage} 응답이 없음`);
    const next = queue.shift();
    const output = await (typeof next === 'function' ? next(call) : next);
    return { ok: true, output, sessionId: `s-${call.stage}-${call.item?.id || 'task'}`, costUsd: 0.01 };
  }
}

const write = (dir, f, c) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), c);
};
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const intentOut = (reqs = [{ id: 'REQ-1', text: 'add(a,b)는 a+b를 돌려준다' }]) => ({ restatement: '설명', reqs, assumptions: [], questions: [] });
const item = (over = {}) => ({
  id: 'T1',
  title: 'add 구현',
  kind: 'chore',
  reqs: ['REQ-1'],
  acceptance: 'add.js가 a+b를 돌려준다',
  verify: "grep -q 'return a + b' add.js",
  tests: [],
  testFiles: [],
  allowProtected: [],
  ...over,
});
const done = (over = {}) => ({ summary: '구현함', changedFiles: [], needsReplan: false, replanReason: '', blocked: false, blockedReason: '', followups: [], ...over });
const impl = (fn) => (call) => {
  fn(call.cwd, call);
  return done();
};
const plan = (items) => ({ items, notes: '' });
const ADD = 'export function add(a, b) {\n  return a + b;\n}\n';
const ADD_TEST = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('add', async () => {\n  const m = await import('../add.js').catch(() => ({}));\n  assert.equal(typeof m.add, 'function', 'add가 없음');\n  assert.equal(m.add(2, 3), 5);\n});\n";
const FILES = { 'README.md': 'x\n', 'test/add.test.js': ADD_TEST };

function setup(script, config = {}, { files = FILES, extra = {}, store = new Store(tmp('todo-m4-data-')) } = {}) {
  const repo = makeRepo(files);
  const agent = new FakeAgent({ intent: [intentOut()], plan: [plan([item()])], implement: [impl((d) => write(d, 'add.js', ADD))], ...script });
  const runner = new Runner({ store, agent, templatesDir, sandbox: TEST_SANDBOX });
  const t = runner.create({ repo, request: '덧셈 함수', config, ...extra });
  return { repo, store, agent, runner, t, ws: t.workspace.path };
}
async function toEnd(runner, t) {
  await runner.kick(t.id);
  runner.act(t.id, 'intent-approve', { rev: t.reqs.draft.rev });
  await runner.kick(t.id);
  assert.equal(t.phase, 'plan_review', JSON.stringify(t.pendingPlan?.errors || t.events.slice(-3)));
  runner.act(t.id, 'plan-approve', { plan: t.pendingPlan.id });
  return runner.kick(t.id);
}
const dump = (t) => JSON.stringify(t.events.slice(-8).map((e) => [e.type, e.stage, e.status, e.summary]), null, 1);
const docEvents = (t, status) => t.events.filter((e) => e.stage === 'docs' && e.type === 'check' && /^문서 검사/.test(e.summary) && (!status || e.status === status));

// ── 문서 채우기 도우미: 하네스가 놓은 양식 파일의 제목 뒤에 본문을 넣는다 (양식 구조는 그대로) ──
const TEXT = '이 절은 덧셈 함수 변경의 실제 내용을 설명한다. 입력 두 개를 더해 돌려준다.';
function fillHtml(content, fills) {
  let out = content;
  for (const [title, body] of Object.entries(fills)) {
    const re = new RegExp(`(<h([1-3])[^>]*>\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*</h\\2>)`);
    assert.ok(re.test(out), `양식에 제목 ${title}이 없음`);
    out = out.replace(re, `$1\n    ${body}`);
  }
  return out;
}
function fillMd(content, fills) {
  let out = content;
  for (const [title, body] of Object.entries(fills)) {
    const re = new RegExp(`^(#{1,6}\\s+${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*)$`, 'm');
    assert.ok(re.test(out), `양식에 제목 ${title}이 없음`);
    out = out.replace(re, `$1\n${body}\n`);
  }
  return out;
}
const HTML_OK = (o = {}) => ({
  배경: `<p>${TEXT} 관련 요구 ${o.req ?? 'REQ-1'}.</p>`,
  '목표와 범위': `<p>${TEXT}</p>`,
  설계: `<p>${TEXT}</p>`,
  구현: `<p>코드는 <code>${o.code ?? 'add.js'}</code>에 있다. ${TEXT}</p>`,
  '대안 검토': `<p>${TEXT}</p>`,
  '테스트 계획': `<p>테스트 <code>${o.test ?? 'test/add.test.js'}</code>가 add(2,3)=5를 확인한다. ${TEXT}</p>`,
  '변경 이력': `<p>2026-12-14 초안. ${TEXT}</p>`,
});
const SADS_OK = (o = {}) => ({
  '1. 개요': `${TEXT} 대상 요구: ${o.req ?? 'REQ-1'}.`,
  '2. 정적 구조': `구성 요소: \`${o.code ?? 'add.js'}\`. ${TEXT}`,
  '3. 동적 동작': TEXT,
  '4. 인터페이스': TEXT,
  '5. 요구 추적': `| 요구 ID | 구성 요소 |\n|---|---|\n| ${o.req ?? 'REQ-1'} | \`${o.code ?? 'add.js'}\` |`,
});
const SUDS_OK = (o = {}) => ({
  '1. 개요': `${TEXT} 대상 요구: ${o.req ?? 'REQ-1'}.`,
  '2. 유닛 목록': `\`${o.code ?? 'add.js'}\`의 add. ${TEXT}`,
  '3. 유닛 상세 설계': TEXT,
  '4. 유닛 검증': `\`${o.test ?? 'test/add.test.js'}\`가 확인한다. ${TEXT}`,
  '5. 요구 추적': `| 요구 ID | 유닛 | 테스트 |\n|---|---|---|\n| ${o.req ?? 'REQ-1'} | \`${o.code ?? 'add.js'}\` | \`${o.test ?? 'test/add.test.js'}\` |`,
});
const HTML_OUT = 'docs/design/add.html';
const ASPICE_OUT = 'docs/aspice/add';
const SADS = `${ASPICE_OUT}/SADS.md`;
const SUDS = `${ASPICE_OUT}/SUDS.md`;
// 매 시도는 양식 원본에서 다시 채운다 (앞 시도의 본문이 섞이지 않게). 하네스가 놓은 파일이 양식 그대로인지도 본다.
const tplOf = (set, f) => fs.readFileSync(path.join(templatesDir, set, f), 'utf8');
const htmlDocs = (o) => (call) => {
  assert.ok(fs.existsSync(path.join(call.cwd, HTML_OUT)), '하네스가 양식 파일을 산출 경로에 먼저 놓는다');
  write(call.cwd, HTML_OUT, fillHtml(tplOf('html-tech-doc', 'template.html'), HTML_OK(o)));
  return { summary: '기술 문서를 씀', mismatches: [] };
};
const aspiceDocs = (sads = {}, suds = {}) => (call) => {
  if (sads) write(call.cwd, SADS, fillMd(tplOf('aspice-sads-suds', 'SADS.md'), SADS_OK(sads)));
  if (suds) write(call.cwd, SUDS, fillMd(tplOf('aspice-sads-suds', 'SUDS.md'), SUDS_OK(suds)));
  return { summary: 'SADS·SUDS를 씀', mismatches: [] };
};

// ───────────── 단위: 양식 세트 (완료 조건 1) ─────────────

test('M4-1 단위: 양식은 폴더 + 매니페스트 — 산출 파일(경로 패턴)·필수 섹션·본문 최소 조건·필수 참조', () => {
  const html = loadDocSet(templatesDir, 'html-tech-doc');
  assert.equal(html.legacy, false);
  assert.equal(html.files.length, 1);
  assert.deepEqual(
    html.files.map((f) => [f.path, f.format, f.refs]),
    [['{out}', 'html', ['req', 'code', 'test']]],
  );
  assert.ok(html.files[0].sections.map((s) => s.title).includes('구현'));
  assert.ok(html.files[0].minChars >= 1);
  const aspice = loadDocSet(templatesDir, 'aspice-sads-suds');
  assert.deepEqual(
    aspice.files.map((f) => [f.id, f.path, f.format, f.refs]),
    [
      ['sads', '{out}/SADS.md', 'md', ['req', 'code']],
      ['suds', '{out}/SUDS.md', 'md', ['req', 'code', 'test']],
    ],
  );
  // 기존 단일 .md 템플릿은 1파일 세트로 읽는다 (제목 = 필수 섹션, 본문 1자 이상, 필수 참조 없음)
  const legacy = loadDocSet(templatesDir, 'tech-note.md');
  assert.equal(legacy.legacy, true);
  assert.deepEqual(
    legacy.files.map((f) => [f.path, f.format, f.refs, f.minChars]),
    [['{out}', 'md', [], 1]],
  );
  assert.deepEqual(
    legacy.files[0].sections.map((s) => s.title),
    ['개요', '배경', '변경 내용', '설계 결정', '검증', '영향 범위와 주의사항'],
  );
  // 목록: 세트와 예전 템플릿 모두
  const names = listDocSets(templatesDir).map((s) => s.name);
  for (const n of ['html-tech-doc', 'aspice-sads-suds', 'tech-note.md']) assert.ok(names.includes(n), n);
  assert.throws(() => loadDocSet(templatesDir, '../x'), /양식 이름/);
  assert.throws(() => loadDocSet(templatesDir, 'nope'), /양식이 없음/);
});

test('M4-1 단위: 매니페스트가 잘못되면(섹션 없음·양식 파일에 없는 제목·알 수 없는 참조) 읽을 때 거절', () => {
  const dir = tmp('todo-m4-tpl-');
  const mk = (name, manifest, files = {}) => {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'manifest.json'), JSON.stringify(manifest));
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, name, f), c);
  };
  const file = (o) => ({ id: 'a', path: '{out}/A.md', format: 'md', template: 'A.md', refs: [], sections: [{ title: '개요' }], ...o });
  mk('ok', { title: 'ok', out: { kind: 'dir' }, files: [file()] }, { 'A.md': '# 개요\n' });
  mk('nosec', { title: 'x', out: { kind: 'dir' }, files: [file({ sections: [] })] }, { 'A.md': '# 개요\n' });
  mk('absent', { title: 'x', out: { kind: 'dir' }, files: [file({ sections: [{ title: '없는 제목' }] })] }, { 'A.md': '# 개요\n' });
  mk('badref', { title: 'x', out: { kind: 'dir' }, files: [file({ refs: ['jira'] })] }, { 'A.md': '# 개요\n' });
  mk('nopat', { title: 'x', out: { kind: 'dir' }, files: [file({ path: 'A.md' })] }, { 'A.md': '# 개요\n' });
  assert.equal(loadDocSet(dir, 'ok').files[0].sections[0].title, '개요');
  assert.throws(() => loadDocSet(dir, 'nosec'), /필수 섹션/);
  assert.throws(() => loadDocSet(dir, 'absent'), /양식 파일에 없는 제목/);
  assert.throws(() => loadDocSet(dir, 'badref'), /참조 종류/);
  assert.throws(() => loadDocSet(dir, 'nopat'), /\{out\}/);
  // 목록은 잘못된 세트를 빼지 않고 오류와 함께 보인다 (고를 수 없음)
  const list = listDocSets(dir);
  assert.equal(list.find((s) => s.name === 'ok').error, undefined);
  assert.match(list.find((s) => s.name === 'nosec').error, /필수 섹션/);
});

test('M4-1·4 단위: 산출 경로 — 저장소 안 상대 경로, glob·..·절대 경로·보호·테스트 경로·확장자 불일치는 거절', () => {
  const html = loadDocSet(templatesDir, 'html-tech-doc');
  const aspice = loadDocSet(templatesDir, 'aspice-sads-suds');
  assert.deepEqual(resolveDocSet(html, './docs/design/add.html', GLOBS).files.map((f) => f.path), ['docs/design/add.html']);
  assert.deepEqual(resolveDocSet(aspice, 'docs/aspice/add/', GLOBS).files.map((f) => f.path), [SADS, SUDS]);
  const bad = [
    [html, '', /문서 경로/],
    [html, '/tmp/a.html', /상대 경로/],
    [html, '../a.html', /상대 경로/],
    [html, 'docs/*.html', /glob/],
    [html, 'docs/a.md', /\.html/],
    [aspice, 'test', /테스트/],
    [loadDocSet(templatesDir, 'tech-note.md'), 'package.json', /보호/],
  ];
  for (const [set, out, re] of bad) assert.throws(() => resolveDocSet(set, out, GLOBS), re, `${out}`);
});

// ───────────── 단위: 섹션·참조 검사 (완료 조건 3) ─────────────

test('M4-3 단위: HTML은 제목 요소(h1~h3)로 섹션을 읽고, 주석·script·style은 본문이 아니다', () => {
  const html = `<html><head><style>h2{}</style></head><body><nav><ol id="toc"></ol></nav><main>
<h1>문서</h1><p>머리</p>
<h2 id="a">배경 <span>설명</span></h2><!-- 안내 --><p>본문 하나</p>
<h3>세부</h3><p>세부 본문</p>
<h2>빈 절</h2><!-- 여기에 쓴다 -->
<h4>h4는 섹션이 아님</h4>
<h2>끝</h2><p>마지막 &amp; 끝</p></main><script>var h = '<h2>가짜</h2>';</script></body></html>`;
  const s = parseSections(html, 'html');
  assert.deepEqual(
    s.map((x) => [x.level, x.title]),
    [
      [1, '문서'],
      [2, '배경 설명'],
      [3, '세부'],
      [2, '빈 절'],
      [2, '끝'],
    ],
  );
  const by = Object.fromEntries(s.map((x) => [x.title, x]));
  assert.match(by['배경 설명'].text, /본문 하나/);
  assert.match(by['배경 설명'].text, /세부 본문/, '하위 섹션은 상위 섹션 본문에 포함');
  assert.doesNotMatch(by['배경 설명'].text, /안내/, '주석은 본문이 아님');
  assert.doesNotMatch(by['빈 절'].text, /여기에/);
  assert.match(by['빈 절'].text, /h4는 섹션이 아님/, 'h4는 본문');
  assert.equal(by['끝'].text.trim(), '마지막 & 끝');
  const md = parseSections('# 제목\n본문\n```\n# 코드 안 제목\n```\n## 둘\n<!-- 안내 -->\n', 'md');
  assert.deepEqual(md.map((x) => x.title), ['제목', '둘']);
  assert.equal(md[1].text.trim(), '');
});

test('M4-3 단위: 참조 — 백틱·<code>로 감싼 저장소 경로와 요구 ID', () => {
  const md = docRefs('`src/a.js:12` 와 `test/a.test.js` 그리고 `add.js`. `node --test`, `v1.x`, `https://x.y/a.js`, `/usr/bin/env`\nREQ-1, REQ-12(REQ-120)\n```\n`src/in-fence.js`\n```\n<!-- `src/comment.js` REQ-9 -->', 'md');
  assert.deepEqual(md.paths, ['src/a.js', 'test/a.test.js', 'add.js']);
  assert.match(md.text, /REQ-120/);
  assert.doesNotMatch(md.text, /REQ-9/, '주석 안 요구 ID는 보지 않음');
  const html = docRefs('<p><code>src/b.js</code> <span class="mono">lib/c.ts</span></p><div class="code"><div class="code-head">src/d.js (발췌)</div><pre><code>const x = 1;\nfoo();</code></pre></div><!-- <code>src/hidden.js</code> -->', 'html');
  assert.deepEqual(html.paths, ['src/b.js', 'lib/c.ts', 'src/d.js']);
  assert.deepEqual(docRefs('`../outside.js`', 'md').outside, ['../outside.js']);
});

test('M4-3 단위: 검사 실패와 사유 — 파일 없음 / 제목만 / 없는 코드·테스트 경로 / 승인본에 없는 요구 / 승인 요구 누락', () => {
  const set = resolveDocSet(loadDocSet(templatesDir, 'aspice-sads-suds'), ASPICE_OUT, GLOBS);
  const sadsTpl = fs.readFileSync(path.join(templatesDir, 'aspice-sads-suds', 'SADS.md'), 'utf8');
  const sudsTpl = fs.readFileSync(path.join(templatesDir, 'aspice-sads-suds', 'SUDS.md'), 'utf8');
  const existing = new Set(['add.js', 'test/add.test.js', SADS, SUDS]);
  const run = (sads, suds, approved = ['REQ-1']) =>
    checkDocs({
      files: set.files.map((f) => ({ ...f, content: f.id === 'sads' ? sads : suds })),
      approvedIds: approved,
      knownIds: ['REQ-1', 'REQ-2'],
      isFile: (p) => existing.has(p),
      testGlobs: DEFAULT_TEST_GLOBS,
    });
  const good = run(fillMd(sadsTpl, SADS_OK()), fillMd(sudsTpl, SUDS_OK()));
  assert.equal(good.ok, true, JSON.stringify(good.problems));
  assert.deepEqual(good.files[1].refs, { req: ['REQ-1'], code: ['add.js'], test: ['test/add.test.js'] });

  const why = (r) => r.problems.map((p) => `${p.file}: ${p.text}`).join('\n');
  // 복수 파일 중 하나 없음
  const missing = run(fillMd(sadsTpl, SADS_OK()), null);
  assert.equal(missing.ok, false);
  assert.match(why(missing), new RegExp(`${SUDS}: 파일이 없음`));
  // 제목만 남은 섹션 (양식 그대로)
  const bare = run(fillMd(sadsTpl, SADS_OK()), sudsTpl);
  assert.match(why(bare), /SUDS\.md: 섹션 "3\. 유닛 상세 설계" 본문 없음 \(제목만 있음\)/);
  // 본문이 너무 짧음
  const short = run(fillMd(sadsTpl, { ...SADS_OK(), '3. 동적 동작': '짧음' }), fillMd(sudsTpl, SUDS_OK()));
  assert.match(why(short), /SADS\.md: 섹션 "3\. 동적 동작" 본문이 너무 짧음 \(2자 < \d+자\)/);
  // 제목 누락
  const noHead = run(fillMd(sadsTpl, SADS_OK()).replace('## 4. 인터페이스', '## 인터페이스'), fillMd(sudsTpl, SUDS_OK()));
  assert.match(why(noHead), /SADS\.md: 필수 섹션 누락 \(템플릿 제목 누락\): 4\. 인터페이스/);
  // 존재하지 않는 코드 경로
  const badCode = run(fillMd(sadsTpl, SADS_OK({ code: 'src/nope.js' })), fillMd(sudsTpl, SUDS_OK()));
  assert.match(why(badCode), /SADS\.md: 존재하지 않는 코드 경로 참조: src\/nope\.js/);
  // 존재하지 않는 테스트 경로
  const badTest = run(fillMd(sadsTpl, SADS_OK()), fillMd(sudsTpl, SUDS_OK({ test: 'test/nope.test.js' })));
  assert.match(why(badTest), /SUDS\.md: 존재하지 않는 테스트 경로 참조: test\/nope\.test\.js/);
  // 승인본에 없는 요구 ID (삭제된 요구·만든 ID)
  const foreign = run(fillMd(sadsTpl, SADS_OK({ req: 'REQ-1, REQ-2, REQ-7' })), fillMd(sudsTpl, SUDS_OK()));
  assert.match(why(foreign), /SADS\.md: 승인본에 없는 요구 ID: REQ-2, REQ-7/);
  // 승인 요구 누락
  const lack = run(fillMd(sadsTpl, SADS_OK()), fillMd(sudsTpl, SUDS_OK()), ['REQ-1', 'REQ-3']);
  assert.match(why(lack), /SADS\.md: 승인 요구 누락: REQ-3/);
  assert.match(why(lack), /SUDS\.md: 승인 요구 누락: REQ-3/);
  // 필수 참조 종류 없음 (테스트 경로가 하나도 없음)
  const noTest = run(fillMd(sadsTpl, SADS_OK()), fillMd(sudsTpl, { ...SUDS_OK(), '4. 유닛 검증': TEXT, '5. 요구 추적': '| 요구 ID | 유닛 |\n|---|---|\n| REQ-1 | `add.js` |' }));
  assert.match(why(noTest), /SUDS\.md: 필수 참조 없음: 테스트 경로/);
  // 저장소 밖 경로
  const out = run(fillMd(sadsTpl, { ...SADS_OK(), '4. 인터페이스': `\`../etc/x.js\` ${TEXT}` }), fillMd(sudsTpl, SUDS_OK()));
  assert.match(why(out), /SADS\.md: 저장소 밖 경로 참조: \.\.\/etc\/x\.js/);
});

// ───────────── 가짜 에이전트 시연: 정상 산출 (완료 조건 2) ─────────────

test('M4-2 시연: html-tech-doc(단일 HTML) — 하네스가 양식을 놓고, 채운 문서가 섹션·요구·코드·테스트 참조 검사를 통과한다', async () => {
  const { runner, t, ws, agent, store } = setup({ docs: [htmlDocs()] }, { docTemplate: 'html-tech-doc', docOutput: HTML_OUT });
  assert.deepEqual(t.docSet.files.map((f) => f.path), [HTML_OUT], '작업을 만들 때 산출 경로를 정해 둔다');
  assert.ok(store.approvals(t.id).some((r) => r.action === 'doc-scope' && r.paths.includes(HTML_OUT)), '산출 경로 승인 기록');
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  const doc = read(ws, HTML_OUT);
  assert.equal(read(ws, HTML_OUT).includes('<h2>배경</h2>'), true);
  assert.match(doc, /<nav class="toc"/, 'html-doc dev.html 구조(목차·스타일)를 그대로 쓴다');
  assert.match(doc, /--fg: #1d1d1f/);
  const ok = docEvents(t, 'ok').at(-1);
  assert.match(ok.summary, /문서 검사 통과/);
  assert.match(ok.detail, /docs\/design\/add\.html/);
  assert.equal(t.docCheck.ok, true);
  assert.deepEqual(t.docCheck.files[0].refs, { req: ['REQ-1'], code: ['add.js'], test: ['test/add.test.js'] });
  const call = agent.calls.find((c) => c.stage === 'docs');
  assert.match(call.prompt, /docs\/design\/add\.html/);
  assert.match(call.prompt, /필수 섹션/);
  assert.match(call.prompt, /REQ-1: add\(a,b\)/);
  assert.ok(call.schema.properties.mismatches, '요구·구현 불일치 보고 칸');
  // 문서 검증본: 산출 문서만
  const cp = t.checkpoints.at(-1);
  assert.equal(cp.item, 'docs');
  assert.deepEqual(cp.files.map((f) => f.path), [HTML_OUT]);
});

test('M4-2·3 시연: aspice-sads-suds(두 파일) — 하나가 없으면 실패와 사유, 다시 쓴 두 파일은 통과', async () => {
  const { runner, t, ws } = setup(
    {
      docs: [
        (call) => {
          aspiceDocs({}, null)(call);
          fs.rmSync(path.join(call.cwd, SUDS));
          return { summary: 'SADS만', mismatches: [] };
        },
        aspiceDocs(),
      ],
    },
    { docTemplate: 'aspice-sads-suds', docOutput: ASPICE_OUT },
  );
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  const fail = docEvents(t, 'fail');
  assert.equal(fail.length, 1);
  assert.match(fail[0].summary, /문서 검사 실패 \(1\/3\)/);
  assert.match(fail[0].detail, new RegExp(`${SUDS}: 파일이 없음`));
  assert.deepEqual(t.docCheck.files.map((f) => [f.path, f.ok]), [
    [SADS, true],
    [SUDS, true],
  ]);
  assert.deepEqual(t.checkpoints.at(-1).files.map((f) => f.path).sort(), [SADS, SUDS]);
  assert.match(read(ws, SUDS), /## 4\. 유닛 검증\n`test\/add\.test\.js`/);
});

// ───────────── 검사 실패 (완료 조건 3) ─────────────

test('M4-3: 제목만 / 없는 코드 경로 / 승인본에 없는 요구 → 3회 실패로 막힘, 재개 뒤 승인 요구 누락·없는 테스트 경로도 실패, 고친 문서는 통과', async () => {
  const { runner, t } = setup(
    {
      docs: [
        aspiceDocs({}, false), // SUDS는 양식 그대로 (제목만)
        aspiceDocs({ code: 'src/nope.js' }, {}),
        aspiceDocs({ req: 'REQ-1, REQ-7' }, {}),
        aspiceDocs({ req: '없음' }, { test: 'test/nope.test.js' }),
        aspiceDocs(),
      ],
    },
    { docTemplate: 'aspice-sads-suds', docOutput: ASPICE_OUT },
  );
  await toEnd(runner, t);
  assert.equal(t.phase, 'blocked', dump(t));
  assert.match(t.blockReason, /문서 검사 3회 실패/);
  const reasons = docEvents(t, 'fail').map((e) => e.detail);
  assert.match(reasons[0], /SUDS\.md: 섹션 "1\. 개요" 본문 없음 \(제목만 있음\)/);
  assert.match(reasons[1], /SADS\.md: 존재하지 않는 코드 경로 참조: src\/nope\.js/);
  assert.match(reasons[2], /SADS\.md: 승인본에 없는 요구 ID: REQ-7/);
  runner.act(t.id, 'resume');
  await runner.kick(t.id);
  assert.equal(t.phase, 'accept_review', dump(t));
  const after = docEvents(t, 'fail').map((e) => e.detail);
  assert.match(after[3], /SADS\.md: 승인 요구 누락: REQ-1/);
  assert.match(after[3], /SUDS\.md: 존재하지 않는 테스트 경로 참조: test\/nope\.test\.js/);
  assert.equal(t.docCheck.ok, true);
});

// ───────────── 쓰기 범위 (완료 조건 4) ─────────────

test('M4-4: 문서 단계가 산출 경로 밖을 고치면 되돌리고 실패, 저장소에는 산출 문서만 남고 계획 이력·진척은 앱에 남는다', async () => {
  const { runner, t, ws, repo, store } = setup(
    {
      docs: [
        (call) => {
          htmlDocs()(call);
          write(call.cwd, 'add.js', '// 문서 단계가 코드를 고침\n');
          write(call.cwd, 'NOTES.md', '계획 메모\n');
          write(call.cwd, 'docs/design/other.html', '<h1>x</h1>');
          return { summary: '문서와 메모', mismatches: [] };
        },
        htmlDocs(),
      ],
    },
    { docTemplate: 'html-tech-doc', docOutput: HTML_OUT },
  );
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  const fail = docEvents(t, 'fail');
  assert.equal(fail.length, 1, '산출 경로 밖 변경은 문서가 맞아도 실패');
  assert.match(fail[0].detail, /산출 경로 밖 변경을 되돌림: (?=.*add\.js)(?=.*NOTES\.md)(?=.*docs\/design\/other\.html)/);
  assert.ok(t.violations.some((v) => v.stage === 'docs' && v.list.some((x) => x.kind === 'out-of-scope' && x.file === 'add.js')), 'M1a 변경 검사 기록');
  assert.equal(read(ws, 'add.js'), ADD, '되돌림');
  assert.ok(!fs.existsSync(path.join(ws, 'NOTES.md')));
  assert.ok(!fs.existsSync(path.join(ws, 'docs/design/other.html')));
  // 저장소(격리 공간 → 가져오기 대상)에는 코드 변경과 산출 문서만. 계획·진척 파일은 없다
  const all = git.changes(ws, t.workspace.startTree, t.checkpoints.at(-1).tree).map((c) => c.path).sort();
  assert.deepEqual(all, ['add.js', HTML_OUT]);
  assert.deepEqual(t.checkpoints.at(-1).files.map((f) => f.path), [HTML_OUT]);
  runner.act(t.id, 'accept');
  runner.act(t.id, 'import', { checkpoint: 'last' });
  const status = execSync('git status --porcelain -uall', { cwd: repo, encoding: 'utf8' }).trim().split('\n').map((l) => l.slice(3)).sort();
  assert.deepEqual(status, ['add.js', HTML_OUT], '원본에는 가져온 코드와 산출 문서만');
  const saved = store.get(t.id);
  assert.equal(saved.plan.version, 1);
  assert.ok(saved.plan.history?.length || saved.items.length, '계획은 앱 data에');
  assert.ok(fs.existsSync(path.join(store.dir, 'tasks')), '진척은 앱 data/tasks에');
});

// ───────────── 양식 없음 (완료 조건 5) ─────────────

test('M4-5: 양식을 고르지 않은 작업은 문서 단계 없이 끝나고 산출 문서가 없다', async () => {
  const { runner, t, ws, agent } = setup({});
  assert.equal(t.docSet, null);
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.ok(!agent.calls.some((c) => c.stage === 'docs'), '문서 호출 없음');
  assert.ok(!t.events.some((e) => e.stage === 'docs'), '문서 단계 없음');
  assert.ok(!t.checkpoints.some((c) => c.item === 'docs'));
  assert.ok(!fs.existsSync(path.join(ws, 'docs')), '산출 문서 없음');
  assert.deepEqual(git.changes(ws, t.workspace.startTree, t.checkpoints.at(-1).tree).map((c) => c.path), ['add.js']);
});

// ───────────── 요구 불일치 (완료 조건 6) ─────────────

const LINT = "const fs = require('node:fs');\nlet bad = 0;\nfor (const f of fs.readdirSync('.').filter((f) => f.endsWith('.js'))) if (fs.readFileSync(f, 'utf8').includes('var ')) bad++;\nprocess.exit(bad ? 1 : 0);\n";
const NODE_FILES = { 'lint.cjs': LINT, 'README.md': 'x\n', 'test/add.test.js': ADD_TEST };
const NODE = { profile: 'node', testAll: 'node --test', lint: 'node lint.cjs', testDir: 'test/', acceptMode: 'exceptions', docTemplate: 'html-tech-doc', docOutput: HTML_OUT };
const nodeItem = item({ kind: 'feature', verify: '', testCases: [{ file: 'test/add.test.js', name: 'add' }] });

test('M4-6: 문서 단계가 "요구와 구현이 다름"을 보고하면 예외만 확인 설정이어도 완료를 보류하고 사용자 판단을 기다린다', async () => {
  const store = new Store(tmp('todo-m4-data-'));
  // 대조: 불일치 보고 없음 → 예외 없음 → 자동 완료
  const a = setup({ plan: [plan([nodeItem])], docs: [htmlDocs()] }, NODE, { files: NODE_FILES, extra: { approveProfile: true }, store });
  await toEnd(a.runner, a.t);
  assert.equal(a.t.phase, 'done', dump(a.t));
  assert.equal(a.t.acceptance.decision, 'auto');
  // 불일치 보고 → 수락 보류 예외 (M3 경로)
  const mismatch = { req: 'REQ-1', detail: '요구는 음수 입력을 거절하라고 하지만 구현은 그대로 더한다' };
  const b = setup(
    {
      plan: [plan([nodeItem])],
      docs: [
        (call) => {
          htmlDocs()(call);
          return { summary: '문서', mismatches: [mismatch] };
        },
      ],
    },
    NODE,
    { files: NODE_FILES, extra: { approveProfile: true }, store },
  );
  await toEnd(b.runner, b.t);
  assert.equal(b.t.phase, 'accept_review', dump(b.t));
  assert.equal(b.t.acceptance, undefined);
  assert.deepEqual(b.t.acceptCheck.exceptions.map((e) => e.kind), ['doc-mismatch']);
  assert.match(b.t.acceptCheck.exceptions[0].text, /REQ-1: 요구는 음수 입력을 거절/);
  assert.ok(b.t.events.some((e) => e.stage === 'docs' && e.status === 'warn' && /요구·구현 불일치 1건/.test(e.summary)));
  assert.deepEqual(acceptExceptions(b.t).map((e) => e.kind), ['doc-mismatch']);
  // 사용자 판단: 수락하면 끝난다 (예외가 판정 기록에 남는다)
  b.runner.act(b.t.id, 'accept', { text: '확인함' });
  assert.equal(b.t.phase, 'done');
  assert.deepEqual(b.t.acceptance.exceptions.map((e) => e.kind), ['doc-mismatch']);
});

// ───────────── 생성 검사·예전 템플릿·화면 목록 ─────────────

test('M4-1: 작업 생성 — 양식과 산출 경로를 검사하고, 예전 단일 .md 템플릿은 1파일 세트로 쓴다', async () => {
  const repo = makeRepo(FILES);
  const runner = new Runner({ store: new Store(tmp('todo-m4-data-')), agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  assert.throws(() => runner.create({ repo, request: 'x', config: { docTemplate: 'html-tech-doc', docOutput: '' } }), /문서 경로/);
  assert.throws(() => runner.create({ repo, request: 'x', config: { docTemplate: 'html-tech-doc', docOutput: 'docs/a.md' } }), /\.html/);
  assert.throws(() => runner.create({ repo, request: 'x', config: { docTemplate: 'tech-note.md', docOutput: '.github/workflows/a.md' } }), /보호/);
  assert.throws(() => runner.create({ repo, request: 'x', config: { docTemplate: '../etc', docOutput: 'a.md' } }), /양식 이름/);
  const t = runner.create({ repo, request: 'x', config: { docTemplate: 'tech-note.md', docOutput: 'docs/add.md' } });
  assert.equal(t.docSet.legacy, true);
  assert.deepEqual(t.docSet.files.map((f) => f.path), ['docs/add.md']);
});

test('M4: 예전 작업(양식 스냅샷 없음)도 문서 단계에서 설정으로 세트를 만들어 검사한다', async () => {
  const { runner, t } = setup({ docs: [htmlDocs()] }, { docTemplate: 'html-tech-doc', docOutput: HTML_OUT });
  delete t.docSet;
  runner.save(t);
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(t.docCheck.ok, true);
});

test('M4: GET /api/templates — 세트(제목·산출 파일·경로 예시)와 예전 템플릿을 고를 수 있게 보인다', async () => {
  const store = new Store(tmp('todo-m4-data-'));
  const runner = new Runner({ store, agent: new FakeAgent({}), templatesDir, sandbox: TEST_SANDBOX });
  const server = createServer({ store, runner, uiDir: path.join(root, 'ui'), templatesDir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const body = await new Promise((resolve, reject) =>
      http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/templates' }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve(JSON.parse(b)));
      }).on('error', reject),
    );
    const aspice = body.find((s) => s.name === 'aspice-sads-suds');
    assert.match(aspice.title, /SADS/);
    assert.deepEqual(aspice.files.map((f) => f.path), ['{out}/SADS.md', '{out}/SUDS.md']);
    assert.ok(aspice.out.example);
    assert.ok(body.some((s) => s.name === 'tech-note.md' && s.legacy));
  } finally {
    server.close();
  }
});

// ───────────── 수정 1차 (중재 1차 차단 4건) ─────────────

const aspiceFiles = () => resolveDocSet(loadDocSet(templatesDir, 'aspice-sads-suds'), ASPICE_OUT, GLOBS).files;
const aspiceTpl = (f) => fs.readFileSync(path.join(templatesDir, 'aspice-sads-suds', f), 'utf8');
const runAspice = (sads, suds, { existing = ['add.js', 'test/add.test.js'], testPaths = [], approved = ['REQ-1'] } = {}) =>
  checkDocs({
    files: aspiceFiles().map((f) => ({ ...f, content: f.id === 'sads' ? sads : suds })),
    approvedIds: approved,
    knownIds: approved,
    isFile: (p) => existing.includes(p),
    testGlobs: DEFAULT_TEST_GLOBS,
    testPaths,
  });
const why1 = (r) => r.problems.map((p) => `${p.file}: ${p.text}`).join('\n');

test('수정1-1 단위: 승인 계획의 테스트 파일(testFiles·testCases)은 테스트 glob 밖이어도 테스트 경로로 센다', () => {
  const sads = fillMd(aspiceTpl('SADS.md'), SADS_OK());
  const suds = fillMd(aspiceTpl('SUDS.md'), SUDS_OK({ test: 'qa/add-cases.mjs' }));
  const existing = ['add.js', 'qa/add-cases.mjs'];
  const without = runAspice(sads, suds, { existing });
  assert.equal(without.ok, false, '승인 정보 없이는 코드로 분류 (재현)');
  assert.match(why1(without), /SUDS\.md: 필수 참조 없음: 테스트 경로/);
  const withPlan = runAspice(sads, suds, { existing, testPaths: ['qa/add-cases.mjs'] });
  assert.equal(withPlan.ok, true, why1(withPlan));
  assert.deepEqual(withPlan.files[1].refs.test, ['qa/add-cases.mjs']);
  assert.deepEqual(withPlan.files[1].refs.code, ['add.js']);
  // 승인 테스트 경로여도 파일이 없으면 테스트 경로 실패
  const gone = runAspice(sads, suds, { existing: ['add.js'], testPaths: ['qa/add-cases.mjs'] });
  assert.match(why1(gone), /SUDS\.md: 존재하지 않는 테스트 경로 참조: qa\/add-cases\.mjs/);
});

test('수정1-1: 승인된 테스트가 qa/add-cases.mjs 하나뿐인 작업 — 문서의 유일한 테스트 참조로 검사를 통과한다', async () => {
  const QA = "import assert from 'node:assert/strict';\nimport { add } from '../add.js';\nassert.equal(add(2, 3), 5);\n";
  const qaItem = item({ kind: 'feature', verify: 'node qa/add-cases.mjs', testFiles: ['qa/add-cases.mjs'] });
  const { runner, t } = setup(
    {
      plan: [plan([qaItem])],
      implement: [
        impl((d) => {
          write(d, 'add.js', ADD);
          write(d, 'qa/add-cases.mjs', QA);
        }),
      ],
      docs: [htmlDocs({ test: 'qa/add-cases.mjs' })],
    },
    { docTemplate: 'html-tech-doc', docOutput: HTML_OUT },
    { files: { 'README.md': 'x\n', 'package.json': '{"type":"module"}\n' } },
  );
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.deepEqual(t.docCheck.files[0].refs.test, ['qa/add-cases.mjs']);
});

test('수정1-2 단위: 코드 표시 속 한글 경로도 파일 검사에 들어간다 (있으면 통과, 없으면 따로 실패)', () => {
  const existing = ['src/덧셈.js', 'test/덧셈.test.js'];
  const sads = fillMd(aspiceTpl('SADS.md'), SADS_OK({ code: 'src/덧셈.js' }));
  const suds = fillMd(aspiceTpl('SUDS.md'), SUDS_OK({ code: 'src/덧셈.js', test: 'test/덧셈.test.js' }));
  const ok = runAspice(sads, suds, { existing });
  assert.equal(ok.ok, true, why1(ok));
  assert.deepEqual(ok.files[1].refs, { req: ['REQ-1'], code: ['src/덧셈.js'], test: ['test/덧셈.test.js'] });
  const bad = runAspice(fillMd(aspiceTpl('SADS.md'), { ...SADS_OK({ code: 'src/덧셈.js' }), '4. 인터페이스': `\`src/없는파일.js\` ${TEXT}` }), suds, { existing });
  assert.equal(bad.ok, false, '없는 한글 경로가 빠지면 안 됨 (재현)');
  assert.match(why1(bad), /SADS\.md: 존재하지 않는 코드 경로 참조: src\/없는파일\.js/);
  const badTest = runAspice(sads, fillMd(aspiceTpl('SUDS.md'), SUDS_OK({ code: 'src/덧셈.js', test: 'test/없는시험.test.js' })), { existing });
  assert.match(why1(badTest), /SUDS\.md: 존재하지 않는 테스트 경로 참조: test\/없는시험\.test\.js/);
  assert.deepEqual(docRefs('`src/한글 이름.js` `문서.md`', 'md').paths, ['문서.md'], '공백 있는 표시는 경로가 아님');
});

test('수정1-3 단위: 승인 ID는 독립 토큰으로만 센다 — REQ-1a는 REQ-1이 아니다', () => {
  const sads = (req) => fillMd(aspiceTpl('SADS.md'), SADS_OK({ req }));
  const suds = fillMd(aspiceTpl('SUDS.md'), SUDS_OK());
  const partial = runAspice(sads('REQ-1a'), suds);
  assert.equal(partial.ok, false, 'REQ-1a만 있으면 REQ-1 누락 (재현)');
  assert.match(why1(partial), /SADS\.md: 승인 요구 누락: REQ-1/);
  assert.deepEqual(partial.files[0].refs.req, []);
  for (const ok of ['REQ-1', 'REQ-1을', '(REQ-1)', 'REQ-1.', 'REQ-1,REQ-1']) {
    const r = runAspice(sads(ok), suds);
    assert.equal(r.ok, true, `${ok}: ${why1(r)}`);
    assert.deepEqual(r.files[0].refs.req, ['REQ-1'], ok);
  }
});

test('수정1-4 단위: 빈 마크다운 코드 블록(펜스 두 줄)은 본문이 아니고, 내용 있는 코드 블록은 본문이다', () => {
  const set = resolveDocSet(loadDocSet(templatesDir, 'tech-note.md'), 'docs/add.md', GLOBS);
  const titles = set.files[0].sections.map((s) => s.title);
  const doc = (body) => titles.map((h, i) => `${i ? '##' : '#'} ${h}\n${body}\n`).join('\n');
  const run = (content) => checkDocs({ files: [{ ...set.files[0], content }], approvedIds: ['REQ-1'], isFile: () => true, testGlobs: DEFAULT_TEST_GLOBS });
  const empty = run(doc('```\n```'));
  assert.equal(empty.ok, false, '빈 펜스만 있는 섹션 (재현)');
  assert.match(why1(empty), /docs\/add\.md: 섹션 "배경" 본문 없음 \(제목만 있음\)/);
  assert.equal(run(doc('~~~js\n~~~')).ok, false, '정보 문자열이 붙은 빈 펜스');
  const code = run(doc('```js\nconst x = 1;\n```'));
  assert.equal(code.ok, true, why1(code));
  assert.equal(parseSections('## 가\n```\n```\n', 'md')[0].text.replace(/\s+/g, ''), '');
  assert.equal(parseSections('## 가\n```js\nx\n```\n', 'md')[0].text.replace(/\s+/g, ''), 'x');
});

// ───────────── 수정 2차 (중재 2차: 펜스 회귀) ─────────────

// 바깥 ~~~ 펜스 안에 백틱 JSON 예제를 둔 정상 SADS 인터페이스 절: 안쪽 ``` 줄은 예제 본문 (공백 제외 23자, 바깥 펜스 두 줄 제외)
const NESTED = '~~~markdown\n```json\n{"add":[2,3]}\n```\n~~~';
const nonWs = (s) => s.replace(/\s+/g, '').length;

test('수정2 시연: 바깥 펜스 안의 코드 예제가 있는 정상 SADS — 가짜 에이전트 산출물이 검사를 통과한다', async () => {
  const sads = () => fillMd(tplOf('aspice-sads-suds', 'SADS.md'), { ...SADS_OK(), '4. 인터페이스': NESTED });
  const { runner, t, ws } = setup(
    {
      docs: [
        (call) => {
          write(call.cwd, SADS, sads());
          write(call.cwd, SUDS, fillMd(tplOf('aspice-sads-suds', 'SUDS.md'), SUDS_OK()));
          return { summary: 'SADS·SUDS', mismatches: [] };
        },
      ],
    },
    { docTemplate: 'aspice-sads-suds', docOutput: ASPICE_OUT },
  );
  await toEnd(runner, t);
  assert.equal(t.phase, 'accept_review', dump(t));
  assert.equal(docEvents(t, 'fail').length, 0, '정상 예제를 거절하면 안 됨');
  const sec = t.docCheck.files[0].sections.find((s) => s.title === '4. 인터페이스');
  assert.equal(sec.ok, true);
  assert.equal(sec.chars, 23, '안쪽 ```json·``` 줄과 예제 본문은 남고 바깥 ~~~ 두 줄만 빠짐');
  assert.match(read(ws, SADS), /```json\n\{"add":\[2,3\]\}\n```/);
});

test('수정2 단위: 바깥 펜스의 문자·길이를 기억해 그 여닫는 줄만 뺀다 — 안쪽 다른 문자·짧은 펜스 줄은 본문, 빈 펜스는 여전히 거절', () => {
  const body = (md) => nonWs(parseSections(`## 가\n${md}\n## 나\n끝\n`, 'md')[0].text);
  assert.equal(body(NESTED), nonWs('```json{"add":[2,3]}```'), '다른 문자(백틱) 안쪽 펜스는 본문');
  assert.equal(body('````\n```\nx\n```\n````'), nonWs('```x```'), '더 짧은 같은 문자 펜스는 본문');
  assert.equal(body('```\nx\n````'), 1, '더 긴 같은 문자 줄은 닫는 줄');
  const open = parseSections('## 가\n```js\nx\n``` 꼬리\n## 나\n', 'md');
  assert.deepEqual(open.map((x) => x.title), ['가'], '뒤에 글이 붙은 줄은 닫는 줄이 아님 (닫히지 않은 블록이 끝까지 이어짐)');
  assert.match(open[0].text, /``` 꼬리/);
  // 빈 펜스 거절 유지
  assert.equal(body('```\n```'), 0);
  assert.equal(body('~~~js\n~~~'), 0);
  assert.equal(body('~~~~\n~~~~'), 0);
  // 펜스 안의 # 줄은 제목이 아님 (바깥 펜스가 안쪽 펜스 줄로 닫히지 않음)
  const s = parseSections('## 가\n~~~\n```\n# 코드 안\n```\n~~~\n## 나\n끝\n', 'md');
  assert.deepEqual(s.map((x) => x.title), ['가', '나']);
});
