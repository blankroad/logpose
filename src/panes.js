// 호출을 Herdr 패인의 포그라운드에서 돌린다: 작업마다 워크스페이스, 팀마다 탭, 탭 안에 [구현·검사·중재 | 검증 1 / 검증 2] 패인.
// 흐름·판정은 그대로다: 같은 명령을 패인 안의 실행기(pane-run.js)가 runProcess로 돌리고, 앱은 결과 파일을 runProcess의 반환처럼 받는다.
// 패인을 쓸 수 없으면(Herdr 밖·Windows·패인이 시작하지 않음) 전처럼 숨겨서 돌리고 그 이유를 panes.json에 남긴다.
// 기록은 상태 파일과 따로 tasks/<id>/panes.json에 둔다(돌고 있는 Runner의 저장과 섞이지 않게).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { processAlive, reapGroup, runProcess, signalGroup } from './proc.js';
import * as S from './store.js';
import { herdr, loadWake } from './wake.js';

const RUNNER = fileURLToPath(new URL('./pane-run.js', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 패인 자리: 이름표, 나눌 기준 패인(앞에서부터 살아 있는 것), 방향 */
const SLOTS = {
  main: { label: '계획·구현·검사·중재', from: ['rev1', 'rev2'], direction: 'right' },
  rev1: { label: '검증 1', from: ['main', 'rev2'], direction: 'right' },
  rev2: { label: '검증 2', from: ['rev1', 'main'], direction: 'down' },
};

const file = (dir, id) => path.join(S.tasksDir(dir), id, 'panes.json');

/** { session, workspace, label, tabs: { 팀 이름('' 은 작업 전체): { main?, rev1?, rev2? } }, hidden: { reason, at } | null, closed } | null */
export function loadPanes(dir, id) {
  try {
    return JSON.parse(fs.readFileSync(file(dir, id), 'utf8'));
  } catch {
    return null;
  }
}

/** 임시 파일에 쓰고 이름을 바꾼다 (읽는 쪽이 반쯤 쓴 것을 보지 않게). 이 사용자만 읽을 수 있다 */
export function writeWhole(p, text) {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, p);
}

const savePanes = (dir, id, st) => writeWhole(file(dir, id), JSON.stringify(st, null, 2));

/** 작업이 끝나면(가져옴·중단됨) 이 작업의 워크스페이스를 닫는다. 이름이 바뀌었으면 사용자가 쓰는 것일 수 있어 두고, 이미 없으면 기록만 */
export async function closePanes(dir, id) {
  const st = loadPanes(dir, id);
  if (!st?.workspace) return;
  const w = await herdr(st.session, ['workspace', 'get', st.workspace]);
  if (w.error && w.error.code !== 'workspace_not_found') return;
  if (w.result?.workspace?.label === st.label) {
    const r = await herdr(st.session, ['workspace', 'close', st.workspace]);
    if (r.error) return;
  }
  savePanes(dir, id, { ...st, workspace: null, tabs: {}, closed: new Date().toISOString() });
}

/** 셸 한 줄에 넣을 인수 (bash·zsh·fish 공통). 따옴표가 필요 없으면 그대로 */
const quote = (s) => (/^[\w./:@%+=-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/** 패인에 찍히는 명령을 짧게: <데이터 폴더>/run <작업> <호출>. 지금 node와 이 저장소 경로를 담아 다르면 다시 쓴다 */
function runScript(dir) {
  const p = path.join(dir, 'run');
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  const text = `#!/bin/sh\n# logpose가 Herdr 패인에서 호출을 돌릴 때 쓴다: run <작업> <호출 번호>\nexec ${q(process.execPath)} ${q(RUNNER)} ${q(S.tasksDir(dir))}/"$1/calls/$2.pane"\n`;
  let cur = null;
  try {
    cur = fs.readFileSync(p, 'utf8');
  } catch {}
  if (cur !== text) {
    writeWhole(p, text);
    fs.chmodSync(p, 0o700);
  }
  return p;
}

/**
 * 작업 하나의 패인 담당. run(meta, opts)은 runProcess(opts)와 같은 값을 돌려준다.
 * meta: { n(호출 번호), team, slot(main|rev1|rev2), cwd, title, kind }
 */
export function paneHost({ dir, id, env = process.env, platform = process.platform, startMs = 20_000, pollMs = 150 }) {
  let chain = Promise.resolve();
  const label = `logpose ${id}`;

  const session = () => {
    if (env.HERDR_ENV === '1') return env.HERDR_SESSION || 'default';
    return loadWake(dir, id)?.to?.session ?? null; // 서버는 Herdr 밖이어도 작업을 맡긴 에이전트가 Herdr에 있으면 그 세션
  };

  /** herdr 명령 → 결과. 실패하면 던진다 */
  async function ask(sess, args) {
    const r = await herdr(sess, args);
    if (r.error) throw new Error(`Herdr ${args.slice(0, 2).join(' ')} 실패 (${r.error.code})`);
    return r.result;
  }

  /** 그 자리의 패인 (없거나 닫혔으면 만든다). 한 번에 하나씩 부른다 */
  async function paneFor(sess, { team, slot, cwd }) {
    let st = loadPanes(dir, id);
    const save = () => savePanes(dir, id, st);
    // 첫 화면의 oh-my-zsh 업데이트 질문이 명령의 첫 글자를 먹지 않게
    const make = ['--cwd', cwd, '--env', 'DISABLE_AUTO_UPDATE=true', '--no-focus'];
    const name = async (pane, key) => {
      await herdr(sess, ['pane', 'rename', pane, SLOTS[key].label]);
      return pane;
    };
    const w = st?.workspace && st.session === sess ? await herdr(sess, ['workspace', 'get', st.workspace]) : null;
    if (w?.error && w.error.code !== 'workspace_not_found') throw new Error(`Herdr에 물어볼 수 없음 (${w.error.code})`);
    if (!w?.result) {
      const r = await ask(sess, ['workspace', 'create', '--label', label, ...make]);
      st = { session: sess, workspace: r.workspace.workspace_id, label, tabs: {}, hidden: null };
      if (team) await herdr(sess, ['tab', 'rename', r.tab.tab_id, team]);
      else await herdr(sess, ['tab', 'rename', r.tab.tab_id, '작업']);
      st.tabs[team || ''] = { main: await name(r.root_pane.pane_id, 'main') };
      save();
    }
    const tab = (st.tabs[team || ''] ??= {});
    for (const k of Object.keys(tab)) {
      const p = await herdr(sess, ['pane', 'get', tab[k]]);
      if (p.error && p.error.code !== 'pane_not_found') throw new Error(`Herdr에 물어볼 수 없음 (${p.error.code})`);
      if (p.result?.pane?.workspace_id !== st.workspace) delete tab[k];
    }
    if (!Object.keys(tab).length) {
      const r = await ask(sess, ['tab', 'create', '--workspace', st.workspace, '--label', team || '작업', ...make]);
      tab.main = await name(r.root_pane.pane_id, 'main');
    }
    // 검증 2는 검증 1 아래에 두려고 검증 1 자리를 먼저 만든다
    for (const k of slot === 'rev2' ? ['rev1', 'rev2'] : [slot]) {
      if (tab[k]) continue;
      const from = SLOTS[k].from.find((x) => tab[x]);
      const r = await ask(sess, ['pane', 'split', '--pane', tab[from], '--direction', SLOTS[k].direction, ...make]);
      tab[k] = await name(r.pane.pane_id, k);
    }
    save();
    return tab[slot];
  }

  /** 숨겨서 돌린다: 이유를 남긴다 */
  function hide(reason, opts) {
    const st = loadPanes(dir, id) || { session: null, workspace: null, label, tabs: {} };
    if (st.hidden?.reason !== reason) savePanes(dir, id, { ...st, hidden: { reason, at: new Date().toISOString() } });
    return runProcess(opts);
  }

  return {
    async run(meta, opts) {
      if (opts.signal?.aborted) return runProcess(opts);
      if (platform === 'win32') return hide('Windows에서는 아직 패인을 쓰지 않음', opts);
      const sess = session();
      if (!sess) return hide('서버와 작업을 맡긴 에이전트가 Herdr 밖에 있음', opts);
      let pane;
      try {
        const turn = chain.then(() => paneFor(sess, meta));
        chain = turn.catch(() => {});
        pane = await turn;
      } catch (e) {
        return hide(e.message, opts);
      }
      const base = S.callPath(dir, id, meta.n, 'pane');
      const line = [runScript(dir), id, meta.n].map((x) => quote(String(x))).join(' ');
      const r = await runInPane({ base, line, pane, sess, meta, opts, startMs, pollMs });
      if (!r) return hide(`패인 ${pane}에서 호출 ${meta.n}이 시작하지 않음 (다른 명령이 돌고 있을 수 있음)`, opts);
      const st = loadPanes(dir, id);
      if (st?.hidden) savePanes(dir, id, { ...st, hidden: null });
      return r;
    },
  };
}

/** 파일을 읽어 JSON으로. 없으면 null */
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 패인의 셸에 실행기 한 줄을 보내고 끝날 때까지 기다린다. → runProcess와 같은 값(+ interrupted: 패인에서 끊긴 이유) | null(시작하지 않음 — 거둬들였으니 다시 돌려도 된다)
 * <base>.spec(할 일, 실행기가 .taken으로 바꿔 가져간다: 거두기와 가져가기 중 하나만 이긴다) · .live({ pid, pgid }) · .result(반환)
 */
async function runInPane({ base, line, pane, sess, meta, opts, startMs, pollMs }) {
  const f = { spec: `${base}.spec`, live: `${base}.live`, result: `${base}.result` };
  const { signal, onSpawn, graceMs = 1500, ...plain } = opts;
  const clean = () => {
    for (const p of [f.spec, `${f.spec}.taken`, f.live, f.result]) fs.rmSync(p, { force: true });
  };
  clean();
  // 환경은 서버의 것 그대로(숨겨 돌릴 때와 같게). 패인 자신의 HERDR_ 값만 실행기가 더한다
  const env = Object.fromEntries(Object.entries({ ...process.env, ...opts.env }).filter(([k]) => !k.startsWith('HERDR_')));
  writeWhole(f.spec, JSON.stringify({ title: meta.title, kind: meta.kind, server: process.pid, opts: { ...plain, env } }));
  const takeBack = () => {
    try {
      fs.renameSync(f.spec, `${f.spec}.back`);
      fs.rmSync(`${f.spec}.back`, { force: true });
      return true;
    } catch {
      return false; // 실행기가 이미 가져갔다
    }
  };
  const ended = (x) => ({ code: null, signal: null, timedOut: false, aborted: false, reaped: true, out: '', tail: '', ...x });
  // 앞 빈칸: 셸 기록에 남지 않게(대부분의 셸 설정), 첫 글자를 먹는 질문이 떠 있어도 명령은 온전하게
  const sent = await herdr(sess, ['pane', 'run', pane, ` ${line}`], { silent: true });
  const t0 = Date.now();
  let pgid = null;
  let taken = false;
  let stopped = 0;
  try {
    for (;;) {
      let r = readJson(f.result);
      const live = readJson(f.live);
      if (live?.pgid && !pgid) {
        pgid = live.pgid;
        onSpawn?.(pgid);
      }
      if (!r && live && !processAlive(live.pid)) {
        r = readJson(f.result); // 결과를 쓰고 끝난 사이일 수 있다
        if (!r) return ended({ reaped: pgid ? await reapGroup(pgid) : true, aborted: !!signal?.aborted, interrupted: '패인이 닫혀 호출이 끊김' });
      }
      if (r) {
        const own = !!signal?.aborted;
        const cut = r.aborted && !own ? '패인에서 호출이 끊김 (패인을 닫았거나 Ctrl+C)' : null;
        return { ...r, aborted: own && (r.aborted || stopped > 0), reaped: r.reaped !== false && (pgid ? await reapGroup(pgid) : true), ...(cut ? { interrupted: cut } : {}) };
      }
      if (!taken && !fs.existsSync(f.spec)) taken = true;
      if (!taken && (sent.error || signal?.aborted || Date.now() - t0 > startMs) && takeBack()) return signal?.aborted ? ended({ aborted: true }) : null;
      // 가져갔는데 살아 있다는 표시가 없다: 실행기가 뜨자마자 죽었다
      if (taken && !live && Date.now() - t0 > startMs * 2) return ended({ interrupted: '패인의 실행기가 시작하지 못함' });
      if (signal?.aborted && pgid) {
        if (!stopped) {
          stopped = Date.now();
          signalGroup(pgid, 'SIGTERM');
        } else if (Date.now() - stopped > graceMs) signalGroup(pgid, 'SIGKILL');
      }
      await sleep(pollMs);
    }
  } finally {
    clean();
  }
}
