// 메인 에이전트 깨우기: 작업이 멈추면(계획 승인 대기·통합 준비됨·한도 도달·막힘·중단됨) 작업을 맡긴 에이전트의 Herdr 패인에 한 줄을 보낸다.
// 메인이 기다리는 방법을 잘못 골랐거나(다른 터미널에서 lp wait) 백그라운드 완료를 받지 못하는 CLI여도 이어 가게 한다.
// 기록은 상태 파일과 따로 tasks/<id>/wake.json에 둔다(돌고 있는 Runner의 저장과 섞이지 않게).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as S from './store.js';
import { listItem } from './view.js';

/** 메인이 볼 일이 생긴 상태 (DONE은 메인이나 사용자가 직접 가져온 것이라 알리지 않는다) */
export const WAKE_ON = new Set(['PLANNED', 'READY', 'LIMIT', 'BLOCKED', 'ABORTED']);
const SESSION = /^[A-Za-z0-9][\w.-]{0,63}$/;
const PANE = /^w[A-Za-z0-9]{1,15}:p[A-Za-z0-9]{1,15}$/;

const wakePath = (dir, id) => path.join(S.tasksDir(dir), id, 'wake.json');

/** 깨우기 기록 { to: { session, pane, terminal, agent, at }, last: { status, result: waiting|sent|failed, reason, at } | null } | null */
export function loadWake(dir, id) {
  try {
    return JSON.parse(fs.readFileSync(wakePath(dir, id), 'utf8'));
  } catch {
    return null;
  }
}

function saveWake(dir, id, w) {
  const p = wakePath(dir, id);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(w, null, 2));
  fs.renameSync(tmp, p);
}

/** herdr 명령 하나 → { result } | { error: { code, message } }. 셸을 거치지 않는다. LOGPOSE_HERDR_BIN은 시험용(.js·.mjs면 지금 node로).
 *  silent: 성공하면 아무것도 내지 않는 명령(pane run) — 종료 코드 0이면 { result: {} } */
export function herdr(session, args, { timeoutMs = 15_000, silent = false } = {}) {
  const bin = process.env.LOGPOSE_HERDR_BIN || 'herdr';
  const script = /\.m?js$/.test(bin);
  const argv = [...(script ? [bin] : []), '--session', session, ...args];
  return new Promise((resolve) => {
    execFile(script ? process.execPath : bin, argv, { timeout: timeoutMs, maxBuffer: 1 << 20, windowsHide: true }, (err, stdout, stderr) => {
      for (const text of [stdout, stderr]) {
        try {
          const j = JSON.parse(String(text).trim());
          if (j?.error) return resolve({ error: { code: String(j.error.code || 'unknown'), message: String(j.error.message || '') } });
          if (j?.result) return resolve({ result: j.result });
        } catch {}
      }
      if (silent && !err) return resolve({ result: {} });
      resolve({ error: { code: err?.code === 'ENOENT' ? 'herdr_not_found' : err?.killed ? 'herdr_timeout' : 'herdr_failed', message: String(err?.message || '응답을 읽을 수 없음').split('\n')[0] } });
    });
  });
}

/** 보낼 글. 앱이 만든 값만 쓴다(작업 제목·에이전트 글은 넣지 않는다). 사용자의 말이 아님을 밝힌다 */
export function wakeText(st, port) {
  const v = listItem(st);
  const lp = `lp${port && port !== 4777 ? ` --port ${port}` : ''}`;
  return `[logpose 자동 알림] ${st.id} ${v.statusText}${st.status === 'PLANNED' ? '' : ` · 조건 충족 ${v.met}/${v.total}`}. 맡긴 작업이 멈췄으니 \`${lp} status ${st.id}\`로 확인하고 이어서 진행한다. 이 글은 logpose가 보낸 것이며 사용자의 결정이 아니다: 승인·다시 시도·가져오기는 사용자가 맡긴 범위에서만 한다.`;
}

/**
 * 깨우기 담당 (서버 하나에 하나). port()는 지금 서버 포트.
 * register: 깨울 패인 등록(에이전트가 있는 패인만). settle: 작업이 멈춘 뒤 알림을 남기고 보낸다. sweep: 재시작 뒤 못 보낸 알림을 마저 보낸다
 */
export function waker({ dir, port = () => null, retryMs = 15_000, giveUpMs = 12 * 3600_000 }) {
  const timers = new Map();
  const busy = new Set();
  let closed = false;

  const load = (id) => {
    try {
      return S.load(dir, id);
    } catch {
      return null;
    }
  };

  async function register(id, body) {
    const { session, pane } = body && typeof body === 'object' ? body : {};
    if (typeof session !== 'string' || !SESSION.test(session) || typeof pane !== 'string' || !PANE.test(pane)) return { ok: false, reason: 'Herdr 세션·패인 값이 올바르지 않음' };
    const r = await herdr(session, ['agent', 'get', pane]);
    const a = r.result?.agent;
    if (!a) return { ok: false, reason: r.error?.code === 'agent_not_found' || !r.error ? `Herdr 패인 ${pane}에 에이전트가 없음` : `Herdr에 물어볼 수 없음 (${r.error.code})` };
    const to = { session, pane, terminal: a.terminal_id ?? null, agent: a.agent ?? null, at: new Date().toISOString() };
    saveWake(dir, id, { to, last: null });
    return { ok: true, session, pane, agent: to.agent };
  }

  /** 한 번 보내 본다 → 다시 해야 하면 true */
  async function attempt(id) {
    const w = loadWake(dir, id);
    if (!w?.to || w.last?.result !== 'waiting') return false;
    const st = load(id);
    // 그 사이 사용자가 화면에서 승인·다시 시도·가져오기를 했으면 옛 알림은 보내지 않는다
    if (!st || st.status !== w.last.status) {
      saveWake(dir, id, { ...w, last: null });
      return false;
    }
    const end = (result, reason = null) => {
      const cur = loadWake(dir, id);
      // 보내는 사이 다른 패인으로 다시 등록했거나 새 알림으로 바뀌었으면 그 기록을 덮어쓰지 않는다
      if (cur?.last?.at === w.last.at && cur.to.at === w.to.at) saveWake(dir, id, { ...cur, last: { ...w.last, result, reason } });
      return result === 'waiting';
    };
    const { session, pane, terminal } = w.to;
    const g = await herdr(session, ['agent', 'get', pane]);
    const a = g.result?.agent;
    if (!a && g.error?.code === 'agent_not_found') return end('failed', `패인 ${pane}에 에이전트가 없음`);
    if (a && terminal && a.terminal_id !== terminal) return end('failed', `패인 ${pane}이 다른 터미널로 바뀜`);
    const r = a ? await herdr(session, ['agent', 'prompt', pane, wakeText(st, port())]) : g;
    if (r.result) return end('sent');
    if (Date.now() - Date.parse(w.last.at) > giveUpMs) return end('failed', `${r.error.code} — 더 시도하지 않음`);
    return end('waiting', r.error.code === 'agent_blocked' ? '에이전트가 승인·질문 창에서 기다리는 중' : r.error.code);
  }

  async function deliver(id) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (busy.has(id)) return;
    busy.add(id);
    let again = false;
    try {
      again = await attempt(id);
    } catch (e) {
      console.error(`logpose: ${id} 깨우기 오류: ${e.message}`);
    } finally {
      busy.delete(id);
    }
    // 보내는 사이 새로 남은 알림도 이어서 보낸다
    if (!again && loadWake(dir, id)?.last?.result === 'waiting') again = true;
    if (again && !closed) timers.set(id, setTimeout(() => deliver(id), retryMs).unref());
  }

  return {
    register,
    /** 작업이 멈췄을 때. except: 그 패인이 스스로 멈춘 것이면 알리지 않는다({ session, pane }) → 첫 시도의 Promise */
    settle(id, { except } = {}) {
      const w = loadWake(dir, id);
      const st = w?.to ? load(id) : null;
      if (!st || !WAKE_ON.has(st.status)) return Promise.resolve();
      if (except && except.session === w.to.session && except.pane === w.to.pane) return Promise.resolve();
      saveWake(dir, id, { ...w, last: { status: st.status, result: 'waiting', reason: null, at: new Date().toISOString() } });
      return deliver(id);
    },
    sweep() {
      for (const id of S.list(dir)) if (!timers.has(id) && loadWake(dir, id)?.last?.result === 'waiting') deliver(id);
    },
    close() {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
