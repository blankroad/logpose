// 창 아이콘용 최소 PNG 해석기: 8비트 RGBA, 비월 없음(desktop/icon/build.js가 만드는 형식). 웹뷰의 setWindowIcon은 RGBA 픽셀을 받는다.
import { inflateSync } from 'node:zlib';

function paeth(a, b, c) {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** → { width, height, rgba } */
export function decodePng(buf) {
  if (buf.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n') throw new Error('PNG가 아님');
  let head;
  const data = [];
  for (let at = 8; at + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') head = body;
    if (type === 'IDAT') data.push(body);
    at += 12 + len;
  }
  const [width, height] = [head.readUInt32BE(0), head.readUInt32BE(4)];
  if (head[8] !== 8 || head[9] !== 6 || head[12] !== 0) throw new Error('지원하지 않는 PNG 형식');
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const rgba = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const at = y * stride + x;
      const left = x >= 4 ? rgba[at - 4] : 0;
      const up = y ? rgba[at - stride] : 0;
      const corner = y && x >= 4 ? rgba[at - stride - 4] : 0;
      const add = [0, left, up, (left + up) >> 1, paeth(left, up, corner)][filter];
      rgba[at] = raw[y * (stride + 1) + 1 + x] + add;
    }
  }
  return { width, height, rgba };
}
