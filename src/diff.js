// 현황판용 diff: 격리 사본에서 시작 tree 대 비교 tree(진행 중이면 지금 스냅숏, 아니면 마지막 회차 tree). 원본은 건드리지 않는다.
import { spawnSync } from 'node:child_process';
import * as G from './git.js';

export const PATCH_MAX = 400 * 1024;

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 실패: ${String(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

/** 비교할 tree: RUNNING이면 지금 격리 사본 스냅숏(실패하면 아래로), 아니면 마지막 회차 tree, 없으면 시작 tree */
export function targetTree(st) {
  if (st.status === 'RUNNING') {
    try {
      return G.snapshot(st.workspace);
    } catch {}
  }
  return st.rounds.filter((r) => r.tree).at(-1)?.tree || st.base.startTree;
}

/** a → b 바뀐 파일: { files:[{path, status, add, del}](add·del은 바이너리면 null), add, del } */
export function changeList(ws, a, b) {
  if (!a || !b || a === b) return { files: [], add: 0, del: 0 };
  const common = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '-z'];
  const ns = git(ws, [...common, '--name-status', a, b]).split('\0');
  const status = new Map();
  for (let i = 0; i + 1 < ns.length; i += 2) if (ns[i]) status.set(ns[i + 1], ns[i][0]);
  const files = [];
  for (const rec of git(ws, [...common, '--numstat', a, b]).split('\0')) {
    if (!rec) continue;
    const [add, del, ...rest] = rec.split('\t');
    const p = rest.join('\t');
    files.push({ path: p, status: status.get(p) || 'M', add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del) });
  }
  files.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return { files, add: files.reduce((s, f) => s + (f.add || 0), 0), del: files.reduce((s, f) => s + (f.del || 0), 0) };
}

/** a → b 패치 글(file이 있으면 그 파일만). 길면 잘라 truncated */
export function filePatch(ws, a, b, file) {
  if (!a || !b || a === b) return { patch: '', truncated: false };
  const out = git(ws, ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', a, b, ...(file ? ['--', `:(literal)${file}`] : [])]);
  return out.length > PATCH_MAX ? { patch: out.slice(0, PATCH_MAX), truncated: true } : { patch: out, truncated: false };
}
