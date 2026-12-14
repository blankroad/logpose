// V2 완료 조건 9: 원문 이벤트(claude stream-json·codex JSONL) → 사람이 읽는 줄, 로그 이어 받기(from)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eventLines, readLog, tailLog, toLines } from '../src/events.js';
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

test('수정 1차 #5: tailLog — 진행 중이면 끝의 반쪽 줄을 빼고 next를 마지막 개행 뒤로, 끝났으면 전부', () => {
  const f = path.join(tmpdir(), 't.log');
  const l1 = `${JSON.stringify({ type: 'thread.started', thread_id: 'a' })}\n`;
  const half = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '반쪽 메시지' } }).slice(0, 30);
  fs.writeFileSync(f, l1 + half);
  let t = tailLog(f);
  assert.deepEqual(t.lines.map((l) => l.text), ['시작 · 스레드 a']);
  assert.equal(t.next, Buffer.byteLength(l1));
  assert.equal(t.size, Buffer.byteLength(l1 + half));
  t = tailLog(f, 64 * 1024, { final: true });
  assert.equal(t.next, t.size);
  assert.equal(t.lines.length, 2);
  // 앞쪽이 잘려도 next는 마지막 개행 뒤
  const big = path.join(tmpdir(), 'tb.log');
  fs.writeFileSync(big, `${'x'.repeat(50)}\nyy\nzz`);
  t = tailLog(big, 8);
  assert.deepEqual(t.lines.map((l) => l.text), ['yy']);
  assert.equal(t.next, 54);
});

test('수정 2차 #1: tailLog — 창(64KiB)보다 긴 미완성 이벤트가 끝에 있으면 next는 창 앞의 마지막 개행 뒤, 완성 뒤 이어 받으면 한 줄', () => {
  const f = path.join(tmpdir(), 'long.log');
  const ev = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `긴 메시지 ${'y'.repeat(70 * 1024)}` } });
  fs.writeFileSync(f, `앞줄\n${ev.slice(0, ev.length - 10)}`);
  const t = tailLog(f);
  assert.equal(t.next, Buffer.byteLength('앞줄\n'), '창 밖의 마지막 개행 뒤');
  assert.deepEqual(t.lines, [], '창 안에는 완성된 줄이 없음');
  fs.appendFileSync(f, `${ev.slice(-10)}\n`);
  const r = readLog(f, t.next);
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].kind, 'message');
  assert.match(r.lines[0].text, /^긴 메시지 y+/);
  assert.equal(r.next, fs.statSync(f).size);
  // 파일에 개행이 하나도 없으면 0부터
  const g = path.join(tmpdir(), 'nonl.log');
  fs.writeFileSync(g, 'z'.repeat(70 * 1024));
  assert.equal(tailLog(g).next, 0);
});

test('9: readLog — from 바이트부터 마지막 개행까지, 다음 from, 끝난 호출은 반쪽 줄도', () => {
  const f = path.join(tmpdir(), 'c.log');
  const l1 = `${JSON.stringify({ type: 'thread.started', thread_id: '가나' })}\n`;
  const l2 = `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '한글 메시지' } })}\n`;
  fs.writeFileSync(f, l1 + l2.slice(0, 20)); // 둘째 줄 반쪽
  let r = readLog(f, 0);
  assert.equal(r.from, 0);
  assert.equal(r.next, Buffer.byteLength(l1));
  assert.equal(r.size, Buffer.byteLength(l1) + Buffer.byteLength(l2.slice(0, 20)));
  assert.deepEqual(r.lines.map((l) => l.text), ['시작 · 스레드 가나']);
  // 이어 받기: 반쪽 줄이 다 쓰이면 그 줄만
  fs.writeFileSync(f, l1 + l2);
  r = readLog(f, r.next);
  assert.deepEqual(r.lines.map((l) => l.text), ['한글 메시지']);
  assert.equal(r.next, Buffer.byteLength(l1 + l2));
  // 새로 쓴 게 없으면 빈 줄, next 그대로
  assert.deepEqual(readLog(f, r.next), { from: r.next, next: r.next, size: r.next, lines: [] });
  // 끝난 호출(final)은 개행 없는 마지막 줄도
  fs.appendFileSync(f, 'tail no newline');
  assert.deepEqual(readLog(f, r.next).lines, []);
  const fin = readLog(f, r.next, { final: true });
  assert.deepEqual(fin.lines.map((l) => l.text), ['tail no newline']);
  assert.equal(fin.next, fin.size);
  // from이 크기를 넘으면 크기로, 파일이 없으면 빈 결과
  assert.equal(readLog(f, 10 ** 9).from, fin.size);
  assert.deepEqual(readLog(path.join(tmpdir(), 'none.log'), 0), { from: 0, next: 0, size: 0, lines: [] });
  // max: 한 번에 읽는 양을 제한해도 줄 경계에서 끊는다
  const big = path.join(tmpdir(), 'big.log');
  fs.writeFileSync(big, 'aaaa\nbbbb\ncccc\n');
  const p = readLog(big, 0, { max: 12 });
  assert.deepEqual(p.lines.map((l) => l.text), ['aaaa', 'bbbb']);
  assert.equal(p.next, 10);
});
