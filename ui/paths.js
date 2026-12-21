// 화면 표시용 경로 다듬기(순수 함수): 격리 사본 절대 경로 → 저장소 상대 경로, 사용자 홈 → ~.
// 서버(src/events.js의 활동 요약)와 화면(ui/render.js의 셸 로그 보기)이 함께 쓴다. 원문 로그는 바꾸지 않는다(보일 때만).

const PATH_CH = '[\\p{L}\\p{N}_.~-]'; // 경로 이름 글자 (이 앞뒤에 붙은 일치는 다른 경로의 일부)
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 경로를 바로 붙여 쓰는 옵션 뒤 (cppcheck·컴파일러의 -I<경로>, -L<경로>): 단어 첫머리(줄 처음·공백·따옴표 뒤)의 -I·-L만.
// --include=<경로>는 등호 뒤라 기존 경계 규칙으로 맞고, 옵션 값 안의 글자(--include=-generated/…, --include=-I/…)는 건드리지 않는다
const OPT_BEFORE = `(?<=(?:^|[\\s"'])-[IL])`;
// 색상 시퀀스(ANSI SGR, ESC[…m) 바로 뒤도 경로의 시작: 컴파일러·린터가 색을 켠 출력(ESC[1m/home/…)
const SGR_BEFORE = '(?<=\\x1b\\[[0-9;]*m)';

/** 경로 목록 → 길이순 정규식 (같은 목록이면 다시 만들지 않는다) */
function baseRe(cache, list, tail) {
  const bases = [...new Set(list)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (!bases.length) return null;
  const key = bases.join('\0');
  if (cache.key !== key) Object.assign(cache, { key, re: new RegExp(`(?:(?<!${PATH_CH}|/)|${OPT_BEFORE}|${SGR_BEFORE})(?:${bases.map(reEscape).join('|')})${tail}`, 'gu') });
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
  const re = baseRe(relRe, list, `(?:/|(?!${PATH_CH}))`);
  return re ? out.replace(re, (m) => (m.endsWith('/') ? '' : '.')) : out;
}

/** 사용자 홈 디렉터리 접두 → ~ (완전한 경로 접두사만: /home/me는 /home/meow에 맞지 않는다). home이 없거나 / 이면 그대로 */
export function homePath(s, home) {
  const out = String(s ?? '');
  const h = String(home || '').replace(/[\\/]+$/, '');
  if (!h) return out;
  const re = baseRe(homeRe, [h], `(?=/|(?!${PATH_CH}))`);
  return out.replace(re, '~');
}

/** 화면 표시: 격리 사본 경로를 상대 경로로 바꾼 뒤 남은 홈 경로를 ~로 */
export const shownPath = (s, { root = '', home = '' } = {}) => homePath(relPath(s, root), home);
