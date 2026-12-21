// L1 C9 화면 확인: 임시 데이터 폴더에서 가짜 에이전트·가짜 린트로 "새 위반이 남은 LIMIT" 작업을 만들고,
// 서버를 띄워 헤드리스 Chrome으로 현황판을 찍는다. 끝나면 서버와 브라우저 프로세스를 정리한다.
// 사용법: node team-plan/lint/shot.mjs [출력 png] (기본 team-plan/lint/L1-main.png). CHROME 환경 변수로 실행 파일을 바꾼다.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTask, runTask } from '../../src/engine.js';
import { startServer } from '../../src/server.js';
import { allMet, git, implOk, makeRepo, medNone, setupFake, tmpdir } from '../../test/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || path.join(here, 'L1-main.png'));
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FAKE_LINT = path.join(here, '..', '..', 'test', 'fake-lint.js');

const START = 'src/filter.c:14: misra-c2012-10.4 Unpermitted operand types in arithmetic conversion\n';
const ROUND1 = [
  'src/filter.c:21: misra-c2012-10.4 Unpermitted operand types in arithmetic conversion',
  'src/filter.c:33:9: misra-c2012-15.5 A function should have a single point of exit at the end',
  'src/filter.c:40: misra-c2012-17.7 The value returned by a function having non-void return type shall be used',
].join('\n');
const ROUND2 = [
  'src/filter.c:22: misra-c2012-10.4 Unpermitted operand types in arithmetic conversion',
  'src/filter.c:41: misra-c2012-17.7 The value returned by a function having non-void return type shall be used',
].join('\n');

const root = tmpdir('logpose-shot-');
const repo = makeRepo(path.join(root, 'sensor-fw'));
fs.writeFileSync(path.join(repo, 'lint-out.txt'), START);
git(repo, 'add', '-A');
git(repo, 'commit', '-q', '-m', 'start');
const cond = (id, verify = 'review') => ({ id, status: 'met', brief: `${id} 확인`, evidence: 'src/filter.c' });
const env = setupFake(root, {
  impl: { result: { ...implOk('이동 평균 필터와 범위 검사를 더하고 시험을 썼다'), changedFiles: ['src/filter.c', 'test/filter_test.c'] }, write: { 'lint-out.txt': `${ROUND1}\n${START}` } },
  rev1: { result: { verdict: 'pass', conditions: ['C1', 'C2'].map((id) => cond(id)), findings: [] } },
  rev2: { result: { verdict: 'pass', conditions: ['C1', 'C2'].map((id) => cond(id)), findings: [] } },
  med: { result: medNone() },
  fix: { result: implOk('린트 새 위반 중 단일 출구 규칙만 고쳤다'), write: { 'lint-out.txt': `${ROUND2}\n${START}` } },
});
const dataDir = env.LOGPOSE_DATA;
const { id } = createTask(
  {
    title: '센서 값 이동 평균 필터',
    repo,
    purpose: '센서 원시 값에 8표본 이동 평균을 적용하고 범위 밖 값을 버린다',
    conditions: [
      { id: 'C1', text: '8표본 이동 평균을 정수 연산으로 계산한다', verify: 'review' },
      { id: 'C2', text: '0–4095 밖의 값은 버리고 오류 수를 센다', verify: 'review' },
      { id: 'C3', text: '`make test`가 통과한다', verify: 'check' },
    ],
    nonScope: ['하드웨어 드라이버 변경'],
    owned: ['src/**', 'test/**'],
    check: 'true',
    lint: `"${process.execPath}" "${FAKE_LINT}"`,
    roles: {
      impl: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      rev1: { kind: 'claude', model: 'claude-opus-5-5' },
      rev2: { kind: 'codex', model: 'gpt-6.2-sol' },
      med: { kind: 'codex', model: 'gpt-6.2-sol' },
    },
    limits: { maxRounds: 2, maxUsd: 5, callTimeoutMin: 5 },
  },
  { dataDir },
);
const st = await runTask(id, { dataDir });
if (st.status !== 'LIMIT') throw new Error(`LIMIT이 아님: ${st.status} ${JSON.stringify(st.blocked)}`);

const srv = await startServer({ dataDir, port: 0 });
const profile = path.join(root, 'chrome');
const chrome = spawn(
  CHROME,
  ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, '--window-size=1440,1500', '--virtual-time-budget=8000', `--screenshot=${out}`, `${srv.url}/#/${id}`],
  { stdio: 'ignore', detached: true },
);
const code = await new Promise((resolve) => {
  const t = setTimeout(() => resolve('timeout'), 60_000);
  chrome.on('exit', (c) => {
    clearTimeout(t);
    resolve(c);
  });
});
// 브라우저 프로세스 그룹(도우미 프로세스 포함)과 서버를 정리한다
try {
  process.kill(-chrome.pid, 'SIGKILL');
} catch {}
await srv.close();
if (!fs.existsSync(out)) throw new Error(`스크린샷이 없음 (chrome exit ${code})`);
console.log(`찍음: ${out} (${id} ${st.status}, chrome exit ${code})`);
process.exit(0);
