// V2 시험 공용: 가짜 에이전트로 2회차 작업을 끝까지 돌린 상태와, 그 상태를 되감아 만든 "진행 중" 상태.
import path from 'node:path';
import * as E from '../src/engine.js';
import { allMet, finding, implOk, makeRepo, medNone, setupFake, taskFile, tmpdir } from './helpers.js';

const rev2C2 = (r) => ({
  result: {
    verdict: 'changes',
    conditions: [{ id: 'C1', status: 'met', evidence: 'c1.txt' }, { id: 'C2', status: 'unmet', evidence: 'c2.txt 없음' }, { id: 'C3', status: 'met', evidence: '' }],
    findings: [{ ...finding(`n${r}`, 'C2', 'blocking', 'C2 누락'), file: 'c2.txt', line: null }],
  },
});

/** 1회차: 검증1이 C3 unmet + C1 비차단 지적, 검증2가 C2 차단 → 중재 F1 → 2회차 수정 → READY */
export const twoRounds = () => ({
  impl: { result: { ...implOk('c1 구현'), changedFiles: ['c1.txt'], tests: [{ condition: 'C1', file: 'c1.txt', name: 'c1 시험' }] }, write: { 'c1.txt': '1\n' } },
  'rev1:1': {
    result: {
      verdict: 'changes',
      conditions: [{ id: 'C1', status: 'met', evidence: 'c1.txt:1' }, { id: 'C2', status: 'met', evidence: '' }, { id: 'C3', status: 'unmet', evidence: '근거 부족' }],
      findings: [{ ...finding('s', 'C1', 'nonblocking', '문체 지적'), file: 'c1.txt', line: 1 }],
    },
  },
  rev1: { result: { ...allMet(), rechecks: [{ fix: 'F1', status: 'fixed', evidence: 'c2.txt가 있다' }] } },
  'rev2:1': rev2C2(1),
  rev2: { result: { ...allMet(), rechecks: [{ fix: 'F1', status: 'fixed', evidence: 'c2.txt가 있다' }] } },
  'med:1': {
    result: {
      decisions: [
        { finding: 'R1-1-1', decision: 'record', criterion: null, reason: '기록만' },
        { finding: 'R2-1-1', decision: 'fix', criterion: 'a', reason: 'C2 미충족' },
      ],
      fixes: [{ id: 'F1', findings: ['R2-1-1'], condition: 'C2', instruction: 'c2.txt를 만든다' }],
      summary: 'C2 수정',
    },
  },
  med: { result: medNone() },
  fix: { result: { ...implOk('c2 추가'), changedFiles: ['c2.txt'], tests: [{ condition: 'C2', file: 'c2.txt', name: 'c2 시험' }] }, write: { 'c2.txt': '2\n' } },
});

/** 실제 길이의 조건·지적·지시가 있는 3회차 작업 (A2 화면 시험과 확인 스크린샷용) */
export const richTask = {
  title: '로그인 5회 실패 시 계정 잠금',
  purpose: '로그인을 5회 연속 실패하면 계정을 15분 동안 잠그고, 성공하면 실패 횟수를 처음으로 되돌린다',
  conditions: [
    { id: 'C1', text: '같은 계정으로 5회 연속 실패한 뒤의 6번째 시도는 비밀번호가 맞아도 잠금 응답(423)을 돌려주고, 응답에 남은 잠금 시간을 초 단위로 담는다', verify: 'review' },
    { id: 'C2', text: '로그인에 성공하면 실패 횟수를 0으로 되돌린다', verify: 'review' },
    { id: 'C3', text: '마지막 실패에서 15분이 지나면 잠금이 저절로 풀리고, 그다음 실패는 1회부터 다시 센다', verify: 'review' },
    { id: 'C4', text: '기존 시험이 모두 통과한다', verify: 'check' },
  ],
  nonScope: ['관리자 잠금 해제 화면', '알림 메일'],
  owned: ['src/auth/**', 'test/lockout.test.js'],
  check: 'echo "tests 14 · pass 14 · fail 0"',
};
const LOCK = 'src/auth/lockout.js';
const SPEC = 'test/lockout.test.js';
const spec = (condition, name) => ({ condition, file: SPEC, name });
const met = (id, brief, evidence) => ({ id, status: 'met', brief, evidence });
const metAll = () => [
  met('C1', '여섯 번째 시도에서 잠금 응답과 남은 시간을 확인함', `${LOCK}:8 locked()가 true이면 423과 retryAfter를 돌려준다. 시험 "6번째 시도는 423"이 같은 경로를 실행한다.`),
  met('C2', '성공 처리에서 실패 횟수를 지우는 것을 확인함', `${LOCK}:14 succeed()가 기록을 삭제한다. 시험 "성공하면 0"이 확인한다.`),
  met('C3', '시간이 지나면 풀리고 1회부터 다시 세는 것을 확인함', `${LOCK}:9 만료된 기록을 지운 뒤 센다. 시험 "15분 뒤 해제"와 "해제 뒤 1회부터"가 확인한다.`),
];
export const richRounds = () => ({
  impl: {
    result: {
      ...implOk(),
      brief: '실패 횟수 기록과 잠금 판정을 더하고 시험을 썼다',
      summary: '실패 횟수와 마지막 실패 시각을 계정별로 기록하는 모듈을 만들고, 로그인 처리에서 잠금 여부를 먼저 본다. 5회 연속 실패하면 15분 동안 423을 돌려준다. 저장소는 메모리 Map이고 서버를 다시 띄우면 비워진다.',
      changedFiles: [LOCK, SPEC],
      tests: [spec('C1', '6번째 시도는 423'), spec('C3', '15분 뒤 해제')],
      outOfScope: ['여러 서버가 실패 횟수를 함께 쓰려면 공유 저장소가 필요하다'],
    },
    write: { [LOCK]: 'const LIMIT = 5;\nconst WINDOW = 15 * 60_000;\nconst log = new Map();\n\nexport function locked(id, now) {\n  const r = log.get(id);\n  return !!r && r.count >= LIMIT && now - r.at < WINDOW;\n}\n\nexport function fail(id, now) {\n  const r = log.get(id) ?? { count: 0 };\n  log.set(id, { count: r.count + 1, at: now });\n}\n', [SPEC]: "test('6번째 시도는 423');\ntest('15분 뒤 해제');\n" },
  },
  'rev1:1': {
    result: {
      verdict: 'changes',
      conditions: [metAll()[0], met('C2', '성공 처리가 호출되는 것만 확인함', '성공 경로에서 기록을 건드리지 않지만 잠금에는 영향이 없다고 보았다.'), { id: 'C3', status: 'unmet', brief: '풀린 뒤에도 이전 실패 횟수를 이어서 센다', evidence: `${LOCK}:12 fail()이 만료된 기록의 count에 1을 더한다. 15분 뒤 첫 실패에서 count가 6이 되어 곧바로 다시 잠긴다.` }],
      findings: [
        { ...finding('style', 'C1', 'nonblocking'), brief: '잠금 한도와 시간이 상수로만 있어 설정으로 바꿀 수 없다', text: 'LIMIT와 WINDOW가 모듈 상수라 운영 중에 값을 바꾸려면 코드를 고쳐야 한다. 조건이 설정을 요구하지는 않는다.', reason: '더 나은 설계 제안이고 완료 조건에는 없다.', repro: '(없음)', file: LOCK, line: 1 },
        { ...finding('carry', 'C3'), brief: '잠금이 풀린 뒤 첫 실패에 바로 다시 잠긴다', text: '만료된 기록을 지우지 않고 count에 이어서 더한다. 15분이 지난 뒤 한 번만 틀려도 count가 6이 되어 다시 15분 잠긴다.\n조건은 "1회부터 다시 센다"이므로 어긋난다.', reason: '(a) C3의 뒷부분을 만족하지 않는다. 정상 사용자가 한 번 틀리면 다시 잠기므로 실제 사용에서 바로 드러난다.', repro: 'fail()을 5번 부르고 now를 16분 뒤로 옮긴 다음 fail()을 한 번 더 부른다 → 기대: locked()가 false, 실제: true', file: LOCK, line: 12 },
      ],
    },
  },
  'rev2:1': {
    result: {
      verdict: 'changes',
      conditions: [metAll()[0], { id: 'C2', status: 'unmet', brief: '성공해도 실패 횟수가 그대로 남는다', evidence: `${LOCK}에 횟수를 지우는 함수가 없고 로그인 성공 처리도 기록을 건드리지 않는다.` }, met('C3', '만료 시각 비교를 확인함', `${LOCK}:7`)],
      findings: [{ ...finding('reset', 'C2'), brief: '로그인에 성공해도 실패 횟수를 되돌리지 않는다', text: '성공 처리에서 실패 기록을 지우는 코드가 없다. 4번 틀리고 성공한 사용자가 다음 날 한 번 틀리면 잠긴다.', reason: '(a) C2 미충족.', repro: 'fail() 4번 → 성공 로그인 → fail() 1번 → locked()가 true', file: LOCK, line: null }],
    },
  },
  'med:1': {
    result: {
      brief: '횟수 초기화 두 건을 고치고 설정화 제안은 기록만 한다',
      summary: '검증1의 만료 뒤 누적과 검증2의 성공 뒤 초기화 누락은 모두 완료 조건 미충족이라 이번에 고친다. 상수 설정화는 조건 밖이라 기록만 한다.',
      decisions: [
        { finding: 'R1-1-1', decision: 'record', criterion: null, brief: '완료 조건이 요구하지 않는 설계 제안이다', reason: '설정으로 바꾸는 기능은 조건에도 비범위에도 없다. 다음 작업에서 다룰 수 있게 기록한다.' },
        { finding: 'R1-1-2', decision: 'fix', criterion: 'a', brief: '만료 뒤 1회부터 세야 한다는 조건을 어긴다', reason: '재현 절차대로 fail() 한 번에 다시 잠기는 것을 코드에서 확인했다. C3의 뒷부분 미충족.' },
        { finding: 'R2-1-1', decision: 'fix', criterion: 'a', brief: '성공하면 0으로 되돌린다는 조건을 어긴다', reason: '초기화 함수가 없는 것을 확인했다. C2 미충족이고 검증1의 met 판정은 근거가 없다.' },
      ],
      fixes: [
        { id: 'F1', findings: ['R2-1-1'], condition: 'C2', brief: '로그인 성공 때 실패 기록을 지운다', instruction: `${LOCK}에 succeed(id)를 더해 기록을 삭제하고, 로그인 성공 처리에서 부른다. 시험 "성공하면 0"을 더한다: 4번 실패 → 성공 → 1번 실패 뒤에 잠기지 않아야 한다.` },
        { id: 'F2', findings: ['R1-1-2'], condition: 'C3', brief: '만료된 기록을 지우고 1회부터 다시 센다', instruction: 'fail()에서 기록이 WINDOW보다 오래됐으면 지우고 새로 센다. 시험 "해제 뒤 1회부터"를 더한다.' },
      ],
    },
  },
  'fix:2': {
    result: { ...implOk(), brief: '성공 때 초기화와 만료 뒤 다시 세기를 더했다', summary: 'succeed()를 더해 성공 때 기록을 지우고, fail()이 만료된 기록을 버리고 새로 센다. 시험 두 개를 더했다.', changedFiles: [LOCK, SPEC], tests: [spec('C2', '성공하면 0'), spec('C3', '해제 뒤 1회부터')] },
    write: { [LOCK]: 'const LIMIT = 5;\nconst WINDOW = 15 * 60_000;\nconst log = new Map();\n\nexport function locked(id, now) {\n  const r = log.get(id);\n  return !!r && r.count >= LIMIT && now - r.at < WINDOW;\n}\n\nexport function fail(id, now) {\n  const old = log.get(id);\n  const r = old && now - old.at <= WINDOW ? old : { count: 0 };\n  log.set(id, { count: r.count + 1, at: now });\n}\n\nexport const succeed = (id) => log.delete(id);\n', [SPEC]: "test('6번째 시도는 423');\ntest('15분 뒤 해제');\ntest('성공하면 0');\ntest('해제 뒤 1회부터');\n" },
  },
  'rev1:2': {
    result: {
      verdict: 'pass',
      conditions: metAll(),
      findings: [],
      rechecks: [
        { fix: 'F1', status: 'fixed', evidence: `${LOCK}:16 succeed()가 기록을 지운다. 시험 "성공하면 0"이 통과한다.` },
        { fix: 'F2', status: 'fixed', evidence: `${LOCK}:12 만료된 기록을 버리고 1회부터 센다. 시험 "해제 뒤 1회부터"가 통과한다.` },
      ],
    },
  },
  'rev2:2': {
    result: {
      verdict: 'changes',
      conditions: [metAll()[0], metAll()[1], { id: 'C3', status: 'unmet', brief: '정확히 15분이 된 순간의 실패가 이어서 세어진다', evidence: `${LOCK}:12는 now - old.at <= WINDOW로, 7행은 < WINDOW로 비교한다. 경계에서 두 판단이 다르다.` }],
      findings: [{ ...finding('edge', 'C3'), brief: '정확히 15분이 된 순간의 실패는 1회부터 세지 않는다', text: 'locked()는 15분이 되면 풀렸다고 보지만 fail()은 15분까지 이전 기록을 이어서 센다. 경계 시각의 실패 한 번으로 다시 잠긴다.', reason: '(a) C3은 15분이 지나면 1회부터 센다고 정한다. 두 함수의 비교가 서로 다르다.', repro: 'fail() 5번(now=0) → fail()(now=WINDOW) → locked()가 true', file: LOCK, line: 12 }],
      rechecks: [
        { fix: 'F1', status: 'fixed', evidence: `${LOCK}:16 succeed()` },
        { fix: 'F2', status: 'fixed', evidence: `${LOCK}:12 16분 뒤 실패는 1회부터 센다 (정확히 15분 경계는 새 지적 R2-2-1)` },
      ],
    },
  },
  'med:2': {
    result: {
      brief: '만료 경계 비교 한 건만 더 고친다',
      summary: '남은 차단은 만료 경계의 비교 불일치 하나다.',
      decisions: [{ finding: 'R2-2-1', decision: 'fix', criterion: 'a', brief: '잠금 판정과 세기가 경계에서 다르게 동작한다', reason: '7행과 12행의 비교 연산자가 달라 정확히 15분에서 결과가 갈린다. 재현 절차가 맞다.' }],
      fixes: [{ id: 'F1', findings: ['R2-2-1'], condition: 'C3', brief: '만료 비교를 잠금 판정과 같게 맞춘다', instruction: 'fail()의 만료 비교를 now - old.at < WINDOW로 바꿔 locked()와 같게 한다. 시험 "정확히 15분"을 더한다.' }],
    },
  },
  'fix:3': {
    result: { ...implOk(), brief: '만료 경계 비교를 잠금 판정과 같게 맞췄다', summary: 'fail()의 비교를 < WINDOW로 바꾸고 경계 시험을 더했다.', changedFiles: [LOCK, SPEC], tests: [spec('C3', '정확히 15분')] },
    write: { [LOCK]: 'const LIMIT = 5;\nconst WINDOW = 15 * 60_000;\nconst log = new Map();\nconst fresh = (r, now) => !!r && now - r.at < WINDOW;\n\nexport function locked(id, now) {\n  const r = log.get(id);\n  return fresh(r, now) && r.count >= LIMIT;\n}\n\nexport function fail(id, now) {\n  const old = log.get(id);\n  const r = fresh(old, now) ? old : { count: 0 };\n  log.set(id, { count: r.count + 1, at: now });\n}\n\nexport const succeed = (id) => log.delete(id);\n', [SPEC]: "test('6번째 시도는 423');\ntest('15분 뒤 해제');\ntest('성공하면 0');\ntest('해제 뒤 1회부터');\ntest('정확히 15분');\n" },
  },
  rev1: { result: { verdict: 'pass', conditions: metAll(), findings: [], rechecks: [{ fix: 'F1', status: 'fixed', evidence: `${LOCK}:4 fail()과 locked()가 같은 fresh()로 비교한다` }] } },
  rev2: { result: { verdict: 'pass', conditions: metAll(), findings: [], rechecks: [{ fix: 'F1', status: 'fixed', evidence: '시험 "정확히 15분"이 경계 시각의 실패를 1회로 센다' }] } },
  med: { result: { ...medNone(), brief: '남은 지적이 없어 통합할 수 있다' } },
});

/** 저장된 예전 작업 흉내: 구조화 반환에서 brief를 모두 뺀다 */
export function withoutBrief(st) {
  return JSON.parse(JSON.stringify(st, (k, v) => (k === 'brief' ? undefined : v)));
}

/** 시나리오로 작업 하나를 끝까지 → { root, repo, env, dataDir, id, st } */
export async function runScenario(scenario = twoRounds(), over = {}) {
  const root = tmpdir();
  const repo = makeRepo(path.join(root, 'repo'));
  const env = setupFake(root, scenario);
  const dataDir = env.LOGPOSE_DATA;
  const { id } = E.createTask(taskFile(repo, over), { dataDir });
  const st = await E.runTask(id, { dataDir });
  return { root, repo, env, dataDir, id, st };
}

/**
 * 호출 시각을 정해 준다(실제 실행 시각은 병렬 검증의 끝 순서가 매번 달라 시험이 흔들린다).
 * 호출 n: 시작 T0+n초, 끝 T0+n초+0.5초. ends: { n: 끝 초 } 로 끝 시각만 바꾼다. 진행 중 호출은 끝 시각을 두지 않는다.
 */
export function retime(st, ends = {}) {
  const s = structuredClone(st);
  const T0 = Date.parse('2026-12-15T05:00:00.000Z');
  for (const c of s.calls) {
    c.startedAt = new Date(T0 + c.n * 1000).toISOString();
    if (c.endedAt !== null) c.endedAt = new Date(T0 + (ends[c.n] ?? c.n + 0.5) * 1000).toISOString();
  }
  return s;
}

/**
 * 끝난 상태를 되감는다: 마지막 회차의 running 칸(work·check·rev1·rev2·med) 호출은 진행 중으로, drop 칸 호출은 지운다.
 * 회차 스냅숏·결과도 지우고 RUNNING으로.
 */
export function rewind(st, { running = [], drop = [] }) {
  const s = structuredClone(st);
  const round = s.rounds.at(-1);
  const gone = new Set(drop.map((k) => round[k]));
  s.calls = s.calls.filter((c) => !gone.has(c.n));
  for (const k of drop) round[k] = null;
  for (const k of running) {
    const c = s.calls.find((x) => x.n === round[k]);
    Object.assign(c, { status: 'running', endedAt: null, result: null, exit: null, tokens: null, usd: null });
    round[k] = null;
  }
  Object.assign(round, { snapshot: null, outcome: null, endedAt: null });
  s.status = 'RUNNING';
  s.runner = { pid: process.pid, startedAt: new Date().toISOString() };
  return s;
}
