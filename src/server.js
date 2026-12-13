// 로컬 전용 HTTP 서버: 사용자 UI와 API. 127.0.0.1에만 열린다.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

function detail(t, runner) {
  const { planSession, docSession, ...rest } = t;
  return {
    ...rest,
    active: runner.isActive(t.id),
    progress: progress(t),
    items: t.items.map(({ baseTree, sessionId, ...i }) => i),
    // 늦게 도착해 상태에 반영하지 않은 응답 (재시작 전 프로세스의 응답 포함)
    late: runner.store.readLate(t.id).slice(-50),
    lateProblems: runner.store.lateProblems(t.id).map((p) => ({ name: path.basename(p.file), message: p.message })),
    // M1b: 검증 제한은 작업마다 다르다 (예전 작업·검증 명령만으로 판정한 항목·사유를 적은 예외). 없으면 null
    verifyLimit: limitText(t),
    evidence: evidenceTally(t),
  };
}

export function createServer({ store, runner, uiDir, templatesDir }) {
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
      if (req.method === 'GET' && parts[1] === 'tasks' && parts.length === 3) {
        const t = store.get(parts[2]);
        return t ? send(res, 200, detail(t, runner)) : send(res, 404, { error: '작업이 없음' });
      }
      if (req.method === 'GET' && parts[1] === 'templates') {
        const list = fs.existsSync(templatesDir) ? fs.readdirSync(templatesDir).filter((f) => f.endsWith('.md')) : [];
        return send(res, 200, list);
      }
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
