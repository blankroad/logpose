// L8: 끝난 작업 정리 — 격리 사본·합쳐진 가져오기 브랜치를 지우고 기록을 남긴다. 임시 원본 저장소, 가짜 에이전트.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as E from '../src/engine.js';
import * as G from '../src/git.js';
import { startServer } from '../src/server.js';
import * as S from '../src/store.js';
import * as V from '../src/view.js';
import * as R from '../ui/render.js';
import { allMet, finding, git, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

// 2회차에 걸쳐 바뀌는 작업 (import.test.js와 같은 모양)
const twoRounds = {
  impl: { result: implOk('1회차 구현'), write: { 'c1.txt': 'one\n' } },
  rev1: { result: allMet() },
  'rev2:1': { result: { ...allMet(), verdict: 'changes', findings: [finding('x', 'C2')] } },
  rev2: { result: allMet() },
  'med:1': { result: { decisions: [{ finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: '' }], fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: 'c2' }], summary: '' } },
  med: { result: medNone() },
  fix: { result: implOk('2회차 수정'), write: { 'c2.txt': 'two\n' } },
};

async function ready({ scenario = twoRounds, over = {}, at = 'repo' } = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, at));
  // 원본 작업 트리에만 있는 파일 (무시 대상이라 가져온 브랜치에는 없다. 정리가 건드리지 않아야 함)
  fs.mkdirSync(path.join(repo, 'ignored'));
  fs.writeFileSync(path.join(repo, 'ignored', 'notes.txt'), '로컬 메모\n');
  const env = setupFake(root, scenario);
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo, over), { dataDir });
  const st = await E.runTask(id, { dataDir });
  const ws = S.workDir(dataDir, id);
  // 원본의 현재 브랜치·HEAD·index·작업 트리·브랜치 목록
  const snap = () => ({
    head: git(repo, 'rev-parse', 'HEAD'),
    branch: git(repo, 'symbolic-ref', 'HEAD'),
    index: git(repo, 'ls-files', '-s'),
    status: git(repo, 'status', '--porcelain', '--untracked-files=all'),
    notes: fs.readFileSync(path.join(repo, 'ignored', 'notes.txt'), 'utf8'),
    branches: git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'),
  });
  return { root, repo, dataDir, id, st, ws, snap };
}

const hasBranch = (repo, name) => git(repo, 'branch', '--list', name) !== '';

test('C5(a): branch 가져오기 뒤 원본에서 그 브랜치를 합쳤으면 격리 사본과 브랜치를 지운다. 원본의 현재 브랜치·작업 트리는 그대로', async () => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  git(r.repo, 'merge', '-q', '--ff-only', name); // 사용자가 합침 (main이 그 커밋으로)
  const before = r.snap();
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.equal(st.status, 'DONE', '상태는 그대로');
  assert.equal(fs.existsSync(r.ws), false, '격리 사본을 지움');
  assert.equal(hasBranch(r.repo, name), false, '합쳐진 브랜치를 지움');
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`, `브랜치 ${name}`]);
  assert.deepEqual(st.cleaned.kept, []);
  assert.ok(Date.parse(st.cleaned.at));
  const after = r.snap();
  assert.equal(after.head, before.head);
  assert.equal(after.branch, before.branch);
  assert.equal(after.index, before.index);
  assert.equal(after.status, before.status);
  assert.equal(after.notes, before.notes);
  assert.deepEqual(after.branches, before.branches.split('\n').filter((l) => !l.startsWith(`refs/heads/${name} `)).join('\n'), '다른 브랜치는 그대로');
  // 기록은 남는다
  const saved = S.load(r.dataDir, r.id);
  assert.deepEqual(saved.cleaned, st.cleaned);
  assert.ok(saved.calls.length > 0);
  assert.ok(fs.existsSync(S.callPath(r.dataDir, r.id, 1, 'log')), '호출 로그는 남김');
});

test('C5(b)(f): 합치지 않은 브랜치는 남기고 이유를 적는다. 다시 부르면 남은 것만 다시 시도 — 합친 뒤에는 지운다', async () => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  const before = r.snap();
  let st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.equal(fs.existsSync(r.ws), false);
  assert.equal(hasBranch(r.repo, name), true, '합쳐지지 않은 브랜치는 남김');
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`]);
  assert.equal(st.cleaned.kept.length, 1);
  assert.equal(st.cleaned.kept[0].what, `브랜치 ${name}`);
  assert.match(st.cleaned.kept[0].reason, /원본의 현재 HEAD\(main\)에 합쳐지지 않음/);
  assert.deepEqual(r.snap(), before, '원본은 그대로 (브랜치 포함)');

  // (f) 두 번 불러도 오류 없음, 이미 지운 격리 사본은 removed에 그대로
  st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`]);
  assert.equal(st.cleaned.kept.length, 1);
  assert.deepEqual(r.snap(), before);

  // 사용자가 합친 뒤 다시 정리 → 브랜치를 지움
  git(r.repo, 'merge', '-q', '--ff-only', name);
  st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.equal(hasBranch(r.repo, name), false);
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`, `브랜치 ${name}`]);
  assert.deepEqual(st.cleaned.kept, []);
  // 세 번째: 할 일 없음, 오류 없음
  st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`, `브랜치 ${name}`]);
});

test('C1: 지금 체크아웃된 가져오기 브랜치는 합쳐졌어도 남기고 이유를 적는다', async () => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  git(r.repo, 'checkout', '-q', name);
  const before = r.snap();
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.equal(hasBranch(r.repo, name), true);
  assert.deepEqual(st.cleaned.kept, [{ what: `브랜치 ${name}`, reason: '원본에서 지금 체크아웃된 브랜치' }]);
  assert.deepEqual(r.snap(), before);
});

test('C5(c): patch 가져오기 → 격리 사본만 지우고 브랜치 단계는 없다', async () => {
  const r = await ready();
  await E.importTask(r.id, 'patch', { dataDir: r.dataDir });
  git(r.repo, 'branch', `logpose/${r.id}`); // 같은 이름 브랜치가 우연히 있어도 patch 작업은 건드리지 않는다
  const before = r.snap();
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.equal(fs.existsSync(r.ws), false);
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`]);
  assert.deepEqual(st.cleaned.kept, []);
  assert.deepEqual(r.snap(), before);
  assert.equal(fs.readFileSync(path.join(r.repo, 'c1.txt'), 'utf8'), 'one\n', '가져온 변경은 그대로');
});

test('C5(d): ABORTED → 격리 사본(과 남은 시작 상태 사본)만 지운다', async () => {
  const r = await ready({ scenario: { impl: { result: { ...implOk(), blocked: true, blockedReason: 'x' } } } });
  assert.equal(r.st.status, 'BLOCKED');
  await E.abortTask(r.id, { dataDir: r.dataDir });
  const lintStart = S.lintStartDir(r.dataDir, r.id);
  fs.mkdirSync(lintStart, { recursive: true });
  fs.writeFileSync(path.join(lintStart, 'x'), 'x');
  const before = r.snap();
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.equal(st.status, 'ABORTED');
  assert.equal(fs.existsSync(r.ws), false);
  assert.equal(fs.existsSync(lintStart), false);
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`, `시작 상태 사본 ${lintStart}`]);
  assert.deepEqual(st.cleaned.kept, []);
  assert.deepEqual(r.snap(), before);
});

test('C1: 원본 저장소가 사라졌으면 브랜치는 남기고 이유만 적는다. 데이터 폴더 밖 격리 사본 경로는 지우지 않는다', async () => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const moved = path.join(r.root, 'moved');
  fs.renameSync(r.repo, moved);
  let st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`]);
  assert.equal(st.cleaned.kept[0].what, `브랜치 logpose/${r.id}`);
  assert.match(st.cleaned.kept[0].reason, /원본 저장소를 찾을 수 없음/);
  assert.ok(hasBranch(moved, `logpose/${r.id}`));

  // 상태 파일의 격리 사본 경로가 데이터 폴더 밖을 가리키면 지우지 않는다
  const other = path.join(r.root, 'elsewhere');
  fs.mkdirSync(other);
  const saved = S.load(r.dataDir, r.id);
  S.save(r.dataDir, { ...saved, workspace: other });
  st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.ok(fs.existsSync(other));
  assert.ok(st.cleaned.kept.some((k) => k.what === `격리 사본 ${other}` && /지우지 않음/.test(k.reason)));
});

const H = { 'x-todo-client': '1', 'content-type': 'application/json' };

test('C5(e)(g) C2: 서버 — RUNNING·READY·LIMIT·BLOCKED는 409, 미리 보기, 정리 뒤 상세·호출은 그대로이고 diff는 410과 안내', async (t) => {
  const r = await ready();
  const srv = await startServer({ dataDir: r.dataDir, port: 0 });
  t.after(() => srv.close());
  const req = async (p, method = 'GET') => {
    const res = await fetch(srv.url + p, { method, headers: method === 'POST' ? H : {} });
    return { status: res.status, body: await res.json() };
  };
  const saved = S.load(r.dataDir, r.id);
  for (const status of ['RUNNING', 'READY', 'LIMIT', 'BLOCKED']) {
    S.save(r.dataDir, { ...saved, status, runner: status === 'RUNNING' ? { pid: process.pid, startedAt: new Date().toISOString() } : null });
    const res = await req(`/api/tasks/${r.id}/cleanup`, 'POST');
    assert.equal(res.status, 409, status);
    assert.match(res.body.error, new RegExp(`${status} 상태라 정리할 수 없음 \\(DONE·ABORTED만`));
    assert.equal((await req(`/api/tasks/${r.id}/cleanup`)).status, 409, `${status} 미리 보기`);
    assert.ok(fs.existsSync(r.ws), '아무것도 지우지 않음');
    assert.equal(S.load(r.dataDir, r.id).cleaned, undefined);
  }
  S.save(r.dataDir, { ...saved, status: 'READY', runner: null });
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  git(r.repo, 'merge', '-q', '--ff-only', `logpose/${r.id}`);

  let d = (await req(`/api/tasks/${r.id}`)).body;
  assert.deepEqual(d.actions, [{ op: 'cleanup', label: '정리' }]);
  assert.equal(d.cleaned, null);
  const diffBefore = await req(`/api/tasks/${r.id}/diff`);
  assert.equal(diffBefore.status, 200);

  // 미리 보기: 지울 것(경로·크기, 브랜치 이름), 아무것도 바꾸지 않음
  const pv = await req(`/api/tasks/${r.id}/cleanup`);
  assert.equal(pv.status, 200);
  assert.equal(pv.body.remove[0].path, r.ws);
  assert.ok(pv.body.remove[0].bytes > 0, '크기');
  assert.deepEqual(pv.body.remove[1], { what: `브랜치 logpose/${r.id}`, branch: `logpose/${r.id}` });
  assert.deepEqual(pv.body.keep, []);
  assert.ok(fs.existsSync(r.ws));

  const res = await req(`/api/tasks/${r.id}/cleanup`, 'POST');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'DONE');
  assert.deepEqual(res.body.cleaned.removed, [`격리 사본 ${r.ws}`, `브랜치 logpose/${r.id}`]);
  assert.deepEqual(res.body.actions, [], '정리한 작업은 정리 버튼 없음');
  // 두 번째 POST도 200
  assert.equal((await req(`/api/tasks/${r.id}/cleanup`, 'POST')).status, 200);

  // (g) 상세·호출·지적은 그대로
  const dr = await req(`/api/tasks/${r.id}`);
  assert.equal(dr.status, 200);
  d = dr.body;
  assert.equal(d.status, 'DONE');
  assert.ok(d.cleaned.at);
  assert.ok(d.calls.length >= 8);
  assert.ok(d.findings.some((f) => f.id === 'R2-1-1'));
  assert.equal(d.conditions.length, 4);
  assert.deepEqual(d.changes.files, []);
  const call = await req(`/api/tasks/${r.id}/calls/1`);
  assert.equal(call.status, 200);
  assert.match(call.body.prompt, /\[logpose role=impl/);
  // diff는 500이 아니라 410과 안내
  for (const q of ['', '?file=c1.txt']) {
    const diff = await req(`/api/tasks/${r.id}/diff${q}`);
    assert.equal(diff.status, 410, q);
    assert.equal(diff.body.error, '정리한 작업이라 diff를 볼 수 없습니다(격리 사본을 지움)');
  }
  // 목록에도 정리 기록
  const list = (await req('/api/tasks')).body.tasks;
  assert.ok(list.find((x) => x.id === r.id).cleaned.at);
});

// ───────────── 수정 1차 (F1~F4) ─────────────

test('F1: HEAD에는 합쳐졌고 upstream에는 합쳐지지 않은 브랜치 — 미리 보기와 실행이 같게 현재 HEAD 기준으로 지운다', async () => {
  const r = await ready();
  const old = git(r.repo, 'rev-parse', 'HEAD');
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  git(r.repo, 'branch', 'up', old); // 가져오기 브랜치를 담지 않은 upstream
  git(r.repo, 'branch', '-q', `--set-upstream-to=up`, name);
  git(r.repo, 'merge', '-q', '--ff-only', name);
  const before = r.snap();
  const pv = await E.cleanupPreview(r.id, { dataDir: r.dataDir });
  assert.deepEqual(pv.remove.map((x) => x.what), [`격리 사본 ${r.ws}`, `브랜치 ${name}`], '미리 보기: 지울 것에 브랜치');
  assert.deepEqual(pv.keep, []);
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(st.cleaned.removed, pv.remove.map((x) => x.what), '실행 결과가 미리 보기와 같다');
  assert.deepEqual(st.cleaned.kept, []);
  assert.equal(hasBranch(r.repo, name), false);
  assert.doesNotMatch(git(r.repo, 'config', '--list', '--local'), /^branch\.logpose\//m, '그 브랜치의 설정도 지움');
  const after = r.snap();
  assert.equal(after.head, before.head);
  assert.equal(after.branch, before.branch);
  assert.equal(after.status, before.status);
  assert.equal(hasBranch(r.repo, 'up'), true, '다른 브랜치는 그대로');
});

test('F1: 다른 작업 트리에 체크아웃된 브랜치는 남긴다. 검사 뒤 끝 커밋이 바뀐 브랜치는 지우지 않는다', async () => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  git(r.repo, 'merge', '-q', '--ff-only', name);
  const wt = path.join(r.root, 'wt');
  git(r.repo, 'worktree', 'add', '-q', wt, name);
  const pv = await E.cleanupPreview(r.id, { dataDir: r.dataDir });
  assert.equal(pv.keep[0].what, `브랜치 ${name}`);
  assert.match(pv.keep[0].reason, /다른 작업 트리\(.*wt\)에 체크아웃된 브랜치/);
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(st.cleaned.kept, pv.keep);
  assert.equal(hasBranch(r.repo, name), true);

  // 삭제는 검사한 끝 커밋일 때만: 그새 브랜치가 움직였으면 git이 거부하고 브랜치는 남는다
  const sha = git(r.repo, 'rev-parse', name);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'moved');
  const moved = git(r.repo, 'rev-parse', name);
  assert.notEqual(moved, sha);
  const d = G.deleteBranchAt(r.repo, name, sha);
  assert.equal(d.ok, false);
  assert.equal(git(r.repo, 'rev-parse', name), moved, '브랜치는 그대로');
});

test('F2: 이미 지운 사본·브랜치는 다시 보지 않는다 — 같은 이름으로 새로 만들어도 미리 보기에 없고 다시 정리해도 남는다', async () => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  git(r.repo, 'merge', '-q', '--ff-only', name);
  const first = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(first.cleaned.removed, [`격리 사본 ${r.ws}`, `브랜치 ${name}`]);
  // 사용자가 같은 이름의 브랜치(합쳐진 커밋)와 같은 경로의 폴더를 새로 만듦
  git(r.repo, 'branch', name);
  fs.mkdirSync(r.ws, { recursive: true });
  fs.writeFileSync(path.join(r.ws, 'new.txt'), 'x');
  const pv = await E.cleanupPreview(r.id, { dataDir: r.dataDir });
  assert.deepEqual(pv.remove, [], '미리 보기에 없음');
  assert.deepEqual(pv.keep, []);
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.equal(hasBranch(r.repo, name), true, '새 브랜치는 남음');
  assert.ok(fs.existsSync(path.join(r.ws, 'new.txt')), '새 폴더는 남음');
  assert.deepEqual(st.cleaned.removed, first.cleaned.removed, '이전 삭제 기록은 그대로');
  assert.deepEqual(st.cleaned.kept, []);
  assert.notEqual(st.cleaned.at, undefined);
});

test('F3: 중첩 원본이 사라지고 빈 폴더만 남으면 상위 저장소의 같은 이름 브랜치를 건드리지 않는다', async () => {
  const r = await ready({ at: 'outer/inner' });
  const outer = path.join(r.root, 'outer');
  git(outer, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(outer, 'o.txt'), 'o\n');
  fs.writeFileSync(path.join(outer, '.gitignore'), 'inner/\n');
  git(outer, 'add', '-A');
  git(outer, 'commit', '-q', '-m', 'outer');
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  git(outer, 'branch', name); // 상위 저장소의 같은 이름 브랜치 (HEAD에 합쳐짐)
  fs.rmSync(r.repo, { recursive: true, force: true });
  fs.mkdirSync(r.repo);
  const outerBranches = git(outer, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const pv = await E.cleanupPreview(r.id, { dataDir: r.dataDir });
  assert.deepEqual(pv.remove.map((x) => x.what), [`격리 사본 ${r.ws}`]);
  assert.deepEqual(pv.keep, [{ what: `브랜치 ${name}`, reason: `원본 저장소를 찾을 수 없음 (${r.repo})` }]);
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(st.cleaned.kept, pv.keep);
  assert.equal(git(outer, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'), outerBranches, '상위 저장소 브랜치 그대로');
  assert.equal(G.isRepoRoot(r.repo), false);
  assert.equal(G.isRepoRoot(outer), true);
  assert.equal(G.isRepoRoot(path.join(r.root, 'nowhere')), false);
});

// ───────────── 수정 2차 (F7·F8) ─────────────

test('F7: 가져오기 이름이 현재 원본 브랜치를 가리키는 심볼릭 참조면 남기고 이유를 적는다. 심볼릭 참조·대상 브랜치·HEAD·index·작업 트리는 그대로', async () => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  const name = `logpose/${r.id}`;
  const ref = `refs/heads/${name}`;
  // 사용자가 가져오기 이름을 지금 원본 브랜치(main)를 가리키는 심볼릭 참조로 바꿈
  git(r.repo, 'branch', '-q', '-D', name);
  git(r.repo, 'symbolic-ref', ref, 'refs/heads/main');
  const before = r.snap();
  const main = git(r.repo, 'rev-parse', 'refs/heads/main');
  const reason = `심볼릭 참조라 지우지 않음 (${ref} → refs/heads/main)`;

  assert.deepEqual(G.branchDeletable(r.repo, name), { ok: false, reason });
  const pv = await E.cleanupPreview(r.id, { dataDir: r.dataDir });
  assert.deepEqual(pv.remove.map((x) => x.what), [`격리 사본 ${r.ws}`], '미리 보기: 브랜치는 지울 것에 없음');
  assert.deepEqual(pv.keep, [{ what: `브랜치 ${name}`, reason }]);
  const st = await E.cleanupTask(r.id, { dataDir: r.dataDir });
  assert.deepEqual(st.cleaned.removed, [`격리 사본 ${r.ws}`]);
  assert.deepEqual(st.cleaned.kept, [{ what: `브랜치 ${name}`, reason }]);
  assert.equal(git(r.repo, 'symbolic-ref', ref), 'refs/heads/main', '심볼릭 참조 그대로');
  assert.equal(git(r.repo, 'rev-parse', 'refs/heads/main'), main, '대상 브랜치 그대로');
  assert.deepEqual(r.snap(), before, '원본의 HEAD·브랜치·index·작업 트리 그대로');

  // 삭제는 참조를 따라가지 않는다: 검사 뒤 심볼릭 참조로 바뀌었어도 대상 브랜치(main)를 지우지 않는다
  const d = G.deleteBranchAt(r.repo, name, main);
  if (d.ok) assert.equal(git(r.repo, 'for-each-ref', '--format=%(refname)', ref), '', '지웠다면 심볼릭 참조 자체만');
  assert.equal(git(r.repo, 'rev-parse', 'refs/heads/main'), main, '대상 브랜치는 남음');
  assert.equal(git(r.repo, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git(r.repo, 'status', '--porcelain', '--untracked-files=all'), before.status);
});

test('F8: 회차 트리를 저장하기 전에 중단한 작업 — 정리 전에는 빈 diff 200, 사본을 지운 뒤에는 상세·diff에 같은 안내와 410', async (t) => {
  const r = await ready({ scenario: { impl: { result: { ...implOk(), blocked: true, blockedReason: 'x' } } } });
  assert.equal(r.st.status, 'BLOCKED');
  await E.abortTask(r.id, { dataDir: r.dataDir });
  const st0 = S.load(r.dataDir, r.id);
  assert.equal(st0.status, 'ABORTED');
  assert.ok(st0.rounds.every((x) => !x.tree), '저장된 회차 트리 없음');
  const srv = await startServer({ dataDir: r.dataDir, port: 0 });
  t.after(() => srv.close());
  const get = async (p, method = 'GET') => {
    const res = await fetch(srv.url + p, { method, headers: method === 'POST' ? H : {} });
    return { status: res.status, body: await res.json() };
  };
  const before = await get(`/api/tasks/${r.id}/diff`);
  assert.equal(before.status, 200);
  assert.deepEqual(before.body.files, []);
  assert.equal((await get(`/api/tasks/${r.id}`)).body.changes.unavailable, undefined, '정리 전에는 안내 없음');

  assert.equal((await get(`/api/tasks/${r.id}/cleanup`, 'POST')).status, 200);
  assert.equal(fs.existsSync(r.ws), false);
  const d = (await get(`/api/tasks/${r.id}`)).body;
  assert.equal(d.changes.unavailable, '정리한 작업이라 diff를 볼 수 없습니다(격리 사본을 지움)');
  const diff = await get(`/api/tasks/${r.id}/diff`);
  assert.equal(diff.status, 410);
  assert.equal(diff.body.error, d.changes.unavailable, '상세와 diff가 같은 안내');
});

test('F4: 정리로 사본을 지운 작업은 상세의 변경 파일 자리에 안내, 호출·지적은 열린다. 사본을 읽을 수 있으면 변경 파일·diff 그대로', async (t) => {
  const r = await ready();
  await E.importTask(r.id, 'branch', { dataDir: r.dataDir });
  // 사본을 데이터 폴더 밖으로 옮겨 둔 작업: 정리해도 사본이 남는다
  const r2 = await ready();
  await E.importTask(r2.id, 'patch', { dataDir: r2.dataDir });
  const outside = path.join(r2.root, 'outside-ws');
  fs.cpSync(r2.ws, outside, { recursive: true });
  S.save(r2.dataDir, { ...S.load(r2.dataDir, r2.id), workspace: outside });
  const srvs = await Promise.all([startServer({ dataDir: r.dataDir, port: 0 }), startServer({ dataDir: r2.dataDir, port: 0 })]);
  t.after(() => srvs.forEach((x) => x.close()));
  const get = async (srv, p, method = 'GET') => {
    const res = await fetch(srv.url + p, { method, headers: method === 'POST' ? H : {} });
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await get(srvs[0], `/api/tasks/${r.id}/cleanup`, 'POST')).status, 200);
  // 정리 뒤 상세를 새로 연다
  const d = (await get(srvs[0], `/api/tasks/${r.id}`)).body;
  assert.equal(d.changes.unavailable, '정리한 작업이라 diff를 볼 수 없습니다(격리 사본을 지움)');
  assert.deepEqual(d.changes.files, []);
  assert.equal((await get(srvs[0], `/api/tasks/${r.id}/diff`)).status, 410, '상세와 diff가 같은 판단');
  const side = R.aside(d, { open: new Set() });
  assert.match(side, /<h2>변경 파일<\/h2><div class="small sub">정리한 작업이라 diff를 볼 수 없습니다\(격리 사본을 지움\)<\/div>/);
  assert.doesNotMatch(side, /변경 파일 없음/);
  assert.match(R.findingPanel(d, 'R2-1-1', { open: new Set() }), /R2-1-1/, '지적을 열 수 있다');
  assert.equal((await get(srvs[0], `/api/tasks/${r.id}/calls/1`)).status, 200, '호출을 열 수 있다');
  assert.equal(V.taskDetail(S.load(r.dataDir, r.id)).changes.unavailable, undefined, '안내는 서버가 사본을 확인했을 때만');

  // 사본을 여전히 읽을 수 있는 정리한 작업: 변경 파일과 diff 그대로
  const c2 = (await get(srvs[1], `/api/tasks/${r2.id}/cleanup`, 'POST')).body;
  assert.ok(c2.cleaned.kept.some((k) => k.what === `격리 사본 ${outside}`));
  const d2 = (await get(srvs[1], `/api/tasks/${r2.id}`)).body;
  assert.equal(d2.changes.unavailable, undefined);
  assert.deepEqual(d2.changes.files.map((f) => f.path).sort(), ['c1.txt', 'c2.txt']);
  assert.match(R.aside(d2, { open: new Set() }), /data-act="diff-all"/);
  const diff = await get(srvs[1], `/api/tasks/${r2.id}/diff?file=c1.txt`);
  assert.equal(diff.status, 200);
  assert.match(diff.body.patch, /\+one/);
});
