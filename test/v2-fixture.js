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
  rev1: { result: allMet() },
  'rev2:1': rev2C2(1),
  rev2: { result: allMet() },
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
