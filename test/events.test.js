// V2 완료 조건 9: 원문 이벤트(claude stream-json·codex JSONL) → 사람이 읽는 줄, 로그 끝부분 읽기
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { activity, activityClock, activityTracker, eventLines, relPath, tailLog, toLines } from '../src/events.js';
import { tmpdir } from './helpers.js';

const kinds = (ls) => ls.map((l) => l.kind);

test('9: claude stream-json 이벤트 → 시작·메시지·도구 호출·도구 결과·끝 줄', () => {
  assert.deepEqual(eventLines({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', session_id: 's-1' }), [
    { t: null, kind: 'start', text: '시작 · claude-opus-5-5 · 세션 s-1' },
  ]);
  const a = eventLines({
    type: 'assistant',
    timestamp: '2026-12-15T05:30:02.000Z',
    message: {
      content: [
        { type: 'thinking', thinking: '먼저\n   파일을 본다' },
        { type: 'text', text: '변경을\n확인합니다' },
        { type: 'tool_use', name: 'Bash', input: { command: 'npm test -- test/a.test.js' } },
        { type: 'tool_use', name: 'Read', input: { file_path: 'src/login.ts' } },
        { type: 'tool_use', name: 'Grep', input: { pattern: 'resetFailures', path: 'src' } },
        { type: 'tool_use', name: 'Mystery', input: { a: 1 } },
      ],
    },
  });
  assert.deepEqual(kinds(a), ['thinking', 'message', 'tool', 'tool', 'tool', 'tool']);
  assert.equal(a[0].t, '2026-12-15T05:30:02.000Z');
  assert.equal(a[0].text, '(생각) 먼저 파일을 본다');
  assert.equal(a[1].text, '변경을 확인합니다');
  assert.equal(a[2].text, '› Bash $ npm test -- test/a.test.js');
  assert.equal(a[3].text, '› Read src/login.ts');
  assert.equal(a[4].text, '› Grep "resetFailures" src');
  assert.equal(a[5].text, '› Mystery {"a":1}');
  const u = eventLines({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'exit 1\n실패' }] }, { type: 'tool_result', content: 'ok' }] } });
  assert.deepEqual(u.map((l) => [l.kind, l.text]), [['tool-result', '← 오류 exit 1 실패'], ['tool-result', '← 결과 ok']]);
  const r = eventLines({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1234, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 } });
  assert.deepEqual(r, [{ t: null, kind: 'end', text: '끝 · success · $0.12 · 입력 15 / 출력 7' }]);
  // 긴 메시지는 잘라 요약
  const long = eventLines({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1000) }] } });
  assert.ok(long[0].text.length <= 300 && long[0].text.endsWith('…'));
  // 부분 이벤트는 건너뜀
  assert.deepEqual(eventLines({ type: 'stream_event', event: {} }), []);
});

test('9: codex JSONL 이벤트 → 시작·명령·파일 변경·메시지·토큰·오류 줄', () => {
  const ls = [
    { type: 'thread.started', thread_id: 'th-9' },
    { type: 'turn.started' },
    { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'bash -lc "npm test"', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'bash -lc "npm test"', exit_code: 0, aggregated_output: 'a\nok 12\n', status: 'completed' } },
    { type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'src/a.js', kind: 'update' }, { path: 'b.js', kind: 'add' }] } },
    { type: 'item.completed', item: { id: 'i3', type: 'reasoning', text: '**검토** 순서' } },
    { type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: '판정을 반환합니다' } },
    { type: 'item.completed', item: { id: 'i5', type: 'mcp_tool_call', server: 'docs', tool: 'search', status: 'completed' } },
    { type: 'item.completed', item: { id: 'i6', type: 'web_search', query: 'node test' } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } },
    { type: 'turn.failed', error: { message: '한도' } },
    { type: 'error', message: '연결 끊김' },
  ].flatMap(eventLines);
  assert.deepEqual(
    ls.map((l) => [l.kind, l.text]),
    [
      ['start', '시작 · 스레드 th-9'],
      ['tool', '› $ bash -lc "npm test"'],
      ['tool-result', '← exit 0 · ok 12'],
      ['tool', '✎ update src/a.js, add b.js'],
      ['thinking', '(생각) **검토** 순서'],
      ['message', '판정을 반환합니다'],
      ['tool', '› mcp docs.search'],
      ['tool', '› 검색 node test'],
      ['usage', '턴 끝 · 입력 100 / 출력 20'],
      ['error', '턴 실패: 한도'],
      ['error', '연결 끊김'],
    ],
  );
});

test('9: toLines — JSON 줄은 이벤트, 나머지(검사 출력·stderr)는 원문 줄, 빈 줄은 건너뜀', () => {
  const ls = toLines('> npm test\n\n{"type":"thread.started","thread_id":"x"}\n{not json\n  ✔ 통과 (3ms)\n');
  assert.deepEqual(ls.map((l) => [l.kind, l.text]), [['text', '> npm test'], ['start', '시작 · 스레드 x'], ['text', '{not json'], ['text', '  ✔ 통과 (3ms)']]);
});

test('9: tailLog — 로그 끝부분을 줄로, 앞이 잘리면 첫 반쪽 줄은 버림, 파일이 없으면 빈 줄', () => {
  const f = path.join(tmpdir(), 't.log');
  fs.writeFileSync(f, `${JSON.stringify({ type: 'thread.started', thread_id: '가나' })}\n끝 줄`);
  assert.deepEqual(tailLog(f).map((l) => l.text), ['시작 · 스레드 가나', '끝 줄']);
  const big = path.join(tmpdir(), 'tb.log');
  fs.writeFileSync(big, `${'x'.repeat(50)}\nyy\nzz`);
  assert.deepEqual(tailLog(big, 8).map((l) => l.text), ['yy', 'zz']);
  assert.deepEqual(tailLog(path.join(tmpdir(), 'none.log')), []);
});

// ───────────── L3 C9: 라이브 활동 ─────────────
const WS = '/tmp/lp-work/T-0009';
const claude = (content, timestamp) => ({ type: 'assistant', ...(timestamp ? { timestamp } : {}), message: { content } });
const result = (id, is_error = false, text = '결과 원문 전체') => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content: text }] } });
const cx = (type, item) => ({ type, item });

test('L3 C9: 도구 줄에 구조(act) — claude 도구 이름·경로·명령·id, 결과의 id·오류, codex 명령·종료 코드', () => {
  const [r] = eventLines(claude([{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${WS}/src/store.js` } }]));
  assert.deepEqual(r.act, { tool: 'Read', id: 't1', path: `${WS}/src/store.js`, command: undefined, pattern: undefined });
  assert.deepEqual(eventLines(result('t1', true))[0].act, { id: 't1', error: true, tail: '결과 원문 전체' });
  assert.deepEqual(eventLines(cx('item.started', { id: 'c1', type: 'command_execution', command: 'bash -lc "npm test"' }))[0].act, { tool: 'command', id: 'c1', command: 'bash -lc "npm test"' });
  assert.deepEqual(eventLines(cx('item.completed', { id: 'c1', type: 'command_execution', command: 'npm test', exit_code: 1, aggregated_output: 'x' }))[0].act, { tool: 'command', id: 'c1', command: 'npm test', exit: 1, error: true, tail: 'x' });
  // 반복 신호(thinking_tokens)는 생각 줄
  assert.deepEqual(eventLines({ type: 'system', subtype: 'thinking_tokens', tokens: 120 }).map((l) => l.kind), ['thinking']);
  assert.equal(relPath(`cat ${WS}/a.js && ls ${WS}`, WS), 'cat a.js && ls .');
});

test('L3 C9: claude 활동 — 생각 반복은 한 줄, 격리 사본 경로는 상대 경로, 명령은 실행 중→끝, 결과 원문은 싣지 않는다', () => {
  const lines = [
    { type: 'system', subtype: 'init', session_id: 's' },
    claude([{ type: 'thinking', thinking: '살핀다' }]),
    { type: 'system', subtype: 'thinking_tokens', tokens: 10 },
    { type: 'system', subtype: 'thinking_tokens', tokens: 20 },
    claude([{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: `${WS}/src/store.js` } }]),
    result('t1', false, 'export const store = 1; // 파일 내용'),
    claude([{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: `cd ${WS} && npm test` } }], '2026-12-21T01:00:05.000Z'),
  ].flatMap(eventLines);
  const a = activity(lines, { root: WS, seenAt: '2026-12-21T01:00:09.000Z' });
  assert.deepEqual(a.steps.map((x) => x.text), ['생각 중', 'src/store.js 읽음', 'cd . && npm test 실행 중']);
  assert.equal(a.steps[2].tone, 'run');
  assert.equal(a.lastAt, '2026-12-21T01:00:05.000Z', '이벤트 시각이 있으면 그 시각');
  assert.doesNotMatch(JSON.stringify(a), /파일 내용|lp-work/);
  // 결과가 오면 끝, 오류면 실패 줄이 남는다
  const done = activity([...lines, ...eventLines(result('t2', true, '1 failing'))], { root: WS });
  assert.equal(done.steps.at(-1).text, 'cd . && npm test 실패');
  assert.equal(done.steps.at(-1).tone, 'bad');
  assert.doesNotMatch(JSON.stringify(done.steps), /1 failing/);
  assert.equal(done.feed.at(-1).fail, '1 failing', 'L7 C2: 지금 칸의 활동 줄에는 실패 결과만 한 줄');
  const later = activity([...lines, ...eventLines(result('t2', true)), ...['a', 'b', 'c'].flatMap((f, i) => eventLines(claude([{ type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: `${WS}/${f}.js` } }])))], { root: WS });
  assert.deepEqual(later.steps.map((x) => x.text), ['cd . && npm test 실패', 'b.js 읽음', 'c.js 읽음'], '최근 실패는 밀려나지 않는다');
  // 시각이 없는 줄이면 처음 본 시각, 활동이 없으면 시작 전
  assert.equal(activity(eventLines(claude([{ type: 'text', text: '보고서를 쓴다' }])), { seenAt: 'S' }).lastAt, 'S');
  const none = activity(eventLines({ type: 'system', subtype: 'init', session_id: 's' }), { seenAt: 'S' });
  assert.deepEqual([none.steps, none.lastAt, none.started], [[], null, false]);
});

test('L3 C9: codex 활동 — 실행 중 명령과 마지막 결과(종료 코드)를 구분하고 실패 줄을 남긴다', () => {
  const ev = [
    { type: 'thread.started', thread_id: 'x' },
    cx('item.started', { id: 'c1', type: 'command_execution', command: 'bash -lc "npm test"' }),
    cx('item.completed', { id: 'c1', type: 'command_execution', command: 'bash -lc "npm test"', exit_code: 1, aggregated_output: '# fail 2' }),
    cx('item.started', { id: 'c2', type: 'command_execution', command: `bash -lc 'make -C ${WS}/src'` }),
    cx('item.completed', { id: 'c2', type: 'command_execution', command: `bash -lc 'make -C ${WS}/src'`, exit_code: 0, aggregated_output: 'src/a.js:1' }),
    cx('item.completed', { id: 'r1', type: 'reasoning', text: '검토' }),
    cx('item.started', { id: 'c3', type: 'command_execution', command: 'bash -lc "node --test test/a.test.js"' }),
  ];
  const a = activity(ev.flatMap(eventLines), { root: WS });
  assert.deepEqual(
    a.steps.map((x) => [x.text, x.tone]),
    [
      ['npm test 실패 · 종료 코드 1', 'bad'],
      ['make -C src 끝 · 종료 코드 0', 'ok'],
      ['node --test test/a.test.js 실행 중', 'run'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(a.steps), /fail 2|src\/a\.js:1/, '결과 원문은 싣지 않는다');
  // L7 C2: 활동 줄에는 실패 결과의 마지막 줄만, 성공한 결과 원문은 없다
  assert.deepEqual(a.feed.map((x) => x.fail ?? null), ['# fail 2', null, null]);
  assert.doesNotMatch(JSON.stringify(a), /src\/a\.js:1/);
});

test('L3 C9: 마지막 활동 시각 — 같은 로그를 다시 읽으면 그대로, 새 활동 줄을 처음 본 때만 바뀐다', () => {
  const f = path.join(tmpdir(), 'live.log');
  const put = (ev) => fs.appendFileSync(f, `${JSON.stringify(ev)}\n`);
  put({ type: 'system', subtype: 'init', session_id: 's' });
  const clock = activityClock();
  assert.equal(clock.read('k', f, 1000).seenAt, null, '활동 전');
  put(claude([{ type: 'text', text: '읽는다' }]));
  const t1 = clock.read('k', f, 2000);
  assert.equal(t1.seenAt, new Date(2000).toISOString());
  assert.deepEqual(t1.activity.steps.map((x) => x.text), ['읽는다']);
  assert.equal(t1.activity.lastAt, new Date(2000).toISOString());
  assert.equal(clock.read('k', f, 9000).seenAt, new Date(2000).toISOString(), '다시 읽어도 갱신되지 않음');
  put({ type: 'rate_limit_event', rate_limit_info: {} });
  assert.equal(clock.read('k', f, 12000).seenAt, new Date(2000).toISOString(), '활동이 아닌 줄은 세지 않음');
  fs.appendFileSync(f, '{"type":"assistant","message":{"content":[{"type":"text","text":"반쪽');
  assert.equal(clock.read('k', f, 13000).seenAt, new Date(2000).toISOString(), '끝나지 않은 줄은 아직');
  fs.appendFileSync(f, ' 줄"}]}}\n');
  assert.equal(clock.read('k', f, 15000).seenAt, new Date(15000).toISOString());
  clock.forget('k');
  assert.equal(clock.read('k', f, 20000).seenAt, new Date(20000).toISOString(), '처음 보는 호출이면 지금');
  assert.deepEqual(clock.read('none', path.join(tmpdir(), 'x.log'), 1).activity, { steps: [], lastAt: null, started: false, feed: [], memo: null, counts: { read: 0, search: 0, edit: 0, run: 0 } });
});

// ───────────── L3 수정 1차 F7: 호출별로 이어 읽는 활동 요약 ─────────────
const big = (n) => `${'x'.repeat(n - 20)}\n# fail 1\n`;
const done = (id, command, exit, out = '') => cx('item.completed', { id, type: 'command_execution', command, exit_code: exit, status: exit ? 'failed' : 'completed', aggregated_output: out });
const started = (id, command) => cx('item.started', { id, type: 'command_execution', command });

test('L3 F7: 70,000자 출력의 실패 — 64KiB 꼬리를 다시 파싱하지 않고 이어 읽어 명령·종료 코드·이전 실패가 남는다', () => {
  const ws = '/tmp/lp-work/T-0010';
  const f = path.join(tmpdir(), 'long.log');
  const put = (...evs) => fs.appendFileSync(f, evs.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const clock = activityClock();
  put({ type: 'thread.started', thread_id: 'x' }, started('c0', 'bash -lc "npm run lint"'), done('c0', 'bash -lc "npm run lint"', 2, 'lint 오류'));
  assert.deepEqual(clock.read('k', f, 1000, { root: ws }).activity.steps.map((x) => x.text), ['npm run lint 실패 · 종료 코드 2']);
  put(started('c1', 'bash -lc "npm test"'));
  clock.read('k', f, 2000, { root: ws });
  put(done('c1', 'bash -lc "npm test"', 1, big(70_000)), started('c2', `bash -lc 'rg -n fail ${ws}/test'`));
  assert.ok(fs.statSync(f).size > 70_000);
  const a = clock.read('k', f, 3000, { root: ws }).activity;
  assert.deepEqual(
    a.steps.map((x) => [x.text, x.tone]),
    [
      ['npm run lint 실패 · 종료 코드 2', 'bad'],
      ['npm test 실패 · 종료 코드 1', 'bad'],
      ['rg -n fail test 찾음', 'none'], // L9 C1: 셸 검색
    ],
  );
  assert.doesNotMatch(JSON.stringify(a.steps), /xxxx|# fail 1|lint 오류/, '명령 출력은 싣지 않는다');
  // L7 C2: 활동 줄에는 실패한 명령마다 출력 마지막 줄 하나만
  assert.deepEqual(a.feed.map((x) => x.fail ?? null), ['lint 오류', '# fail 1', null]);
  assert.doesNotMatch(JSON.stringify(a), /xxxx/);
  // 같은 로그를 처음부터 한 번에 읽어도(서버 재시작) 같다 — 꼬리 64KiB만 보던 때는 긴 줄과 그 앞이 사라졌다
  assert.deepEqual(activityClock().read('n', f, 4000, { root: ws }).activity.steps, a.steps);
  assert.ok(tailLog(f).every((l) => !/npm test/.test(l.text)), '꼬리 64KiB에는 긴 완료 줄이 반쪽이라 없다(그래서 이어 읽는다)');
});

test('L3 F7: 판정 JSON 반환·코드 덩어리·구조화 반환 도구는 활동 후보가 아니다 (원문은 펼침 상세에)', () => {
  const verdict = JSON.stringify({ verdict: 'pass', conditions: [{ id: 'C1', status: 'met', brief: '확인', evidence: 'ui/render.js' }], findings: [] });
  const a = activity(
    [
      cx('item.completed', { id: 'm1', type: 'agent_message', text: '조건을 하나씩 본다' }),
      started('c1', 'bash -lc "npm test"'),
      done('c1', 'bash -lc "npm test"', 0, 'ok'),
      cx('item.completed', { id: 'm2', type: 'agent_message', text: verdict }),
      cx('item.completed', { id: 'm3', type: 'agent_message', text: '```json\n{"a":1}\n```' }),
      claude([{ type: 'text', text: `  ${verdict}` }]),
      claude([{ type: 'tool_use', id: 's1', name: 'StructuredOutput', input: JSON.parse(verdict) }], '2026-12-21T01:00:09.000Z'),
    ].flatMap(eventLines),
  );
  assert.deepEqual(a.steps.map((x) => x.text), ['조건을 하나씩 본다', 'npm test 끝 · 종료 코드 0']);
  assert.doesNotMatch(JSON.stringify(a.steps), /verdict|StructuredOutput|```/);
  // 숨겨지는 반환은 마지막 활동 시각을 바꾸지 않는다 (L3 수정 2차 F3)
  const b = activity(
    [
      cx('item.completed', { id: 'm1', type: 'agent_message', text: '조건을 하나씩 본다' }),
      claude([{ type: 'tool_use', id: 's1', name: 'StructuredOutput', input: JSON.parse(verdict) }], '2026-12-21T01:00:09.000Z'),
    ].flatMap(eventLines),
    { seenAt: 'S' },
  );
  assert.equal(b.lastAt, 'S', '반환 이벤트 시각이 아니라 마지막으로 보인 활동의 시각');
});

test('L3 F7: 실패 후 정상 종료와 다음 명령 — 실행 중 명령·최근 결과·이전 실패가 일반 메시지보다 앞서고, 같은 이벤트는 한 줄', () => {
  const t = activityTracker();
  t.push([started('c1', 'bash -lc "npm test"'), done('c1', 'bash -lc "npm test"', 1, '# fail 2')].flatMap(eventLines), 'A');
  t.push([started('c2', 'bash -lc "npm test"'), done('c2', 'bash -lc "npm test"', 0, '# pass')].flatMap(eventLines), 'B');
  t.push(
    [
      cx('item.completed', { id: 'm1', type: 'agent_message', text: '고친 뒤 다시 돌렸다' }),
      cx('item.completed', { id: 'r1', type: 'reasoning', text: '다음' }),
      cx('item.completed', { id: 'm2', type: 'agent_message', text: '남은 조건을 본다' }),
      started('c3', 'bash -lc "node --test test/a.test.js"'),
      cx('item.completed', { id: 'm3', type: 'agent_message', text: '기다린다' }),
    ].flatMap(eventLines),
    'C',
  );
  const v = t.view();
  assert.deepEqual(
    v.steps.map((x) => [x.text, x.tone]),
    [
      ['npm test 실패 · 종료 코드 1', 'bad'],
      ['npm test 끝 · 종료 코드 0', 'ok'],
      ['node --test test/a.test.js 실행 중', 'run'],
    ],
  );
  assert.equal(v.lastAt, 'C', '시각 없는 줄은 처음 본 시각');
  // 같은 이벤트를 다시 받아도(시작·끝, 같은 도구 호출 반복) 한 줄
  const d = activityTracker();
  const read = claude([{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }]);
  d.push([read, read, cx('item.started', { type: 'command_execution', command: 'make' }), cx('item.completed', { type: 'command_execution', command: 'make', exit_code: 0 })].flatMap(eventLines), 'S');
  assert.deepEqual(d.view().steps.map((x) => x.text), ['a.js 읽음', 'make 끝 · 종료 코드 0']);
  // 다시 조회해도 시각이 바뀌지 않는다
  assert.equal(d.view().lastAt, 'S');
  // 오래 돌아도 들고 있는 단계는 줄이되 이전 실패는 남는다
  const long = activityTracker();
  long.push([started('f', 'false'), done('f', 'false', 1)].flatMap(eventLines), 'T');
  for (let i = 0; i < 300; i++) long.push(eventLines(cx('item.completed', { id: `m${i}`, type: 'agent_message', text: `진행 ${i}` })), 'T');
  assert.deepEqual(long.view().steps.map((x) => x.text), ['false 실패 · 종료 코드 1', '진행 298', '진행 299']);
});

// ───────────── L3 수정 2차 F3: 상단 활동 요약은 파일 내용 없이, 경로는 자르기 전에 상대 경로로, 숨겨지는 반환은 활동이 아니다 ─────────────
test('L3 F3(2차): 여러 줄 명령은 첫 줄까지만, heredoc·here-string 본문은 길이 제한 전에 뺀다', () => {
  const SECRET = 'export const SECRET_BODY = 1;';
  const steps = (ev) => activity(ev.flatMap(eventLines), { root: WS }).steps.map((x) => x.text);
  // claude Bash heredoc
  assert.deepEqual(steps([claude([{ type: 'tool_use', id: 'h1', name: 'Bash', input: { command: `cat > ${WS}/src/a.js <<'EOF'\n${SECRET}\nEOF` } }])]), ["cat > src/a.js <<'EOF' … 실행 중"]);
  // codex bash -lc 안 heredoc, 끝난 결과도 같은 요약
  const cmd = `bash -lc "cat > x.txt <<EOF\n${SECRET}\nEOF\nnode --test"`;
  assert.deepEqual(steps([started('h2', cmd), done('h2', cmd, 1, 'bad')]), ['cat > x.txt <<EOF … 실패 · 종료 코드 1']);
  // here-string 본문(따옴표 안 여러 줄 포함)
  assert.deepEqual(steps([started('h3', `node -e 'x' <<< "${SECRET}\n${SECRET}"`)]), ["node -e 'x' <<< … 실행 중"]);
  assert.deepEqual(steps([started('h4', `wc -c <<< ${'y'.repeat(200)}`)]), ['wc -c <<< … 실행 중']);
  // 짧은 첫 줄 뒤 긴 본문: 본문이 60자 제한 안으로 들어오지 않는다
  assert.deepEqual(steps([started('h5', `tee a <<X\n${'z'.repeat(500)}\nX`)]), ['tee a <<X … 실행 중']);
  // 여러 줄 명령은 첫 줄
  assert.deepEqual(steps([started('h6', 'npm test\nnpm run lint')]), ['npm test … 실행 중']);
  const all = JSON.stringify(steps([claude([{ type: 'tool_use', id: 'h1', name: 'Bash', input: { command: `cat > a <<'EOF'\n${SECRET}\nEOF` } }]), started('h3', `cat <<< "${SECRET}"`)]));
  assert.doesNotMatch(all, /SECRET_BODY/, '파일 내용이 상단에 없다');
});

test('L3 F3(2차): 진행 메시지·오류 요약의 격리 사본 경로는 저장소 상대 경로로, 잘리기 전에 바꾼다 (상세 원문은 그대로)', () => {
  const many = Array.from({ length: 10 }, (_, i) => `${WS}/f${i}.js`).join(' ');
  assert.ok(many.length > 240, '240자 요약에서 경로 중간이 잘리는 길이');
  // 이벤트 줄에서 바로: 진행 메시지·오류
  assert.deepEqual(activity(eventLines(claude([{ type: 'text', text: `${WS}/src/a.js 를 고쳤다` }])), { root: WS }).steps.map((x) => x.text), ['src/a.js 를 고쳤다']);
  assert.deepEqual(activity(eventLines({ type: 'error', message: `열 수 없음: ${WS}/b.js` }), { root: WS }).steps.map((x) => x.text), ['오류 · 열 수 없음: b.js']);
  // 서버처럼 로그를 이어 읽을 때: 240자로 자르기 전에 바꾼다
  const f = path.join(tmpdir(), 'rel.log');
  fs.writeFileSync(
    f,
    [claude([{ type: 'text', text: `본다 ${many}` }]), cx('item.completed', { id: 'e1', type: 'error', message: `실패 ${many}` }), { type: 'turn.failed', error: { message: `한도 ${many}` } }].map((e) => `${JSON.stringify(e)}\n`).join(''),
  );
  const a = activityClock().read('k', f, 1000, { root: WS }).activity;
  const rel = 'f0.js f1.js f2.js f3.js f4.js f5.js f6.js f7.js f8.js f9.js';
  assert.deepEqual(a.steps.map((x) => x.text), [`본다 ${rel}`, `오류 · 실패 ${rel}`, `오류 · 턴 실패: 한도 ${rel}`], '바꾼 뒤에는 70자 안이라 잘리지 않는다');
  assert.doesNotMatch(JSON.stringify({ ...a, memo: null }), /lp-work|\/tmp/);
  // 지금 칸의 마지막 메모 인용은 에이전트가 쓴 원문 그대로(L7 F3) — 경로도 바꾸지 않는다
  assert.equal(a.memo.text, `본다 ${many}`);
  // 상세(실행 중 펼침)의 원문 줄은 그대로
  assert.match(tailLog(f)[0].text, /\/tmp\/lp-work\/T-0009\/f0\.js/);
});

test('L3 F3(2차): 숨겨지는 구조화 반환뿐이면 첫 활동 대기 — 표시 가능한 활동이 오면 그때부터, 뒤의 숨은 반환·재조회는 시각을 바꾸지 않는다', () => {
  const ret = (id, ts) => claude([{ type: 'tool_use', id, name: 'StructuredOutput', input: { verdict: 'pass', conditions: [], findings: [] } }], ts);
  // 추적기: 반환·반환 결과·반환 JSON 메시지만
  const t = activityTracker();
  t.push([ret('s0', '2026-12-21T01:00:01.000Z'), result('s0'), cx('item.completed', { id: 'm', type: 'agent_message', text: '{"verdict":"pass"}' })].flatMap(eventLines), 'A');
  assert.deepEqual(t.view(), { steps: [], lastAt: null, started: false, feed: [], memo: null, counts: { read: 0, search: 0, edit: 0, run: 0 } });
  // 서버의 이어 읽기
  const f = path.join(tmpdir(), 'ret.log');
  const put = (...evs) => fs.appendFileSync(f, evs.map((e) => `${JSON.stringify(e)}\n`).join(''));
  put({ type: 'system', subtype: 'init', session_id: 's' }, ret('s1', '2026-12-21T01:00:01.000Z'));
  const clock = activityClock();
  let r = clock.read('k', f, 1000, { root: WS });
  assert.deepEqual([r.activity.started, r.activity.lastAt, r.seenAt], [false, null, null], '첫 활동 기다리는 중');
  put(claude([{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: `${WS}/src/a.js` } }]));
  r = clock.read('k', f, 2000, { root: WS });
  const at = new Date(2000).toISOString();
  assert.deepEqual([r.activity.started, r.activity.lastAt, r.seenAt], [true, at, at]);
  assert.deepEqual(r.activity.steps.map((x) => x.text), ['src/a.js 읽음']);
  // 뒤에 오는 숨은 반환(시각 있음)·그 결과·반환 JSON 메시지와 같은 로그 재조회는 시각을 바꾸지 않는다
  put(ret('s2', '2026-12-21T01:09:00.000Z'), result('s2'), claude([{ type: 'text', text: '{"verdict":"pass"}' }], '2026-12-21T01:09:01.000Z'));
  for (const now of [3000, 4000]) {
    r = clock.read('k', f, now, { root: WS });
    assert.deepEqual([r.activity.lastAt, r.seenAt], [at, at]);
  }
  assert.deepEqual(r.activity.steps.map((x) => x.text), ['src/a.js 읽음']);
});

// ───────────── L3 수정 2차 F4: 처음 읽는 큰 로그에서도 긴 명령의 실패·종료 코드 ─────────────
// 실제 codex 완료 이벤트 순서: 출력(aggregated_output) 뒤에 exit_code·status
const doneReal = (id, command, exit, out) => cx('item.completed', { id, type: 'command_execution', command, aggregated_output: out, exit_code: exit, status: exit ? 'failed' : 'completed' });

test('L3 F4(2차): 8MiB를 넘는 출력과 종료 코드 1이 담긴 완료 이벤트가 이미 기록된 로그를 처음 읽어도 실패 줄이 보인다', () => {
  const ws = '/tmp/lp-work/T-0011';
  const huge = `${'가나다라 output\n'.repeat(Math.ceil((8.5 * 1024 * 1024) / 18))}# fail 1\n`;
  for (const make of [doneReal, (id, c, e, o) => done(id, c, e, o)]) {
    const f = path.join(tmpdir(), 'huge.log');
    const put = (...evs) => fs.appendFileSync(f, evs.map((e) => `${JSON.stringify(e)}\n`).join(''));
    put({ type: 'thread.started', thread_id: 'x' }, started('c1', 'bash -lc "npm test"'), make('c1', 'bash -lc "npm test"', 1, huge));
    assert.ok(fs.statSync(f).size > 8 * 1024 * 1024);
    // 한 번에 읽는 양을 잰다: 파일 전체를 메모리에 올리지 않는다
    const orig = fs.readSync;
    let most = 0;
    fs.readSync = (fd, buf, off, len, pos) => {
      most = Math.max(most, len);
      return orig(fd, buf, off, len, pos);
    };
    let first;
    const clock = activityClock();
    try {
      first = clock.read('k', f, 1000, { root: ws });
    } finally {
      fs.readSync = orig;
    }
    assert.ok(most > 0 && most <= 2 * 1024 * 1024, `한 번에 ${most}바이트 읽음`);
    assert.deepEqual(first.activity.steps.map((x) => [x.text, x.tone]), [['npm test 실패 · 종료 코드 1', 'bad']]);
    assert.doesNotMatch(JSON.stringify(first), /가나다라|# fail/, '출력은 싣지 않는다');
    const at = new Date(1000).toISOString();
    assert.equal(first.activity.lastAt, at);
    // 같은 로그를 다시 읽으면 그대로
    assert.deepEqual(clock.read('k', f, 2000, { root: ws }), first);
    // 이후 짧은 활동이 이어져도 실패 줄이 남는다 (새로 완성된 이벤트만 반영)
    put(started('c2', `bash -lc 'make -C ${ws}/test'`), doneReal('c2', `bash -lc 'make -C ${ws}/test'`, 0, 'test/a.js:1'));
    for (let i = 0; i < 5; i++) put(cx('item.completed', { id: `m${i}`, type: 'agent_message', text: `진행 ${i}` }));
    put(started('c3', 'bash -lc "node --test"'));
    const later = clock.read('k', f, 3000, { root: ws });
    assert.deepEqual(
      later.activity.steps.map((x) => x.text),
      ['npm test 실패 · 종료 코드 1', 'make -C test 끝 · 종료 코드 0', 'node --test 실행 중'],
    );
    assert.equal(later.activity.lastAt, new Date(3000).toISOString());
    assert.equal(clock.read('k', f, 4000, { root: ws }).activity.lastAt, new Date(3000).toISOString(), '재조회는 시각을 바꾸지 않는다');
    // 서버를 새로 띄워 처음부터 읽어도 같다
    assert.deepEqual(activityClock().read('n', f, 5000, { root: ws }).activity.steps, later.activity.steps);
    fs.rmSync(f);
  }
});

test('L3 F4(2차): 아주 긴 줄이 쓰이는 중이면 끝날 때까지 기다리고, 끝나면 그 이벤트를 한 번만 반영한다', () => {
  const f = path.join(tmpdir(), 'grow.log');
  const line = JSON.stringify(doneReal('c1', 'bash -lc "npm test"', 1, 'o'.repeat(3 * 1024 * 1024)));
  fs.writeFileSync(f, `${JSON.stringify(started('c1', 'bash -lc "npm test"'))}\n${line.slice(0, 2_000_000)}`);
  const clock = activityClock();
  assert.deepEqual(clock.read('k', f, 1000).activity.steps.map((x) => x.text), ['npm test 실행 중']);
  fs.appendFileSync(f, line.slice(2_000_000, 3_000_000));
  assert.deepEqual(clock.read('k', f, 2000).activity.steps.map((x) => x.text), ['npm test 실행 중'], '아직 반쪽 줄');
  fs.appendFileSync(f, `${line.slice(3_000_000)}\n`);
  const r = clock.read('k', f, 3000);
  assert.deepEqual(r.activity.steps.map((x) => x.text), ['npm test 실패 · 종료 코드 1']);
  assert.equal(r.activity.lastAt, new Date(3000).toISOString());
});

// ───────────── L7 C2: 지금 칸의 활동 줄(시각 · 종류 · 대상), 메모, 실패 결과 한 줄, 수 ─────────────
test('L7 C2: 활동 줄 — 시각·종류(검색·읽기·수정·실행·메모)·대상(상대 경로·명령 요약), 실패만 결과 한 줄, 생각 줄 없음, 최대 6줄', () => {
  const T = (s) => `2026-12-21T13:43:${s}.000Z`;
  const lines = [
    claude([{ type: 'thinking', thinking: '살핀다' }], T('10')),
    { type: 'system', subtype: 'thinking_tokens', tokens: 10 },
    claude([{ type: 'tool_use', id: 'g', name: 'Grep', input: { pattern: 'include|-I', path: `${WS}/src/events.js` } }], T('14')),
    claude([{ type: 'tool_use', id: 'r', name: 'Read', input: { file_path: `${WS}/src/events.js` } }], T('16')),
    result('r', false, 'export const x = 1; // 파일 내용'),
    claude([{ type: 'text', text: 'Add the\nreproduction tests first.' }], T('22')),
    claude([{ type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: `${WS}/test/l5.test.js`, old_string: 'a', new_string: 'b' } }], T('26')),
    result('e', false, 'ok'),
    claude([{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: `cd ${WS} && node --test test/l5.test.js | grep -E "^not ok"` } }], T('27')),
    result('b1', true, `Exit code 1\nnot ok 1 - C3\nactual: 'x.h'  expected: '${WS}/x.h'`),
    claude([{ type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'npm test' } }], T('30')),
    result('b2', false, 'tests 3 pass 3 — 성공한 결과 원문'),
    claude([{ type: 'text', text: `Reproduced. Now narrow the boundary in ${WS}/src/events.js: drop \`=\`.` }], T('46')),
    claude([{ type: 'tool_use', id: 'b3', name: 'Bash', input: { command: 'node --test test/l5.test.js' } }], T('50')),
    claude([{ type: 'tool_use', id: 'so', name: 'StructuredOutput', input: { brief: 'x' } }], T('55')),
    claude([{ type: 'text', text: '{"brief":"반환 JSON"}' }], T('56')),
  ].flatMap((e) => eventLines(e, { root: WS }));
  const a = activity(lines, { root: WS, seenAt: '2026-12-21T13:44:00.000Z' });
  const row = (x) => [x.t.slice(17, 19), x.kind, x.target, x.state ?? null, x.fail ?? null];
  // 실패 결과 줄까지 세어 6줄: 마지막 다섯 항목(그중 실패 하나가 두 줄)
  assert.deepEqual(a.feed.map(row), [
    ['26', 'edit', 'test/l5.test.js', null, null],
    ['27', 'run', 'cd . && node --test test/l5.test.js | grep -E "^not ok"', 'fail', "actual: 'x.h' expected: 'x.h'"],
    ['30', 'run', 'npm test', 'ok', null],
    ['46', 'memo', 'Reproduced. Now narrow the boundary in src/events.js: drop `=`.', null, null],
    ['50', 'run', 'node --test test/l5.test.js', 'run', null],
  ]);
  assert.equal(a.feed.reduce((n, x) => n + (x.fail ? 2 : 1), 0), 6);
  assert.deepEqual(a.memo, { t: T('46'), text: `Reproduced. Now narrow the boundary in ${WS}/src/events.js: drop \`=\`.` }, '마지막 메모는 원문 그대로(L7 F3)');
  assert.deepEqual(a.counts, { read: 1, search: 1, edit: 1, run: 3 }, '호출 전체의 수');
  assert.doesNotMatch(JSON.stringify(a.feed), /생각|파일 내용|성공한 결과 원문|반환 JSON|StructuredOutput|lp-work/, '활동 줄은 요약(상대 경로)');
  // 앞쪽 줄(검색·읽기)도 6줄 상한 안이면 실린다
  const few = activity(lines.slice(0, 6), { root: WS });
  assert.deepEqual(few.feed.map((x) => [x.kind, x.target]), [['search', '"include|-I" src/events.js'], ['read', 'src/events.js'], ['memo', 'Add the reproduction tests first.']]);
});

test('L7 C2: codex 활동 줄 — 명령 시작과 끝은 한 줄, 실패면 출력 마지막 줄, 파일 변경은 수정, 시각 없으면 처음 본 시각', () => {
  const lines = [
    cx('item.started', { id: 'c1', type: 'command_execution', command: `bash -lc 'rg -n x ${WS}/src'` }),
    cx('item.completed', { id: 'c1', type: 'command_execution', command: `bash -lc 'rg -n x ${WS}/src'`, exit_code: 0, aggregated_output: 'src/a.js:1:x' }),
    cx('item.completed', { id: 'r1', type: 'reasoning', text: '생각' }),
    cx('item.completed', { id: 'f1', type: 'file_change', changes: [{ kind: 'update', path: `${WS}/src/a.js` }] }),
    cx('item.started', { id: 'c2', type: 'command_execution', command: "bash -lc 'npm test'" }),
    cx('item.completed', { id: 'c2', type: 'command_execution', command: "bash -lc 'npm test'", exit_code: 1, aggregated_output: 'ok 1\nnot ok 2 - a\n# fail 1\n' }),
    cx('item.completed', { id: 'm', type: 'agent_message', text: '고친다' }),
  ].flatMap((e) => eventLines(e, { root: WS }));
  const at = '2026-12-21T01:00:09.000Z';
  const a = activity(lines, { root: WS, seenAt: at });
  assert.deepEqual(a.feed.map((x) => [x.t, x.kind, x.target, x.state ?? null, x.fail ?? null]), [
    [at, 'search', 'rg -n x src', 'ok', null], // L9 C1: 셸 검색은 검색으로 센다
    [at, 'edit', 'src/a.js', null, null],
    [at, 'run', 'npm test', 'fail', '# fail 1'],
    [at, 'memo', '고친다', null, null],
  ]);
  assert.deepEqual(a.counts, { read: 0, search: 1, edit: 1, run: 1 });
});

// ───────────── L7 수정 1차 F3: 마지막 메모는 에이전트 메시지 원문 ─────────────
test('L7 F3: 마지막 메모 — claude 메시지·codex 완료 agent_message의 원문(연속 공백·절대 경로·길이 그대로), 할 일 요약·구조화 반환은 메모를 바꾸지 않는다', () => {
  const said = `Fixed  the boundary in ${WS}/src/events.js:\n  next,   run ${'x'.repeat(300)}`;
  // claude: 메시지 원문 그대로, 뒤따르는 구조화 반환(도구·JSON 메시지)은 메모를 바꾸지 않는다
  const c = activity(
    [
      claude([{ type: 'text', text: said }], '2026-12-21T01:00:01.000Z'),
      claude([{ type: 'tool_use', id: 'so', name: 'StructuredOutput', input: { brief: 'x' } }]),
      claude([{ type: 'text', text: '{"brief":"반환"}' }]),
    ].flatMap((e) => eventLines(e, { root: WS })),
    { root: WS },
  );
  assert.deepEqual(c.memo, { t: '2026-12-21T01:00:01.000Z', text: said });
  assert.ok(c.feed.find((x) => x.kind === 'memo').target.length <= 200, '활동 줄은 요약(한 줄로 접고 상대 경로)');
  assert.match(c.feed.find((x) => x.kind === 'memo').target, /^Fixed the boundary in src\/events\.js: next, run x/);
  // codex: 완료된 agent_message 원문, 뒤따르는 할 일 목록·최종 반환 JSON은 메모를 바꾸지 않는다
  const x = activity(
    [
      cx('item.updated', { id: 'm0', type: 'agent_message', text: '쓰는 중' }),
      cx('item.completed', { id: 'm1', type: 'agent_message', text: said }),
      cx('item.completed', { id: 't1', type: 'todo_list', items: [{ text: 'a' }, { text: 'b' }] }),
      cx('item.completed', { id: 'm2', type: 'agent_message', text: '{"verdict":"pass"}' }),
    ].flatMap((e) => eventLines(e, { root: WS })),
    { root: WS, seenAt: 'T' },
  );
  assert.deepEqual(x.memo, { t: 'T', text: said });
  // 상세(로그 줄)의 글은 그대로 요약
  assert.equal(eventLines(claude([{ type: 'text', text: 'a  b\nc' }]))[0].text, 'a b c');
});
