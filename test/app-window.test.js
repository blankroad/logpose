// A1 완료 조건 2: 창의 이동 규칙, 확인 대화 상자 preload, 시작 오류 대화 상자, WebView2 재시도 (GUI 없이)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { confirmPreload } from '../desktop/confirm.js';
import { showError, wantsDialog } from '../desktop/dialog.js';
import { mergePath, parseMarkedPath } from '../desktop/login-path.js';
import { appOrigin, externalOpenCommand, navigationDecision } from '../desktop/policy.js';
import { createWithRetry, webviewDataDir } from '../desktop/webview2.js';
import { tmpdir } from './helpers.js';

test('2: 창은 자기 주소에만 머물고 다른 사이트는 기본 브라우저로', () => {
  const origin = appOrigin('http://127.0.0.1:4777/');
  assert.throws(() => appOrigin('https://example.com/'));
  assert.throws(() => appOrigin('http://192.168.0.2:4777/'));
  assert.equal(navigationDecision('http://127.0.0.1:4777/#/T-0001', origin), 'allow');
  assert.equal(navigationDecision('about:blank', origin), 'allow');
  for (const u of ['https://example.com/a', 'http://127.0.0.1:4778/']) assert.equal(navigationDecision(u, origin), 'external', u);
  for (const u of ['file:///etc/passwd', 'javascript:alert(1)', '', undefined, 'not a url']) assert.equal(navigationDecision(u, origin), 'block', String(u));
  assert.deepEqual(externalOpenCommand('https://example.com/?a=1&b=2', 'darwin'), ['open', ['https://example.com/?a=1&b=2']]);
  assert.equal(externalOpenCommand('https://e.com/', 'linux')[0], 'xdg-open');
  assert.equal(externalOpenCommand('https://e.com/', 'win32')[0], 'rundll32.exe');
  assert.equal(externalOpenCommand('file:///x'), null);
});

/** preload가 쓰는 만큼의 DOM 대역 */
function page() {
  const listeners = {};
  const el = (tag) => ({
    tag, children: [], style: {}, on: {}, attributes: [], isConnected: false, textContent: '',
    append(...c) { for (const x of c) { x.isConnected = true; this.children.push(x); } },
    addEventListener(type, fn) { this.on[type] = fn; },
    setAttribute() {}, focus() {}, showModal() {},
    close() { this.on.close?.(); },
    remove() { this.isConnected = false; doc.body.children = doc.body.children.filter((x) => x !== this); },
    closest() { return this; },
    click() { for (const fn of listeners.click || []) fn({ target: this }); this.onclick?.(); },
  });
  const doc = { createElement: el, addEventListener: (t, fn) => (listeners[t] ||= []).push(fn), querySelectorAll: () => doc.body.children.filter((x) => x.act) };
  doc.body = el('body');
  const window = { confirm: () => false };
  vm.runInNewContext(confirmPreload, { window, document: doc });
  const button = (act) => {
    const b = el('button');
    b.act = act;
    b.attributes = [{ name: 'data-act', value: act }];
    doc.body.append(b);
    return b;
  };
  const dialog = () => doc.body.children.find((x) => x.tag === 'dialog');
  const find = (n, text) => (n.textContent === text && n.tag === 'button' ? n : n.children.map((c) => find(c, text)).find(Boolean));
  return { window, button, dialog, press: (text) => find(dialog(), text).click() };
}

test('2: confirm 대역 — 확인을 누르면 같은 버튼을 다시 눌러 한 번만 true, 취소는 아무 일도 없다', () => {
  const p = page();
  let ran = 0;
  const b = p.button('abort');
  b.onclick = () => {
    if (p.window.confirm('T-0001을 중단할까?')) ran += 1;
  };
  b.click();
  assert.equal(ran, 0);
  assert.ok(p.dialog(), '대화 상자가 뜬다');
  p.press('취소');
  assert.equal(p.dialog(), undefined);
  assert.equal(ran, 0);
  b.click();
  p.press('확인');
  assert.equal(ran, 1);
  assert.equal(p.dialog(), undefined);
  b.click();
  assert.equal(ran, 1, '다음 번에는 다시 묻는다');
  // 묻는 사이 화면이 다시 그려져 버튼이 바뀌어도 같은 속성의 새 버튼을 누른다
  b.remove();
  const b2 = p.button('abort');
  b2.onclick = b.onclick;
  p.press('확인');
  assert.equal(ran, 2);
});

test('4: 시작 오류 — 터미널이 없을 때만 대화 상자, LOGPOSE_DESKTOP_DIALOG=0이면 표준 오류만', async () => {
  const tty = { isTTY: true };
  const no = {};
  assert.equal(wantsDialog({}, [no, no, no]), true);
  assert.equal(wantsDialog({}, [no, tty, no]), false);
  assert.equal(wantsDialog({ LOGPOSE_DESKTOP_DIALOG: '0' }, [no, no, no]), false);
  // 대역 osascript·zenity로 실제 호출 인수 확인: 문장은 스크립트가 아니라 인수로 간다
  const dir = tmpdir();
  const log = path.join(dir, 'log');
  for (const n of ['osascript', 'zenity']) fs.writeFileSync(path.join(dir, n), `#!/bin/sh\nprintf '%s\\n' "${n}" "$@" >> "${log}"\n`, { mode: 0o755 });
  const said = [];
  for (const platform of ['darwin', 'linux']) {
    await showError('메시지 "따옴표" $X', { env: { PATH: dir }, platform, streams: [no, no, no], write: (s) => said.push(s) });
  }
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /osascript/);
  assert.match(text, /zenity/);
  assert.equal(text.split('메시지 "따옴표" $X').length, 3);
  assert.equal(said.length, 2);
});

test('3: 로그인 셸 PATH 읽기 — 표시 사이만, 앞에 두고 중복 제거', () => {
  assert.equal(parseMarkedPath('motd\n__LOGPOSE_PATH_BEGIN__/a:/b__LOGPOSE_PATH_END__\nbye'), '/a:/b');
  assert.equal(parseMarkedPath('nothing'), null);
  assert.equal(mergePath('/a:/b', '/b:/c'), '/a:/b:/c');
});

test('2: WebView2 — 자기 데이터 폴더로 몇 번 다시 시도, 마지막은 임시 폴더. 다른 OS는 한 번', async () => {
  assert.equal(webviewDataDir({ platform: 'darwin' }), null);
  assert.equal(webviewDataDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' } }), 'C:\\L\\logpose\\WebView2');
  const seen = [];
  const waits = [];
  const create = (dir) => {
    seen.push(dir);
    if (seen.length < 3) throw new Error(`e${seen.length}`);
    return 'ok';
  };
  const o = { dataDir: 'D', fallbackDir: 'F', delays: [1, 2], wait: async (ms) => waits.push(ms) };
  assert.equal(await createWithRetry(create, o), 'ok');
  assert.deepEqual([seen, waits], [['D', 'D', 'D'], [1, 2]]);
  seen.length = 0;
  const bad = (dir) => {
    seen.push(dir);
    throw new Error('x');
  };
  await assert.rejects(createWithRetry(bad, o), /x/);
  assert.deepEqual(seen, ['D', 'D', 'D', 'F']);
  seen.length = 0;
  await assert.rejects(createWithRetry(bad, { ...o, dataDir: null }), /x/);
  assert.deepEqual(seen, [null]);
});
