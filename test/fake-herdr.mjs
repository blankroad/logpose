// 가짜 herdr: FAKE_HERDR(JSON 파일)의 agents[패인]으로 agent get·prompt에 답하고, 받은 명령을 <파일>.log에 한 줄씩 남긴다.
import fs from 'node:fs';
const file = process.env.FAKE_HERDR;
const argv = process.argv.slice(2);
fs.appendFileSync(`${file}.log`, `${JSON.stringify(argv)}\n`);
const [, session, , op, pane] = argv;
const st = JSON.parse(fs.readFileSync(file, 'utf8'));
const a = st.agents[pane];
const fail = (code) => {
  process.stderr.write(JSON.stringify({ error: { code, message: code } }));
  process.exit(1);
};
if (st.down || session !== st.session) fail('server_not_running');
if (!a) fail('agent_not_found');
if (op === 'prompt' && a.agent_status === 'blocked') fail('agent_blocked');
process.stdout.write(JSON.stringify({ result: { type: op === 'prompt' ? 'agent_prompted' : 'agent_info', agent: { pane_id: pane, ...a } } }));
