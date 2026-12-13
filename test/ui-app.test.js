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
  return { el, calls, alerts, fire, respond, pending, select, panelTarget, docHandlers };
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
