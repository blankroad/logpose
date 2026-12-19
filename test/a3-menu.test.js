// A3: 우클릭 메뉴의 항목 계산(ui/menu.js, 순수 함수), 상태별 동작의 공통 규칙, 메뉴가 기대는 화면 표지. DOM 없이.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as M from '../ui/menu.js';
import { menuHtml, menuItems, place } from '../ui/menu.js';
import * as R from '../ui/render.js';
import * as V from '../src/view.js';
import { rewind, richRounds, richTask, runScenario } from './v2-fixture.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const rich = await runScenario(richRounds(), richTask);
const CHANGES = { files: [{ path: 'src/auth/lockout.js', status: 'A', add: 17, del: 0 }], add: 17, del: 0, tree: 't' };
const detail = (st) => V.taskDetail(st, { changes: CHANGES });
const ready = detail(rich.st);
const STATUSES = ['RUNNING', 'READY', 'LIMIT', 'BLOCKED', 'ABORTED', 'DONE'];
const at = (status) => (status === 'RUNNING' ? rewind(rich.st, { running: ['rev1'], drop: ['med'] }) : { ...rich.st, status, blocked: status === 'BLOCKED' ? { label: '형식 오류', reason: 'x' } : null });

const labels = (ctx) => menuItems(ctx).map((x) => (x === 'sep' ? '-' : x.label));
const pick = (ctx, label) => menuItems(ctx).find((x) => x.label === label);

test('상태별 동작 — 목록 한 줄의 actions가 모든 상태에서 headline().actions와 같다', () => {
  const ops = {};
  for (const s of STATUSES) {
    const st = at(s);
    assert.deepEqual(V.listItem(st).actions, V.headline(st).actions, s);
    ops[s] = V.listItem(st).actions.map((a) => [a.op, a.mode].filter(Boolean).join(':'));
  }
  assert.deepEqual(ops, { RUNNING: ['abort'], READY: ['import:patch', 'import:branch'], LIMIT: ['import:patch', 'import:branch'], BLOCKED: ['retry', 'abort'], ABORTED: [], DONE: [] });
});

test('2: 저장소 묶음 — 지금 상태의 반대 하나, 모두 접기·펼치기, 경로 복사, 이 저장소로 새 작업', () => {
  const ctx = { area: 'ws', repo: '/r/api', open: true, pinned: false };
  assert.deepEqual(labels(ctx), ['접기', '모두 접기', '모두 펼치기', '-', '저장소 경로 복사', '-', '이 저장소로 새 작업']);
  assert.deepEqual(pick(ctx, '접기'), { label: '접기', act: 'ws', repo: '/r/api', open: false, disabled: false });
  assert.deepEqual(labels({ ...ctx, open: false })[0], '펼치기');
  assert.equal(pick({ ...ctx, open: false }, '펼치기').open, true);
  assert.deepEqual(pick(ctx, '모두 접기'), { label: '모두 접기', act: 'ws-all', open: false });
  assert.deepEqual(pick(ctx, '모두 펼치기'), { label: '모두 펼치기', act: 'ws-all', open: true });
  assert.deepEqual(pick(ctx, '저장소 경로 복사'), { label: '저장소 경로 복사', act: 'copy', text: '/r/api' });
  assert.deepEqual(pick(ctx, '이 저장소로 새 작업'), { label: '이 저장소로 새 작업', act: 'new', repo: '/r/api' });
  // 보고 있는 작업이 든 묶음은 늘 펼쳐 둔다: 접기는 누를 수 없다
  assert.equal(pick({ ...ctx, pinned: true }, '접기').disabled, true);
  assert.equal(pick({ ...ctx, pinned: true, open: false }, '펼치기').disabled, false);
});

test('3: 작업 — 열기·ID 복사 뒤에 그 상태의 동작, 되돌리기 어려운 것은 구분선 아래, 그 작업 ID로', () => {
  const want = {
    RUNNING: ['열기', '작업 ID 복사', '-', '중단'],
    READY: ['열기', '작업 ID 복사', '-', '가져오기 (patch)', '가져오기 (branch)'],
    LIMIT: ['열기', '작업 ID 복사', '-', '가져오기 (patch)', '가져오기 (branch)'],
    BLOCKED: ['열기', '작업 ID 복사', '다시 시도', '-', '중단'],
    ABORTED: ['열기', '작업 ID 복사'],
    DONE: ['열기', '작업 ID 복사'],
  };
  for (const s of STATUSES) assert.deepEqual(labels({ area: 'task', id: 'T-0007', actions: V.listItem(at(s)).actions }), want[s], s);
  const ctx = { area: 'task', id: 'T-0007', actions: V.listItem(at('READY')).actions };
  assert.deepEqual(pick(ctx, '열기'), { label: '열기', act: 'open-task', id: 'T-0007' });
  assert.equal(pick(ctx, '작업 ID 복사').text, 'T-0007');
  assert.deepEqual(pick(ctx, '가져오기 (branch)'), { label: '가져오기 (branch)', act: 'action', op: 'import', mode: 'branch', id: 'T-0007' });
});

test('4: 머리 — ID 복사와 지금 상자와 같은 동작', () => {
  for (const s of STATUSES) {
    const d = detail(at(s));
    const items = menuItems({ area: 'head', id: d.id, actions: d.headline.actions });
    assert.equal(items[0].label, '작업 ID 복사');
    const acts = items.filter((x) => x.act === 'action');
    assert.deepEqual(acts.map((x) => x.label), d.headline.actions.map((a) => a.label), s);
    assert.ok(acts.every((x) => x.id === d.id));
  }
});

test('4: 본문 항목 — 펼치기·접기, 상세, 연결 파일 diff, 요약·원문 복사. 없는 것은 빠진다', () => {
  const cond = { area: 'item', key: 'cond:C1', open: false, files: ['a.js', 'b.js'], brief: 'C1 · 한 줄', full: '조건 원문' };
  assert.deepEqual(labels(cond), ['펼치기', '-', '연결 파일 diff: a.js', '연결 파일 diff: b.js', '-', '요약 복사', '원문 복사']);
  assert.deepEqual(pick(cond, '펼치기'), { label: '펼치기', act: 'toggle', key: 'cond:C1', open: true });
  assert.equal(pick({ ...cond, open: true }, '접기').open, false);
  assert.deepEqual(pick(cond, '연결 파일 diff: b.js'), { label: '연결 파일 diff: b.js', act: 'file', path: 'b.js' });
  assert.equal(pick(cond, '요약 복사').text, 'C1 · 한 줄');
  assert.equal(pick(cond, '원문 복사').text, '조건 원문');
  // 발견이면 발견 패널, 호출 링크면 호출 패널
  const f = { area: 'item', key: 'finding:R1-1-1', open: false, finding: 'R1-1-1', call: 3, brief: '요약', full: '원문' };
  assert.deepEqual(labels(f), ['펼치기', '상세 열기', '-', '요약 복사', '원문 복사']);
  assert.deepEqual(pick(f, '상세 열기'), { label: '상세 열기', act: 'finding', id: 'R1-1-1' });
  assert.deepEqual(pick({ ...f, finding: null }, '상세 열기'), { label: '상세 열기', act: 'call', n: 3 });
  // 펼칠 것도 원문도 없는 불릿
  assert.deepEqual(labels({ area: 'item', brief: '검증1이 C1 판정 반환 대기' }), ['요약 복사']);
});

test('4: 기록 행 — 호출 상세 열기', () => {
  assert.deepEqual(menuItems({ area: 'call', n: 5 }), [{ label: '호출 상세 열기', act: 'call', n: 5 }]);
});

test('4: 회차 원문 — 펼치면 보이는 것을 자르지 않은 글로', () => {
  const d = ready;
  const t1 = R.roundText(d, d.rounds[0]);
  assert.match(t1, /^풀려던 것: 완료 조건 전체 \(첫 구현\)$/m);
  assert.ok(t1.includes(d.rounds[0].work.full) && t1.includes(d.rounds[0].med.full));
  assert.match(t1, /^단계: 구현 .+ → 검사 통과.* → 검증1 .+ → 검증2 .+ → 중재 .+$/m);
  assert.match(t1, /^결과: .*다음 회차로/m);
  const t2 = R.roundText(d, d.rounds[1]);
  for (const f of d.rounds[1].aimed.fixes) assert.ok(t2.includes(`${f.id} → ${f.condition} ${f.say.full}`), f.id);
  assert.doesNotMatch(t1 + t2, /<\/?[a-z]/, 'HTML이 섞이지 않음');
});

test('5: 변경 파일과 작업 정보', () => {
  const ctx = { area: 'file', path: 'src/a.js' };
  assert.deepEqual(menuItems(ctx), [
    { label: 'diff 보기', act: 'file', path: 'src/a.js' },
    { label: '경로 복사', act: 'copy', text: 'src/a.js' },
    { label: '전체 diff 보기', act: 'diff-all' },
  ]);
  assert.deepEqual(menuItems({ area: 'info', label: '검사 명령', value: 'npm test' }), [{ label: '검사 명령 복사', act: 'copy', text: 'npm test' }]);
  // 값이 없으면 빈 곳과 같다
  assert.deepEqual(labels({ area: 'info', label: '비범위', value: '' }), ['새 작업', '새로고침']);
});

test('5: 작업 정보 칸의 줄마다 복사할 값이 실려 있다', () => {
  const html = R.aside(ready, { open: new Set(['info']) });
  const values = [...html.matchAll(/<dt>([^<]*)<\/dt><dd[^>]* data-value="([^"]*)"/g)].map((m) => [m[1], m[2]]);
  const v = Object.fromEntries(values);
  assert.equal(v['검사 명령'], R.esc(ready.task.check));
  assert.equal(v['소유 경로'], ready.task.owned.join('\n'));
  assert.equal(v['비범위'], ready.task.nonScope.join('\n'));
  assert.equal(v['원본'], ready.origin);
  assert.equal(v['기준'], ready.base.commit, '화면은 7자, 복사는 전체');
  assert.equal(v['격리 사본'], ready.workspace);
  assert.equal(v['구현'], 'claude · claude-opus-5-5 · high');
  assert.equal((html.match(/<dd/g) || []).length, values.length, '모든 줄');
});

test('6: 상세 패널 — 종류별 복사와 닫기, 없는 값은 빠진다', () => {
  const p = (x) => ({ area: 'panel', ...x });
  assert.deepEqual(labels(p({ kind: 'call', prompt: '지시', result: '{}' })), ['지시문 복사', '결과 원문 복사', '-', '닫기']);
  assert.deepEqual(labels(p({ kind: 'call', prompt: '지시', result: null })), ['지시문 복사', '-', '닫기']);
  assert.deepEqual(labels(p({ kind: 'call' })), ['닫기'], '불러오는 중');
  assert.deepEqual(labels(p({ kind: 'finding', text: '원문' })), ['원문 복사', '-', '닫기']);
  assert.deepEqual(labels(p({ kind: 'diff', patch: '@@' })), ['패치 복사', '-', '닫기']);
  assert.deepEqual(labels(p({ kind: 'diff', patch: '' })), ['닫기']);
  assert.equal(pick(p({ kind: 'diff', patch: '@@' }), '닫기').act, 'close');
});

test('6: 패널에서 복사하는 원문 — 호출 결과와 지적의 내용·이유·재현', () => {
  assert.equal(R.resultText({ result: { a: 1 }, raw: null }), '{\n  "a": 1\n}');
  assert.equal(R.resultText({ result: null, raw: '깨진 {' }), '깨진 {');
  assert.equal(R.resultText({ result: null, raw: null }), null);
  const f = ready.findings.find((x) => x.id === 'R1-1-2');
  const t = R.findingText(ready, f.id);
  for (const s of [f.text, f.reason, f.repro]) assert.ok(t.includes(s));
  assert.equal(R.findingText(ready, 'R9-9-9'), null);
});

test('7: 빈 곳과 선택한 글자', () => {
  assert.deepEqual(menuItems({ area: 'blank' }), [{ label: '새 작업', act: 'new' }, { label: '새로고침', act: 'refresh' }]);
  const areas = [{ area: 'blank' }, { area: 'ws', repo: '/r', open: true }, { area: 'task', id: 'T-1', actions: [] }, { area: 'head', id: 'T-1', actions: [] }, { area: 'item', brief: 'x' }, { area: 'call', n: 1 }, { area: 'file', path: 'a' }, { area: 'info', label: 'a', value: 'b' }, { area: 'panel', kind: 'diff', patch: 'p' }];
  for (const a of areas) {
    const items = menuItems({ ...a, selection: '고른 글자' });
    assert.deepEqual(items.slice(0, 2), [{ label: '선택한 글자 복사', act: 'copy', text: '고른 글자' }, 'sep'], a.area);
    assert.deepEqual(items.slice(2), menuItems(a), a.area);
    assert.deepEqual(menuItems({ ...a, selection: ' \n' }), menuItems(a), '빈칸만 고른 것은 없는 것');
  }
});

test('8: HTML — role, 구분선, 이스케이프, 누를 수 없는 항목', () => {
  const html = menuHtml([{ label: '<b>', act: 'x' }, 'sep', { label: '중단', act: 'action', op: 'abort' }, { label: '접기', act: 'ws', disabled: true }]);
  assert.equal((html.match(/role="menuitem"/g) || []).length, 3);
  assert.equal((html.match(/role="separator"/g) || []).length, 1);
  assert.match(html, /data-i="0"[^>]*>&lt;b&gt;</);
  assert.match(html, /class="danger"[^>]*data-i="2"|data-i="2"[^>]*class="danger"/);
  assert.match(html, /data-i="3"[^>]* disabled>접기/);
  assert.doesNotMatch(html, /data-act=/, '문서의 클릭 처리와 겹치지 않음');
  const page = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
  assert.match(page, /<div id="menu" role="menu"[^>]* hidden><\/div>/);
});

test('1: 위치 — 누른 자리, 가장자리에서는 창 안으로', () => {
  const win = { width: 800, height: 600 };
  const box = { width: 200, height: 150 };
  assert.deepEqual(place(100, 80, box, win), { left: 100, top: 80 });
  assert.deepEqual(place(795, 595, box, win), { left: 596, top: 446 });
  assert.deepEqual(place(-5, -5, box, win), { left: 4, top: 4 });
  assert.deepEqual(place(50, 50, { width: 900, height: 900 }, win), { left: 4, top: 4 });
});

test('수정 1차 #1: Shift+우클릭은 열린 메뉴 위에서도 브라우저 기본 메뉴, 일반 우클릭은 계속 가로챈다', () => {
  const on = (x) => M.rightClick({ shift: false, inMenu: false, inField: false, ...x });
  assert.equal(on({ shift: true, inMenu: true }), 'native', '열린 메뉴 위 Shift');
  assert.equal(on({ inMenu: true }), 'keep', '열린 메뉴 위 일반 우클릭은 메뉴를 그대로 둔다');
  assert.equal(on({ shift: true }), 'native');
  assert.equal(on({ inField: true }), 'native');
  assert.equal(on({}), 'open');
});

test('9: README "현황판 읽는 법"에 우클릭 메뉴가 영역별로 있다', () => {
  const md = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const sec = md.slice(md.indexOf('## 현황판 읽는 법'), md.indexOf('## API'));
  assert.match(sec, /우클릭/);
  for (const w of ['저장소 묶음', '작업 줄', '본문 항목', '변경 파일', '상세 패널', '빈 곳', 'Shift+F10']) assert.ok(sec.includes(w), w);
});
