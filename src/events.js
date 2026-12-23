// 호출 로그(claude stream-json·codex JSONL·검사 출력)를 사람이 읽는 줄로. eventLines·toLines는 순수 함수다.
// 줄: { t(이벤트에 시각 필드가 있을 때만, 없으면 null), kind, text } — 에이전트 메시지 줄은 say(원문, 요약하지 않음)도
// kind: start·message·thinking·tool·tool-result·usage·end·error·text·event
import fs from 'node:fs';
import os from 'node:os';
import { homePath, relPath } from '../ui/paths.js';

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
  const query = str(i.query); // WebSearch 검색어
  const description = str(i.description); // Bash의 사람이 읽는 설명 (진행 요약의 재료)
  return {
    tool: String(b.name ?? ''),
    id: b.id ?? null,
    path: str(i.file_path) ?? str(i.notebook_path) ?? str(i.path),
    command: str(i.command),
    pattern: str(i.pattern),
    ...(query != null ? { query } : {}),
    ...(description != null && description.trim() ? { description } : {}),
  };
}

// 명령 결과에서 진행 요약에 넘길 줄: 시험 하나의 실패(✖, not ok, FAIL), 시험 수(# pass 9, 3 failed), 오류 첫머리
const FAIL_LINE = /^(?:[✖✗✘]|not ok\b|FAIL(?:ED)?\b|--- FAIL\b)/;
const COUNT_LINE = /^(?:[ℹ#]\s*)?(?:tests|pass|fail|cancelled)\s+\d+$|\b\d+ (?:passed|failed|passing|failing)\b/i;
const ERROR_LINE = /^(?:\w*(?:Error|Exception)\b.*:|error(?:\[\w+\])?:|fatal:)/;
const RESULT_FAILS = 6;
const RESULT_MAX = 700;

/**
 * 명령 결과의 요점 (진행 요약의 재료): 끝 2줄 + 시험 수 줄 + 실패한 시험 줄(같은 시험은 한 번, 최대 6개) + 오류 첫머리 2줄, 나온 순서대로 ' / '로 잇는다.
 * 끝줄만 넘기면 요약이 실패 수를 틀리게 센다. 실패 줄이 있으면 서로 다른 실패 줄이 몇 개인지 앞에 적는다. 없으면 ''
 */
export function resultLines(s) {
  const lines = String(s || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const pick = new Map(); // 줄 번호 → 보일 글
  const seen = new Set();
  let errors = 0;
  lines.forEach((l, i) => {
    if (COUNT_LINE.test(l)) pick.set(i, l);
    else if (FAIL_LINE.test(l)) {
      const name = l.replace(/\s*\([\d.]+\s*m?s\)$/, '');
      if (/failing tests:?$/i.test(name) || seen.has(name)) return;
      seen.add(name);
      if (seen.size <= RESULT_FAILS) pick.set(i, name);
    } else if (ERROR_LINE.test(l) && errors < 2) {
      errors++;
      pick.set(i, l);
    }
  });
  for (let i = Math.max(0, lines.length - 2); i < lines.length; i++) if (!FAIL_LINE.test(lines[i])) pick.set(i, lines[i]);
  const body = [...pick].sort(([a], [b]) => a - b).map(([, l]) => brief(l, 110));
  const head = seen.size ? [`실패 줄 ${seen.size}개${seen.size > RESULT_FAILS ? ` 중 ${RESULT_FAILS}개` : ''}`] : [];
  return [...head, ...body].join(' / ');
}

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : '')).join(' ')
      : '';

/**
 * 에이전트 메시지 줄의 표시용 필드: 전체 원문으로 반환 판정·펜스 접기(sayText)를 먼저 하고 나서 길이를 줄인다 — 긴 코드 블록 뒤의 설명이 남는다.
 * { say: 접은 글(공백·경로 그대로, 아주 길 때만 앞부분. 너비는 화면에서 말줄임) } 또는 반환으로 보고 뺄 메시지면 { say: null, ret: true }
 * (활동은 ret이면 원문 요약(text)으로 대신 보이지 않는다). 상세 줄(text)은 원문 요약 그대로
 */
const SAY_MAX = 4000;
const sayOf = (s) => {
  const said = sayText(s);
  if (said == null) return { say: null, ret: true };
  const cs = [...said];
  return { say: cs.length > SAY_MAX ? `${cs.slice(0, SAY_MAX - 1).join('')}…` : cs.join('') };
};

const lastLine = (s) =>
  String(s || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop() || '';

/** 결과 줄에 실을 요점. 실패는 끝줄(tail)을 따로 실으므로 그것과 같으면 '' */
const resultOut = (s, error) => {
  const out = resultLines(s);
  return error && out === lastLine(s) ? '' : out;
};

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
        if (b.type === 'text' && String(b.text).trim()) out.push({ ...line('message', brief(R(b.text))), ...sayOf(b.text) });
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
        .map((b) => {
          const out = resultOut(textOf(b.content), b.is_error);
          return {
            ...line('tool-result', brief(`← ${b.is_error ? '오류' : '결과'} ${textOf(b.content)}`, 160)),
            act: { id: b.tool_use_id ?? null, error: !!b.is_error, ...(b.is_error ? { tail: brief(R(lastLine(textOf(b.content))), 160) } : {}), ...(out ? { out: brief(R(out), RESULT_MAX) } : {}) },
          };
        });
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
        const error = it.status === 'failed' || (it.exit_code != null && it.exit_code !== 0);
        const out = resultOut(it.aggregated_output, error);
        const act = { tool: 'command', id: it.id ?? null, command: String(it.command ?? ''), exit: it.exit_code ?? null, error, ...(error ? { tail: brief(R(tail), 160) } : {}), ...(out ? { out: brief(R(out), RESULT_MAX) } : {}) };
        return [{ ...line('tool-result', brief(`← exit ${it.exit_code ?? '?'}${tail ? ` · ${tail}` : ''}`, 160)), act }];
      }
      return [];
    case 'agent_message':
      return done ? [{ ...line('message', brief(R(it.text))), ...sayOf(it.text) }] : [];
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

const FENCE = /^\s*(`{3,})/; // 여는 코드 펜스 줄 (뒤에 언어 이름). 닫는 줄은 여는 펜스의 백틱 수 이상이고 뒤에는 공백만

/**
 * 메시지 시작 부분이 유효한 JSON 객체·배열인가: 첫 글자([·{)부터 짝이 맞는 닫는 괄호까지(문자열 안의 괄호·이스케이프는 건너뛴다)를
 * JSON.parse로 확인한다. '[진행] …' 같은 대괄호 표제는 JSON이 아니다
 */
function startsWithJson(s) {
  const from = s.search(/\S/);
  if (from < 0 || (s[from] !== '[' && s[from] !== '{')) return false;
  let depth = 0;
  let str = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (str) {
      if (c === '\\') i++;
      else if (c === '"') str = false;
    } else if (c === '"') str = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (--depth === 0) {
        try {
          JSON.parse(s.slice(from, i + 1));
          return true;
        } catch {
          return false;
        }
      }
    }
  }
  return false;
}

/**
 * 에이전트 메시지 → 활동 줄·메모에 보일 글. 구조화된 반환이면 null(뺀다): 시작 부분이 유효한 JSON 객체·배열인 메시지, 코드 펜스로
 * 시작하는 메시지(펜스로 감싼 반환), 펜스를 빼면 남는 글이 없는 메시지. 그 밖에는(대괄호 표제로 시작하는 설명 포함) 펜스(```json 포함)
 * 안 내용을 '〔코드 n줄〕'로 바꾼 설명 글(닫히지 않은 펜스는 끝까지). 줄바꿈·공백은 그대로 둔다
 */
export function sayText(text) {
  const s = String(text ?? '');
  if (/^\s*```/.test(s) || startsWithJson(s)) return null;
  const out = [];
  let code = null; // 펜스 안이면 지금까지의 줄들
  let end = null; // 지금 펜스를 닫는 줄
  const fold = () => {
    while (code.length && !code.at(-1).trim()) code.pop(); // 닫히지 않은 펜스 끝의 빈 줄은 세지 않는다
    out.push(`〔코드 ${code.length}줄〕`);
    code = null;
  };
  for (const line of s.split(/\r?\n/)) {
    if (code != null) {
      if (end.test(line)) fold();
      else code.push(line);
      continue;
    }
    const m = FENCE.exec(line);
    if (!m) out.push(line);
    // 한 줄 펜스(```npm test```)는 그 자리만
    else if (/^\s*```(?!`).*[^`\s].*```\s*$/.test(line)) out.push(line.replace(/```[\s\S]*```/, '〔코드 1줄〕'));
    else {
      code = [];
      end = new RegExp(`^\\s*\`{${m[1].length},}\\s*$`);
    }
  }
  if (code != null) fold();
  const shown = out.join('\n');
  return shown.replace(/〔코드 \d+줄〕/g, '').trim() ? shown : null;
}

const cutTo = (s, max) => {
  const cs = [...String(s ?? '').replace(/\s+/g, ' ').trim()];
  return cs.length > max ? `${cs.slice(0, max - 1).join('')}…` : cs.join('');
};

export { relPath };

/**
 * 셸 감싸기를 벗긴 명령 (안쪽 인용은 풀지 않는다): bash -lc '…' · "…", 따옴표 없이 낱말 하나를 받는 /bin/zsh -lc ls.
 * 인용 감싸기는 첫 짝 닫는 따옴표에서 끝나고, 그 뒤에 공백만 있을 때만 벗긴다.
 * 감싸기 뒤에 다른 낱말·기호가 이어지면(… -lc ls && make, … -lc 'ls src' >'out') 벗기지 않는다 — 원문 그대로 두면 shellAct가 실행으로 본다
 */
function bareCommand(cmd) {
  const s = String(cmd ?? '');
  const m = /^\s*(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(?:'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|([^\s'"]+))\s*$/.exec(s);
  return m ? (m[1] ?? m[2] ?? m[3]) : s;
}

/**
 * 상단에 보일 명령 요약: 첫 줄까지만 (heredoc 본문은 다음 줄부터라 빠진다). 뒤에 줄이 더 있으면 ' …'.
 * here-string은 첫 <<<부터 그 줄 끝까지를 '<<< …'로 자른다(인용 안의 <<<도 같이 — 셸 문법은 해석하지 않는다).
 * 길이 제한(cutTo)보다 먼저 해서 짧은 첫 줄 뒤 본문이 자리를 채우지 않게 한다
 */
export function commandHead(cmd) {
  const ls = String(cmd ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!ls.length) return '';
  const at = ls[0].indexOf('<<<');
  if (at >= 0) return `${ls[0].slice(0, at)}<<< …`;
  return ls.length > 1 ? `${ls[0]} …` : ls[0];
}

/**
 * 단순 명령의 낱말들 [{ raw(원문 그대로), text(따옴표를 벗긴 글) }]. 따옴표('…' "…")로 묶인 글은 한 낱말이고 그 안의 기호는 보지 않는다.
 * 따옴표 밖의 파이프·&&·;·리다이렉트(< >)·백그라운드(&)·괄호, 어디서든 명령 치환($( ) `), 닫히지 않은 따옴표가 있으면 null.
 * 셸 문법 해석기가 아니다: heredoc·이스케이프·하위 셸은 해석하지 않고 실행으로 둔다
 */
function simpleWords(line) {
  const words = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    let raw = '';
    let text = '';
    while (i < line.length && !/\s/.test(line[i])) {
      const ch = line[i];
      if (ch === "'" || ch === '"') {
        const j = line.indexOf(ch, i + 1);
        if (j < 0) return null;
        const body = line.slice(i + 1, j);
        if (ch === '"' && /\$\(|`|\\/.test(body)) return null;
        raw += line.slice(i, j + 1);
        text += body;
        i = j + 1;
      } else if (/[|&;<>()`\\]/.test(ch) || (ch === '$' && line[i + 1] === '(')) return null;
      else {
        raw += ch;
        text += ch;
        i++;
      }
    }
    words.push({ raw, text });
  }
  return words;
}

const READ_CMDS = new Set(['cat', 'head', 'tail', 'sed', 'nl', 'less', 'wc']);
const SEARCH_CMDS = new Set(['rg', 'grep', 'find', 'ls']);
/**
 * 읽기 명령에서 값을 다음 낱말로 따로 받는 옵션(짧은 이름과 장형 별칭) — 그 값은 파일이 아니다. 붙은 값(-n3·--lines=3)은 한 낱말이라 따로 건너뛰지 않는다.
 * sed의 -e·-f·-l은 스크립트 판정과 함께 shellAct에서 본다
 */
const VALUE_OPTS = {
  head: ['-n', '-c', '--lines', '--bytes'],
  tail: ['-n', '-c', '-s', '--lines', '--bytes', '--sleep-interval', '--pid', '--max-unchanged-stats'],
  nl: ['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w', '--body-numbering', '--section-delimiter', '--footer-numbering', '--header-numbering', '--line-increment', '--join-blank-lines', '--number-format', '--number-separator', '--starting-line-number', '--number-width'],
  wc: ['--files0-from'],
  less: ['-b', '-h', '-j', '-k', '-o', '-O', '-p', '-P', '-t', '-T', '-x', '-y', '-z', '--buffers', '--max-back-scroll', '--jump-target', '--lesskey-file', '--log-file', '--LOG-FILE', '--pattern', '--prompt', '--tag', '--tag-file', '--tabs', '--max-forw-scroll', '--window'],
};
/** 파일이 아닌 인자: 표준 입력(단독 -)과 빈 인자 */
const notFile = (a) => a === '-' || !a.trim();

/**
 * 셸 명령이 파일을 읽거나 찾는 단순 명령인가: { kind: 'read' | 'search', target } | null(실행).
 * 명령 요약(셸 감싸기를 벗긴 첫 줄)의 첫 단어 기준, 파이프·&&·;·리다이렉트가 없는 단순 명령만.
 * 읽기: cat·head·tail·sed -n(-i 없이)·nl·less·wc + 파일 → 대상은 파일 경로. 검색: rg·grep·find·ls·git grep → 대상은 명령 요약 그대로.
 * 옵션 값(VALUE_OPTS)·표준 입력(-)·빈 인자는 파일이 아니고, 파일 인자가 없는 읽기 명령은 실행. -- 뒤의 낱말은 -로 시작해도 파일.
 * 묶음 옵션은 sed(-ne1p: n은 조용히, e·f·l 값은 붙은 나머지 또는 다음 낱말, i는 제자리 고침이라 실행)와 tail(-fn 20)만 보고, less의 +시작 명령(+G)은 파일이 아니다.
 * 여러 줄(heredoc 따위) 명령도 실행
 */
export function shellAct(command) {
  const head = commandHead(bareCommand(command));
  if (!head || head.endsWith(' …')) return null;
  const ws = simpleWords(head);
  if (!ws?.length) return null;
  const cmd = ws[0].text.replace(/^.*\//, '');
  const args = ws.slice(1);
  const search = { kind: 'search', target: head };
  if (cmd === 'git') return args[0]?.text === 'grep' ? search : null;
  if (SEARCH_CMDS.has(cmd)) return search;
  if (!READ_CMDS.has(cmd)) return null;
  const files = [];
  let script = cmd === 'sed'; // sed: -e·-f가 없으면 첫 낱말은 스크립트
  let quiet = false;
  let opts = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].text;
    if (opts && a === '--') opts = false;
    else if (opts && cmd === 'less' && a.startsWith('+')) continue; // 시작 명령(+G·+/패턴)은 파일이 아니다
    else if (opts && /^-./.test(a)) {
      if (cmd === 'sed') {
        if (a.startsWith('--')) {
          if (/^--in-place/.test(a)) return null; // 제자리 고침은 실행
          if (a === '--quiet' || a === '--silent') quiet = true;
          if (/^--(?:expression|file)/.test(a)) script = false;
          if (/^--(?:expression|file|line-length)$/.test(a)) i++; // 값은 다음 낱말
          continue;
        }
        // 짧은 옵션 묶음(-ne1p): 글자마다 본다. e·f·l은 값을 받는다 — 같은 낱말에 붙은 나머지가 값이고(그 뒤는 옵션이 아니다), 없으면 다음 낱말
        for (let j = 1; j < a.length; j++) {
          const c = a[j];
          if (c === 'i') return null; // 제자리 고침(-i·-i.bak)은 실행
          if (c === 'n') quiet = true;
          else if (c === 'e' || c === 'f' || c === 'l') {
            if (c !== 'l') script = false;
            if (j === a.length - 1) i++;
            break;
          }
        }
      } else if (cmd === 'tail' && /^-[a-zA-Z]{2,}/.test(a)) {
        // 짧은 옵션 묶음(-fn 20): 값을 받는 글자(n·c·s)가 낱말 끝이면 값은 다음 낱말, 뒤에 글자가 있으면 붙은 값
        const at = a.slice(1).search(/[ncs]/);
        if (at >= 0 && at + 2 === a.length) i++;
      } else if ((VALUE_OPTS[cmd] || []).includes(a)) i++;
    } else if (script) script = false;
    else if (!notFile(a)) files.push(a);
  }
  if (cmd === 'sed' && !quiet) return null;
  return files.length ? { kind: 'read', target: files.join(' ') } : null;
}

function stepText(x) {
  if (x.kind === 'io') {
    const verb = x.verb === 'read' ? ['읽음', '읽기'] : ['찾음', '찾기'];
    return x.state === 'fail' ? `${x.cmd} ${verb[1]} 실패${x.exit != null ? ` · 종료 코드 ${x.exit}` : ''}` : `${x.cmd} ${verb[0]}`;
  }
  if (x.kind !== 'run') return x.text;
  if (x.state === 'run') return `${x.cmd} 실행 중`;
  if (x.state === 'fail') return `${x.cmd} 실패${x.exit != null ? ` · 종료 코드 ${x.exit}` : ''}`;
  return x.exit != null ? `${x.cmd} 끝 · 종료 코드 ${x.exit}` : `${x.cmd} 끝`;
}
// 셸로 읽기·찾기(io)는 도구 읽기·찾기 줄과 같은 색(실패만 빨강)
const toneOf = (x) => (x.state === 'fail' || x.kind === 'err' ? 'bad' : x.kind === 'io' ? 'none' : x.state === 'run' ? 'run' : x.state === 'ok' ? 'ok' : 'none');
const isFail = (x) => x.state === 'fail' || x.kind === 'err';
const KEEP = 64; // 들고 있는 단계 수 상한 (넘으면 보일 후보만 남긴다)

/**
 * 호출 하나의 최근 활동을 줄이 올 때마다 이어 갱신한다 (로그 전체를 다시 읽지 않는다).
 * push(lines, seenAt): 새로 완성된 줄들과 그 줄을 처음 본 시각. view() → { steps:[{ text, tone(run|ok|bad|none) }], lastAt, started }
 * - 연속한 생각 줄(thinking_tokens 같은 반복 신호 포함)은 '생각 중' 하나로 접는다
 * - 명령은 실행 중과 끝난 결과(종료 코드)를 구분하고, 시작과 끝은 한 줄(같은 이벤트)로 합친다
 * - 보일 줄(최대 max): 실행 중 명령 → 가장 최근 끝난 명령 결과 → 이전 실패 → 남는 자리는 최근 진행 순. 시간 순서로 보인다
 * - 셸 명령 중 파일을 읽거나 찾는 단순 명령(shellAct)은 실행이 아니라 '… 읽음'·'… 찾음' 단계(실패면 '… 읽기 실패 · 종료 코드 n')
 * - 격리 사본(root) 안 경로는 저장소 상대 경로로, 그 밖의 홈(home) 경로는 ~로. 결과 원문·명령 출력·파일 내용·구조화된 최종 반환은 싣지 않는다
 * - 에이전트 메시지는 펜스 안 코드를 '〔코드 n줄〕'로 줄인 설명 글(sayText, 원문 전체로 접은 뒤 줄임 — 줄의 say). 구조화된 반환(ret)은 숨긴다
 * - Grep·Glob 검색 패턴의 홈 경로도 ~
 * - lastAt·started: 실제로 보이는 활동(숨긴 구조화 반환·반환 JSON·같은 이벤트의 반복은 아님)만 갱신한다.
 *   lastAt은 그 줄의 이벤트 시각, 없으면 그 줄을 처음 본 시각(seenAt). 같은 줄을 다시 넣지 않으므로 다시 조회해도 바뀌지 않는다
 */
export function activityTracker({ root = '', home = os.homedir(), max = 3, shell = false, feedMax = FEED_MAX } = {}) {
  let steps = [];
  let byId = new Map();
  let lastAt = null;
  let lastEnd = null; // 마지막 보이는 활동 줄의 로그 안 끝 위치(바이트) — push에 ends를 줄 때만
  let started = false;
  let seq = 0;
  let prov = null; // 셸: 캐리지 리턴으로 갱신 중인, 아직 끝나지 않은 줄 { raw, text }
  const rel = (s) => homePath(relPath(s, root), home);
  const fd = feedTracker(rel, (s) => homePath(s, home));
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
  const runStep = (command) => {
    const io = shellAct(command);
    if (io) return { kind: 'io', verb: io.kind, cmd: cutTo(rel(io.target), 60), state: 'run', exit: null };
    return { kind: 'run', cmd: cutTo(rel(commandHead(bareCommand(command))), 60), state: 'run', exit: null };
  };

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
    if (!shell) fd.apply(l, l.t ?? seenAt ?? null);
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
      else if ((a.tool === 'Grep' || a.tool === 'Glob') && a.pattern) {
        const pat = homePath(a.pattern, home); // 검색 패턴의 홈 경로도 ~ (길이 제한 전에)
        st = { kind: 'tool', text: `${cutTo(a.tool === 'Grep' ? `"${pat}"` : pat, 40)} 찾음${a.path ? ` (${cutTo(rel(a.path), 30)})` : ''}` };
      }
      else if (a.tool) st = { kind: 'tool', text: `${cutTo(a.tool, 30)} 사용` };
      else st = { kind: 'tool', text: cutTo(rel(String(l.text).replace(/^[›✎]\s*/, '')), 70) };
      add(st, a.id);
      return true;
    }
    if (l.kind === 'tool-result') {
      let st = a.id != null ? byId.get(a.id) : null;
      if (!st && a.tool === 'command') {
        // id로 못 찾은 명령: 같은 명령이 실행 중이면 그것(같은 이벤트), 아니면 끝난 결과만이라도
        const y = runStep(a.command);
        st = steps.findLast((x) => x.kind === y.kind && x.state === 'run' && x.cmd === y.cmd) || add(y, a.id);
      }
      if (st?.kind === 'run' || st?.kind === 'io') {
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
      // 원문 전체로 접은 글(say). 반환으로 본 메시지(ret)는 숨기고 원문 요약으로 대신하지 않는다. say가 없는 줄(할 일 요약)만 요약으로 판정
      if (l.ret) return false;
      const said = l.say ?? sayText(l.text);
      if (said == null) return false; // 구조화된 반환(JSON): 숨긴다
      add({ kind: 'msg', text: cutTo(rel(said), 70) });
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

  /** 오래된 단계를 버린다: 진행 중 명령(실행·셸 읽기·셸 검색 — 결과가 호출 id로 이어 붙는다)·보일 후보는 남긴다 */
  function prune() {
    if (steps.length <= KEEP) return;
    const keep = new Set(picks());
    steps.forEach((x, i) => {
      if ((x.kind === 'run' || x.kind === 'io') && x.state === 'run') keep.add(i);
    });
    for (let i = steps.length - 1; i >= 0 && keep.size < KEEP / 2; i--) keep.add(i);
    const kept = new Set(steps.filter((_, i) => keep.has(i)));
    steps = steps.filter((x) => kept.has(x));
    byId = new Map([...byId].filter(([, st]) => kept.has(st)));
  }

  return {
    /** 줄들을 반영한다. 보이는 활동이 하나라도 있었으면 true. ends(줄마다 로그 안 끝 위치)를 주면 마지막 보이는 활동의 끝 위치를 기억한다(lastEnd) */
    push(lines, seenAt = null, ends = null) {
      let shown = false;
      (lines || []).forEach((l, i) => {
        if (one(l, seenAt)) {
          shown = true;
          if (ends?.[i] != null) lastEnd = ends[i];
        }
      });
      prune();
      fd.prune();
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
      return { steps: shown.map((x) => ({ text: stepText(x), tone: toneOf(x) })), lastAt, started, ...fd.view(feedMax) };
    },
    get lastEnd() {
      return lastEnd;
    },
  };
}

const FEED_MAX = 6; // 지금 칸의 활동 줄 수 (실패 결과 줄 포함)
const FEED_KEEP = 32; // 들고 있는 활동 줄 수 상한
const FEED_KIND = { Read: 'read', Grep: 'search', Glob: 'search', WebSearch: 'search' };

/**
 * 지금 칸의 활동 줄(에이전트 호출): 줄마다 { t(이벤트 시각, 없으면 처음 본 시각), kind, target, state?, fail? }.
 * kind: search(검색)·read(읽기)·edit(수정)·run(실행)·memo(메모)·tool(그 밖의 도구)·err(오류).
 * 명령(run)은 실행 중(state run)이다가 결과가 오면 ok·fail, 실패면 fail에 결과 마지막 줄 하나(성공한 결과 원문은 싣지 않는다).
 * 파일을 읽거나 찾는 단순 셸 명령(shellAct)은 read·search 줄(대상은 파일 경로·검색 인자)로 세고, 결과 처리(state·fail)는 명령과 같다.
 * 생각 줄·구조화된 최종 반환·반환 JSON은 싣지 않는다. memo: 에이전트가 마지막으로 쓴 메시지 { t, text } — 펜스 안 코드만 '〔코드 n줄〕'로
 * 줄인 원문(sayText: 연속 공백·줄바꿈·격리 사본 절대 경로 보존, 홈 경로만 ~), 활동 줄의 요약과 따로. 원문이 없는 메시지 줄(codex 할 일 요약)은
 * 메모를 바꾸지 않는다. counts: 이 호출 전체의 읽기·검색·수정·실행 수.
 * rel: 활동 줄 대상의 경로 다듬기(상대 경로·~), home: 메모의 경로 다듬기(~만)
 */
function feedTracker(rel, home = (s) => s) {
  let feed = [];
  let byId = new Map();
  const seen = new Set(); // 받은 도구 호출 id (같은 이벤트·같은 결과를 다시 받아도 한 번)
  const live = new Set(); // 아직 결과가 오지 않은 명령: 목록 정리로 빠져도 결과가 오면 이어 붙인다
  let memo = null;
  const counts = { read: 0, search: 0, edit: 0, run: 0 };
  const add = (x, id) => {
    feed.push(x);
    if (id != null) {
      byId.set(id, x);
      seen.add(id);
    }
    if (counts[x.kind] != null) counts[x.kind]++;
    if (x.state === 'run') live.add(x);
    return x;
  };
  /**
   * 늦게 온 실패: 명령 줄을 지금 순서(맨 뒤)로 옮긴다 — 실패 줄이 바로 아래에 붙고 최근 줄 범위 안에 든다.
   * 집계는 그대로, 시각은 명령을 시작한 시각 그대로(결과 이벤트에는 시각이 없을 때가 많다)
   */
  const moveToEnd = (x) => {
    const i = feed.indexOf(x);
    if (i >= 0) feed.splice(i, 1);
    feed.push(x);
  };
  const runOf = (command, t) => {
    const io = shellAct(command);
    if (io) return { t, kind: io.kind, target: cutTo(rel(io.target), 200), state: 'run' };
    return { t, kind: 'run', target: cutTo(rel(commandHead(bareCommand(command))), 200), state: 'run' };
  };
  function apply(l, t) {
    const a = l.act || {};
    if (l.kind === 'tool') {
      if (RETURN_TOOLS.has(a.tool)) return;
      if (a.id != null && (byId.has(a.id) || seen.has(a.id))) return; // 같은 이벤트를 다시 받음
      if (RUN_TOOLS.has(a.tool) && a.command != null) return void add(runOf(a.command, t), a.id);
      if (EDIT_TOOLS.has(a.tool) && (a.path || a.paths?.length)) return void add({ t, kind: 'edit', target: cutTo(rel(a.path ?? a.paths.join(', ')), 200) }, a.id);
      const kind = FEED_KIND[a.tool];
      if (kind === 'read' && a.path) return void add({ t, kind, target: cutTo(rel(a.path), 200) }, a.id);
      if (kind === 'search' && a.pattern) {
        const pat = home(a.pattern); // 검색 패턴의 홈 경로도 ~ (길이 제한 전에)
        return void add({ t, kind, target: cutTo(`${a.tool === 'Grep' ? `"${pat}"` : pat}${a.path ? ` ${rel(a.path)}` : ''}`, 200) }, a.id);
      }
      if (kind === 'search' && a.query) return void add({ t, kind, target: cutTo(rel(a.query), 200) }, a.id); // WebSearch 검색어
      // 그 밖의 도구: 줄 글자 그대로 (codex 웹 검색은 '› 검색 …')
      const text = String(l.text ?? '').replace(/^[›✎]\s*/, '');
      if (/^검색 /.test(text)) return void add({ t, kind: 'search', target: cutTo(rel(text.slice(3)), 200) }, a.id);
      add({ t, kind: 'tool', target: cutTo(rel(text), 200) }, a.id);
      return;
    }
    if (l.kind === 'tool-result') {
      let x = a.id != null ? byId.get(a.id) : null;
      if (!x && a.id != null && seen.has(a.id)) return; // 이미 끝난 결과를 다시 받음, 또는 정리로 빠진 명령 아닌 줄
      if (!x && a.tool === 'command') {
        const y = runOf(a.command, t);
        x = [...live].findLast((z) => z.kind === y.kind && z.target === y.target) || add(y, a.id);
      }
      if (!x || x.state == null) return; // 명령에서 온 줄(실행·셸 읽기·셸 검색)만 결과를 받는다
      live.delete(x);
      x.state = a.error ? 'fail' : 'ok';
      if (a.error) {
        x.fail = cutTo(rel(a.tail || (a.exit != null ? `종료 코드 ${a.exit}` : '실패')), 200);
        moveToEnd(x);
      }
      if (a.id != null) byId.delete(a.id);
      return;
    }
    if (l.kind === 'message') {
      if (l.ret) return; // 구조화된 반환: 원문 요약으로 대신 보이지 않는다
      const said = l.say ?? sayText(l.text); // say는 이미 원문 전체로 펜스를 접은 글
      if (said == null) return;
      const text = rel(said.trim());
      if (!text) return;
      // 마지막 메모: 에이전트 메시지 원문(say)이 있는 줄만 — 자동으로 만든 할 일 요약('할 일 n개')은 바꾸지 않는다
      if (l.say != null && String(l.say).trim()) memo = { t, text: home(said) };
      add({ t, kind: 'memo', target: cutTo(text, 200) });
      return;
    }
    if (l.kind === 'error') add({ t, kind: 'err', target: cutTo(rel(l.text), 200) });
  }
  return {
    apply,
    prune() {
      if (feed.length <= FEED_KEEP) return;
      feed = feed.slice(-FEED_KEEP);
      const kept = new Set(feed);
      byId = new Map([...byId].filter(([, x]) => kept.has(x) || live.has(x))); // 진행 중 명령은 결과 id로 이어 붙일 수 있게 남긴다
    },
    /** 최근 줄들: 실패 결과 줄까지 세어 max줄 안 */
    view(max) {
      const out = [];
      let n = 0;
      for (let i = feed.length - 1; i >= 0; i--) {
        const x = feed[i];
        const k = x.fail ? 2 : 1;
        if (n + k > max) break;
        n += k;
        out.unshift({ ...x });
      }
      return { feed: out, memo: memo && { ...memo }, counts: { ...counts } };
    },
  };
}

/** 호출 출력 줄 → 최근 활동 (activityTracker에 한 번에 넣은 결과): { steps, lastAt, started }. shell이면 출력 마지막 줄들(max 2) */
export function activity(lines, { root = '', home = os.homedir(), seenAt = null, max, shell = false } = {}) {
  const t = activityTracker({ root, home, max: max ?? (shell ? SHELL_MAX : 3), shell });
  t.push(lines, seenAt);
  return t.view();
}

const EMPTY = Object.freeze({ steps: [], lastAt: null, started: false, feed: [], memo: null, counts: { read: 0, search: 0, edit: 0, run: 0 } });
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
      for (const k of ['file_path', 'notebook_path', 'path', 'command', 'pattern', 'description']) {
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
    /**
     * 조각 하나를 넣고 그 안에서 끝난 줄들의 줄 배열을 낸다 (줄 끝을 못 만난 나머지는 쌓아 둔다).
     * ends(배열)를 주면 낸 줄마다 그 원본 줄의 끝(줄 끝 문자 다음) 위치를 조각 안 위치로 넣는다
     */
    feed(buf, opts, ends) {
      const out = [];
      let from = 0;
      let nl = buf.indexOf(0x0a);
      let r = cr ? buf.indexOf(0x0d) : -1;
      while (nl >= 0 || r >= 0) {
        const at = nl < 0 ? r : r < 0 ? nl : Math.min(nl, r);
        add(buf.subarray(from, at));
        const got = finish(opts);
        out.push(...got);
        if (ends) for (let i = 0; i < got.length; i++) ends.push(at + 1);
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
    /** 아직 줄 끝을 못 만나 쌓아 둔 바이트 수 */
    held: () => len,
  };
}

/**
 * 진행 중 호출의 로그를 호출마다 이어 읽는다: 처음 조회는 로그 처음부터, 그 뒤로는 읽은 자리부터 새로 완성된 이벤트 줄만 파싱해 활동 요약을 갱신한다.
 * 1MiB 조각으로 읽고, 아주 긴 줄(8MiB 넘는 명령 출력이 든 완료 이벤트 따위)은 머리·꼬리만 들고 명령·종료 코드를 살린다
 * — 고정 바이트 경계에서 완료 이벤트를 잘라 버리지 않고, 파일 전체를 메모리에 한꺼번에 올리지도 않는다.
 * 쓰이는 중인 반쪽 줄은 끝날 때까지 기다린다. 보이는 활동을 처음 본 시각만 기억해 같은 로그를 다시 읽어도 '마지막 활동' 시각이 바뀌지 않는다.
 * 진행 메시지·오류 요약의 격리 사본 경로는 요약으로 자르기 전에 저장소 상대 경로로 바꾼다.
 * read(key, file, now, { root, home(기본 이 기기의 홈 — 화면에서 ~로), shell }) → { activity:{ steps, lastAt, started }, seenAt(마지막으로 새 보이는 활동을 처음 본 시각),
 *   lastPos(마지막 보이는 활동 줄의 로그 안 끝 위치 — 진행 요약의 입력 경계와 견주어 요약 뒤 새 활동을 안다) }
 * shell: 셸 명령(검사·린트)의 출력 — 줄을 이벤트로 해석하지 않고, 출력 마지막 2줄과 그 줄을 처음 본 시각을 활동으로 쓴다.
 *   개행과 캐리지 리턴 모두 줄 경계이고, 끝나지 않은 줄(개행 전 출력·진행률)도 바뀔 때마다 최신 줄로 보인다.
 * 아주 긴 이벤트 줄은 잘려 나갈 가운데도 훑어 최상위 시각 필드를 살린다(topTimeScanner).
 */
export function activityClock() {
  const seen = new Map(); // key → { seenAt, tracker, follow(logFollower) }
  return {
    read(key, file, now = Date.now(), { root = '', home = os.homedir(), shell = false } = {}) {
      const old = seen.get(key);
      const s = old || { seenAt: null, tracker: null, follow: null };
      const fresh = () => {
        s.seenAt = null;
        s.tracker = activityTracker({ root, home, shell, max: shell ? SHELL_MAX : 3 });
      };
      if (!old) {
        fresh();
        // 줄어든 로그는 처음부터 (기억한 활동도 처음부터)
        s.follow = logFollower({ cr: shell, onReset: fresh });
      }
      const at = new Date(now).toISOString();
      const r = s.follow.read(file, { root, raw: shell }, (lines, ends) => {
        if (lines.length && s.tracker.push(lines, at, ends)) s.seenAt = at;
      });
      if (r === 'none') return { activity: old ? old.tracker.view() : EMPTY, seenAt: old?.seenAt ?? null, lastPos: old?.tracker.lastEnd ?? null };
      seen.set(key, s);
      // 셸 출력: 아직 줄 끝이 오지 않은 출력(진행률 갱신 포함)도 끝나기 전에 최신 줄로 — 새 바이트가 왔을 때만 본다
      if (r === 'grew' && shell && s.tracker.partial(s.follow.pending(), at)) s.seenAt = at;
      return { activity: s.tracker.view(), seenAt: s.seenAt, lastPos: s.tracker.lastEnd };
    },
    /** 더 볼 필요 없는 호출(끝난 호출)의 기억을 지운다 */
    forget(key) {
      seen.delete(key);
    },
  };
}

/**
 * 로그 하나를 이어 읽는다: 읽은 자리를 기억하고, 새로 완성된 줄만 1MiB 조각마다 each(줄 배열)로 넘긴다(아주 긴 줄은 lineSplitter가 머리·꼬리만).
 * 로그가 줄었으면 처음부터(onReset을 먼저 부른다). cr: 셸 출력(캐리지 리턴도 줄 경계). activityClock과 진행 요약(Summarizer)이 같이 쓴다.
 * read(file, opts(eventLines 인수와 raw), each(줄 배열, 줄마다 로그 안 끝 위치 배열)) → 'none'(파일 없음) | 'same'(새 바이트 없음) | 'grew'
 */
export function logFollower({ cr = false, onReset } = {}) {
  let pos = 0;
  let split = lineSplitter({ cr });
  return {
    read(file, opts, each) {
      let size;
      try {
        size = fs.statSync(file).size;
      } catch {
        return 'none';
      }
      if (size < pos) {
        pos = 0;
        split = lineSplitter({ cr });
        onReset?.();
      }
      if (size === pos) return 'same';
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
        while (pos < size) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
          if (n <= 0) break;
          const at = pos;
          pos += n;
          const ends = [];
          const lines = split.feed(buf.subarray(0, n), opts, ends);
          each(
            lines,
            ends.map((e) => at + e),
          );
        }
      } finally {
        fs.closeSync(fd);
      }
      return 'grew';
    },
    /** 아직 끝나지 않고 쌓이는 중인 줄 (cr일 때만) */
    pending: () => split.pending(),
    /** 지금까지 끝까지 읽어 넘긴 줄의 끝 위치(바이트): 이 위치 앞의 줄은 모두 each로 넘겼다 */
    mark: () => pos - split.held(),
  };
}

// ───────────── 진행 요약의 재료 (요약 에이전트 입력) ─────────────
const DIGEST_KEEP = 400; // 들고 있는 항목 수 상한 (요약 입력은 크기 상한 안에서 최근 것부터 고른다)

/**
 * 진행 요약(sum 역할)에 넘길 활동 항목을 줄이 올 때마다 쌓는다: { seq, t, kind, target, desc?, fail?, out? }.
 * kind: search·read·edit·run·memo·tool·err (지금 칸의 활동 줄과 같은 분류). desc: Bash 설명(input.description),
 * fail: 실패한 명령 결과의 요점(없으면 종료 코드), out: 성공한 명령 결과의 요점(resultLines — 출력이 없으면 끝났다는 것과 종료 코드).
 * 읽기·검색·수정의 결과 본문(파일 내용)은 넣지 않는다. 생각 줄·구조화된 최종 반환도 넣지 않는다.
 * 결과가 오면 출력이 있든 없든 그 항목의 seq를 새로 매겨 '새 활동'으로 다시 센다(끝난 명령을 도는 중으로 요약하지 않게).
 * push(lines, seenAt) → 새 활동이 있었나, since(seq) → 그 뒤의 항목(오래된 것부터), seq: 마지막 번호
 */
export function digestTracker({ root = '', home = os.homedir() } = {}) {
  const rel = (s) => homePath(relPath(s ?? '', root), home);
  let items = [];
  const byId = new Map();
  let seq = 0;
  const add = (x, id) => {
    x.seq = ++seq;
    items.push(x);
    if (id != null) byId.set(id, x);
    if (items.length > DIGEST_KEEP) {
      items = items.slice(-DIGEST_KEEP);
      const kept = new Set(items);
      for (const [k, v] of byId) if (!kept.has(v)) byId.delete(k);
    }
    return true;
  };
  const touch = (x) => {
    x.seq = ++seq;
    const i = items.indexOf(x);
    if (i >= 0) items.splice(i, 1);
    items.push(x);
    return true;
  };
  const runOf = (command, t) => {
    const io = shellAct(command);
    if (io) return { t, kind: io.kind, target: cutTo(rel(io.target), 200) };
    return { t, kind: 'run', target: cutTo(rel(commandHead(bareCommand(command))), 200) };
  };
  function one(l, at) {
    const a = l.act || {};
    const t = l.t ?? at ?? null;
    if (l.kind === 'tool') {
      if (RETURN_TOOLS.has(a.tool)) return false;
      if (a.id != null && byId.has(a.id)) return false;
      let x;
      if (RUN_TOOLS.has(a.tool) && a.command != null) x = runOf(a.command, t);
      else if (EDIT_TOOLS.has(a.tool) && (a.path || a.paths?.length)) x = { t, kind: 'edit', target: cutTo(rel(a.path ?? a.paths.join(', ')), 200) };
      else if (FEED_KIND[a.tool] === 'read' && a.path) x = { t, kind: 'read', target: cutTo(rel(a.path), 200) };
      else if (FEED_KIND[a.tool] === 'search' && (a.pattern || a.query)) x = { t, kind: 'search', target: cutTo(rel(a.pattern ?? a.query) + (a.path ? ` ${rel(a.path)}` : ''), 200) };
      else x = { t, kind: 'tool', target: cutTo(rel(String(l.text ?? '').replace(/^[›✎]\s*/, '')), 200) };
      if (a.description) x.desc = cutTo(a.description, 200);
      return add(x, a.id);
    }
    if (l.kind === 'tool-result') {
      let x = a.id != null ? byId.get(a.id) : null;
      if (!x && a.tool === 'command') {
        x = runOf(a.command, t);
        add(x, a.id);
      }
      if (!x) return false;
      const code = a.exit != null ? `종료 코드 ${a.exit}` : '';
      if (a.error) x.fail = cutTo(rel((x.kind === 'run' && a.out) || a.tail || code || '실패'), RESULT_MAX);
      else if (x.kind === 'run' || x.kind === 'tool') x.out = cutTo(rel(a.out || `끝남${code ? ` (${code})` : ''}`), RESULT_MAX);
      return touch(x);
    }
    if (l.kind === 'message') {
      if (l.ret) return false;
      const said = l.say ?? sayText(l.text);
      if (said == null || !said.trim()) return false;
      return add({ t, kind: 'memo', target: cutTo(rel(said), 400) });
    }
    if (l.kind === 'error') return add({ t, kind: 'err', target: cutTo(rel(l.text), 200) });
    return false;
  }
  return {
    push(lines, seenAt = null) {
      let got = false;
      for (const l of lines || []) got = one(l, seenAt) || got;
      return got;
    },
    since(n = 0) {
      return items.filter((x) => x.seq > n).map((x) => ({ ...x }));
    },
    get seq() {
      return seq;
    },
  };
}
