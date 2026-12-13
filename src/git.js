// git으로 작업 트리를 스냅샷하고 비교·복구한다.
// 사용자의 index와 HEAD는 건드리지 않는다: 임시 index 파일로 tree 객체만 만든다.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// raw: 출력을 바이트(Buffer) 그대로 돌려준다 (패치: UTF-8로 풀면 다른 인코딩 파일의 바이트가 바뀐다)
function git(cwd, args, { env, allowFail = false, input, raw = false } = {}) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: raw ? 'buffer' : 'utf8',
    input,
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} 실패: ${(r.stderr || r.stdout).trim()}`);
  }
  return r;
}

export function toplevel(dir) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * 현재 작업 트리(.gitignore 제외, 추적 안 된 파일 포함)를 tree 객체로 저장하고 sha를 돌려준다.
 * exclude: 넣지 않을 저장소 상대 경로 (앱 data 폴더가 저장소 안에 있을 때). HEAD에 있던 그 경로의 항목은 HEAD 그대로 남는다.
 */
export function snapshot(root, { exclude = [] } = {}) {
  const idx = path.join(os.tmpdir(), `todo-harness-idx-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
    if (head.status === 0) git(root, ['read-tree', 'HEAD'], { env });
    git(root, ['add', '-A', '--', '.', ...exclude.map((p) => `:(exclude,literal)${p}`)], { env });
    return git(root, ['write-tree'], { env }).stdout.trim();
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/** 두 tree 사이에 바뀐 파일 목록: [{ status: 'A'|'M'|'D'|..., path }] */
export function changes(root, a, b) {
  if (a === b) return [];
  const out = git(root, ['diff', '--name-status', '--no-renames', '--no-ext-diff', a, b]).stdout;
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split('\t');
      return { status: status[0], path: rest.join('\t') };
    });
}

/** 두 tree 사이에 추가된 줄: [{ file, line, text }] */
export function addedLines(root, a, b) {
  if (a === b) return [];
  const out = git(root, ['diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', a, b]).stdout;
  const result = [];
  let file = null;
  let inHeader = false;
  let ln = 0;
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      file = null;
      continue;
    }
    if (inHeader) {
      if (line.startsWith('+++ ')) file = line === '+++ /dev/null' ? null : line.slice(6);
      if (line.startsWith('@@')) inHeader = false;
      else continue;
    }
    if (line.startsWith('@@')) {
      const m = /\+(\d+)/.exec(line);
      ln = m ? Number(m[1]) : 0;
      continue;
    }
    if (line.startsWith('+') && file) {
      result.push({ file, line: ln, text: line.slice(1) });
      ln += 1;
    }
  }
  return result;
}

/** tree에 그 경로의 파일이 있는가 (.gitignore로 무시되는 파일은 스냅샷에 없다) */
export function hasFile(root, tree, file) {
  if (!tree) return false;
  return git(root, ['cat-file', '-e', `${tree}:${file}`], { allowFail: true }).status === 0;
}

/** M5: tree에 있는 일반 파일의 내용 (UTF-8). 없거나 일반 파일이 아니면 null */
export function readBlob(root, tree, file) {
  if (!tree || !isFile(root, tree, file)) return null;
  const r = git(root, ['cat-file', 'blob', `${tree}:${file}`], { allowFail: true });
  return r.status === 0 ? r.stdout : null;
}

/**
 * tree에서 그 경로가 일반 파일(모드 100644·100755)인가. 심볼릭 링크(120000)·디렉터리·서브모듈은 아니다.
 * 부모 폴더가 링크면 git은 그 아래를 저장하지 않으므로 항목이 없다 (false).
 */
export function isFile(root, tree, file) {
  if (!tree) return false;
  // ls-tree는 경로를 `test/a.js` 한 가지로 출력한다: 입력의 `./`·겹친 `/`를 맞춰 대조 (`..`·절대 경로는 그대로 → 대조 실패)
  const parts = file.split('/');
  if (!parts.includes('..') && !file.startsWith('/')) file = parts.filter((x) => x && x !== '.').join('/');
  const r = git(root, ['--literal-pathspecs', 'ls-tree', '-z', tree, '--', file], { allowFail: true });
  if (r.status !== 0) return false;
  return r.stdout
    .split('\0')
    .filter(Boolean)
    .some((line) => {
      const [meta, p] = line.split('\t');
      return p === file && /^100(644|755) blob /.test(meta);
    });
}

/** a→b에서 바뀐 경로의 b 쪽 항목: [{ path, mode, sha }] (b에서 지워졌으면 mode·sha가 null) */
function rawChanges(root, a, b) {
  if (a === b) return [];
  const out = git(root, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', a, b]).stdout;
  const parts = out.split('\0');
  const list = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) (\w)/.exec(parts[i]);
    if (!m) continue;
    const gone = m[3] === 'D';
    list.push({ path: parts[i + 1], mode: gone ? null : m[1], sha: gone ? null : m[2] });
  }
  return list;
}

/**
 * base tree 위에 layers를 차례로 덮은 tree를 만든다. layer = { from, to }: from→to에서 바뀐 경로를 to의 상태로.
 * 돌려주는 값: { tree, paths: Map(경로 → layer 순번) } (나중 layer가 이긴다). 사용자의 index는 건드리지 않는다.
 */
export function overlay(root, base, layers) {
  const paths = new Map();
  const entries = new Map();
  layers.forEach((l, n) => {
    for (const c of rawChanges(root, l.from, l.to)) {
      entries.set(c.path, c);
      paths.set(c.path, n);
    }
  });
  if (!entries.size) return { tree: base, paths };
  const idx = path.join(os.tmpdir(), `todo-harness-idx-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    git(root, ['read-tree', base], { env });
    const zero = '0'.repeat(base.length); // sha1·sha256 저장소 모두
    const input = [...entries.values()].map((c) => (c.sha ? `${c.mode} ${c.sha}\t${c.path}` : `0 ${zero}\t${c.path}`)).join('\0') + '\0';
    git(root, ['update-index', '-z', '--index-info'], { env, input });
    return { tree: git(root, ['write-tree'], { env }).stdout.trim(), paths };
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/**
 * base tree에서 paths(Set)의 항목만 src tree의 상태로 바꾼 tree (src에 없으면 지움). 임시 index로 만든다 (사용자·격리 공간 index 불변).
 */
export function pickPaths(root, base, src, paths) {
  const list = rawChanges(root, base, src).filter((c) => paths.has(c.path));
  if (!list.length) return base;
  const idx = path.join(os.tmpdir(), `todo-harness-idx-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    git(root, ['read-tree', base], { env });
    const zero = '0'.repeat(base.length);
    const input = list.map((c) => (c.sha ? `${c.mode} ${c.sha}\t${c.path}` : `0 ${zero}\t${c.path}`)).join('\0') + '\0';
    git(root, ['update-index', '-z', '--index-info'], { env, input });
    return git(root, ['write-tree'], { env }).stdout.trim();
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/**
 * 작업 트리를 from tree(지금 작업 트리의 스냅샷) 상태에서 to tree 상태로 바꾼다. 임시 index로 `read-tree -u --reset`을 하므로
 * 파일↔디렉터리 교체를 git이 순서대로 처리하고, 저장소(격리 공간)의 index는 그대로 둔다. 무시 파일은 건드리지 않는다.
 */
export function checkoutTree(root, from, to) {
  if (from === to) return;
  const idx = path.join(os.tmpdir(), `todo-harness-idx-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    git(root, ['read-tree', from], { env });
    git(root, ['read-tree', '-u', '--reset', to], { env });
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/**
 * 작업 트리를 to tree로 바꿀 때 지워지거나 덮일 무시된(.gitignore 등) 로컬 파일·디렉터리: to에서 그 경로나 상위 경로가 파일인 것.
 * (checkoutTree는 무시 파일을 따로 지우지 않지만, 파일↔디렉터리 전환이 그 자리를 요구하면 함께 지운다.) 저장소 상대 경로 목록.
 */
export function ignoredConflicts(root, to) {
  const blobs = new Set(git(root, ['ls-tree', '-r', '-z', '--name-only', to]).stdout.split('\0').filter(Boolean));
  if (!blobs.size) return [];
  // to에서 디렉터리여야 하는 경로 (파일들의 상위 경로)
  const dirs = new Set();
  for (const b of blobs) {
    const parts = b.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  // 그 경로나 상위 경로가 to에서 파일이다 (디렉터리 → 파일 전환)
  const hit = (p) => {
    const parts = p.split('/');
    for (let i = 1; i <= parts.length; i++) if (blobs.has(parts.slice(0, i).join('/'))) return true;
    return false;
  };
  const ignored = (args) => git(root, ['ls-files', '-z', '-o', '-i', '--exclude-standard', ...args]).stdout.split('\0').filter(Boolean);
  const out = [];
  for (const e of ignored(['--directory'])) {
    const p = e.replace(/\/$/, '');
    const isDir = e.endsWith('/');
    if (hit(p)) out.push(p);
    else if (!isDir && dirs.has(p)) out.push(p); // 무시된 일반 파일 자리에 to의 디렉터리가 들어온다 (파일 → 디렉터리 전환)
    else if (isDir && dirs.has(p)) {
      // 무시된 디렉터리 안에 to의 파일이 들어온다: 안의 무시 파일을 하나씩 본다 (양방향)
      for (const f of ignored(['--', `${p}/`])) if (hit(f) || dirs.has(f)) out.push(f);
    }
  }
  return [...new Set(out)].sort();
}

/** 무시된 로컬 경로를 저장소 git 디렉터리 안 임시 폴더로 옮겨 보존한다 (같은 파일시스템이라 rename). { dir, paths } | null */
export function stashPaths(root, paths) {
  if (!paths.length) return null;
  const gitDir = path.resolve(root, git(root, ['rev-parse', '--git-dir']).stdout.trim());
  const dir = path.join(gitDir, `logpose-keep-${crypto.randomUUID()}`);
  const moved = [];
  try {
    for (const p of paths) {
      const dst = path.join(dir, p);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(path.join(root, p), dst);
      moved.push(p);
    }
  } catch (e) {
    unstashPaths(root, { dir, paths: moved });
    throw e;
  }
  return { dir, paths: moved };
}

/** stashPaths로 보존한 경로를 제자리로 되돌린다. 되돌리지 못하면 보존 위치를 알리는 오류 (보존 폴더는 남김) */
export function unstashPaths(root, kept) {
  if (!kept) return;
  const left = [];
  for (const p of kept.paths) {
    const dst = path.join(root, p);
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.rmSync(dst, { recursive: true, force: true }); // 재확인 실행이 같은 자리에 만든 것보다 원래 로컬 파일이 우선
      fs.renameSync(path.join(kept.dir, p), dst);
    } catch (e) {
      left.push(`${p} (${e.code || e.message})`);
    }
  }
  if (left.length) throw new Error(`무시된 로컬 파일을 제자리로 되돌리지 못함 — ${kept.dir}에 보존: ${left.join(', ')}`);
  fs.rmSync(kept.dir, { recursive: true, force: true });
}

/** 파일 하나를 tree의 상태로 되돌린다. tree에 없던 파일이면 지운다. 사용자의 index는 건드리지 않는다. */
export function restoreFile(root, tree, file) {
  const exists = hasFile(root, tree, file);
  if (exists) git(root, ['restore', `--source=${tree}`, '--worktree', '--', file]);
  else fs.rmSync(path.join(root, file), { force: true });
}

// ───────────── 격리 공간 (M2) ─────────────
// 원본 저장소에는 객체(blob·tree·commit)만 쓰고 작업 트리·index·HEAD·브랜치는 건드리지 않는다.

const ID_ENV = {
  GIT_AUTHOR_NAME: 'logpose',
  GIT_AUTHOR_EMAIL: 'logpose@localhost',
  GIT_COMMITTER_NAME: 'logpose',
  GIT_COMMITTER_EMAIL: 'logpose@localhost',
};

/** HEAD 커밋 sha (없으면 null) */
export function head(root) {
  const r = git(root, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** 현재 브랜치 ref (분리된 HEAD면 null) */
export function branch(root) {
  const r = git(root, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** 사용자 index의 서명: 스테이지된 항목 목록의 해시 (index 파일을 다시 쓰지 않는 읽기 전용 명령) */
export function indexSig(root) {
  const out = git(root, ['ls-files', '-s', '-z'], { env: { GIT_OPTIONAL_LOCKS: '0' } }).stdout;
  return crypto.createHash('sha256').update(out).digest('hex');
}

/** 원본 상태: HEAD·브랜치·index 서명·작업 트리 tree */
export function state(root, { exclude = [] } = {}) {
  return { head: head(root), branch: branch(root), index: indexSig(root), tree: snapshot(root, { exclude }) };
}

/** 기록한 상태와 지금 상태의 차이: 사람이 읽는 문장 목록 (같으면 빈 목록) */
export function stateDiff(root, expected, cur) {
  const out = [];
  if (expected.head !== cur.head) out.push(`HEAD가 바뀜 (${short(expected.head)} → ${short(cur.head)})`);
  if (expected.branch !== cur.branch) out.push(`브랜치가 바뀜 (${expected.branch || '분리된 HEAD'} → ${cur.branch || '분리된 HEAD'})`);
  if (expected.index !== cur.index) out.push('index가 바뀜 (스테이징 상태가 다름)');
  if (expected.tree !== cur.tree) {
    let list = [];
    try {
      list = changes(root, expected.tree, cur.tree).map((c) => `${c.status} ${c.path}`);
    } catch {}
    out.push(`작업 트리가 바뀜${list.length ? `: ${list.slice(0, 20).join(', ')}${list.length > 20 ? ` 외 ${list.length - 20}개` : ''}` : ''}`);
  }
  return out;
}
const short = (s) => (s ? s.slice(0, 10) : '없음');

/** 저장소의 공통 git 폴더 (절대 경로) */
export function commonDir(root) {
  const d = git(root, ['rev-parse', '--git-common-dir']).stdout.trim();
  return path.resolve(root, d);
}

/**
 * 격리 공간을 만든다: 원본을 복제(--no-checkout, 원격 제거)하고 작업 트리를 startTree로 채운 뒤 HEAD를 원본 HEAD 커밋에 분리한다.
 * startTree는 원본 객체 저장소에 있다 (로컬 복제는 objects 폴더를 통째로 복사·링크하므로 같이 온다. 없으면 대체 저장소로 가져온다).
 * 원본의 .git/info/exclude도 복사해 무시 규칙을 맞춘다.
 */
export function createWorkspace(origin, dir, startTree) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(path.dirname(dir), ['clone', '-q', '--no-checkout', '--', origin, dir]);
  git(dir, ['remote', 'remove', 'origin'], { allowFail: true });
  if (git(dir, ['cat-file', '-e', `${startTree}^{tree}`], { allowFail: true }).status !== 0) {
    // 대체 저장소로 원본 객체를 잠시 빌려 시작 커밋을 만든 뒤 격리 공간에 다시 담는다
    const alt = path.join(dir, '.git', 'objects', 'info', 'alternates');
    fs.writeFileSync(alt, `${path.join(commonDir(origin), 'objects')}\n`);
    const c = git(dir, ['commit-tree', startTree, '-m', 'logpose start'], { env: ID_ENV }).stdout.trim();
    git(dir, ['update-ref', 'refs/logpose/start-objects', c]);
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
  if (h && git(dir, ['cat-file', '-e', `${h}^{commit}`], { allowFail: true }).status === 0) git(dir, ['update-ref', '--no-deref', 'HEAD', h]);
  // 복제가 만든 로컬 브랜치는 지운다 (격리 공간에도 브랜치를 남기지 않음: 검증본은 앱 전용 ref)
  for (const ref of git(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads']).stdout.split('\n').filter(Boolean)) {
    git(dir, ['update-ref', '-d', ref], { allowFail: true });
  }
  return { head: h };
}

/** tree로 커밋 객체를 만든다 (ref는 따로) */
export function commitTree(root, tree, parents, message) {
  const args = ['commit-tree', tree, ...parents.filter(Boolean).flatMap((p) => ['-p', p]), '-m', message];
  return git(root, args, { env: ID_ENV }).stdout.trim();
}

export function updateRef(root, ref, sha) {
  git(root, ['update-ref', ref, sha]);
}

/** a → b 바이너리 패치 (git apply로 적용할 수 있는 형식). 바이트 그대로의 Buffer (같으면 빈 Buffer) */
export function diffPatch(root, a, b) {
  if (a === b) return Buffer.alloc(0);
  return git(root, ['diff', '--binary', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', a, b], { raw: true }).stdout;
}

/** 패치(Buffer)를 작업 트리에만 적용 (index·HEAD 불변). check면 확인만, reverse면 되돌림. 실패하면 { ok:false, error } */
export function applyPatch(root, patch, { check = false, reverse = false } = {}) {
  if (!patch?.length) return { ok: true };
  const args = ['apply', '--binary', '--whitespace=nowarn', ...(check ? ['--check'] : []), ...(reverse ? ['-R'] : []), '-'];
  const r = git(root, args, { input: patch, allowFail: true, env: { GIT_OPTIONAL_LOCKS: '0' } });
  return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout).trim() };
}

/**
 * 격리된 후보: tree에 패치를 적용한 결과 tree를 임시 index로만 만든다 (작업 트리·사용자 index 불변).
 * 원본에 적용하기 전에 결과가 고른 검증본과 정확히 같은지 확인하는 데 쓴다. 실패하면 { ok:false, error }
 */
export function applyToTree(root, tree, patch) {
  if (!patch?.length) return { ok: true, tree };
  const idx = path.join(os.tmpdir(), `todo-harness-idx-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    git(root, ['read-tree', tree], { env });
    const r = git(root, ['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], { input: patch, allowFail: true, env });
    if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout).trim() };
    return { ok: true, tree: git(root, ['write-tree'], { env }).stdout.trim() };
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

/**
 * 격리 공간의 작업 트리를 target tree 상태로 되돌린다 (추적 안 된 새 파일도 지움, 무시 파일은 그대로).
 * cur: 지금 작업 트리의 스냅샷 tree. 격리 공간의 index를 cur로 맞춘 뒤 target으로 바꾸며 파일을 고친다.
 */
export function resetTree(root, cur, target) {
  git(root, ['read-tree', '--reset', cur]);
  git(root, ['read-tree', '-u', '--reset', target]);
}

/** ref의 sha (없으면 null) */
export function refSha(root, ref) {
  const r = git(root, ['rev-parse', '--verify', '-q', ref], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** 원본에서 격리 공간의 ref를 가져와 원본의 branch(refs/heads/…)로 만든다. 현재 브랜치·HEAD·index·작업 트리는 그대로. */
export function fetchBranch(origin, ws, srcRef, dstRef) {
  git(origin, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--', ws, `+${srcRef}:${dstRef}`]);
}
