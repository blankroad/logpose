// 화면의 의도 확인 판단(ui/review.js)을 브라우저 없이 확인한다. app.js와 같은 파일을 vm으로 읽는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const load = () => vm.runInNewContext(`${fs.readFileSync(path.join(uiDir, 'review.js'), 'utf8')}\n;({ approveBlocker, TextStash, panelOf })`, {});

const task = (id, over = {}) => ({
  id,
  phase: 'intent_review',
  plan: { version: 0 },
  reqs: { draft: { rev: 3, items: [{ id: 'REQ-1', text: 'a', on: true }, { id: 'REQ-2', text: 'b', on: true }], pending: null } },
  ...over,
});

test('수정6: 작성 중인 수정 요청이 있으면 승인할 수 없다 (보내거나 지워야 함)', () => {
  const { approveBlocker } = load();
  const t = task('A');
  assert.equal(approveBlocker(t, ''), '');
  assert.equal(approveBlocker(t, '   '), '');
  assert.match(approveBlocker(t, 'REQ-2 삭제'), /작성 중인 수정 요청/);
  assert.match(approveBlocker({ ...t, phase: 'intent_revise' }, ''), /만드는 중/);
  const open = task('A');
  open.reqs.draft.pending = { status: 'ready', changes: [{ id: 'REQ-1', kind: 'edit', decision: null }] };
  assert.match(approveBlocker(open, ''), /채택\/거절하지 않은 변경이 1건/);
  const none = task('A');
  none.reqs.draft.items.forEach((r) => (r.on = false));
  assert.match(approveBlocker(none, ''), /남은 요구가 없/);
});

test('수정6: 입력 보존은 작업·패널 단위라 다른 작업으로 옮겨 가지 않는다', () => {
  const { TextStash, panelOf } = load();
  const s = new TextStash();
  const a = task('A');
  const b = task('B');
  s.set(a, 'REQ-2 삭제');
  assert.equal(s.get(a), 'REQ-2 삭제');
  assert.equal(s.get(b), '', 'B를 열어도 A의 글이 들어오지 않음');
  assert.equal(s.get({ ...a, phase: 'plan_review', pendingPlan: { items: [] } }), '', '같은 작업의 계획 패널과도 분리');
  assert.equal(panelOf({ ...a, phase: 'intent_revise' }), 'intent');
  s.clear(a);
  assert.equal(s.get(a), '');
});

test('수정6: 화면은 review.js를 먼저 읽고, 승인 요청에 입력 글을 함께 보내 서버 검사를 거친다', () => {
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  assert.ok(html.indexOf('/review.js') > 0 && html.indexOf('/review.js') < html.indexOf('/app.js'));
  const app = fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8');
  assert.match(app, /const rev = Number\(panel\.dataset\.rev\)/, '패널을 그린 초안 번호');
  assert.match(app, /act\(id, 'intent-approve', \{ rev, text \}\)/, '패널을 그린 작업·초안 번호와 입력 글을 함께 보냄');
  assert.match(app, /approveBlocker\(/);
  assert.doesNotMatch(app, /const typed = \$\('#rv-text'\)/, '작업을 가리지 않는 입력 복사가 없어야 함');
});
