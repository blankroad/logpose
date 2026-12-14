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
    clearAssumeUnchanged(root, env);
    git(root, ['add', '-A', '--', '.', ...exclude.map((p) => `:(exclude,literal)${p}`)], { env });
    return git(root, ['write-tree'], { env }).stdout.trim();
  });
}

const zsplit = (s) => String(s).split('\0').filter(Boolean);
const zinput = (paths) => `${paths.join('\0')}\0`;

/** 임시 index에서 assume-unchanged 표시를 지운다: add -A가 그 파일의 실제 작업 트리 내용을 보게 (저장소 index의 표시는 그대로) */
function clearAssumeUnchanged(root, env) {
  const paths = zsplit(git(root, ['ls-files', '-v', '-z'], { env }).stdout)
    .filter((l) => /^[a-z] /.test(l)) // 소문자 태그 = assume-unchanged
    .map((l) => l.slice(2));
  if (paths.length) git(root, ['update-index', '--no-assume-unchanged', '-z', '--stdin'], { env, input: zinput(paths) });
}

/**
 * 지금 index 내용: { tree, unmerged }. 충돌(단계 1~3) 항목은 unmerged [[경로, "모드 sha 단계 …"], …](경로순)로 따로 두고,
 * 나머지(단계 0)로 tree를 만든다. 경로를 객체 키로 쓰지 않는다(__proto__ 같은 이름이 사라지지 않게).
 */
export function indexInfo(root) {
  return withIndexCopy(root, (env) => {
    const m = new Map();
    for (const line of zsplit(git(root, ['ls-files', '-u', '-z'], { env }).stdout)) {
      const tab = line.indexOf('\t');
      const p = line.slice(tab + 1);
      m.set(p, m.has(p) ? `${m.get(p)} ${line.slice(0, tab)}` : line.slice(0, tab));
    }
    const unmerged = [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    if (unmerged.length) git(root, ['update-index', '--force-remove', '-z', '--stdin'], { env, input: zinput(unmerged.map((e) => e[0])) });
    const r = git(root, ['write-tree'], { env, allowFail: true });
    return { tree: r.status === 0 ? r.stdout.trim() : null, unmerged };
  });
}

/** 지문의 충돌 항목 → Map(경로 → 내용). 배열 형식, 없으면 빈 Map */
const unmergedMap = (u) => new Map(Array.isArray(u) ? u : []);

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

/** 사용자 index의 서명 (index 파일을 다시 쓰지 않는 읽기 전용 명령) */
export function indexSig(root) {
  const out = git(root, ['ls-files', '-s', '-z'], { env: { GIT_OPTIONAL_LOCKS: '0' } }).stdout;
  return crypto.createHash('sha256').update(out).digest('hex');
}

/** 원본 지문: HEAD·브랜치·index 서명·index tree(충돌 항목 제외)·충돌 항목·작업 트리 tree */
export function state(root, { exclude = [] } = {}) {
  const ix = indexInfo(root);
  return { head: head(root), branch: branch(root), index: indexSig(root), indexTree: ix.tree, indexUnmerged: ix.unmerged, tree: snapshot(root, { exclude }) };
}

/**
 * 지문 차이 → { reasons: [문장], files } (같으면 reasons 빈 배열).
 * files: 작업 트리 변경은 'M path', index 변경은 'M path (index)'(충돌 항목이 바뀐 경로는 'U path (index)'), HEAD 변경은 'M path (HEAD)'.
 */
export function stateDiff(root, a, b) {
  const reasons = [];
  const files = [];
  const short = (s) => (s ? s.slice(0, 10) : '없음');
  const list = (x, y) => {
    if (!x || !y || x === y) return [];
    try {
      return changes(root, x, y);
    } catch {
      return [];
    }
  };
  const fmt = (cs, tag) => cs.map((c) => `${c.status} ${c.path}${tag}`);
  const say = (what, fs) => reasons.push(`${what}${fs.length ? `: ${fs.slice(0, 20).join(', ')}` : ''}`);
  if (a.head !== b.head) {
    const fs = fmt(list(a.head, b.head), ' (HEAD)');
    files.push(...fs);
    say(`HEAD가 바뀜 (${short(a.head)} → ${short(b.head)})`, fs);
  }
  if (a.branch !== b.branch) reasons.push(`브랜치가 바뀜 (${a.branch || '분리된 HEAD'} → ${b.branch || '분리된 HEAD'})`);
  if (a.index !== b.index) {
    const ua = unmergedMap(a.indexUnmerged);
    const ub = unmergedMap(b.indexUnmerged);
    const conflicted = [...new Set([...ua.keys(), ...ub.keys()])].filter((p) => ua.get(p) !== ub.get(p));
    const fs = [
      ...fmt(list(a.indexTree, b.indexTree).filter((c) => !conflicted.includes(c.path)), ' (index)'),
      ...conflicted.map((p) => `U ${p} (index)`),
    ].sort((x, y) => x.slice(2).localeCompare(y.slice(2)));
    files.push(...fs);
    say('index가 바뀜', fs);
  }
  if (a.tree !== b.tree) {
    const fs = fmt(list(a.tree, b.tree), '');
    files.push(...fs);
    say('작업 트리가 바뀜', fs);
  }
  return { reasons, files };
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
