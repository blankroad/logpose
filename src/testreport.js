// 테스트 실행 결과를 기계가 읽는 보고로 판정한다 (node 프로필 — M1a의 testReport: 'node'를 흡수).
// 종료 코드 0만으로 통과시키지 않는다: 테스트 도중 process.exit(0)으로 빠져나가면 node --test는 exit 0으로 끝나고
// 그 파일을 케이스 없이 "파일 하나짜리 통과"로 보고한다 (Node 25.6.1에서 확인). 그런 결과는 케이스로 세지 않는다.
//
// 보고 형식: junit. 케이스마다 file 속성(절대 경로)이 있어 항목의 테스트 파일이 실제로 실행됐는지 알 수 있다.
// (tap은 통과한 케이스에 파일 위치가 없다.) 사람이 읽는 spec 출력은 그대로 stdout으로 보낸다.
import fs from 'node:fs';
import path from 'node:path';
import { failureDiag, outputDiag } from './diag.js';

const PREFIX = /^\s*node\s+--test(?=\s|$)/;

/** 앱이 보고 형식을 붙일 수 있는 명령인가: `node --test`로 시작해야 한다. */
export function isNodeTest(cmd) {
  return PREFIX.test(String(cmd || ''));
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** `node --test ...` 에 spec(stdout) + junit(작업 공간 밖 파일) 보고를 붙인다. 사용자가 넣은 reporter 옵션과는 섞지 않는다(거절). */
export function withNodeReport(cmd, file) {
  if (!isNodeTest(cmd)) throw new Error(`보고를 붙일 수 없는 명령 (node --test로 시작해야 함): ${cmd}`);
  const clash = reporterConflicts(cmd).filter((f) => /^--test-reporter/.test(f));
  if (clash.length) throw new Error(`앱이 붙이는 보고 형식과 충돌하는 reporter 옵션: ${clash.join(' ')}`);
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

/** Node의 junit은 이름의 `"`를 `&quot;`로 바꾼 뒤 한 번 더 이스케이프한다 (`&amp;quot;`): 한 번 푼 이름에 남은 `&quot;`는 `"`로 본다 */
const quot = (s) => s.replace(/&quot;/g, '"');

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
    const out = { id: [file || '(파일 없음)', ...c.suites, name].join(' › '), file, suites: c.suites, name, status: c.status, fileLevel };
    if (c.failure) out.failure = { ...c.failure, text: c.failure.text.trim().slice(0, 4000) };
    cases.push(out);
  };
  let i = 0;
  for (;;) {
    const lt = body.indexOf('<', i);
    const text = body.slice(i, lt < 0 ? body.length : lt);
    if (!stack.length && text.trim()) return null; // 루트 밖의 글자
    const top0 = stack.at(-1);
    if (top0?.fail && top0.fail.text.length < 8000) top0.fail.text += unescape(text); // 실패 본문 (스택·단언 값): 위치·해결법 안내에 쓴다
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
    if (name === 'testsuite') node.suite = quot(a.name || '');
    if (name === 'testcase') {
      const suites = stack.filter((s) => s.name === 'testsuite').map((s) => s.suite);
      node.c = { name: quot(a.name || ''), file: a.file || '', suites, status: 'pass' };
    }
    if (name === 'skipped') parent.c.status = a.type === 'todo' ? 'todo' : 'skip';
    else if ((name === 'failure' || name === 'error') && parent.c.status === 'pass') {
      parent.c.status = 'fail'; // skip·todo는 실패로 보지 않는다 (node도 그렇게 센다)
      parent.c.failure = { type: a.type || name, message: a.message || '', text: '' };
      node.fail = parent.c.failure;
    }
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
export function judgeReport({ report, baseline, testFiles = [], full = false, allowFail = [] }) {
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
  // allowFail: 사용자가 사유를 적어 승인한 기존 실패 (M1b 검증 제한). 같은 식별자는 승인한 건수만큼만 허용한다.
  const allowed = new Map();
  for (const id of allowFail) allowed.set(id, (allowed.get(id) || 0) + 1);
  const failed = [];
  const waived = [];
  for (const c of report.cases.filter((x) => x.status === 'fail')) {
    const left = allowed.get(c.id) || 0;
    if (left > 0) {
      allowed.set(c.id, left - 1);
      waived.push(c);
    } else failed.push(c);
  }
  if (waived.length) stats.waived = waived.length;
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
  return `케이스 ${s.tests} · 통과 ${s.pass} · 실패 ${s.fail} · skip ${s.skip} · todo ${s.todo}${s.fileLevel ? ` · 케이스 보고 없는 파일 ${s.fileLevel}` : ''}${s.waived ? ` · 승인한 기존 실패 ${s.waived}건 (검증 제한)` : ''}`;
}

// ───────────── M1b: 케이스 참조로 실행 인수 구성, 결과 분류 ─────────────

/** 케이스 분류: 단언 실패만 "실패 재현"으로 인정한다 */
export const CASE_KO = { missing: '파일 없음', error: '실행 오류', none: '대상 0건', fail: '단언 실패', pass: '통과' };

/** 셸 단어 나누기 (작은따옴표·큰따옴표·역슬래시). 승인한 테스트 명령에서 옵션만 골라 쓰는 데 쓴다. */
export function shellWords(cmd) {
  const out = [];
  let cur = null;
  let q = null;
  const s = String(cmd || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q === "'") {
      if (ch === "'") q = null;
      else cur += ch;
    } else if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += ch;
    } else if (/\s/.test(ch)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else {
      cur ??= '';
      if (ch === "'" || ch === '"') q = ch;
      else if (ch === '\\' && i + 1 < s.length) cur += s[++i];
      else cur += ch;
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

/** `node --test` 뒤의 낱말들 */
const afterNodeTest = (cmd) => {
  const w = shellWords(cmd);
  const at = w.findIndex((x, i) => x === '--test' && w[i - 1] === 'node');
  return at < 0 ? [] : w.slice(at + 1);
};

/**
 * 값을 받는 Node 옵션 (Node 25 `node --help`의 `--opt=...` 표기). 띄어 쓴 다음 낱말은 경로가 아니라 이 옵션의 값이다.
 * 값이 선택인 옵션(`--inspect[=...]`)은 넣지 않는다 — 띄어 쓴 값이 경로와 구분되지 않으므로 `=`로 붙여 써야 한다.
 */
export const VALUE_OPTS = new Set(
  `--allow-fs-read --allow-fs-write --conditions -C --cpu-prof-dir --cpu-prof-interval --cpu-prof-name --diagnostic-dir --disable-proto
  --disable-warning --dns-result-order --env-file --env-file-if-exists --experimental-config-file --experimental-loader --loader
  --experimental-test-isolation --test-isolation --heap-prof-dir --heap-prof-interval --heap-prof-name --heapsnapshot-near-heap-limit
  --heapsnapshot-signal --icu-data-dir --import --input-type --localstorage-file --max-http-header-size --max-old-space-size-percentage
  --openssl-config --redirect-warnings --report-dir --report-directory --report-filename --report-signal --require -r --secure-heap
  --secure-heap-min --snapshot-blob --test-concurrency --test-coverage-branches --test-coverage-exclude --test-coverage-functions
  --test-coverage-include --test-coverage-lines --test-global-setup --test-name-pattern --test-reporter --test-reporter-destination
  --test-rerun-failures --test-shard --test-skip-pattern --test-timeout --title --trace-event-categories --trace-event-file-pattern
  --trace-require-module --unhandled-rejections --use-largepages --v8-pool-size --watch-kill-signal --watch-path`.split(/\s+/),
);

/**
 * 승인한 테스트 명령의 옵션 낱말만 (값을 받는 옵션은 띄어 쓴 값까지 그대로). 경로·glob은 뺀다 — 케이스 실행은 앱이 파일을 붙인다.
 * 값을 받는 옵션은 `--import=./setup.mjs`와 `--import ./setup.mjs` 모두 된다 (VALUE_OPTS). 그 밖 옵션의 띄어 쓴 낱말은 경로로 본다.
 */
export function testFlags(cmd) {
  const w = afterNodeTest(cmd);
  const out = [];
  for (let i = 0; i < w.length; i++) {
    if (!w[i].startsWith('-')) continue;
    out.push(w[i]);
    if (VALUE_OPTS.has(w[i]) && i + 1 < w.length) out.push(w[++i]);
  }
  return out;
}

/** 값을 받는 옵션인데 값이 없는 것 (명령 끝에 옵션만 있음) — 승인 단계에서 거절한다 */
export function missingValues(cmd) {
  const w = afterNodeTest(cmd);
  return w.filter((x, i) => VALUE_OPTS.has(x) && i === w.length - 1);
}

/** 앱이 붙이는 보고 형식·케이스 선택과 충돌하는 옵션 (사용자 지정 reporter, 이름 패턴, only, shard, watch) */
const CLASH = /^--(test-reporter(-destination)?|test-name-pattern|test-skip-pattern|test-only|test-shard|watch)(=|$)/;
export function reporterConflicts(cmd) {
  return afterNodeTest(cmd).filter((x) => CLASH.test(x));
}

/** 케이스 이름 전체 경로 (`스위트 > 하위 > 테스트`) → 단계 목록 */
export const nameParts = (name) => String(name ?? '').split(' > ').map((x) => x.trim());
/** junit 케이스 식별자와 같은 형식: `파일 › 스위트 › 이름` */
export const caseId = (file, name) => [repoPath(file), ...nameParts(name)].join(' › ');
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
/**
 * `--test-name-pattern` 값: Node는 조상 이름을 공백으로 이어 붙인 전체 이름에 맞춘다. 단계마다 정규식 특수 문자를 이스케이프하고
 * 앞뒤를 고정해 정확히 그 이름만 맞춘다 (`add`가 `add more`를 돌리지 않게). 공백 연결이라 `a b > c`와 `a > b c`는 같은 패턴이지만
 * 분류는 junit의 스위트 구조로 정확한 케이스만 본다.
 */
export function namePattern(name) {
  return `^${nameParts(name).map(escRe).join(' ')}$`;
}

/** 케이스 실행 명령: `node --test <승인한 옵션> --test-name-pattern=<케이스별> <파일들>`. 에이전트가 명령 문자열을 쓰지 않는다. */
export function caseCommand(testCmd, targets) {
  if (!isNodeTest(testCmd)) throw new Error(`케이스 실행은 node --test 명령에서만 만들 수 있음: ${testCmd}`);
  const files = [...new Set(targets.map((c) => repoPath(c.file)))];
  const pats = [...new Set(targets.map((c) => namePattern(c.name)))];
  return ['node --test', ...testFlags(testCmd).map(shq), ...pats.map((p) => shq(`--test-name-pattern=${p}`)), ...files.map(shq)].join(' ');
}

const matches = (c, t) => {
  const parts = nameParts(t.name);
  const got = [...c.suites, c.name];
  return c.file === repoPath(t.file) && !c.fileLevel && got.length === parts.length && got.every((x, i) => x === parts[i]);
};
/**
 * 실행된 케이스 본문의 단언 예외인가: 실패 종류가 testCodeFailure(본문 실패)이고 첫 원인(cause)이 AssertionError.
 * 훅 실패(hookFailed: before·beforeEach의 단언 포함 — 본문이 실행되지 않음)와, 메시지에 ERR_ASSERTION 글자가 든 다른 예외는 아니다.
 * (본문 전체의 문자열 검사는 이 둘을 단언 실패로 잘못 읽었다 — 수정 1차)
 */
const firstCause = (f) => /^\s*cause:\s*([A-Za-z_$][\w$]*)/m.exec(f?.text || '')?.[1] || '';
const isAssertion = (f) => f?.type === 'testCodeFailure' && firstCause(f) === 'AssertionError';
const isHook = (f) => f?.type === 'hookFailed';
/** 실패한 케이스 하나의 분류 (단언 실패 / 훅 실패·단언이 아닌 예외 = 실행 오류) */
function failedCase(base, failed, root) {
  const diag = failureDiag(failed, root) || undefined;
  if (isAssertion(failed.failure)) return { ...base, status: 'fail', why: causeLine(failed.failure), diag };
  if (isHook(failed.failure)) return { ...base, status: 'error', why: `훅 실패 — 케이스 본문이 실행되지 않음 (${failed.failure.message || 'hook'}): ${causeLine(failed.failure)}`, diag };
  return { ...base, status: 'error', why: `단언이 아닌 예외로 실패: ${causeLine(failed.failure)}`, diag };
}
/** 파일·전체 계층이 같은 보고 케이스들(hit)로 분류한다 */
function fromHits(base, hit, root) {
  const failed = hit.find((c) => c.status === 'fail');
  if (failed) return failedCase(base, failed, root);
  if (hit.every((c) => c.status === 'pass')) return { ...base, status: 'pass', why: '통과' };
  const s = hit.find((c) => c.status !== 'pass').status;
  return { ...base, status: 'none', why: `${s}으로 표시돼 실행되지 않음` };
}
/** 실패 본문의 원인 한 줄 (cause: TypeError: ...) */
function causeLine(f) {
  const text = f?.text || '';
  const m = /cause:\s*([A-Za-z_$][\w$]*(?:Error|Exception)?(?:\s*\[[A-Z_]+\])?:[^\n]*)/.exec(text) || /^\s*([A-Za-z_$][\w$]*Error(?:\s*\[[A-Z_]+\])?:[^\n]*)/m.exec(text);
  return (m ? m[1] : f?.message || '').trim().slice(0, 300);
}

/**
 * 지정 케이스(targets: [{file, name}])의 실행 결과를 분류한다.
 * report: 이름 패턴 실행의 junit (없으면 null), missing: 없는 파일 목록, exit/timedOut: 실행 결과, tail: 출력 (구문 오류 위치),
 * root: 실행한 저장소 (위치를 상대 경로로). 위치·원인은 src/diag.js가 읽는다.
 * 결과: [{ file, name, id, status: missing|error|none|fail|pass, why, diag?, ambiguous? }]
 * ambiguous: 그 파일이 케이스 없이 "파일 단위 통과"로만 끝났다 — 이름이 맞는 케이스가 없을 때(대상 0건)와
 * 테스트 도중 조기 종료(실행 오류)가 같은 모양이라, 호출부가 이름 패턴 없는 확인 실행(resolveProbe)으로 가린다.
 */
export function classifyCases({ report, targets, missing = [], exit = 0, timedOut = false, tail = '', root = '' }) {
  const diags = { failureDiag, outputDiag };
  const gone = new Set(missing.map(repoPath));
  return targets.map((t) => {
    const file = repoPath(t.file);
    const base = { file, name: t.name, id: caseId(file, t.name) };
    if (gone.has(file)) return { ...base, status: 'missing', why: `${file}: 파일이 없음` };
    if (!report) {
      const how = timedOut ? '시간 초과' : `exit ${exit}`;
      return { ...base, status: 'error', why: `실행 보고가 없음 — 프로세스가 비정상 종료 (${how})`, diag: diags.outputDiag?.(tail, root, file) || undefined };
    }
    const hit = report.cases.filter((c) => matches(c, t));
    if (hit.length) return fromHits(base, hit, root);
    const lvl = report.cases.find((c) => c.file === file && c.fileLevel);
    if (lvl?.status === 'fail') {
      return { ...base, status: 'error', why: `테스트 파일을 불러오지 못함 (구문·import 오류 또는 비정상 종료)`, diag: diags.outputDiag?.(tail, root, file) || undefined };
    }
    const others = report.cases.filter((c) => c.file === file && !c.fileLevel).map((c) => [...c.suites, c.name].join(' > '));
    // 상위 test() 본문에서 t.test()로 등록하는 동적 하위 케이스는 부모가 실행돼야 생긴다: 이름 패턴(전체 경로)은 부모를 고르지 않으므로
    // 계층이 있는 이름은 부모를 포함한 확인 실행으로 다시 본다 (ambiguous). 최상위 이름은 파일을 불러올 때 등록되므로 대상 0건이 확실하다.
    if (others.length) return { ...base, status: 'none', why: `이름이 맞는 케이스가 없음 — 이 파일에서 실행된 케이스: ${[...new Set(others)].slice(0, 10).join(', ')}`, ...(nameParts(t.name).length > 1 ? { ambiguous: true } : {}) };
    if (lvl) return { ...base, status: 'none', why: '이름이 맞는 케이스가 없음', ambiguous: true };
    if (timedOut || exit > 1 || exit < 0) return { ...base, status: 'error', why: `이 파일의 보고가 없음 — 프로세스가 비정상 종료 (${timedOut ? '시간 초과' : `exit ${exit}`})` };
    return { ...base, status: 'none', why: '이름이 맞는 케이스가 없음 (이 파일의 보고 없음)' };
  });
}

/**
 * 확인 실행(이름 패턴 없이 그 파일만)으로 ambiguous를 가린다: 케이스가 보고되면 대상 0건(있는 케이스 이름을 알려 줌),
 * 여전히 케이스 없이 파일 단위로만 끝나면 실행 오류(테스트 도중 조기 종료 또는 node:test를 쓰지 않는 파일).
 */
export function resolveProbe(c, report, root = '') {
  const { ambiguous, ...rest } = c;
  // 부모까지 실행된 확인 실행에서 파일·전체 계층이 같은 케이스가 있으면 그것으로 판정한다 (동적 하위 케이스). 이웃 케이스는 세지 않는다
  const hit = (report?.cases || []).filter((x) => matches(x, c));
  if (hit.length) return fromHits({ file: c.file, name: c.name, id: c.id }, hit, root);
  const names = (report?.cases || []).filter((x) => x.file === c.file && !x.fileLevel).map((x) => [...x.suites, x.name].join(' > '));
  if (names.length) return { ...rest, status: 'none', why: `이름이 맞는 케이스가 없음 — 이 파일의 케이스: ${[...new Set(names)].slice(0, 10).join(', ')}` };
  const lvl = (report?.cases || []).find((x) => x.file === c.file && x.fileLevel);
  if (lvl?.status === 'fail') return { ...rest, status: 'error', why: '테스트 파일을 불러오지 못함 (구문·import 오류 또는 비정상 종료)' };
  return { ...rest, status: 'error', why: '케이스 보고 없이 파일 단위로만 끝남 — 테스트 도중 조기 종료(process.exit 등) 또는 node:test 케이스가 없는 파일' };
}

/**
 * 전체 실행(시작 기준)의 실패 케이스를 케이스 단위로 분류한다: 단언 실패 / 실행 오류(단언이 아닌 예외, 파일을 불러오지 못함).
 * M1a의 "원인 미분류"를 대신한다. 결과: [{ id, file, name, status, why, diag }]
 */
export function classifyFailures(report, root = '', tail = '') {
  return (report?.cases || [])
    .filter((c) => c.status === 'fail')
    .map((c) => {
      const base = { id: c.id, file: c.file, name: [...c.suites, c.name].join(' > '), fileLevel: c.fileLevel };
      if (c.fileLevel) return { ...base, status: 'error', why: '테스트 파일을 불러오지 못함 (구문·import 오류 또는 비정상 종료)', diag: outputDiag(tail, root, c.file) || undefined };
      return failedCase(base, c, root);
    });
}

/** 파일만 실행하는 명령 (이름 패턴 없음): 대상 0건과 조기 종료를 가리는 확인 실행 */
export function fileCommand(testCmd, files) {
  if (!isNodeTest(testCmd)) throw new Error(`node --test 명령이 아님: ${testCmd}`);
  return ['node --test', ...testFlags(testCmd).map(shq), ...files.map((f) => shq(repoPath(f)))].join(' ');
}
