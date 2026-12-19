// 127.0.0.1의 포트에서 logpose 서버가 응답하는지 본다 (GET /api/tasks).
import http from 'node:http';

const isTasks = (b) => Array.isArray(b?.tasks) && b.tasks.every((t) => /^T-\d+$/.test(t?.id) && typeof t.status === 'string');

/**
 * → { state: 'logpose' | 'absent' | 'other', reason }
 * absent: 연결 거부(듣는 프로그램 없음). other: 그 밖의 응답·끊김·시간 초과
 */
export function probe(port, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let timer;
    const done = (state, reason = null) => {
      clearTimeout(timer);
      resolve({ state, reason });
      req.destroy();
    };
    const req = http.get({ host: '127.0.0.1', port, path: '/api/tasks', agent: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('error', (e) => done('other', e.code || e.message));
      res.on('end', () => {
        if (res.statusCode !== 200) return done('other', `HTTP ${res.statusCode}`);
        try {
          if (isTasks(JSON.parse(Buffer.concat(chunks).toString('utf8')))) return done('logpose');
        } catch {}
        return done('other', 'logpose 형식이 아닌 응답');
      });
    });
    req.on('error', (e) => done(e.code === 'ECONNREFUSED' ? 'absent' : 'other', e.code || e.message));
    timer = setTimeout(() => done('other', `${timeoutMs / 1000}초 안에 응답 없음`), timeoutMs);
  });
}

export const otherProgram = (port, reason) => `127.0.0.1:${port}를 logpose가 아닌 프로그램이 쓰고 있습니다 (${reason}). 그 프로그램을 끄거나 --port로 다른 포트를 쓰세요.`;
