// 시험 공용: 임시 저장소, 가짜 에이전트 래퍼, 작업 파일 틀. 실제 claude·codex·네트워크는 부르지 않는다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateResult as validateRaw } from '../src/prompts.js';

// 시험을 Herdr 안에서 돌려도 lp가 진짜 패인을 깨울 곳으로 등록하지 않게 한다
for (const k of Object.keys(process.env)) if (k.startsWith('HERDR_')) delete process.env[k];

const here = path.dirname(fileURLToPath(import.meta.url));
export const FAKE = path.join(here, 'fake-agent.js');
export const BIN = path.join(here, '..', 'bin', 'logpose.js');

// 시험이 만든 임시 폴더는 시험 프로세스가 끝날 때 지운다
const made = [];
process.on('exit', () => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

export function tmpdir(prefix = 'logpose-test-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(d);
  return d;
}

export function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** 커밋 하나가 있는 저장소 */
export function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** 가짜 claude·codex 래퍼를 만들고 환경 변수를 맞춘다. scenario: 시나리오 객체 */
export function setupFake(root, scenario) {
  const bins = path.join(root, 'bins');
  fs.mkdirSync(bins, { recursive: true });
  for (const name of ['claude', 'codex']) {
    const p = path.join(bins, name);
    fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    fs.chmodSync(p, 0o755);
  }
  const sc = path.join(root, 'scenario.json');
  fs.writeFileSync(sc, JSON.stringify(scenario));
  const env = {
    LOGPOSE_CLAUDE_BIN: path.join(bins, 'claude'),
    LOGPOSE_CODEX_BIN: path.join(bins, 'codex'),
    FAKE_SCENARIO: sc,
    FAKE_ARGS: path.join(root, 'args.jsonl'),
    LOGPOSE_DATA: path.join(root, 'data'),
  };
  Object.assign(process.env, env);
  return env;
}

export function taskFile(repo, over = {}) {
  return {
    title: '시험 작업',
    repo,
    purpose: '시험',
    conditions: [
      { id: 'C1', text: 'c1 파일', verify: 'review' },
      { id: 'C2', text: 'c2 파일', verify: 'review' },
      { id: 'C3', text: 'c3 파일', verify: 'review' },
      { id: 'C4', text: '검사 통과', verify: 'check' },
    ],
    owned: ['**'],
    check: 'true',
    roles: {
      impl: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      rev1: { kind: 'claude', model: 'claude-opus-5-5' },
      rev2: { kind: 'codex', model: 'sol' },
      med: { kind: 'codex', model: 'sol' },
    },
    limits: { maxRounds: 3, maxUsd: 5, callTimeoutMin: 1 },
    ...over,
  };
}

// 반환 틀
export const implOk = (summary = '구현') => ({ brief: summary, summary, changedFiles: [], tests: [], outOfScope: [], blocked: false, blockedReason: '' });
export const allMet = (ids = ['C1', 'C2', 'C3', 'C4']) => ({
  verdict: 'pass',
  conditions: ids.map((id) => ({ id, status: 'met', brief: 'ok', evidence: 'ok' })),
  findings: [],
});
export const finding = (id, condition, severity = 'blocking', text = '누락') => ({
  id, condition, severity, criterion: severity === 'blocking' ? 'a' : null, file: 'x.txt', line: 1, brief: text, text, reason: '이유', repro: '재현',
});
export const medNone = () => ({ brief: '차단 없음', decisions: [], fixes: [], summary: '차단 없음' });

export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor 시간 초과');
    await sleep(25);
  }
}

/**
 * validateResult와 같되, 검증 반환에 rechecks가 없으면 빈 배열(1회차: 재확인할 수정 항목 없음)로 채워 넘긴다.
 * rechecks를 따로 보지 않는 단위 시험용 (rechecks 시험은 src/prompts.js의 validateResult를 그대로 쓴다)
 */
export function validateResult(role, o, ctx) {
  const rev = role === 'rev1' || role === 'rev2';
  return validateRaw(role, rev && o && typeof o === 'object' && !Array.isArray(o) && !Object.hasOwn(o, 'rechecks') ? { ...o, rechecks: [] } : o, ctx);
}
