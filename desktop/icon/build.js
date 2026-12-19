#!/usr/bin/env node
// ui/icon.svg에서 앱 아이콘을 만든다: node desktop/icon/build.js (macOS의 sips·iconutil 사용). 결과는 커밋한다.
//   logpose-256.png  창·Dock·Linux 아이콘    logpose.icns  macOS 앱    logpose.ico  Windows
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const svg = path.join(here, '..', '..', 'ui', 'icon.svg');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'logpose-icon-'));

function render(size, file) {
  execFileSync('sips', ['-s', 'format', 'png', '-z', String(size), String(size), svg, '--out', file], { stdio: 'ignore' });
  return file;
}

/** PNG 여러 장을 .ico 하나로 */
function ico(frames) {
  const head = Buffer.alloc(6 + 16 * frames.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(frames.length, 4);
  let offset = head.length;
  frames.forEach(({ size, png }, i) => {
    const at = 6 + 16 * i;
    head[at] = head[at + 1] = size % 256; // 256은 0으로 적는다
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(png.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...frames.map((f) => f.png)]);
}

try {
  const set = path.join(work, 'logpose.iconset');
  fs.mkdirSync(set);
  for (const size of [16, 32, 128, 256, 512]) {
    render(size, path.join(set, `icon_${size}x${size}.png`));
    render(size * 2, path.join(set, `icon_${size}x${size}@2x.png`));
  }
  execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(here, 'logpose.icns')]);
  render(256, path.join(here, 'logpose-256.png'));
  const frames = [16, 32, 48, 64, 128, 256].map((size) => ({ size, png: fs.readFileSync(render(size, path.join(work, `${size}.png`))) }));
  fs.writeFileSync(path.join(here, 'logpose.ico'), ico(frames));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
