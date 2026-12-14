// 완료 조건 1: 작업 파일 검증
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateTask } from '../src/taskfile.js';
import { createTask, TaskFileError } from '../src/engine.js';
import { makeRepo, taskFile, tmpdir } from './helpers.js';

const root = tmpdir();
const repo = makeRepo(path.join(root, 'repo'));
fs.mkdirSync(path.join(repo, 'sub'));

const fields = (r) => r.errors.map((e) => e.field);

test('정상 작업 파일은 통과하고 기본값을 채운다', () => {
  const raw = taskFile(repo);
  delete raw.limits;
  const r = validateTask(raw);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.task.nonScope, []);
  assert.deepEqual(r.task.limits, { maxRounds: 3, maxUsd: 5, callTimeoutMin: 20 });
  assert.equal(r.task.repo, repo);
  const r2 = validateTask(taskFile(repo, { limits: { maxUsd: 2 } }));
  assert.deepEqual(r2.task.limits, { maxRounds: 3, maxUsd: 2, callTimeoutMin: 20 });
});

test('필수 필드 누락은 필드 이름과 함께 거부', () => {
  for (const f of ['title', 'repo', 'purpose', 'conditions', 'owned', 'check', 'roles']) {
    const raw = taskFile(repo);
    delete raw[f];
    const r = validateTask(raw);
    assert.equal(r.ok, false);
    assert.ok(fields(r).includes(f), `${f}: ${JSON.stringify(r.errors)}`);
    assert.match(r.errors.find((e) => e.field === f).message, /없음|필수/);
  }
  const raw = taskFile(repo);
  delete raw.roles.med;
  assert.ok(fields(validateTask(raw)).includes('roles.med'));
});

test('조건 id 중복, verify 값', () => {
  const raw = taskFile(repo);
  raw.conditions[1].id = 'C1';
  raw.conditions[2].verify = 'manual';
  const r = validateTask(raw);
  assert.equal(r.ok, false);
  assert.ok(fields(r).includes('conditions[1].id'));
  assert.match(r.errors.find((e) => e.field === 'conditions[1].id').message, /중복/);
  assert.ok(fields(r).includes('conditions[2].verify'));
  assert.match(r.errors.find((e) => e.field === 'conditions[2].verify').message, /check|review/);
});

test('repo가 git 최상위가 아니면 거부', () => {
  let r = validateTask(taskFile(path.join(repo, 'sub')));
  assert.ok(fields(r).includes('repo'));
  assert.match(r.errors[0].message, /최상위/);
  r = validateTask(taskFile(root));
  assert.ok(fields(r).includes('repo'));
  r = validateTask(taskFile(path.join(root, 'none')));
  assert.ok(fields(r).includes('repo'));
});

test('roles kind, limits 양수', () => {
  const raw = taskFile(repo, { limits: { maxRounds: 0, maxUsd: -1, callTimeoutMin: 'x' } });
  raw.roles.rev2.kind = 'gemini';
  const r = validateTask(raw);
  assert.ok(fields(r).includes('roles.rev2.kind'));
  assert.match(r.errors.find((e) => e.field === 'roles.rev2.kind').message, /claude|codex/);
  for (const f of ['limits.maxRounds', 'limits.maxUsd', 'limits.callTimeoutMin']) {
    assert.ok(fields(r).includes(f), f);
    assert.match(r.errors.find((e) => e.field === f).message, /양수/);
  }
});

test('createTask는 틀린 작업 파일에 아무것도 만들지 않는다', () => {
  const data = path.join(root, 'data-bad');
  const raw = taskFile(repo);
  delete raw.check;
  assert.throws(() => createTask(raw, { dataDir: data }), (e) => e instanceof TaskFileError && e.errors.some((x) => x.field === 'check'));
  assert.equal(fs.existsSync(data), false);
});
