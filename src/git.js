// git 도우미 (v1 src/git.js에서 v2에 필요한 것만).
// 원본 저장소에는 객체(blob·tree·commit)와 가져오기 때의 브랜치·작업 트리 외에는 쓰지 않는다: 스냅숏은 임시 index 파일로 만든다.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { samePath } from './platform.js';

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
 * 파일의 작업 트리 내용. exclude: 넣지 않을 저장소 상대 경로(그 아래 index 항목도 뺀다).
 * 무시 규칙에 걸린 exclude 경로는 add의 제외 pathspec으로 주지 않는다: git add가 무시된 경로를 가리키는 pathspec을 오류로 본다.
 * 그 아래 미추적 파일은 어차피 add -A가 올리지 않고, index 항목은 뒤의 rm --cached가 임시 index에서 뺀다(원본 index는 그대로).
 * withIgnored: 무시 규칙에 걸린 미추적 파일도 경로와 내용으로 넣는다(add -f, 임시 index에만). 계획 호출 전후 비교용 — exclude와 함께 쓰지 않는다.
 *   그 내용은 이 저장소의 객체로 저장된다(격리 사본에서만 쓴다).
 */
export function snapshot(root, { exclude = [], withIgnored = false } = {}) {
  if (withIgnored && exclude.length) throw new Error('snapshot: withIgnored와 exclude를 함께 쓸 수 없음');
  return withIndexCopy(root, (env) => {
    // 임시 index에서만 assume-unchanged 표시(소문자 태그)를 지운다: add -A가 그 파일의 실제 작업 트리 내용을 보게
    const assumed = git(root, ['ls-files', '-v', '-z'], { env }).stdout.split('\0').filter((l) => /^[a-z] /.test(l));
    if (assumed.length) git(root, ['update-index', '--no-assume-unchanged', '-z', '--stdin'], { env, input: assumed.map((l) => `${l.slice(2)}\0`).join('') });
    if (withIgnored) {
      git(root, ['add', '-A', '-f', '--', '.'], { env });
      return git(root, ['write-tree'], { env }).stdout.trim();
    }
    const ignored = ignoredSet(root, exclude, { noIndex: true });
    git(root, ['add', '-A', '--', '.', ...exclude.filter((p) => !ignored.has(p)).map((p) => `:(exclude,literal)${p}`)], { env });
    // -f: 임시 index에서만 빼므로, 스테이징 내용이 HEAD·작업 트리와 달라도(git rm의 안전 검사) 뺀다
    if (exclude.length) git(root, ['rm', '-r', '-f', '-q', '--cached', '--ignore-unmatch', '--',...exclude.map((p) => `:(literal)${p}`)], { env });
    return git(root, ['write-tree'], { env }).stdout.trim();
  });
}

const NOLOCK = { env: { GIT_OPTIONAL_LOCKS: '0' } };
const zsplit = (s) => s.split('\0').filter(Boolean);
/** 무시 규칙에 걸리지 않는 미추적 파일 (저장소 상대 경로. 미추적 중첩 저장소는 `dir/`) */
const untrackedFiles = (root) => zsplit(git(root, ['ls-files', '--others', '--exclude-standard', '-z'], NOLOCK).stdout);

const BATCH = 64; // 한 번에 띄우는 lstat 수 (스레드 풀을 혼자 차지하지 않게)
const cmpKey = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 항목 하나의 서명(메타데이터만, 파일 내용은 읽지 않는다): 'd:<권한>'(폴더) | 'l:<링크 대상>' | 'f:<크기>:<수정 시각 ns>:<권한>' | 'o:<권한>'(그 밖).
 * 링크는 따라가지 않는다. 폴더의 수정 시각은 넣지 않는다(새 캐시를 만들고 지우기만 해도 바뀐다)
 */
async function sigOf(abs) {
  const s = await fs.promises.lstat(abs, { bigint: true });
  const mode = (s.mode & 0o7777n).toString(8);
  if (s.isDirectory()) return `d:${mode}`;
  if (s.isSymbolicLink()) return `l:${await fs.promises.readlink(abs)}`;
  if (s.isFile()) return `f:${s.size}:${s.mtimeNs}:${mode}`;
  return `o:${mode}`;
}
const isDirSig = (sig) => sig.startsWith('d:');

/**
 * 작업 트리에 지금 있는 모든 파일·링크·폴더 (무시 규칙·추적 여부와 무관) → Promise<Map(저장소 상대 경로 → 서명)>.
 * `.git`(폴더·파일, 어느 깊이든)은 넣지 않고, 심볼릭 링크는 따라 들어가지 않는다.
 * 비동기로 조금씩(lstat BATCH개씩) 걸어 수백 MB~수 GB의 무시된 폴더가 있어도 그동안 이벤트 루프(서버 응답)를 막지 않는다.
 */
export async function inventory(root) {
  const top = path.resolve(root);
  const out = new Map();
  const walk = async (rel) => {
    let ents;
    try {
      ents = await fs.promises.readdir(rel ? path.join(top, rel) : top);
    } catch (e) {
      if (rel && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return; // 걷는 사이 없어진 폴더
      throw e;
    }
    const names = ents.filter((n) => n !== '.git');
    const dirs = [];
    for (let i = 0; i < names.length; i += BATCH) {
      const part = names.slice(i, i + BATCH).map((n) => (rel ? `${rel}/${n}` : n));
      const sigs = await Promise.all(part.map((p) => sigOf(path.join(top, p)).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)))));
      part.forEach((p, j) => {
        if (sigs[j] === null) return;
        out.set(p, sigs[j]);
        if (isDirSig(sigs[j])) dirs.push(p);
      });
    }
    for (const d of dirs) await walk(d);
  };
  await walk('');
  return out;
}

/**
 * 호출 전 inventory와 지금을 비교해 기존 항목 중 바뀌거나(종류·크기·수정 시각·권한·링크 대상) 없어진 것 → Promise<[{ status: 'M'|'D', path, key }]> (경로순).
 * path는 기존 항목이 폴더면 `dir/`, key는 inventory의 경로 그대로. 새로 생긴 항목·무시 여부만 달라진 것은 넣지 않는다.
 */
export async function inventoryChanges(root, inv) {
  const now = await inventory(root);
  const out = [];
  for (const [p, sig] of inv) {
    const cur = now.get(p) ?? null;
    if (cur === sig) continue;
    out.push({ status: cur === null ? 'D' : 'M', path: isDirSig(sig) ? `${p}/` : p, key: p });
  }
  return out.sort((a, b) => cmpKey(a.key, b.key));
}

/**
 * 명령 실행 전 표시(정리 기준): 작업 트리에 있는 모든 경로(무시 규칙·추적 여부·항목 종류와 무관). removeNewUntracked가 이것과 비교한다.
 * → Promise<{ paths: Set, inv: inventory }>. inv(메타데이터 서명)는 호출 뒤 기존 항목 변경 검사에 쓴다. 저장·복구용으로 markToJson·markFromJson을 쓴다(경로만).
 */
export async function callMark(root) {
  const inv = await inventory(root);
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

/** 무시 규칙에 걸리는 경로(자신 또는 상위 폴더가 걸림) 집합. noIndex: 추적 여부와 무관하게 무시 규칙만 본다 */
function ignoredSet(root, paths, { noIndex = false } = {}) {
  if (!paths.length) return new Set();
  const r = git(root, ['check-ignore', ...(noIndex ? ['--no-index'] : []), '-z', '--stdin'], { ...NOLOCK, input: paths.map((p) => `${p}\0`).join(''), allowFail: true });
  if (r.status !== 0 && r.status !== 1) throw new Error(`git check-ignore 실패: ${String(r.stderr).trim()}`);
  return new Set(zsplit(r.stdout));
}

/**
 * 표시 뒤 새로 생긴, 무시 규칙에 걸리지 않는 미추적 항목을 지운다. → Promise<실제로 지운 경로 목록(정렬, 폴더는 `dir/`)>
 * - 파일·링크: git이 지금 무시 규칙 밖 미추적으로 보고하고 표시 때 없던 경로만 하나씩 지운다(심볼릭 링크는 따라가지 않고 링크 자체를 지운다).
 *   미추적 중첩 저장소(`dir/`)는 지우지 않는다.
 * - 폴더: 표시 때 없던, 무시 규칙에 걸리지 않는 폴더를 깊은 것부터 비어 있을 때만 지운다. 무시된 파일·폴더가 남아 있으면
 *   그 폴더와 상위 폴더는 그대로 둔다.
 * - 표시 때 있던 경로(무시 규칙이 바뀌어 지금은 무시되지 않거나 항목 종류가 바뀌었어도), 추적 파일, 무시 규칙에 걸린 것,
 *   작업 트리 밖(상위 폴더가 링크로 바뀐 경우 포함)은 건드리지 않는다.
 */
export async function removeNewUntracked(root, mark) {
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
  const fresh = [...(await inventory(top))].filter(([p, sig]) => isDirSig(sig) && !mark.paths.has(p)).map(([p]) => p);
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
  // -z: 따옴표·역슬래시가 든 이름도 원래 글자 그대로 받는다 (상태와 경로가 번갈아 온다)
  const f = zsplit(git(root, ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', a, b]).stdout);
  const out = [];
  for (let i = 0; i + 1 < f.length; i += 2) out.push({ status: f[i][0], path: f[i + 1] });
  return out;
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

// 줄바꿈 변환 설정: 사본이 원본과 같은 줄바꿈으로 작업 트리를 펼치게 원본의 유효 값을 사본 설정에 복사한다
const EOL_KEYS = ['core.autocrlf', 'core.eol'];

/**
 * src의 유효(전역·시스템·저장소 설정을 합친) 줄바꿈 설정을 dir 저장소 설정에 쓴다. 값이 없는 것은 쓰지 않는다.
 * Git for Windows 기본(core.autocrlf=true)이든 원본 저장소만의 설정이든, 사본의 손대지 않은 파일이 원본과 같은 바이트가 된다.
 * 스냅숏·diff·apply는 git의 변환을 그대로 쓰므로 tree(내용)는 원본과 같다
 */
export function copyEolConfig(src, dir) {
  for (const k of EOL_KEYS) {
    const r = git(src, ['config', '--get', k], { allowFail: true });
    const v = r.status === 0 ? r.stdout.trim() : '';
    if (v) git(dir, ['config', k, v]);
  }
}

/**
 * 격리 사본: 원본을 복제(--no-checkout, 원격 제거)하고 작업 트리를 startTree로 채운 뒤 HEAD를 원본 HEAD 커밋에 분리한다.
 * 작업 트리를 펼치기 전에 원본의 줄바꿈 설정(core.autocrlf·core.eol)을 복사한다.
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
  copyEolConfig(origin, dir);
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
  copyEolConfig(src, dir);
  git(dir, ['read-tree', '-u', '--reset', ref]);
  if (!headCommit) return; // HEAD는 init 그대로(아직 커밋이 없는 브랜치)
  if (git(dir, ['cat-file', '-e', `${headCommit}^{commit}`], { allowFail: true }).status !== 0) {
    git(dir, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--', src, `+${headCommit}:refs/logpose/base`]);
  }
  git(dir, ['update-ref', '--no-deref', 'HEAD', headCommit]);
}

/** tree의 모든 파일 항목: Map(경로 → { mode, sha }) */
function treeEntries(root, tree) {
  const out = new Map();
  for (const rec of zsplit(git(root, ['ls-tree', '-r', '-z', '--full-tree', tree]).stdout)) {
    const tab = rec.indexOf('\t');
    const [mode, , sha] = rec.slice(0, tab).split(' ');
    out.set(rec.slice(tab + 1), { mode, sha });
  }
  return out;
}

const blob = (root, sha) => git(root, ['cat-file', 'blob', sha], { raw: true }).stdout;
const sameEntry = (a, b) => (a === null && b === null) || (!!a && !!b && a.mode === b.mode && a.sha === b.sha);

/**
 * rel의 상위 폴더가 모두 사본 안의 진짜 폴더인가(아직 없는 것은 괜찮다). 상위가 심볼릭 링크나 파일이면 false:
 * 그 아래 경로를 쓰거나 지우면 링크 너머(원본 저장소일 수 있다)의 파일을 건드린다
 */
function parentsReal(root, rel) {
  let cur = root;
  for (const seg of rel.split('/').slice(0, -1)) {
    cur = path.join(cur, seg);
    const s = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!s) return true;
    if (!s.isDirectory()) return false;
  }
  return true;
}

/** 작업 트리의 한 경로를 tree 항목대로 쓴다. 일반 파일은 그 경로의 Git 변환(줄바꿈·인코딩)을 따라 펼친다(cat-file --filters) */
function writeEntry(root, rel, e) {
  if (!parentsReal(root, rel)) throw new Error(`상위 경로가 폴더가 아니라 쓰지 않음 (${rel})`);
  const abs = path.join(root, ...rel.split('/'));
  fs.rmSync(abs, { force: true, recursive: false });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (e.mode === '120000') {
    fs.symlinkSync(blob(root, e.sha).toString('utf8'), abs);
    return;
  }
  const data = git(root, ['cat-file', '--filters', `--path=${rel}`, e.sha], { raw: true }).stdout;
  fs.writeFileSync(abs, data);
  if (e.mode === '100755') fs.chmodSync(abs, 0o755);
}

const isFileMode = (m) => m === '100644' || m === '100755';
/** 대소문자(와 유니코드 정규화)만 다른 이름을 같은 파일로 보는 사본인가: git이 저장소를 만들 때 파일 시스템을 보고 적어 둔 값 */
const ignoresCase = (root) => git(root, ['config', '--type=bool', '--get', 'core.ignorecase'], { allowFail: true }).stdout.trim() === 'true';
const foldPath = (p) => p.normalize('NFC').toLowerCase();

/**
 * 한 파일의 버전들(vs: [{ name, e }])을 시작 상태(b: 항목 | null) 기준으로 차례로 줄 단위로 합친다(`git merge-file`, 모든 git 버전에서 동작).
 * 합친 내용은 저장소 안의 형식(blob)으로 저장한다: 쓸 때 다른 파일과 똑같이 그 경로의 Git 변환을 거치게.
 * → { e: tree 항목, clash(충돌 표식이 남았나) } | null(줄 단위로 합칠 수 없음: 링크·바이너리·속성으로 병합을 막은 파일)
 */
function mergeText(root, rel, b, vs) {
  if (vs.some((v) => !isFileMode(v.e.mode))) return null;
  const attr = zsplit(git(root, ['check-attr', '-z', 'merge', '--', rel]).stdout)[2];
  if (attr === 'unset') return null;
  const baseData = b ? blob(root, b.sha) : Buffer.alloc(0);
  const datas = vs.map((v) => blob(root, v.e.sha));
  if ([baseData, ...datas].some((d) => d.includes(0))) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'logpose-merge-'));
  try {
    const f = (n) => path.join(tmp, n);
    fs.writeFileSync(f('base'), baseData);
    let cur = datas[0];
    let clash = false;
    for (let k = 1; k < datas.length; k++) {
      fs.writeFileSync(f('a'), cur);
      fs.writeFileSync(f('b'), datas[k]);
      const label = vs.slice(0, k).map((v) => v.name).join('+');
      const r = git(tmp, ['merge-file', '-p', '-L', `팀 ${label}`, '-L', '시작 상태', '-L', `팀 ${vs[k].name}`, f('a'), f('base'), f('b')], { raw: true, allowFail: true });
      if (r.status < 0 || r.status > 127) throw new Error(`git merge-file 실패 (${rel}): ${String(r.stderr).trim()}`);
      if (r.status > 0) clash = true;
      cur = r.stdout;
    }
    // 실행 권한: 시작 상태에서 바꾼 팀의 것(한쪽만 바꿨으면 그쪽). 둘 다 새로 만든 파일이면 실행 권한이 있는 쪽
    const mode = vs.map((v) => v.e.mode).find((m) => m !== (b?.mode ?? '100644')) ?? vs[0].e.mode;
    return { e: { mode, sha: git(root, ['hash-object', '-w', '--stdin'], { input: cur }).stdout.trim() }, clash };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * 팀들의 최종 tree를 시작 tree(base) 기준으로 root의 작업 트리에 파일 단위 3원 병합한다(root 작업 트리는 base 상태이거나, 같은 병합을 하다 끊긴 상태여야 한다).
 * teams: [{ name, tree }] (tree 객체는 root 저장소에 있어야 한다).
 * - 한 팀만 바꾼 파일, 여러 팀이 똑같이 바꾼 파일: 그 내용 그대로.
 * - 여러 팀이 다르게 바꾼 텍스트 파일: 줄 단위로 합친다(mergeText). 합쳐지지 않은 곳은 충돌 표식을 남긴다(kind content | add).
 * - 한 팀은 지우고 다른 팀은 바꾼 파일(delete): 바꾼 쪽을 두고(둘 이상이면 그들끼리 합치고) 충돌로 넘긴다. 합칠 수 없는 파일(binary)은 첫 팀의 내용을 두고 충돌로.
 * - 대소문자만 다른 이름(case): 이름을 구별하지 않는 사본에서는 같은 파일이다. 한 이름으로 모아 합치고 충돌로 넘긴다(paths에 원래 이름들).
 * - byproduct(경로)가 true인 새 파일을 팀마다 다르게 만들었으면(검사 산출물) 충돌로 보지 않고 뺀다(dropped).
 * - 폴더를 파일로(또는 파일을 폴더로) 바꾼 변경: 지울 경로를 깊은 것부터 먼저 지우고 비게 된 폴더를 걷어 낸 뒤 새 파일을 쓴다.
 *   그 자리 아래에 다른 팀이 바꾸거나 남긴 경로가 있으면 폴더를 재귀로 지우지 않고(폴더 쪽을 두고) 그 파일을 충돌(dir)로 넘긴다.
 * 상위 폴더가 심볼릭 링크인 경로는 쓰지도 지우지도 않는다(링크 너머를 건드리지 않는다).
 * → { files: [{ path, teams }](바뀐 경로와 바꾼 팀), conflicts: [{ path, kind, teams, paths? }], gone: [합친 결과에 없는 경로], dropped: [뺀 산출물] }
 */
export function mergeTrees(root, base, teams, { byproduct = () => false } = {}) {
  const baseMap = treeEntries(root, base);
  const by = new Map();
  for (const t of teams) {
    const entries = treeEntries(root, t.tree);
    for (const c of changes(root, base, t.tree)) {
      if (!by.has(c.path)) by.set(c.path, []);
      by.get(c.path).push({ team: t.name, e: entries.get(c.path) ?? null });
    }
  }
  const files = [];
  const dropped = [];
  const conflicts = new Map();
  // 경로마다 합친 결과를 먼저 정하고(want: tree 항목 | null), 쓰기는 끝에 지우기 → 쓰기 순서로 한다
  const want = new Map();
  for (const [rel, vs] of [...by].sort(([a], [b]) => cmpKey(a, b))) {
    const names = vs.map((v) => v.team);
    const b = baseMap.get(rel) ?? null;
    const same = vs.every((v) => sameEntry(v.e, vs[0].e));
    if (!same && !b && byproduct(rel)) {
      dropped.push(rel);
      continue;
    }
    files.push({ path: rel, teams: names });
    if (same) {
      want.set(rel, vs[0].e);
      continue;
    }
    const alive = vs.filter((v) => v.e);
    const m = mergeText(root, rel, b, alive.map((v) => ({ name: v.team, e: v.e })));
    want.set(rel, m?.e ?? alive[0].e);
    const kind = alive.length < vs.length ? 'delete' : !m ? 'binary' : m.clash ? (b ? 'content' : 'add') : null;
    if (kind) conflicts.set(rel, { path: rel, kind, teams: names });
  }
  const final = (rel) => (want.has(rel) ? want.get(rel) : (baseMap.get(rel) ?? null));
  // 대소문자만 다른 이름: 이 사본의 디스크에서는 한 파일이라 나중에 쓴 쪽이 앞의 것을 덮는다. 한 이름으로 모은다
  if (ignoresCase(root)) {
    const groups = new Map();
    for (const rel of new Set([...want.keys(), ...baseMap.keys()])) {
      if (!final(rel)) continue;
      const k = foldPath(rel);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(rel);
    }
    for (const rels of groups.values()) {
      if (rels.length < 2 || rels.every((r) => baseMap.has(r))) continue; // 시작 상태부터 그랬으면 그대로
      rels.sort(cmpKey);
      const who = (r) => (by.get(r) ?? []).map((v) => v.team);
      const keep = rels.find((r) => baseMap.has(r)) ?? rels[0];
      const m = mergeText(root, keep, null, rels.map((r) => ({ name: who(r).join('+') || '시작 상태', e: final(r) })));
      const e = m?.e ?? final(keep);
      for (const r of rels) {
        want.set(r, r === keep ? e : null);
        conflicts.delete(r);
      }
      conflicts.set(keep, { path: keep, kind: 'case', teams: [...new Set(rels.flatMap(who))], paths: rels });
    }
  }
  // 파일 대 폴더: 합친 결과에서 파일로 남을 경로 아래에 남는 경로(바뀐 것이든 시작 상태 그대로든)가 있으면 폴더 쪽을 두고 그 파일을 충돌로
  const kids = new Map(); // 파일 경로 → 그 아래 남는 경로를 바꾼 팀
  for (const rel of new Set([...want.keys(), ...baseMap.keys()])) {
    if (!final(rel)) continue;
    const parts = rel.split('/');
    for (let k = 1; k < parts.length; k++) {
      const up = parts.slice(0, k).join('/');
      if (!final(up)) continue;
      if (!kids.has(up)) kids.set(up, new Set());
      for (const v of by.get(rel) ?? []) kids.get(up).add(v.team);
    }
  }
  for (const [up, who] of kids) {
    const names = [...new Set([...(by.get(up) ?? []).map((v) => v.team), ...who])];
    conflicts.set(up, { path: up, kind: 'dir', teams: names });
    // 시작 상태에서 파일이었으면 그 파일은 지운다(폴더 쪽이 자리를 쓴다)
    want.set(up, null);
  }
  // 지우기: 깊은 경로부터, 비게 된 폴더도 걷어 낸다(재귀 삭제 없이). 합치다 끊겨 다시 할 때는 상위가 이미 파일이나 링크로 바뀌어 있을 수 있다
  const depth = (p) => p.split('/').length;
  const gone = [...want].filter(([, e]) => !e).map(([rel]) => rel);
  for (const rel of [...gone].sort((a, b) => depth(b) - depth(a) || cmpKey(b, a))) {
    if (!parentsReal(root, rel)) continue;
    const abs = path.join(root, ...rel.split('/'));
    const s = lstatGone(abs);
    if (s && !s.isDirectory()) fs.rmSync(abs, { force: true });
    for (let d = path.dirname(abs); d !== root && d.startsWith(root); d = path.dirname(d)) {
      try {
        fs.rmdirSync(d);
      } catch {
        break; // 비어 있지 않거나 없음
      }
    }
  }
  // 쓰기: 다른 파일의 변환을 정하는 .gitattributes를 먼저, 그다음 얕은 경로부터
  const attrs = (p) => (path.posix.basename(p) === '.gitattributes' ? 0 : 1);
  for (const [rel, e] of [...want].filter(([, x]) => x).sort(([a], [b]) => attrs(a) - attrs(b) || depth(a) - depth(b) || cmpKey(a, b))) writeEntry(root, rel, e);
  return { files, conflicts: [...conflicts.values()].sort((a, b) => cmpKey(a.path, b.path)), gone, dropped };
}

/** 작업 트리 경로의 lstat. 없거나 상위 경로가 파일로 바뀌어 하위 경로가 사라졌으면(ENOTDIR) null, 그 밖의 오류는 그대로 */
function lstatGone(abs) {
  try {
    return fs.lstatSync(abs, { throwIfNoEntry: false }) ?? null;
  } catch (e) {
    if (e.code === 'ENOTDIR') return null;
    throw e;
  }
}

/** 디스크의 실제 이름이 rel과 (대소문자까지) 같은가. 이름을 구별하지 않는 사본에서 다른 이름의 같은 파일을 두 번 올리지 않게 */
function sameNameOnDisk(root, rel, dirs) {
  let cur = root;
  for (const seg of rel.split('/')) {
    if (!dirs.has(cur)) dirs.set(cur, new Set(fs.readdirSync(cur).map((n) => n.normalize('NFC'))));
    if (!dirs.get(cur).has(seg.normalize('NFC'))) return false;
    cur = path.join(cur, seg);
  }
  return true;
}

/** 작업 트리의 그 파일이 t(유닉스 ms) 뒤에 쓰였나 (수정 시각) */
export function writtenSince(root, rel, t) {
  const s = lstatGone(path.join(root, ...rel.split('/')));
  return !!s && s.mtimeMs > t;
}

/**
 * 합친 결과에 채택된 경로를 root의 index에 반영한다: 지금 파일·링크면 무시 규칙과 관계없이 올리고(update-index --add, 그 자리의 폴더 항목은
 * --replace로 바꾼다), 사라졌으면(상위가 파일·링크로 바뀐 경우 포함) index에서 뺀다. 폴더가 된 경로는 건드리지 않는다(스냅숏의 add -A가 그 아래 비무시 파일을 올린다).
 * 주어진 경로만 다룬다: 무시된 작업 산출물은 함께 담지 않는다. 스냅숏은 이 index의 복사본에서 시작하므로 이후 수정·삭제도 그대로 반영된다
 */
export function stagePaths(root, paths) {
  const fold = ignoresCase(root);
  const dirs = new Map();
  const add = [];
  const drop = [];
  for (const rel of new Set(paths)) {
    const s = parentsReal(root, rel) ? lstatGone(path.join(root, ...rel.split('/'))) : null;
    if (!s || (fold && !sameNameOnDisk(root, rel, dirs))) drop.push(rel);
    else if (!s.isDirectory()) add.push(rel);
  }
  const z = (xs) => xs.map((p) => `${p}\0`).join('');
  // 뺄 것은 디스크를 보지 않고 index에서만 뺀다(--remove는 링크 너머 경로를 오류로 본다)
  if (drop.length) git(root, ['update-index', '--force-remove', '-z', '--stdin'], { input: z(drop) });
  if (add.length) git(root, ['update-index', '--add', '--replace', '-z', '--stdin'], { input: z(add) });
}

/**
 * 충돌 해결 뒤 합치기의 충돌 표식이 남은 파일(경로 목록). 충돌 파일뿐 아니라 시작 상태에서 바뀐 모든 파일을 본다(표식째 다른 파일로 옮긴 경우).
 * 시작 상태나 팀의 결과에 원래 있던 표식 모양의 줄은 세지 않는다. 표식 가운데 줄(=======)은 문서 제목 밑줄일 수 있어 충돌 파일에서 원래보다 늘었을 때만.
 * base: 시작 tree, trees: 팀들의 tree, paths: 충돌 파일. 내용은 저장소 안의 형식으로 본다(UTF-16 등으로 펼친 파일도)
 */
export function conflictMarked(root, { base, trees, paths }) {
  const cur = snapshot(root);
  const now = treeEntries(root, cur);
  const [start, ...olds] = [base, ...trees].map((t) => treeEntries(root, t));
  const text = (e) => (e && isFileMode(e.mode) ? blob(root, e.sha).toString('utf8') : '');
  const marks = (s) => (s.match(/^(?:<{7}|\|{7}|>{7})(?: .*)?$/gm) || []).map((l) => l.trimEnd());
  const seps = (s) => (s.match(/^={7}\r?$/gm) || []).length;
  const versions = (rel) => [start, ...olds].map((m) => text(m.get(rel)));
  const known = new Set(paths.flatMap(versions).flatMap(marks));
  const conflicted = new Set(paths);
  return changes(root, base, cur)
    .map((c) => c.path)
    .filter((rel) => {
      const e = now.get(rel);
      if (!e || olds.some((m) => sameEntry(m.get(rel) ?? null, e))) return false;
      const s = text(e);
      const own = versions(rel);
      const ok = new Set([...known, ...own.flatMap(marks)]);
      if (marks(s).some((l) => !ok.has(l))) return true;
      if (!conflicted.has(rel)) return false;
      const [n0, ...ns] = own.map(seps);
      return seps(s) > n0 + ns.reduce((sum, n) => sum + Math.max(0, n - n0), 0);
    });
}

/**
 * dir이 저장소의 최상위 폴더 자체인지 (정규화한 실제 경로로 비교). 사라진 원본 자리에 빈 폴더가 남아 상위 저장소가 잡히는 경우를 거른다.
 * 경로를 확인할 수 없으면 false
 */
export function isRepoRoot(dir) {
  if (!dir) return false;
  try {
    const top = toplevel(dir);
    return !!top && samePath(fs.realpathSync(top), fs.realpathSync(dir));
  } catch {
    return false;
  }
}

/**
 * 정리할 때 원본의 가져오기 브랜치를 지워도 되는지. 기준은 원본의 현재 HEAD 하나다(브랜치의 upstream 설정과 관계없이 HEAD의 조상이면 합쳐짐).
 * 원본은 읽기만 한다. 미리 보기와 삭제 직전 검사가 같은 이 판정을 쓴다.
 * → null(브랜치 없음) | { ok: true, sha, head } | { ok: false, reason }
 * 심볼릭 참조면(다른 브랜치를 가리키면), 어느 작업 트리에든 체크아웃돼 있으면, 작업 트리를 확인할 수 없으면, 또는 HEAD에 합쳐지지 않았거나 확인할 수 없으면 지우지 않는다.
 */
export function branchDeletable(root, name) {
  const ref = `refs/heads/${name}`;
  // 커밋을 조회하기 전에: 심볼릭 참조면 rev-parse가 대상 브랜치의 커밋을 주므로 그 판정으로 지우면 안 된다
  const sym = git(root, ['symbolic-ref', '-q', ref], { ...NOLOCK, allowFail: true });
  if (sym.status === 0) return { ok: false, reason: `심볼릭 참조라 지우지 않음 (${ref} → ${sym.stdout.trim()})` };
  if (sym.status !== 1) return { ok: false, reason: `심볼릭 참조인지 확인할 수 없음: ${String(sym.stderr).trim()}` };
  const sha = refSha(root, ref);
  if (!sha) return null;
  if (branch(root) === ref) return { ok: false, reason: '원본에서 지금 체크아웃된 브랜치' };
  const wt = git(root, ['worktree', 'list', '--porcelain'], { ...NOLOCK, allowFail: true });
  if (wt.status !== 0) return { ok: false, reason: `작업 트리를 확인할 수 없음: ${String(wt.stderr).trim()}` };
  for (const block of wt.stdout.split('\n\n')) {
    const lines = block.split('\n');
    if (lines.includes(`branch ${ref}`)) return { ok: false, reason: `다른 작업 트리(${lines[0].replace(/^worktree /, '')})에 체크아웃된 브랜치` };
  }
  const h = head(root);
  const cur = branch(root)?.replace(/^refs\/heads\//, '') || '분리된 HEAD';
  if (!h) return { ok: false, reason: `원본의 현재 HEAD(${cur})에 커밋이 없어 합쳐졌는지 알 수 없음` };
  const r = git(root, ['merge-base', '--is-ancestor', sha, h], { ...NOLOCK, allowFail: true });
  if (r.status === 1) return { ok: false, reason: `원본의 현재 HEAD(${cur})에 합쳐지지 않음` };
  if (r.status !== 0) return { ok: false, reason: `합쳐졌는지 확인할 수 없음: ${String(r.stderr).trim()}` };
  return { ok: true, sha, head: h };
}

/**
 * 원본의 브랜치 하나를 끝 커밋이 아직 sha일 때만 지운다(`update-ref -d`의 이전 값 확인: 그새 바뀌었으면 git이 거부하고 브랜치는 남는다).
 * 합쳐졌는지는 부르는 쪽이 branchDeletable로 바로 앞에서 확인한다(`git branch -d`는 upstream이 있으면 HEAD 대신 upstream을 보므로 쓰지 않는다).
 * --no-deref: 검사 뒤 그 이름이 심볼릭 참조로 바뀌었어도 가리키는 다른 브랜치를 따라가 지우지 않는다.
 * 지운 뒤 그 브랜치의 설정(branch.<name>.*)도 지운다(`git branch -d`와 같게). 현재 브랜치·작업 트리·index·HEAD는 그대로 → { ok, error? }
 */
export function deleteBranchAt(root, name, sha) {
  const r = git(root, ['update-ref', '--no-deref', '-d', `refs/heads/${name}`, sha], { allowFail: true, env: { LC_ALL: 'C' } });
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout).trim() };
  git(root, ['config', '--remove-section', `branch.${name}`], { allowFail: true });
  return { ok: true };
}
