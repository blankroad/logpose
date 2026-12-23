// 린트 관문의 새 위반 판정 (순수 함수). 도구별 출력 형식은 해석하지 않는다:
// 출력(stdout·stderr)의 비어 있지 않은 줄 하나를 위반 하나로 보고, 위치 필드의 줄·열 번호를 지운 글끼리 개수를 비교한다.
// 두 실행은 서로 다른 사본(시작 상태 사본·격리 사본)에서 돌므로, 사본 루트를 가리키는 절대 경로는 비교 전에 저장소 상대 경로로 바꾼다.

/**
 * 출력 → 위반 줄(원문). 줄 구분자(\n, \r\n)로만 나누고 공백뿐인 줄은 뺀다. 줄 앞뒤 공백·탭은 원문에 그대로 둔다.
 * stdout 줄 다음에 stderr 줄
 */
export function violationLines(stdout = '', stderr = '') {
  return [stdout, stderr].flatMap((s) => String(s ?? '').split(/\r?\n/).filter((l) => l.trim() !== ''));
}

// 경로 경계: 루트 앞은 줄 처음이거나 경로에 쓰지 않는 글자, 뒤는 줄 끝·`/`·경로에 쓰지 않는 글자
const BEFORE = /[\s'"`,;:()[\]{}<>|=]/;
const AFTER = /[\s'"`,;:()[\]{}<>|=]/;
const at = (s, i) => (i < 0 || i >= s.length ? null : s[i]);

// Windows 루트(드라이브 문자로 시작): 출력에는 \\·/ 표기가 자리마다 섞여 나오고 드라이브 문자·폴더 이름의 대소문자도 다를 수 있다 — 모두 같은 루트로 본다
// (구성 요소 사이 구분자 자리마다 [\\/], 루트의 구성 요소는 대소문자 무시 — Windows 파일 시스템처럼. 루트 뒤의 상대 경로와 메시지 본문은 글자 그대로)
const WIN_ABS = /^[A-Za-z]:[\\/]/;
const reEscape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 이름 하나 → 대소문자를 가리지 않는 정규식 조각 (대소문자가 한 글자씩 짝인 글자만 [aA]) */
const caseless = (x) =>
  [...x]
    .map((c) => {
      const u = c.toUpperCase();
      const l = c.toLowerCase();
      return u !== l && [...u].length === 1 && [...l].length === 1 ? `[${reEscape(u)}${reEscape(l)}]` : reEscape(c);
    })
    .join('');
/** 루트 하나 → { re: 찾을 정규식(g), win, len } (POSIX 루트는 끝 / 만 뗀 글자 그대로: 지금과 같은 일치) */
function rootRe(r) {
  if (!WIN_ABS.test(r)) {
    const b = r.replace(/\/+$/, '');
    return { key: b, re: new RegExp(reEscape(b), 'g'), win: false, len: b.length };
  }
  const parts = r.replace(/[\\/]+$/, '').split(/[\\/]+/);
  const src = parts.map(caseless).join('[\\\\/]');
  const key = parts.join('\\').toLowerCase();
  return { key, re: new RegExp(src, 'g'), win: true, len: key.length };
}

/**
 * 사본 루트(절대 경로 여럿: 실행 경로·실제 경로)를 가리키는 경로를 저장소 상대 경로로: `<루트>/src/a.c` → `src/a.c`, `<루트>` 자체 → `.`.
 * 경로 경계를 확인한다: `<루트>-old/a.c`, `/x<루트>/a.c`처럼 이름만 비슷한 바깥 경로는 그대로 둔다.
 * Windows 루트(`C:\\…`)는 구분자 자리마다 `\\`·`/`(섞임 포함)와 드라이브 문자·폴더 이름의 대소문자를 가리지 않고, 뒤 구분자 `\\`도 받는다: `c:\\W/t-1\\src\\a.c` → `src\\a.c`.
 */
export function relativize(line, roots = []) {
  let s = String(line);
  const seen = new Map();
  for (const r of (roots || []).filter((x) => typeof x === 'string' && x.length > 1)) {
    const x = rootRe(r);
    if (!seen.has(x.key)) seen.set(x.key, x);
  }
  const rs = [...seen.values()].sort((a, b) => b.len - a.len);
  for (const { re, win } of rs) {
    let out = '';
    let i = 0;
    for (;;) {
      re.lastIndex = i;
      const m = re.exec(s);
      if (!m) break;
      const j = m.index;
      const len = m[0].length;
      const pre = at(s, j - 1);
      const post = at(s, j + len);
      if ((pre === null || BEFORE.test(pre)) && (post === '/' || (win && post === '\\'))) {
        out += s.slice(i, j);
        i = j + len + 1; // `<루트>/` 를 지운다
      } else if ((pre === null || BEFORE.test(pre)) && (post === null || AFTER.test(post))) {
        out += `${s.slice(i, j)}.`;
        i = j + len;
      } else {
        out += s.slice(i, j + 1);
        i = j + 1;
      }
    }
    s = out + s.slice(i);
  }
  return s;
}

/** Windows 루트가 있으면 비교 키의 경로 구분자를 /로 맞춘다(src\\a.c와 src/a.c가 같은 키). POSIX 루트만이면 그대로 */
const sepKey = (text, roots) => ((roots || []).some((r) => typeof r === 'string' && WIN_ABS.test(r)) ? text.replace(/\\/g, '/') : text);

// 위치 필드: 콜론 뒤 숫자 하나 또는 둘(`:12`, `:12:5`)이 필드 경계(다음 `:`·공백·`]`·`)`·`,`·줄 끝)에서 끝나는 첫 자리.
// 파일명 속 콜론·숫자(`port:1.c`처럼 숫자 뒤에 경계가 아닌 글자)와 위치 필드 뒤의 메시지는 건드리지 않는다
const LOCATION = /:\d+(?::\d+)?(?=$|[:\s\]),])/;

/** 비교 키: (사본 루트 경로를 저장소 상대로 바꾼 뒤) 위치 필드의 줄·열 번호(`:12`, `:12:5`)와 끝 공백을 지운다. Windows 루트면 구분자를 /로 맞춘다 */
export const normalize = (line, roots = []) => sepKey(relativize(line, roots), roots).replace(LOCATION, '').replace(/\s+$/, '');

/** 정규화한 줄 → 개수 */
export function countLines(lines, roots = []) {
  const m = new Map();
  for (const l of lines) {
    const k = normalize(l, roots);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

/**
 * 시작 상태 줄과 결과 줄 → { fresh:[원문], existing:[원문] } (둘 다 결과 출력 순서).
 * 정규화한 줄마다 결과 쪽 개수가 시작 상태 개수보다 많은 만큼이 새 위반이다. 개수는 이 규칙대로이고,
 * 같은 정규화 글 중 어느 줄을 새 위반으로 보일지는 시작 상태와 (루트 경로만 바꾼 글이) 같은 줄을 먼저 기존 위반으로 돌려 정한다.
 * startRoots·resultRoots: 각 실행의 사본 루트 절대 경로들 (실행 경로·실제 경로)
 */
export function compareLint(startLines, resultLines, { startRoots = [], resultRoots = [] } = {}) {
  const budget = countLines(startLines, startRoots);
  const exact = new Map();
  for (const l of startLines) {
    const k = sepKey(relativize(l, startRoots), startRoots).replace(/\s+$/, '');
    exact.set(k, (exact.get(k) || 0) + 1);
  }
  const old = new Array(resultLines.length).fill(false);
  const take = (i) => {
    const k = normalize(resultLines[i], resultRoots);
    const n = budget.get(k) || 0;
    if (n <= 0) return false;
    budget.set(k, n - 1);
    return (old[i] = true);
  };
  // 1) 원문(루트 경로만 바꾼 글)까지 같은 줄 2) 정규화 글만 같은 줄 순으로 시작 상태 개수를 나눠 준다
  resultLines.forEach((l, i) => {
    const k = sepKey(relativize(l, resultRoots), resultRoots).replace(/\s+$/, '');
    const e = exact.get(k) || 0;
    if (e > 0 && take(i)) exact.set(k, e - 1);
  });
  resultLines.forEach((_, i) => old[i] || take(i));
  return { fresh: resultLines.filter((_, i) => !old[i]), existing: resultLines.filter((_, i) => old[i]) };
}
