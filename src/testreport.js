// 테스트 실행 결과를 기계가 읽는 보고로 판정한다 (설정 testReport: 'node').
// 종료 코드 0만으로 통과시키지 않는다: 테스트 도중 process.exit(0)으로 빠져나가면 node --test는 exit 0으로 끝나고
// 그 파일을 케이스 없이 "파일 하나짜리 통과"로 보고한다 (Node 25.6.1에서 확인). 그런 결과는 케이스로 세지 않는다.
//
// 보고 형식: junit. 케이스마다 file 속성(절대 경로)이 있어 항목의 테스트 파일이 실제로 실행됐는지 알 수 있다.
// (tap은 통과한 케이스에 파일 위치가 없다.) 사람이 읽는 spec 출력은 그대로 stdout으로 보낸다.
import fs from 'node:fs';
import path from 'node:path';

const PREFIX = /^\s*node\s+--test(?=\s|$)/;

/** 앱이 보고 형식을 붙일 수 있는 명령인가: `node --test`로 시작해야 한다. */
export function isNodeTest(cmd) {
  return PREFIX.test(String(cmd || ''));
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** `node --test ...` 에 spec(stdout) + junit(작업 공간 밖 파일) 보고를 붙인다. */
export function withNodeReport(cmd, file) {
  if (!isNodeTest(cmd)) throw new Error(`보고를 붙일 수 없는 명령 (node --test로 시작해야 함): ${cmd}`);
  const flags = `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${shq(file)}`;
  return String(cmd).replace(PREFIX, `node --test ${flags}`);
}

const unescape = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) ? String.fromCodePoint(n) : m;
  });

function attrs(s) {
  const out = {};
  for (const [, k, v] of s.matchAll(/([\w:-]+)="([^"]*)"/g)) out[k] = unescape(v);
  return out;
}

/**
 * 저장소 상대 경로 표기를 하나로 맞춘다: `./`, 경로 중간의 `.`, 겹친 `/`를 지운다 (`./test/a.js` → `test/a.js`).
 * `..`가 있거나 절대 경로면(계획 검사가 거절하는 값) 바꾸지 않는다: 정규화로 저장소 밖 경로가 안쪽처럼 보이지 않게.
 * testFiles를 비교하는 곳(완료 확인·변경 검사 허용·실행 보고 판정)에서 쓴다 — 예전에 저장된 계획 값에도 적용된다.
 */
export function repoPath(p) {
  const s = String(p ?? '');
  const parts = s.split('/');
  if (parts.includes('..') || s.startsWith('/')) return s;
  return parts.filter((x) => x && x !== '.').join('/');
}

/** p가 root 밖인가. `..` 경로 요소만 밖으로 본다 (`..valid.test.mjs` 같은 파일명은 안). root 자신은 안. */
export function outside(root, p) {
  const r = path.relative(root, p);
  return path.isAbsolute(r) || r === '..' || r.startsWith(`..${path.sep}`);
}

/** 저장소 기준 상대 경로 (저장소 밖이면 그대로). 심볼릭 링크로 다르게 보이는 경로(/tmp ↔ /private/tmp)도 맞춘다. */
function relTo(repo, file) {
  if (!file) return '';
  const roots = [repo];
  try {
    roots.push(fs.realpathSync(repo));
  } catch {}
  for (const root of roots) {
    if (outside(root, file)) continue;
    const r = path.relative(root, file);
    if (r) return r.split(path.sep).join('/');
  }
  return file;
}

/** 요소별로 허용하는 부모. 여기 없는 요소(properties, system-out 등)는 루트 안 어디든 되지만 케이스로 읽지 않는다. */
const PARENTS = {
  testsuite: ['testsuites', 'testsuite'],
  testcase: ['testsuites', 'testsuite'],
  skipped: ['testcase'],
  failure: ['testcase'],
  error: ['testcase'],
};

/**
 * node --test 의 junit 보고를 케이스 목록으로 읽는다. 태그 전체를 짝 맞춰 읽고, 구조가 깨졌으면 null (해석 불가 = 실패):
 * 루트(testsuites)가 하나가 아니거나 닫히지 않음, 짝이 안 맞는 닫기(상태 태그 포함), 허용하지 않는 부모 아래의 스위트·케이스·상태 태그,
 * 닫히지 않은 주석, 태그로 읽을 수 없는 `<`, 루트 밖의 글자. 주석·XML 선언은 구조가 아니라 지운다 (주석 안 태그는 케이스가 아님).
 * case: { id, file(저장소 기준), suites, name, status: pass|fail|skip|todo, fileLevel }
 * fileLevel: 케이스 보고 없이 파일 전체가 하나의 결과로 보고된 것 (조기 종료, 로드 오류, node:test를 쓰지 않는 스크립트)
 */
export function parseJUnit(xml, repo) {
  if (typeof xml !== 'string') return null;
  let body = xml.replace(/^﻿?\s*<\?xml\s[^>]*\?>/, '');
  body = body.replace(/<!--[\s\S]*?-->/g, '');
  if (body.includes('<!') || body.includes('<?')) return null; // 닫히지 않은 주석, CDATA·DOCTYPE·처리 지시 (node는 쓰지 않음)
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>/y;
  const stack = []; // [{ name, suite?, c? }]
  const cases = [];
  let closed = false;
  const add = (c) => {
    const file = relTo(repo, c.file);
    const name = c.name;
    const norm = path.normalize(name).split(path.sep).join('/');
    const fileLevel =
      c.suites.length === 0 && Boolean(file) && (name === file || norm === file || (path.isAbsolute(name) && relTo(repo, name) === file));
    cases.push({ id: [file || '(파일 없음)', ...c.suites, name].join(' › '), file, suites: c.suites, name, status: c.status, fileLevel });
  };
  let i = 0;
  for (;;) {
    const lt = body.indexOf('<', i);
    const text = body.slice(i, lt < 0 ? body.length : lt);
    if (!stack.length && text.trim()) return null; // 루트 밖의 글자
    if (lt < 0) break;
    tag.lastIndex = lt;
    const m = tag.exec(body);
    if (!m) return null; // 태그로 읽을 수 없는 `<`
    i = tag.lastIndex;
    const [, close, name, rest, self] = m;
    if (close) {
      if (self || rest) return null;
      const top = stack.pop();
      if (!top || top.name !== name) return null; // 짝 없는 닫기·엇갈린 중첩
      if (top.c) add(top.c);
      if (!stack.length) closed = true;
      continue;
    }
    if (closed) return null; // 루트를 닫은 뒤의 요소
    const parent = stack.at(-1);
    if (!parent) {
      if (name !== 'testsuites' || self) return null;
    } else if (name === 'testsuites' || (PARENTS[name] && !PARENTS[name].includes(parent.name))) return null;
    const a = attrs(rest);
    const node = { name };
    if (name === 'testsuite') node.suite = a.name || '';
    if (name === 'testcase') {
      const suites = stack.filter((s) => s.name === 'testsuite').map((s) => s.suite);
      node.c = { name: a.name || '', file: a.file || '', suites, status: 'pass' };
    }
    if (name === 'skipped') parent.c.status = a.type === 'todo' ? 'todo' : 'skip';
    else if ((name === 'failure' || name === 'error') && parent.c.status === 'pass') parent.c.status = 'fail'; // skip·todo는 실패로 보지 않는다 (node도 그렇게 센다)
    if (self) {
      if (node.c) add(node.c);
    } else stack.push(node);
  }
  if (!closed || stack.length) return null;
  return { cases };
}

/** 보고 파일을 읽는다. 없거나 해석할 수 없으면 null. */
export function readReport(file, repo) {
  try {
    return parseJUnit(fs.readFileSync(file, 'utf8'), repo);
  } catch {
    return null;
  }
}

const real = (report) => report.cases.filter((c) => !c.fileLevel);
const ids = (cases) => cases.map((c) => c.id);

/** 항목 시작 때 전체 테스트(testAll) 결과를 기준으로 남긴다: 테스트 수, 파일별 케이스 수, skip·todo, 사전 실패. */
export function baselineOf(report) {
  if (!report) return { error: '보고 파일이 없거나 해석할 수 없음', tests: 0, files: {}, skipped: [], todo: [], failed: [] };
  const cases = real(report);
  const files = {};
  for (const c of cases) files[c.file] = (files[c.file] || 0) + 1;
  return {
    tests: cases.length,
    files,
    skipped: ids(cases.filter((c) => c.status === 'skip')),
    todo: ids(cases.filter((c) => c.status === 'todo')),
    failed: ids(report.cases.filter((c) => c.status === 'fail')),
  };
}

const list = (arr, n = 10) => `${arr.slice(0, n).join(', ')}${arr.length > n ? ` 외 ${arr.length - n}건` : ''}`;

/**
 * 판정. full = 전체 실행(재검증의 testAll)이라 테스트 수를 기준과 비교한다.
 * ① testFiles 각각에서 통과한 케이스 ≥ 1  ② (full) 테스트 수가 기준보다 줄지 않음  ③ 새 skip·todo 0
 * 그 밖에: 보고 없음·해석 불가, 실패 케이스(종료 코드를 `|| true`로 숨겨도), 통과 케이스 0건은 실패.
 */
export function judgeReport({ report, baseline, testFiles = [], full = false }) {
  if (!report) return { ok: false, problems: ['테스트 보고 파일이 없거나 해석할 수 없음 (보고가 없으면 통과로 보지 않는다)'], stats: null };
  const problems = [];
  // 기준을 모르면 0건 기준으로 비교하지 않는다 (②③을 판정할 수 없음)
  if (!baseline || baseline.error) problems.push(`항목 시작 기준을 알 수 없어 비교할 수 없음 — ${baseline?.error || '기준이 기록되지 않음'}`);
  const base = baseline && !baseline.error ? baseline : { tests: 0, files: {}, skipped: [], todo: [], failed: [] };
  const cases = real(report);
  const count = (s, arr = report.cases) => arr.filter((c) => c.status === s).length;
  const stats = {
    tests: cases.length,
    pass: count('pass', cases),
    fail: count('fail'),
    skip: count('skip', cases),
    todo: count('todo', cases),
    fileLevel: report.cases.length - cases.length,
  };
  const failed = report.cases.filter((c) => c.status === 'fail');
  if (failed.length) problems.push(`실패한 테스트 ${failed.length}건: ${list(ids(failed))}`);
  for (const f of testFiles.map(repoPath)) {
    if (cases.some((c) => c.file === f && c.status === 'pass')) continue;
    const fileLevel = report.cases.some((c) => c.file === f && c.fileLevel);
    problems.push(
      `${f}: 실행돼 통과한 테스트 케이스가 없음 — ${fileLevel ? '케이스 보고 없이 파일 단위로만 끝남 (process.exit 등 조기 종료 의심)' : '이 파일이 실행되지 않음'}`,
    );
  }
  if (!stats.pass) problems.push('통과한 테스트 케이스가 하나도 없음 (실행 대상 0건 또는 조기 종료)');
  for (const [kind, key] of [
    ['skip', 'skipped'],
    ['todo', 'todo'],
  ]) {
    // 같은 식별자(파일·스위트·이름)의 케이스가 여럿일 수 있다: 식별자별 건수로 비교한다
    const known = new Map();
    for (const id of base[key] || []) known.set(id, (known.get(id) || 0) + 1);
    const fresh = [];
    for (const c of cases.filter((x) => x.status === kind)) {
      const left = known.get(c.id) || 0;
      if (left > 0) known.set(c.id, left - 1);
      else fresh.push(c);
    }
    if (fresh.length) problems.push(`새 ${kind} ${fresh.length}건: ${list(ids(fresh))}`);
  }
  if (full) {
    if (cases.length < base.tests) problems.push(`테스트 수가 항목 시작 때 ${base.tests}개에서 ${cases.length}개로 줄었음`);
    for (const [f, n] of Object.entries(base.files || {})) {
      if (n > 0 && !cases.some((c) => c.file === f)) problems.push(`${f}: 항목 시작 때 케이스 ${n}개가 있었으나 지금은 케이스 보고가 없음`);
    }
  }
  return { ok: problems.length === 0, problems, stats };
}

export function statsLine(s) {
  if (!s) return '보고 없음';
  return `케이스 ${s.tests} · 통과 ${s.pass} · 실패 ${s.fail} · skip ${s.skip} · todo ${s.todo}${s.fileLevel ? ` · 케이스 보고 없는 파일 ${s.fileLevel}` : ''}`;
}
