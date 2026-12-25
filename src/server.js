// 로컬 HTTP 서버: API(DESIGN.md 7)와 현황판 화면(ui/). 127.0.0.1에만 연다. 의존성 없이 node:http.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changeList, filePatch, targetTree } from './diff.js';
import * as E from './engine.js';
import { activityClock, tailLog } from './events.js';
import { callStart, killStale } from './proc.js';
import * as S from './store.js';
import { stopSummaries } from './summary.js';
import * as V from './view.js';
import { closePanes, loadPanes, paneHost } from './panes.js';
import { loadWake, waker } from './wake.js';

export const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
export const BODY_MAX = 1024 * 1024;
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml' };
const ID = /^T-\d+$/;

/** 격리 사본 경로와 심볼릭 링크를 푼 물리 경로 (셸이 물리 경로를 찍어도 상대 경로로). 물리 경로를 못 구하면 설정 경로만 */
function roots(p) {
  try {
    return [p, fs.realpathSync(p)];
  } catch {
    return [p];
  }
}

class HttpError extends Error {
  constructor(status, body) {
    super(body?.error || String(status));
    this.status = status;
    this.body = body;
  }
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/** 본문을 읽는다. 한도를 넘으면 끝까지 받아 버린 뒤 413 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size <= BODY_MAX) chunks.push(d);
    });
    req.on('end', () => (size > BODY_MAX ? reject(new HttpError(413, { error: `본문이 ${BODY_MAX}바이트를 넘음` })) : resolve(Buffer.concat(chunks).toString('utf8'))));
    req.on('error', reject);
  });
}

async function readJson(req, empty) {
  const text = await readBody(req);
  if (!text.trim() && empty !== undefined) return empty;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new HttpError(400, { error: `JSON이 아님: ${e.message}`, errors: [{ field: '(전체)', message: `JSON이 아님: ${e.message}` }] });
  }
}

export const CLEANED_DIFF = '정리한 작업이라 diff를 볼 수 없습니다(격리 사본을 지움)';

/**
 * 변경 목록. 상세와 diff가 같은 기준을 쓴다: 정리 기록이 있고 격리 사본에서 변경 목록을 만들 수 없으면 gone(사본을 지워 diff를 볼 수 없음).
 * 사본이 없는지는 변경 목록을 계산하기 전에 본다(저장된 회차 트리가 없으면 변경 목록은 사본을 읽지 않고 비어 나오므로).
 * 정리했어도 사본을 읽을 수 있으면 그대로 변경 목록을 준다. → { changes } | { gone: true } | { error }
 */
function changesState(st) {
  if (st.cleaned && !(st.workspace && fs.existsSync(st.workspace))) return { gone: true };
  try {
    return { changes: changeList(st.workspace, st.base.startTree, targetTree(st)) };
  } catch (e) {
    return st.cleaned ? { gone: true } : { error: e };
  }
}

/** 상세용: 변경 목록 | 사본을 지웠다는 안내 { unavailable } | null(격리 사본이 없거나 git 실패: 변경 목록 없이 보여 준다) */
function changesOf(st) {
  const c = changesState(st);
  return c.gone ? { unavailable: CLEANED_DIFF } : (c.changes ?? null);
}

const noTask = (id) => new HttpError(404, { error: `작업 없음: ${id}` });

/**
 * 요청 처리기. handler.runs: 이 프로세스가 백그라운드로 돌리는 작업(id → Promise).
 * handler.shutdown(): 서버 종료 — 곧바로(첫 대기 전에) 새 요청·새 작업·새 호출을 막고 돌던 Runner에 알린 뒤, 시간 한도 안에 Runner가 끝나기를 기다리고
 * 그래도 남은 진행 중 호출의 트리를 정리한다(stopRunningCalls)
 */
export function createHandler({ dataDir, port, wakeRetryMs, panes = false } = {}) {
  const dir = S.dataDir(dataDir);
  const wake = waker({ dir, port, ...(wakeRetryMs ? { retryMs: wakeRetryMs } : {}) }); // 작업이 멈추면 맡긴 메인 에이전트의 Herdr 패인에 알린다
  const waking = new Set(); // 보내는 중인 첫 시도 (서버 종료가 잠깐 기다린다)
  const mute = new Map(); // 작업 id → 스스로 중단을 요청한 패인 (자기가 멈춘 것은 알리지 않는다)
  const settle = (id) => {
    const p = wake.settle(id, { except: mute.get(id) }).finally(() => waking.delete(p));
    waking.add(p);
  };
  /** 끊긴 작업을 정리하고, 그래서 막힌 작업의 메인을 깨운다 */
  const recover = async () => {
    for (const id of await E.recover({ dataDir: dir })) settle(id);
  };
  const runs = new Map();
  const life = E.lifecycle(); // 서버 종료 중이면 새 작업·호출을 시작하지 않는다
  const closing = () => new HttpError(503, { error: '서버 종료 중 — 새 작업·실행을 받지 않음' });
  const guard = () => {
    if (life.stopping) throw closing();
  };
  const clock = activityClock(); // 진행 중 호출마다 로그를 이어 읽어 만든 최근 활동 요약과 새 활동을 처음 본 시각 (다시 읽어도 바뀌지 않게)
  let lastRecover = 0;

  const load = (id) => {
    const st = ID.test(id) ? S.load(dir, id) : null;
    if (!st) throw noTask(id);
    return st;
  };
  /** 끝난 작업(가져옴·중단됨)의 Herdr 워크스페이스를 닫는다. 못 닫아도 작업에는 영향이 없다 */
  const donePanes = (id) => closePanes(dir, id).catch((e) => console.error(`logpose: ${id} Herdr 워크스페이스 닫기 오류: ${e.message}`));
  const background = (id) => {
    guard();
    const p = E.runTask(id, { dataDir: dir, life, ...(panes ? { panes: paneHost({ dir, id }) } : {}) })
      .then((st) => st.status === 'ABORTED' && donePanes(id))
      .catch((e) => console.error(`logpose: ${id} 실행 오류: ${e.stack || e}`))
      .finally(() => {
        runs.delete(id);
        settle(id);
      });
    runs.set(id, p);
  };

  async function api(req, url, parts) {
    const { method } = req;
    guard();
    // /api/tasks
    if (parts.length === 1) {
      if (method === 'GET') {
        if (Date.now() - lastRecover > 5000) {
          lastRecover = Date.now();
          await recover();
        }
        const now = Date.now();
        // 파싱할 수 없는 상태 기록은 목록에서 건너뛴다 (그 작업을 직접 조회하면 오류가 그대로 드러난다)
        const tasks = S.list(dir)
          .map((id) => {
            try {
              return S.load(dir, id);
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .map((st) => V.listItem(st, now))
          .reverse();
        return [200, { tasks }];
      }
      if (method === 'POST') {
        const raw = await readJson(req);
        guard(); // 본문을 받는 사이 종료가 시작됐으면 만들지 않는다
        let id;
        try {
          ({ id } = E.createTask(raw, { dataDir: dir }));
        } catch (e) {
          if (e instanceof E.TaskFileError) throw new HttpError(400, { error: '작업 파일 오류', errors: e.errors });
          throw e;
        }
        background(id);
        return [201, { id, status: 'RUNNING' }];
      }
      throw new HttpError(405, { error: `${method} 허용 안 됨` });
    }
    const id = parts[1];
    // /api/tasks/:id
    if (parts.length === 2 && method === 'GET') {
      const st = load(id);
      const now = Date.now();
      const live = {};
      for (const c of st.calls) {
        const key = `${id}:${c.n}`;
        if (c.status === 'running') live[c.n] = clock.read(key, S.callPath(dir, id, c.n, 'log'), now, { root: roots(V.callRoot(st, c)), shell: c.kind === 'shell' });
        else clock.forget(key);
      }
      const w = loadWake(dir, id);
      const pn = loadPanes(dir, id);
      return [200, { ...V.taskDetail(st, { changes: changesOf(st), now, live }), ...(w ? { wake: w } : {}), ...(pn ? { panes: { session: pn.session, workspace: pn.workspace, label: pn.label, hidden: pn.hidden?.reason ?? null } } : {}) }];
    }
    // /api/tasks/:id/diff
    if (parts.length === 3 && parts[2] === 'diff' && method === 'GET') {
      const st = load(id);
      const c = changesState(st);
      if (c.gone) throw new HttpError(410, { error: CLEANED_DIFF, cleaned: st.cleaned });
      if (c.error) throw c.error;
      const b = targetTree(st);
      const ch = c.changes;
      const fc = V.fileConditions(st);
      const files = ch.files.map((f) => ({ ...f, conditions: [...(fc.get(f.path) || [])].sort() }));
      const file = url.searchParams.get('file');
      if (file !== null && !files.some((f) => f.path === file)) throw new HttpError(404, { error: `바뀐 파일이 아님: ${file}` });
      const p = filePatch(st.workspace, st.base.startTree, b, file);
      return [200, { files, add: ch.add, del: ch.del, tree: b, file, patch: p.patch, truncated: p.truncated }];
    }
    // /api/tasks/:id/calls/:n
    if (parts.length === 4 && parts[2] === 'calls' && method === 'GET') {
      const st = load(id);
      const n = /^\d+$/.test(parts[3]) ? Number(parts[3]) : NaN;
      const c = st.calls.find((x) => x.n === n);
      if (!c) throw new HttpError(404, { error: `호출 없음: ${id} #${parts[3]}` });
      const file = (ext) => S.callPath(dir, id, n, ext);
      const read = (ext) => {
        try {
          return fs.readFileSync(file(ext), 'utf8');
        } catch {
          return null;
        }
      };
      let result = c.result ?? null;
      let raw = null;
      if (result === null) {
        raw = read('json');
        if (raw !== null) {
          try {
            result = JSON.parse(raw);
            raw = null;
          } catch {}
        }
      }
      return [200, { call: V.callSummary(st, c), prompt: read('prompt.txt') ?? '', result, raw, lines: tailLog(file('log')) }];
    }
    // /api/tasks/:id/cleanup: GET 미리 보기(지울 것·크기·남길 것), POST 정리
    if (parts.length === 3 && parts[2] === 'cleanup' && (method === 'GET' || method === 'POST')) {
      load(id);
      try {
        if (method === 'GET') return [200, await E.cleanupPreview(id, { dataDir: dir })];
        await readBody(req);
        const st = await E.cleanupTask(id, { dataDir: dir });
        return [200, V.listItem(st)];
      } catch (e) {
        if (e instanceof E.UserError) throw new HttpError(409, { error: e.message });
        throw e;
      }
    }
    // POST /api/tasks/:id/approve { limits?: { maxRounds?, maxUsd?, callTimeoutMin? }, goal?: 문자열, answers?: [문자열], teams?: 'plan' | 'one' }: PLANNED → 확정 한도·목표로 1회차 구현 시작
    // teams: 계획이 둘 이상의 팀으로 나눴을 때 그대로(plan, 기본) 또는 한 팀으로(one) 돌린다
    // goal은 생략만 계획의 goal(빈 글·null·문자열이 아닌 값은 400). answers는 계획 questions와 같은 순서·길이(빈 문자열은 답 없음). 검사는 엔진이 한다
    if (parts.length === 3 && method === 'POST' && parts[2] === 'approve') {
      load(id);
      const body = await readJson(req, {});
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, { error: '본문은 { limits?, goal?, answers? } 객체여야 함' });
      try {
        await recover();
        guard();
        if (runs.has(id)) throw new E.UserError(`${id}는 이미 실행 중`);
        const st = E.approveTask(id, { limits: body.limits, goal: body.goal, answers: body.answers, teams: body.teams }, { dataDir: dir });
        background(id);
        // 답을 보냈을 때만 응답에 answers (보내지 않은 승인의 응답은 지금과 같다)
        // 팀을 고르는 계획(둘 이상의 팀)이면 응답에 teams(plan | one)와 팀 수 (나누지 않은 계획의 응답은 지금과 같다)
        const split = st.plan.teams ? { teams: st.plan.teams, teamCount: st.teams?.length ?? 1 } : {};
        return [202, { id, status: 'RUNNING', limits: st.task.limits, goal: st.plan.goal ?? null, ...(body.answers !== undefined ? { answers: st.plan.answers } : {}), ...split }];
      } catch (e) {
        if (e instanceof E.ApproveError) throw new HttpError(400, { error: e.message });
        if (e instanceof E.UserError) throw new HttpError(409, { error: e.message });
        throw e;
      }
    }
    // POST /api/tasks/:id/wake { session, pane }: 작업이 멈추면 알릴 메인 에이전트의 Herdr 패인 등록 → { ok, session, pane, agent, status } | { ok: false, reason, status }
    if (parts.length === 3 && method === 'POST' && parts[2] === 'wake') {
      load(id);
      const r = await wake.register(id, await readJson(req, {}));
      return [200, { ...r, status: load(id).status }];
    }
    // POST /api/tasks/:id/{abort|retry|import}
    if (parts.length === 3 && method === 'POST' && ['abort', 'retry', 'import'].includes(parts[2])) {
      load(id);
      const op = parts[2];
      try {
        if (op === 'abort') {
          // 본문 { herdr?: { session, pane } }: 중단을 요청한 에이전트의 패인. 그 패인에는 중단됨을 알리지 않는다
          const by = (await readJson(req, {}))?.herdr;
          const running = runs.has(id);
          let st;
          try {
            if (by) mute.set(id, by);
            st = await E.abortTask(id, { dataDir: dir });
            if (running) await runs.get(id);
            else {
              await donePanes(id);
              settle(id); // 돌던 작업은 실행이 끝날 때 알린다
            }
          } finally {
            mute.delete(id);
          }
          return [200, { ...V.listItem(st), imported: st.imported ?? null }];
        }
        // retry { limits?: { maxUsd?, callTimeoutMin? } }: 한도를 주면 올린 뒤(엔진이 검사, 잘못되면 400·BLOCKED 그대로) 막힌 단계부터
        if (op === 'retry') {
          const body = await readJson(req, {});
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, { error: '본문은 { limits? } 객체여야 함' });
          await recover();
          guard();
          let st = load(id);
          if (st.status !== 'BLOCKED') throw new E.UserError(`${id}는 ${st.status} 상태라 다시 시도할 수 없음 (BLOCKED만)`);
          if (runs.has(id)) throw new E.UserError(`${id}는 이미 실행 중`);
          if (body.limits !== undefined) st = E.raiseLimits(id, body.limits, { dataDir: dir });
          background(id); // runTask가 기다리기 전에 RUNNING으로 저장한다 (올린 한도는 runTask가 상태를 다시 읽어 쓴다)
          // 한도를 보냈을 때만 응답에 limits (한도 없는 다시 시도의 응답은 지금과 같다)
          return [202, { id, status: 'RUNNING', ...(body.limits !== undefined ? { limits: st.task.limits } : {}) }];
        }
        const body = await readJson(req, {});
        const mode = body && typeof body === 'object' ? body.mode : undefined;
        if (mode !== 'patch' && mode !== 'branch') throw new HttpError(400, { error: `mode는 patch | branch (${JSON.stringify(mode)})` });
        const st = await E.importTask(id, mode, { dataDir: dir });
        await donePanes(id);
        return [200, { ...V.listItem(st), imported: st.imported }];
      } catch (e) {
        if (e instanceof E.ApproveError) throw new HttpError(400, { error: e.message });
        if (e instanceof E.UserError || e instanceof E.ImportError) throw new HttpError(409, { error: e.message });
        throw e;
      }
    }
    throw new HttpError(404, { error: `없는 경로: ${method} ${url.pathname}` });
  }

  function staticFile(res, pathname) {
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    const m = /^[\w-][\w.-]*\.(html|js|css|svg)$/.exec(name);
    const file = m && path.join(UI_DIR, name);
    if (!file || !fs.existsSync(file)) return send(res, 404, { error: `없음: ${pathname}` });
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'content-type': TYPES[m[1]], 'cache-control': 'no-cache', 'content-length': body.length });
    res.end(body);
  }

  const handler = async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return send(res, 400, { error: '잘못된 주소' });
    }
    try {
      if (url.pathname.startsWith('/api/')) {
        // 브라우저 위조 방지: 다른 처리보다 먼저
        if (req.method === 'POST' && req.headers['x-todo-client'] !== '1') throw new HttpError(403, { error: 'x-todo-client: 1 헤더가 필요함' });
        const parts = url.pathname.slice(5).split('/').filter(Boolean).map(decodeURIComponent);
        if (parts[0] !== 'tasks') throw new HttpError(404, { error: `없는 경로: ${url.pathname}` });
        const [status, body] = await api(req, url, parts);
        return send(res, status, body);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, { error: `${req.method} 허용 안 됨` });
      return staticFile(res, url.pathname);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, e.body);
      console.error(`logpose: ${req.method} ${url.pathname}: ${e.stack || e}`);
      return send(res, 500, { error: String(e.message || e) });
    }
  };
  handler.runs = runs;
  handler.life = life;
  handler.wake = wake;
  handler.settle = settle;
  handler.shutdown = async ({ timeoutMs = 20_000, platform = process.platform, ops } = {}) => {
    E.beginShutdown(life); // 동기: 이 줄 뒤로 새 작업·새 호출은 시작되지 않는다
    let timer;
    await Promise.race([Promise.allSettled([...runs.values()]), new Promise((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
    // 끊긴 작업의 메인을 깨우는 첫 시도까지만 잠깐 기다린다 (못 보낸 것은 다음 시작 때 보낸다)
    let wt;
    await Promise.race([Promise.allSettled([...waking]), new Promise((r) => (wt = setTimeout(r, 5000)))]);
    clearTimeout(wt);
    wake.close();
    // 시간 안에 끝나지 않은 Runner의 진행 중 호출: 같은 생성 시각일 때만 트리를 끝낸다(상태는 그대로 — 다음 시작의 재시작 정리가 확인한다)
    return stopRunningCalls({ dataDir: dir, platform, ops, life });
  };
  return handler;
}

/**
 * Windows 서버 종료 때(Runner가 시간 안에 끝나지 않은 경우): 이 프로세스가 돌리던(runner.pid) RUNNING 작업의 진행 중 호출마다, 기록한 리더(조회한
 * 생성 시각이 정확히 같을 때만)와 기록한 자손(c.tracked, 각자의 신원), 그 자손 트리를 끝내고 사라진 것을 확인한다(killStale). 생성 시각을 모르는 리더는 끝내지 않는다(gone false).
 * 호출의 상태는 바꾸지 않는다(다음 시작의 재시작 정리가 다시 확인해 끊김 또는 reap 막힘으로 둔다). 정리 중 새로 확인한 자손 신원만 기록에 더해 저장한다 —
 * 아직 돌던 Runner(life.live)가 있으면 그 상태 기록에 더해 그 Runner가 저장한다(덮어쓰지 않게).
 * POSIX는 아무것도 하지 않는다(지금처럼 재시작 정리에 맡김). → [{ id, n, pgid, gone }]
 */
export async function stopRunningCalls({ dataDir, platform = process.platform, ops, life } = {}) {
  if (platform !== 'win32') return [];
  const dir = S.dataDir(dataDir);
  const out = [];
  for (const id of S.list(dir)) {
    const R = life?.live?.get(id);
    let st;
    try {
      st = R ? R.st : S.load(dir, id);
    } catch {
      continue;
    }
    if (!st || st.status !== 'RUNNING' || st.runner?.pid !== process.pid) continue;
    const save = () => (R ? R.save() : S.save(dir, st));
    for (const c of st.calls) {
      if (c.status !== 'running' || !Number.isInteger(c.pgid)) continue;
      const gone = await killStale(c.pgid, callStart(c, platform), { platform, ops, tracked: c.tracked || [], onTrack: (ids) => E.addTracked(c, ids) && save() });
      out.push({ id, n: c.n, pgid: c.pgid, gone });
    }
  }
  return out;
}

/** 재시작 처리(E.recover) 뒤 127.0.0.1에 연다. → { server, port, url, runs, close() } */
export async function startServer({ dataDir, port = 4777, host = '127.0.0.1', wakeRetryMs, panes = false } = {}) {
  const dir = S.dataDir(dataDir);
  const cut = await E.recover({ dataDir: dir });
  let actual = null;
  const handler = createHandler({ dataDir: dir, port: () => actual, wakeRetryMs, panes });
  const server = http.createServer((req, res) => {
    handler(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  actual = server.address().port;
  // 앞 서버와 함께 끊긴 작업과 못 보낸 알림: 메인을 깨운다
  for (const id of cut) handler.settle(id);
  handler.wake.sweep();
  return {
    server,
    port: actual,
    url: `http://${host}:${actual}`,
    runs: handler.runs,
    /**
     * 서버 종료(모든 플랫폼의 serve 종료 신호): 첫 대기 전에 수신을 닫기 시작하고(server.close) 새 요청·작업·호출을 막은 뒤(handler.shutdown),
     * Runner(팀으로 도는 작업은 모든 팀 Runner)가 진행 중 호출의 프로세스를 끝내고 상태(BLOCKED 재시작으로 끊김)를 저장하기를 기다리고 연결을 닫는다.
     * → 남은 호출 정리 결과 [{ id, n, pgid, gone }]
     */
    stop: (opts) => {
      const closed = new Promise((resolve) => server.close(() => resolve()));
      stopSummaries(); // 진행 요약은 보기 위한 것: 서버를 끄면 기다리지 않고 끝낸다
      const done = handler.shutdown(opts);
      return done.then(async (left) => {
        server.closeAllConnections?.();
        await closed;
        return left;
      });
    },
    close: () =>
      new Promise((resolve) => {
        stopSummaries(); // 진행 요약 프로세스는 서버와 함께 끝낸다 (본 호출은 지금처럼 재시작 정리에 맡김)
        handler.wake.close();
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
