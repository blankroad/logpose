// M4: 문서 양식 세트. 양식 = templates/docs/<이름>/manifest.json + 양식 파일. 예전 단일 .md 템플릿은 1파일 세트로 읽는다.
// 상태를 바꾸지 않는 순수 함수(파일 읽기만). 실행기(runner)가 작업을 만들 때 세트를 산출 경로로 풀어 작업에 저장하고,
// 문서 단계 뒤에 checkDocs로 산출 파일·섹션 본문·참조(승인 요구 ID·코드 경로·테스트 경로)를 검사한다.
//
// 매니페스트 형식:
//  { title, description?, out: { kind: 'file'|'dir', ext?, example? }, minChars?,
//    files: [{ id, path: '{out}…', format: 'md'|'html', template, refs: ['req'|'code'|'test'], minChars?,
//              sections: [{ title, guide? }] }] }
import fs from 'node:fs';
import path from 'node:path';
import { matchAny } from './checks.js';

export const DOC_FORMATS = ['md', 'html'];
export const REF_KO = { req: '승인 요구 ID', code: '코드 경로', test: '테스트 경로' };
const FORMAT_KO = { md: '마크다운', html: 'HTML' };
export const formatKo = (f) => FORMAT_KO[f] || f;

export class DocSetError extends Error {}
const fail = (msg) => {
  throw new DocSetError(msg);
};

/** 코드·텍스트 파일 확장자: 경로 구분자(/)가 없는 참조는 이 확장자일 때만 경로로 본다 (`v1.x` 같은 말을 경로로 오인하지 않게) */
const CODE_EXTS = new Set(
  'js mjs cjs jsx ts tsx mts cts py pyi rs go c h cc cpp cxx hpp hh java kt kts swift rb php cs m mm scala sh bash zsh sql json jsonc yaml yml toml ini cfg conf xml html htm css scss less vue svelte md txt proto cmake gradle lua pl dart ex exs erl hs ml clj'.split(' '),
);
// 수정 1차: 경로 낱말은 유니코드 글자·숫자(한글 파일명 포함). 확장자는 ASCII
const PATH_RE = /^(?:[\p{L}\p{N}\p{M}_@+.-]+\/)*[\p{L}\p{N}\p{M}_@+-][\p{L}\p{N}\p{M}_@+.-]*\.([A-Za-z][A-Za-z0-9]{0,7})$/u;
const NAME_RE = /^[A-Za-z0-9][\w.-]*$/;

// ───────────── 양식 읽기 ─────────────

/** 양식 세트 이름 → 세트. 디렉터리(매니페스트)나 예전 단일 .md 템플릿(절대 경로 포함) */
export function loadDocSet(dir, name) {
  name = String(name || '').trim();
  if (path.isAbsolute(name) && name.endsWith('.md')) return legacySet(name, name);
  if (!NAME_RE.test(name) || name.includes('..')) fail(`양식 이름이 잘못됨: ${name}`);
  const p = path.join(dir, name);
  if (name.endsWith('.md')) {
    if (!isRegular(p)) fail(`양식이 없음: ${name}`);
    return legacySet(name, p);
  }
  const mf = path.join(p, 'manifest.json');
  if (!isRegular(mf)) fail(`양식이 없음: ${name}`);
  let m;
  try {
    m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  } catch (e) {
    fail(`양식 ${name}: 매니페스트 JSON 오류 (${e.message})`);
  }
  return manifestSet(name, p, m);
}

function isRegular(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 예전 단일 .md 템플릿 → 1파일 세트: 제목 = 필수 섹션, 본문 1자 이상, 필수 참조 없음, 산출 경로 = 문서 경로 그대로 */
function legacySet(name, file) {
  const text = fs.readFileSync(file, 'utf8');
  const titles = [...new Set(parseSections(text, 'md').map((s) => s.title))];
  return {
    name,
    title: name,
    description: '예전 단일 마크다운 템플릿 (제목이 필수 섹션)',
    legacy: true,
    out: { kind: 'file', example: 'docs/<이름>.md' },
    files: [{ id: 'doc', path: '{out}', format: 'md', template: file, refs: [], minChars: 1, sections: titles.map((title) => ({ title })) }],
  };
}

function manifestSet(name, dir, m) {
  const at = (msg) => fail(`양식 ${name}: ${msg}`);
  if (!m || typeof m !== 'object') at('매니페스트가 객체가 아님');
  const out = { kind: m.out?.kind || 'file', ...(m.out?.ext ? { ext: String(m.out.ext) } : {}), example: String(m.out?.example || '') };
  if (!['file', 'dir'].includes(out.kind)) at(`out.kind는 file 또는 dir (${out.kind})`);
  if (!Array.isArray(m.files) || !m.files.length) at('산출 파일(files)이 없음');
  const ids = new Set();
  const files = m.files.map((f, i) => {
    const id = String(f?.id || '').trim();
    const where = id || `files[${i}]`;
    if (!id) at(`${where}: id가 없음`);
    if (ids.has(id)) at(`${id}: id가 겹침`);
    ids.add(id);
    const p = String(f.path || '');
    if (!p.includes('{out}')) at(`${id}: 산출 경로 패턴에 {out}이 있어야 함 (${p || '빈 값'})`);
    if (!DOC_FORMATS.includes(f.format)) at(`${id}: format은 md 또는 html (${f.format})`);
    const tpl = String(f.template || '');
    if (!NAME_RE.test(tpl) || !isRegular(path.join(dir, tpl))) at(`${id}: 양식 파일이 없음 (${tpl || '빈 값'})`);
    const refs = Array.isArray(f.refs) ? f.refs.map(String) : [];
    const bad = refs.filter((r) => !REF_KO[r]);
    if (bad.length) at(`${id}: 알 수 없는 참조 종류: ${bad.join(', ')} (req·code·test만)`);
    if (!Array.isArray(f.sections) || !f.sections.length) at(`${id}: 필수 섹션(sections)이 없음`);
    const sections = f.sections.map((s) => ({ title: norm(typeof s === 'string' ? s : s?.title), ...(s?.guide ? { guide: String(s.guide) } : {}) }));
    if (sections.some((s) => !s.title)) at(`${id}: 제목이 빈 필수 섹션이 있음`);
    const have = new Set(parseSections(fs.readFileSync(path.join(dir, tpl), 'utf8'), f.format).map((s) => s.title));
    const absent = sections.filter((s) => !have.has(s.title)).map((s) => s.title);
    if (absent.length) at(`${id}: 양식 파일에 없는 제목: ${absent.join(', ')}`);
    const minChars = Number(f.minChars ?? m.minChars ?? 1);
    if (!Number.isInteger(minChars) || minChars < 1) at(`${id}: minChars는 1 이상의 정수`);
    return { id, path: p, format: f.format, template: tpl, refs: [...new Set(refs)], minChars, sections };
  });
  if (new Set(files.map((f) => f.path)).size !== files.length) at('산출 경로 패턴이 겹침');
  return { name, title: String(m.title || name), description: String(m.description || ''), legacy: false, out, files };
}

/** 고를 수 있는 양식 목록 (화면). 잘못된 세트는 오류와 함께 보인다 */
export function listDocSets(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!(e.isFile() && e.name.endsWith('.md')) && !(e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'manifest.json')))) continue;
    try {
      const s = loadDocSet(dir, e.name);
      out.push({
        name: s.name,
        title: s.title,
        description: s.description,
        legacy: s.legacy,
        out: s.out,
        files: s.files.map((f) => ({ id: f.id, path: f.path, format: f.format, refs: f.refs, minChars: f.minChars, sections: f.sections.map((x) => x.title) })),
      });
    } catch (err) {
      out.push({ name: e.name, title: e.name, error: err.message });
    }
  }
  return out;
}

// ───────────── 산출 경로 ─────────────

/** 저장소 기준 상대 경로 한 가지 표기: 앞 ./·겹친 /·끝 / 제거 */
function normPath(p) {
  return String(p || '')
    .trim()
    .split('/')
    .filter((x) => x && x !== '.')
    .join('/');
}

/**
 * 세트를 문서 경로(out)로 푼다: 산출 파일마다 저장소 상대 경로. 저장소 밖·glob·.git·보호 파일·테스트 파일 경로와
 * 확장자 불일치는 거절한다 (문서 단계의 쓰기 범위가 이 경로들이다).
 */
export function resolveDocSet(set, out, { protectedGlobs = [], testGlobs = [] } = {}) {
  const raw = String(out || '').trim();
  if (!raw) fail('문서 양식을 고르면 문서 경로도 지정해야 함');
  if (raw.includes('\\')) fail(`문서 경로에 \\를 쓸 수 없음: ${raw}`);
  if (path.isAbsolute(raw) || raw.startsWith('~') || raw.split('/').includes('..')) fail(`문서 경로는 저장소 안 상대 경로여야 함: ${raw}`);
  if (/[*?[\]{}]/.test(raw)) fail(`문서 경로에 glob 문자를 쓸 수 없음: ${raw}`);
  const o = normPath(raw);
  if (!o) fail('문서 경로를 지정해야 함');
  if (set.out?.kind === 'file' && set.out.ext && !o.endsWith(set.out.ext)) fail(`이 양식(${set.title})의 문서 경로는 ${set.out.ext}로 끝나야 함: ${o}`);
  const files = set.files.map((f) => {
    const p = normPath(f.path.replaceAll('{out}', o));
    if (p.split('/').includes('.git')) fail(`문서 경로가 .git 안임: ${p}`);
    if (!set.legacy && !p.endsWith(f.format === 'html' ? '.html' : '.md') && !(f.format === 'html' && p.endsWith('.htm'))) fail(`${f.id}: 산출 파일 확장자가 형식(${formatKo(f.format)})과 다름: ${p}`);
    if (matchAny(p, protectedGlobs)) fail(`문서 경로가 보호 파일 규칙에 걸림: ${p}`);
    if (matchAny(p, testGlobs)) fail(`문서 경로가 테스트 파일 규칙에 걸림: ${p}`);
    return { ...f, pattern: f.path, path: p };
  });
  if (new Set(files.map((f) => f.path)).size !== files.length) fail('산출 경로가 겹침');
  return { name: set.name, title: set.title, legacy: set.legacy, out: o, outKind: set.out?.kind || 'file', files };
}

// ───────────── 섹션 읽기 ─────────────

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const visible = (html) => decode(html.replace(/<[^>]*>/g, ' '));
const stripComments = (s) => s.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');

/** HTML: 주석·script·style을 빼고, main이 있으면 그 안만 */
function cleanHtml(html) {
  let s = stripComments(html)
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ');
  const open = /<main\b[^>]*>/i.exec(s);
  if (open) {
    const end = s.search(/<\/main\s*>/i);
    s = s.slice(open.index + open[0].length, end > open.index ? end : undefined);
  }
  return s;
}

/**
 * 섹션 목록 [{ level, title, text }]. HTML은 h1~h3 제목 요소, 마크다운은 코드 블록 밖의 # 제목.
 * text: 다음 같은·상위 수준 제목 전까지의 본문(하위 섹션 본문 포함, 제목 글자·주석 제외)
 */
export function parseSections(content, format) {
  const heads = [];
  const segs = [];
  if (format === 'html') {
    const s = cleanHtml(content);
    const re = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi;
    let m;
    let last = null;
    while ((m = re.exec(s))) {
      if (last) segs.push(visible(s.slice(last, m.index)));
      heads.push({ level: Number(m[1]), title: norm(visible(m[2])) });
      last = m.index + m[0].length;
    }
    if (last !== null) segs.push(visible(s.slice(last)));
  } else {
    // 수정 1·2차: 바깥 펜스를 여닫는 줄만 본문에서 뺀다(빈 펜스 거절). 바깥 펜스의 문자와 길이를 기억해,
    // 같은 문자로 그 길이 이상이고 뒤에 공백만 있는 줄만 닫는 줄로 본다. 블록 안의 다른 문자·더 짧은 펜스 줄은 코드 본문이다.
    let fence = null;
    let cur = null;
    for (const line of stripComments(content).split('\n')) {
      if (fence) {
        const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
        if (close && close[1][0] === fence.ch && close[1].length >= fence.len) {
          fence = null;
          continue;
        }
      } else {
        const open = /^\s*(`{3,}|~{3,})/.exec(line);
        if (open) {
          fence = { ch: open[1][0], len: open[1].length };
          continue;
        }
      }
      const m = !fence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (m) {
        if (cur !== null) segs.push(cur);
        heads.push({ level: m[1].length, title: norm(m[2]) });
        cur = '';
      } else if (cur !== null) cur += `${line}\n`;
    }
    if (cur !== null) segs.push(cur);
  }
  return heads.map((h, i) => {
    let text = segs[i];
    for (let j = i + 1; j < heads.length && heads[j].level > h.level; j++) text += `\n${segs[j]}`;
    return { ...h, text };
  });
}

// ───────────── 참조 읽기 ─────────────

/** 코드 표시(`백틱`, <code>, class="mono", .code-head) 하나가 저장소 경로인가: { path } | { outside } | null */
function asPath(span, head = false) {
  let s = norm(span);
  if (head) s = s.split(' ')[0];
  if (!s || /\s/.test(s) || s.includes('://') || s.startsWith('/') || s.startsWith('~')) return null;
  s = s.replace(/:\d+(?::\d+)?$/, '').replace(/#L\d+(?:-L?\d+)?$/, '');
  s = s.replace(/^(\.\/)+/, '');
  const m = PATH_RE.exec(s);
  if (!m) return null;
  if (s.split('/').includes('..')) return { outside: s };
  if (!s.includes('/') && !CODE_EXTS.has(m[1].toLowerCase())) return null;
  return { path: normPath(s) };
}

/**
 * 문서의 참조: { paths, outside, text }. 경로는 코드 표시(마크다운 `백틱`, HTML <code>·class="mono"·.code-head)로 감싼 것만
 * 본다(여러 줄 코드 블록 제외). text: 요구 ID를 찾을 보이는 글 (주석 제외)
 */
export function docRefs(content, format) {
  const paths = [];
  const outside = [];
  const add = (r) => {
    if (!r) return;
    if (r.outside) {
      if (!outside.includes(r.outside)) outside.push(r.outside);
    } else if (!paths.includes(r.path)) paths.push(r.path);
  };
  let text;
  if (format === 'html') {
    const s = cleanHtml(content);
    const re = /<code\b[^>]*>([\s\S]*?)<\/code\s*>|<span\b[^>]*\bclass\s*=\s*"[^"]*\bmono\b[^"]*"[^>]*>([\s\S]*?)<\/span\s*>|<div\b[^>]*\bclass\s*=\s*"[^"]*\bcode-head\b[^"]*"[^>]*>([\s\S]*?)<\/div\s*>/gi;
    let m;
    while ((m = re.exec(s))) {
      const inner = m[1] ?? m[2] ?? m[3];
      if (/\n/.test(inner.trim())) continue;
      add(asPath(visible(inner), m[3] !== undefined));
    }
    text = visible(s);
  } else {
    const s = stripComments(content);
    let fence = false;
    for (const line of s.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) {
        fence = !fence;
        continue;
      }
      if (fence) continue;
      for (const m of line.matchAll(/`([^`\n]+)`/g)) add(asPath(m[1]));
    }
    text = s;
  }
  return { paths, outside, text };
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const byId = (a, b) => a.localeCompare(b, 'en', { numeric: true });

/** 글에서 요구 ID 모양(알려진 ID의 접두어 + 숫자, 기본 REQ-)인 것 */
function reqIdsIn(text, ids) {
  const prefixes = new Set(['REQ-']);
  for (const id of ids) {
    const m = /^(.*\D)\d+$/.exec(id);
    if (m) prefixes.add(m[1]);
  }
  // 수정 1차: ID는 독립 토큰으로만 (REQ-1a·REQ-1_x는 REQ-1이 아님). 뒤에 붙는 한글 조사·문장 부호는 허용
  const re = new RegExp(`(?<![A-Za-z0-9_])(?:${[...prefixes].map(esc).join('|')})\\d+(?![A-Za-z0-9_])`, 'g');
  const found = new Set(text.match(re) || []);
  for (const id of ids) if (!/\d$/.test(id) && new RegExp(`(?<![A-Za-z0-9_])${esc(id)}(?![A-Za-z0-9_])`).test(text)) found.add(id);
  return [...found];
}

// ───────────── 검사 ─────────────

/**
 * 산출 문서 검사. files: 풀린 세트의 파일 + content(없으면 null). approvedIds: 승인 요구 ID(현재 버전),
 * knownIds: 이 작업에서 본 모든 요구 ID(요구 ID 모양 판별용), isFile(path): 저장소에 있는 일반 파일인가,
 * testGlobs: 테스트 경로 판별, testPaths: 승인 계획의 테스트 파일(testFiles·testCases 파일 — glob 밖이어도 테스트 경로, 수정 1차).
 * 돌려주는 값: { ok, problems: [{file, kind, text}], files: [{id, path, ok, exists, sections, refs, problems}] }
 */
export function checkDocs({ files, approvedIds = [], knownIds = [], isFile = () => false, testGlobs = [], testPaths = [] }) {
  const docPaths = new Set(files.map((f) => f.path));
  const approvedTests = new Set(testPaths.map(normPath));
  const approved = new Set(approvedIds);
  const results = files.map((f) => {
    const problems = [];
    const add = (kind, text) => problems.push({ file: f.path, kind, text });
    const r = { id: f.id, path: f.path, format: f.format, exists: f.content !== null && f.content !== undefined, sections: [], refs: { req: [], code: [], test: [] } };
    if (!r.exists) {
      add('missing-file', '파일이 없음');
      return { ...r, ok: false, problems };
    }
    // 필수 섹션과 본문
    const secs = parseSections(f.content, f.format);
    const missing = [];
    for (const s of f.sections) {
      const found = secs.find((x) => x.title === s.title);
      if (!found) {
        missing.push(s.title);
        r.sections.push({ title: s.title, ok: false, why: '없음' });
        continue;
      }
      const chars = found.text.replace(/\s+/g, '').length;
      const why = chars === 0 ? '본문 없음 (제목만 있음)' : chars < f.minChars ? `본문이 너무 짧음 (${chars}자 < ${f.minChars}자)` : '';
      r.sections.push({ title: s.title, ok: !why, chars, ...(why ? { why } : {}) });
      if (why) add('empty-section', `섹션 "${s.title}" ${why}`);
    }
    if (missing.length) problems.unshift({ file: f.path, kind: 'missing-section', text: `필수 섹션 누락 (템플릿 제목 누락): ${missing.join(', ')}` });
    // 참조: 경로는 있어야 하고(저장소 안 일반 파일), 요구 ID는 승인본에 있어야 한다
    const refs = docRefs(f.content, f.format);
    for (const o of refs.outside) add('outside-ref', `저장소 밖 경로 참조: ${o}`);
    const gone = { code: [], test: [] };
    for (const p of refs.paths) {
      if (docPaths.has(p)) continue;
      const kind = matchAny(p, testGlobs) || approvedTests.has(p) ? 'test' : 'code';
      if (isFile(p)) r.refs[kind].push(p);
      else gone[kind].push(p);
    }
    if (gone.code.length) add('bad-code-ref', `존재하지 않는 코드 경로 참조: ${gone.code.join(', ')}`);
    if (gone.test.length) add('bad-test-ref', `존재하지 않는 테스트 경로 참조: ${gone.test.join(', ')}`);
    const ids = reqIdsIn(refs.text, [...approvedIds, ...knownIds]);
    const foreign = ids.filter((id) => !approved.has(id)).sort(byId);
    if (foreign.length) add('foreign-req', `승인본에 없는 요구 ID: ${foreign.join(', ')}`);
    r.refs.req = approvedIds.filter((id) => ids.includes(id));
    if (f.refs.includes('req')) {
      const lack = approvedIds.filter((id) => !ids.includes(id));
      if (lack.length) add('missing-req', `승인 요구 누락: ${lack.join(', ')}`);
    }
    for (const k of ['code', 'test']) if (f.refs.includes(k) && !r.refs[k].length) add(`no-${k}-ref`, `필수 참조 없음: ${REF_KO[k]}${gone[k].length ? ' (있는 파일을 가리키는 참조가 없음)' : ''}`);
    return { ...r, ok: !problems.length, problems };
  });
  const problems = results.flatMap((x) => x.problems);
  return { ok: !problems.length, problems, files: results };
}

export const formatDocProblems = (problems) => problems.map((p) => `${p.file}: ${p.text}`).join('\n');
