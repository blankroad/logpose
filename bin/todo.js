#!/usr/bin/env node
// 사용법:
//   node bin/todo.js serve [--port 4777] [--data <dir>] [--claude <bin>] [--codex <bin>]
//   node bin/todo.js list  [--data <dir>]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCliAgent } from '../src/agent.js';
import { CodexReviewer } from '../src/review.js';
import { Runner, progress } from '../src/runner.js';
import { createServer } from '../src/server.js';
import { Store } from '../src/store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd = 'serve', ...rest] = process.argv.slice(2);
const opt = (name, def) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : def;
};

const store = new Store(path.resolve(opt('data', process.env.TODO_DATA || path.join(root, 'data'))));
const templatesDir = path.join(root, 'templates', 'docs');

if (cmd === 'serve') {
  const agent = new ClaudeCliAgent({ bin: opt('claude', 'claude') });
  // M5: 교차 검토 백엔드. 저장소 설정에서 검토를 켠 작업만 호출한다 (기본 꺼짐)
  const reviewer = new CodexReviewer({ bin: opt('codex', process.env.LOGPOSE_CODEX_BIN || 'codex') });
  const runner = new Runner({ store, agent, reviewer, templatesDir });
  const port = Number(opt('port', process.env.PORT || 4777));
  createServer({ store, runner, uiDir: path.join(root, 'ui'), templatesDir }).listen(port, '127.0.0.1', () => {
    console.log(`http://127.0.0.1:${port}`);
    runner.resumeAll();
  });
} else if (cmd === 'list') {
  for (const t of store.list()) {
    const p = progress(t);
    console.log(`${t.id}  ${t.phase.padEnd(13)} ${p.itemsDone}/${p.items} 항목  ${t.title}  (${t.repo})`);
  }
} else {
  console.error(`알 수 없는 명령: ${cmd}\n사용법: todo serve [--port N] [--data DIR] [--claude BIN] [--codex BIN] | todo list`);
  process.exit(1);
}
