// 우클릭 메뉴의 항목 계산·HTML·위치. DOM을 쓰지 않는다(브라우저와 Node 시험이 함께 쓴다). 누른 자리를 ctx로 바꾸고 항목을 실행하는 것은 app.js.
// 항목: { label, act, ...값 } 또는 'sep'. act와 값 이름은 화면 버튼의 data-act·data-*와 같다.
import { esc } from './render.js';

const copy = (label, text) => (String(text ?? '').trim() ? [{ label, act: 'copy', text }] : []);

/** 상태별 동작(서버가 준 actions) → [바로 해도 되는 것, 되돌리기 어려운 것] */
function stateItems(id, actions = []) {
  const items = actions.map((a) => ({ label: a.label, act: 'action', op: a.op, ...(a.mode ? { mode: a.mode } : {}), id }));
  const hard = (x) => x.op === 'abort' || x.op === 'import';
  return [items.filter((x) => !hard(x)), items.filter(hard)];
}

function detailItem({ finding, call }) {
  if (finding) return [{ label: '상세 열기', act: 'finding', id: finding }];
  return call ? [{ label: '상세 열기', act: 'call', n: call }] : [];
}

// 영역 → 항목 묶음들. 묶음 사이에 구분선이 들어간다
const AREA = {
  ws: ({ repo, open, pinned }) => [
    [
      { label: open ? '접기' : '펼치기', act: 'ws', repo, open: !open, disabled: !!(open && pinned) },
      { label: '모두 접기', act: 'ws-all', open: false },
      { label: '모두 펼치기', act: 'ws-all', open: true },
    ],
    copy('저장소 경로 복사', repo),
    [{ label: '이 저장소로 새 작업', act: 'new', repo }],
  ],
  task: ({ id, actions }) => {
    const [soft, hard] = stateItems(id, actions);
    return [[{ label: '열기', act: 'open-task', id }, ...copy('작업 ID 복사', id), ...soft], hard];
  },
  head: ({ id, actions }) => {
    const [soft, hard] = stateItems(id, actions);
    return [[...copy('작업 ID 복사', id), ...soft], hard];
  },
  item: ({ key, open, finding, call, files = [], brief, full }) => [
    [...(key ? [{ label: open ? '접기' : '펼치기', act: 'toggle', key, open: !open }] : []), ...detailItem({ finding, call })],
    files.map((path) => ({ label: `연결 파일 diff: ${path}`, act: 'file', path })),
    [...copy('요약 복사', brief), ...copy('원문 복사', full)],
  ],
  call: ({ n }) => [[{ label: '호출 상세 열기', act: 'call', n }]],
  file: ({ path }) => [[{ label: 'diff 보기', act: 'file', path }, ...copy('경로 복사', path), { label: '전체 diff 보기', act: 'diff-all' }]],
  info: ({ label, value }) => [copy(`${label} 복사`, value)],
  panel: ({ prompt, result, text, patch }) => [
    [...copy('지시문 복사', prompt), ...copy('결과 원문 복사', result), ...copy('원문 복사', text), ...copy('패치 복사', patch)],
    [{ label: '닫기', act: 'close' }],
  ],
  blank: () => [[{ label: '새 작업', act: 'new' }, { label: '새로고침', act: 'refresh' }]],
};

/** 누른 자리(ctx: { area, selection, ...영역별 값 }) → 메뉴 항목. 보일 항목이 없는 자리는 빈 곳과 같다 */
export function menuItems(ctx) {
  const filled = (groups) => groups.filter((g) => g.length);
  const own = filled(AREA[ctx.area](ctx));
  const groups = filled([copy('선택한 글자 복사', ctx.selection), ...(own.length ? own : AREA.blank())]);
  return groups.flatMap((g, i) => (i ? ['sep', ...g] : g));
}

export function menuHtml(items) {
  return items
    .map((x, i) =>
      x === 'sep'
        ? '<div role="separator"></div>'
        : `<button type="button" role="menuitem" tabindex="-1" data-i="${i}" title="${esc(x.label)}"${x.op === 'abort' ? ' class="danger"' : ''}${x.disabled ? ' disabled' : ''}>${esc(x.label)}</button>`,
    )
    .join('');
}

/** 우클릭을 어떻게 다룰지: native 브라우저 기본 메뉴(Shift는 어디서든, 그리고 입력칸) | keep 열린 메뉴 위라 그대로 둠 | open 메뉴 열기 */
export function rightClick({ shift, inMenu, inField }) {
  if (shift || inField) return 'native';
  return inMenu ? 'keep' : 'open';
}

/** 메뉴 왼쪽 위 자리: 누른 자리 그대로, 창을 넘으면 안으로 민다 */
export function place(x, y, box, win, gap = 4) {
  const fit = (at, size, max) => Math.max(gap, Math.min(at, max - size - gap));
  return { left: fit(x, box.width, win.width), top: fit(y, box.height, win.height) };
}
