// 로컬 전용 HTTP 서버: 사용자 UI와 API. 127.0.0.1에만 열린다.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { UserError, progress } from './runner.js';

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
