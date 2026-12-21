// L7 완료 조건 1~6: 진행 중(RUNNING) 화면 — 단계 띠, 호출마다 지금 칸(활동 줄·메모·실패 결과), 셸 호출 칸, 오른쪽 열의 조건 요약.
// 끝난 상태 화면은 그대로. 화면 렌더 함수(ui/render.js)의 HTML 문자열로 확인한다(DOM 없이).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as R from '../ui/render.js';
import * as V from '../src/view.js';
import { rewind, richRounds, richTask, runScenario } from './v2-fixture.js';

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const css = fs.readFileSync(path.join(UI, 'style.css'), 'utf8');
const app = fs.readFileSync(path.join(UI, 'app.js'), 'utf8');
const rich = await runScenario(richRounds(), richTask);
const CHANGES = { files: [{ path: 'src/auth/lockout.js', status: 'A', add: 17, del: 0 }, { path: 'test/lockout.test.js', status: 'A', add: 5, del: 0 }], add: 22, del: 0, tree: 't' };
const detail = (st, now) => V.taskDetail(st, { changes: CHANGES, ...(now ? { now } : {}) });
const upTo = (st, n) => ({ ...structuredClone(st), rounds: st.rounds.filter((r) => r.n <= n).map((r) => structuredClone(r)), calls: st.calls.filter((c) => c.round <= n).map((c) => structuredClone(c)) });
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
/** 화면에 보이는 글: 닫힌 <details>는 자기 <summary>만 */
function visible(html) {
  const stack = [];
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

// 3회차(마지막): 수정 중 / 검증1만 판정 중 / 검증 둘 다 판정 중 / 검사 중. 1회차 구현 중
const fixing = detail(rewind(rich.st, { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }));
const rev1 = detail(rewind(rich.st, { running: ['rev1'], drop: ['med'] }));
const both = detail(rewind(rich.st, { running: ['rev1', 'rev2'], drop: ['med'] }));
const checking = detail(rewind(rich.st, { running: ['check'], drop: ['rev1', 'rev2', 'med'] }));
const impl1 = detail(rewind(upTo(rich.st, 1), { running: ['work'], drop: ['check', 'rev1', 'rev2', 'med'] }));
const ready = detail(rich.st);
const chips = (html) => [...html.matchAll(/<span class="chip ([^"]+)">([\s\S]*?)<\/span>(?=<span class="chip|<\/span>)/g)].map((m) => [m[1], text(m[2])]);

test('L7 C1: 단계 띠 — 끝난 회차는 단계 칩(차단이 남은 결과는 적갈색), 이번 회차는 끝난·지금(파란 칩, 경과 1초마다)·남은(점선) 단계, 마지막 회차 표시', () => {
  const s = R.stageStrip(fixing);
  assert.match(s, /^<div class="strip" aria-label="진행 단계">/);
  assert.match(text(s), /^1회차 구현 \S+ 검사 통과 검증 수정 2건 2회차 수정 \S+ 검사 통과 검증 수정 1건 3회차 · 마지막 수정 중 \d+:\d\d 검사 검증 중재$/);
  const cs = chips(s);
  assert.deepEqual(cs.filter(([c]) => c === 'done bad').map(([, t]) => t), ['수정 2건', '수정 1건'], '수정이 남은 중재 결과는 적갈색');
  assert.deepEqual(cs.filter(([c]) => c === 'todo').map(([, t]) => t), ['검사', '검증', '중재'], '남은 단계는 점선');
  assert.deepEqual(cs.filter(([c]) => c === 'live').map(([, t]) => t.replace(/\d+:\d\d/, 'm:ss')), ['수정 중 m:ss']);
  assert.match(s, /<span class="chip live">수정 중 <span class="el" data-f="c" data-ms="\d+">\d+:\d\d<\/span><\/span>/, '지금 칩의 경과는 app.js가 1초마다 다시 쓴다');
  assert.match(css, /\.chip\.live\s*\{[^}]*background:\s*var\(--run\)/, '파란 칩');
  assert.doesNotMatch(s, /class="[^"]*\bnow\b/, '상태 상자(.now) 모양을 물려받지 않는다');
  assert.equal((s.match(/class="sep"/g) || []).length, 2, '회차 사이 구분');
  // 검증1만 남았으면 이번 회차는 '검증 중' 하나와 남은 중재
  assert.match(text(R.stageStrip(rev1)), /3회차 · 마지막 수정 \S+ 검사 통과 검증 중 \d+:\d\d 중재$/);
  // 1회차 구현 중: 마지막이 아니면 회차만
  assert.match(text(R.stageStrip(impl1)), /^1회차 구현 중 \d+:\d\d 검사 검증 중재$/);
  // 끝난 상태에는 단계 띠가 없다
  assert.equal(R.stageStrip(ready), '');
  // 1366 폭에서 줄바꿈되어도 칩은 잘리지 않는다
  assert.match(css, /\.strip\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.strip \.rg\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.chip\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(app, /el\.dataset\.f === 'c' \? R\.mss : R\.since/, '시계 모양 경과도 1초마다');
  // 진행 중에는 상태 상자의 '다음 단계' 문장이 없다
  for (const d of [fixing, rev1, both, checking, impl1]) assert.doesNotMatch(R.dashboard(d, { open: new Set() }), /다음 단계/);
});

test('L7 C1·C5: 시간은 한국어 단위 — 칩은 분 단위(9분), 지난번 소요는 초까지(1분 17초), 경과는 4:12', () => {
  assert.equal(R.koDur(9 * 60_000 + 20_000), '9분');
  assert.equal(R.koDur(42_000), '42초');
  assert.equal(R.koDur(77_000, { exact: true }), '1분 17초');
  assert.equal(R.koDur(120_000, { exact: true }), '2분');
  assert.equal(R.koDur(65 * 60_000), '1시간 5분');
  assert.equal(R.mss(252_000), '4:12');
  assert.equal(R.mss(3_723_000), '1:02:03');
});

test('L7 C2: 지금 칸 — 머리(역할·경과·모델·effort·약한 중단), 이번 수정 대상 한 줄, 첫 활동 전이면 한 줄', () => {
  const n = R.nowBox(fixing);
  assert.equal((n.match(/<section class="callbox"/g) || []).length, 1);
  const f = fixing.rounds.find((r) => r.current).aimed.fixes[0];
  assert.match(visible(n), new RegExp(`^수정 중 \\d+:\\d\\d Opus 5\\.5 · high 중단 C3 ${f.brief} · 검증2가 찾은 문제 1건 첫 활동 기다리는 중 전체 로그 ▸$`));
  assert.match(n, /<div class="what"><b>C3<\/b> /);
  assert.match(n, /<button type="button" class="quiet" data-act="action" data-op="abort" data-n="\d+">중단<\/button>/);
  assert.match(css, /button\.quiet\s*\{[^}]*border:\s*0/, '약한 중단');
});

const FEED = {
  started: true,
  idleMs: 3200,
  lastAt: 'x',
  steps: [{ text: '생각 중', tone: 'none' }],
  memo: { t: '2026-12-21T13:43:46.000Z', text: 'Reproduced. Now narrow the boundary: drop `=`.' },
  feed: [
    { t: '2026-12-21T13:43:14.000Z', kind: 'search', target: '"include|-I" src/events.js' },
    { t: '2026-12-21T13:43:16.000Z', kind: 'read', target: 'src/events.js' },
    { t: '2026-12-21T13:43:22.000Z', kind: 'memo', target: 'Add the reproduction tests first.' },
    { t: '2026-12-21T13:43:27.000Z', kind: 'run', target: 'node --test test/l5.test.js | grep -E "^not ok"', state: 'fail', fail: "actual: 'x.h' expected: 'y.h'" },
    { t: '2026-12-21T13:44:05.000Z', kind: 'run', target: 'node --test test/l5.test.js', state: 'run' },
  ],
  counts: { read: 2, search: 2, edit: 2, run: 2 },
};

test('L7 C2: 활동 — 메모 한 줄(원문, 따옴표), 어두운 칸에 시각·종류·대상, 실패만 빨간 ✗ 한 줄, 아래 줄에 마지막 활동과 수, 전체 로그', () => {
  const d = structuredClone(fixing);
  d.headline.live[0].calls[0].activity = structuredClone(FEED);
  const n = R.nowBox(d);
  const clk = (iso) => R.clock(iso);
  assert.match(n, new RegExp(`<div class="say" title="[^"]*"><span class="t">${clk(FEED.memo.t)}</span>“Reproduced\\. Now narrow the boundary: drop \`=\`\\.”</div>`), '메모는 본문 크기 칸에 원문 그대로');
  const feed = n.match(/<div class="feed">([\s\S]*?)<\/div><div class="foot">/)[1];
  const rows = [...feed.matchAll(/<div class="(ln [^"]+|res bad)"[^>]*>([\s\S]*?)<\/div>/g)].map((m) => [m[1], text(m[2])]);
  assert.deepEqual(rows, [
    ['ln k-search', `${clk(FEED.feed[0].t)} 검색 "include|-I" src/events.js`],
    ['ln k-read', `${clk(FEED.feed[1].t)} 읽기 src/events.js`],
    ['ln k-memo', `${clk(FEED.feed[2].t)} 메모 Add the reproduction tests first.`],
    ['ln k-run', `${clk(FEED.feed[3].t)} 실행 node --test test/l5.test.js | grep -E "^not ok"`],
    ['res bad', "✗ actual: 'x.h' expected: 'y.h'"],
    ['ln k-run cur', `${clk(FEED.feed[4].t)} 실행 node --test test/l5.test.js`],
  ]);
  assert.ok(rows.length <= 6, '최대 6줄');
  assert.doesNotMatch(n, /생각 중/, '생각 중 줄은 싣지 않는다');
  assert.match(visible(n), /4초 전에 마지막 활동|3초 전에 마지막 활동/);
  assert.match(visible(n), /3초 전에 마지막 활동 읽기 2 · 검색 2 · 수정 2 · 실행 2 전체 로그 ▸$/);
  assert.match(n, /<a href="#" data-act="log">전체 로그 ▸<\/a>/);
  assert.match(app, /case 'log':[\s\S]*?details\[data-key="running"\][\s\S]*?rememberOpen\('running', true\)/, '전체 로그는 기존 지금 실행 중 펼침을 연다');
  assert.match(css, /\.feed\s*\{[^}]*background:\s*#1c1c1f[^}]*font:[^}]*var\(--mono\)/, '어두운 고정폭 칸');
  assert.match(css, /\.feed \.res\.bad\s*\{[^}]*color:/);
  // 메모가 없으면 메모 칸은 없다
  d.headline.live[0].calls[0].activity.memo = null;
  assert.doesNotMatch(R.nowBox(d), /class="say"/);
});

test('L7 C2: 검증1·2가 함께 돌면 칸 두 개 — 1600 폭은 좌우, 1366 폭은 위아래', () => {
  const n = R.nowBox(both);
  assert.match(n, /^<div class="calls two" aria-label="지금">/);
  const heads = [...n.matchAll(/<span class="who">([^<]+)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(heads, ['검증1 중', '검증2 중']);
  assert.equal((n.match(/data-op="abort"/g) || []).length, 2, '칸마다 중단');
  assert.match(css, /\.calls\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/, '기본은 위아래');
  assert.match(css, /@media \(min-width: 1500px\) \{ \.calls\.two \{ grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\); \} \}/, '넓으면 좌우');
});

test('L7 C3: 셸 호출(검사·린트) 칸 — 검사 중·경과, ▶ 명령과 지난 회차 소요, 출력 마지막 2줄(없으면 출력 기다리는 중)', () => {
  const n = R.nowBox(checking);
  const prev = rich.st.calls.filter((c) => c.role === 'check' && c.round === 2).at(-1);
  const ms = Date.parse(prev.endedAt) - Date.parse(prev.startedAt);
  assert.match(visible(n), new RegExp(`^검사 중 \\d+:\\d\\d 중단 ▶ ${richTask.check.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · 지난번 ${R.koDur(ms, { exact: true })} 출력 기다리는 중 전체 로그 ▸$`));
  assert.doesNotMatch(n, /Opus|첫 활동/, '셸 호출은 모델이 없다');
  assert.match(css, /\.callbox \.what\.cmd \.m\s*\{[^}]*text-overflow:\s*ellipsis/, '긴 명령은 한 줄 말줄임(지난번 소요는 남는다)');
  const d = structuredClone(checking);
  d.headline.live[0].calls[0].activity = { shell: true, started: true, idleMs: 2000, lastAt: 'x', steps: [{ text: 'ok 13 - 잠금', tone: 'none' }, { text: 'ok 14 - 해제', tone: 'none' }], feed: [], memo: null };
  const o = R.nowBox(d);
  assert.match(visible(o), /▶ .* ok 13 - 잠금 ok 14 - 해제 2초 전에 마지막 활동 전체 로그 ▸$/);
  // 1회차 검사는 지난번이 없다
  const first = detail(rewind(upTo(rich.st, 1), { running: ['check'], drop: ['rev1', 'rev2', 'med'] }));
  assert.doesNotMatch(R.nowBox(first), /지난번/);
});

test('L7 C4: 오른쪽 열(진행 중) — 직전 회차 기준 충족 수, 조건마다 한 줄(고치는 중·충족·미충족·판정 전), 하실 일 없음, 바뀐 파일', () => {
  const a = R.aside(fixing);
  assert.match(visible(a), /^완료 조건 3 \/ 4 충족 \(2회차 기준\) 3회차 검증이 끝나면 다시 판정합니다 C1 .* 충족 C2 .* 충족 C3 .* 고치는 중 C4 .* 충족 지금은 하실 일 없음 작업이 끝나면 결과를 가져올지 정하시면 됩니다\. 바뀐 파일 2개 \+22 −0 /);
  assert.match(a, /<span class="bignum">3<\/span>/);
  assert.match(a, /<span class="v run">고치는 중<\/span>/);
  assert.match(a, /<details class="cx" data-key="cname:C4"><summary class="tx" title="[^"]+">/, '짧은 조건 문장은 한 줄 말줄임, 전체는 호버, L9 F3: 누르면 펼침');
  assert.match(a, /<details class="cx" data-key="cname:C1"><summary class="tx two" title="[^"]+">/, 'L9 C2: 긴 문장은 두 줄 말줄임, 누르면 펼침');
  assert.match(css, /ul\.clist \.tx\s*\{[^}]*white-space:\s*nowrap[^}]*text-overflow:\s*ellipsis/);
  // 1회차 진행 중: 첫 판정 전
  const f = visible(R.aside(impl1));
  assert.match(f, /^완료 조건 0 \/ 4 · 첫 판정 전 1회차 검증이 끝나면 판정합니다 C1 .* 판정 전 C2 .* 판정 전 C3 .* 판정 전 C4 .* 판정 전 지금은 하실 일 없음/);
  // 2회차 기준 미충족이 남은 조건(고치지 않는 것)은 미충족
  const d = structuredClone(fixing);
  Object.assign(d.rounds.find((r) => r.current).aimed, { conditions: [], fixes: [] });
  d.conditions.find((c) => c.id === 'C3').rounds.find((x) => x.round === 2).status = 'unmet';
  assert.match(visible(R.aside(d)), /C3 .* 미충족 C4/);
  // 진행 중에는 오른쪽 열을 접지 않는다(파일이 없어도 조건 요약)
  const none = structuredClone(impl1);
  none.changes = { files: [], add: 0, del: 0 };
  assert.equal(R.layoutClass(none), '');
  assert.match(visible(R.aside(none)), /바뀐 파일 없음/);
});

test('L7 C4: 진행 중 본문 — 조건 표·남은 것 없음, 지적은 한 줄(고치는 중 n · 해결 n), 회차는 지난 회차 한 줄, 펼치면 지금 내용', () => {
  const page = R.dashboard(fixing, { open: new Set() });
  const v = visible(page);
  assert.doesNotMatch(page, /aria-label="완료 조건"|aria-label="남은 것"/);
  assert.match(v, /지적 4건 · 고치는 중 1 · 기록만 1 · 해결 2 /);
  assert.match(v, new RegExp(`지난 회차 · 1회차 ${R.koDur(fixing.rounds[0].ms)} · 2회차 ${R.koDur(fixing.rounds[1].ms)} `));
  assert.match(page, /<details class="fold" data-key="run:findings" data-run><summary>지적 4건 <span class="sub">· 고치는 중 1 · 기록만 1 · 해결 2<\/span><\/summary>/);
  const open = visible(R.dashboard(fixing, { open: new Set(['run:findings', 'run:rounds']) }));
  assert.match(open, /지적 전체 4건/, '펼치면 지적 목록');
  assert.match(open, /1회차 · \S+ · 구현 → 검사 통과 → 검증 2 → 중재: 수정 2건/, '펼치면 회차 목록');
  // 순서: 제목 · 단계 띠 · 지금 · 지적 · 지난 회차 · 지금 실행 중 · 기록
  const parts = R.dashboardParts(fixing, { open: new Set() });
  assert.deepEqual(parts.map((p) => /class="(head|strip|calls|callbox)"|data-key="(run:findings|run:rounds|running|history)"/.exec(p)?.slice(1).find(Boolean)), ['head', 'strip', 'calls', 'run:findings', 'run:rounds', 'running', 'history']);
  // 1회차: 지난 회차 없음, 지적 없음
  const v1 = visible(R.dashboard(impl1, { open: new Set() }));
  assert.match(v1, /지적 없음 지난 회차 · 없음/);
});

test('L7 C5: 진행 중 화면의 칩·머리·요약 줄에 내부 id(F1·R2-3-1)가 없다 — 펼친 상세에만', () => {
  for (const d of [fixing, rev1, both, checking, impl1]) {
    const d2 = structuredClone(d);
    for (const c of d2.headline.live.flatMap((l) => l.calls)) if (!c.activity.shell) c.activity = structuredClone(FEED);
    const shown = visible(R.dashboard(d2, { open: new Set() }) + R.aside(d2));
    assert.doesNotMatch(shown, /\bF\d+\b|\bR\d+-\d+-\d+\b/, shown);
  }
  // 펼치면 수정 항목 id가 회차 상세에 남는다
  assert.match(visible(R.dashboard(fixing, { open: new Set(['run:rounds', 'round:3']) })), /F1 → C3/);
});

test('L7 C6: 끝난 상태(READY·LIMIT·BLOCKED·ABORTED·DONE) 화면은 그대로 — 상태 상자·조건 표·남은 것·지적·회차, 갱신 간격 2초', () => {
  const ended = [
    ready,
    detail({ ...rich.st, status: 'LIMIT' }),
    detail({ ...rich.st, status: 'BLOCKED', blocked: { label: '형식 오류', reason: 'x', round: 3, role: 'med' } }),
    detail({ ...rich.st, status: 'ABORTED' }),
    detail({ ...rich.st, status: 'DONE', imported: { mode: 'branch', branch: 'logpose/T-0001' } }),
  ];
  for (const d of ended) {
    const o = { open: new Set() };
    assert.deepEqual(R.dashboardParts(d, o), [R.header(d), R.nowBox(d, o), R.conditionTable(d, o), R.remainingLists(d, o), R.findingList(d, o), R.roundList(d, o), R.runningFold(d, o), R.historyFold(d, o)], d.status);
    assert.match(R.nowBox(d), /^<section class="now /, '상태 상자');
    assert.doesNotMatch(R.dashboard(d, o) + R.aside(d), /class="strip"|class="callbox"|지금은 하실 일 없음|바뀐 파일/, d.status);
    assert.match(text(R.aside(d)), /^변경 파일 2 · \+22 −0 /);
    assert.match(text(R.header(d)), new RegExp(`${d.id} · ${d.statusText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} · 3/3회차 · 경과`));
  }
  assert.match(app, /S\.timer = setTimeout\(refresh, live \? 2000 : 10000\)/, '갱신 간격은 그대로');
});

// ───────────── L7 수정 1차 ─────────────
/** 단계 띠의 회차 묶음: [[회차 글자, [[칩 class, 칩 글자]…]]…] */
const groups = (s) =>
  s
    .split('<span class="rg">')
    .slice(1)
    .map((g) => [text(/<span class="r">([^<]*)<\/span>/.exec(g)[1]), chips(g.replace(/<span class="sep"><\/span>/g, ''))]);
const withLint = (d) => {
  const x = structuredClone(d);
  x.task.lint = 'npm run lint';
  return x;
};

test('L7 F1: 점선(남은 단계) 칩은 단계 띠의 이번 회차에만 — 린트를 건너뛴 지난 회차에는 없다', () => {
  // 린트가 설정된 작업에서 지난 회차(1·2)가 린트를 건너뜀, 3회차 수정 중
  const gs = groups(R.stageStrip(withLint(fixing)));
  assert.deepEqual(gs.map(([r]) => r), ['1회차', '2회차', '3회차 · 마지막']);
  for (const [r, cs] of gs.slice(0, 2)) assert.deepEqual(cs.filter(([c]) => c === 'todo'), [], `${r}: 끝난 회차는 실제 실행한 단계만`);
  assert.deepEqual(gs[2][1].filter(([c]) => c === 'todo').map(([, t]) => t), ['검사', '검증', '중재', '린트'], '이번 회차는 예정 단계');
  // 다음 회차가 아직 열리기 전(예정 행이 이번 회차): 지난 회차에는 점선이 없고, 예정 행에 모든 단계
  const d = withLint(fixing);
  d.rounds = [...d.rounds.filter((r) => r.round < 3).map((r) => ({ ...r, current: false, state: 'done' })), { round: 3, planned: true, last: true, current: false, state: 'planned', steps: [], pending: [] }];
  d.headline.live = [];
  const ps = groups(R.stageStrip(d));
  assert.deepEqual(ps.map(([r]) => r), ['1회차', '2회차', '3회차 · 마지막']);
  for (const [r, cs] of ps.slice(0, 2)) assert.deepEqual(cs.filter(([c]) => c === 'todo'), [], r);
  assert.deepEqual(ps[2][1], [['todo', '수정'], ['todo', '검사'], ['todo', '검증'], ['todo', '중재'], ['todo', '린트']]);
});

/** 3회차를 중재까지 끝내고 린트 단계만 바꾼 진행 중 상태. steps: 린트 단계 호출들, live: 진행 중 역할, lint: 회차 결과의 린트 */
function lintStage({ steps = [], live = null, lint = null }) {
  const d = withLint(fixing);
  const r = d.rounds.find((x) => x.current);
  const ok = (n, role, ms = 60_000) => ({ n, role, attempt: 1, status: 'ok', ms, usd: null, brief: '' });
  const base = r.steps[0].n;
  r.steps = [ok(base, 'fix'), { ...ok(base + 1, 'check'), brief: '통과' }, ok(base + 2, 'rev1'), ok(base + 3, 'rev2'), ok(base + 4, 'med')];
  r.result = { ...r.result, fixes: 0, lint };
  r.pending = [];
  let n = base + 5;
  for (const s of steps) r.steps.push({ ...ok(n++, s.role), ...s });
  d.calls = [...d.calls.filter((c) => c.round < 3), ...r.steps.map((s) => ({ n: s.n, round: 3, role: s.role, kind: 'shell', status: s.status }))];
  const lc = live && r.steps.find((s) => s.role === live);
  d.headline.live = lc ? [{ round: 3, calls: [{ n: lc.n, role: live, elapsedMs: 5000, activity: { shell: true, started: false, steps: [] } }] }] : [];
  return groups(R.stageStrip(d))[2][1].map(([c, t]) => [c, t.replace(/\d+:\d\d/, 'm:ss')]);
}

test('L7 F2: 린트 칩 — 시작 상태 린트와 결과 린트를 구분, 결과 린트가 새 위반 0건일 때만 린트 통과', () => {
  const head = [['done', '수정 1분'], ['done', '검사 통과'], ['done', '검증'], ['done', '중재']];
  // 시작 상태 린트 실행 중: 시작 상태를 보이고 결과 린트는 남은 단계
  assert.deepEqual(lintStage({ steps: [{ role: 'lintStart', status: 'running' }], live: 'lintStart' }), [...head, ['live', '시작 상태 린트 중 m:ss'], ['todo', '린트']]);
  // 시작 상태 린트만 끝남: 결과 린트는 아직 대기
  assert.deepEqual(lintStage({ steps: [{ role: 'lintStart' }] }), [...head, ['todo', '린트']]);
  // 결과 린트 실행 중
  assert.deepEqual(lintStage({ steps: [{ role: 'lintStart' }, { role: 'lint', status: 'running' }], live: 'lint' }), [...head, ['live', '린트 중 m:ss']]);
  // 결과 린트 통과(새 위반 0)
  assert.deepEqual(lintStage({ steps: [{ role: 'lintStart' }, { role: 'lint' }], lint: { new: 0, existing: 2 } }), [...head, ['done', '린트 통과']]);
  // 결과 린트 새 위반
  assert.deepEqual(lintStage({ steps: [{ role: 'lintStart' }, { role: 'lint' }], lint: { new: 3, existing: 2 } }), [...head, ['done bad', '린트 새 위반 3']]);
  // 결과 린트 호출 실패 · 시작 상태 린트 실패
  assert.deepEqual(lintStage({ steps: [{ role: 'lintStart' }, { role: 'lint', status: 'failed' }] }), [...head, ['done bad', '린트 실패']]);
  assert.deepEqual(lintStage({ steps: [{ role: 'lintStart', status: 'timeout' }] }), [...head, ['done bad', '시작 상태 린트 시간 초과']]);
  // 결과 린트가 끝났지만 판정(회차 결과)이 아직 없으면 통과로 보이지 않는다
  assert.ok(!lintStage({ steps: [{ role: 'lintStart' }, { role: 'lint' }], lint: null }).some(([, t]) => t === '린트 통과'));
});

test('L7 F3: 마지막 메모 — 원문을 이스케이프해 한 줄로(연속 공백·경로 보존), 너비는 화면에서 말줄임', () => {
  const d = structuredClone(fixing);
  d.headline.live[0].calls[0].activity = { ...structuredClone(FEED), memo: { t: null, text: 'Fixed  /Users/me/work/T-0007/src/a.js <b>\nnext   step' } };
  const n = R.nowBox(d);
  assert.match(n, /<div class="say" title="[^"]*">“Fixed {2}\/Users\/me\/work\/T-0007\/src\/a\.js &lt;b&gt; next {3}step”<\/div>/);
  assert.match(css, /\.callbox \.say\s*\{[^}]*white-space:\s*pre[;\s][^}]*text-overflow:\s*ellipsis/, '한 줄, 공백 보존, 넘치면 말줄임');
});

test('L7 F4: 지적을 통해 수정 항목에 연결된 조건도 고치는 중 — 직접 조건이 없어도', () => {
  const d = structuredClone(fixing);
  const cur = d.rounds.find((r) => r.current);
  cur.aimed.fixes = [{ ...cur.aimed.fixes[0], condition: null, findings: ['R2-2-1'] }];
  cur.aimed.conditions = [];
  assert.equal(d.findings.find((f) => f.id === 'R2-2-1').condition, 'C3');
  const a = R.aside(d);
  assert.match(a, /<span class="id">C3<\/span>(?:<span class="tx"[^>]*>[^<]*<\/span>|<details class="cx"[^>]*>(?:(?!<\/li>)[\s\S])*?<\/details>)<span class="v run">고치는 중<\/span>/);
  assert.equal((a.match(/고치는 중/g) || []).length, 1, '중복 없이');
  assert.match(visible(a), /^완료 조건 3 \/ 4 충족 \(2회차 기준\)/, '충족 수와 기준은 직전 완료 회차');
});

test('L7 F5: 수정 대상 한 줄에서 수정 항목 id·지적 id를 걷어낸다 — 조건 id와 설명은 남고, 펼친 상세는 원문', () => {
  const d = structuredClone(fixing);
  const f = d.rounds.find((r) => r.current).aimed.fixes[0];
  f.say = { brief: 'F1: 옵션 경로 수정 — R2-2-1·R1-1-2 지적대로 C3 <경로>를 상대 경로로 (F1, R2-2-1)', full: f.say.full };
  const w = R.fixTarget(d, 3);
  assert.match(w, /^<div class="what"><b>C3<\/b> 옵션 경로 수정 — 지적대로 C3 &lt;경로&gt;를 상대 경로로 <span class="sub">·<\/span>/);
  assert.doesNotMatch(text(w), /\bF\d+\b|\bR\d+-\d+-\d+\b|\(\s*\)/);
  d.rounds.find((r) => r.current).aimed.fixes[0].say.brief = 'F1: 옵션 경로 수정';
  assert.match(R.fixTarget(d, 3), /^<div class="what"><b>C3<\/b> 옵션 경로 수정 <span class="sub">·<\/span>/);
  // 펼친 상세(회차 목록)는 원문 그대로
  d.rounds.find((r) => r.current).aimed.fixes[0].say.brief = 'F1: 옵션 경로 수정 (R2-2-1)';
  assert.match(R.roundList(d, { open: new Set(['round:3']) }), /F1: 옵션 경로 수정 \(R2-2-1\)/);
});

test('L7 F6: 새 접기 카드 스타일은 진행 중 화면의 접힌 칸에만 — 끝난 상태의 지금 실행 중·기록은 시작 버전과 같다', () => {
  // 끝난 상태의 접힌 칸에는 진행 중 표시가 없고, 진행 중 화면의 접힌 칸에는 있다
  for (const d of [ready, detail({ ...rich.st, status: 'LIMIT' })]) {
    for (const o of [new Set(), new Set(['running', 'history'])]) {
      assert.doesNotMatch(R.runningFold(d, { open: o }) + R.historyFold(d, { open: o }), /data-run/);
    }
  }
  for (const o of [new Set(), new Set(['running', 'history', 'run:findings', 'run:rounds'])]) {
    const page = R.dashboardParts(fixing, { open: o });
    for (const key of ['run:findings', 'run:rounds', 'running', 'history']) assert.match(page.join(''), new RegExp(`<details class="fold" data-key="${key}" data-run(?: open)?>`), key);
  }
  // CSS: details.fold을 고르는 규칙은 시작 버전의 셋과, 진행 중 표시([data-run])로 한정한 것뿐
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^}]*\}/g)].map((m) => m[1].trim()).filter((s) => /details\.fold/.test(s));
  const original = ['details.fold > summary', 'details.fold > summary .sub', 'details.fold > *:not(summary)'];
  for (const sel of rules) for (const one of sel.split(',').map((s) => s.trim())) assert.ok(original.includes(one) || /details\.fold\[data-run\]/.test(one), one);
  assert.ok(rules.includes('details.fold[data-run]'), '진행 중 카드 모양');
  assert.match(css, /details\.fold\[data-run\]\s*\{[^}]*background:\s*var\(--panel\)[^}]*border-radius:\s*8px/);
});

// ───────────── L7 수정 2차 ─────────────
import { activity, activityTracker, eventLines } from '../src/events.js';

const WS7 = '/tmp/lp-work/T-0007';
const cl = (content, timestamp) => ({ type: 'assistant', ...(timestamp ? { timestamp } : {}), message: { content } });
const res = (id, is_error = false, text = '결과 원문 전체') => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: text }] } });
const readEv = (id, f, ts) => cl([{ type: 'tool_use', id, name: 'Read', input: { file_path: `${WS7}/${f}` } }], ts);
/** 수정 중 화면의 지금 칸에 활동을 넣는다 */
const withActivity = (a) => {
  const d = structuredClone(fixing);
  d.headline.live[0].calls[0].activity = { idleMs: 3000, ...a };
  return d;
};

test('L7 수정 2차 F1: 수정 대상 줄에서 id 뒤에 붙은 조사도 함께 걷어낸다 — 조건 id·경로·식별자·펼친 상세는 그대로', () => {
  assert.equal(R.dropIds('F1을 고쳐 C3 경로를 바꾼다'), '고쳐 C3 경로를 바꾼다');
  assert.equal(R.dropIds('F1과 R2-3-1의 경로 문제'), '경로 문제');
  assert.equal(R.dropIds('F1에서 찾은 src/F1.js 안 F12key 호출'), '찾은 src/F1.js 안 F12key 호출');
  assert.equal(R.dropIds('경로 수정 — R2-3-1의 지적대로, F1을: C3 옵션'), '경로 수정 — 지적대로, C3 옵션');
  assert.equal(R.dropIds('X9를 고친다', ['X9']), '고친다', '등록된 id 뒤 조사');
  assert.equal(R.dropIds('F1이동 F1을러'), 'F1이동 F1을러', '다른 낱말의 일부는 그대로');
  const d = structuredClone(fixing);
  const f = d.rounds.find((r) => r.current).aimed.fixes[0];
  const raw = 'F1을 고쳐 C3 src/F1.js와 F12key를 R2-3-1의 지적대로, F1과 맞춘다 (F1에서)';
  f.say = { brief: raw, full: f.say?.full };
  const w = R.fixTarget(d, 3);
  assert.match(w, /^<div class="what"><b>C3<\/b> 고쳐 C3 src\/F1\.js와 F12key를 지적대로, 맞춘다 <span class="sub">·<\/span>/);
  assert.doesNotMatch(text(w), /\bF\d+(?=[을과에의])|R\d+-\d+-\d+|\(\s*\)/);
  // 펼친 상세는 원문 그대로
  assert.ok(R.roundList(d, { open: new Set(['round:3']) }).includes(R.esc(raw)));
});

test('L7 수정 2차 F2: 코드 예시가 든 일반 진행 메시지도 최신 메모로 — 활동 시각 갱신, 구조화 반환·반환 JSON은 계속 숨김', () => {
  const say = '다음으로 이렇게 돌려 본다:\n```bash\nnpm test -- test/l7.test.js\n```\n결과를 보고 고친다';
  const shown = '다음으로 이렇게 돌려 본다:\n〔코드 1줄〕\n결과를 보고 고친다'; // L9 C4: 펜스 안은 짧은 표시로
  const msg = cl([{ type: 'text', text: say }], '2026-12-21T13:44:10.000Z');
  // 이전 메모 다음에 온 경우
  const a = activity([cl([{ type: 'text', text: '먼저 재현한다' }], '2026-12-21T13:44:00.000Z'), msg].flatMap((e) => eventLines(e, { root: WS7 })), { root: WS7 });
  assert.deepEqual(a.memo, { t: '2026-12-21T13:44:10.000Z', text: shown }, '최신 원문(펜스만 줄임)');
  assert.equal(a.lastAt, '2026-12-21T13:44:10.000Z', '활동 시각 갱신');
  assert.equal(a.feed.at(-1).kind, 'memo');
  // 같은 메시지가 첫 활동: 파서 → 활동 요약 → 지금 칸
  const first = activity(eventLines(msg, { root: WS7 }), { root: WS7 });
  assert.equal(first.started, true);
  assert.equal(first.lastAt, '2026-12-21T13:44:10.000Z');
  const n = R.nowBox(withActivity(first));
  assert.doesNotMatch(n, /첫 활동 기다리는 중/);
  assert.match(n, /<div class="say" title="[^"]*"><span class="t">[^<]+<\/span>“다음으로 이렇게 돌려 본다: 〔코드 1줄〕 결과를 보고 고친다”<\/div>/);
  // 실제 구조화 반환과 반환 JSON(펜스로 감싼 것 포함)은 여전히 숨긴다
  const verdict = JSON.stringify({ verdict: 'pass', findings: [] });
  const hidden = activity(
    [
      cl([{ type: 'text', text: '먼저 재현한다' }], '2026-12-21T13:44:00.000Z'),
      cl([{ type: 'text', text: verdict }], '2026-12-21T13:45:00.000Z'),
      cl([{ type: 'text', text: `\`\`\`json\n${verdict}\n\`\`\`` }], '2026-12-21T13:45:01.000Z'),
      cl([{ type: 'tool_use', id: 's1', name: 'StructuredOutput', input: JSON.parse(verdict) }], '2026-12-21T13:45:03.000Z'),
    ].flatMap((e) => eventLines(e)),
  );
  assert.equal(hidden.memo.text, '먼저 재현한다');
  assert.equal(hidden.lastAt, '2026-12-21T13:44:00.000Z');
  // (설명 글과 ```json 펜스가 섞인 메시지는 L9 C4부터 보인다 — test/l9.test.js)
  assert.doesNotMatch(JSON.stringify(hidden), /verdict/);
});

test('L7 수정 2차 F3: 늦게 온 명령 실패는 명령 줄을 지금 순서로 옮겨 ✗ 한 줄과 함께 — 6줄 안, 집계는 한 번', () => {
  const t = activityTracker({ root: WS7 });
  t.push(eventLines(cl([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: `cd ${WS7} && npm test` } }], '2026-12-21T13:40:00.000Z')), 'S');
  for (let i = 1; i <= 6; i++) t.push(eventLines(readEv(`r${i}`, `f${i}.js`, `2026-12-21T13:40:0${i}.000Z`)), 'S');
  t.push(eventLines({ ...res('b1', true, 'ok 1\nnot ok 2 - 잠금\n# fail 1'), timestamp: '2026-12-21T13:40:09.000Z' }), 'S');
  const v = t.view();
  assert.deepEqual(
    v.feed.map((x) => [x.kind, x.target, x.fail ?? null]),
    [
      ['read', 'f3.js', null],
      ['read', 'f4.js', null],
      ['read', 'f5.js', null],
      ['read', 'f6.js', null],
      ['run', 'cd . && npm test', '# fail 1'],
    ],
  );
  assert.equal(v.feed.at(-1).t, '2026-12-21T13:40:00.000Z', '시각은 명령을 시작한 시각');
  assert.deepEqual(v.counts, { read: 6, search: 0, edit: 0, run: 1 });
  assert.doesNotMatch(JSON.stringify(v.feed), /not ok 2|ok 1/, '실패 줄은 마지막 줄 하나');
  // 화면: 실패 줄까지 6줄, ✗ 줄은 명령 바로 아래
  const rows = [...R.nowBox(withActivity(v)).matchAll(/<div class="(ln [^"]+|res bad)"/g)].map((m) => m[1]);
  assert.deepEqual(rows, ['ln k-read', 'ln k-read', 'ln k-read', 'ln k-read', 'ln k-run', 'res bad']);
  // 목록 정리(오래된 줄 버림)로 빠진 진행 중 명령도 결과 id로 이어진다
  const u = activityTracker({ root: WS7 });
  u.push(eventLines(cl([{ type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'npm run lint' } }])), 'S');
  for (let i = 0; i < 80; i++) u.push(eventLines(readEv(`q${i}`, `g${i}.js`)), 'S');
  u.push(eventLines(res('b2', true, 'lint 오류 3')), 'S');
  const w = u.view();
  assert.deepEqual(w.feed.slice(-1).map((x) => [x.kind, x.target, x.state, x.fail]), [['run', 'npm run lint', 'fail', 'lint 오류 3']]);
  assert.equal(w.feed.length, 5);
  assert.equal(w.counts.run, 1, '명령 집계는 한 번');
  // 같은 결과를 다시 받아도 한 번
  u.push(eventLines(res('b2', true, 'lint 오류 3')), 'S');
  assert.equal(u.view().counts.run, 1);
  assert.equal(u.view().feed.filter((x) => x.kind === 'run').length, 1);
  // 성공한 결과는 원문 없이 제자리
  const s = activityTracker();
  s.push(eventLines(cl([{ type: 'tool_use', id: 'b3', name: 'Bash', input: { command: 'make' } }])), 'S');
  s.push(eventLines(readEv('r9', 'a.js')), 'S');
  s.push(eventLines(res('b3', false, 'a.js\nb.js')), 'S');
  assert.deepEqual(s.view().feed.map((x) => [x.kind, x.state ?? null, x.fail ?? null]), [['run', 'ok', null], ['read', null, null]]);
  assert.doesNotMatch(JSON.stringify(s.view().feed), /b\.js/);
});

test('L7 수정 2차 F4: 웹 검색어는 검색 줄에, 검색 횟수에 한 건', () => {
  const ev = cl([{ type: 'tool_use', id: 'w1', name: 'WebSearch', input: { query: 'Node docs' } }], '2026-12-21T13:41:00.000Z');
  const [l] = eventLines(ev);
  assert.equal(l.act.tool, 'WebSearch');
  assert.equal(l.act.query, 'Node docs');
  const a = activity(eventLines(ev));
  assert.deepEqual(a.feed.map((x) => [x.kind, x.target]), [['search', 'Node docs']]);
  assert.equal(a.counts.search, 1);
  const n = R.nowBox(withActivity(a));
  assert.match(n, /<div class="ln k-search"><span class="t">[^<]*<\/span><span class="k">검색<\/span><span class="x" title="Node docs">Node docs<\/span><\/div>/);
  assert.match(visible(n), /검색 1/);
});

test('L7 수정 2차 F5: 진행 중에는 보류 지적이 있어도 지금은 하실 일 없음 — 끝난 상태의 결정 안내는 그대로', () => {
  const d = structuredClone(fixing);
  const held = d.findings.find((f) => f.round < 3);
  held.now = 'held';
  held.nowLabel = '보류';
  const v = visible(R.aside(d));
  assert.match(v, /지금은 하실 일 없음 작업이 끝나면 결과를 가져올지 정하시면 됩니다\./);
  assert.doesNotMatch(v, /결정할 것/);
});
