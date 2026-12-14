// 호출 로그(claude stream-json·codex JSONL·검사 출력)를 사람이 읽는 줄로. eventLines·toLines는 순수 함수다.
// 줄: { t(이벤트에 시각 필드가 있을 때만, 없으면 null), kind, text }
// kind: start·message·thinking·tool·tool-result·usage·end·error·text·event
import fs from 'node:fs';

const MAX = 240;

/** 한 줄로 접고 길면 자른다 */
export function brief(s, max = MAX) {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

// 실제 claude stream-json: assistant·user는 timestamp, system·rate_limit_event는 written_at
const timeOf = (ev) => [ev.timestamp, ev.time, ev.written_at].find((v) => typeof v === 'string') ?? null;

function toolInput(name, input = {}) {
  if (input === null || typeof input !== 'object') return brief(input, 160);
  if (typeof input.command === 'string') return `$ ${input.command}`;
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.notebook_path === 'string') return input.notebook_path;
  if (typeof input.pattern === 'string') return `${name === 'Grep' ? `"${input.pattern}"` : input.pattern}${input.path ? ` ${input.path}` : ''}`;
  if (typeof input.url === 'string') return input.url;
  if (typeof input.description === 'string') return input.description;
  if (typeof input.query === 'string') return input.query;
  return JSON.stringify(input);
}

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : '')).join(' ')
      : '';

const lastLine = (s) =>
  String(s || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop() || '';

function claudeLines(ev, line) {
  switch (ev.type) {
    case 'system':
      if (ev.subtype === 'init') return [line('start', ['시작', ev.model, ev.session_id && `세션 ${ev.session_id}`].filter(Boolean).join(' · '))];
      // 거부 목록(git commit 등)에 걸린 도구 호출
      if (ev.subtype === 'permission_denied') return [line('error', brief(`권한 거부 · ${ev.tool_name || '도구'}${ev.message ? `: ${ev.message}` : ''}`))];
      return [line('event', `시스템: ${ev.subtype || '알림'}`)];
    case 'assistant': {
      const out = [];
      for (const b of ev.message?.content || []) {
        if (b.type === 'text' && String(b.text).trim()) out.push(line('message', brief(b.text)));
        else if (b.type === 'thinking' && String(b.thinking || '').trim()) out.push(line('thinking', brief(`(생각) ${b.thinking}`)));
        else if (b.type === 'tool_use') out.push(line('tool', brief(`› ${b.name} ${toolInput(b.name, b.input)}`)));
      }
      return out;
    }
    case 'user': {
      const content = ev.message?.content;
      if (!Array.isArray(content)) return [];
      return content
        .filter((b) => b?.type === 'tool_result')
        .map((b) => line('tool-result', brief(`← ${b.is_error ? '오류' : '결과'} ${textOf(b.content)}`, 160)));
    }
    case 'result': {
      const u = ev.usage || {};
      const tin = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      const parts = [`끝 · ${ev.subtype || ''}${ev.is_error ? ' (오류)' : ''}`];
      if (typeof ev.total_cost_usd === 'number') parts.push(`$${ev.total_cost_usd.toFixed(2)}`);
      if (ev.usage) parts.push(`입력 ${tin} / 출력 ${u.output_tokens || 0}`);
      return [line(ev.is_error ? 'error' : 'end', parts.join(' · '))];
    }
    default:
      return null;
  }
}

function codexItem(ev, line) {
  const it = ev.item || {};
  const done = ev.type === 'item.completed';
  switch (it.type) {
    case 'command_execution':
      if (ev.type === 'item.started') return [line('tool', brief(`› $ ${it.command}`))];
      if (done) {
        const tail = lastLine(it.aggregated_output);
        return [line('tool-result', brief(`← exit ${it.exit_code ?? '?'}${tail ? ` · ${tail}` : ''}`, 160))];
      }
      return [];
    case 'agent_message':
      return done ? [line('message', brief(it.text))] : [];
    case 'reasoning':
      return done && String(it.text || '').trim() ? [line('thinking', brief(`(생각) ${it.text}`))] : [];
    case 'file_change':
      return done ? [line('tool', brief(`✎ ${(it.changes || []).map((c) => `${c.kind} ${c.path}`).join(', ')}`))] : [];
    case 'mcp_tool_call':
      if (ev.type === 'item.started') return [];
      return done ? [line('tool', brief(`› mcp ${it.server}.${it.tool}${it.status === 'failed' ? ' (실패)' : ''}`))] : [];
    case 'web_search':
      return done ? [line('tool', brief(`› 검색 ${it.query}`))] : [];
    case 'todo_list':
      return done ? [line('message', `할 일 ${(it.items || []).length}개`)] : [];
    case 'error':
      return done ? [line('error', brief(it.message))] : [];
    default:
      return [];
  }
}

function codexLines(ev, line) {
  switch (ev.type) {
    case 'thread.started':
      return [line('start', `시작 · 스레드 ${ev.thread_id}`)];
    case 'turn.started':
      return [];
    case 'turn.completed': {
      const u = ev.usage || {};
      return [line('usage', `턴 끝 · 입력 ${u.input_tokens || 0} / 출력 ${u.output_tokens || 0}`)];
    }
    case 'turn.failed':
      return [line('error', brief(`턴 실패: ${ev.error?.message || ''}`))];
    case 'error':
      return [line('error', brief(ev.message))];
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      return codexItem(ev, line);
    default:
      return null;
  }
}

/** 이벤트 하나 → 줄 배열 (보여 줄 것이 없으면 빈 배열) */
export function eventLines(ev) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return [{ t: null, kind: 'text', text: brief(JSON.stringify(ev)) }];
  const t = timeOf(ev);
  const line = (kind, text) => ({ t, kind, text });
  if (ev.type === 'stream_event') return [];
  const out = claudeLines(ev, line) ?? codexLines(ev, line);
  return out ?? [line('event', `(${ev.type ?? '이벤트'})`)];
}

/** 로그 원문 → 줄. JSON 객체 줄은 이벤트로, 그 밖은 원문 줄로(빈 줄은 건너뜀) */
export function toLines(text) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const l = raw.replace(/\r$/, '');
    if (!l.trim()) continue;
    let ev;
    if (l.trimStart().startsWith('{')) {
      try {
        ev = JSON.parse(l);
      } catch {}
    }
    if (ev && typeof ev === 'object') out.push(...eventLines(ev));
    else out.push({ t: null, kind: 'text', text: l.length > 2000 ? `${l.slice(0, 1999)}…` : l }); // 들여쓰기 보존
  }
  return out;
}

/**
 * 로그 파일을 바이트 from부터 읽는다. 마지막 개행까지만 줄로 바꾸고(반쪽 줄은 다음 차례), final이면 끝의 반쪽 줄도 넣는다.
 * max: 한 번에 읽는 최대 바이트(넘으면 그 안의 마지막 개행에서 끊음). → { from, next, size, lines }
 */
export function readLog(file, from = 0, { final = false, max = 1024 * 1024 } = {}) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { from: 0, next: 0, size: 0, lines: [] };
  }
  const start = Math.min(Math.max(0, from), size);
  const len = Math.min(size - start, max);
  if (len <= 0) return { from: start, next: start, size, lines: [] };
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, len, start);
  } finally {
    fs.closeSync(fd);
  }
  const reachedEnd = start + len === size;
  let take;
  if (final && reachedEnd) take = len;
  else {
    const nl = buf.lastIndexOf(0x0a);
    // 한 줄이 max보다 길면 그대로 잘라 넘긴다(멈추지 않게)
    take = nl >= 0 ? nl + 1 : reachedEnd ? 0 : len;
  }
  return { from: start, next: start + take, size, lines: toLines(buf.subarray(0, take).toString('utf8')) };
}

/** fd의 [0, end) 안에서 마지막 개행의 바이트 위치(없으면 -1). 뒤에서부터 덩어리로 읽는다 */
function lastNewlineBefore(fd, end, chunk = 64 * 1024) {
  const buf = Buffer.alloc(chunk);
  for (let hi = end; hi > 0; ) {
    const lo = Math.max(0, hi - chunk);
    const n = fs.readSync(fd, buf, 0, hi - lo, lo);
    const i = buf.subarray(0, n).lastIndexOf(0x0a);
    if (i >= 0) return lo + i;
    hi = lo;
  }
  return -1;
}

/**
 * 로그 끝 bytes만큼을 줄로 (앞쪽 반쪽 줄은 버림 — 보여 주는 양의 제한). final이 아니면(호출 진행 중) 끝의 반쪽 줄도 빼고,
 * next = 파일 전체에서 마지막 개행 뒤 바이트 위치. 끝의 미완성 줄이 창보다 길어 창 안에 개행이 없으면 창 앞쪽에서 찾는다.
 * 이어 받기(readLog)를 next에서 시작하면 그 줄이 완성된 뒤 앞부분까지 온전히 한 줄로 온다. final이면 next = 크기.
 * → { lines, size, next }
 */
export function tailLog(file, bytes = 64 * 1024, { final = false } = {}) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { lines: [], size: 0, next: 0 };
  }
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, buf.length, start);
    let from = 0;
    if (start > 0) {
      const nl = buf.indexOf(0x0a);
      from = nl >= 0 ? nl + 1 : buf.length;
    }
    if (final) return { lines: toLines(buf.subarray(from).toString('utf8')), size, next: size };
    const nl = buf.lastIndexOf(0x0a);
    const to = Math.max(from, nl + 1); // 창 안의 완성된 줄까지 (없으면 빈 줄)
    const next = nl >= 0 ? start + nl + 1 : lastNewlineBefore(fd, start) + 1;
    return { lines: toLines(buf.subarray(from, to).toString('utf8')), size, next };
  } finally {
    fs.closeSync(fd);
  }
}
