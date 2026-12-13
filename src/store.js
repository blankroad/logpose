// 작업 상태 저장소. 계획·진행 상황은 대상 저장소가 아니라 여기(앱의 data 폴더)에 둔다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { emptyReqs, upgradeTask } from './reqs.js';

const MAX_EVENTS = 2000;

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.tasksDir = path.join(dir, 'tasks');
    this.reposFile = path.join(dir, 'repos.json');
    fs.mkdirSync(this.tasksDir, { recursive: true });
    this.cache = new Map();
    for (const f of fs.readdirSync(this.tasksDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const t = upgradeTask(JSON.parse(fs.readFileSync(path.join(this.tasksDir, f), 'utf8')));
        this.cache.set(t.id, t);
      } catch {}
    }
  }

  list() {
    return [...this.cache.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id) {
    return this.cache.get(id);
  }

  create(fields) {
    const at = new Date();
    const stamp = at.toISOString().slice(0, 19).replace(/[-:T]/g, '');
    const id = `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
    const t = {
      id,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      paused: false,
      costUsd: 0,
      intent: null,
      reqs: emptyReqs(),
      pendingPlan: null,
      plan: { version: 0, history: [] },
      items: [],
      feedback: [],
      events: [],
      ...fields,
    };
    this.cache.set(id, t);
    this.save(t);
    return t;
  }

  save(t) {
    t.updatedAt = new Date().toISOString();
    if (t.events.length > MAX_EVENTS) t.events = t.events.slice(-MAX_EVENTS);
    writeAtomic(path.join(this.tasksDir, `${t.id}.json`), JSON.stringify(t, null, 2));
  }

  logFile(t, name) {
    const dir = path.join(this.tasksDir, t.id, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const n = String(fs.readdirSync(dir).length + 1).padStart(4, '0');
    return path.join(dir, `${n}-${name.replace(/[^\w.-]/g, '_')}.log`);
  }

  repoConfig(repo) {
    try {
      return JSON.parse(fs.readFileSync(this.reposFile, 'utf8'))[repo] || {};
    } catch {
      return {};
    }
  }

  setRepoConfig(repo, cfg) {
    let all = {};
    try {
      all = JSON.parse(fs.readFileSync(this.reposFile, 'utf8'));
    } catch {}
    all[repo] = cfg;
    writeAtomic(this.reposFile, JSON.stringify(all, null, 2));
  }
}
