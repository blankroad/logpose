// 로컬 전용 HTTP 서버: 사용자 UI와 API. 127.0.0.1에만 열린다.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { listDocSets } from './docset.js';
import { CodexReviewer } from './review.js';
import { constraintReport, constraintTally, f8Tally, itemOutcome, reqProgress, resultTally, reviewState } from './ledger.js';
import { UserError, evidenceTally, limitText, progress } from './runner.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new UserError('요청이 너무 큼'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new UserError('JSON 형식이 아님'));
      }
    });
  });
}

function summary(t, runner) {
  return {
    id: t.id,
    title: t.title,
    repo: t.repo,
    phase: t.phase,
    paused: t.paused,
    active: runner.isActive(t.id),
    current: t.current,
    costUsd: t.costUsd,
    progress: progress(t),
    unconfirmed: t.acceptance?.decision === 'auto',
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

/** M3: 작업 로그 폴더(data/tasks/<id>/logs)의 파일 하나. 이름은 그 폴더 바로 아래 일반 파일만 (경로 구분자·..·링크 거부) */
function logPath(store, id, name) {
  if (!store.get(id) || !/^[\w][\w.-]*$/.test(name) || name.includes('..')) return null;
  const dir = store.taskFile(id, 'logs');
  const file = path.join(dir, name);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || path.dirname(fs.realpathSync(file)) !== fs.realpathSync(dir)) return null;
  } catch {
    return null;
  }
  return file;
}

function detail(t, runner) {
  const { planSession, docSession, ...rest } = t;
  return {
    ...rest,
    active: runner.isActive(t.id),
    progress: progress(t),
    items: t.items.map(({ baseTree, sessionId, ...i }) => ({ ...i, outcome: itemOutcome(t, i) })),
    // 늦게 도착해 상태에 반영하지 않은 응답 (재시작 전 프로세스의 응답 포함)
    late: runner.store.readLate(t.id).slice(-50),
    lateProblems: runner.store.lateProblems(t.id).map((p) => ({ name: path.basename(p.file), message: p.message })),
    // M1b: 검증 제한은 작업마다 다르다 (예전 작업·검증 명령만으로 판정한 항목·사유를 적은 예외). 없으면 null
    verifyLimit: limitText(t),
    evidence: evidenceTally(t),
    // M3: 요구별 진척(승인 요구마다 연결 항목·검증본·케이스 증거와 상태), 결과 구분 집계, F8 파일럿 집계(모든 작업)
    reqProgress: reqProgress(t),
    results: resultTally(t),
    f8: f8Tally(runner.store.list()),
    // M5: 교차 검토 판정(만료 포함)·미검토 이력, 작업 제약 기록, 이 저장소의 설정별 제약 기록(모델 교체·제약 완화 전후 비교)
    review: reviewState(t),
    constraints: constraintTally(t),
    constraintReport: constraintReport(runner.store.list(), t.repo),
  };
}

export function createServer({ store, runner, uiDir, templatesDir }) {
  // M5: 서버로 띄운 앱은 교차 검토 백엔드로 codex exec를 쓴다 (실행 파일은 LOGPOSE_CODEX_BIN, 기본 codex).
  // 실행기에 이미 백엔드를 넘겼거나(시험의 가짜 바이너리) 명시적으로 null이면 그대로 둔다. 실제 호출은 작업이 검토를 켰을 때만.
  if (runner.reviewer === undefined) runner.reviewer = new CodexReviewer({ bin: process.env.LOGPOSE_CODEX_BIN || 'codex' });
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'POST') {
        // 다른 사이트가 브라우저를 통해 이 서버에 요청을 보내지 못하게 한다:
        // 사용자 정의 헤더는 CORS preflight를 일으키는데, 이 서버는 preflight에 응답하지 않는다.
        if (req.headers['x-todo-client'] !== '1') return send(res, 403, { error: '허용되지 않은 요청' });
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { error: '허용되지 않은 출처' });
      }

      if (parts[0] !== 'api') {
        const file = parts.length ? parts.join('/') : 'index.html';
        const full = path.join(uiDir, file);
        if (!full.startsWith(uiDir + path.sep) || !fs.existsSync(full)) return send(res, 404, 'not found', 'text/plain');
        return send(res, 200, fs.readFileSync(full, 'utf8'), MIME[path.extname(full)] || 'text/plain');
      }

      if (req.method === 'GET' && parts[1] === 'tasks' && parts.length === 2) {
        return send(res, 200, store.list().map((t) => summary(t, runner)));
      }
      // 검증본·미완료 패치 열기: /api/tasks/:id/(checkpoints|partials)/:n[?scope=item] → { entry, files, diff }
      //                     내려받기: /api/tasks/:id/(checkpoints|partials)/:n/patch[?scope=item]
      if (req.method === 'GET' && parts[1] === 'tasks' && (parts[3] === 'checkpoints' || parts[3] === 'partials') && (parts.length === 5 || (parts.length === 6 && parts[5] === 'patch'))) {
        const kind = parts[3] === 'checkpoints' ? 'checkpoint' : 'partial';
        const scope = url.searchParams.get('scope') === 'item' ? 'item' : 'all';
        const v = runner.view(parts[2], kind, parts[4], scope);
        if (!v) return send(res, 404, { error: '없는 검증본·미완료 패치' });
        if (parts.length === 5) return send(res, 200, { entry: v.entry, files: v.files, diff: v.diff, scope });
        // 내려받기는 패치 바이트 그대로 (문자 집합을 붙이지 않음: 다른 인코딩 파일의 바이트를 바꾸지 않게)
        const name = `${parts[2]}-${path.basename(v.file)}`;
        res.writeHead(200, { 'content-type': 'text/x-diff', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store', 'content-length': v.bytes.length });
        return res.end(v.bytes);
      }
      // M3: 시도 기록의 로그 열기 (관문 출력·에이전트 호출의 프롬프트와 응답)
      if (req.method === 'GET' && parts[1] === 'tasks' && parts[3] === 'logs' && parts.length === 5) {
        const file = logPath(store, parts[2], parts[4]);
        if (!file) return send(res, 404, { error: '없는 로그' });
        return send(res, 200, fs.readFileSync(file, 'utf8'), 'text/plain; charset=utf-8');
      }
      // M3: F8 파일럿 집계 (모든 작업, ?repo=로 저장소 하나만)
      if (req.method === 'GET' && parts[1] === 'f8') {
        const repo = url.searchParams.get('repo');
        return send(res, 200, f8Tally(store.list().filter((t) => !repo || t.repo === repo)));
      }
      // M5: 제약 기록 — 설정(모델·검토·제약 세트)별 검사 발동·누락·재시도·비용·고정 회귀 사례 (?repo=로 저장소 하나만)
      if (req.method === 'GET' && parts[1] === 'constraints') {
        return send(res, 200, constraintReport(store.list(), url.searchParams.get('repo') || ''));
      }
      if (req.method === 'GET' && parts[1] === 'tasks' && parts.length === 3) {
        const t = store.get(parts[2]);
        return t ? send(res, 200, detail(t, runner)) : send(res, 404, { error: '작업이 없음' });
      }
      // M4: 문서 양식 목록 — 세트(폴더 + 매니페스트)와 예전 단일 .md 템플릿. 잘못된 세트는 error와 함께 (고를 수 없음)
      if (req.method === 'GET' && parts[1] === 'templates') return send(res, 200, listDocSets(templatesDir));
      if (req.method === 'GET' && parts[1] === 'repo-config') {
        return send(res, 200, store.repoConfig(url.searchParams.get('repo') || ''));
      }
      if (req.method === 'POST' && parts[1] === 'tasks' && parts.length === 2) {
        const t = runner.create(await readJson(req));
        return send(res, 201, detail(t, runner));
      }
      if (req.method === 'POST' && parts[1] === 'tasks' && parts.length === 4) {
        const t = runner.act(parts[2], parts[3], await readJson(req));
        return send(res, 200, detail(t, runner));
      }
      return send(res, 404, { error: '없는 경로' });
    } catch (e) {
      if (e instanceof UserError) return send(res, 400, { error: e.message });
      console.error(e);
      return send(res, 500, { error: e.message });
    }
  });
}
