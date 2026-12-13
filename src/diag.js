// 실패·오류 안내 (M1b): 도구 출력에서 위치(파일:줄)·규칙(린트 규칙 ID, TS 오류 코드, 오류 코드)·도구가 알려 준 해결법을 읽는다.
// 판정에는 쓰지 않는다 (판정은 종료 코드·실행 보고·케이스 분류). 화면과 다음 구현 프롬프트에 보여 주는 안내다.
import fs from 'node:fs';
import path from 'node:path';

const ANSI = /\x1b\[[0-9;]*m/g;
const MAX = 50;

/** 저장소 안이면 저장소 상대 경로, 아니면 그대로. `file://`는 벗긴다. root의 실제 경로(/tmp ↔ /private/tmp)도 맞춘다. */
function relTo(root, file) {
  let f = String(file || '').replace(/^file:\/\//, '');
  try {
    f = decodeURIComponent(f);
  } catch {}
  if (!path.isAbsolute(f)) return f.replace(/^\.\//, '');
  const roots = [root];
  try {
    roots.push(fs.realpathSync(root));
  } catch {}
  for (const r of roots.filter(Boolean)) {
    const rel = path.relative(r, f);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  }
  return f;
}
const inside = (root, file) => {
  const r = relTo(root, file);
  return !path.isAbsolute(r) && !r.split('/').includes('node_modules');
};

/** 메시지 속 저장소 절대 경로를 상대 경로로 (격리 공간 경로는 에이전트·사용자에게 의미가 없다) */
function shorten(msg, root) {
  let out = msg;
  const roots = [root];
  try {
    roots.push(fs.realpathSync(root));
  } catch {}
  for (const r of [...new Set(roots.filter(Boolean))]) out = out.split(`${r}/`).join('');
  return out;
}

/** 경로처럼 보이는가 (확장자 또는 /가 있고 URL이 아님) */
const pathy = (s) => /[./]/.test(s) && !/^[a-z]+:\/\//i.test(s) && !/\s/.test(s);

/**
 * 린트·타입 검사 출력 → [{ file, line, col, rule, severity, message, hint }].
 * 읽는 형식: ESLint stylish(파일 줄 + `줄:칸  error  메시지  규칙`), unix/compact(`파일:줄:칸: 메시지 [규칙]`, ruff `파일:줄:칸: F401 메시지`),
 * tsc(`파일(줄,칸): error TS2322: …`, `파일:줄:칸 - error TS2304: …`). 해결법: 진단 바로 뒤의 `help:`/`hint:`/`suggestion:` 줄,
 * 출력 전체의 자동 수정 안내(`… fixable with the --fix option`)는 해결법이 없는 진단에 붙인다.
 */
export function parseDiagnostics(text, root = '') {
  const out = [];
  let file = null; // stylish: 앞에 나온 파일 줄
  let fixAll = '';
  const push = (d) => {
    if (out.length < MAX) out.push({ ...d, file: relTo(root, d.file) });
  };
  for (const raw of String(text || '').replace(ANSI, '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    let m;
    if (/fixable with the [`'"]?--fix[`'"]? option/i.test(line)) {
      fixAll = line.trim();
      continue;
    }
    if ((m = /^\s*(?:=\s*)?(help|hint|suggestion|fix)\s*:\s*(.+)$/i.exec(line)) && out.length) {
      const last = out.at(-1);
      last.hint = last.hint ? `${last.hint} / ${m[2].trim()}` : m[2].trim();
      continue;
    }
    if ((m = /^(\S.*?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/.exec(line))) {
      push({ file: m[1], line: +m[2], col: +m[3], severity: m[4], rule: m[5], message: m[6].trim() });
      continue;
    }
    if ((m = /^(\S+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s*(.+)$/.exec(line))) {
      push({ file: m[1], line: +m[2], col: +m[3], severity: m[4], rule: m[5], message: m[6].trim() });
      continue;
    }
    if (file && (m = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)\s{2,}(\S+)\s*$/.exec(line))) {
      push({ file, line: +m[1], col: +m[2], severity: m[3], rule: m[4] === m[5] ? '' : m[5], message: m[4].trim() });
      continue;
    }
    if ((m = /^(\S+?):(\d+):(\d+):?\s+(.+)$/.exec(line)) && pathy(m[1])) {
      let msg = m[4].trim();
      let severity = '';
      let rule = '';
      const sev = /^(error|warning|info|note)\b[:\s]\s*(.*)$/i.exec(msg);
      if (sev) [severity, msg] = [sev[1].toLowerCase(), sev[2]];
      const tailRule = /\s+[[(]([\w@/.:-]+)[\])]\s*$/.exec(msg);
      if (tailRule) {
        rule = tailRule[1];
        msg = msg.slice(0, tailRule.index);
      } else {
        const lead = /^([A-Z]{1,4}\d{2,5})\s+(.+)$/.exec(msg);
        if (lead) [rule, msg] = [lead[1], lead[2]];
      }
      push({ file: m[1], line: +m[2], col: +m[3], severity, rule, message: msg.trim() });
      continue;
    }
    if (/^\s*\S+\.\w+\s*$/.test(line) && pathy(line.trim())) {
      file = line.trim();
      continue;
    }
    if (!line.trim()) file = null;
  }
  if (fixAll) for (const d of out) if (!d.hint) d.hint = fixAll;
  return out;
}

/** 스택에서 저장소 안의 첫 위치 (prefer 파일을 먼저) */
function stackFrame(text, root, prefer) {
  const frames = [...String(text || '').matchAll(/(?:file:\/\/)?(\/[^\s():'"]+):(\d+)(?::(\d+))?/g)]
    .map((m) => ({ file: relTo(root, m[1]), line: +m[2], col: m[3] ? +m[3] : undefined, abs: m[1] }))
    .filter((f) => inside(root, f.abs));
  return frames.find((f) => prefer && f.file === prefer) || frames[0] || null;
}

const valueLine = (text, key) => {
  const m = new RegExp(`^\\s*${key}:\\s*(.+?),?\\s*$`, 'm').exec(text);
  return m ? m[1].slice(0, 200) : '';
};

/**
 * 테스트 케이스 실패(junit failure 본문) → { file, line, col, rule, message, hint, hintKind }.
 * 위치는 스택에서 저장소 안의 첫 위치(케이스 파일 우선), 규칙은 오류 코드(ERR_ASSERTION 등) 또는 오류 이름,
 * 단언이면 기대값·실제값을 hint로 (hintKind: 'values').
 */
export function failureDiag(c, root = '') {
  const f = c?.failure;
  if (!f) return null;
  const text = `${f.message || ''}\n${f.text || ''}`;
  const frame = stackFrame(f.text, root, c.file);
  const cause = /cause:\s*([A-Za-z_$][\w$]*(?:\s*\[[A-Z_]+\])?:[^\n]*)/.exec(text) || /^\s*([A-Za-z_$][\w$]*Error(?:\s*\[[A-Z_]+\])?:[^\n]*)/m.exec(text);
  const code = /\bcode:\s*'([A-Z_][A-Z0-9_]*)'/g;
  const codes = [...text.matchAll(code)].map((m) => m[1]).filter((x) => x !== 'ERR_TEST_FAILURE');
  const name = cause ? /^([A-Za-z_$][\w$]*)/.exec(cause[1])[1] : '';
  const expected = valueLine(f.text || '', 'expected');
  const actual = valueLine(f.text || '', 'actual');
  return {
    file: frame?.file || c.file || '',
    line: frame?.line,
    col: frame?.col,
    rule: codes[0] || name || '',
    message: shorten((cause ? cause[1] : f.message || '').trim(), root).slice(0, 300),
    hint: expected || actual ? `expected: ${expected || '?'} · actual: ${actual || '?'}` : '',
    hintKind: expected || actual ? 'values' : '',
  };
}

/**
 * 프로세스 출력(테스트 파일을 불러오지 못한 경우 등) → { file, line, rule, message } 또는 null.
 * Node는 `file:///…/a.test.js:3` 줄 뒤에 원인(`SyntaxError: …`)을 찍는다.
 */
export function outputDiag(text, root = '', prefer = '') {
  let s = String(text || '').replace(ANSI, '');
  // 여러 파일의 출력이 섞여 있으면 prefer 파일의 위치 줄부터 본다 (그 뒤의 첫 오류 줄이 그 파일의 원인)
  if (prefer) {
    const at = [...s.matchAll(/(?:file:\/\/)?(\/[^\s():'"]+):(\d+)/g)].find((m) => relTo(root, m[1]) === prefer);
    if (at) s = s.slice(at.index);
  }
  const frame = stackFrame(s, root, prefer);
  const err = /^\s*((?:[A-Z][\w$]*)?Error(?:\s*\[[A-Z_]+\])?:[^\n]*)/m.exec(s);
  if (!frame && !err) return null;
  const name = err ? /\[([A-Z_][A-Z0-9_]*)\]/.exec(err[1])?.[1] || /^([A-Za-z_$][\w$]*)/.exec(err[1])[1] : '';
  return { file: frame?.file || prefer || '', line: frame?.line, col: frame?.col, rule: name, message: err ? shorten(err[1].trim(), root).slice(0, 300) : '', hint: '' };
}

/** 진단 한 줄: `파일:줄:칸 · 규칙 · 메시지 — 해결법: …` */
export function formatDiag(d) {
  if (!d) return '';
  const at = d.file ? `${d.file}${d.line ? `:${d.line}${d.col ? `:${d.col}` : ''}` : ''}` : '(위치 없음)';
  const hint = d.hint ? ` — ${d.hintKind === 'values' ? '기대·실제' : '해결법'}: ${d.hint}` : '';
  return [at, d.rule, d.message].filter(Boolean).join(' · ') + hint;
}

export function formatDiags(list, n = 20) {
  const ds = (list || []).filter(Boolean);
  const lines = ds.slice(0, n).map((d) => `- ${formatDiag(d)}`);
  if (ds.length > n) lines.push(`- 외 ${ds.length - n}건`);
  return lines.join('\n');
}
