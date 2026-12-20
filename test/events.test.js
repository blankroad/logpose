// V2 완료 조건 9: 원문 이벤트(claude stream-json·codex JSONL) → 사람이 읽는 줄, 로그 끝부분 읽기
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eventLines, tailLog, toLines } from '../src/events.js';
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
