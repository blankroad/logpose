#!/usr/bin/env node
// 고정 입력 재생 바이너리: 실제 claude·codex에서 받아 둔 출력(test/fixtures)을 그대로 내보낸다. 모델·네트워크는 부르지 않는다.
// REPLAY_STDOUT: 표준 출력으로 낼 파일, REPLAY_OUT: codex(-o)일 때 마지막 메시지 파일로 쓸 내용, REPLAY_ARGS: 받은 인수를 기록할 파일
import fs from 'node:fs';

const argv = process.argv.slice(2);
for await (const _ of process.stdin); // 지시문은 읽고 버린다
if (process.env.REPLAY_ARGS) fs.writeFileSync(process.env.REPLAY_ARGS, JSON.stringify(argv));
const o = argv.indexOf('-o');
if (argv[0] === 'exec' && o >= 0 && process.env.REPLAY_OUT) fs.writeFileSync(argv[o + 1], fs.readFileSync(process.env.REPLAY_OUT));
process.stdout.write(fs.readFileSync(process.env.REPLAY_STDOUT));
