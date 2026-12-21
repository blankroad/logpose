// L8 C2·C3: 정리한 작업의 화면 — 목록 접기, 상세 머리 한 줄, 정리 버튼·확인 창 글, 우클릭 메뉴. DOM 없이.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { menuItems } from '../ui/menu.js';
import * as R from '../ui/render.js';
import * as V from '../src/view.js';
import { runScenario } from './v2-fixture.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ready = await runScenario();
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const CLEANED = { at: '2026-12-22T05:03:00.000Z', removed: ['격리 사본 /d/work/T-0001', '브랜치 logpose/T-0001'], kept: [{ what: '브랜치 logpose/T-0002', reason: '원본의 현재 HEAD(main)에 합쳐지지 않음' }] };
const at = (status, extra = {}) => ({ ...ready.st, status, ...extra });
const labels = (ctx) => menuItems(ctx).map((x) => (x === 'sep' ? '-' : x.label));

test('C3: 왼쪽 목록 — 정리한 작업은 저장소 묶음 맨 아래 "정리한 작업 n개" 한 줄로 접히고, 정리 안 한 작업은 그대로', () => {
  const it = (id, repo, status, cleaned = null) => ({ ...V.listItem(at(status, { cleaned })), id, repo });
  const list = [it('T-0001', '/w/app', 'DONE', CLEANED), it('T-0002', '/w/app', 'ABORTED', CLEANED), it('T-0003', '/w/app', 'DONE'), it('T-0004', '/w/app', 'READY'), it('T-0005', '/w/lib', 'DONE')];
  const g = R.taskList(list, 'T-0004');
  const order = [...g.matchAll(/data-ws="([^"]+)"|href="#\/(T-\d+)"|<summary[^>]*>([^<]+)</g)].map((m) => m[1] || m[2] || m[3]);
  assert.deepEqual(order, ['/w/lib', 'T-0005', '/w/app', 'T-0004', 'T-0003', '정리한 작업 2개', 'T-0002', 'T-0001']);
  assert.match(g, /<details class="cleaned" data-key="cleaned:\/w\/app"><summary class="small sub">정리한 작업 2개<\/summary>/, '접힌 채');
  assert.equal((g.match(/<details/g) || []).length, 1, '정리한 작업이 없는 묶음은 접는 줄이 없다');
  // 사용자가 펼친 것만 펼친 채 (고른 작업이 접힌 줄 안에 있어도 접힘 — F5)
  assert.match(R.taskList(list, 'T-0001'), /<details class="cleaned" data-key="cleaned:\/w\/app">/);
  assert.match(R.taskList(list, 'T-0004', new Set(['cleaned:/w/app'])), /data-key="cleaned:\/w\/app" open>/);
  assert.match(text(R.taskList(list, null)), /T-0001 · 조건 충족/);
  assert.match(text(R.taskList(list, null)), /가져옴 · 2회차 정리함/);
  const css = fs.readFileSync(path.join(ROOT, 'ui', 'style.css'), 'utf8');
  assert.match(css, /#list details\.cleaned/);
});

test('C2: 정리한 작업의 상세 — 머리에 "정리함 · 시각"과 지운 것·남긴 것(이유) 한 줄, 본문(조건·지적·기록)은 그대로, 정리 버튼 없음', () => {
  const d = V.taskDetail(at('DONE', { cleaned: CLEANED, imported: { mode: 'branch', from: 'READY', at: 'x', branch: 'logpose/T-0001', commit: 'c' } }), { changes: null });
  const h = text(R.header(d));
  assert.match(h, new RegExp(`정리함 · ${R.stamp(CLEANED.at)} 지움: 격리 사본 /d/work/T-0001, 브랜치 logpose/T-0001 · 남김: 브랜치 logpose/T-0002 \\(원본의 현재 HEAD\\(main\\)에 합쳐지지 않음\\)`));
  assert.match(R.stamp(CLEANED.at), /^2026-12-2\d \d\d:\d\d$/);
  assert.doesNotMatch(R.header(V.taskDetail(at('DONE'))), /정리함/);
  const page = R.dashboard(d, { open: new Set() });
  assert.match(page, /완료 조건/);
  assert.match(page, /data-act="finding"/);
  assert.match(page, /data-key="history"/);
  assert.doesNotMatch(page, /data-op="cleanup"/, '정리한 작업은 정리 버튼 없음');
  assert.match(R.aside(d, { open: new Set(['info']) }), /\(정리함\)/);
  assert.equal(R.cleanedText({ removed: [], kept: [] }), '지운 것 없음');
});

test('C3: 정리 버튼 — DONE·ABORTED이고 아직 정리 안 한 작업에만, 약한 모양. 확인 창 글에 지울 것(경로·크기, 브랜치)·남길 것', () => {
  for (const s of ['DONE', 'ABORTED']) {
    const n = R.nowBox(V.taskDetail(at(s)));
    assert.match(n, /<button type="button" class="quiet" data-act="action" data-op="cleanup">정리<\/button>/, s);
  }
  for (const s of ['READY', 'LIMIT', 'BLOCKED']) assert.doesNotMatch(R.nowBox(V.taskDetail(at(s, { blocked: s === 'BLOCKED' ? { label: 'x', reason: 'y' } : null }))), /data-op="cleanup"/, s);
  const ask = R.cleanupAsk('T-0001', { remove: [{ what: '격리 사본 /d/work/T-0001', path: '/d/work/T-0001', bytes: 3 * 1024 ** 3 }, { what: '브랜치 logpose/T-0001', branch: 'logpose/T-0001' }], keep: [{ what: '브랜치 logpose/T-0009', reason: '원본에서 지금 체크아웃된 브랜치' }] });
  assert.equal(ask, ['T-0001를 정리할까?', '', '지울 것:', '- 격리 사본 /d/work/T-0001 (3.0 GB)', '- 브랜치 logpose/T-0001', '', '남길 것:', '- 브랜치 logpose/T-0009 — 원본에서 지금 체크아웃된 브랜치', '', '작업 기록(상태·호출 로그)은 남는다. 원본의 다른 브랜치·작업 트리는 건드리지 않는다.'].join('\n'));
  assert.match(R.cleanupAsk('T-1', { remove: [{ what: '격리 사본 /x', bytes: null }], keep: [] }), /- 격리 사본 \/x\n/, '크기를 모르면 경로만');
  assert.equal(R.bytesText(512), '512 B');
  assert.equal(R.bytesText(340 * 1024 ** 2), '340 MB');
  assert.equal(R.cleanable({ status: 'DONE', cleaned: null }), true);
  assert.equal(R.cleanable({ status: 'DONE', cleaned: CLEANED }), false);
  assert.equal(R.cleanable({ status: 'READY', cleaned: null }), false);
});

test('C3: 우클릭 — 작업 줄에 정리(구분선 아래), 저장소 묶음 머리에 끝난 작업 모두 정리(대상이 있을 때만)', () => {
  assert.deepEqual(labels({ area: 'task', id: 'T-0003', actions: V.listItem(at('DONE')).actions }), ['열기', '작업 ID 복사', '-', '정리']);
  assert.deepEqual(menuItems({ area: 'task', id: 'T-0003', actions: V.listItem(at('ABORTED')).actions }).at(-1), { label: '정리', act: 'action', op: 'cleanup', id: 'T-0003' });
  assert.deepEqual(labels({ area: 'task', id: 'T-0003', actions: V.listItem(at('DONE', { cleaned: CLEANED })).actions }), ['열기', '작업 ID 복사']);
  assert.deepEqual(menuItems({ area: 'ws', repo: '/w/app', cleanable: 3 }), [{ label: '저장소 경로 복사', act: 'copy', text: '/w/app' }, 'sep', { label: '끝난 작업 모두 정리', act: 'cleanup-repo', repo: '/w/app' }]);
  assert.deepEqual(labels({ area: 'ws', repo: '/w/app', cleanable: 0 }), ['저장소 경로 복사']);
  // 화면 쪽 연결: 메뉴 항목과 버튼이 정리 흐름(미리 보기 → 확인 → 실행 → 알림)을 탄다
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  assert.match(app, /case 'cleanup-repo':\s*return cleanupRepo\(v\.repo\)/);
  assert.match(app, /if \(op === 'cleanup'\) return cleanup\(id\)/);
  assert.match(app, /req\(`\/api\/tasks\/\$\{id\}\/cleanup`\)[\s\S]*confirm\(R\.cleanupAsk\(id, pv\)\)[\s\S]*method: 'POST'[\s\S]*toast\(/);
  assert.match(app, /e\.status === 410/, 'diff 410은 안내로');
});

test('F5: 정리 직후 — 상세는 고른 채 정리 결과를 보이고, 왼쪽은 접힌 "정리한 작업 n개"만. 사용자가 눌러 펼칠 수 있다', () => {
  const it = (id, status, cleaned = null) => ({ ...V.listItem(at(status, { cleaned })), id, repo: '/w/app' });
  // 방금 정리한 T-0001을 보고 있는 중 (S.id = T-0001, 사용자가 펼친 줄 없음)
  const list = [it('T-0001', 'DONE', CLEANED), it('T-0003', 'DONE')];
  const g = R.taskList(list, 'T-0001', new Set());
  assert.match(g, /<details class="cleaned" data-key="cleaned:\/w\/app"><summary class="small sub">정리한 작업 1개<\/summary>/, '접힌 채');
  assert.doesNotMatch(g, /data-key="cleaned:\/w\/app" open/);
  const d = V.taskDetail(at('DONE', { cleaned: CLEANED }), { changes: null });
  assert.match(text(R.header(d)), /정리함 · .* 지움: 격리 사본 \/d\/work\/T-0001/, '상세에는 정리 결과');
  // 요약을 눌러 펼치면(토글 → 목록 펼침 기억) 다시 그려도 펼친 채
  const opened = new Set(['cleaned:/w/app']);
  assert.match(R.taskList(list, 'T-0001', opened), /<details class="cleaned" data-key="cleaned:\/w\/app" open><summary class="small sub">정리한 작업 1개<\/summary><a class="on" href="#\/T-0001">/);
  // 화면 쪽: 목록 펼침은 사용자가 누른 토글만 기억하고(작업을 바꿔도 유지) 목록 그리기에 쓴다
  const app = fs.readFileSync(path.join(ROOT, 'ui', 'app.js'), 'utf8');
  assert.match(app, /R\.taskList\(S\.list, S\.id, S\.listOpen\)/);
  assert.match(app, /key\?\.startsWith\('cleaned:'\)[\s\S]*S\.listOpen\.add\(key\)/);
  assert.doesNotMatch(app, /S\.listOpen = new Set\(\)/, '작업을 바꿔도 지우지 않는다');
});

test('F6: 상세 머리의 정리 한 줄 — 항목명·남긴 이유의 줄바꿈은 공백으로, 원인은 그대로 읽힌다', () => {
  const c = { at: CLEANED.at, removed: ['격리 사본 /d/work/T-0001'], kept: [{ what: '브랜치\nlogpose/T-0001', reason: '지울 수 없음: error: cannot lock ref\n  fatal: unable to update\r\nlast line' }] };
  assert.equal(R.cleanedText(c), '지움: 격리 사본 /d/work/T-0001 · 남김: 브랜치 logpose/T-0001 (지울 수 없음: error: cannot lock ref fatal: unable to update last line)');
  const h = R.header(V.taskDetail(at('DONE', { cleaned: c })));
  const line = /<div class="cleaned small">([\s\S]*?)<\/div>/.exec(h)[1];
  assert.doesNotMatch(line, /[\r\n]/);
});
