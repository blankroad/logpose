// 화면 표시용 경로 다듬기(순수 함수): 격리 사본 절대 경로 → 저장소 상대 경로, 사용자 홈 → ~.
// 서버(src/events.js의 활동 요약)와 화면(ui/render.js의 셸 로그 보기)이 함께 쓴다. 원문 로그는 바꾸지 않는다(보일 때만).

const PATH_CH = '[\\p{L}\\p{N}_.~-]'; // 경로 이름 글자 (이 앞뒤에 붙은 일치는 다른 경로의 일부)
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 경로를 바로 붙여 쓰는 옵션 뒤 (cppcheck·컴파일러의 -I<경로>, -L<경로>): 단어 첫머리(줄 처음·공백·따옴표 뒤)의 -I·-L만.
// --include=<경로>는 등호 뒤라 기존 경계 규칙으로 맞고, 옵션 값 안의 글자(--include=-generated/…, --include=-I/…)는 건드리지 않는다
const OPT_BEFORE = `(?<=(?:^|[\\s"'])-[IL])`;
// 색상 시퀀스(ANSI SGR, ESC[…m) 바로 뒤도 경로의 시작: 컴파일러·린터가 색을 켠 출력(ESC[1m/home/…)
const SGR_BEFORE = '(?<=\\x1b\\[[0-9;]*m)';

// Windows 경로(드라이브 문자로 시작): 구성 요소 사이 구분자는 자리마다 \\와 / 어느 쪽이든(섞여도), 드라이브 문자와 폴더 이름은 대소문자를 가리지 않는다
// (Windows 파일 시스템처럼). POSIX 경로는 글자 그대로 비교한다(지금처럼)
const WIN_ABS = /^[A-Za-z]:[\\/]/;
/** 이름 하나 → 대소문자를 가리지 않는 정규식 조각 (대소문자가 한 글자씩 짝인 글자만 [aA], 그 밖은 글자 그대로) */
const caseless = (x) =>
  [...x]
    .map((c) => {
      const u = c.toUpperCase();
      const l = c.toLowerCase();
      return u !== l && [...u].length === 1 && [...l].length === 1 ? `[${reEscape(u)}${reEscape(l)}]` : reEscape(c);
    })
    .join('');
/** 경로 하나 → 정규식 조각. POSIX 경로는 글자 그대로(지금과 같다), Windows 경로는 구성 요소마다 대소문자 무시와 구분자 자리마다 [\\/] */
function pattern(b) {
  if (!WIN_ABS.test(b)) return reEscape(b);
  return b.split(/[\\/]+/).map(caseless).join('[\\\\/]');
}
/** 같은 경로로 보는 열쇠 (중복 제거용: Windows 경로는 구분자 \\·소문자로) */
const keyOf = (b) => (WIN_ABS.test(b) ? b.replace(/\//g, '\\').toLowerCase() : b);

/**
 * 경로 목록 → 길이순 정규식 (같은 목록이면 다시 만들지 않는다). tail(sep): 뒤에 올 글 (sep는 경로 구분자 글자 묶음).
 * Windows 경로가 섞이면 구분자 \\도 경계·뒤 구분자로 본다(POSIX만이면 정규식은 지금과 같다)
 */
function baseRe(cache, list, tail) {
  const seen = new Map();
  for (const b of list) if (b && !seen.has(keyOf(b))) seen.set(keyOf(b), b);
  const bases = [...seen.values()].sort((a, b) => b.length - a.length);
  if (!bases.length) return null;
  const key = bases.join('\0');
  if (cache.key !== key) {
    const win = bases.some((b) => WIN_ABS.test(b));
    const sep = win ? '[\\\\/]' : '/';
    cache.key = key;
    cache.re = new RegExp(`(?:(?<!${PATH_CH}|${sep})|${OPT_BEFORE}|${SGR_BEFORE})(?:${bases.map(pattern).join('|')})${tail(sep)}`, 'gu');
  }
  return cache.re;
}
const relRe = { key: null, re: null };
const homeRe = { key: null, re: null };

/**
 * 격리 사본 안 절대 경로 → 저장소 상대 경로 (root 자체는 '.').
 * root: 경로 하나 또는 여럿(설정 경로와 심볼릭 링크를 푼 물리 경로). 완전한 경로 접두사만(앞뒤가 경로 이름 글자가 아님,
 * 단 앞이 -I·-L 옵션이면 붙어 있어도), 한 자리에 여러 경로가 맞으면 더 긴 것을 먼저 적용한다
 */
export function relPath(s, root) {
  const out = String(s ?? '');
  const list = [root].flat().flatMap((r) => {
    const b = String(r || '').replace(/[\\/]+$/, '');
    return b ? [b, b.replace(/^\/private(?=\/)/, '')] : [];
  });
  const re = baseRe(relRe, list, (sep) => `(?:${sep}|(?!${PATH_CH}))`);
  return re ? out.replace(re, (m) => (/[\\/]$/.test(m) ? '' : '.')) : out;
}

/**
 * 사용자 홈 디렉터리 접두 → ~ (완전한 경로 접두사만: /home/me는 /home/meow에 맞지 않는다). home이 없거나 / 이면 그대로.
 * Windows 홈(C:\\Users\\me)은 \\·/ 표기(섞임 포함)와 드라이브 문자·폴더 이름의 대소문자를 가리지 않고 줄인다 (~\\a 또는 ~/a)
 */
export function homePath(s, home) {
  const out = String(s ?? '');
  const h = String(home || '').replace(/[\\/]+$/, '');
  if (!h) return out;
  const re = baseRe(homeRe, [h], (sep) => `(?=${sep}|(?!${PATH_CH}))`);
  return out.replace(re, '~');
}

/** 화면 표시: 격리 사본 경로를 상대 경로로 바꾼 뒤 남은 홈 경로를 ~로 */
export const shownPath = (s, { root = '', home = '' } = {}) => homePath(relPath(s, root), home);
