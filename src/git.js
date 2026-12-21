// git 도우미 (v1 src/git.js에서 v2에 필요한 것만).
// 원본 저장소에는 객체(blob·tree·commit)와 가져오기 때의 브랜치·작업 트리 외에는 쓰지 않는다: 스냅숏은 임시 index 파일로 만든다.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ID_ENV = {
  GIT_AUTHOR_NAME: 'logpose',
  GIT_AUTHOR_EMAIL: 'logpose@localhost',
  GIT_COMMITTER_NAME: 'logpose',
  GIT_COMMITTER_EMAIL: 'logpose@localhost',
};

// raw: 출력을 Buffer 그대로 (패치 바이트 보존)
function git(cwd, args, { env, allowFail = false, input, raw = false } = {}) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: raw ? 'buffer' : 'utf8',
    input,
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} 실패: ${String(r.stderr || r.stdout).trim()}`);
  return r;
}

const tmpIndex = () => path.join(os.tmpdir(), `logpose-idx-${crypto.randomUUID()}`);

export function toplevel(dir) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * 저장소 index의 복사본(없으면 HEAD)으로 임시 index를 만들어 fn(env)을 부른다. 저장소의 index 파일은 읽기만 한다.
 */
function withIndexCopy(root, fn) {
  const idx = tmpIndex();
  const env = { GIT_INDEX_FILE: idx };
  try {
    const real = path.resolve(root, git(root, ['rev-parse', '--git-path', 'index']).stdout.trim());
    if (fs.existsSync(real)) {
      fs.copyFileSync(real, idx);
      // git은 index 파일보다 늦지 않게 바뀐 항목을 "racy"로 보고 내용을 다시 읽는다. 사본의 시각이 지금이면 스테이징 직후 같은 초에
      // 같은 크기로 바뀐 파일을 놓친다: 사본 시각을 원본보다 1초 이르게 두어 원본이 다시 읽을 항목을 빠짐없이(조금 더 넓게) 다시 읽게 한다
      const t = fs.statSync(real);
      fs.utimesSync(idx, t.atime, new Date(Math.floor(t.mtimeMs) - 1000));
    } else if (head(root)) git(root, ['read-tree', 'HEAD'], { env });
    return fn(env);
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/**
 * 작업 트리를 tree 객체로 저장하고 sha를 돌려준다: index에 있는 경로(무시 규칙에 걸려도 강제로 올린 것 포함)와 추적 안 된 비무시
 * 파일의 작업 트리 내용. exclude: 넣지 않을 저장소 상대 경로.
 */
export function snapshot(root, { exclude = [] } = {}) {
  return withIndexCopy(root, (env) => {
    // 임시 index에서만 assume-unchanged 표시(소문자 태그)를 지운다: add -A가 그 파일의 실제 작업 트리 내용을 보게
    const assumed = git(root, ['ls-files', '-v', '-z'], { env }).stdout.split('\0').filter((l) => /^[a-z] /.test(l));
    if (assumed.length) git(root, ['update-index', '--no-assume-unchanged', '-z', '--stdin'], { env, input: assumed.map((l) => `${l.slice(2)}\0`).join('') });
    git(root, ['add', '-A', '--', '.', ...exclude.map((p) => `:(exclude,literal)${p}`)], { env });
    return git(root, ['write-tree'], { env }).stdout.trim();
  });
}

const NOLOCK = { env: { GIT_OPTIONAL_LOCKS: '0' } };
const zsplit = (s) => s.split('\0').filter(Boolean);
/** 무시 규칙에 걸리지 않는 미추적 파일 (저장소 상대 경로. 미추적 중첩 저장소는 `dir/`) */
const untrackedFiles = (root) => zsplit(git(root, ['ls-files', '--others', '--exclude-standard', '-z'], NOLOCK).stdout);
/** 작업 트리의 모든 폴더 (저장소 상대 경로). `.git`과 심볼릭 링크는 따라 들어가지 않는다 */
function dirsOf(root) {
  const out = new Set();
  const walk = (rel) => {
    for (const e of fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === '.git') continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      out.add(p);
      walk(p);
    }
  };
  walk('');
  return out;
}

/** 파일 내용 해시 (큰 파일도 조각으로 읽는다) */
function fileHash(abs) {
  const h = crypto.createHash('sha1');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** 항목 하나의 서명: 'd'(폴더) | 'l:<링크 대상>' | 'f:<내용 해시>' | 'o'(그 밖) | null(없음). 링크는 따라가지 않는다 */
function sigOf(abs) {
  const s = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!s) return null;
  if (s.isDirectory()) return 'd';
  if (s.isSymbolicLink()) return `l:${fs.readlinkSync(abs)}`;
  if (s.isFile()) return `f:${fileHash(abs)}`;
  return 'o';
}

/**
 * 작업 트리에 지금 있는 모든 파일·링크·폴더 (무시 규칙·추적 여부와 무관) → Map(저장소 상대 경로 → 서명).
 * `.git`(폴더·파일, 어느 깊이든)은 넣지 않고, 심볼릭 링크는 따라 들어가지 않는다.
 */
export function inventory(root) {
  const top = path.resolve(root);
  const out = new Map();
  const walk = (rel) => {
    for (const e of fs.readdirSync(rel ? path.join(top, rel) : top, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      const sig = sigOf(path.join(top, p));
      if (sig === null) continue;
      out.set(p, sig);
      if (sig === 'd') walk(p);
    }
  };
  walk('');
  return out;
}

/**
 * 호출 전 inventory와 지금을 비교해 기존 항목 중 바뀌거나(내용·종류·링크 대상) 없어진 것 → [{ status: 'M'|'D', path, key }] (경로순).
 * path는 기존 항목이 폴더면 `dir/`, key는 inventory의 경로 그대로. 새로 생긴 항목·무시 여부만 달라진 것은 넣지 않는다.
 */
export function inventoryChanges(root, inv) {
  const top = path.resolve(root);
  const out = [];
  for (const [p, sig] of inv) {
    const cur = sigOf(path.join(top, p));
    if (cur === sig) continue;
    out.push({ status: cur === null ? 'D' : 'M', path: sig === 'd' ? `${p}/` : p, key: p });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * 명령 실행 전 표시(정리 기준): 작업 트리에 있는 모든 경로(무시 규칙·추적 여부·항목 종류와 무관). removeNewUntracked가 이것과 비교한다.
 * → { paths: Set, inv: inventory }. inv(내용 서명)는 호출 뒤 기존 항목 변경 검사에 쓴다. 저장·복구용으로 markToJson·markFromJson을 쓴다(경로만).
 */
export function callMark(root) {
  const inv = inventory(root);
  return { paths: new Set(inv.keys()), inv };
}

/** 정리 기준 → JSON에 담을 값 (전체 경로 목록) */
export const markToJson = (mark) => ({ paths: [...mark.paths] });

/** JSON에서 읽은 값 → 정리 기준. 전체 경로 목록이 없는 이전 형식(files·dirs)이거나 모양이 다르면 오류 */
export function markFromJson(j) {
  const strs = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string');
  if (j && !Object.hasOwn(j, 'paths') && (Object.hasOwn(j, 'files') || Object.hasOwn(j, 'dirs'))) {
    throw new Error('정리 기준 기록이 전체 경로 목록이 없는 이전 형식');
  }
  if (!j || !strs(j.paths)) throw new Error('정리 기준 기록의 모양이 다름');
  return { paths: new Set(j.paths) };
}

/** 무시 규칙에 걸리는 경로(자신 또는 상위 폴더가 걸림) 집합 */
function ignoredSet(root, paths) {
  if (!paths.length) return new Set();
  const r = git(root, ['check-ignore', '-z', '--stdin'], { ...NOLOCK, input: paths.map((p) => `${p}\0`).join(''), allowFail: true });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git check-ignore 실패: ${String(r.stderr).trim()}`);
  return new Set(zsplit(r.stdout));
}

/**
 * 표시 뒤 새로 생긴, 무시 규칙에 걸리지 않는 미추적 항목을 지운다. → 실제로 지운 경로 목록(정렬, 폴더는 `dir/`)
 * - 파일·링크: git이 지금 무시 규칙 밖 미추적으로 보고하고 표시 때 없던 경로만 하나씩 지운다(심볼릭 링크는 따라가지 않고 링크 자체를 지운다).
 *   미추적 중첩 저장소(`dir/`)는 지우지 않는다.
 * - 폴더: 표시 때 없던, 무시 규칙에 걸리지 않는 폴더를 깊은 것부터 비어 있을 때만 지운다. 무시된 파일·폴더가 남아 있으면
 *   그 폴더와 상위 폴더는 그대로 둔다.
 * - 표시 때 있던 경로(무시 규칙이 바뀌어 지금은 무시되지 않거나 항목 종류가 바뀌었어도), 추적 파일, 무시 규칙에 걸린 것,
 *   작업 트리 밖(상위 폴더가 링크로 바뀐 경우 포함)은 건드리지 않는다.
 */
export function removeNewUntracked(root, mark) {
  const top = fs.realpathSync(path.resolve(root));
  const removed = [];
  // 경로의 상위 폴더가 모두 작업 트리 안의 실제 폴더(링크 아님)인지
  const inside = (rel) => {
    if (!rel || rel.split('/').some((s) => s === '' || s === '.' || s === '..' || s === '.git')) return false;
    let cur = top;
    for (const seg of rel.split('/').slice(0, -1)) {
      cur = path.join(cur, seg);
      const s = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!s || !s.isDirectory()) return false;
    }
    return true;
  };
  for (const f of untrackedFiles(root)) {
    if (f.endsWith('/') || mark.paths.has(f) || !inside(f)) continue;
    const abs = path.join(top, f);
    const s = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!s || s.isDirectory()) continue;
    fs.unlinkSync(abs);
    removed.push(f);
  }
  const fresh = [...dirsOf(top)].filter((d) => !mark.paths.has(d));
  const ignored = ignoredSet(top, fresh);
  // 깊은 것부터 (같은 깊이는 이름순)
  const order = fresh.filter((d) => !ignored.has(d)).sort((a, b) => b.split('/').length - a.split('/').length || (a < b ? -1 : 1));
  for (const d of order) {
    if (!inside(d)) continue;
    const abs = path.join(top, d);
    const s = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!s || !s.isDirectory() || fs.readdirSync(abs).length) continue;
    fs.rmdirSync(abs);
    removed.push(`${d}/`);
  }
  return removed.sort();
}

/** 두 tree 사이에 바뀐 파일: [{ status, path }] */
export function changes(root, a, b) {
  if (a === b) return [];
  return git(root, ['diff', '--name-status', '--no-renames', '--no-ext-diff', a, b])
    .stdout.split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split('\t');
      return { status: status[0], path: rest.join('\t') };
    });
}

export function head(root) {
  const r = git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

export function branch(root) {
  const r = git(root, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

export function treeOf(root, commit) {
  if (!commit) return null;
  return git(root, ['rev-parse', `${commit}^{tree}`]).stdout.trim();
}

/** 원본 지문: HEAD·브랜치·index 항목의 해시·작업 트리 tree */
export function state(root, { exclude = [] } = {}) {
  const index = git(root, ['ls-files', '-s', '-z'], { env: { GIT_OPTIONAL_LOCKS: '0' } }).stdout;
  return { head: head(root), branch: branch(root), index: crypto.createHash('sha256').update(index).digest('hex'), tree: snapshot(root, { exclude }) };
}

/** 지문 차이 → [문장] (같으면 빈 배열). 작업 트리가 바뀌었으면 바뀐 파일도 적는다 */
export function stateDiff(root, a, b) {
  const out = [];
  if (a.head !== b.head) out.push(`HEAD가 바뀜 (${a.head?.slice(0, 10) ?? '없음'} → ${b.head?.slice(0, 10) ?? '없음'})`);
  if (a.branch !== b.branch) out.push(`브랜치가 바뀜 (${a.branch || '분리된 HEAD'} → ${b.branch || '분리된 HEAD'})`);
  if (a.index !== b.index) out.push('index가 바뀜');
  if (a.tree !== b.tree) {
    let files = '';
    try {
      files = `: ${changes(root, a.tree, b.tree).slice(0, 20).map((c) => `${c.status} ${c.path}`).join(', ')}`;
    } catch {} // 시작 tree 객체가 원본에서 정리됐으면 파일 목록 없이
    out.push(`작업 트리가 바뀜${files}`);
  }
  return out;
}

/** 저장소의 객체 형식 (sha1 | sha256). 알 수 없으면 오류 */
export function objectFormat(root) {
  const f = git(root, ['rev-parse', '--show-object-format']).stdout.trim();
  if (!/^sha(1|256)$/.test(f)) throw new Error(`저장소 객체 형식을 알 수 없음 (${f || '빈 출력'})`);
  return f;
}

export function commonDir(root) {
  return path.resolve(root, git(root, ['rev-parse', '--git-common-dir']).stdout.trim());
}

/**
 * 격리 사본: 원본을 복제(--no-checkout, 원격 제거)하고 작업 트리를 startTree로 채운 뒤 HEAD를 원본 HEAD 커밋에 분리한다.
 * startTree 객체가 복제에 없으면 원본 객체 저장소를 잠시 대체 저장소로 빌려 담는다. 원본의 info/exclude도 복사한다.
 */
export function createWorkspace(origin, dir, startTree) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(path.dirname(dir), ['clone', '-q', '--no-checkout', '--', origin, dir]);
  git(dir, ['remote', 'remove', 'origin'], { allowFail: true });
  if (git(dir, ['cat-file', '-e', `${startTree}^{tree}`], { allowFail: true }).status !== 0) {
    const alt = path.join(dir, '.git', 'objects', 'info', 'alternates');
    fs.writeFileSync(alt, `${path.join(commonDir(origin), 'objects')}\n`);
    const c = git(dir, ['commit-tree', startTree, '-m', 'logpose objects'], { env: ID_ENV }).stdout.trim();
    git(dir, ['update-ref', 'refs/logpose/objects', c]);
    git(dir, ['repack', '-a', '-d', '-q']);
    fs.rmSync(alt, { force: true });
  }
  const ex = path.join(commonDir(origin), 'info', 'exclude');
  if (fs.existsSync(ex)) {
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
    fs.copyFileSync(ex, path.join(dir, '.git', 'info', 'exclude'));
  }
  git(dir, ['read-tree', '-u', '--reset', startTree]);
  const h = head(origin);
  if (h) git(dir, ['update-ref', '--no-deref', 'HEAD', h]);
  for (const ref of git(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads']).stdout.split('\n').filter(Boolean)) {
    git(dir, ['update-ref', '-d', ref], { allowFail: true });
  }
  return { head: h };
}

export function commitTree(root, tree, parents, message) {
  const args = ['commit-tree', tree, ...parents.filter(Boolean).flatMap((p) => ['-p', p]), '-m', message];
  return git(root, args, { env: ID_ENV }).stdout.trim();
}

export function updateRef(root, ref, sha) {
  git(root, ['update-ref', ref, sha]);
}

export function refSha(root, ref) {
  const r = git(root, ['rev-parse', '--verify', '-q', ref], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** a → b 바이너리 패치 (Buffer) */
export function diffPatch(root, a, b) {
  if (a === b) return Buffer.alloc(0);
  return git(root, ['diff', '--binary', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', a, b], { raw: true }).stdout;
}

/** 패치를 작업 트리에만 적용 (index·HEAD 불변). 실패하면 { ok:false, error } */
export function applyPatch(root, patch, { check = false } = {}) {
  if (!patch?.length) return { ok: true };
  const r = git(root, ['apply', '--binary', '--whitespace=nowarn', ...(check ? ['--check'] : []), '-'], {
    input: patch,
    allowFail: true,
    env: { GIT_OPTIONAL_LOCKS: '0' },
  });
  return r.status === 0 ? { ok: true } : { ok: false, error: String(r.stderr || r.stdout).trim() };
}

/** 격리 사본의 ref를 원본의 브랜치로 가져온다 (현재 브랜치·HEAD·index·작업 트리는 그대로) */
export function fetchBranch(origin, ws, srcRef, dstRef) {
  git(origin, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--', ws, `${srcRef}:${dstRef}`]);
}

/**
 * src 저장소의 ref(예: refs/logpose/start) 상태를 dir에 별도 사본으로 펼친다: 새 저장소에 그 ref만 가져와 작업 트리와 index를 ref의 tree로 채운다.
 * HEAD는 headCommit(작업 생성 때 원본 HEAD 커밋)에 분리한다: 격리 사본처럼 HEAD 대비 index 차이가 작업 생성 전 바뀐 파일이 되게.
 * headCommit이 없으면(시작 커밋이 없는 저장소) HEAD도 커밋이 없는 상태로 둔다. headCommit 객체가 ref를 따라 오지 않았으면 이 사본으로 따로 가져온다.
 * src는 읽기만 한다(가져오기는 src 쪽에 아무것도 쓰지 않는다). src의 info/exclude도 복사한다. dir에 있던 것은 지운다.
 * 새 저장소는 src와 같은 객체 형식(sha1·sha256)으로 만든다: git 기본 형식이 달라도 src의 객체를 가져올 수 있게.
 */
export function checkoutCopy(src, dir, ref, headCommit = null) {
  const format = objectFormat(src);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['-c', 'init.defaultBranch=main', 'init', '-q', `--object-format=${format}`]);
  git(dir, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--', src, `+${ref}:${ref}`]);
  const ex = path.join(commonDir(src), 'info', 'exclude');
  if (fs.existsSync(ex)) {
    fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
    fs.copyFileSync(ex, path.join(dir, '.git', 'info', 'exclude'));
  }
  git(dir, ['read-tree', '-u', '--reset', ref]);
  if (!headCommit) return; // HEAD는 init 그대로(아직 커밋이 없는 브랜치)
  if (git(dir, ['cat-file', '-e', `${headCommit}^{commit}`], { allowFail: true }).status !== 0) {
    git(dir, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--', src, `+${headCommit}:refs/logpose/base`]);
  }
  git(dir, ['update-ref', '--no-deref', 'HEAD', headCommit]);
}
