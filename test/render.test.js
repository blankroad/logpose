// V2 완료 조건 3~8: 화면 렌더 함수(ui/render.js)가 HTML 문자열로 기대한 문장·구조를 내는지. DOM 없이.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../ui/render.js';
import * as V from '../src/view.js';
import { rewind, runScenario, twoRounds } from './v2-fixture.js';

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const ready = await runScenario();
const limit = await runScenario(twoRounds(), { limits: { maxRounds: 1 } });
const CHANGES = { files: [{ path: 'c1.txt', status: 'A', add: 1, del: 0 }, { path: 'c2.txt', status: 'A', add: 1, del: 0 }], add: 2, del: 0 };
const detail = (st) => V.taskDetail(st, { changes: CHANGES });
const live = detail(rewind(ready.st, { running: ['rev1'], drop: ['med'] }));
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&middot;/g, '·').replace(/\s+/g, ' ').trim();

test('3: 맨 위 — 제목·메타 한 줄, 지금 칸(숫자·기다리는 것·다음), 상태별 버튼', () => {
  const h = text(R.header(live));
  assert.match(h, /시험 작업/);
  assert.match(h, new RegExp(`${live.id} · 진행 중 · 2/3회차 · 경과 \\S+ · \\$\\d+\\.\\d\\d \\(\\+미상 \\d건\\)$`));
  const n = R.nowBox(live);
  assert.match(text(n), /조건 충족 1 \/ 4 확인 중 3 · 미충족 0/);
  assert.match(text(n), /지금 기다리는 것 검증1이 C1·C2·C3 판정 반환 대기/);
  assert.match(text(n), /다음 단계 중재 → 차단이 없으면 통합 준비됨, 있으면 3회차\(마지막\)/);
  assert.match(n, /data-act="action" data-op="abort"/);
  // 상태별 버튼
  const r = R.nowBox(detail(ready.st));
  assert.match(r, /data-op="import" data-mode="patch"/);
  assert.match(r, /data-op="import" data-mode="branch"/);
  assert.doesNotMatch(r, /data-op="abort"/);
  assert.match(text(r), /통합 준비됨/);
  const l = R.nowBox(detail(limit.st));
  assert.match(text(l), /회차 한도\(1회차\)에 도달 — 차단 지적 1건이 남음/);
  const b = R.nowBox(detail({ ...ready.st, status: 'BLOCKED', blocked: { label: '형식 오류', reason: '형식 오류 2회 연속 (med)', round: 2, role: 'med' } }));
  assert.match(b, /data-op="retry"/);
  assert.match(b, /data-op="abort"/);
  assert.match(text(b), /막힘: 형식 오류/);
  const ab = R.nowBox(detail({ ...ready.st, status: 'ABORTED' }));
  assert.doesNotMatch(ab, /data-act="action"/);
  assert.match(text(ab), /중단됨/);
  const dn = R.nowBox(detail({ ...ready.st, status: 'DONE', imported: { mode: 'branch', branch: 'logpose/T-0001' } }));
  assert.doesNotMatch(dn, /data-act="action"/);
  assert.match(text(dn), /가져옴 — 브랜치 logpose\/T-0001/);
});

const COND = '<details class="cond"';
test('4: 완료 조건 표 — 지금 상태·증거, 지금 회차 검사·검증1·검증2, 펼친 과정, check 조건은 해당 없음', () => {
  const html = R.conditionTable(live);
  const rows = html.split(COND).slice(1);
  assert.equal(rows.length, 4);
  const c2 = text(rows[1]);
  assert.match(c2, /C2 c2 파일/);
  assert.match(c2, /확인 중 2\/3 통과 판정 중 충족/);
  assert.match(c2, /검증2 지적 R2-1-1 \(차단\): C2 누락/);
  assert.match(c2, /수정 지시 F1: c2.txt를 만든다/);
  assert.match(c2, /지금 · 검증1 판정 대기/);
  assert.match(rows[1], /data-diff-for="C2"/);
  assert.match(rows[1], /data-files="c2.txt"/);
  const c4 = text(rows[3]);
  assert.match(c4, /C4 검사 통과 충족 1\/1 통과 해당 없음 해당 없음/);
  assert.match(html, /2회차 기준/);
  // 펼침 유지: open 집합에 있는 조건만 open
  const o = R.conditionTable(live, { open: new Set(['cond:C2']) });
  assert.match(o, /<details class="cond" data-key="cond:C2" open>/);
  assert.match(o, /<details class="cond" data-key="cond:C1">/);
  // diff 조각이 오면 그 조건 칸에 그린다
  const withDiff = R.conditionTable(live, { open: new Set(['cond:C2']), diffs: { 'c2.txt': '@@ -0,0 +1 @@\n+2\n' } });
  assert.match(withDiff, /<span class="add">\+2<\/span>/);
  assert.match(text(R.conditionTable(detail(limit.st)).split(COND)[1]), /C1 c1 파일 충족 3\/3 통과 충족 충족/);
});

const ROUND = '<details class="round';
test('5: 회차 — 풀려던 것 / 거친 단계(호출 링크) / 결과, 진행 중 강조, 남은 회차 자리는 없음', () => {
  const html = R.roundList(live);
  const rows = html.split(ROUND).slice(1);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^" data-key="round:1">/);
  assert.match(text(rows[0]), /1회차 .*완료 조건 전체 \(첫 구현\)/);
  assert.match(text(rows[0]), /충족 2 · 미충족 2/);
  assert.match(text(rows[0]), /수정 1건/);
  assert.match(rows[1], /^ cur" data-key="round:2">/);
  assert.match(text(rows[1]), /F1 → C2 c2.txt를 만든다/);
  assert.match(text(rows[1]), /검증1 진행 중/);
  assert.match(text(rows[1]), /중재 대기/);
  for (const c of live.calls) assert.match(html, new RegExp(`data-act="call" data-n="${c.n}"`));
});

test('5: 남은 것, 지적, 접힌 실행 중 출력·기록, 오른쪽 칸', () => {
  const rem = text(R.remainingLists(live));
  assert.match(rem, /통합 준비됨까지 남은 것/);
  assert.match(rem, /검증1이 C1·C2·C3 판정 반환/);
  assert.match(rem, /중재가 2회차 지적을 판정/);
  assert.match(rem, /조건 밖으로 남는 것 1건/);
  assert.match(rem, /문체 지적 R1-1-1 · C1 · 기록/);
  const rl = text(R.remainingLists(detail(limit.st)));
  assert.match(rl, /c2.txt를 만든다 F1 · C2 · 수정 대기/);

  const ft = R.findingList(detail(ready.st));
  assert.match(ft, /data-act="finding" data-id="R2-1-1"/);
  assert.match(text(ft), /R2-1-1 C2 누락 C2 c2.txt 1회차 검증2 수정 \(a\) 해결 확인/);
  assert.match(text(ft), /R1-1-1 문체 지적 C1 c1.txt:1 1회차 검증1 기록 기록만/);

  const run = R.runningFold(live, { logs: { [live.running.length && live.calls.find((c) => c.status === 'running').n]: [{ t: null, kind: 'message', text: '확인 중…' }] } });
  assert.match(run, /<details class="fold" data-key="running"/);
  assert.match(text(run), /지금 실행 중 · 검증1/);
  assert.match(text(run), /확인 중…/);
  const hist = R.historyFold(live);
  assert.match(hist, /<details class="fold" data-key="history"/);
  assert.equal((hist.match(/data-act="call"/g) || []).length, live.calls.length);

  const as = text(R.aside(live));
  assert.match(as, /작업 파일/);
  assert.match(as, /검사 명령 true/);
  assert.match(as, /구현 claude · claude-opus-5-5 · high/);
  assert.match(as, /회차 2 \/ 최대 3/);
  assert.match(as, /변경 파일 2 · \+2 −0/);
  assert.match(as, /c1.txt C1 \+1 −0/);
  assert.match(as, /c2.txt C2 \+1 −0/);
  assert.match(as, /위치/);
  assert.match(R.aside(live), /data-act="file" data-path="c2.txt"/);
});

test('수정 1차 #4: 회차 — 막힘·중단된 마지막 회차는 강조하지 않고 막힘·중단 문구', () => {
  const run = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  const blocked = structuredClone(run);
  blocked.status = 'BLOCKED';
  blocked.blocked = { code: 'restart', label: '재시작으로 끊김', reason: 'x', round: 2, role: 'rev1' };
  blocked.calls.find((c) => c.status === 'running').status = 'interrupted';
  const rowOf = (st) => R.roundList(detail(st)).split(ROUND).slice(1)[1];
  let r2 = rowOf(blocked);
  assert.match(r2, /^" /, '강조(cur) 없음');
  assert.doesNotMatch(text(r2), /진행 중/);
  assert.match(text(r2), /막힘 · 재시작으로 끊김/);
  r2 = rowOf({ ...blocked, status: 'ABORTED' });
  assert.match(r2, /^" /);
  assert.doesNotMatch(text(r2), /진행 중/);
  assert.match(text(r2), /중단됨/);
  // 실행 중이면 그대로 강조와 진행 중
  r2 = rowOf(run);
  assert.match(r2, /^ cur" /);
  assert.match(text(r2), /진행 중/);
});

test('수정 1차 #3: 변경 키 — +/− 집계가 같아도 비교 tree가 바뀌면 다른 키(펼친 diff를 다시 받는다)', () => {
  const a = { files: [{ path: 'c1.txt', status: 'A', add: 1, del: 0 }], add: 1, del: 0, tree: 'aaa' };
  const b = { ...a, tree: 'bbb' };
  assert.notEqual(R.changesKey(a), R.changesKey(b));
  assert.equal(R.changesKey(a), R.changesKey(structuredClone(a)));
  const app = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  assert.match(app, /R\.changesKey\(S\.detail\.changes\)/, 'app.js가 이 키로 diff 캐시를 비운다');
});

test('수정 1차 #7: 변경 파일 — 파일마다 한 덩어리(경로 줄 + 조건·+/− 줄), 숫자는 줄바꿈 가능한 흐름 안', () => {
  const many = detail(ready.st);
  many.changes = { files: [{ path: 'src/very/long/path/to/some/deeply/nested/module-name.test.js', status: 'M', add: 1234, del: 5678, conditions: ['C1', 'C2', 'C3', 'C10', 'C11'] }, ...many.changes.files], add: 1236, del: 5678, tree: 't' };
  const html = R.aside(many);
  const rows = html.match(/<div class="frow">[\s\S]*?<\/div><\/div>/g);
  assert.equal(rows.length, 3);
  assert.match(text(rows[0]), /module-name\.test\.js C1 C2 C3 C10 C11 \+1234 −5678/);
  assert.match(rows[0], /<div class="fmeta small">/);
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.doesNotMatch(css, /\.files\s*\{[^}]*grid-template-columns/, '고정 auto 트랙 격자를 쓰지 않음');
  assert.match(css, /\.fmeta\s*\{[^}]*flex-wrap:\s*wrap/);
});

test('수정 2차 #2: 관련 조건이 많은 파일 — 조건 목록은 칸 안에서 줄바꿈, +/− 숫자만 한 덩어리', () => {
  const ids = Array.from({ length: 25 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`);
  const d = detail(ready.st);
  d.changes = { files: [{ path: 'src/a.js', status: 'M', add: 12, del: 3, conditions: ids }], add: 12, del: 3, tree: 't' };
  const html = R.aside(d);
  assert.match(html, new RegExp(`<span class="sub fconds">${ids.join(' ')}</span><span class="add">\\+12</span><span class="del">−3</span>`));
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.doesNotMatch(css, /\.fmeta span\s*\{[^}]*nowrap/, '조건 목록 span까지 nowrap이면 칸을 넘친다');
  assert.match(css, /\.fmeta \.add,\s*\.fmeta \.del\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.fconds\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.fmeta\s*\{[^}]*min-width:\s*0/);
});

test('6: 상세 패널 — 호출(지시문·반환 JSON·출력 줄·토큰·비용·시간), 지적의 일생, 파일 diff', () => {
  const c = R.callPanel({
    call: { n: 3, round: 1, role: 'rev1', kind: 'claude', model: 'claude-opus-5-5', status: 'ok', startedAt: '2026-12-15T05:00:00Z', endedAt: '2026-12-15T05:01:05Z', ms: 65000, tokens: { input: 20, output: 7 }, usd: 0.01, exit: 0, sessionId: 's' },
    prompt: '[logpose role=rev1 round=1 attempt=1]\n<b>',
    result: { verdict: 'pass' },
    lines: [{ t: null, kind: 'tool', text: '› Bash $ npm test' }],
  });
  assert.match(text(c), /1회차 › 검증1/);
  assert.match(text(c), /입력 20 \/ 출력 7/);
  assert.match(text(c), /\$0\.01/);
  assert.match(text(c), /1m5s/);
  assert.match(c, /&lt;b&gt;/, '원문은 이스케이프');
  assert.match(c, /&quot;verdict&quot;: &quot;pass&quot;/);
  assert.match(c, /data-log-for="3"/);
  assert.match(text(c), /› Bash \$ npm test/);

  const f = text(R.findingPanel(detail(ready.st), 'R2-1-1'));
  assert.match(f, /재현 원문.*C2 누락.*이유.*재현.*중재 판정.*수정 \(a\).*C2 미충족.*수정 지시.*F1.*c2.txt를 만든다.*재검증.*2회차.*검사 통과 · 검증1 충족 · 검증2 충족/);
  const d = R.diffPanel('c2.txt', 'diff --git a/c2.txt b/c2.txt\n--- /dev/null\n+++ b/c2.txt\n@@ -0,0 +1 @@\n+2\n-x\n');
  assert.match(d, /<span class="add">\+2<\/span>/);
  assert.match(d, /<span class="del">-x<\/span>/);
  assert.match(text(d), /c2.txt/);
});

test('7: 새 작업 — JSON 붙여 넣기와 폼, 필드 옆 오류, taskFromForm', () => {
  const html = R.newTaskForm({ mode: 'form', conditions: 2, errors: [{ field: 'roles.impl.model', message: '필수 필드가 없음 (모델 이름)' }, { field: 'conditions[1].text', message: '필수 필드가 없음' }, { field: 'limits', message: '객체여야 함' }] });
  for (const f of ['title', 'repo', 'purpose', 'check', 'owned', 'nonScope', 'conditions[0].id', 'conditions[1].verify', 'roles.impl.kind', 'roles.rev2.model', 'roles.med.effort', 'limits.maxRounds', 'limits.maxUsd', 'limits.callTimeoutMin']) {
    assert.match(html, new RegExp(`name="${f.replace(/[[\].]/g, '\\$&')}"`), f);
  }
  // 오류는 그 필드 바로 옆
  assert.match(html, /name="roles\.impl\.model"[^>]*>\s*<div class="ferr" data-err-for="roles\.impl\.model">필수 필드가 없음 \(모델 이름\)<\/div>/);
  assert.match(html, /name="conditions\[1\]\.text"[^>]*>\s*<div class="ferr" data-err-for="conditions\[1\]\.text">필수 필드가 없음<\/div>/);
  assert.match(text(html), /limits: 객체여야 함/, '폼에 칸이 없는 필드 오류는 위에 목록');
  const js = R.newTaskForm({ mode: 'json', json: '{"a":1}', errors: [{ field: 'check', message: '필수 필드가 없음' }] });
  assert.match(js, /<textarea name="json"[^>]*>\{&quot;a&quot;:1\}<\/textarea>/);
  assert.match(text(js), /check: 필수 필드가 없음/);

  const t = R.taskFromForm({
    title: '제목', repo: '/r', purpose: '목적', check: 'npm test', owned: 'src/**\n\ntest/**\n', nonScope: '',
    'conditions[0].id': 'C1', 'conditions[0].text': '하나', 'conditions[0].verify': 'review',
    'conditions[1].id': 'C2', 'conditions[1].text': '둘', 'conditions[1].verify': 'check',
    'roles.impl.kind': 'claude', 'roles.impl.model': 'claude-opus-5-5', 'roles.impl.effort': 'high',
    'roles.rev1.kind': 'claude', 'roles.rev1.model': 'claude-opus-5-5', 'roles.rev1.effort': '',
    'roles.rev2.kind': 'codex', 'roles.rev2.model': 'sol', 'roles.rev2.effort': '',
    'roles.med.kind': 'codex', 'roles.med.model': 'sol', 'roles.med.effort': '',
    'limits.maxRounds': '3', 'limits.maxUsd': '', 'limits.callTimeoutMin': 'x',
  });
  assert.deepEqual(t, {
    title: '제목', repo: '/r', purpose: '목적', check: 'npm test', owned: ['src/**', 'test/**'], nonScope: [],
    conditions: [{ id: 'C1', text: '하나', verify: 'review' }, { id: 'C2', text: '둘', verify: 'check' }],
    roles: {
      impl: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      rev1: { kind: 'claude', model: 'claude-opus-5-5' },
      rev2: { kind: 'codex', model: 'sol' },
      med: { kind: 'codex', model: 'sol' },
    },
    limits: { maxRounds: 3, callTimeoutMin: 'x' },
  });
});

test('8: 목록 — 제목·상태 글자·조건 충족 a / n, 반응형 CSS, 모든 표는 가로 스크롤 칸 안', () => {
  const list = R.taskList([V.listItem(ready.st), V.listItem({ ...limit.st, id: 'T-0009' })], 'T-0009');
  assert.match(text(list), /시험 작업 통합 준비됨 · 2회차 T-0001 · 조건 충족 4 \/ 4/);
  assert.match(text(list), /한도 도달 · 1회차 T-0009 · 조건 충족 2 \/ 4/);
  assert.match(list, /<a class="on" href="#\/T-0009"/);
  assert.match(text(R.taskList([])), /작업 없음/);
  // 저장소별 묶음: 최근 작업이 있는 저장소가 위, 묶음 안은 최근 작업이 위, 끝 폴더 이름이 겹치면 상위 폴더를 붙인다
  const it = (id, repo, status = 'READY') => ({ ...V.listItem(ready.st), id, repo, status });
  const g = R.taskList([it('T-0001', '/w/a/app'), it('T-0002', '/w/b/app', 'RUNNING'), it('T-0003', '/w/a/app', 'BLOCKED'), it('T-0004', '/w/lib')], 'T-0001', new Set(['/w/a/app', '/w/lib']));
  const order = [...g.matchAll(/data-ws="([^"]+)"|href="#\/(T-\d+)"/g)].map((m) => m[1] || m[2]);
  assert.deepEqual(order, ['/w/lib', 'T-0004', '/w/a/app', 'T-0003', 'T-0001', '/w/b/app', 'T-0002']);
  assert.match(text(g), /a\/app 작업 2 막힘 1 가져오기 대기 1/);
  assert.match(text(g), /b\/app 작업 1 진행 1/);
  assert.match(g, /<details class="ws" data-ws="\/w\/a\/app" open>/, '고른 작업이 든 묶음은 접어 둬도 펼침');
  assert.match(g, /<details class="ws" data-ws="\/w\/lib"><summary title="\/w\/lib">/, '접은 묶음, 제목에 경로');
  assert.match(g, /<details class="ws" data-ws="\/w\/b\/app" open>/, '기본은 펼침');
  assert.equal(V.listItem(ready.st).repo, ready.st.task.repo);
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.match(css, /@media \(max-width: ?1000px\)/);
  assert.match(css, /@media \(max-width: ?720px\)/);
  assert.match(css, /\.scroll\s*\{[^}]*overflow-x:\s*auto/);
  assert.doesNotMatch(css, /https?:\/\/|@import|url\(/, '외부 글꼴·요청 없음');
  const page = R.dashboard(live, { open: new Set() });
  const tables = (page.match(/<table/g) || []).length;
  assert.equal(tables, 2, '지적 전체·기록 (둘 다 접힌 칸 안)');
  assert.equal((page.match(/<div class="scroll"><table/g) || []).length, tables);
  assert.match(page, /<div class="ct">/);
  assert.match(page, /<div class="scroll"><div class="ct">/);
  const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
  assert.match(html, /<meta name="viewport"/);
  assert.doesNotMatch(html, /https?:\/\//);
});
