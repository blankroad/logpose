// 창의 이동 규칙. 창은 받은 127.0.0.1 주소 하나만 보이고, 다른 http(s) 링크는 기본 브라우저로 넘기고, 나머지는 막는다.

/** 창이 열 주소의 origin. 루프백 http가 아니면 던진다 */
export function appOrigin(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(u.hostname)) throw new Error(`창은 이 기기의 http 주소만 연다: ${url}`);
  return u.origin;
}

const parse = (url) => {
  try {
    return new URL(url);
  } catch {
    return null;
  }
};

/** → 'allow' | 'external' | 'block' */
export function navigationDecision(target, origin) {
  if (target === 'about:blank') return 'allow';
  const u = parse(target);
  if (u?.origin === origin) return 'allow';
  return u && ['http:', 'https:'].includes(u.protocol) ? 'external' : 'block';
}

/** 기본 브라우저로 여는 명령 [실행 파일, 인수]. http(s)가 아니면 null */
export function externalOpenCommand(url, platform = process.platform) {
  const u = parse(url);
  if (!u || !['http:', 'https:'].includes(u.protocol)) return null;
  if (platform === 'darwin') return ['open', [u.href]];
  if (platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', u.href]];
  return ['xdg-open', [u.href]];
}
