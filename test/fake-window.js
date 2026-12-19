// desktop/window.js 대역 (LOGPOSE_DESKTOP_WINDOW). IPC로 받은 주소를 열어 보고 FAKE_WINDOW_OUT에 기록한다.
// SIGTERM을 받으면 창 닫기처럼 0으로 끝나고, 부모가 사라지면 같이 끝난다.
import fs from 'node:fs';

const record = { pid: process.pid, ppid: process.ppid, focus: 0, argv: process.argv.slice(2) };
const save = () => {
  const tmp = `${process.env.FAKE_WINDOW_OUT}.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, process.env.FAKE_WINDOW_OUT);
};

process.on('SIGTERM', () => process.exit(0));
process.on('disconnect', () => process.exit(0));
process.on('message', async (m) => {
  if (m?.type === 'focus') {
    record.focus += 1;
    save();
  }
  if (m?.type !== 'open') return;
  Object.assign(record, { url: m.url, title: m.title });
  try {
    const r = await fetch(new URL('/api/tasks', m.url));
    Object.assign(record, { status: r.status, body: await r.json() });
  } catch (e) {
    record.fetchError = String(e.cause?.code || e.message);
  }
  save();
  process.send({ type: 'shown' });
});
