#!/usr/bin/env node
// 가짜 린트 도구 (시험용). 지금 폴더의 lint-out.txt를 표준 출력으로, lint-err.txt를 표준 오류로 그대로 낸다.
// 종료 코드: lint-exit 파일의 숫자, 없으면 출력이 있을 때 1(위반이 있으면 0이 아닌 도구 흉내), 없으면 0.
// 첫 인수(기록 파일 경로)가 있으면 실행한 폴더·lint-out.txt 내용을 한 줄 JSON으로 덧붙인다.
// 출력 속 자리표시자: {CWD} → 실행 폴더의 실제 경로(process.cwd()),
//   {LCWD} → 실행 폴더의 실행 경로(실제 경로 앞부분 realpath(LINT_DATA)를 환경 변수 LINT_DATA 그대로로 되돌린 것)
// lint-wipe 파일이 있으면 lint-out.txt를 비운 뒤(파일을 고치는 린트 흉내) 빈 출력을 낸다.
import fs from 'node:fs';

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
const wipe = fs.existsSync('lint-wipe');
if (wipe) fs.writeFileSync('lint-out.txt', '');
const cwd = process.cwd();
const data = process.env.LINT_DATA;
const lcwd = data && cwd.startsWith(fs.realpathSync(data)) ? data + cwd.slice(fs.realpathSync(data).length) : cwd;
const fill = (s) => s.replaceAll('{LCWD}', lcwd).replaceAll('{CWD}', cwd);
const out = fill(read('lint-out.txt'));
const err = fill(read('lint-err.txt'));
if (process.argv[2]) fs.appendFileSync(process.argv[2], `${JSON.stringify({ cwd, out, err })}\n`);
process.stdout.write(out);
process.stderr.write(err);
const code = read('lint-exit').trim();
process.exit(code ? Number(code) : out || err ? 1 : 0);
