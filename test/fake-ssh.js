// ssh 대역 (LOGPOSE_SSH_BIN이 가리키는 래퍼가 부른다). -L <주소>:<포트>:<주소>:<포트>를 읽어 로컬 포트를 그대로 전달한다.
// FAKE_SSH_LOG: 띄울 때마다 {pid, args} 한 줄. FAKE_SSH_FAIL 파일이 있으면 그 내용을 표준 오류에 쓰고 255로 끝난다.
import fs from 'node:fs';
import net from 'node:net';

const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_SSH_LOG, `${JSON.stringify({ pid: process.pid, args })}\n`);

const fail = process.env.FAKE_SSH_FAIL;
if (fail && fs.existsSync(fail)) {
  fs.writeSync(2, fs.readFileSync(fail));
  process.exit(255);
}

const [host, port, toHost, toPort] = args[args.indexOf('-L') + 1].split(':');
const server = net.createServer((a) => {
  const b = net.connect(Number(toPort), toHost);
  a.pipe(b);
  b.pipe(a);
  a.on('error', () => b.destroy());
  b.on('error', () => a.destroy());
});
server.on('error', (e) => {
  fs.writeSync(2, `bind [${host}]:${port}: ${e.code}\nCould not request local forwarding.\n`);
  process.exit(255);
});
server.listen(Number(port), host);
