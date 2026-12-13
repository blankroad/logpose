// ui/app.js의 실제 이벤트 핸들러를 가짜 DOM과 응답 시점을 조절할 수 있는 fetch로 돌린다.
// 작업을 바꾼 직후(새 작업의 상세 응답이 늦을 때) 이전 화면의 버튼이 새 작업에 요청을 보내지 않는지,
// 선택이 바뀐 뒤 도착한 GET·POST 응답이 화면을 덮지 않는지 확인한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const uiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

function mkTask(id, rev, over = {}) {
  return {
    id,
    title: `작업 ${id}`,
    repo: `/repo/${id}`,
    phase: 'intent_review',
    paused: false,
    costUsd: 0,
    updatedAt: `2026-12-13T00:00:0${rev}.000Z`,
    progress: { items: 0, itemsDone: 0, stages: 0, stagesDone: 0 },
    plan: { version: 0, history: [] },
    intent: { restatement: `${id} 설명`, assumptions: [], questions: [] },
    reqs: {
      rev,
      seen: [],
      approved: [],
      draft: { rev, base: 0, items: [{ id: 'REQ-1', text: `${id} 요구`, on: true }], pending: null, revisions: [], resume: null },
    },
    items: [],
    feedback: [],
    events: [],
    config: { maxFailures: 3 },
    ...over,
  };
}

/** app.js를 가짜 브라우저에서 띄운다. 요청은 calls에 쌓이고, 테스트가 respond로 원하는 순서에 응답한다. */
function boot() {
  const els = new Map();
  const docHandlers = {};
  const el = (sel) => {
    if (!els.has(sel)) {
      els.set(sel, {
        sel,
        innerHTML: '',
        textContent: '',
        hidden: false,
        value: '',
        disabled: false,
        handlers: {},
        addEventListener(type, fn) {
          (this.handlers[type] ||= []).push(fn);
        },
        reset() {},
      });
    }
    return els.get(sel);
  };
  const calls = [];
  const fetch = (url, opts = {}) =>
    new Promise((resolve) => {
      calls.push({
        url,
        method: opts.method || 'GET',
        body: opts.body ? JSON.parse(opts.body) : undefined,
        done: false,
        respond(data, ok = true) {
          this.done = true;
          resolve({ ok, statusText: ok ? 'OK' : 'Bad', json: async () => data });
        },
      });
    });
  const alerts = [];
  const ctx = vm.createContext({
    document: { querySelector: el, addEventListener: (type, fn) => (docHandlers[type] ||= []).push(fn) },
    fetch,
    location: { hash: '' },
    alert: (m) => alerts.push(m),
    confirm: () => true,
    setInterval: () => 0,
    console,
    FormData: class {},
  });
  vm.runInContext(fs.readFileSync(path.join(uiDir, 'review.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8'), ctx);

  // 브라우저처럼 핸들러를 부르기만 하고 끝나기를 기다리지 않는다 (응답 대기 중인 핸들러가 있어도 다음 동작을 할 수 있게)
  const fire = async (sel, type, target) => {
    for (const fn of el(sel).handlers[type] || []) fn({ target, preventDefault() {} });
    await flush();
  };
  const pending = (method, url) => calls.find((c) => !c.done && c.method === method && c.url === url);
  const respond = async (method, url, data) => {
    const c = pending(method, url);
    assert.ok(c, `대기 중인 ${method} ${url} 요청이 없음: ${calls.filter((x) => !x.done).map((x) => `${x.method} ${x.url}`)}`);
    c.respond(data);
    await flush();
  };
  /** 작업 목록에서 id를 누른다 */
  const select = (id) => fire('#task-list', 'click', { closest: (s) => (s === 'li[data-id]' ? { dataset: { id } } : null) });
  /** 지금(또는 예전에 캡처한) 의도 확인 패널 HTML에서 버튼을 누른 것처럼 클릭 이벤트를 만든다 */
  const panelTarget = (html, attrs) => {
    const m = /<div class="panel attn"([^>]*)>/.exec(html);
    const dataset = {};
    for (const [, k, v] of (m?.[1] || '').matchAll(/data-([\w-]+)="([^"]*)"/g)) dataset[k] = v;
    assert.ok(dataset.task, `패널 속성이 없음: ${html.slice(0, 200)}`);
    const panel = { dataset };
    return {
      closest: (s) => {
        if (s === '[data-task]') return panel;
        if (s === '[data-review]' && attrs.review) return { dataset: { review: attrs.review } };
        if (s === '[data-adopt]' && attrs.adopt) return { dataset: { adopt: attrs.adopt, val: String(attrs.val ?? true) } };
        if (s === 'input[data-req]' && attrs.req) return { dataset: { req: attrs.req }, checked: attrs.checked };
        return null;
      },
    };
  };
  return { el, calls, alerts, fire, respond, pending, select, panelTarget, docHandlers, ctx };
}

const posts = (calls) => calls.filter((c) => c.method === 'POST');

test('수정2차-1: 새 작업 상세가 늦게 오는 동안 이전 작업 패널의 승인·수정안 버튼은 어느 작업에도 요청을 보내지 않는다', async () => {
  const ui = boot();
  await ui.respond('GET', '/api/tasks', []);
  await ui.select('A');
  await ui.respond('GET', '/api/tasks', []);
  await ui.respond('GET', '/api/tasks/A', mkTask('A', 1));
  const panelA = ui.el('#d-review').innerHTML;
  assert.match(panelA, /data-task="A"/);

  await ui.select('B'); // B 상세 응답은 아직 오지 않음
  await ui.respond('GET', '/api/tasks', []);
  assert.ok(ui.pending('GET', '/api/tasks/B'), 'B 상세 조회 중');
  assert.doesNotMatch(ui.el('#d-review').innerHTML, /data-review="intent-approve"/, '전환 즉시 이전 패널 버튼을 치움');
  assert.doesNotMatch(ui.el('#d-head').innerHTML, /data-act=/, '전환 즉시 이전 작업의 머리 버튼도 치움');

  // 이미 화면에 그려져 있던 A 패널에서 눌린 클릭이 도착해도
  ui.el('#rv-text').value = 'A에서 쓴 수정 요청';
  await ui.fire('#d-review', 'click', ui.panelTarget(panelA, { review: 'intent-approve' }));
  await ui.fire('#d-review', 'click', ui.panelTarget(panelA, { review: 'req-revise' }));
  assert.deepEqual(posts(ui.calls), [], '이전 패널의 동작은 어떤 POST도 만들지 않음');

  await ui.respond('GET', '/api/tasks/B', mkTask('B', 1));
  const panelB = ui.el('#d-review').innerHTML;
  assert.match(panelB, /data-task="B"/);
  assert.equal(ui.el('#rv-text').value, '', 'A의 글이 B 패널로 옮겨 오지 않음');
  await ui.fire('#d-review', 'click', ui.panelTarget(panelB, { review: 'intent-approve' }));
  const p = posts(ui.calls);
  assert.equal(p.length, 1);
  assert.equal(p[0].url, '/api/tasks/B/intent-approve', '요청은 패널을 그린 작업으로');
  assert.deepEqual(p[0].body, { rev: 1, text: '' }, '패널을 그린 초안 번호로');

  // B에서 글을 써 둔 채 승인이 눌리면(버튼은 꺼지지만) 글도 함께 보내 서버가 거부할 수 있게 한다
  ui.el('#rv-text').value = 'REQ-1 빼줘';
  await ui.fire('#d-review', 'click', ui.panelTarget(panelB, { review: 'intent-approve' }));
  assert.deepEqual(posts(ui.calls)[1].body, { rev: 1, text: 'REQ-1 빼줘' });
});

test('수정2차-1: 선택이 바뀐 뒤 도착한 GET·POST 응답은 화면을 덮지 않는다', async () => {
  const ui = boot();
  await ui.respond('GET', '/api/tasks', []);
  await ui.select('A');
  await ui.respond('GET', '/api/tasks', []);
  await ui.respond('GET', '/api/tasks/A', mkTask('A', 1));

  // A에서 승인을 보냈는데 응답 전에 B로 이동
  await ui.fire('#d-review', 'click', ui.panelTarget(ui.el('#d-review').innerHTML, { review: 'intent-approve' }));
  assert.ok(ui.pending('POST', '/api/tasks/A/intent-approve'));
  await ui.select('B');
  await ui.respond('GET', '/api/tasks', []);
  await ui.respond('GET', '/api/tasks/B', mkTask('B', 1));
  await ui.respond('POST', '/api/tasks/A/intent-approve', mkTask('A', 2, { phase: 'planning' }));
  assert.match(ui.el('#d-head').innerHTML, /작업 B/, '늦게 온 A의 POST 응답이 B 화면을 덮지 않음');
  assert.match(ui.el('#d-review').innerHTML, /data-task="B"/);

  // A를 눌렀다가 곧바로 B: A 상세가 B 뒤에 도착
  await ui.select('A');
  await ui.respond('GET', '/api/tasks', []);
  await ui.select('B');
  await ui.respond('GET', '/api/tasks', []);
  await ui.respond('GET', '/api/tasks/B', mkTask('B', 1));
  await ui.respond('GET', '/api/tasks/A', mkTask('A', 3));
  assert.match(ui.el('#d-head').innerHTML, /작업 B/, '늦게 온 A의 GET 응답이 B 화면을 덮지 않음');
  assert.doesNotMatch(ui.el('#d-review').innerHTML, /data-task="A"/);
});

/** 작업 하나를 골라 화면에 그린다 */
async function open(ui, t) {
  await ui.respond('GET', '/api/tasks', []);
  await ui.select(t.id);
  await ui.respond('GET', '/api/tasks', []);
  await ui.respond('GET', `/api/tasks/${t.id}`, t);
}

test('수정3차-1·2: 채택·체크·계획 승인 요청은 화면이 그린 초안 번호·수정안 표·계획안 식별자를 함께 보낸다', async () => {
  const ui = boot();
  const pending = {
    request: '정수만',
    status: 'ready',
    token: 3,
    at: '2026-12-13T00:00:00.000Z',
    baseItems: [],
    proposal: [],
    notes: '',
    changes: [{ id: 'REQ-1', kind: 'edit', before: 'A 요구', after: '정수만 허용', decision: null }],
  };
  const a = mkTask('A', 4);
  a.reqs.draft.pending = pending;
  await open(ui, a);
  const panelA = ui.el('#d-review').innerHTML;
  await ui.fire('#d-review', 'click', ui.panelTarget(panelA, { adopt: 'REQ-1', val: true }));
  await ui.fire('#d-review', 'change', ui.panelTarget(panelA, { req: 'REQ-1', checked: false }));
  const [ad, tg] = posts(ui.calls);
  assert.equal(ad.url, '/api/tasks/A/req-adopt');
  assert.deepEqual(ad.body, { id: 'REQ-1', adopt: true, rev: 4, token: 3 });
  assert.equal(tg.url, '/api/tasks/A/req-toggle');
  assert.deepEqual(tg.body, { id: 'REQ-1', on: false, rev: 4 });

  const ui2 = boot();
  const p = mkTask('P', 5, {
    phase: 'plan_review',
    pendingPlan: { id: 'plan-7', kind: 'plan', items: [], errors: [], notes: '', reason: '', trigger: null },
  });
  p.reqs.draft = null;
  p.reqs.approved = [{ version: 1, at: '2026-12-13T00:00:00.000Z', items: [{ id: 'REQ-1', text: 'P 요구' }], diff: [], revisions: [] }];
  await open(ui2, p);
  await ui2.fire('#d-review', 'click', ui2.panelTarget(ui2.el('#d-review').innerHTML, { review: 'plan-approve' }));
  const [pa] = posts(ui2.calls);
  assert.equal(pa.url, '/api/tasks/P/plan-approve');
  assert.deepEqual(pa.body, { text: '', plan: 'plan-7' });
});

test('수정3차-권고2: 수정안 호출 실패로 막힌 요구 변경에는 "요구 변경 취소" 버튼이 있다', async () => {
  const ui = boot();
  const c = mkTask('C', 2, { phase: 'blocked', blockedFrom: 'intent_revise', blockReason: '에이전트 호출 실패 (요구 수정안)' });
  c.reqs.draft.resume = { phase: 'plan_review', pendingPlan: null };
  c.reqs.draft.pending = { request: '바꿔', status: 'running', token: 2, baseItems: [], proposal: [], changes: [], notes: '' };
  await open(ui, c);
  const alert = ui.el('#d-alert').innerHTML;
  assert.match(alert, /data-act="req-change-cancel"/);
  // 막힘 패널이 그린 작업·초안 번호를 취소 요청에 싣는다 (수정 4차)
  const m = /<div class="panel bad"([^>]*)>/.exec(alert);
  const dataset = {};
  for (const [, k, v] of m[1].matchAll(/data-([\w-]+)="([^"]*)"/g)) dataset[k] = v;
  assert.equal(dataset.rev, '2', '막힘 패널에 초안 번호');
  const holder = { dataset };
  const btn = { dataset: { act: 'req-change-cancel' }, closest: (s) => (s === '[data-task]' ? holder : null) };
  for (const fn of ui.docHandlers.click || []) fn({ target: { closest: (s) => (s === '[data-act]' ? btn : null) } });
  await new Promise((r) => setImmediate(r));
  const [p] = posts(ui.calls);
  assert.equal(p?.url, '/api/tasks/C/req-change-cancel');
  assert.deepEqual(p.body, { rev: 2 });
});

const approvedP = [{ version: 1, at: '2026-12-13T00:00:00.000Z', items: [{ id: 'REQ-1', text: 'P 요구' }], diff: [], revisions: [] }];
/** 머리·막힘 패널 버튼을 누른다 (document 클릭 처리기) */
function clickAct(ui, html, act) {
  const m = /<div class="panel bad"([^>]*)>/.exec(html);
  const dataset = {};
  for (const [, k, v] of m[1].matchAll(/data-([\w-]+)="([^"]*)"/g)) dataset[k] = v;
  const holder = { dataset };
  const btn = { dataset: { act }, closest: (s) => (s === '[data-task]' ? holder : null) };
  for (const fn of ui.docHandlers.click || []) fn({ target: { closest: (s) => (s === '[data-act]' ? btn : null) } });
}

test('M1a-10: 계획 승인 화면은 항목 유형·testFiles를 보이고, 보호 파일 수정 허용 요청을 따로 강조한다', async () => {
  const ui = boot();
  const item = (over) => ({ id: 'T1', title: 'a', kind: 'feature', reqs: ['REQ-1'], acceptance: '', verify: 'node --test', tests: [], testFiles: ['test/a.test.js'], allowProtected: [], ...over });
  const p = mkTask('P', 1, {
    phase: 'plan_review',
    pendingPlan: {
      id: 'plan-1',
      kind: 'plan',
      items: [item(), item({ id: 'T2', kind: 'config', testFiles: [], allowProtected: [{ path: 'package.json', reason: 'test 스크립트에 폴더 추가' }] })],
      errors: [],
      notes: '',
      reason: '',
      trigger: null,
    },
  });
  p.reqs.draft = null;
  p.reqs.approved = approvedP;
  await open(ui, p);
  const html = ui.el('#d-review').innerHTML;
  assert.match(html, /<div class="warnbox" data-protected="1"><b>보호 파일 수정 허용 요청 1건 — 승인하면 이 경로만 고칠 수 있습니다<\/b>/);
  assert.match(html, /<td>T2<\/td><td><code>package\.json<\/code><\/td><td>test 스크립트에 폴더 추가<\/td>/);
  assert.match(html, /<td>feature<\/td>/);
  assert.match(html, /<code>test\/a\.test\.js<\/code>/);

  const ui2 = boot();
  const q = mkTask('Q', 1, { phase: 'plan_review', pendingPlan: { ...p.pendingPlan, items: [item()] } });
  q.reqs.draft = null;
  q.reqs.approved = approvedP;
  await open(ui2, q);
  assert.doesNotMatch(ui2.el('#d-review').innerHTML, /warnbox/, '허용 요청이 없으면 강조 상자도 없음');
});

test('M1a-11: 진행 불가로 막힌 작업은 사유와 함께 그대로 재시도·요구 변경·재계획 요청 버튼을 보인다', async () => {
  const ui = boot();
  const t = mkTask('B', 1, { phase: 'blocked', blockedFrom: 'running', blockKind: 'agent', blockItem: 'T1', blockReason: 'T1 진행 불가 — 에이전트: 요구가 모순', config: { maxFailures: 3 } });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  const html = ui.el('#d-alert').innerHTML;
  assert.match(html, /진행 불가 — 에이전트가 멈춤을 요청함 \(실패로 세지 않음\)/);
  assert.match(html, /요구가 모순/);
  assert.match(html, /data-act="resume">그대로 재시도/);
  assert.match(html, /data-act="req-change"/);
  assert.match(html, /data-act="block-replan"/);
  clickAct(ui, html, 'block-replan');
  await flush();
  const [p] = posts(ui.calls);
  assert.equal(p.url, '/api/tasks/B/block-replan');
});

test('M1a-13·14: 비용 — 상한이 없으면 "상한 없음", 항목별 호출 수와 비용을 보이고, 상한에 막히면 상한을 바꿔 보낼 수 있다', async () => {
  const ui = boot();
  const items = [{ id: 'T1', title: 'a', kind: 'chore', reqs: ['REQ-1'], stage: 'implement', marks: {}, fails: {}, failures: 0, calls: 3, costUsd: 0.125 }];
  const t = mkTask('C', 1, { phase: 'running', items, config: { maxFailures: 3, maxItemUsd: '', maxTaskUsd: '' }, costUsd: 0.2 });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  assert.match(ui.el('#d-head').innerHTML, /비용 \$0\.20 · 비용 상한 없음/);
  const m = ui.el('#d-matrix').innerHTML;
  assert.match(m, /<th>호출<\/th><th>비용 <span class="muted">\/ 상한 없음<\/span><\/th>/);
  assert.match(m, /<td class="c">3<\/td><td class="c">\$0\.13<\/td>/);

  const ui2 = boot();
  const b = mkTask('D', 1, {
    phase: 'blocked',
    blockedFrom: 'running',
    blockKind: 'budget',
    blockItem: 'T1',
    blockReason: '비용 상한에 닿아 구현 호출을 하지 않음',
    items,
    config: { maxFailures: 3, maxItemUsd: 0.1, maxTaskUsd: '' },
  });
  b.reqs.draft = null;
  b.reqs.approved = approvedP;
  await open(ui2, b);
  assert.match(ui2.el('#d-head').innerHTML, /상한 항목 \$0\.10 · 작업 상한 없음/);
  const html = ui2.el('#d-alert').innerHTML;
  assert.match(html, /비용 상한에 닿음 — 다음 호출을 하지 않음/);
  assert.match(html, /id="bg-item"[^>]*value="0\.1"/);
  ui2.el('#bg-item').value = '0.5';
  ui2.el('#bg-task').value = '';
  clickAct(ui2, html, 'budget');
  await flush();
  const [p] = posts(ui2.calls);
  assert.equal(p.url, '/api/tasks/D/budget');
  assert.deepEqual(p.body, { maxItemUsd: '0.5', maxTaskUsd: '' });
});

test('M1a-4③: 변경 검사 위반 기록을 계획 버전·항목·단계와 함께 보인다', async () => {
  const ui = boot();
  const t = mkTask('V', 1, {
    phase: 'running',
    violations: [{ at: '2026-12-13T00:00:00.000Z', item: 'T1', stage: 'implement', plan: 1, list: [{ kind: 'protected', file: 'package.json', restore: true }] }],
  });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  t.plan = { version: 2, history: [] };
  await open(ui, t);
  const html = ui.el('#d-violations').innerHTML;
  assert.match(html, /계획 v1 · T1 · 구현/);
  assert.match(html, /<code>package\.json<\/code> — 보호 파일 → 되돌림/);
});

test('수정4차-2: 의도 패널의 "요구 변경 취소"는 그 패널의 초안 번호를 보낸다', async () => {
  const ui = boot();
  const a = mkTask('A', 6);
  a.reqs.draft.resume = { phase: 'plan_review', pendingPlan: null };
  a.reqs.approved = [{ version: 1, at: '2026-12-13T00:00:00.000Z', items: [{ id: 'REQ-1', text: 'A 요구' }], diff: [], revisions: [] }];
  await open(ui, a);
  const html = ui.el('#d-review').innerHTML;
  assert.match(html, /data-review="req-change-cancel"/);
  await ui.fire('#d-review', 'click', ui.panelTarget(html, { review: 'req-change-cancel' }));
  const [p] = posts(ui.calls);
  assert.equal(p.url, '/api/tasks/A/req-change-cancel');
  assert.deepEqual(p.body, { rev: 6 });
});

test('M2-9: 수락 대기 화면은 검증 제한을 보이고 수락·반려를 보낸다. 검증본·미완료 패치를 열고 내려받고 가져올 수 있다', async () => {
  const ui = boot();
  const t = mkTask('C', 1, {
    phase: 'accept_review',
    verifyLimit: '케이스 단위 실패→통과 확인은 아직 없음(검증 제한)',
    workspace: { path: '/data/work/C', startTree: 'aaa' },
    checkpoints: [
      { n: 1, item: 'T1', at: '2026-12-13T00:00:00.000Z', files: [{ status: 'A', path: 'a.js' }], filesAll: [] },
      { n: 2, item: 'T2', at: '2026-12-13T00:00:01.000Z', files: [{ status: 'A', path: 'b.js' }], filesAll: [] },
    ],
    partials: [{ n: 1, item: 'T3', reason: 'abort', base: 2, files: [{ status: 'M', path: 'a.js' }] }],
    imports: [],
    late: [{ at: '2026-12-13T00:00:02.000Z', stage: 'implement', call: 'C:2.5', attempt: 2, current: 3, summary: '늦은 성공' }],
  });
  await open(ui, t);
  const panel = ui.el('#d-review').innerHTML;
  assert.match(panel, /사용자 수락 대기/);
  assert.match(panel, /케이스 단위 실패→통과 확인은 아직 없음\(검증 제한\)/);
  const h = ui.el('#d-handoff').innerHTML;
  assert.match(h, /href="\/api\/tasks\/C\/checkpoints\/2\/patch"/, '검증본 패치 내려받기');
  assert.match(h, /href="\/api\/tasks\/C\/partials\/1\/patch"/, '미완료 패치 내려받기');
  assert.match(h, /data-view="checkpoint:1:item"/);
  assert.match(h, /data-act="import"/, '가져오기');
  assert.match(h, /늦은 응답 1건/);
  assert.doesNotMatch(h, /data-act="cleanup"/, '끝나지 않은 작업은 정리 버튼 없음');

  // diff 열기
  await ui.fire('#d-handoff', 'click', { closest: (s) => (s === '[data-view]' ? { dataset: { view: 'checkpoint:2:item' } } : null) });
  await ui.respond('GET', '/api/tasks/C/checkpoints/2?scope=item', { files: [{ status: 'A', path: 'b.js' }], diff: 'diff --git a/b.js b/b.js' });
  assert.match(ui.el('#d-diff').innerHTML, /diff --git a\/b\.js/);

  // 가져오기: 고른 검증본·방식으로
  ui.el('#imp-cp').value = '1';
  ui.el('#imp-mode').value = 'branch';
  const holder = { dataset: { task: 'C' } };
  const btn = { dataset: { act: 'import' }, closest: (s) => (s === '[data-task]' ? holder : null) };
  for (const fn of ui.docHandlers.click) fn({ target: { closest: (s) => (s === '[data-act]' ? btn : null) } });
  await flush();
  assert.deepEqual(posts(ui.calls).at(-1).body, { checkpoint: '1', mode: 'branch', cleanup: false });
  await ui.respond('POST', '/api/tasks/C/import', t);

  // 수락
  await ui.fire('#d-review', 'click', ui.panelTarget(panel, { review: 'accept' }));
  assert.equal(posts(ui.calls).at(-1).url, '/api/tasks/C/accept');
});

test('수정1-6: 수락 대기 안내는 마지막 가져오기 기록에 맞춰 원본 작업 트리 적용·전용 브랜치 인계 상태를 보인다', async () => {
  const base = { phase: 'accept_review', verifyLimit: 'x', workspace: { path: '/w', startTree: 'a' }, checkpoints: [{ n: 1, item: 'T1', files: [], filesAll: [] }, { n: 2, item: 'T2', files: [], filesAll: [] }], partials: [] };
  const cases = [
    [[], /원본에는 아직 아무것도 쓰지 않았습니다/, /적용함|인계함/],
    [[{ mode: 'patch', checkpoint: 2, item: 'T2', at: '2026-12-13T00:00:00.000Z' }], /원본 작업 트리에 검증본 2\(T2\)까지 적용함/, /아직 아무것도/],
    [[{ mode: 'branch', checkpoint: 1, item: 'T1', branch: 'logpose/D', at: '2026-12-13T00:00:00.000Z' }], /원본 작업 트리는 그대로입니다 · 브랜치 logpose\/D에 검증본 1\(T1\)까지 인계함/, /아직 아무것도/],
  ];
  for (const [imports, yes, no] of cases) {
    const ui = boot();
    await open(ui, mkTask('D', 1, { ...base, imports }));
    const panel = ui.el('#d-review').innerHTML;
    assert.match(panel, yes);
    assert.doesNotMatch(panel, no);
  }
});

test('수정1-3: 중단이 자식 종료를 확인하지 못해 멈추면 사유와 다시 확인 버튼을 보인다', async () => {
  const ui = boot();
  await open(ui, mkTask('E', 1, { phase: 'aborting', active: false, abortWait: { reason: '자식 프로세스 그룹 12(agent)의 종료를 확인하지 못함' } }));
  const h = ui.el('#d-head').innerHTML;
  assert.match(h, /중단을 마치지 못함:.*종료를 확인하지 못함/s);
  assert.match(h, /data-act="abort"[^>]*>중단 다시 확인/);
});

test('수정2-3: 늦은 응답 기록 중 서명이 확인되지 않은 기록과 기록 파일 문제를 드러내고, 예전 기록은 따로 표시한다', async () => {
  const ui = boot();
  const t = mkTask('F', 1, {
    phase: 'aborted',
    workspace: { path: '/w', startTree: 'a' },
    checkpoints: [],
    partials: [],
    imports: [],
    late: [
      { at: '2026-12-13T00:00:00.000Z', stage: 'implement', attempt: 1, current: 2, verified: true },
      { at: '2026-12-13T00:00:01.000Z', stage: 'implement', forged: true, verified: false },
      { at: '2026-12-13T00:00:02.000Z', stage: 'verify', attempt: 1, current: 2, legacy: true, verified: false },
    ],
    lateProblems: [{ name: 'late.abcd1234.jsonl', message: '2번째 줄의 서명·순서가 맞지 않음 (앱 밖 추가·변경)' }],
  });
  await open(ui, t);
  const h = ui.el('#d-handoff').innerHTML;
  assert.match(h, /기록 문제 1건/);
  assert.match(h, /late\.abcd1234\.jsonl 2번째 줄의 서명·순서가 맞지 않음/);
  assert.equal((h.match(/data-late-unverified="1"/g) || []).length, 1, '서명 없는 새 기록 1건만 경고');
  assert.match(h, /예전 기록\(서명 없음\)/);
});

test('수정3-1: 가져오기는 끝났지만 함께 요청한 정리가 실패했으면 두 결과를 함께 보인다', async () => {
  const ui = boot();
  const t = mkTask('G', 1, {
    phase: 'accepted',
    workspace: { path: '/w', startTree: 'a' },
    checkpoints: [{ n: 1, item: 'T1', tree: 'b', at: '2026-12-13T00:00:00.000Z' }],
    partials: [],
    imports: [{ at: '2026-12-13T00:00:01.000Z', checkpoint: 1, item: 'T1', mode: 'patch', files: [{ status: 'A', path: 'a.js' }], cleanup: { ok: false, error: 'EBUSY (모의)' } }],
    late: [],
  });
  await open(ui, t);
  const h = ui.el('#d-handoff').innerHTML;
  assert.match(h, /data-import-cleanup-failed="1"[^>]*>가져오기는 끝남 — 함께 요청한 정리 실패: EBUSY/);
});

// ───────────── M1b ─────────────

/** 브라우저 FormData처럼 get만 흉내 낸다 (체크된 체크박스 = 'on', 없으면 null) */
const form = (o) => ({ get: (k) => (k in o ? o[k] : null) });

test('M1b-1: 새 작업 화면은 프로필·테스트 실행 경로·타입 검사를 설정으로, 프로필 승인과 빠진 검사의 사유를 승인 기록으로 보낸다', () => {
  const ui = boot();
  const body = ui.ctx.newTaskBody(
    form({ repo: '/r', title: '', request: 'x', profile: 'node', testAll: 'node --test', testDir: 'test/', lint: '', waiveLint: ' 린트 도입 전 ', typecheck: '', approveProfile: 'on', maxFailures: '3' }),
  );
  assert.equal(body.config.profile, 'node');
  assert.equal(body.config.testDir, 'test/');
  assert.equal(body.config.typecheckOn, false);
  assert.equal('testReport' in body.config, false, '예전 판정 방식 칸은 없음');
  assert.equal(body.approveProfile, true);
  assert.deepEqual(JSON.parse(JSON.stringify(body.waivers)), [{ check: 'lint', reason: '린트 도입 전' }]);
  // 승인 체크를 안 하면 false를 보낸다 (서버가 거절)
  assert.equal(ui.ctx.newTaskBody(form({ profile: 'node', testAll: 'node --test' })).approveProfile, false);
  // 프로필 없음은 승인·예외를 보내지 않는다
  const plain = ui.ctx.newTaskBody(form({ profile: '', testAll: 'npm test', typecheckOn: 'on' }));
  assert.equal(plain.approveProfile, undefined);
  assert.equal(plain.config.typecheckOn, true);
});

test('M1b-6: 기존 실패로 막히면 다시 측정과, 사유를 적은 예외 승인(prefail-waive)을 보낸다', async () => {
  const ui = boot();
  const t = mkTask('P', 1, {
    phase: 'blocked',
    blockedFrom: 'running',
    blockKind: 'prefail',
    blockItem: 'T1',
    blockReason: '막힘: T1 시작 때 이미 실패하던 케이스 1건 (기존 실패, 기본 차단):\n- test/other.test.js › other · 단언 실패 · test/other.test.js:4',
  });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  const h = ui.el('#d-alert').innerHTML;
  assert.match(h, /기존 실패 — 항목 시작 때 이미 실패하던 케이스/);
  assert.match(h, /test\/other\.test\.js:4/);
  assert.match(h, /data-act="resume">다시 측정/);
  assert.match(h, /data-act="prefail-waive"/);
  ui.el('#pf-reason').value = '다른 팀 소관';
  const holder = { dataset: { task: 'P' } };
  const btn = { dataset: { act: 'prefail-waive' }, closest: (s) => (s === '[data-task]' ? holder : null) };
  for (const fn of ui.docHandlers.click) fn({ target: { closest: (s) => (s === '[data-act]' ? btn : null) } });
  await flush();
  const p = posts(ui.calls).at(-1);
  assert.equal(p.url, '/api/tasks/P/prefail-waive');
  assert.deepEqual(p.body, { text: '다른 팀 소관' });
});

test('M1b-9: 케이스 단위 판정이 적용된 작업의 수락 화면은 검증 제한을 보이지 않고 판정 근거를 유형별로 센다', async () => {
  const ui = boot();
  const base = { phase: 'accept_review', workspace: { path: '/w', startTree: 'a' }, checkpoints: [], partials: [], imports: [] };
  await open(ui, mkTask('Q', 1, { ...base, verifyLimit: null, evidence: { 'fail-to-pass': 2, 'same-before-after': 1, 'check-command': 0, 'existing-result': 1, 'no-case': 0, limits: 0 } }));
  const panel = ui.el('#d-review').innerHTML;
  assert.doesNotMatch(panel, /검증 제한/);
  assert.match(panel, /판정 근거:<\/b> 실패 재현 → 통과 2 · 변경 전후 같은 케이스 통과 1 · 기존 검사 결과 연결 1/);
  // 예외를 승인했으면 그 내용을 검증 제한으로 보인다
  const ui2 = boot();
  await open(ui2, mkTask('R', 1, { ...base, verifyLimit: '린트 없음 — 사유: 린트 도입 전 저장소', evidence: { 'fail-to-pass': 1, limits: 1 } }));
  assert.match(ui2.el('#d-review').innerHTML, /검증 제한:<\/b> 린트 없음 — 사유: 린트 도입 전 저장소/);
});

test('M1b-7: 진행표는 실패 재현 단계와, 실패의 케이스 분류·위치·규칙·해결법을 보인다', async () => {
  const ui = boot();
  const item = {
    id: 'T1',
    title: 'slugify',
    kind: 'feature',
    reqs: ['REQ-1'],
    stage: 'implement',
    marks: { red: 'ok' },
    fails: { lint: 1 },
    failures: 1,
    lastFailure: {
      stage: 'lint',
      message: '린트 실패 2회',
      cases: [{ file: 'test/s.test.js', name: 'slugify > lower', status: 'fail', why: 'AssertionError', diag: { file: 'test/s.test.js', line: 7, col: 3, rule: 'ERR_ASSERTION', message: '', hint: "expected: 'a-b' · actual: 'A-b'", hintKind: 'values' } }],
      diags: [{ file: 'slugify.js', line: 2, col: 3, rule: 'no-var', message: 'Unexpected var', hint: 'var 대신 const를 쓴다' }],
    },
  };
  const t = mkTask('M', 1, { phase: 'running', items: [item], plan: { version: 1, history: [] } });
  t.reqs.draft = null;
  await open(ui, t);
  const m = ui.el('#d-matrix').innerHTML;
  assert.match(m, /<th>실패 재현<\/th><th>구현<\/th>/);
  assert.match(m, /test\/s\.test\.js › slugify &gt; lower — <b>단언 실패<\/b>/);
  assert.match(m, /test\/s\.test\.js:7:3 · ERR_ASSERTION — 기대·실제: expected: &#39;a-b&#39; · actual: &#39;A-b&#39;/);
  assert.match(m, /slugify\.js:2:3 · no-var · Unexpected var — 해결법: var 대신 const를 쓴다/);
});

test('M1b 수정1-7: 계획·재계획 승인 표는 케이스 판정 항목의 지정 케이스(파일 › 전체 이름)와 테스트 준비가 쓸 수 있는 승인 경로를 보인다', async () => {
  const feature = {
    id: 'T1',
    kind: 'feature',
    title: '기능',
    reqs: ['REQ-1'],
    acceptance: 'a',
    verify: '',
    testFiles: [],
    tests: [],
    testCases: [{ file: 'test/feature.test.mjs', name: 'feature > gets result' }],
    allowProtected: [],
  };
  for (const kind of ['plan', 'replan']) {
    const ui = boot();
    const t = mkTask('K', 1, {
      phase: 'plan_review',
      config: { maxFailures: 3, profile: 'node' },
      pendingPlan: { id: 'plan-1', kind, items: [feature], errors: [], notes: '', reason: 'r', trigger: kind === 'replan' ? { reason: 'x' } : null },
    });
    t.reqs.draft = null;
    t.reqs.approved = [{ version: 1, at: '2026-12-13T00:00:00.000Z', items: [{ id: 'REQ-1', text: 'K 요구' }], diff: [], revisions: [] }];
    await open(ui, t);
    const h = ui.el('#d-review').innerHTML;
    assert.match(h, /<th>검증 대상<\/th>/, kind);
    assert.match(h, /<code>test\/feature\.test\.mjs › feature &gt; gets result<\/code>/, `${kind}: 지정 케이스`);
    assert.match(h, /케이스 판정 — 앱이 실행 인수를 만듦/);
    assert.match(h, /테스트 준비가 쓸 수 있는 파일[\s\S]*<code>test\/feature\.test\.mjs<\/code>/, `${kind}: 준비 단계 승인 경로`);
  }
});

// ───────────── M3: 요구별 진척·결과·항목 피드백·후속 제안·시도 기록·수락·F8 화면 ─────────────

/** 문서 클릭 처리기(data-act 버튼)를 부른다: holder = data-task를 가진 부모, extra = 버튼의 dataset */
async function clickDocAct(ui, taskId, act, extra = {}) {
  const holder = { dataset: { task: taskId } };
  const btn = { dataset: { act, ...extra }, closest: (s) => (s === '[data-task]' ? holder : null) };
  for (const fn of ui.docHandlers.click || []) fn({ target: { closest: (s) => (s === '[data-act]' ? btn : null) } });
  await flush();
}
const f8Blank = { noException: { total: 0, accepted: 0, rejected: 0, unconfirmed: 0, pending: 0, streak: 0 }, withException: { total: 0, accepted: 0, rejected: 0, unconfirmed: 0, pending: 0 }, manualFindings: [], threshold: 20, suggest: false, autoSwitch: false };

test('M3 화면: 요구별 진척(상태·연결 항목·검증본·케이스 증거), 결과 구분 집계, 항목 결과 열', async () => {
  const ui = boot();
  const items = [{ id: 'T1', title: 'slug', kind: 'feature', reqs: ['REQ-1'], stage: 'done', marks: {}, fails: {}, failures: 1, calls: 2, costUsd: 0.02, outcome: { key: 'pass', ko: '통과' } }];
  const t = mkTask('M', 1, {
    phase: 'accept_review',
    items,
    reqProgress: [
      {
        id: 'REQ-1',
        text: 'slug 요구',
        version: 2,
        status: 'pass',
        statusKo: '통과',
        unconfirmed: false,
        items: [{ id: 'T1', title: 'slug', kind: 'feature', stage: 'done', outcome: { key: 'pass', ko: '통과' }, checkpoint: { n: 3, tree: 'a'.repeat(40), commit: 'b'.repeat(40), current: true }, cases: { red: ['c1'], green: ['c1'], recheck: [] }, evidence: { type: 'fail-to-pass' } }],
      },
    ],
    results: { pass: 1, limited: 0, exceptions: { refactor: 0, config: 2, satisfied: 0 }, failingNow: 0, failures: 1, skipped: 3, pending: 0, active: 0, calls: 2, costUsd: 0.02 },
    acceptCheck: { mode: 'exceptions', exceptions: [{ kind: 'req-change', text: '작업 중 요구가 바뀜 (요구 v1 → v2)' }] },
    f8: f8Blank,
  });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  const p = ui.el('#d-progress').innerHTML;
  assert.match(p, /<th>요구 <span class="muted">\(v2\)<\/span><\/th>/);
  assert.match(p, /<span class="st pass">통과<\/span>/);
  assert.match(p, /검증본 3 <span class="muted">tree <code>aaaaaaaa<\/code> · commit <code>bbbbbbbb<\/code>/);
  assert.match(p, /변경 전 c1 → 통과 c1/);
  const r = ui.el('#d-results').innerHTML;
  assert.match(r, /통과 1/);
  assert.match(r, /실패 중 0 \(누적 실패 1\)/);
  assert.match(r, /생략 단계 3/);
  assert.match(r, /예외 · 설정 2/);
  assert.match(r, /호출 2 · \$0\.02/);
  assert.match(ui.el('#d-matrix').innerHTML, /<th>결과<\/th>/);
  assert.match(ui.el('#d-matrix').innerHTML, /data-outcome="pass">통과</);
  // 수락 화면: 수락 방식과 보류 예외
  const rv = ui.el('#d-review').innerHTML;
  assert.match(rv, /수락 방식: 예외만 확인 — 예외 1건이라 사용자 판단까지 보류/);
  assert.match(rv, /<b>요구 변경<\/b> — 작업 중 요구가 바뀜/);
});

test('M3 화면: 자동 완료(사용자 미확인) 작업은 나중에 확인해 수락·반려할 수 있고, F8 집계와 수동 확인에서만 발견한 문제를 보인다', async () => {
  const ui = boot();
  const f8 = { ...f8Blank, noException: { total: 3, accepted: 1, rejected: 1, unconfirmed: 1, pending: 0, streak: 1 }, manualFindings: [{ task: 'Z', title: '작업 Z', at: '2026-12-14T00:00:00Z', reason: '대문자 약어 누락' }] };
  const t = mkTask('U', 1, { phase: 'done', acceptance: { decision: 'auto', unconfirmed: true, at: '2026-12-14T01:02:03.000Z' }, acceptCheck: { mode: 'exceptions', exceptions: [] }, f8, config: { maxFailures: 3, acceptMode: 'exceptions' } });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  const rv = ui.el('#d-review').innerHTML;
  assert.match(rv, /자동 완료 — 사용자 미확인/);
  await ui.fire('#d-review', 'click', ui.panelTarget(rv.replace('class="panel"', 'class="panel attn"'), { review: 'reject' }));
  const [post] = posts(ui.calls);
  assert.equal(post.url, '/api/tasks/U/reject');
  const f = ui.el('#d-f8').innerHTML;
  assert.match(f, /<tr><td>예외 없음<\/td><td>3<\/td><td>1<\/td><td>1<\/td><td>1<\/td><td>0<\/td><td>1<\/td><\/tr>/);
  assert.match(f, /대문자 약어 누락/);
  assert.match(f, /자동으로 바꾸지 않습니다/);
  assert.match(f, /이 작업의 수락 방식: 예외만 확인/);
});

test('M3 화면: 항목 피드백 대상 고르기, 후속 제안 채택·접기 요청, 시도 기록의 버전·검사 코드·로그', async () => {
  const ui = boot();
  const items = [
    { id: 'T1', title: 'a', kind: 'chore', reqs: ['REQ-1'], stage: 'done', marks: {}, fails: {}, failures: 0 },
    { id: 'T2', title: 'b', kind: 'chore', reqs: ['REQ-1'], stage: 'implement', marks: {}, fails: {}, failures: 0 },
  ];
  const runs = [
    { attempt: 1, at: '2026-12-14T00:00:00Z', why: '작업 생성', reqVersion: 0, planVersion: 0, calls: 1, costUsd: 0.01, logs: [], checkpoints: [], summaries: [] },
    {
      attempt: 2,
      at: '2026-12-14T00:01:00Z',
      why: '계획 v1 승인',
      reqVersion: 1,
      planVersion: 1,
      calls: 1,
      costUsd: 0.01,
      logs: [{ at: '2026-12-14T00:01:01Z', kind: 'gate', stage: 'verify', item: 'T1', cmd: 'true', code: 0, status: 'ok', tree: 'c'.repeat(40), log: '0002-T1-verify.log' }],
      checkpoints: [{ n: 1, item: 'T1', tree: 'c'.repeat(40), commit: 'd'.repeat(40) }],
      summaries: [{ item: 'T1', stage: 'implement', text: 'a를 씀' }],
    },
  ];
  const t = mkTask('F', 1, {
    phase: 'running',
    items,
    runs,
    feedback: [{ at: 'x', text: 'T2는 짧게', item: 'T2', consumed: false }],
    followups: [{ id: 'F-1', text: '캐시', status: 'proposed', item: 'T1', stage: 'implement' }],
    f8: f8Blank,
  });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  assert.equal(ui.el('#fb-item').innerHTML, '<option value="">작업 전체</option><option value="T2">항목 T2</option>', '끝나지 않은 항목만');
  assert.match(ui.el('#d-feedback').innerHTML, /T2 항목<\/span> T2는 짧게 <span class="muted">— 대기 중 — T2의 다음 호출에 전달/);
  // 피드백 보내기: 항목을 골랐으면 item을 함께
  const form = { text: { value: '여기는 이렇게' }, item: { value: 'T2' } };
  await ui.fire('#form-feedback', 'submit', form);
  let p = posts(ui.calls).at(-1);
  assert.equal(p.url, '/api/tasks/F/feedback');
  assert.deepEqual(p.body, { text: '여기는 이렇게', item: 'T2' });
  p.respond(t);
  await flush();
  // 후속 제안
  const fu = ui.el('#d-followups').innerHTML;
  assert.match(fu, /<b>F-1<\/b> 캐시 <span class="muted">— T1 구현 · 미결정/);
  assert.match(fu, /data-act="followup-adopt" data-id="F-1"/);
  await clickDocAct(ui, 'F', 'followup-adopt', { id: 'F-1' });
  p = posts(ui.calls).at(-1);
  assert.equal(p.url, '/api/tasks/F/followup-adopt');
  assert.deepEqual(p.body, { id: 'F-1' });
  // 시도 기록
  const rr = ui.el('#d-runs').innerHTML;
  assert.match(rr, /시도 2 · 계획 v1 승인 · 시작 때 요구 v1 · 계획 v1 · 호출 1/);
  assert.match(rr, /검증본<\/b> 1 \(T1\) tree <code>cccccccc<\/code> · commit <code>dddddddd<\/code>/);
  assert.match(rr, /<button data-log="0002-T1-verify\.log">열기<\/button>/);
  assert.match(rr, /T1 · 구현: a를 씀/);
});

test('M3 수정1: 결과 집계의 작업 전체 검증 제한, 시도 로그별 요구·계획 버전, 보류된 항목 의견 표시', async () => {
  const ui = boot();
  const items = [{ id: 'T1', title: 'a', kind: 'feature', reqs: ['REQ-1'], stage: 'done', marks: {}, fails: {}, failures: 0 }];
  const runs = [
    {
      attempt: 1,
      at: '2026-12-14T00:00:00Z',
      why: '작업 생성',
      reqVersion: 0,
      planVersion: 0,
      calls: 2,
      costUsd: 0.02,
      logs: [{ at: '2026-12-14T00:00:01Z', kind: 'agent', stage: 'plan', item: null, status: 'ok', reqVersion: 1, planVersion: 0, planFor: 1, log: '0001-task-plan-agent.log' }],
      checkpoints: [],
      summaries: [],
    },
  ];
  const t = mkTask('V', 1, {
    phase: 'accept_review',
    items,
    runs,
    feedback: [{ at: 'x', text: '표로', item: 'T2', consumed: false, held: { at: 'y', reason: '같은 ID의 항목이 다른 요구·유형으로 바뀜' } }],
    results: { pass: 1, limited: 0, exceptions: { refactor: 0, config: 0, satisfied: 0 }, failingNow: 0, failures: 0, skipped: 1, pending: 0, active: 0, calls: 1, costUsd: 0.01, taskLimit: { limited: true, text: '린트 없음', items: 1 } },
    f8: f8Blank,
  });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  const r = ui.el('#d-results').innerHTML;
  assert.match(r, /data-task-limit="1"/);
  assert.match(r, /작업 전체 검증 제한: 린트 없음 — 완료 항목 1개 모두 해당/);
  assert.match(r, /항목 검증 제한 0/);
  const rr = ui.el('#d-runs').innerHTML;
  assert.match(rr, /시작 때 요구 v0 · 계획 v0/);
  assert.match(rr, /<td class="nw" data-ver="1">요구 v1 · 계획안 v1<\/td>/);
  assert.match(ui.el('#d-feedback').innerHTML, /전달 보류 — 같은 ID의 항목이 다른 요구·유형으로 바뀜/);
});

test('M4 화면: 머리에 문서 양식·산출 경로·문서 검사 결과, 수락 보류 예외에 요구·구현 불일치', async () => {
  const ui = boot();
  const t = mkTask('D', 1, {
    phase: 'accept_review',
    config: { maxFailures: 3, docTemplate: 'aspice-sads-suds', docOutput: 'docs/aspice/add' },
    docSet: { name: 'aspice-sads-suds', title: 'ASPICE SADS·SUDS', files: [{ id: 'sads', path: 'docs/aspice/add/SADS.md' }, { id: 'suds', path: 'docs/aspice/add/SUDS.md' }] },
    docCheck: { ok: true, problems: [], files: [] },
    docMismatches: [{ req: 'REQ-1', detail: '음수 거절 없음' }],
    acceptCheck: { mode: 'exceptions', exceptions: [{ kind: 'doc-mismatch', text: '문서 단계 에이전트가 요구와 구현이 다르다고 보고함 1건 — REQ-1: 음수 거절 없음' }] },
    f8: f8Blank,
  });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  await open(ui, t);
  const head = ui.el('#d-head').innerHTML;
  assert.match(head, /data-doc="aspice-sads-suds"/);
  assert.match(head, /<code>docs\/aspice\/add\/SADS\.md<\/code>, <code>docs\/aspice\/add\/SUDS\.md<\/code>/);
  assert.match(head, /문서 검사 통과/);
  assert.match(head, /요구·구현 불일치 보고 1건/);
  assert.match(ui.el('#d-review').innerHTML, /<b>요구·구현 불일치<\/b> — 문서 단계 에이전트가/);
  // 실패한 검사는 사유를 머리에 보인다
  const ui2 = boot();
  const f = mkTask('E', 1, { phase: 'blocked', blockReason: '문서 검사 3회 실패', docSet: t.docSet, docCheck: { ok: false, problems: [{ file: 'docs/aspice/add/SUDS.md', text: '파일이 없음' }] } });
  await open(ui2, f);
  assert.match(ui2.el('#d-head').innerHTML, /문서 검사 실패 1건[\s\S]*docs\/aspice\/add\/SUDS\.md: 파일이 없음/);
  // 양식이 없는 작업은 문서 줄이 없다
  const ui3 = boot();
  await open(ui3, mkTask('F', 1));
  assert.doesNotMatch(ui3.el('#d-head').innerHTML, /data-doc/);
});

test('M4 화면: 새 작업의 문서 양식 목록 — 세트는 제목과 산출 파일, 잘못된 세트는 사유와 함께 고를 수 없음', async () => {
  const ui = boot();
  await ui.fire('#btn-new', 'click');
  await ui.respond('GET', '/api/templates', [
    { name: 'aspice-sads-suds', title: 'ASPICE SADS·SUDS', legacy: false, out: { kind: 'dir', example: 'docs/aspice/<모듈>' }, files: [{ path: '{out}/SADS.md' }, { path: '{out}/SUDS.md' }] },
    { name: 'broken', title: 'broken', error: '양식 broken: 필수 섹션(sections)이 없음' },
    { name: 'tech-note.md', title: 'tech-note.md', legacy: true, out: { kind: 'file' }, files: [{ path: '{out}' }] },
  ]);
  const html = ui.el('#form-new [name=docTemplate]').innerHTML;
  assert.match(html, /<option value="">문서화 안 함<\/option>/);
  assert.match(html, /<option value="aspice-sads-suds">ASPICE SADS·SUDS \(2파일: \{out\}\/SADS\.md, \{out\}\/SUDS\.md\)<\/option>/);
  assert.match(html, /<option value="broken" disabled>broken — 쓸 수 없음: 양식 broken: 필수 섹션/);
  assert.match(html, /<option value="tech-note\.md">tech-note\.md<\/option>/);
});

// ───────── M5: 교차 검토 판정 · 제약 기록 ─────────
const verdict = (over = {}) => ({ n: 1, tree: 'a'.repeat(40), checkpoint: 1, backend: 'codex', model: 'gpt-6.2-astra', required: true, kind: 'pass', reason: '요구대로', summary: '요구대로', dissents: [], attempts: [{ kind: 'pass', reason: '요구대로' }], blocked: false, unreviewed: null, dissentAccepted: null, expired: false, ...over });
// 서버의 reviewState처럼: 지금 판정이 미해결 유효한 이견이면 openDissent (수정 1차 차단 1)
const reviewOf = (current) => ({ enabled: true, backend: 'codex', model: 'gpt-6.2-astra', required: true, current, openDissent: current?.kind === 'valid' && !current.dissentAccepted && !current.expired ? current : null, history: current ? [current] : [], unreviewed: [], costUsd: 0 });
const acceptTask = (id, current, over = {}) => {
  const t = mkTask(id, 1, { phase: 'accept_review', acceptCheck: { mode: 'all', exceptions: [] }, f8: f8Blank, review: reviewOf(current), ...over });
  t.reqs.draft = null;
  t.reqs.approved = approvedP;
  return t;
};

test('M5 화면: 수락 화면에 교차 검토 판정 — 유효한 이견은 수락을 막고 "이견 수용", 필수 검토 막힘은 "다시 검토"·"미검토로 수락"', async () => {
  // 유효한 이견: 근거 위치와 근거 무효 이견을 함께 보이고, 수락 버튼은 꺼짐
  const ui = boot();
  const dissents = [
    { file: 'add.js', line: 2, quote: 'return a + b;', issue: '문자열을 이어 붙임', req: 'REQ-1', valid: true, why: 'add.js:2' },
    { file: 'lib/x.js', line: 1, quote: 'x()', issue: '없는 파일', req: '', valid: false, why: '변경본에 없는 파일' },
  ];
  await open(ui, acceptTask('V', verdict({ kind: 'valid', reason: '유효한 이견 1건 (근거 무효 1건)', dissents })));
  const rv = ui.el('#d-review').innerHTML;
  assert.match(rv, /data-review-state="valid"/);
  assert.match(rv, /교차 검토 codex:gpt-6\.2-astra \(필수\) — 유효한 이견/);
  assert.match(rv, /<code>add\.js:2<\/code> <span class="fail">유효<\/span>/);
  assert.match(rv, /근거 무효 — 변경본에 없는 파일/);
  assert.match(rv, /data-review-hold="1"/);
  assert.match(rv, /data-review="accept" disabled/);
  assert.match(rv, /data-review="review-accept"/);
  assert.doesNotMatch(rv, /data-review="review-waive"/);
  ui.el('#rv-text').value = '호출부에서 막음';
  await ui.fire('#d-review', 'click', ui.panelTarget(rv, { review: 'review-accept' }));
  const [p] = posts(ui.calls);
  assert.equal(p.url, '/api/tasks/V/review-accept');
  assert.deepEqual(p.body, { text: '호출부에서 막음' });

  // 필수 검토 막힘: 다시 검토·미검토로 수락
  const ui2 = boot();
  await open(ui2, acceptTask('B', verdict({ kind: 'unavailable', reason: '검토 시간 초과 (600초)', blocked: true, attempts: [{ kind: 'unavailable', reason: '검토 시간 초과' }, { kind: 'unavailable', reason: '검토 시간 초과' }] })));
  const b = ui2.el('#d-review').innerHTML;
  assert.match(b, /필수 검토 막힘/);
  assert.match(b, /data-review="accept" disabled/);
  assert.match(b, /data-review="review-retry"/);
  assert.match(b, /data-review="review-waive"/);
  assert.match(b, /시도 2회/);
  await ui2.fire('#d-review', 'click', ui2.panelTarget(b, { review: 'review-retry' }));
  assert.equal(posts(ui2.calls)[0].url, '/api/tasks/B/review-retry');

  // 통과: 수락 버튼이 켜져 있음, 판정 만료면 다시 막힘
  const ui3 = boot();
  await open(ui3, acceptTask('P', verdict()));
  assert.match(ui3.el('#d-review').innerHTML, /data-review="accept" >/);
  assert.match(ui3.el('#d-review').innerHTML, /data-review-state="pass"/);
  const ui4 = boot();
  await open(ui4, acceptTask('E', verdict({ expired: true, expiredWhy: '검토 뒤 변경본이 바뀜 (검증본 1 → 2)' })));
  assert.match(ui4.el('#d-review').innerHTML, /판정 만료 — 검토 뒤 변경본이 바뀜 \(검증본 1 → 2\)/);
  assert.match(ui4.el('#d-review').innerHTML, /data-review="accept" disabled/);
});

test('M5 화면: 제약 기록 — 이 작업의 검사별 발동·검토·재시도·누락·비용, 저장소의 설정별 같은 표와 고정 회귀 사례', async () => {
  const ui = boot();
  const constraints = {
    violations: { protected: 1, suppression: 2 },
    fails: { implement: 1, verify: 2 },
    cases: { fail: 1 },
    review: { pass: 0, valid: 1, invalid: 0, unavailable: 1, expired: 1, unreviewed: 0, dissentAccepted: 0 },
    retries: { items: 3, review: 1, docs: 0, total: 4 },
    missed: [{ task: 'C', at: '2026-12-14T00:00:00Z', reason: '음수 테스트 없음' }],
    agentCostUsd: 0.5,
    reviewCostUsd: 0.25,
    costUsd: 0.75,
    regressions: [],
  };
  const row = (label, o) => ({ setup: { label, constraints: 'abc123' }, from: '2026-12-01T00:00:00Z', to: '2026-12-14T00:00:00Z', tasks: 2, accepted: 1, missed: 1, open: 0, violations: { protected: 1 }, fails: { verify: 2 }, cases: {}, review: { valid: 1 }, retries: 4, costUsd: 1.5, reviewCostUsd: 0.25, regressions: 1, ...o });
  const constraintReport = {
    repo: '/repo/C',
    rows: [row('claude-opus-5-5 · codex:gpt-6.2-astra (필수) · 제약 abc123'), row('claude-sonnet-5-5 · 검토 없음 · 제약 abc123', { missed: 0, retries: 1 })],
    totals: { tasks: 4, missed: 1, retries: 5, costUsd: 3, regressions: 1 },
    missed: [{ task: 'C', title: '작업 C', at: '2026-12-14T00:00:00Z', reason: '음수 테스트 없음' }],
    regressions: [{ task: 'C', item: 'T1', reqs: ['REQ-1'], case: 'test/add.test.js › add', file: 'test/add.test.js' }],
  };
  const review = { ...reviewOf(null), unreviewed: [{ n: 1, checkpoint: 1, kind: 'unavailable', reason: '검토 시간 초과', by: 'user', text: 'codex 장애 — 직접 읽음', at: '2026-12-14T00:00:00Z' }] };
  await open(ui, mkTask('C', 1, { phase: 'done', f8: f8Blank, constraints, constraintReport, review }));
  const h = ui.el('#d-constraints').innerHTML;
  // 미검토 이력은 완료 뒤에도 보인다
  assert.match(h, /data-unreviewed-log="1"[\s\S]*판정 1 · 검증본 1 · 검토 불가 \(검토 시간 초과\) — 사용자가 사유를 적어 미검토로 수락: codex 장애 — 직접 읽음/);
  assert.match(h, /data-constraints="task"/);
  assert.match(h, /보호 파일 1 · 우회 표시 2/);
  assert.match(h, /구현 1 · 검증 2/);
  assert.match(h, /유효한 이견 1 · 검토 불가 1 · 만료 1/);
  assert.match(h, /4 <span class="muted">\(항목 3 · 검토 1 · 문서 0\)/);
  assert.match(h, /\$0\.75 <span class="muted">\(검토 \$0\.25\)/);
  assert.match(h, /data-constraints="repo"/);
  assert.match(h, /claude-opus-5-5 · codex:gpt-6\.2-astra \(필수\) · 제약 abc123/);
  assert.match(h, /claude-sonnet-5-5 · 검토 없음/);
  assert.match(h, /data-regression="test\/add\.test\.js › add"/);
  assert.match(h, /음수 테스트 없음/);
  assert.match(h, /자동으로 줄이지 않습니다/);
});

test('M5 화면(수정 1차 차단 1): 같은 변경본에 미해결 유효한 이견이 있으면 "다시 검토" 없이 수락 꺼짐, 뒤 판정이 통과여도 "이견 수용"만', async () => {
  const ui = boot();
  const dissents = [{ file: 'add.js', line: 2, quote: 'return a + b;', issue: '문자열을 이어 붙임', req: 'REQ-1', valid: true, why: 'add.js:2' }];
  const v = verdict({ kind: 'valid', reason: '유효한 이견 1건', dissents });
  await open(ui, acceptTask('V', v, { review: { ...reviewOf(v), openDissent: v } }));
  const rv = ui.el('#d-review').innerHTML;
  assert.doesNotMatch(rv, /data-review="review-retry"/, '같은 변경본의 이견은 다시 검토로 우회 불가');
  assert.match(rv, /data-review="review-accept"/);
  assert.match(rv, /data-review="accept" disabled/);
  // 같은 tree의 뒤 판정이 통과여도 보류
  const ui2 = boot();
  const p = verdict({ n: 2 });
  await open(ui2, acceptTask('W', p, { review: { ...reviewOf(p), history: [v, p], openDissent: v } }));
  const r2 = ui2.el('#d-review').innerHTML;
  assert.match(r2, /data-review-hold="1"[\s\S]*유효한 이견/);
  assert.match(r2, /data-review="accept" disabled/);
  assert.doesNotMatch(r2, /data-review="review-retry"/);
  assert.match(r2, /data-review="review-accept"/);
  assert.match(r2, /판정 1/);
});

test('M5 화면(수정 2차 차단 4): 지운 파일을 인용한 유효 이견은 "삭제된 근거(지우기 전 내용)"로, 지금 변경본의 인용과 구분', async () => {
  const ui = boot();
  const dissents = [
    { file: 'add.js', line: 2, quote: 'return a + b;', issue: '문자열을 이어 붙임', req: 'REQ-1', valid: true, changed: true, deleted: false, why: 'add.js:2' },
    { file: 'old.js', line: 2, quote: 'keep()', issue: '지운 함수를 부르던 곳', req: '', valid: true, changed: true, deleted: true, why: 'old.js:2 (삭제된 근거 — 이 작업이 지운 파일의 지우기 전 내용)' },
    { file: 'main.js', line: 1, quote: 'add(1, 2)', issue: '호출부', req: '', valid: true, changed: false, deleted: false, why: 'main.js:1 (바뀌지 않은 파일 — 변경본에 그대로 있음)' },
  ];
  await open(ui, acceptTask('D', verdict({ kind: 'valid', reason: '유효한 이견 3건', dissents })));
  const rv = ui.el('#d-review').innerHTML;
  const li = (f) => rv.match(new RegExp(`<li data-dissent="valid"[^>]*>(?:(?!</li>)[\\s\\S])*${f.replace('.', '\\.')}(?:(?!</li>)[\\s\\S])*</li>`))?.[0] || '';
  assert.match(li('old.js'), /data-origin="deleted"/);
  assert.match(li('old.js'), /삭제된 근거 — 지우기 전 내용/);
  assert.match(li('add.js'), /data-origin="current"/);
  assert.doesNotMatch(li('add.js'), /삭제된 근거/);
  assert.match(li('main.js'), /data-origin="unchanged"/);
  assert.match(li('main.js'), /바뀌지 않은 파일/);
});

test('M5 화면(수정 1차 차단 4·5):이 작업의 고정 회귀 사례는 작업 표 옆에 따로, 저장소 목록과 구별 — A·B 작업이 서로 다른 사례', async () => {
  const blank = { violations: {}, fails: {}, cases: {}, review: {}, retries: { items: 0, review: 0, docs: 0, total: 0, known: true }, missed: [], agentCostUsd: 0, reviewCostUsd: 0, costUsd: 0 };
  const repoRegs = [
    { task: 'A', item: 'T1', reqs: ['REQ-1'], case: 'test/a.test.js › a', file: 'test/a.test.js' },
    { task: 'B', item: 'T1', reqs: ['REQ-2'], case: 'test/b.test.js › b', file: 'test/b.test.js' },
  ];
  const rep = { repo: '/r', rows: [], totals: { tasks: 2, missed: 0, retries: 0, costUsd: 0, regressions: 2 }, missed: [], regressions: repoRegs };
  const html = async (id) => {
    const ui = boot();
    await open(ui, mkTask(id, 1, { phase: 'done', f8: f8Blank, constraints: { ...blank, regressions: repoRegs.filter((r) => r.task === id) }, constraintReport: rep, review: reviewOf(null) }));
    return ui.el('#d-constraints').innerHTML;
  };
  const a = await html('A');
  const b = await html('B');
  const taskPart = (h) => h.match(/<div data-task-regressions="1">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(taskPart(a), /data-task-regression="test\/a\.test\.js › a"/);
  assert.doesNotMatch(taskPart(a), /b\.test\.js/);
  assert.match(taskPart(b), /data-task-regression="test\/b\.test\.js › b"/);
  assert.doesNotMatch(taskPart(b), /a\.test\.js/);
  // 저장소 목록은 따로 (두 작업 모두)
  assert.match(a, /data-regression="test\/a\.test\.js › a"[\s\S]*data-regression="test\/b\.test\.js › b"/);
  // 예전 기록: 재시도를 모르면 "확인 불가"
  const ui = boot();
  await open(ui, mkTask('L', 1, { phase: 'done', f8: f8Blank, constraints: { ...blank, retries: { items: null, review: 0, docs: 0, total: null, known: false }, regressions: [] }, constraintReport: rep, review: reviewOf(null) }));
  assert.match(ui.el('#d-constraints').innerHTML, /재시도 확인 불가/);
});

test('M5 화면(수정 1차 차단 5): 검토 비용 상한은 응답 뒤에 아는 비용으로만 판정한다고 표시', async () => {
  const ui = boot();
  const c = verdict({ kind: 'unavailable', reason: '검토 비용 상한 초과 ($3.00 > $2.00)', blocked: true });
  await open(ui, acceptTask('K', c, { review: { ...reviewOf(c), maxUsd: 2, costUsd: 3 }, config: { review: 'codex', reviewMaxUsd: 2, reviewUsdPerMTok: 3 } }));
  const rv = ui.el('#d-review').innerHTML;
  assert.match(rv, /비용 \$3\.00 \/ 상한 \$2\.00/);
  assert.match(rv, /응답 뒤에 알려 주는 토큰 수로 환산 — 호출 중 청구액을 미리 막지 못함/);
});
