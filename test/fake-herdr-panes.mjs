// 가짜 herdr(패인 배치): FAKE_HERDR(JSON 파일)에 워크스페이스·탭·패인을 두고, pane run은 명령을 /bin/sh로 실제로 띄워 화면을 <파일>.<패인>.screen에 쌓는다.
// 상태의 deaf: true면 pane run을 받고도 아무것도 하지 않는다(다른 명령이 도는 패인). down: true면 모든 명령이 실패한다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const file = process.env.FAKE_HERDR;
let argv = process.argv.slice(2);
if (argv[0] === '--session') argv = argv.slice(2);
fs.appendFileSync(`${file}.log`, `${JSON.stringify(argv)}\n`);
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
const save = () => fs.writeFileSync(file, JSON.stringify(st));
const ok = (result) => process.stdout.write(JSON.stringify({ result }));
const fail = (code) => {
  process.stderr.write(JSON.stringify({ error: { code, message: code } }));
  process.exit(1);
};
if (st.down) fail('server_not_running');
const op = argv.slice(0, 2).join(' ');
const pane = (ws, tab) => {
  const id = `${ws}:p${++st.n}`;
  st.panes[id] = { pane_id: id, workspace_id: ws, tab_id: tab, cwd: opt('--cwd') };
  return st.panes[id];
};
const tab = (ws) => {
  const id = `${ws}:t${++st.n}`;
  st.tabs[id] = { tab_id: id, workspace_id: ws, label: opt('--label') };
  return st.tabs[id];
};
if (op === 'workspace create') {
  const id = `w${++st.n}`;
  st.workspaces[id] = { workspace_id: id, label: opt('--label') };
  const t = tab(id);
  const r = { workspace: st.workspaces[id], tab: t, root_pane: pane(id, t.tab_id) };
  save();
  ok(r);
} else if (op === 'workspace get') st.workspaces[argv[2]] ? ok({ workspace: st.workspaces[argv[2]] }) : fail('workspace_not_found');
else if (op === 'workspace close') {
  delete st.workspaces[argv[2]];
  save();
  ok({ type: 'ok' });
} else if (op === 'tab create') {
  const t = tab(opt('--workspace'));
  const r = { tab: t, root_pane: pane(t.workspace_id, t.tab_id) };
  save();
  ok(r);
} else if (op === 'tab rename') {
  st.tabs[argv[2]].label = argv[3];
  save();
  ok({ tab: st.tabs[argv[2]] });
} else if (op === 'pane split') {
  const from = st.panes[opt('--pane')];
  if (!from) fail('pane_not_found');
  const p = pane(from.workspace_id, from.tab_id);
  Object.assign(p, { from: from.pane_id, direction: opt('--direction') });
  save();
  ok({ pane: p });
} else if (op === 'pane get') st.panes[argv[2]] ? ok({ pane: st.panes[argv[2]] }) : fail('pane_not_found');
else if (op === 'pane rename') {
  st.panes[argv[2]].label = argv[3];
  save();
  ok({ pane: st.panes[argv[2]] });
} else if (op === 'pane run') {
  if (!st.panes[argv[2]]) fail('pane_not_found');
  if (!st.deaf) {
    const fd = fs.openSync(`${file}.${argv[2]}.screen`, 'a');
    spawn('/bin/sh', ['-c', argv[3]], { detached: true, cwd: st.panes[argv[2]].cwd, stdio: ['ignore', fd, fd], env: { PATH: '/usr/bin:/bin', HERDR_ENV: '1', HERDR_PANE_ID: argv[2], HERDR_BIN_PATH: '/usr/bin/true', PANE_ONLY: '1' } }).unref();
  }
  // 성공하면 아무것도 내지 않는다 (진짜 herdr와 같다)
} else fail('unknown_command');
