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

test('3·L3 C1·C5·L7 C1·C2: 맨 위 — 제목 아래 메타 한 줄(진행 중이면 상태·회차는 단계 띠에), 지금 칸(역할·경과·모델), 상태별 버튼', () => {
  const h = text(R.header(live));
  assert.match(h, /시험 작업/);
  assert.match(h, new RegExp(`${live.id} · 경과 \\S+ · \\$\\d+\\.\\d\\d \\(\\+미상 \\d건\\)$`));
  assert.match(text(R.header(detail(ready.st))), new RegExp(`${ready.st.id} · 통합 준비됨 · 2/3회차 · 경과`), '끝난 상태는 그대로');
  const n = R.nowBox(live);
  assert.match(text(n), /^검증1 중 \d+:\d\d Opus 5\.5 중단 첫 활동 기다리는 중 전체 로그 ▸$/, '칸 머리는 역할 · 경과 · 모델');
  assert.doesNotMatch(text(n), /조건 충족|다음 단계/, '집계·다음 단계 문장은 진행 중 본문에 없다');
  assert.match(n, /<button type="button" class="quiet" data-act="action" data-op="abort" data-n="\d+">중단<\/button>/, '중단은 약한 버튼');
  // 상태별: 끝난 상태는 기다리는 것 대신 종료 사유, 다음 단계 없음
  const r = R.nowBox(detail(ready.st));
  assert.match(r, /<button type="button" class="primary" data-act="action" data-op="import" data-mode="patch">원본에 적용\(patch\)<\/button>/);
  assert.match(r, /data-mode="branch">별도 브랜치로\(branch\)<\/button>/);
  assert.match(text(r), /가져오지 않으면 결과는 격리 사본에 남는다/);
  assert.doesNotMatch(r, /data-op="abort"/);
  assert.match(text(r), /^2회차 · 차단 지적 없음 → 통합 준비됨/);
  assert.doesNotMatch(text(r), /다음 단계/);
  const l = text(R.nowBox(detail(limit.st)));
  assert.match(l, /^1회차 한도 도달 · 차단 지적 1건 → 남은 수정 1건/);
  assert.match(l, /가져오지 않으면 결과는 격리 사본에 남는다/);
  const b = R.nowBox(detail({ ...ready.st, status: 'BLOCKED', blocked: { label: '형식 오류', reason: '형식 오류 2회 연속 (med)', round: 2, role: 'med' } }));
  assert.match(b, /data-op="retry"/);
  assert.match(b, /class="quiet" data-act="action" data-op="abort"/);
  assert.match(text(b), /^2회차 중재에서 막힘 · 형식 오류 — 형식 오류 2회 연속 \(med\)/);
  assert.match(text(b), /다음 단계 다시 시도하면 막힌 단계\(2회차 중재\)부터/);
  // 끝난 상태: 정리(약한 버튼) 하나뿐, 정리했으면 버튼 없음 (L8)
  const only = (html) => [...html.matchAll(/data-act="action" data-op="(\w+)"/g)].map((m) => m[1]);
  const ab = R.nowBox(detail({ ...ready.st, status: 'ABORTED' }));
  assert.deepEqual(only(ab), ['cleanup']);
  assert.match(ab, /class="quiet" data-act="action" data-op="cleanup"/);
  assert.match(text(ab), /중단됨/);
  assert.deepEqual(only(R.nowBox(detail({ ...ready.st, status: 'ABORTED', cleaned: { at: 'x', removed: [], kept: [] } }))), []);
  const dn = R.nowBox(detail({ ...ready.st, status: 'DONE', imported: { mode: 'branch', branch: 'logpose/T-0001' } }));
  assert.deepEqual(only(dn), ['cleanup']);
  assert.match(text(dn), /가져옴 — 브랜치 logpose\/T-0001/);
});
const COND = '<details class="cond"';
test('4·L3 C2: 완료 조건 표 — 줄은 번호·조건·그 회차 지적 수·판정, 검사 결과는 머리에 한 번, 역할별 판정과 증거는 펼친 줄', () => {
  const html = R.conditionTable(live);
  const rows = html.split(COND).slice(1);
  assert.equal(rows.length, 4);
  const summary = (row) => text(row.slice(row.indexOf('<summary'), row.indexOf('</summary>')));
  assert.equal(summary(rows[1]), 'C2 c2 파일 대기');
  assert.equal(summary(rows[3]), 'C4 검사 통과 충족', 'check 조건 줄에만 검사 판정');
  assert.match(text(html.slice(0, html.indexOf('<div class="ct">'))), /^완료 조건 2회차 기준 검사 통과$/, '이번 회차 검사 결과는 머리에 한 번');
  assert.match(text(html), /# 조건 지적 판정/);
  // 펼친 줄: 역할별 판정·증거 n/m, 과정
  const c2 = text(rows[1]);
  assert.match(c2, /검사 통과 · 검증1 판정 중 · 검증2 충족 · 증거 2\/3/);
  assert.match(c2, /검증2 지적 R2-1-1 \(차단\): C2 누락/);
  assert.match(c2, /수정 지시 F1: c2.txt를 만든다/);
  assert.match(c2, /지금 · 검증1 판정 대기/);
  assert.match(text(rows[3]), /검사 통과 · 증거 1\/1/);
  assert.doesNotMatch(html, /해당 없음/);
  // 연결 파일은 diff 패널을 여는 링크
  assert.match(rows[1], /<a href="#" data-act="file" data-path="c2\.txt">c2\.txt<\/a>/);
  assert.doesNotMatch(html, /<pre/);
  // 색은 충족·미충족만: 대기·판정 갈림은 회색
  assert.match(rows[1], /<div class="st"><span class="s none">대기<\/span><\/div>/);
  // 펼침 유지: open 집합에 있는 조건만 open
  const o = R.conditionTable(live, { open: new Set(['cond:C2']) });
  assert.match(o, /<details class="cond" data-key="cond:C2" open>/);
  assert.match(o, /<details class="cond" data-key="cond:C1">/);
  // 한도 도달(중재 뒤): 그 회차 지적 수, 미충족은 빨강
  const lr = R.conditionTable(detail(limit.st)).split(COND).slice(1);
  assert.equal(summary(lr[0]), 'C1 c1 파일 지적 1 충족');
  assert.equal(summary(lr[1]), 'C2 c2 파일 지적 1 미충족');
  assert.match(lr[1], /<span class="s bad">미충족<\/span>/);
  // 중재 전 두 검증이 갈린 조건
  const split = R.conditionTable(detail(rewind(limit.st, { drop: ['med'] }))).split(COND).slice(1);
  assert.equal(summary(split[1]), 'C2 c2 파일 지적 1 판정 갈림');
  assert.match(text(R.tallyLine(detail(rewind(limit.st, { drop: ['med'] })))), /조건 충족 2 \/ 4 · 판정 갈림 2/, '상단 집계도 같은 기준');
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.match(css, /\.row\s*\{[^}]*grid-template-columns:\s*52px minmax\(160px, 1fr\) 56px 84px/, '역할 열이 빠진 폭을 조건 문장이 쓴다');
  assert.match(css, /details\.cond\s*\{[^}]*border-bottom:\s*1px solid var\(--line\)/, '줄 사이 구분선');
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

test('5·L3 C3·C4: 남은 것(실제 항목만), 지적(마지막 회차 먼저), 접힌 실행 중 출력·기록, 오른쪽 칸', () => {
  const rem = text(R.remainingLists(live));
  assert.match(rem, /^남은 것 판정 대기 C1 · C2 · C3 검증1/);
  assert.doesNotMatch(rem, /중재가|차단 0건이면|C1·C2·C3/, '절차 설명·다음 단계와 같은 나열 없음');
  assert.doesNotMatch(rem, /조건 밖으로 남는 것|문체 지적/, '기록 지적은 남은 것에 없다');
  const rl = text(R.remainingLists(detail(limit.st)));
  assert.match(rl, /남은 수정 c2.txt를 만든다 검증2 · 1번 · C2$/, '한도 도달에서는 남은 수정');
  assert.doesNotMatch(rl, /수정 대기/);

  // 끝난 작업: 마지막으로 검증이 돌아온 2회차에는 지적이 없고, 지난 회차 것은 전체 표에
  const ft = R.findingList(detail(ready.st));
  assert.match(text(ft), /^지적 2회차 2회차 지적 없음 지적 전체 2건/);
  assert.match(ft, /data-act="finding" data-id="R2-1-1">1회차 검증2 · 1번</);
  assert.match(text(ft), /1회차 검증2 · 1번 차단 C2 누락 C2 c2.txt 수정 \(a\) 해결 확인/);
  assert.match(text(ft), /1회차 검증1 · 1번 비차단 문체 지적 C1 c1.txt:1 기록 기록만/);
  // 중재 전 회차: 줄마다 앞에 차단/비차단, 링크는 '검증2 · 1번', 모두 '중재 전'이면 제목에 한 번
  const pend = R.findingList(detail(rewind(limit.st, { drop: ['med'] })));
  assert.match(text(pend), /^지적 1회차 · 중재 전 비차단 문체 지적 검증1 · 1번 · C1 · c1.txt:1 차단 C2 누락 검증2 · 1번 · C2 · c2.txt 지적 전체/);
  assert.match(text(R.remainingLists(detail(rewind(limit.st, { drop: ['med'] })))), /^남은 것 판정 대기 C2 · C3 중재/, '두 검증이 갈린 조건은 중재 판정 대기');
  const shown = text(pend.slice(0, pend.indexOf('<details')));
  assert.equal(shown.split('중재 전').length - 1, 1, '목록에는 제목에 한 번');

  const run = R.runningFold(live, { logs: { [live.running.length && live.calls.find((c) => c.status === 'running').n]: [{ t: null, kind: 'message', text: '확인 중…' }] } });
  assert.match(run, /<details class="fold" data-key="running"/);
  assert.match(text(run), /지금 실행 중 · 검증1/);
  assert.match(text(run), /확인 중…/);
  const hist = R.historyFold(live);
  assert.match(hist, /<details class="fold" data-key="history"/);
  assert.equal((hist.match(/data-act="call"/g) || []).length, live.calls.length);

  // L7 C4: 진행 중에는 목업처럼 경로와 증감만 (관련 조건은 끝난 상태의 변경 파일에)
  for (const [d, files, tail] of [[detail(limit.st), /변경 파일 2 · \+2 −0/, ' C1'], [live, /바뀐 파일 2개 \+2 −0/, '']]) {
    const as = text(R.aside(d));
    assert.match(as, /작업 파일/);
    assert.match(as, /검사 명령 true/);
    assert.match(as, /구현 claude · claude-opus-5-5 · high/);
    assert.match(as, /회차 \d \/ 최대 \d/);
    assert.match(as, files);
    assert.ok(as.includes(`c1.txt +1 −0${tail} `), as);
    assert.ok(as.includes(`c2.txt +1 −0${tail && ' C2'} `), as);
    assert.match(as, /위치/);
    assert.match(R.aside(d), /data-act="file" data-path="c2.txt"/);
  }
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

test('예전에 저장된 BLOCKED(origin) 작업 — 없어진 라벨·사유를 목록·상세에 보이지 않고 일반 막힘과 다시 시도만', () => {
  const st = structuredClone(rewind(ready.st, { drop: ['med'] }));
  st.status = 'BLOCKED';
  st.blocked = { code: 'origin', label: '원본 변경 감지', reason: '원본 저장소가 바뀜 (rev2): 작업 트리가 바뀜: M README.md', round: 2, role: 'rev2', files: ['M README.md'] };
  const item = V.listItem(st);
  const d = detail(st);
  assert.doesNotMatch(JSON.stringify([item, d]), /원본 변경 감지|원본 저장소가 바뀜/);
  assert.equal(item.blocked, null);
  assert.match(text(R.taskList([item])), /시험 작업 막힘 · 2회차/);
  const page = R.dashboard(d, { open: new Set() });
  assert.doesNotMatch(page, /원본 변경 감지|원본 저장소가 바뀜|undefined/);
  assert.match(text(R.nowBox(d)), /^2회차 검증2에서 막힘 · 사유 미상 .*다음 단계 다시 시도하면 막힌 단계\(2회차 검증2\)부터/);
  assert.match(text(R.roundList(d)), /막힘 · 사유 미상/);
  assert.match(page, /data-op="retry"/);
});
test('L3 C6: 변경 파일 — 파일마다 한 줄 "경로 +n −m", 관련 조건은 있을 때만(— 없음), 바이너리 표시 유지', () => {
  const many = detail(ready.st);
  const ids = Array.from({ length: 25 }, (_, i) => `C${String(i + 1).padStart(2, '0')}`);
  many.changes = {
    files: [
      { path: 'src/very/long/path/to/some/deeply/nested/module-name.test.js', status: 'M', add: 1234, del: 5678, conditions: ['C1', 'C2', 'C3', 'C10', 'C11'] },
      { path: 'README.md', status: 'M', add: 2, del: 1, conditions: [] },
      { path: 'logo.png', status: 'A', add: null, del: null, conditions: [] },
      { path: 'src/a.js', status: 'M', add: 12, del: 3, conditions: ids },
    ],
    add: 1248,
    del: 5682,
    tree: 't',
  };
  const html = R.aside(many);
  const rows = html.match(/<div class="frow">[\s\S]*?<\/div>/g);
  assert.equal(rows.length, 4);
  const path1 = (h) => h.replace(/<\/span><span class="base">/g, ''); // 폴더·파일 이름 칸 사이는 띄어 쓰지 않는다
  assert.equal(text(path1(rows[0])), 'src/very/long/path/to/some/deeply/nested/module-name.test.js +1234 −5678 C1 C2 C3 C10 C11');
  assert.match(rows[0], /<\/a><span class="fnum small"><span class="add">\+1234<\/span> <span class="del">−5678<\/span><\/span>/, '경로 바로 뒤 숫자');
  assert.equal(text(rows[1]), 'README.md +2 −1');
  assert.doesNotMatch(rows[1], /fconds|—/);
  assert.equal(text(rows[2]), 'logo.png 바이너리');
  assert.match(rows[3], new RegExp(`<span class="fconds small sub">${ids.join(' ')}</span>`));
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.match(css, /\.frow\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto/, '경로 칸이 줄고 숫자 칸은 제 폭');
  // L3 F6: 긴 경로는 줄바꿈하지 않고 말줄임, 전체 경로는 호버로. 파일 이름은 폴더보다 늦게 줄어든다
  assert.match(rows[0], /<a href="#" data-act="file" data-path="src\/very\/long\/path\/to\/some\/deeply\/nested\/module-name\.test\.js" title="src\/very\/long\/path\/to\/some\/deeply\/nested\/module-name\.test\.js"><span class="dir">src\/very\/long\/path\/to\/some\/deeply\/nested\/<\/span><span class="base">module-name\.test\.js<\/span><\/a>/);
  assert.match(rows[1], /title="README\.md"><span class="base">README\.md<\/span><\/a>/);
  assert.match(css, /\.frow a\s*\{[^}]*white-space:\s*nowrap[^}]*overflow:\s*hidden/, '경로는 한 줄');
  assert.match(css, /\.frow a > span\s*\{[^}]*text-overflow:\s*ellipsis/, '넘치면 말줄임');
  assert.doesNotMatch(css, /\.frow a\s*\{[^}]*overflow-wrap:\s*anywhere/, '경로 줄바꿈 없음');
  assert.match(css, /\.fnum\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.fconds\s*\{[^}]*overflow-wrap:\s*anywhere/, '조건이 많아도 칸 안에서 줄바꿈');
});

test('L3 C6: 변경 파일이 0개면 오른쪽 열이 본문에 폭을 돌려주고, 왼쪽 작업 제목은 단어 단위로 줄바꿈', () => {
  const none = detail(ready.st);
  none.changes = { files: [], add: 0, del: 0 };
  assert.equal(R.layoutClass(none), 'noside');
  assert.equal(R.layoutClass(detail(ready.st)), '');
  assert.match(R.aside(none), /^<div class="small sub">변경 파일 없음<\/div>\n<details class="fold" data-key="info">/);
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.match(css, /\.layout\.noside\s*\{[^}]*grid-template-columns:\s*228px minmax\(0, 1fr\);/);
  const app = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  assert.match(app, /R\.layoutClass\(S\.detail\)/);
  assert.match(css, /#list a \.tt\s*\{[^}]*word-break:\s*keep-all[^}]*overflow-wrap:\s*break-word/);
  assert.doesNotMatch(css, /#list a \.tt\s*\{[^}]*overflow-wrap:\s*anywhere/, '한 글자만 넘어가는 줄바꿈 없음');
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

test('8: 목록 — 제목·상태 글자·조건 충족 a / n, 반응형 CSS, 모든 표는 가로 스크롤 칸 안', () => {
  const list = R.taskList([V.listItem(ready.st), V.listItem({ ...limit.st, id: 'T-0009' })], 'T-0009');
  assert.match(text(list), /시험 작업 통합 준비됨 · 2회차 T-0001 · 조건 충족 4 \/ 4/);
  assert.match(text(list), /한도 도달 · 1회차 T-0009 · 조건 충족 2 \/ 4/);
  assert.match(list, /<a class="on" href="#\/T-0009"/);
  assert.match(text(R.taskList([])), /작업 없음.*lp create/);
  // 저장소별 묶음: 최근 작업이 있는 저장소가 위, 묶음 안은 최근 작업이 위, 끝 폴더 이름이 겹치면 상위 폴더를 붙인다
  const it = (id, repo, status = 'READY') => ({ ...V.listItem(ready.st), id, repo, status });
  const g = R.taskList([it('T-0001', '/w/a/app'), it('T-0002', '/w/b/app', 'RUNNING'), it('T-0003', '/w/a/app', 'BLOCKED'), it('T-0004', '/w/lib')], 'T-0001');
  const order = [...g.matchAll(/data-ws="([^"]+)"|href="#\/(T-\d+)"/g)].map((m) => m[1] || m[2]);
  assert.deepEqual(order, ['/w/lib', 'T-0004', '/w/a/app', 'T-0003', 'T-0001', '/w/b/app', 'T-0002']);
  const heads = [...g.matchAll(/<div class="wn" data-ws="([^"]+)" title="([^"]+)">([^<]*)<\/div>/g)].map((m) => m.slice(1));
  assert.deepEqual(heads, [['/w/lib', '/w/lib', 'lib'], ['/w/a/app', '/w/a/app', 'a/app'], ['/w/b/app', '/w/b/app', 'b/app']], '제목은 이름만, 호버에 경로');
  assert.doesNotMatch(g, /<details/, '늘 펼쳐 있다');
  assert.equal(V.listItem(ready.st).repo, ready.st.task.repo);
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.match(css, /@media \(max-width: ?1000px\)/);
  assert.match(css, /@media \(max-width: ?720px\)/);
  assert.match(css, /\.scroll\s*\{[^}]*overflow-x:\s*auto/);
  assert.doesNotMatch(css, /https?:\/\/|@import|url\(/, '외부 글꼴·요청 없음');
  for (const d of [live, detail(limit.st)]) {
    const page = R.dashboard(d, { open: new Set() });
    const tables = (page.match(/<table/g) || []).length;
    assert.equal(tables, 2, '지적 전체·기록 (둘 다 접힌 칸 안)');
    assert.equal((page.match(/<div class="scroll"><table/g) || []).length, tables);
  }
  const page = R.dashboard(detail(limit.st), { open: new Set() });
  assert.match(page, /<div class="ct">/);
  assert.match(page, /<div class="scroll"><div class="ct">/);
  assert.doesNotMatch(R.dashboard(live, { open: new Set() }), /<div class="ct">/, 'L7 C4: 진행 중 본문에는 조건 표가 없다');
  const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
  assert.match(html, /<meta name="viewport"/);
  assert.doesNotMatch(html, /새 작업/);
  assert.doesNotMatch(html, /https?:\/\//);
});

test('L3 F4: 남은 것은 판정 대기 조건과 실제 수정 대기 지적만 — 기록 지적은 목록·건수에서 빠지고 전체 지적에, 보류는 결정 안내에, 한도 도달은 남은 수정', () => {
  // limit 1회차: R1-1-1(C1 · 비차단)은 기록, R2-1-1(C2 · 차단)은 F1로 수정 → 한도 도달
  const d = detail(limit.st);
  const left = R.remainingLists(d, { open: new Set(['outside']) });
  assert.equal(left.match(/<li>/g).length, 1, '수정 항목 하나만');
  assert.match(text(left), /^남은 것 남은 수정 c2\.txt를 만든다 검증2 · 1번 · C2$/, '한도 도달이면 남은 수정');
  assert.doesNotMatch(left, /문체 지적|R1-1-1|기록|조건 밖/, '기록 지적은 목록과 건수에서 빠진다');
  assert.match(text(R.findingList(d)), /지적 전체 2건/, '전체 지적 목록에는 남는다');
  assert.match(R.findingList(d), /문체 지적[\s\S]*기록만/);
  // 진행 중이면 수정 대기
  const fixing = detail(rewind(ready.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }));
  assert.match(text(R.remainingLists(fixing)), /수정 대기 c2\.txt를 만든다 검증2 · 1번 · C2/);
  assert.doesNotMatch(R.remainingLists(fixing), /문체 지적/);
  assert.equal(R.holdLine(d), '', '보류가 없으면 결정 안내 없음');
  // 보류(사용자 판단)는 상태 상자의 결정 안내에서 확인한다
  const held = structuredClone(limit.st);
  held.calls.find((c) => c.role === 'med').result.decisions[0].decision = 'hold';
  const hd = detail(held);
  assert.doesNotMatch(R.remainingLists(hd), /문체 지적|보류/);
  assert.match(text(R.nowBox(hd)), /결정할 것 보류\(사용자 판단\) 1건 · 검증1 · 1번/);
  assert.match(R.nowBox(hd), /data-act="finding" data-id="R1-1-1"/);
});

test('L3 F5: 경과·활동 갱신으로 상태 상자를 다시 그려도 중단 버튼의 초점을 돌려줄 선택자 — 다른 요소의 초점은 건드리지 않는다', () => {
  const sel = R.focusKey('BUTTON', { act: 'action', op: 'abort' });
  assert.equal(sel, 'button[data-act="action"][data-op="abort"]:not([data-mode])');
  assert.equal(R.focusKey('BUTTON', { act: 'action', op: 'import', mode: 'branch' }), 'button[data-act="action"][data-op="import"][data-mode="branch"]');
  assert.equal(R.focusKey('SUMMARY', {}, { key: 'cond:C"1' }), 'details[data-key="cond:C\\"1"] > summary');
  for (const [tag, data] of [['A', { act: 'finding', id: 'R1-1-1' }], ['BUTTON', { act: 'close' }], ['DIV', {}]]) assert.equal(R.focusKey(tag, data, {}), null, `${tag} 초점은 건드리지 않는다`);
  // 폴링 두 번: 경과가 바뀌어 상태 상자 HTML은 달라도, 새 HTML에 같은 중단 버튼이 하나 있다
  const s = rewind(ready.st, { running: ['rev1'], drop: ['med'] });
  const at = (ms) => R.nowBox(V.taskDetail(s, { changes: CHANGES, now: Date.parse(s.calls.at(-1).startedAt) + ms }));
  const [a, b] = [at(1000), at(3000)];
  assert.notEqual(a, b, '경과가 바뀌어 다시 그린다');
  for (const h of [a, b]) assert.equal(h.match(/<button type="button" class="quiet" data-act="action" data-op="abort" data-n="\d+">/g).length, 1);
  // L7: 지금 칸이 둘이면 중단 버튼도 칸마다 — 호출 번호로 같은 칸의 버튼에 돌려준다
  assert.equal(R.focusKey('BUTTON', { act: 'action', op: 'abort', n: '8' }), 'button[data-act="action"][data-op="abort"]:not([data-mode])[data-n="8"]');
});

test('L3 F2(2차): 두 검증이 반환했고 한쪽이 판정 없음이라 표가 대기면, 남은 것에도 판정 대기로 한 번 — 갈림은 그대로, 확정 판정은 빠진다', () => {
  // limit 1회차 중재 중: 검증1 C1 met·C2 met·C3 unmet, 검증2 C1 met·C2 unmet·C3 met
  const s = rewind(limit.st, { running: ['med'] });
  const judge = (role, id, status) => {
    const c = s.calls.find((x) => x.n === s.calls.filter((y) => y.role === role && y.round === 1).at(-1).n);
    c.result.conditions.find((x) => x.id === id).status = status;
  };
  judge('rev2', 'C1', 'unknown'); // C1: met · unknown
  judge('rev1', 'C2', 'unknown'); // C2: unknown · unmet
  const d = detail(s);
  const shown = Object.fromEntries(d.conditions.map((c) => [c.id, c.shown]));
  assert.deepEqual(shown, { C1: 'wait', C2: 'wait', C3: 'split', C4: 'met' }, '표: met·unknown과 unmet·unknown은 대기, 갈림은 판정 갈림');
  const rem = text(R.remainingLists(d));
  assert.match(rem, /^남은 것 판정 대기 C1 · C2 · C3 중재/, '표에서 대기·갈림인 조건이 남은 것의 판정 대기에');
  assert.doesNotMatch(rem, /없음/, '남은 것이 없음으로 보이지 않는다');
  assert.equal((rem.match(/판정 대기/g) || []).length, 1, '판정 대기는 한 줄');
  assert.equal((rem.match(/C1/g) || []).length, 1, '조건은 한 번');
  assert.doesNotMatch(rem.split('판정 대기')[1].split('중재')[0], /C4/, '확정 판정(충족)은 빠진다');
  assert.match(text(R.tallyLine(d)), /조건 충족 1 \/ 4 · 판정 갈림 1 · 대기 2/, '상단 집계와 같은 기준');
});
