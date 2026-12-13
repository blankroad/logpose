// git으로 작업 트리를 스냅샷하고 비교·복구한다.
// 사용자의 index와 HEAD는 건드리지 않는다: 임시 index 파일로 tree 객체만 만든다.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function git(cwd, args, { env, allowFail = false } = {}) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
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

/** 파일 하나를 tree의 상태로 되돌린다. tree에 없던 파일이면 지운다. 사용자의 index는 건드리지 않는다. */
export function restoreFile(root, tree, file) {
  const exists = git(root, ['cat-file', '-e', `${tree}:${file}`], { allowFail: true }).status === 0;
  if (exists) git(root, ['restore', `--source=${tree}`, '--worktree', '--', file]);
  else fs.rmSync(path.join(root, file), { force: true });
}
