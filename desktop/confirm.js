// macOS 창에 넣는 preload. @webviewjs/webview 0.6.0의 WKWebView는 confirm()에 대화 상자 없이 바로 false를 주므로
// 현황판의 중단·다시 시도·가져오기가 아무 일도 하지 않는다. 페이지 안 <dialog>로 대신 묻는다.
//   confirm(문장) → 대화 상자를 띄우고 false. 확인을 누르면 방금 누른 버튼을 다시 누르고, 그때 같은 문장에 한 번만 true.
// 묻는 사이 화면이 다시 그려져 버튼이 바뀌었으면 data-* 속성이 같은 버튼을 찾는다. 없으면 아무 일도 하지 않는다.

function install() {
  let pressed = null;
  let approved = null;
  document.addEventListener('click', (e) => (pressed = e.target.closest('[data-act]') || e.target), true);

  const same = (el) => {
    if (el.isConnected) return el;
    const key = (x) => JSON.stringify([...x.attributes].filter((a) => a.name.startsWith('data-')).map((a) => [a.name, a.value]));
    return [...document.querySelectorAll('[data-act]')].find((x) => key(x) === key(el));
  };

  window.confirm = (message) => {
    if (approved === message) {
      approved = null;
      return true;
    }
    const target = pressed;
    const box = document.createElement('dialog');
    const text = document.createElement('p');
    text.textContent = message;
    const row = document.createElement('div');
    const button = (label, onClick) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.onclick = onClick;
      return b;
    };
    const cancel = button('취소', () => box.close());
    const ok = button('확인', () => {
      box.close();
      const el = target && same(target);
      approved = message;
      el?.click();
      approved = null;
    });
    box.style.cssText = 'margin:auto;max-width:26rem;padding:20px;border:1px solid #8886;border-radius:10px;font:14px/1.5 system-ui';
    row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:16px';
    row.append(cancel, ok);
    box.append(text, row);
    box.addEventListener('close', () => box.remove()); // Esc 포함
    document.body.append(box);
    box.showModal();
    ok.focus();
    return false;
  };
}

export const confirmPreload = `(${install})();`;
