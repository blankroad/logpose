// 파일 저장: data/tasks/<id>.json(상태), data/tasks/<id>/calls/<n>.*(호출 기록), data/work/<id>(격리 사본)
import fs from 'node:fs';
import path from 'node:path';

export function dataDir(dir) {
  return path.resolve(dir || process.env.LOGPOSE_DATA || 'data');
}

export const tasksDir = (d) => path.join(d, 'tasks');
export const taskPath = (d, id) => path.join(d, 'tasks', `${id}.json`);
export const callsDir = (d, id) => path.join(d, 'tasks', id, 'calls');
export const callPath = (d, id, n, ext) => path.join(callsDir(d, id), `${n}.${ext}`);
export const workDir = (d, id) => path.join(d, 'work', id);
// 린트 관문의 시작 상태 사본 (격리 사본과 따로, 시작 상태 결과를 구하는 동안만 있다)
export const lintStartDir = (d, id) => path.join(d, 'work', `${id}.lint-start`);
// 팀 사본: 계획이 작업을 팀으로 나누면 팀마다 시작 상태에서 만든 자기 사본 (격리 사본 옆 `<id>.team-<k>`, k는 1부터)
export const teamDir = (d, id, k) => path.join(d, 'work', `${id}.team-${k}`);
export const abortPath = (d, id) => path.join(d, 'tasks', id, 'abort');

/** 다음 작업 id를 배타적으로 확보한다 (tasks/<id> 폴더 생성으로) */
export function allocId(d) {
  fs.mkdirSync(tasksDir(d), { recursive: true });
  const nums = fs
    .readdirSync(tasksDir(d))
    .map((f) => /^T-(\d+)/.exec(f))
    .filter(Boolean)
    .map((m) => Number(m[1]));
  let n = nums.length ? Math.max(...nums) + 1 : 1;
  for (;;) {
    const id = `T-${String(n).padStart(4, '0')}`;
    try {
      fs.mkdirSync(path.join(tasksDir(d), id));
      fs.mkdirSync(callsDir(d, id), { recursive: true });
      return id;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      n += 1;
    }
  }
}

export function load(d, id) {
  try {
    return JSON.parse(fs.readFileSync(taskPath(d, id), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** 원자 저장 (다른 프로세스가 반쯤 쓴 파일을 읽지 않게) */
export function save(d, st) {
  st.updatedAt = new Date().toISOString();
  const p = taskPath(d, st.id);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, p);
}

export function list(d) {
  if (!fs.existsSync(tasksDir(d))) return [];
  return fs
    .readdirSync(tasksDir(d))
    .filter((f) => /^T-\d+\.json$/.test(f))
    .map((f) => f.slice(0, -5))
    .sort();
}
