// 작업 상태 저장소. 계획·진행 상황은 대상 저장소가 아니라 여기(앱의 data 폴더)에 둔다.
//
// M2:
//  - 시도 번호(lease): 작업마다 tasks/<id>/lease.json에 현재 시도 번호를 둔다. 중단·재시작·재계획 등으로 번호가 오르면
//    그 전 시도(이전 프로세스 포함)의 응답은 상태를 덮지 못한다: save()는 lease 번호가 메모리 번호보다 크면 쓰지 않는다.
//  - 앱이 쓴 파일(작업 JSON, 설정, 승인 기록, 패치 등)은 크기·mtime·해시를 기억해, 에이전트·관문이 앱 상태를 고쳤는지 검사한다(tampered).
//  - 승인 기록: 사용자 승인 동작은 tasks/<id>/approvals.jsonl에 덧붙인다 (에이전트 쓰기 거부 대상).
//  - 늦은 응답 기록: tasks/<id>/late.jsonl (소유를 잃은 이전 프로세스는 자기 이름의 late.<실행기>.jsonl에만 쓴다).
//
// 수정 1차:
//  - 시도 기록(lease)에 실행기 이름(owner)과 서명(HMAC, 키는 data/.lease-key — 에이전트·관문은 실행 경계에서 읽지 못함)을 넣는다.
//    "다른 실행기가 가져감"은 서명이 맞는 더 큰 시도 번호일 때만이다. 서명이 없거나 틀린 변경은 변조로 보고(호출 뒤 검사) 되돌린다.
//  - 재시작 때 작업 폴더의 앱 파일(lease·승인 기록·늦은 응답 기록·검증본·미완료 패치)을 모두 다시 기억해 검사 대상에 넣는다.
// 수정 2차:
//  - 늦은 응답 기록은 실행기마다 late.<실행기>.jsonl에, 줄마다 서명(HMAC)과 앞 줄 서명 사슬(seq·prev)을 붙여 쓴다.
//    어느 실행기가 쓴 것이든 서명된 정상 추가는 받아들이고, 서명이 없거나 틀린 줄·끊긴 사슬·본 적 있는 파일의 삭제·줄어듦은
//    검사(tampered)와 읽기(readLate의 verified=false, lateProblems)에서 드러낸다. 예전 형식 late.jsonl은 예전 기록으로 읽는다.
//  - 다른 실행기가 가져간 작업에는 늦은 응답 기록 말고는 쓰지 않는다 (writeFile·appendFile이 StaleWriteError).
// 수정 3차:
//  - 확인한 늦은 응답 기록의 기준(파일별 줄 수·마지막 서명, 예전 형식 호환 범위)을 서명한 late-seen.json에 남기고 재시작마다 불러온다.
//    기준은 낮추지 않는다: 앱이 꺼진 동안의 삭제·끝부분 축소·앞부분 변경도 다음 실행기에서 드러난다. 기준 파일이 없거나 서명이
//    틀리면(lease의 서명된 late 표시로 "있어야 함"을 안다) 그 사실을 계속 드러낸다.
//  - 예전 형식 late.jsonl은 기준을 처음 만들 때(수정 3차 이전 작업) 있던 줄만 예전 기록으로 받는다. 새 파일·추가 줄은 받지 않는다.
// 수정 4차:
//  - 기준은 읽을 때와 쓸 때마다 디스크의 최신 서명 기준과 병합한다(파일별 큰 줄 수, 예전 범위·잃음 표시 유지).
//  - 덮어쓰지 않는 저장: 기준은 판 번호를 붙인 late-seen.<번호>.json으로, 판 n을 읽어 병합한 쓰기만 판 n+1을 배타적으로 만든다
//    (임시 파일 → link, 이미 있으면 EEXIST). 진 쪽은 새 판을 다시 읽어 병합한 뒤 그다음 판을 만든다. 그래서 프로세스가 동시에
//    읽기-병합-쓰기를 해도 판마다 앞 판을 모두 담고(단조), 다른 실행기(끝난 작업은 lease를 가져오지 않아 여럿이 쓸 수 있음)의 기준을
//    덮지 않는다. 잠금 파일이 없어 죽은 실행기가 남긴 잠금도 없다. 만든 판은 지우지 않는다(번호를 다시 쓸 수 없게):
//    오래 멈췄던 쓰기도 이미 있는 번호는 만들 수 없고, 읽는 쪽은 서명이 맞는 모든 판을 병합한다. 비용: 기준이 바뀔 때마다 판 하나.
//  - 서명이 맞는 기준의 변경은 변조로 보지 않고 병합한다. 변조(서명 틀림·삭제)의 복구는 예전 사본이 아니라 병합한 기준을 다시 쓴다.
//  - 기준 저장 실패는 문제 목록에 드러내고, 다음 읽기(lateProblems·readLate)에 다시 저장한다.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { upgradeConfig } from './checks.js';
import { emptyReqs, upgradeTask } from './reqs.js';

const MAX_EVENTS = 2000;

/** 다른 시도(재시작한 앱 등)가 이 작업을 가져가서 쓰지 않음 */
export class StaleWriteError extends Error {}

const BASE_RE = /^late-seen(?:\.(\d+))?\.json$/;

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.dir = fs.realpathSync(dir);
    this.tasksDir = path.join(this.dir, 'tasks');
    this.workDir = path.join(this.dir, 'work');
    this.reposFile = path.join(this.dir, 'repos.json');
    fs.mkdirSync(this.tasksDir, { recursive: true });
    /** 이 실행기(Store 인스턴스)의 이름: 시도 기록에 남겨 재시작한 다른 실행기와 구별한다 */
    this.owner = crypto.randomUUID();
    this.keyFile = path.join(this.dir, '.lease-key');
    this.key = loadKey(this.keyFile);
    this.cache = new Map();
    /** 앱이 쓴 파일 → { size, mtimeMs, hash } */
    this.known = new Map();
    /** 작업 → 늦은 응답 기록 확인 기준 { files: {이름: {count, mac}}, legacy: {count, sha}|null, lost: {at, why}|null } */
    this.bases = new Map();
    /** 작업 → 디스크에 있다고 아는 기준 내용 (같으면 다시 쓰지 않음) */
    this.baseWritten = new Map();
    /** 작업 → 기준 저장 실패 사유 (다음 읽기에 다시 시도) */
    this.baseError = new Map();
    /** 작업 → 본 가장 큰 기준 판 번호 */
    this.baseSeq = new Map();
    /** 앱이 쓴 작은 파일의 내용 (변조되면 되돌린다). 작업 JSON은 메모리의 작업으로 다시 쓴다 */
    this.copies = new Map();
    for (const f of fs.readdirSync(this.tasksDir)) {
      if (!f.endsWith('.json')) continue;
      const file = path.join(this.tasksDir, f);
      try {
        const t = upgradeTask(JSON.parse(fs.readFileSync(file, 'utf8')));
        // 예전 설정 testReport: 'node' → node 프로필 (M1b). 디스크는 다음 저장 때 바뀐다
        if (t.config) t.config = upgradeConfig(t.config);
        this.cache.set(t.id, t);
        this.track(file);
        for (const f of appFiles(this.taskFile(t.id))) this.track(f);
        this.loadBase(t.id);
        this.lateProblems(t.id); // 지금 있는 서명된 늦은 응답 기록을 기준에 더함
      } catch {}
    }
    if (fs.existsSync(this.reposFile)) this.track(this.reposFile);
  }

  list() {
    return [...this.cache.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id) {
    return this.cache.get(id);
  }

  newId() {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    for (;;) {
      const id = `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
      if (!this.cache.has(id) && !fs.existsSync(path.join(this.tasksDir, `${id}.json`))) return id;
    }
  }

  create(fields) {
    const at = new Date();
    const id = fields.id || this.newId();
    const t = {
      id,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      paused: false,
      costUsd: 0,
      attempt: 1,
      intent: null,
      reqs: emptyReqs(),
      pendingPlan: null,
      plan: { version: 0, history: [] },
      items: [],
      feedback: [],
      events: [],
      ...fields,
      id,
    };
    this.cache.set(id, t);
    this.bases.set(id, { files: {}, legacy: null, lost: null, seenBad: [] });
    this.persistBase(id);
    this.writeLease(t);
    this.save(t);
    return t;
  }

  save(t) {
    if (this.takenOver(t)) {
      throw new StaleWriteError(`작업 ${t.id}: 시도 ${t.attempt}의 저장을 거부 (현재 시도 ${this.attemptOf(t.id)}, 다른 실행기)`);
    }
    t.updatedAt = new Date().toISOString();
    if (t.events.length > MAX_EVENTS) t.events = t.events.slice(-MAX_EVENTS);
    this.writeFile(path.join(this.tasksDir, `${t.id}.json`), JSON.stringify(t, null, 2));
  }

  /** 작업 폴더 안 파일 경로 (data/tasks/<id>/<name>) */
  taskFile(id, ...name) {
    return path.join(this.tasksDir, id, ...name);
  }

  logFile(t, name) {
    const dir = this.taskFile(t.id, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const n = String(fs.readdirSync(dir).length + 1).padStart(4, '0');
    return path.join(dir, `${n}-${name.replace(/[^\w.-]/g, '_')}.log`);
  }

  // ───────────── 앱이 쓴 파일 기억·검사 ─────────────

  /** 다른 실행기가 가져간 작업의 파일이면 쓰지 않는다 (늦은 응답 기록은 appendLate가 따로 쓴다) */
  guardWrite(file) {
    const rel = path.relative(this.tasksDir, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return;
    const id = rel.split(path.sep)[0].replace(/\.json$/, '');
    const t = this.cache.get(id);
    if (t && this.takenOver(t)) throw new StaleWriteError(`작업 ${id}: 다른 실행기가 가져간 작업이라 쓰지 않음 (${path.basename(file)})`);
  }

  /** 파일을 쓰고(원자적) 내용 해시를 기억한다 */
  writeFile(file, data) {
    this.guardWrite(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, data);
    this.track(file, data);
  }

  track(file, data) {
    try {
      const st = fs.statSync(file);
      const buf = data == null ? fs.readFileSync(file) : Buffer.from(data);
      this.known.set(file, { size: st.size, mtimeMs: st.mtimeMs, hash: sha(buf) });
      if (buf.length <= 2_000_000 && !this.isTaskJson(file)) this.copies.set(file, buf);
      else this.copies.delete(file);
    } catch {
      this.known.delete(file);
      this.copies.delete(file);
    }
  }

  isTaskJson(file) {
    return path.dirname(file) === this.tasksDir && file.endsWith('.json');
  }

  appendFile(file, line) {
    this.guardWrite(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
    this.track(file);
  }

  /** 앱 상태 지문: 앱이 쓴 파일과 작업 JSON 목록, 지금 알려진 늦은 응답 기록 문제 */
  fingerprint() {
    return { files: new Map(this.known), list: this.taskList(), late: new Set(this.allLateProblems().map((p) => p.key)) };
  }

  allLateProblems() {
    return [...this.cache.keys()].flatMap((id) => this.lateProblems(id));
  }

  taskList() {
    try {
      return fs.readdirSync(this.tasksDir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      return [];
    }
  }

  /**
   * 앱이 쓰지 않은 변경: 앱이 쓴 파일은 기억한 크기·mtime·해시와 디스크를 비교하고, 작업 JSON 목록에 새 파일이 있는지 본다.
   * 돌려주는 값: [{ file, kind: 'changed'|'deleted'|'new', message }] (message는 data 폴더 기준 상대 경로)
   */
  tampered(before) {
    const out = [];
    const rel = (f) => path.relative(this.dir, f);
    for (const [file, k] of this.known) {
      if (this.isBaseFile(file)) continue; // 아래: 서명·병합으로 판정 (판 파일은 다른 실행기가 정당하게 바꾼다)
      let st = null;
      try {
        st = fs.statSync(file);
      } catch {}
      if (!st) out.push({ file, kind: 'deleted', message: `${rel(file)} 지워짐` });
      else if (st.size !== k.size || st.mtimeMs !== k.mtimeMs) {
        if (st.size !== k.size || sha(fs.readFileSync(file)) !== k.hash) out.push({ file, kind: 'changed', message: `${rel(file)} 내용이 바뀜` });
      }
    }
    const expected = new Set([...(before?.list || []), ...[...this.known.keys()].filter((f) => this.isTaskJson(f)).map((f) => path.basename(f))]);
    for (const f of this.taskList()) {
      if (!expected.has(f)) out.push({ file: path.join(this.tasksDir, f), kind: 'new', message: `tasks/${f} 새 파일` });
    }
    // 늦은 응답 확인 기준: 서명이 맞으면(다른 실행기의 정당한 증가 포함) 병합만, 서명이 틀리거나 지워졌으면 변조
    for (const id of this.cache.keys()) {
      const st = this.refreshBase(id);
      const bf = this.baseFile(id);
      if (st === 'bad') out.push({ file: bf, kind: 'changed', message: `${rel(bf)} 서명이 맞지 않는 판이 있음` });
      else if (st === 'gone') out.push({ file: bf, kind: 'deleted', message: `${rel(bf)} 지워짐` });
    }
    // 늦은 응답 기록: 서명·사슬·줄 수 확인. 호출 전에 이미 알던 문제는 다시 보고하지 않는다 (기록에는 계속 표시)
    const seen = before?.late || new Set();
    const lateFiles = new Set();
    for (const p of this.allLateProblems()) {
      if (p.persist || seen.has(p.key) || lateFiles.has(p.file)) continue; // 저장 실패는 변조가 아님 (표시·재시도)
      lateFiles.add(p.file);
      if (!out.some((o) => o.file === p.file)) out.push({ file: p.file, kind: 'late', message: `${rel(p.file)} ${p.message}` });
    }
    return out;
  }

  /**
   * 변조된 앱 상태를 되돌린다: 작업 JSON은 메모리의 작업으로 다시 쓰고, 그 밖의 파일은 기억한 내용으로 다시 쓴다.
   * 앱이 만들지 않은 새 작업 JSON은 다음 시작 때 작업으로 읽히지 않게 data/quarantine/로 옮긴다.
   */
  repair(list) {
    for (const { file, kind } of list) {
      try {
        if (kind === 'late') continue; // 다른 실행기의 기록일 수 있어 되돌리지 않는다 (표시만)
        if (this.isBaseFile(file)) {
          // 예전 사본으로 되돌리지 않는다: 메모리 기준(디스크의 마지막 정상 기준과 병합된 것)을 다시 쓴다
          this.persistBase(path.basename(path.dirname(file)));
          continue;
        }
        if (kind === 'new') {
          const q = path.join(this.dir, 'quarantine');
          fs.mkdirSync(q, { recursive: true });
          fs.renameSync(file, path.join(q, `${Date.now()}-${path.basename(file)}`));
        } else if (this.isTaskJson(file)) {
          const t = this.cache.get(path.basename(file, '.json'));
          if (t) this.save(t);
        } else if (this.copies.has(file)) this.writeFile(file, this.copies.get(file));
        else this.track(file);
      } catch {}
    }
  }

  // ───────────── 시도 번호 (lease) ─────────────

  /** 디스크의 시도 기록 (없거나 깨졌으면 null) */
  leaseOf(id) {
    try {
      return JSON.parse(fs.readFileSync(this.taskFile(id, 'lease.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  /** 서명이 맞는 시도 기록의 번호 (없거나 서명이 틀리면 null) */
  attemptOf(id) {
    const l = this.leaseOf(id);
    return l && this.validLease(id, l) ? l.attempt : null;
  }

  /** late: 이 작업에 늦은 응답 확인 기준(late-seen.json)이 있어야 함 (수정 3차 뒤 쓴 lease) — 서명에 들어간다 */
  mac(id, attempt, owner, late = false) {
    return crypto.createHmac('sha256', this.key).update(`${id}:${attempt}:${owner}${late ? ':late' : ''}`).digest('hex');
  }

  validLease(id, l) {
    return Number.isInteger(l?.attempt) && typeof l.owner === 'string' && typeof l.mac === 'string' && l.mac === this.mac(id, l.attempt, l.owner, l.late === 1);
  }

  /**
   * 재시작한 다른 실행기가 이 작업을 가져갔는가: 서명이 맞고, 실행기 이름이 다르고, 시도 번호가 더 크다.
   * 서명이 없거나 틀린 기록(에이전트·관문이 고친 것)은 가져간 것으로 보지 않는다 (호출 뒤 검사가 변조로 잡고 되돌림).
   */
  takenOver(t) {
    const l = this.leaseOf(t.id);
    return Boolean(l && this.validLease(t.id, l) && l.owner !== this.owner && l.attempt > (t.attempt || 0));
  }

  /** 디스크의 시도 기록이 앱이 마지막으로 쓴 것과 다르고, 다른 실행기의 정당한 인계도 아님 (변조) */
  leaseTampered(t) {
    const file = this.taskFile(t.id, 'lease.json');
    const k = this.known.get(file);
    if (!k) return false;
    let buf = null;
    try {
      buf = fs.readFileSync(file);
    } catch {}
    if (buf && sha(buf) === k.hash) return false;
    return !this.takenOver(t);
  }

  writeLease(t) {
    const owner = this.owner;
    this.writeFile(
      this.taskFile(t.id, 'lease.json'),
      JSON.stringify({ attempt: t.attempt, owner, pid: process.pid, at: new Date().toISOString(), late: 1, mac: this.mac(t.id, t.attempt, owner, true) }),
    );
  }

  /**
   * 시도 번호를 올린다 (이전 시도의 응답은 이제 상태를 덮지 못함). 다른 실행기가 이미 가져갔으면 StaleWriteError.
   * 서명이 틀린 기록(변조)은 번호로 쓰지 않고 앱의 기록으로 덮는다 (변조 보고는 호출부가: leaseTampered).
   */
  bump(t) {
    if (this.takenOver(t)) throw new StaleWriteError(`작업 ${t.id}: 이미 시도 ${this.attemptOf(t.id)}가 진행 중 (다른 실행기)`);
    t.attempt = Math.max(this.attemptOf(t.id) || 0, t.attempt || 0) + 1;
    this.writeLease(t);
    return t.attempt;
  }

  /** 재시작: 디스크의 시도 번호를 넘어 새 시도로 가져온다 (이전 프로세스의 응답은 늦은 응답이 됨) */
  claim(t) {
    const l = this.leaseOf(t.id);
    const disk = Number.isInteger(l?.attempt) ? l.attempt : 0; // 서명이 틀려도 번호는 넘는다 (이전 실행기가 쥐지 못하게)
    t.attempt = Math.max(disk, t.attempt || 0) + 1;
    this.writeLease(t);
    return t.attempt;
  }

  // ───────────── 기록 ─────────────

  /**
   * 늦은 응답 기록: 이 실행기 이름의 late.<실행기>.jsonl에 서명·사슬을 붙여 덧붙인다.
   * own: 이 실행기가 작업을 쥐고 있음 → 그 파일을 앱 파일로도 기억한다. 아니면(다른 실행기가 가져감) 기억하지 않는다.
   */
  appendLate(id, rec, { own = true } = {}) {
    const file = this.taskFile(id, `late.${this.owner.slice(0, 8)}.jsonl`);
    const lines = readLines(file);
    const last = lines.length ? safeParse(lines.at(-1)) : null;
    const body = { at: new Date().toISOString(), ...rec, owner: this.owner, seq: lines.length + 1, prev: last?.mac || '' };
    const line = `${JSON.stringify({ ...body, mac: this.lateMac(id, body) })}\n`;
    fs.mkdirSync(this.taskFile(id), { recursive: true });
    fs.appendFileSync(file, line);
    if (own || this.known.has(file)) this.track(file);
    this.lateProblems(id); // 서명된 추가를 기준에 더함 (가져간 작업이면 메모리에만)
  }

  lateMac(id, body) {
    return crypto.createHmac('sha256', this.key).update(`late:${id}:${JSON.stringify(body)}`).digest('hex');
  }

  lateFiles(id) {
    try {
      return fs
        .readdirSync(this.taskFile(id))
        .filter((f) => /^late(\.[\w-]+)?\.jsonl$/.test(f))
        .map((f) => this.taskFile(id, f));
    } catch {
      return [];
    }
  }

  /** 기준 판 파일 이름 (seq 없으면 표시용 이름 late-seen.json — 수정 3차 형식의 판 0과 같은 이름) */
  baseFile(id, seq) {
    return this.taskFile(id, seq ? `late-seen.${String(seq).padStart(8, '0')}.json` : 'late-seen.json');
  }

  isBaseFile(file) {
    return BASE_RE.test(path.basename(file));
  }

  /** 디스크의 기준 판들 (번호 큰 순) */
  baseVersions(id) {
    let names = [];
    try {
      names = fs.readdirSync(this.taskFile(id));
    } catch {}
    return names
      .map((f) => ({ f, m: f.match(BASE_RE) }))
      .filter((x) => x.m)
      .map(({ f, m }) => ({ file: this.taskFile(id, f), seq: m[1] ? Number(m[1]) : 0 }))
      .sort((a, b) => b.seq - a.seq);
  }

  baseMac(id, body) {
    return crypto.createHmac('sha256', this.key).update(`late-seen:${id}:${JSON.stringify(body)}`).digest('hex');
  }

  /**
   * 디스크의 기준: 서명이 맞는 모든 판을 병합한 것.
   * → { state: 'ok'|'bad'|'missing', base, valid(맞는 판 수), maxSeq } — bad: 서명·번호가 맞지 않는 판이 있음
   */
  readDiskBase(id) {
    for (let tries = 0; tries < 5; tries++) {
      const vs = this.baseVersions(id);
      if (!vs.length) return { state: 'missing', base: null, valid: 0, maxSeq: 0 };
      const merged = { files: {}, legacy: null, lost: null, seenBad: [] };
      let valid = 0;
      let bad = 0;
      let gone = 0;
      const badKeys = []; // 서명·번호가 맞지 않는 판: `번호:내용 해시` (이미 확인·기록한 손상은 맞는 판의 seenBad에 있다)
      for (const v of vs) {
        let buf;
        try {
          buf = fs.readFileSync(v.file); // 손상 식별은 원시 바이트로 (문자 디코딩은 파싱에만 — 다른 비 UTF-8 손상이 같은 값이 되지 않게)
        } catch {
          gone += 1; // 목록을 읽은 뒤 사라짐 (앱은 판을 지우지 않으므로 앱 밖 삭제)
          continue;
        }
        const j = safeParse(buf.toString('utf8'));
        const { mac, ...body } = j || {};
        if (j && typeof mac === 'string' && mac === this.baseMac(id, body) && (body.seq ?? 0) === v.seq && body.files && typeof body.files === 'object') {
          this.mergeBase(merged, { files: body.files, legacy: body.legacy || null, lost: body.lost || null, seenBad: body.seenBad || [] });
          valid += 1;
        } else {
          bad += 1;
          badKeys.push(`${v.seq}:${sha(buf)}`);
        }
      }
      if (gone && !valid && !bad) continue; // 목록을 읽는 사이 모두 바뀜 → 다시
      // 이미 확인해 맞는 판에 기록한 손상(같은 번호·같은 내용)은 다시 'bad'로 보지 않는다 (잃음 표시 base.lost는 남아 계속 드러남)
      const fresh = badKeys.filter((k) => !merged.seenBad.includes(k));
      const state = fresh.length ? 'bad' : valid ? 'ok' : bad ? 'bad' : 'missing';
      return { state, base: valid ? merged : null, valid, maxSeq: vs[0].seq, badKeys: fresh };
    }
    return { state: 'missing', base: null, valid: 0, maxSeq: 0 };
  }

  /** 병합(단조): 파일별 더 큰 줄 수, 예전 범위·잃음 표시는 있는 쪽. into가 바뀌었으면 true */
  mergeBase(into, from) {
    let changed = false;
    for (const [name, b] of Object.entries(from.files || {})) {
      const cur = into.files[name];
      if (!cur || b.count > cur.count) {
        into.files[name] = { count: b.count, mac: b.mac };
        changed = true;
      }
    }
    if (!into.legacy && from.legacy) (into.legacy = from.legacy), (changed = true);
    if (!into.lost && from.lost) (into.lost = from.lost), (changed = true);
    for (const k of from.seenBad || []) {
      if (!(into.seenBad ||= []).includes(k)) {
        into.seenBad.push(k);
        changed = true;
      }
    }
    if (into.seenBad) into.seenBad.sort();
    return changed;
  }

  /** 기준 비교용 키: 파일 순서·확인한 손상 순서와 무관 (실행기마다 삽입 순서가 달라도 같은 기준이면 같은 키) */
  baseKey(base) {
    const files = Object.fromEntries(Object.keys(base.files).sort().map((k) => [k, base.files[k]]));
    return JSON.stringify({ files, legacy: base.legacy, lost: base.lost, seenBad: [...(base.seenBad || [])].sort() });
  }

  /** "기준이 있어야 함": 이 실행기가 본 적이 있거나, lease에 서명된 late 표시 */
  baseExpected(id) {
    const l = this.leaseOf(id);
    return this.baseWritten.has(id) || Boolean(l && this.validLease(id, l) && l.late === 1);
  }

  /**
   * 디스크의 최신 기준(모든 맞는 판)을 메모리 기준에 병합한다. 서명이 틀린 판이 있거나, 있어야 할 기준이 없으면 잃음 표시.
   * 돌려줌: 'ok' | 'bad' | 'missing'(처음) | 'gone'(있어야 하는데 없음)
   */
  refreshBase(id) {
    const base = this.bases.get(id);
    if (!base) return 'missing';
    const d = this.readDiskBase(id);
    this.baseSeq.set(id, Math.max(this.baseSeq.get(id) || 0, d.maxSeq));
    if (d.valid) {
      this.mergeBase(base, d.base);
      this.baseWritten.set(id, this.baseKey(d.base));
    }
    if (d.state === 'bad' && !base.lost) base.lost = { at: new Date().toISOString(), why: '서명이 맞지 않음' };
    if (d.state === 'bad') this.mergeBase(base, { files: {}, seenBad: d.badKeys }); // 다음 저장 판에 "확인한 손상"으로 남김
    if (d.state === 'missing') {
      const gone = this.baseExpected(id);
      if (gone && !base.lost) base.lost = { at: new Date().toISOString(), why: '없어짐' };
      this.baseWritten.delete(id);
      return gone ? 'gone' : 'missing';
    }
    return d.state;
  }

  /**
   * 재시작: 서명한 기준을 불러온다. 없거나 서명이 틀리면
   *  - lease가 "기준이 있어야 함"(서명된 late 표시)이거나 기준 파일이 망가졌으면 → 잃었음을 기준에 남김(계속 드러남), 예전 형식 호환 없음
   *  - 아니면(수정 3차 이전 작업) → 지금 있는 예전 형식 late.jsonl만 호환 범위로 기억하고, lease에 late 표시를 서명해 둔다
   */
  loadBase(id) {
    const d = this.readDiskBase(id);
    this.baseSeq.set(id, d.maxSeq);
    const l = this.leaseOf(id);
    const flagged = Boolean(l && this.validLease(id, l) && l.late === 1);
    const base = d.valid ? d.base : { files: {}, legacy: null, lost: null, seenBad: [] };
    if (d.valid) this.baseWritten.set(id, this.baseKey(d.base));
    const expected = d.state !== 'missing' || flagged;
    if (d.state === 'bad') this.mergeBase(base, { files: {}, seenBad: d.badKeys });
    if (d.state === 'bad' && !base.lost) base.lost = { at: new Date().toISOString(), why: '서명이 맞지 않음' };
    else if (d.state === 'missing' && flagged) base.lost = { at: new Date().toISOString(), why: '없어짐' };
    else if (d.state === 'missing') {
      const old = readLines(this.taskFile(id, 'late.jsonl'));
      if (old.length) base.legacy = { count: old.length, sha: sha(old.join('\n')) };
    }
    this.bases.set(id, base);
    this.persistBase(id);
    if (!expected && l && this.validLease(id, l) && l.late !== 1) {
      try {
        this.writeFile(this.taskFile(id, 'lease.json'), JSON.stringify({ ...l, late: 1, mac: this.mac(id, l.attempt, l.owner, true) }));
      } catch {}
    }
  }

  /**
   * 판 파일을 배타적으로 만든다: 임시 파일에 다 쓴 뒤 link (읽는 쪽은 반쯤 쓴 판을 보지 않음). 이미 있으면 false (다른 쓰기가 먼저).
   * 시험이 저장 실패를 흉내 낼 때 바꿔 끼운다.
   */
  publishBase(file, raw) {
    this.guardWrite(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, raw);
    try {
      fs.linkSync(tmp, file);
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /**
   * 기준 저장: 디스크의 최신 판과 병합한 내용을 다음 판으로 배타적으로 만든다 (위 머리말). 같은 내용이면 쓰지 않는다.
   * 다른 실행기가 가져간 작업이면 쓰지 않는다(메모리에만). 실패하면 사유를 남겨 드러내고 다음 읽기에 다시 시도한다.
   */
  persistBase(id) {
    const t = this.cache.get(id);
    const base = this.bases.get(id);
    if (!t || !base || this.takenOver(t)) return;
    for (let tries = 0; tries < 20; tries++) {
      const st = this.refreshBase(id);
      const key = this.baseKey(base);
      if (st === 'ok' && this.baseWritten.get(id) === key) {
        this.baseError.delete(id);
        return;
      }
      const seq = (this.baseSeq.get(id) || 0) + 1;
      const body = { seq, files: base.files, legacy: base.legacy, lost: base.lost, seenBad: base.seenBad || [] };
      let made;
      try {
        made = this.publishBase(this.baseFile(id, seq), JSON.stringify({ ...body, mac: this.baseMac(id, body) }));
      } catch (e) {
        this.baseError.set(id, e.message || String(e));
        return;
      }
      if (!made) continue; // 다른 쓰기가 판 seq를 먼저 만듦 → 그 판을 읽어 병합한 뒤 다음 판으로
      this.baseSeq.set(id, seq);
      this.baseWritten.set(id, key);
      this.baseError.delete(id);
      return; // 앞 판은 지우지 않는다: 지우면 그 번호를 오래 멈췄던 쓰기가 다시 만들 수 있다

    }
    this.baseError.set(id, '다른 실행기와 저장 경합이 계속됨');
  }

  /** 한 파일 확인 → { records(verified 표시), problems, count, lines } */
  checkLateFile(id, file) {
    const lines = readLines(file);
    const records = [];
    const problems = [];
    if (path.basename(file) === 'late.jsonl') {
      // 예전 형식: 처음 확인한 범위(내용 해시가 같을 때)만 예전 기록. 나머지는 서명 없는 기록
      const range = this.bases.get(id)?.legacy;
      const ok = range && lines.length >= range.count && sha(lines.slice(0, range.count).join('\n')) === range.sha;
      lines.forEach((l, k) => {
        const j = safeParse(l) || { broken: l };
        records.push(ok && k < range.count ? { ...j, legacy: true, verified: false } : { ...j, verified: false });
      });
      if (!range) problems.push({ line: 0, message: '작업 시작 뒤 생긴 예전 형식 기록 — 예전 기록으로 받지 않음 (앱 밖 추가)' });
      else if (!ok) problems.push({ line: 0, message: `처음 확인한 예전 기록 ${range.count}줄이 바뀌거나 줄어듦` });
      else if (lines.length > range.count) problems.push({ line: range.count + 1, message: `예전 기록 범위 밖 추가 ${lines.length - range.count}줄 — 예전 기록으로 받지 않음` });
      return { records, problems, count: lines.length, lines };
    }
    let prev = '';
    lines.forEach((l, k) => {
      const j = safeParse(l);
      if (!j) {
        records.push({ broken: l, verified: false });
        problems.push({ line: k + 1, message: `${k + 1}번째 줄을 읽을 수 없음` });
        return;
      }
      const { mac, ...body } = j;
      const ok = typeof mac === 'string' && mac === this.lateMac(id, body) && body.seq === k + 1 && body.prev === prev && path.basename(file) === `late.${String(body.owner).slice(0, 8)}.jsonl`;
      records.push({ ...j, verified: ok });
      if (!ok) problems.push({ line: k + 1, message: `${k + 1}번째 줄의 서명·순서가 맞지 않음 (앱 밖 추가·변경)` });
      prev = typeof mac === 'string' ? mac : '';
    });
    return { records, problems, count: lines.length, lines };
  }

  /** 늦은 응답 기록 문제 (서명·사슬·확인 기준 대비 삭제·줄어듦·앞부분 변경, 예전 형식 범위). 문제 없는 서명된 추가는 기준에 더한다 */
  lateProblems(id) {
    if (!this.bases.has(id)) this.loadBase(id);
    this.refreshBase(id); // 다른 실행기가 확인한 기준까지 (단조 병합)
    const base = this.bases.get(id);
    const out = [];
    const bf = this.baseFile(id);
    const err = this.baseError.get(id);
    if (err) out.push({ file: bf, key: `${bf}#write`, persist: true, message: `늦은 응답 확인 기준을 저장하지 못함 (${err}) — 다음 읽기에 다시 시도` });
    if (base.lost) out.push({ file: bf, key: `${bf}#lost`, message: `늦은 응답 확인 기준이 ${base.lost.why} (앱 밖 삭제·변경, ${base.lost.at}) — 그 전에 확인한 기록의 삭제·줄어듦은 알 수 없음` });
    const files = this.lateFiles(id);
    const names = files.map((f) => path.basename(f));
    for (const [name, b] of Object.entries(base.files)) {
      if (!names.includes(name)) out.push({ file: this.taskFile(id, name), key: `${id}/${name}#gone`, message: `지워짐 (확인한 줄 ${b.count}개)` });
    }
    if (base.legacy && !names.includes('late.jsonl')) out.push({ file: this.taskFile(id, 'late.jsonl'), key: `${id}/late.jsonl#gone`, message: `지워짐 (예전 기록 ${base.legacy.count}줄)` });
    for (const file of files) {
      const name = path.basename(file);
      const { problems, count, lines } = this.checkLateFile(id, file);
      for (const p of problems) out.push({ file, key: `${file}#${p.line}:${p.message}`, message: p.message });
      if (name === 'late.jsonl') continue;
      const b = base.files[name];
      if (b && count < b.count) {
        out.push({ file, key: `${file}#short`, message: `줄 수가 줄어듦 (확인한 ${b.count}줄 → ${count}줄)` });
        continue;
      }
      if (b && safeParse(lines[b.count - 1])?.mac !== b.mac) {
        out.push({ file, key: `${file}#prefix`, message: `확인한 앞부분 ${b.count}줄이 바뀜` });
        continue;
      }
      if (problems.length || !count) continue;
      const last = safeParse(lines.at(-1))?.mac;
      if (!b || b.count !== count || b.mac !== last) base.files[name] = { count, mac: last };
    }
    this.persistBase(id); // 바뀐 것이 없어도: 앞서 실패한 저장을 다시 시도 (같으면 쓰지 않음)
    return out;
  }

  /** 모든 실행기의 늦은 응답 기록 (verified: 서명 확인, legacy: 처음 확인한 예전 형식 범위) */
  readLate(id) {
    this.lateProblems(id);
    return this.lateFiles(id)
      .flatMap((f) => this.checkLateFile(id, f).records)
      .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  }

  /** 사용자 승인 기록 (요구·계획 승인, 가져오기, 수락·반려, 중단). 에이전트 쓰기 거부 대상 */
  appendApproval(id, rec) {
    this.appendFile(this.taskFile(id, 'approvals.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...rec })}\n`);
  }

  approvals(id) {
    return readJsonl(this.taskFile(id, 'approvals.jsonl'));
  }

  approvalsFile(id) {
    return this.taskFile(id, 'approvals.jsonl');
  }

  repoConfig(repo) {
    try {
      // 예전 저장소 설정의 testReport: 'node'는 node 프로필로 읽는다 (새 작업 화면에서 다시 승인해야 쓴다)
      const c = JSON.parse(fs.readFileSync(this.reposFile, 'utf8'))[repo];
      return c ? upgradeConfig(c) : {};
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
    this.writeFile(this.reposFile, JSON.stringify(all, null, 2));
  }
}

/** 키 파일 (없으면 만든다, 소유자만 읽기) */
function loadKey(file) {
  try {
    const k = fs.readFileSync(file);
    if (k.length >= 32) return k;
  } catch {}
  const k = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, k, { mode: 0o600, flag: 'wx' });
    return k;
  } catch {
    return fs.readFileSync(file); // 동시에 만든 다른 실행기의 키
  }
}

/** 작업 폴더의 앱 파일 (관문 로그·실행 보고 폴더 제외): 재시작 때 다시 기억한다 */
function appFiles(dir) {
  const out = [];
  for (const f of ['lease.json', 'approvals.jsonl', 'late.jsonl']) if (fs.existsSync(path.join(dir, f))) out.push(path.join(dir, f));
  for (const sub of ['checkpoints', 'partials']) {
    try {
      for (const f of fs.readdirSync(path.join(dir, sub))) out.push(path.join(dir, sub, f));
    } catch {}
  }
  return out;
}

function readLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function safeParse(l) {
  try {
    return JSON.parse(l);
  } catch {
    return null;
  }
}

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { broken: l };
        }
      });
  } catch {
    return [];
  }
}
