// A2 완료 조건 2~5: 메인에는 필요한 것만 불릿으로, 원문은 title과 펼치기 안에. 접힌 칸의 건수와 열림 유지, 상세 패널.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../ui/render.js';
import * as V from '../src/view.js';
import { rewind, richRounds, richTask, runScenario, withoutBrief } from './v2-fixture.js';

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const rich = await runScenario(richRounds(), richTask);
const CHANGES = { files: [{ path: 'src/auth/lockout.js', status: 'A', add: 17, del: 0 }, { path: 'test/lockout.test.js', status: 'A', add: 5, del: 0 }], add: 22, del: 0, tree: 't' };
const detail = (st) => V.taskDetail(st, { changes: CHANGES });
const live = detail(rewind(rich.st, { running: ['rev1'], drop: ['med'] }));
/** n회차까지만 남긴 상태 (그 뒤 회차·호출을 지운다) */
const upTo = (st, n) => ({ ...structuredClone(st), rounds: st.rounds.filter((r) => r.n <= n).map((r) => structuredClone(r)), calls: st.calls.filter((c) => c.round <= n).map((c) => structuredClone(c)) });
/** 2회차 중재 전: 검증2의 R2-2-1(C3 · 차단) 하나 */
const pend2 = detail(rewind(upTo(rich.st, 2), { drop: ['med'] }));
const ready = detail(rich.st);
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/\s+/g, ' ').trim();

/** 화면에 보이는 글: 닫힌 <details>는 자기 <summary>만 남긴다 (title 속성은 빠진다) */
function visible(html) {
  const stack = []; // { closed, inSummary }
  let out = '';
  for (const part of html.split(/(<[^>]+>)/)) {
    if (/^<details\b/.test(part)) stack.push({ closed: !/\sopen[\s>]/.test(part), inSummary: false });
    else if (part === '</details>') stack.pop();
    else if (/^<summary\b/.test(part)) stack.at(-1).inSummary = true;
    else if (part === '</summary>') stack.at(-1).inSummary = false;
    else if (!part.startsWith('<') && stack.every((s) => !s.closed || s.inSummary)) out += ` ${part}`;
  }
  return text(out);
}

test('2: more — 요약을 보이고, 원문은 summary의 title과 펼친 칸에. 같으면 글자만', () => {
  const full = '첫 줄 <b>\n둘째 줄 "인용"';
  const h = R.more({ brief: '요약', full }, 'k:1');
  assert.match(h, /^<details class="more" data-key="k:1"><summary title="첫 줄 &lt;b&gt;\n둘째 줄 &quot;인용&quot;">요약<\/summary><div class="full">첫 줄 &lt;b&gt;\n둘째 줄 &quot;인용&quot;<\/div><\/details>$/);
  assert.equal(visible(h), '요약');
  assert.match(R.more({ brief: '요약', full }, 'k:1', new Set(['k:1'])), /<details class="more" data-key="k:1" open>/);
  assert.equal(R.more({ brief: '같은 글', full: '같은 글' }, 'k'), '<span>같은 글</span>');
  assert.equal(R.more({ brief: '원문 없음', full: '' }, 'k'), '<span>원문 없음</span>');
  // 긴 요약은 화면에서 자르고, 잘린 요약도 title과 펼치기에서 전체를 본다
  const long = `${'가'.repeat(150)}끝`;
  const l = R.more({ brief: long, full: '원문' }, 'k');
  assert.ok(visible(l).length < 110 && visible(l).endsWith('…'));
  assert.equal(l.split(long).length - 1, 2, 'title과 본문');
  assert.match(l, /원문<\/div>/);
});

test('3·L3 C1·L7 C1·C2: 머리와 지금 칸 — 메타 한 줄(상태·회차는 단계 띠에), 칸 머리는 역할·경과·모델, 활동 줄, 약한 중단 버튼, 다음 단계 문장 없음', () => {
  const h = text(R.header(live));
  assert.match(h, new RegExp(`^로그인 5회 실패 시 계정 잠금 ${live.id} · 경과 \\S+ · \\$\\d+\\.\\d\\d \\(\\+미상 \\d건\\)$`));
  assert.match(text(R.stageStrip(live)), /3회차 · 마지막 .*검증 중 \d+:\d\d 중재$/);
  const n = R.nowBox(live);
  assert.match(visible(n), /^검증1 중 \d+:\d\d Opus 5\.5 중단 첫 활동 기다리는 중 전체 로그 ▸$/);
  assert.doesNotMatch(visible(n), /지금 기다리는 것|C1·C2·C3|다음 단계|조건 충족/);
  assert.match(n, /class="quiet" data-act="action" data-op="abort"/);
  // 활동이 있으면 메모 한 줄과 어두운 칸의 활동 줄, 아래 줄에 마지막 활동 n초 전과 수
  const d = structuredClone(live);
  d.headline.live[0].calls[0].activity = {
    started: true,
    idleMs: 4200,
    lastAt: 'x',
    steps: [],
    memo: { t: null, text: '잠금 판정부터 본다' },
    feed: [{ t: null, kind: 'read', target: 'src/auth/lockout.js' }, { t: null, kind: 'run', target: 'npm test', state: 'run' }],
    counts: { read: 1, search: 0, edit: 0, run: 1 },
  };
  const a = R.nowBox(d);
  assert.match(visible(a), /^검증1 중 \d+:\d\d Opus 5\.5 중단 “잠금 판정부터 본다” 읽기 src\/auth\/lockout\.js 실행 npm test 4초 전에 마지막 활동 읽기 1 · 검색 0 · 수정 0 · 실행 1 전체 로그 ▸$/);
  assert.match(a, /<div class="ln k-run cur">/, '실행 중 명령');
});

test('3·5: 메인에 기본으로 보이는 것 — 직전 회차 열·조건 밖 목록 본문·해결된 지적·원문·작업 정보가 없다', () => {
  const page = R.dashboard(live, { open: new Set() });
  const v = visible(page);
  for (const hidden of [
    /직전 회차|회차 끝/, // 직전 회차 열
    /잠금 한도와 시간이 상수로만/, // 조건 밖 목록 본문
    /로그인에 성공해도 실패 횟수를 되돌리지 않는다/, // 지난 회차 지적(R2-1-1)
    /누르면|통과로 충족/, // 긴 설명 문장
    /locked\(\)는 15분이 되면/, // 지적 원문
    /비교를 now - old\.at/, // 수정 지시 원문
    /목적:|계정을 15분 동안 잠그고/, // 목적은 작업 정보로
    /풀려던 것/, // 회차 펼침 안
    /증거 \d\/\d|판정 중 충족/, // 역할별 판정·증거는 조건 줄 펼침 안
  ]) assert.doesNotMatch(v, hidden);
  // 보이는 것 (L7 C4: 진행 중에는 조건 표·남은 것 대신 오른쪽 열의 조건 요약, 지적·회차는 한 줄씩)
  assert.doesNotMatch(v, /남은 것|판정 대기|조건 밖으로 남는 것/);
  assert.match(v, /지적 4건 · 기록만 1 · 해결 3 지난 회차 · 1회차 \S+ · 2회차 \S+ /);
  assert.match(visible(R.aside(live)), /C3 마지막 실패에서 15분이 지나면 [^·]* 고치는 중 C4/);
  const vo = visible(R.dashboard(live, { open: new Set(['run:findings']) }));
  assert.match(vo, /지적 3회차 3회차 지적 없음 — 검증1 판정 중/);
  assert.match(vo, /지적 전체 4건/);
  // 지적 원문은 title과 펼치기 안에
  const p2 = R.dashboard(pend2, { open: new Set(['run:findings']) });
  const f = pend2.findings.find((x) => x.id === 'R2-2-1');
  assert.match(visible(p2), /차단 정확히 15분이 된 순간의 실패는 1회부터 세지 않는다 검증2 · 1번 · C3 · src\/auth\/lockout\.js:12/);
  assert.ok(p2.includes(`title="${R.esc(f.text)}"`));
  assert.ok(p2.includes(`<div class="full">${R.esc(f.text)}</div>`));
});

test('3: 완료 조건 — 조건마다 한 줄(호버 원문), 펼치면 조건 원문과 brief 타임라인·연결 파일', () => {
  const html = R.conditionTable(live);
  const rows = html.split('<details class="cond"').slice(1);
  assert.equal(rows.length, 4);
  const c1 = richTask.conditions[0].text;
  assert.ok(rows[0].includes(`<div class="title" title="${R.esc(c1)}">${R.esc(c1)}</div>`));
  const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
  assert.match(css, /\.row \.title\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/, '한 줄로 자름');
  // 펼친 줄: 과정은 요약 불릿, 원문은 각 불릿의 펼치기
  const o = R.conditionTable(live, { open: new Set(['cond:C3']) });
  const v = visible(o);
  assert.match(v, /1회차 · 호출 #\d 검증1: 미충족 — 풀린 뒤에도 이전 실패 횟수를 이어서 센다/);
  assert.doesNotMatch(v, /곧바로 다시 잠긴다/);
  assert.match(o, /<summary title="검증1: 미충족 — src\/auth\/lockout\.js:12 [^"]*곧바로 다시 잠긴다\.">/);
  assert.match(v, /src\/auth\/lockout\.js/);
  // 과정의 불릿마다 다른 키 (열림 유지)
  const keys = [...o.matchAll(/data-key="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(keys).size, keys.length);
  const k = keys.find((x) => x.startsWith('story:C3:'));
  assert.match(visible(R.conditionTable(live, { open: new Set(['cond:C3', ...keys.filter((x) => x.startsWith('story:C3:'))]) })), /곧바로 다시 잠긴다/, k);
});

test('3·L3 C4: 남은 것 — 한 수정 항목은 한 줄, 재확인으로 풀린 것은 빼고, 끝난 작업은 없음', () => {
  // 검증2가 3회차 판정 중: 검증2가 낸 R2-2-1(C3)·R2-2-2(C1)는 확인 대기, C4는 이번 회차 검사로 풀림
  const st = structuredClone(rewind(rich.st, { running: ['rev2'], drop: ['med'] }));
  const med2 = st.calls.find((c) => c.round === 2 && c.role === 'med');
  const rev2 = st.calls.find((c) => c.round === 2 && c.role === 'rev2');
  rev2.result.findings.push({ ...rev2.result.findings[0], id: 'R2-2-2', condition: 'C1' }, { ...rev2.result.findings[0], id: 'R2-2-3', condition: 'C4', brief: '검사에서 이미 풀린 지적' });
  med2.result.decisions.push({ ...med2.result.decisions[0], finding: 'R2-2-2' }, { ...med2.result.decisions[0], finding: 'R2-2-3' });
  med2.result.fixes[0].findings.push('R2-2-2');
  med2.result.fixes.push({ id: 'F2', findings: ['R2-2-3'], condition: 'C4', brief: '검사 고치기', instruction: 'x' });
  // 3회차 검증1의 재확인: F1은 확인 못 함, F2는 고쳐짐
  st.calls.find((c) => c.round === 3 && c.role === 'rev1').result.rechecks = [{ fix: 'F1', status: 'unknown', evidence: '' }, { fix: 'F2', status: 'fixed', evidence: '검사 통과' }];
  const v = visible(R.remainingLists(detail(st)));
  assert.equal(v.split('만료 비교를 잠금 판정과 같게 맞춘다').length - 1, 1);
  assert.match(v, /만료 비교를 잠금 판정과 같게 맞춘다 검증2 · 1번 ?, 검증2 · 2번 · C3·C1 · 확인 대기/);
  assert.doesNotMatch(v, /검사 고치기/, 'F2는 검증1 재확인으로 해결 확인');
  // 낸 검증(검증2)이 다시 충족이라 하면 다른 검증이 판정 중이어도 남은 것이 아니다
  assert.doesNotMatch(visible(R.remainingLists(live)), /만료 비교를/);
  assert.match(visible(R.remainingLists(ready)), /없음/);
  // 기록으로 처리된 지적은 남은 것에 없다(펼침도 없음) — 지적 전체 목록에 남는다
  assert.doesNotMatch(R.remainingLists(live, { open: new Set(['outside']) }), /잠금 한도와 시간이 상수로만|조건 밖/);
  assert.match(text(R.findingList(live)), /잠금 한도와 시간이 상수로만.*기록만/);
});

test('3·L3 C3: 지적 — 마지막 회차 것을 먼저(앞에 차단/비차단, 읽을 수 있는 출처), 지난 회차 것은 접힌 전체 표', () => {
  const v = visible(R.findingList(pend2));
  assert.match(v, /^지적 2회차 · 중재 전 차단 정확히 15분이 된 순간의 실패는 1회부터 세지 않는다 검증2 · 1번 · C3 · src\/auth\/lockout\.js:12 지적 전체 4건/);
  assert.equal(v.split('중재 전').length - 1, 1, "'중재 전'은 제목에 한 번");
  assert.doesNotMatch(v, /R2-2-1|로그인에 성공해도/, '원래 id와 지난 회차 지적은 기본 화면에 없다');
  const all = visible(R.findingList(pend2, { open: new Set(['findings']) }));
  assert.match(all, /1회차 검증2 · 1번 차단 로그인에 성공해도 실패 횟수를 되돌리지 않는다 C2/);
  assert.match(all, /1회차 검증1 · 2번 차단 잠금이 풀린 뒤 첫 실패에 바로 다시 잠긴다 C3 src\/auth\/lockout\.js:12 수정 \(a\) 해결 확인/, '같은 조건이 2회차에 다른 이유로 미충족이어도 낸 검증의 재확인으로 해결');
  assert.match(all, /2회차 검증2 · 1번 차단 정확히 15분/, '회차가 섞이면 출처에 회차도');
  // 원래 id는 상세 패널에
  assert.match(R.findingPanel(pend2, 'R2-2-1'), /지적 R2-2-1/);
  // 지적이 하나도 없으면 접힌 칸도 없다
  const none = R.findingList({ ...live, findings: [] });
  assert.match(text(none), /지적 없음/);
  assert.doesNotMatch(none, /<details/);
});

test('수정 1차 #2: 지적 전체 표 — 해결된 지적도 요약 호버·제자리 펼치기, 상세 패널은 출처 링크로', () => {
  const f = live.findings.find((x) => x.id === 'R2-1-1');
  assert.equal(f.now, 'resolved');
  const row = (open) => R.findingList(live, { open }).split('<tr').find((x) => x.includes('data-id="R2-1-1"'));
  const closed = row(new Set(['findings']));
  // 요약은 원문을 title로 가진 summary이고(키보드로 열림), 그 안이나 바깥에 클릭을 가로채는 data-act가 없다
  assert.ok(closed.includes(`<details class="more" data-key="findings:R2-1-1"><summary title="${R.esc(f.say.full)}">${R.esc(f.say.brief)}</summary>`));
  assert.doesNotMatch(closed.slice(0, closed.indexOf('>')), /data-act/, '행 전체가 상세 패널을 열지 않음');
  assert.deepEqual(closed.match(/<[^>]*data-act[^>]*>[^<]*/g), ['<a href="#" data-act="finding" data-id="R2-1-1">1회차 검증2 · 1번']);
  assert.ok(!visible(closed).includes(f.text));
  // 펼침은 열림 집합대로 다시 그려진다
  const opened = row(new Set(['findings', 'findings:R2-1-1']));
  assert.match(opened, /data-key="findings:R2-1-1" open>/);
  assert.ok(visible(opened).includes(text(R.esc(f.say.full))));
  // 마지막 회차 지적은 위 불릿과 표에 함께 나오지만 따로 펼쳐진다
  const both = R.findingList(pend2, { open: new Set(['findings', 'finding:R2-2-1']) });
  assert.match(both, /data-key="finding:R2-2-1" open>/);
  assert.match(both, /data-key="findings:R2-2-1">/);
});

test('3: 회차 — 한 줄 요약, 펼치면 풀려던 것(brief)·단계·결과', () => {
  const html = R.roundList(live);
  const v = visible(html);
  assert.match(v, /1회차 · \S+ · 구현 → 검사 통과 → 검증 2 → 중재: 수정 2건 · \$0\.02/);
  assert.match(v, /2회차 · \S+ · 수정 → 검사 통과 → 검증 2 → 중재: 수정 1건/);
  assert.match(v, /3회차 · 진행 중 · 수정 → 검사 통과 → 검증1 진행 중, 검증2 완료 · /);
  const o = R.roundList(live, { open: new Set(['round:2']) });
  const ov = visible(o);
  assert.match(ov, /풀려던 것 F1 → C2 로그인 성공 때 실패 기록을 지운다 F2 → C3 만료된 기록을 지우고 1회부터 다시 센다/);
  assert.match(ov, /한 일 성공 때 초기화와 만료 뒤 다시 세기를 더했다/);
  assert.match(ov, /새 지적 1 \(차단 1\) · 수정 1건/);
  assert.doesNotMatch(ov, /4번 실패 → 성공/, '수정 지시 원문은 한 번 더 펼쳐야');
  for (const c of live.calls) assert.match(html, new RegExp(`data-act="call" data-n="${c.n}"`));
  assert.match(visible(R.roundList(ready)), /3회차 .*중재: 수정 0건 · \$\S+( \(\+미상 2건\))? · 통합 준비됨/);
});

test('3: 오른쪽 칸 — 변경 파일만 보이고 나머지는 "작업 정보" 접힌 칸', () => {
  const v = visible(R.aside(ready).replace(/<\/span><span class="base">/g, '')); // 경로의 폴더·파일 이름 칸은 붙여 읽는다
  assert.match(v, /^변경 파일 2 · \+22 −0 src\/auth\/lockout\.js .*전체 diff 보기 작업 정보$/);
  // L7 C4: 진행 중에는 조건 요약 아래에 바뀐 파일, 작업 정보는 그대로 접힌 칸
  assert.match(visible(R.aside(live).replace(/<\/span><span class="base">/g, '')), /바뀐 파일 2개 \+22 −0 src\/auth\/lockout\.js .*전체 diff 보기 작업 정보$/);
  const o = visible(R.aside(live, { open: new Set(['info']) }));
  for (const re of [/목적 로그인을 5회/, /비범위 관리자 잠금 해제 화면/, /구현 claude · claude-opus-5-5 · high/, /비용 .*\/ \$5/, /격리 사본/, /기준 [0-9a-f]{7}/]) assert.match(o, re);
});

test('3: 열림 상태 — 모든 접힌 칸에 겹치지 않는 키가 있고 open 집합대로 다시 그린다', () => {
  const page = R.dashboard(live, { open: new Set() }) + R.aside(live);
  const all = page.match(/<details\b[^>]*>/g);
  const keys = all.map((t) => /data-key="([^"]+)"/.exec(t)?.[1]);
  assert.ok(keys.every(Boolean), '키 없는 접힌 칸이 없음');
  assert.equal(new Set(keys).size, keys.length, '키가 겹치지 않음');
  assert.ok(all.every((t) => !/ open/.test(t)));
  const open = new Set(keys);
  const again = R.dashboard(live, { open }) + R.aside(live, { open });
  assert.ok(again.match(/<details\b[^>]*>/g).every((t) => / open>/.test(t)));
  const app = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
  assert.match(app, /R\.aside\(S\.detail, \{ open: S\.open(, edits: S\.limitEdits)? \}\)/);
});

const call = (st, role, round) => {
  const c = st.calls.find((x) => x.role === role && x.round === round);
  return { call: V.callSummary(st, c), prompt: '보낸 지시 본문', result: c.result, raw: null, lines: [{ t: null, kind: 'message', text: '출력 한 줄' }] };
};

test('4: 호출 패널 — 위에 요약 불릿, 지시·반환 JSON·출력은 접힌 칸', () => {
  const impl = R.callPanel(call(rich.st, 'impl', 1));
  const v = visible(impl);
  assert.match(v, /완료 · claude-opus-5-5 · high · \S+ · \$0\.01 · 입력 20 \/ 출력 7/);
  assert.match(v, /실패 횟수 기록과 잠금 판정을 더하고 시험을 썼다/);
  assert.match(v, /바뀐 파일 2 src\/auth\/lockout\.js test\/lockout\.test\.js/);
  assert.match(v, /시험 2 C1 6번째 시도는 423/);
  assert.doesNotMatch(v, /저장소는 메모리 Map|보낸 지시 본문|출력 한 줄|changedFiles/);
  for (const s of ['보낸 지시', '구조화 반환 원문(JSON)', '출력']) assert.ok(v.includes(s), s);
  const n = call(rich.st, 'impl', 1).call.n;
  assert.match(visible(R.callPanel(call(rich.st, 'impl', 1), { open: new Set([`call:${n}:json`]) })), /"changedFiles"/);

  const rev = visible(R.callPanel(call(rich.st, 'rev1', 1)));
  assert.match(rev, /C3 미충족 풀린 뒤에도 이전 실패 횟수를 이어서 센다/);
  assert.match(rev, /R1-1-2 C3 차단 잠금이 풀린 뒤 첫 실패에 바로 다시 잠긴다/);
  const med = visible(R.callPanel(call(rich.st, 'med', 1)));
  assert.match(med, /횟수 초기화 두 건을 고치고/);
  assert.match(med, /R2-1-1 수정 \(a\) 성공하면 0으로 되돌린다는 조건을 어긴다/);
  assert.match(med, /F1 C2 로그인 성공 때 실패 기록을 지운다/);
  const chk = visible(R.callPanel(call(rich.st, 'check', 1)));
  assert.match(chk, /검사 통과 \(exit 0\)/);
});

test('4: 호출 패널 — 진행 중이면 출력을 펼친 채, 실패는 오류 요약과 원문', () => {
  const st = rewind(rich.st, { running: ['rev1'], drop: ['med'] });
  const run = R.callPanel({ ...call(st, 'rev1', 3), result: null });
  assert.match(visible(run), /출력 이어 받는 중 출력 한 줄/);
  assert.doesNotMatch(visible(run), /보낸 지시 본문/);
  const c = { ...rich.st.calls[0], status: 'failed', result: null, error: `claude 비정상 종료 (exit 1): ${'x'.repeat(300)}끝` };
  const bad = R.callPanel({ call: V.callSummary(rich.st, c), prompt: 'p', result: null, raw: 'not json', lines: [] });
  assert.match(visible(bad), /실패 · claude-opus-5-5/);
  assert.doesNotMatch(visible(bad), /끝/);
  assert.match(bad, /<div class="full">claude 비정상 종료 \(exit 1\): x+끝<\/div>/);
  assert.match(visible(bad), /반환 원문 \(해석 실패\)/);
});

test('4: 지적 패널 — 제목은 brief, 내용·이유·재현 원문은 펼치기', () => {
  const p = R.findingPanel(live, 'R2-2-1');
  assert.match(p, /<h2>정확히 15분이 된 순간의 실패는 1회부터 세지 않는다<\/h2>/);
  const v = visible(p);
  assert.doesNotMatch(v, /locked\(\)는 15분이 되면|재현 절차가 맞다|now=WINDOW/);
  assert.match(v, /내용·이유·재현 원문/);
  assert.match(v, /수정 \(a\) — 잠금 판정과 세기가 경계에서 다르게 동작한다/);
  assert.match(v, /F1 만료 비교를 잠금 판정과 같게 맞춘다/);
  const o = visible(R.findingPanel(live, 'R2-2-1', { open: new Set(['finding:R2-2-1:raw']) }));
  assert.match(o, /내용 locked\(\)는 15분이 되면 .*이유 .*재현 .*now=WINDOW/);
});

test('5: 예전 반환(brief 없음)도 같은 화면 — 원문 첫 줄이 불릿', () => {
  const old = detail(withoutBrief(rewind(upTo(rich.st, 2), { drop: ['med'] })));
  const v = visible(R.dashboard(old, { open: new Set(['run:findings']) }));
  assert.match(v, /locked\(\)는 15분이 되면 풀렸다고 보지만 fail\(\)은 15분까지 이전 기록을 이어서 센다\. 경계 … 검증2 · 1번 · C3/);
  assert.doesNotMatch(v, /경계 시각의 실패 한 번으로/);
  assert.doesNotMatch(v, /undefined|null/);
});
