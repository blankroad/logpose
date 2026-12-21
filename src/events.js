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

/** claude 도구 호출의 구조(라이브 활동용): { tool, id, path?, command?, pattern? } */
function claudeAct(b) {
  const i = b.input && typeof b.input === 'object' ? b.input : {};
  const str = (v) => (typeof v === 'string' ? v : undefined);
  return { tool: String(b.name ?? ''), id: b.id ?? null, path: str(i.file_path) ?? str(i.notebook_path) ?? str(i.path), command: str(i.command), pattern: str(i.pattern) };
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

function claudeLines(ev, line, R) {
  switch (ev.type) {
    case 'system':
      if (ev.subtype === 'init') return [line('start', ['시작', ev.model, ev.session_id && `세션 ${ev.session_id}`].filter(Boolean).join(' · '))];
      // 거부 목록(git commit 등)에 걸린 도구 호출
      if (ev.subtype === 'permission_denied') return [line('error', brief(R(`권한 거부 · ${ev.tool_name || '도구'}${ev.message ? `: ${ev.message}` : ''}`)))];
      // 생각 진행을 알리는 반복 신호(thinking_tokens 따위)는 생각 줄 하나로 (라이브 활동에서 '생각 중'으로 접힌다)
      if (/thinking/i.test(String(ev.subtype || ''))) return [line('thinking', '(생각 중)')];
      return [line('event', `시스템: ${ev.subtype || '알림'}`)];
    case 'assistant': {
      const out = [];
      for (const b of ev.message?.content || []) {
        if (b.type === 'text' && String(b.text).trim()) out.push(line('message', brief(R(b.text))));
        else if (b.type === 'thinking' && String(b.thinking || '').trim()) out.push(line('thinking', brief(`(생각) ${b.thinking}`)));
        else if (b.type === 'tool_use') out.push({ ...line('tool', brief(`› ${b.name} ${toolInput(b.name, b.input)}`)), act: claudeAct(b) });
      }
      return out;
    }
    case 'user': {
      const content = ev.message?.content;
      if (!Array.isArray(content)) return [];
      return content
        .filter((b) => b?.type === 'tool_result')
        .map((b) => ({ ...line('tool-result', brief(`← ${b.is_error ? '오류' : '결과'} ${textOf(b.content)}`, 160)), act: { id: b.tool_use_id ?? null, error: !!b.is_error } }));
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

function codexItem(ev, line, R) {
  const it = ev.item || {};
  const done = ev.type === 'item.completed';
  switch (it.type) {
    case 'command_execution':
      if (ev.type === 'item.started') return [{ ...line('tool', brief(`› $ ${it.command}`)), act: { tool: 'command', id: it.id ?? null, command: String(it.command ?? '') } }];
      if (done) {
        const tail = lastLine(it.aggregated_output);
        const act = { tool: 'command', id: it.id ?? null, command: String(it.command ?? ''), exit: it.exit_code ?? null, error: it.status === 'failed' || (it.exit_code != null && it.exit_code !== 0) };
        return [{ ...line('tool-result', brief(`← exit ${it.exit_code ?? '?'}${tail ? ` · ${tail}` : ''}`, 160)), act }];
      }
      return [];
    case 'agent_message':
      return done ? [line('message', brief(R(it.text)))] : [];
    case 'reasoning':
      return done && String(it.text || '').trim() ? [line('thinking', brief(`(생각) ${it.text}`))] : [];
    case 'file_change':
      return done ? [{ ...line('tool', brief(`✎ ${(it.changes || []).map((c) => `${c.kind} ${c.path}`).join(', ')}`)), act: { tool: 'edit', paths: (it.changes || []).map((c) => String(c.path ?? '')) } }] : [];
    case 'mcp_tool_call':
      if (ev.type === 'item.started') return [];
      return done ? [line('tool', brief(`› mcp ${it.server}.${it.tool}${it.status === 'failed' ? ' (실패)' : ''}`))] : [];
    case 'web_search':
      return done ? [line('tool', brief(`› 검색 ${it.query}`))] : [];
    case 'todo_list':
      return done ? [line('message', `할 일 ${(it.items || []).length}개`)] : [];
    case 'error':
      return done ? [line('error', brief(R(it.message)))] : [];
    default:
      return [];
  }
}

function codexLines(ev, line, R) {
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
      return [line('error', brief(R(`턴 실패: ${ev.error?.message || ''}`)))];
    case 'error':
      return [line('error', brief(R(ev.message)))];
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      return codexItem(ev, line, R);
    default:
      return null;
  }
}

/**
 * 이벤트 하나 → 줄 배열 (보여 줄 것이 없으면 빈 배열).
 * opts.root: 주면 진행 메시지·오류 요약의 격리 사본 경로를 요약으로 자르기 전에 저장소 상대 경로로 바꾼다(상단 라이브 활동용).
 * 상세(실행 중 펼침)는 root 없이 원문 그대로 쓴다.
 */
export function eventLines(ev, { root = '' } = {}) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return [{ t: null, kind: 'text', text: brief(JSON.stringify(ev)) }];
  const t = timeOf(ev);
  const line = (kind, text) => ({ t, kind, text });
  const R = root ? (s) => relPath(s ?? '', root) : (s) => s;
  if (ev.type === 'stream_event') return [];
  const out = claudeLines(ev, line, R) ?? codexLines(ev, line, R);
  return out ?? [line('event', `(${ev.type ?? '이벤트'})`)];
}

/** 로그 한 줄 → 줄 배열 (JSON 객체 줄은 이벤트로, 그 밖은 원문 줄, 빈 줄은 없음). opts.raw면 JSON 줄도 원문 줄로(셸 명령 출력) */
function lineOf(raw, opts = {}) {
  const l = raw.replace(/\r$/, '');
  if (!l.trim()) return [];
  let ev;
  if (!opts.raw && l.trimStart().startsWith('{')) {
    try {
      ev = JSON.parse(l);
    } catch {}
  }
  if (ev && typeof ev === 'object') return eventLines(ev, opts);
  return [{ t: null, kind: 'text', text: l.length > 2000 ? `${l.slice(0, 1999)}…` : l }]; // 들여쓰기 보존
}

/** 로그 원문 → 줄. JSON 객체 줄은 이벤트로, 그 밖은 원문 줄로(빈 줄은 건너뜀). opts는 eventLines와 같다 */
export function toLines(text, opts = {}) {
  const out = [];
  for (const raw of String(text).split('\n')) out.push(...lineOf(raw, opts));
  return out;
}

/** 로그 끝 bytes만큼을 줄로 (앞쪽 반쪽 줄은 버림 — 보여 주는 양의 제한) */
export function tailLog(file, bytes = 64 * 1024) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    return [];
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
    return toLines(buf.subarray(from).toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

// ───────────── 라이브 활동 (현황판 상태 상자의 역할 줄 아래 2~3줄) ─────────────
// 원문 결과·파일 내용·명령 출력·구조화된 최종 반환은 싣지 않는다(지금 실행 중 펼침에 그대로 있다). 출력 간격으로 멈춤을 판정하지 않는다.

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit']);
const RUN_TOOLS = new Set(['Bash', 'command']);
/** 구조화된 최종 반환을 내는 도구 (claude --json-schema) */
const RETURN_TOOLS = new Set(['StructuredOutput']);

/** 활동으로 세는 줄: 도구 호출·결과, 생각, 메시지, 오류 (시작·끝·토큰·알림·원문 출력은 아님) */
export const isActivity = (l) => ['tool', 'tool-result', 'thinking', 'message', 'error'].includes(l?.kind);

/** 메시지가 구조화된 반환(JSON)이나 코드 덩어리인가: 활동 줄 후보에서 뺀다 */
const isPayload = (text) => /^\s*[[{]/.test(String(text ?? '')) || String(text ?? '').includes('```');

const cutTo = (s, max) => {
  const cs = [...String(s ?? '').replace(/\s+/g, ' ').trim()];
  return cs.length > max ? `${cs.slice(0, max - 1).join('')}…` : cs.join('');
};

const PATH_CH = '[\\p{L}\\p{N}_.~-]'; // 경로 이름 글자 (이 앞뒤에 붙은 일치는 다른 경로의 일부)
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 격리 사본 안 절대 경로 → 저장소 상대 경로 (root 자체는 '.').
 * root: 경로 하나 또는 여럿(설정 경로와 심볼릭 링크를 푼 물리 경로). 완전한 경로 접두사만(앞뒤가 경로 이름 글자가 아님),
 * 한 자리에 여러 경로가 맞으면 더 긴 것을 먼저 적용한다
 */
export function relPath(s, root) {
  const out = String(s ?? '');
  const bases = [...new Set([root].flat().flatMap((r) => {
    const b = String(r || '').replace(/[\\/]+$/, '');
    return b ? [b, b.replace(/^\/private(?=\/)/, '')] : [];
  }))].sort((a, b) => b.length - a.length);
  if (!bases.length) return out;
  const key = bases.join('\0');
  if (relRe.key !== key) Object.assign(relRe, { key, re: new RegExp(`(?<!${PATH_CH}|/)(?:${bases.map(reEscape).join('|')})(?:/|(?!${PATH_CH}))`, 'gu') });
  return out.replace(relRe.re, (m) => (m.endsWith('/') ? '' : '.'));
}
const relRe = { key: null, re: null }; // 마지막에 만든 정규식 (같은 사본의 줄마다 다시 만들지 않는다)

/**
 * 셸 감싸기(bash -lc '…' · "…")를 벗긴 명령: -c 인자(셸 단어 하나)의 인용을 셸처럼 푼다 — '…'\''…' 같은 이어 붙인 인용도.
 * 한 단어가 아니거나(인용 밖 공백·연산자) 인용 밖 치환이 있으면 감싼 그대로
 */
function bareCommand(cmd) {
  const s = String(cmd ?? '');
  const m = /^\s*(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+([\s\S]*?)\s*$/.exec(s);
  if (!m) return s;
  const w = m[1];
  let out = '';
  for (let i = 0; i < w.length; ) {
    const c = w[i];
    if (c === "'") {
      const e = w.indexOf("'", i + 1);
      if (e < 0) return s;
      out += w.slice(i + 1, e);
      i = e + 1;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < w.length && w[j] !== '"'; j++) {
        if (w[j] === '\\' && '$`"\\\n'.includes(w[j + 1] ?? '') && w[++j] === '\n') continue; // 줄 잇기는 빠진다
        out += w[j];
      }
      if (j >= w.length) return s;
      i = j + 1;
    } else if (c === '\\') {
      if (w[i + 1] !== '\n') out += w[i + 1] ?? '';
      i += 2;
    } else if (/[\s;&|<>()$`]/.test(c)) return s;
    else out += w[i++];
  }
  return out;
}

/**
 * s[i]에서 시작하는 인용·치환 하나의 끝(다음 위치). 닫히지 않으면 s.length.
 * '…' · $'…' · "…"(안의 치환 포함) · `…` · $(…)·$((…)) · ${…}(안의 인용·치환 포함). 해당 없으면 -1
 */
function skipQuoted(s, i) {
  const c = s[i];
  if (c === "'") {
    const e = s.indexOf("'", i + 1);
    return e < 0 ? s.length : e + 1;
  }
  if (c === '$' && s[i + 1] === "'") {
    for (let j = i + 2; j < s.length; j++) {
      if (s[j] === '\\') j++;
      else if (s[j] === "'") return j + 1;
    }
    return s.length;
  }
  if (c === '`') {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === '\\') j++;
      else if (s[j] === '`') return j + 1;
    }
    return s.length;
  }
  if (c === '"') {
    for (let j = i + 1; j < s.length; ) {
      if (s[j] === '\\') j += 2;
      else if (s[j] === '"') return j + 1;
      else if (s[j] === '`' || (s[j] === '$' && (s[j + 1] === '(' || s[j + 1] === '{'))) j = skipQuoted(s, j);
      else j++;
    }
    return s.length;
  }
  if (c === '$' && s[i + 1] === '(') return skipParen(s, i);
  if (c === '$' && s[i + 1] === '{') {
    // 치환 안: 여는 괄호 깊이를 세고, 인용·이스케이프·안쪽 치환은 통째로 건너뛴다 (공백·따옴표는 바깥 단어의 끝이 아니다)
    let depth = 1;
    for (let j = i + 2; j < s.length; ) {
      const d = s[j];
      if (d === '\\') j += 2;
      else if (isQuote(s, j)) j = skipQuoted(s, j);
      else {
        if (d === '{') depth++;
        else if (d === '}' && --depth === 0) return j + 1;
        j++;
      }
    }
    return s.length;
  }
  return -1;
}

const isQuote = (s, j) => s[j] === "'" || s[j] === '"' || s[j] === '`' || (s[j] === '$' && (s[j + 1] === "'" || s[j + 1] === '(' || s[j + 1] === '{'));
const KEEP_CMD = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time']); // 뒤 단어가 여전히 명령 자리인 예약어
const WORD = /[^\s;&|()<>'"`\\$]+/y;

/**
 * s[i]의 $( … ) (또는 $(( … ))) 끝. 괄호 깊이를 세고 인용·이스케이프·안쪽 치환은 통째로 건너뛴다.
 * case … in의 패턴을 닫는 ')'(와 패턴 앞의 선택적 '(')는 치환의 괄호가 아니다: 명령 자리의 case부터 esac까지
 * 대상 단어 → in → 패턴 → 몸(;; ;& ;;& 뒤 다시 패턴)을 따라간다. 닫히지 않으면 s.length
 */
function skipParen(s, i) {
  let depth = 1;
  const cases = []; // 열린 case: { depth, at: 'subj' | 'head' | 'pat' | 'body' }
  let cmd = true; // 다음 단어가 명령 자리인가 (예약어로 읽힌다)
  for (let j = i + 2; j < s.length; ) {
    const d = s[j];
    const c = cases.at(-1)?.depth === depth ? cases.at(-1) : null;
    const subj = c?.at === 'subj' && !/[\s;&|()<>]/.test(d); // 대상 단어 (인용·치환이어도) — 예약어로 읽지 않는다
    if (subj) c.at = 'head';
    if (/\s/.test(d)) {
      if (d === '\n') cmd = true;
      j++;
    } else if (d === ';') {
      const n = s[j + 1] === ';' ? (s[j + 2] === '&' ? 3 : 2) : s[j + 1] === '&' ? 2 : 1;
      if (n > 1 && c?.at === 'body') c.at = 'pat';
      j += n;
      cmd = true;
    } else if (d === '&' || d === '|') {
      j++;
      cmd = true;
    } else if (d === '(' || d === ')') {
      if (c?.at === 'pat') {
        if (d === ')') c.at = 'body'; // 패턴 끝
      } else if (d === '(') depth++;
      else if (--depth === 0) return j + 1;
      j++;
      cmd = true;
    } else if (d === '\\' || isQuote(s, j)) {
      j = d === '\\' ? j + 2 : skipQuoted(s, j);
      cmd = false;
    } else if (d === '<' || d === '>' || d === '$') {
      j++;
      cmd = false;
    } else {
      WORD.lastIndex = j;
      const w = WORD.exec(s)[0];
      const e = j + w.length;
      const bare = (j === i + 2 || /[\s;&|()]/.test(s[j - 1])) && (e >= s.length || /[\s;&|()<>]/.test(s[e])); // 단어 전체
      const at = subj ? 'subj' : c?.at;
      if (bare && w === 'case' && cmd && at !== 'pat') cases.push({ depth, at: 'subj' });
      else if (bare && w === 'in' && at === 'head') c.at = 'pat';
      else if (bare && w === 'esac' && (at === 'pat' || (at === 'body' && cmd))) cases.pop();
      cmd = bare && cmd && KEEP_CMD.has(w);
      j = e;
    }
  }
  return s.length;
}

/** here-string 인자(셸 단어 하나)의 끝: 인용 안 된 글자·인용·이스케이프·치환을 이어 붙인 것. 공백·; & | < > ( )에서 끝난다 */
function wordEnd(s, i) {
  while (i < s.length) {
    if (s[i] === '\\') i += 2;
    else if (/[\s;&|<>()]/.test(s[i])) break;
    else {
      const e = skipQuoted(s, i);
      i = e < 0 ? i + 1 : e;
    }
  }
  return Math.min(i, s.length);
}

/** here-string(<<<) 인자 단어를 통째로 '<<< …'로 */
function maskHereStrings(s) {
  let out = '';
  let from = 0;
  for (let at = s.indexOf('<<<'); at >= 0; at = s.indexOf('<<<', from)) {
    const w = at + 3 + /^\s*/.exec(s.slice(at + 3))[0].length;
    const end = wordEnd(s, w);
    if (end === w) {
      out += s.slice(from, w);
      from = w;
      continue;
    }
    out += `${s.slice(from, at)}<<< …`;
    from = end;
  }
  return out + s.slice(from);
}

/**
 * 상단에 보일 명령 요약: here-string(<<<) 본문을 빼고 첫 줄까지만 (heredoc 본문은 다음 줄부터라 빠진다).
 * 길이 제한(cutTo)보다 먼저 해서 짧은 첫 줄 뒤 본문이 자리를 채우지 않게 한다. 뒤에 줄이 더 있으면 ' …'
 */
export function commandHead(cmd) {
  const s = maskHereStrings(String(cmd ?? ''));
  const ls = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!ls.length) return '';
  return ls.length > 1 ? `${ls[0]} …` : ls[0];
}

function stepText(x) {
  if (x.kind !== 'run') return x.text;
  if (x.state === 'run') return `${x.cmd} 실행 중`;
  if (x.state === 'fail') return `${x.cmd} 실패${x.exit != null ? ` · 종료 코드 ${x.exit}` : ''}`;
  return x.exit != null ? `${x.cmd} 끝 · 종료 코드 ${x.exit}` : `${x.cmd} 끝`;
}
const toneOf = (x) => (x.state === 'fail' || x.kind === 'err' ? 'bad' : x.state === 'run' ? 'run' : x.state === 'ok' ? 'ok' : 'none');
const isFail = (x) => x.state === 'fail' || x.kind === 'err';
const KEEP = 64; // 들고 있는 단계 수 상한 (넘으면 보일 후보만 남긴다)

/**
 * 호출 하나의 최근 활동을 줄이 올 때마다 이어 갱신한다 (로그 전체를 다시 읽지 않는다).
 * push(lines, seenAt): 새로 완성된 줄들과 그 줄을 처음 본 시각. view() → { steps:[{ text, tone(run|ok|bad|none) }], lastAt, started }
 * - 연속한 생각 줄(thinking_tokens 같은 반복 신호 포함)은 '생각 중' 하나로 접는다
 * - 명령은 실행 중과 끝난 결과(종료 코드)를 구분하고, 시작과 끝은 한 줄(같은 이벤트)로 합친다
 * - 보일 줄(최대 max): 실행 중 명령 → 가장 최근 끝난 명령 결과 → 이전 실패 → 남는 자리는 최근 진행 순. 시간 순서로 보인다
 * - 격리 사본(root) 안 경로는 저장소 상대 경로로. 결과 원문·명령 출력·파일 내용·구조화된 최종 반환은 싣지 않는다
 * - lastAt·started: 실제로 보이는 활동(숨긴 구조화 반환·반환 JSON·같은 이벤트의 반복은 아님)만 갱신한다.
 *   lastAt은 그 줄의 이벤트 시각, 없으면 그 줄을 처음 본 시각(seenAt). 같은 줄을 다시 넣지 않으므로 다시 조회해도 바뀌지 않는다
 */
export function activityTracker({ root = '', max = 3, shell = false } = {}) {
  let steps = [];
  let byId = new Map();
  let lastAt = null;
  let started = false;
  let seq = 0;
  let prov = null; // 셸: 캐리지 리턴으로 갱신 중인, 아직 끝나지 않은 줄 { raw, text }
  const rel = (s) => relPath(s, root);
  const add = (st, id) => {
    st.seq = seq++;
    steps.push(st);
    if (id != null) byId.set(id, st);
    return st;
  };
  /** 끝난 단계를 끝난 자리(지금 순서)로 옮긴다: '마지막 결과'가 맨 뒤에 온다 */
  const moveToEnd = (st) => {
    const i = steps.indexOf(st);
    if (i >= 0) steps.splice(i, 1);
    st.seq = seq++;
    steps.push(st);
  };
  const runStep = (command) => ({ kind: 'run', cmd: cutTo(rel(commandHead(bareCommand(command))), 60), state: 'run', exit: null });

  /** 한 줄을 반영한다. 보이는 활동(단계를 더하거나 바꿈, 생각 중)이면 true — 그때만 started·lastAt을 갱신한다 */
  function one(l, seenAt) {
    if (shell ? l?.kind !== 'text' : !isActivity(l)) return false;
    let same = false;
    if (shell) {
      // 끝난 줄이 쌓이는 중이던 줄을 대신한다 (뒤늦게 줄 끝만 온 같은 줄은 한 번만, 시각도 그대로)
      const text = cutTo(rel(l.text), 100);
      same = prov?.text === text;
      prov = null;
      add({ kind: 'out', text });
    }
    const shown = shell || apply(l);
    if (shown) {
      started = true;
      if (!same) lastAt = l.t ?? seenAt ?? lastAt;
    }
    return shown;
  }

  function apply(l) {
    const a = l.act || {};
    if (l.kind === 'thinking') {
      if (steps.at(-1)?.kind !== 'think') add({ kind: 'think', text: '생각 중' });
      return true;
    }
    if (l.kind === 'tool') {
      if (RETURN_TOOLS.has(a.tool)) return false; // 구조화된 최종 반환: 숨긴다
      if (a.id != null && byId.has(a.id)) return false; // 같은 이벤트를 다시 받음 → 한 줄
      let st;
      if (RUN_TOOLS.has(a.tool) && a.command != null) st = runStep(a.command);
      else if (a.tool === 'Read' && a.path) st = { kind: 'tool', text: `${cutTo(rel(a.path), 60)} 읽음` };
      else if (EDIT_TOOLS.has(a.tool) && (a.path || a.paths?.length)) st = { kind: 'tool', text: `${cutTo(rel(a.path ?? a.paths.join(', ')), 60)} 고침` };
      else if ((a.tool === 'Grep' || a.tool === 'Glob') && a.pattern) st = { kind: 'tool', text: `${cutTo(a.tool === 'Grep' ? `"${a.pattern}"` : a.pattern, 40)} 찾음${a.path ? ` (${cutTo(rel(a.path), 30)})` : ''}` };
      else if (a.tool) st = { kind: 'tool', text: `${cutTo(a.tool, 30)} 사용` };
      else st = { kind: 'tool', text: cutTo(rel(String(l.text).replace(/^[›✎]\s*/, '')), 70) };
      add(st, a.id);
      return true;
    }
    if (l.kind === 'tool-result') {
      let st = a.id != null ? byId.get(a.id) : null;
      if (!st && a.tool === 'command') {
        // id로 못 찾은 명령: 같은 명령이 실행 중이면 그것(같은 이벤트), 아니면 끝난 결과만이라도
        const cmd = runStep(a.command).cmd;
        st = steps.findLast((x) => x.kind === 'run' && x.state === 'run' && x.cmd === cmd) || add(runStep(a.command), a.id);
      }
      if (st?.kind === 'run') {
        st.state = a.error ? 'fail' : 'ok';
        st.exit = a.exit ?? null;
        moveToEnd(st);
        if (a.id != null) byId.delete(a.id);
        return true;
      }
      if (st && a.error && !st.text.endsWith(' · 오류')) st.text = `${st.text} · 오류`;
      return !!st; // 보이는 도구 단계의 결과만 (숨긴 반환의 결과는 아니다)
    }
    if (l.kind === 'message') {
      if (isPayload(l.text)) return false; // 구조화된 반환(JSON)·코드 덩어리: 숨긴다
      add({ kind: 'msg', text: cutTo(rel(l.text), 70) });
      return true;
    }
    if (l.kind === 'error') {
      add({ kind: 'err', text: `오류 · ${cutTo(rel(l.text), 70)}` });
      return true;
    }
    return false;
  }

  /** 보일 단계의 자리(steps 안 위치) */
  function picks() {
    const want = [];
    const idx = (pred, not = []) => steps.findLastIndex((x, i) => pred(x) && !not.includes(i));
    want.push(idx((x) => x.kind === 'run' && x.state === 'run')); // 실행 중 명령
    const done = idx((x) => x.kind === 'run' && x.state !== 'run'); // 가장 최근 끝난 명령 결과
    want.push(done);
    want.push(idx(isFail, [done])); // 이전 실패
    const pick = new Set();
    for (const i of want) if (i >= 0 && pick.size < max) pick.add(i);
    for (let i = steps.length - 1; i >= 0 && pick.size < max; i--) pick.add(i);
    return [...pick].sort((p, q) => p - q);
  }

  /** 오래된 단계를 버린다: 실행 중 명령·보일 후보는 남긴다 */
  function prune() {
    if (steps.length <= KEEP) return;
    const keep = new Set(picks());
    steps.forEach((x, i) => {
      if (x.kind === 'run' && x.state === 'run') keep.add(i);
    });
    for (let i = steps.length - 1; i >= 0 && keep.size < KEEP / 2; i--) keep.add(i);
    const kept = new Set(steps.filter((_, i) => keep.has(i)));
    steps = steps.filter((x) => kept.has(x));
    byId = new Map([...byId].filter(([, st]) => kept.has(st)));
  }

  return {
    /** 줄들을 반영한다. 보이는 활동이 하나라도 있었으면 true */
    push(lines, seenAt = null) {
      let shown = false;
      for (const l of lines || []) shown = one(l, seenAt) || shown;
      prune();
      return shown;
    },
    /**
     * 셸: 아직 끝나지 않은, 쌓이는 중인 줄(개행 전 출력·캐리지 리턴으로 갱신 중인 진행률, 없으면 null)을 맨 끝 줄로 잠시 보인다.
     * 내용이 바뀌었을 때만 보이는 활동(true)으로 started·lastAt(seenAt)을 갱신한다
     */
    partial(raw, seenAt = null) {
      if (!shell || raw == null) {
        prov = null;
        return false;
      }
      if (prov?.raw === raw) return false;
      prov = { raw, kind: 'out', text: cutTo(rel(raw), 100) };
      started = true;
      lastAt = seenAt ?? lastAt;
      return true;
    },
    view() {
      const shown = [...picks().map((i) => steps[i]), ...(prov ? [prov] : [])].slice(-max);
      return { steps: shown.map((x) => ({ text: stepText(x), tone: toneOf(x) })), lastAt, started };
    },
  };
}

/** 호출 출력 줄 → 최근 활동 (activityTracker에 한 번에 넣은 결과): { steps, lastAt, started }. shell이면 출력 마지막 줄들(max 2) */
export function activity(lines, { root = '', seenAt = null, max, shell = false } = {}) {
  const t = activityTracker({ root, max: max ?? (shell ? SHELL_MAX : 3), shell });
  t.push(lines, seenAt);
  return t.view();
}

const EMPTY = Object.freeze({ steps: [], lastAt: null, started: false });
const SHELL_MAX = 2; // 셸 호출(검사·린트)은 출력 마지막 2줄

// ───────────── 로그 이어 읽기: 완전한 이벤트 줄 단위, 조각으로 읽어 파일 전체를 한꺼번에 올리지 않는다 ─────────────
const CHUNK = 1024 * 1024; // 한 번에 읽는 양
const LINE_MAX = 1024 * 1024; // 이보다 긴 줄은 머리·꼬리만 들고 필요한 필드만 살린다(skimEvent)
const HEAD = 256 * 1024;
const TAIL = 64 * 1024;

/** JSON 글에서 "key": 뒤 문자열 값(잘려 있으면 있는 데까지). 이스케이프된 글 안의 \"key\"는 걸리지 않는다 */
function jsonStr(s, key, { last = false, from = 0 } = {}) {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("?)`, 'g');
  re.lastIndex = from;
  let m;
  let hit = null;
  while ((m = re.exec(s))) {
    hit = m;
    if (!last) break;
  }
  if (!hit) return undefined;
  const body = hit[1].replace(/\\(u[0-9a-fA-F]{0,3})?$/, ''); // 잘린 이스케이프는 버린다
  try {
    return JSON.parse(`"${body}"`);
  } catch {
    return body;
  }
}
const TIME_KEYS = ['timestamp', 'time', 'written_at']; // timeOf와 같은 필드·우선순위
const CAP = 256; // 담아 두는 키·시각 값 길이 상한(바이트)

/**
 * 긴 이벤트 줄을 조각으로 받으며 최상위 객체의 시각 필드(TIME_KEYS)만 찾는다 — 잘려 나갈 가운데 구간도 훑는다.
 * JSON 문자열·이스케이프·중첩 깊이를 바이트 단위로 따라가 조각 경계에 걸쳐도 이어 읽는다(구조 글자는 ASCII라 UTF-8에서도 안전).
 * 같은 키가 여러 번이면 마지막 것(JSON.parse와 같다), 문자열이 아닌 값이면 없는 것으로. times() → { 키: 값 } (timeOf에 그대로)
 */
function topTimeScanner() {
  const found = new Map();
  let depth = 0;
  let obj = false; // 최상위가 객체인가
  let inStr = false;
  let esc = false;
  let expectKey = false; // 최상위 객체에서 다음 문자열이 키인가
  let valuePending = false; // 최상위 키의 ':' 뒤 값 시작을 기다리는가
  let lastKey = null;
  let capture = null; // null | 'key' | 'val'
  let cap = [];
  let over = false;
  const decode = () => {
    const raw = Buffer.from(cap).toString('utf8');
    try {
      return JSON.parse(`"${raw}"`);
    } catch {
      return raw;
    }
  };
  const isWs = (b) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
  return {
    feed(buf) {
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (inStr) {
          if (esc) esc = false;
          else if (b === 0x5c) esc = true;
          else if (b === 0x22) {
            inStr = false;
            if (capture === 'key') lastKey = over ? null : decode();
            else if (capture === 'val') found.set(lastKey, decode());
            capture = null;
            continue;
          }
          if (capture) {
            if (cap.length < CAP) cap.push(b);
            else over = true;
          }
          continue;
        }
        if (valuePending && depth === 1 && !isWs(b)) {
          valuePending = false;
          if (b !== 0x22) found.delete(lastKey); // 문자열이 아닌 값: timeOf는 건너뛴다
          else if (TIME_KEYS.includes(lastKey)) {
            inStr = true;
            capture = 'val';
            cap = [];
            over = false;
            continue;
          }
        }
        if (b === 0x22) {
          inStr = true;
          capture = obj && depth === 1 && expectKey ? 'key' : null;
          cap = [];
          over = false;
        } else if (b === 0x7b || b === 0x5b) {
          if (depth === 0) obj = b === 0x7b;
          depth++;
          if (depth === 1) expectKey = true;
        } else if (b === 0x7d || b === 0x5d) depth--;
        else if (obj && depth === 1 && b === 0x3a) {
          expectKey = false;
          valuePending = true;
        } else if (obj && depth === 1 && b === 0x2c) {
          expectKey = true;
          lastKey = null;
        }
      }
    },
    times() {
      return Object.fromEntries(TIME_KEYS.filter((k) => found.has(k)).map((k) => [k, found.get(k)]));
    },
  };
}

/** JSON 글에서 "key": 뒤 수·참거짓·null 값 (마지막 것) */
function jsonLit(s, key) {
  const all = [...s.matchAll(new RegExp(`"${key}"\\s*:\\s*(-?\\d+|true|false|null)`, 'g'))];
  if (!all.length) return undefined;
  return JSON.parse(all.at(-1)[1]);
}

/**
 * 아주 긴 이벤트 줄(긴 명령 출력·도구 결과·파일 내용)의 머리·꼬리에서 활동에 필요한 필드만 살린 이벤트.
 * codex 명령(명령·id·종료 코드·상태), claude 도구 호출(이름·id·경로·명령)과 도구 결과(id·오류), 메시지 첫머리.
 * 긴 값 자체(출력·내용)는 싣지 않는다. 알 수 없는 모양이면 종류만 남긴다(활동이 아니다).
 * ts: 줄 전체를 훑어 찾은 최상위 시각 필드(topTimeScanner) — 어떤 모양으로 살려도 그대로 붙인다(원래 이벤트의 시각).
 */
export function skimEvent(head, tail, ts = {}) {
  const pick = (key) => {
    const t = jsonLit(tail, key);
    return t !== undefined ? t : jsonLit(head, key);
  };
  const type = jsonStr(head, 'type');
  if (/^item\./.test(type ?? '')) {
    const at = head.indexOf('"item"');
    if (jsonStr(head, 'type', { from: Math.max(0, at) }) !== 'command_execution') return { type, ...ts };
    return {
      type,
      ...ts,
      item: {
        id: jsonStr(head, 'id', { from: Math.max(0, at) }) ?? null,
        type: 'command_execution',
        command: jsonStr(head, 'command') ?? '',
        aggregated_output: '',
        exit_code: pick('exit_code') ?? null,
        status: jsonStr(tail, 'status', { last: true }) ?? jsonStr(head, 'status'),
      },
    };
  }
  if (type === 'user' && /"type"\s*:\s*"tool_result"/.test(head)) {
    return { type, ...ts, message: { content: [{ type: 'tool_result', tool_use_id: jsonStr(head, 'tool_use_id') ?? null, is_error: pick('is_error') === true, content: '' }] } };
  }
  if (type === 'assistant') {
    const at = head.search(/"type"\s*:\s*"tool_use"/);
    if (at >= 0) {
      const input = {};
      for (const k of ['file_path', 'notebook_path', 'path', 'command', 'pattern']) {
        const v = jsonStr(head, k, { from: at });
        if (v !== undefined) input[k] = v;
      }
      return { type, ...ts, message: { content: [{ type: 'tool_use', id: jsonStr(head, 'id', { from: at }) ?? null, name: jsonStr(head, 'name', { from: at }) ?? '', input }] } };
    }
    const tx = head.search(/"type"\s*:\s*"text"/);
    if (tx >= 0) return { type, ...ts, message: { content: [{ type: 'text', text: jsonStr(head, 'text', { from: tx }) ?? '' }] } };
  }
  return { type, ...ts };
}

/**
 * 줄 나누기 상태: 지금 쌓는 줄(짧으면 조각 전부, 길면 머리·꼬리만과 최상위 시각을 찾는 훑기).
 * cr(셸 출력): 개행과 캐리지 리턴 모두 줄 경계(CRLF는 사이에 빈 줄이 생기지 않아 한 경계). 쌓이는 중인 줄(진행률 갱신·개행 전 출력)은
 * 끝나기 전에도 pending()으로 볼 수 있다.
 */
function lineSplitter({ cr = false } = {}) {
  let parts = [];
  let len = 0;
  let head = null;
  let tail = null;
  let scan = null;
  const reset = () => {
    parts = [];
    len = 0;
    head = null;
    tail = null;
    scan = null;
  };
  const add = (b) => {
    if (!b.length) return;
    len += b.length;
    if (head) {
      scan.feed(b);
      tail = Buffer.concat([tail, b]);
      if (tail.length > TAIL) tail = Buffer.from(tail.subarray(tail.length - TAIL));
      return;
    }
    parts.push(b);
    if (len > LINE_MAX) {
      const all = Buffer.concat(parts);
      head = Buffer.from(all.subarray(0, HEAD));
      tail = Buffer.from(all.subarray(all.length - TAIL));
      scan = topTimeScanner();
      scan.feed(all);
      parts = [];
    }
  };
  /** 끝난 줄 하나 → 줄 배열 */
  const finish = (opts) => {
    let out;
    if (head) {
      const h = head.toString('utf8');
      out = !opts?.raw && h.trimStart().startsWith('{') ? eventLines(skimEvent(h, tail.toString('utf8'), scan.times()), opts) : [{ t: null, kind: 'text', text: `${h.slice(0, 1999)}…` }];
    } else out = lineOf(Buffer.concat(parts).toString('utf8'), opts);
    reset();
    return out;
  };
  return {
    /** 조각 하나를 넣고 그 안에서 끝난 줄들의 줄 배열을 낸다 (줄 끝을 못 만난 나머지는 쌓아 둔다) */
    feed(buf, opts) {
      const out = [];
      let from = 0;
      let nl = buf.indexOf(0x0a);
      let r = cr ? buf.indexOf(0x0d) : -1;
      while (nl >= 0 || r >= 0) {
        const at = nl < 0 ? r : r < 0 ? nl : Math.min(nl, r);
        add(buf.subarray(from, at));
        out.push(...finish(opts));
        from = at + 1;
        if (at === nl) nl = buf.indexOf(0x0a, from);
        else r = buf.indexOf(0x0d, from);
      }
      add(Buffer.from(buf.subarray(from)));
      return out;
    },
    /** 아직 끝나지 않고 쌓이는 중인 줄(cr일 때만 — 직전 경계가 개행이든 캐리지 리턴이든, 없으면 null). 끝에 잘린 UTF-8 글자는 뺀다 */
    pending() {
      if (!cr || !len) return null;
      const s = (head ?? Buffer.concat(parts)).toString('utf8').replace(/\uFFFD+$/, '');
      return s.trim() ? s : null;
    },
  };
}

/**
 * 진행 중 호출의 로그를 호출마다 이어 읽는다: 처음 조회는 로그 처음부터, 그 뒤로는 읽은 자리부터 새로 완성된 이벤트 줄만 파싱해 활동 요약을 갱신한다.
 * 1MiB 조각으로 읽고, 아주 긴 줄(8MiB 넘는 명령 출력이 든 완료 이벤트 따위)은 머리·꼬리만 들고 명령·종료 코드를 살린다
 * — 고정 바이트 경계에서 완료 이벤트를 잘라 버리지 않고, 파일 전체를 메모리에 한꺼번에 올리지도 않는다.
 * 쓰이는 중인 반쪽 줄은 끝날 때까지 기다린다. 보이는 활동을 처음 본 시각만 기억해 같은 로그를 다시 읽어도 '마지막 활동' 시각이 바뀌지 않는다.
 * 진행 메시지·오류 요약의 격리 사본 경로는 요약으로 자르기 전에 저장소 상대 경로로 바꾼다.
 * read(key, file, now, { root, shell }) → { activity:{ steps, lastAt, started }, seenAt(마지막으로 새 보이는 활동을 처음 본 시각) }
 * shell: 셸 명령(검사·린트)의 출력 — 줄을 이벤트로 해석하지 않고, 출력 마지막 2줄과 그 줄을 처음 본 시각을 활동으로 쓴다.
 *   개행과 캐리지 리턴 모두 줄 경계이고, 끝나지 않은 줄(개행 전 출력·진행률)도 바뀔 때마다 최신 줄로 보인다.
 * 아주 긴 이벤트 줄은 잘려 나갈 가운데도 훑어 최상위 시각 필드를 살린다(topTimeScanner).
 */
export function activityClock() {
  const seen = new Map(); // key → { pos(읽은 바이트), seenAt, tracker, split }
  return {
    read(key, file, now = Date.now(), { root = '', shell = false } = {}) {
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        const s = seen.get(key);
        return { activity: s ? s.tracker.view() : EMPTY, seenAt: s?.seenAt ?? null };
      }
      let s = seen.get(key);
      // 처음 보는 호출(또는 줄어든 로그): 처음부터
      if (!s || size < s.pos) s = { pos: 0, seenAt: null, tracker: activityTracker({ root, shell, max: shell ? SHELL_MAX : 3 }), split: lineSplitter({ cr: shell }) };
      seen.set(key, s);
      if (size > s.pos) {
        const at = new Date(now).toISOString();
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(Math.min(CHUNK, size - s.pos));
          while (s.pos < size) {
            const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - s.pos), s.pos);
            if (n <= 0) break;
            s.pos += n;
            const lines = s.split.feed(buf.subarray(0, n), { root, raw: shell });
            if (lines.length && s.tracker.push(lines, at)) s.seenAt = at;
          }
          // 셸 출력: 아직 줄 끝이 오지 않은 출력(진행률 갱신 포함)도 끝나기 전에 최신 줄로 — 새 바이트가 왔을 때만 본다
          if (shell && s.tracker.partial(s.split.pending(), at)) s.seenAt = at;
        } finally {
          fs.closeSync(fd);
        }
      }
      return { activity: s.tracker.view(), seenAt: s.seenAt };
    },
    /** 더 볼 필요 없는 호출(끝난 호출)의 기억을 지운다 */
    forget(key) {
      seen.delete(key);
    },
  };
}
