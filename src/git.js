// git으로 작업 트리를 스냅샷하고 비교·복구한다.
// 사용자의 index와 HEAD는 건드리지 않는다: 임시 index 파일로 tree 객체만 만든다.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(cwd, args, { env, allowFail = false, input } = {}) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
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

/** 현재 작업 트리(.gitignore 제외, 추적 안 된 파일 포함)를 tree 객체로 저장하고 sha를 돌려준다. */
export function snapshot(root) {
  const idx = path.join(os.tmpdir(), `todo-harness-idx-${crypto.randomUUID()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
    if (head.status === 0) git(root, ['read-tree', 'HEAD'], { env });
    git(root, ['add', '-A', '--', '.'], { env });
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

/** 파일 하나를 tree의 상태로 되돌린다. tree에 없던 파일이면 지운다. 사용자의 index는 건드리지 않는다. */
export function restoreFile(root, tree, file) {
  const exists = hasFile(root, tree, file);
  if (exists) git(root, ['restore', `--source=${tree}`, '--worktree', '--', file]);
  else fs.rmSync(path.join(root, file), { force: true });
}
