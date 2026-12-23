// 진행 요약: 선택 역할 sum이 있으면 에이전트 호출(계획·구현·수정·검증·중재)이 도는 동안 그 호출의 활동 기록을 가벼운 모델로 한국어 요약한다.
// 요약은 보기 위한 것일 뿐이다: 실패·시간 초과·형식 오류·늦은 응답은 본 호출의 채택·판정·막힘·다음 단계에 영향을 주지 않는다.
// 본 호출이 끝나면 stop()이 기다리지 않고 돌던 요약 프로세스를 끝낸다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgent } from './agents.js';
import { spentUsd } from './derive.js';
import { digestTracker, logFollower } from './events.js';
import { SCHEMAS, buildSumPrompt, validateSum } from './prompts.js';
import { signalGroup } from './proc.js';

/** 요약을 새로 시작하는 최소 간격(직전 요약 시작 기준). 서버 경로는 이 값 그대로다(시험만 runTask의 sumTiming으로 줄인다) */
export const SUM_GAP_MS = 60_000;
/** 첫 요약은 호출 시작 뒤 이만큼 지나서부터 */
export const SUM_FIRST_MS = 30_000;
/** 로그를 이어 읽는 주기 */
export const SUM_POLL_MS = 2_000;
/** 요약 호출 하나의 시간 한도 */
export const SUM_TIMEOUT_MS = 90_000;

// 살아 있는 요약 프로세스: POSIX 그룹 번호와 중단 컨트롤러 (서버 종료·프로세스 끝에서 stopSummaries로 끝낸다)
const groups = new Set();
const controllers = new Set();
let hooked = false;

/** 살아 있는 요약 프로세스를 모두 끝낸다 (동기: process 'exit'에서도 부른다). 끝낸 수 */
export function stopSummaries() {
  let n = 0;
  for (const ctl of controllers) {
    ctl.abort();
    n++;
  }
  controllers.clear();
  for (const g of groups) if (process.platform !== 'win32') signalGroup(g, 'SIGKILL');
  groups.clear();
  return n;
}

/** 요약 에이전트의 빈 작업 폴더 (도구가 없거나 읽기 전용이어도 볼 것이 없게) */
function emptyDir() {
  const d = path.join(os.tmpdir(), 'logpose-sum');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/**
 * 호출 하나에 붙는 요약기.
 * opts: { st(상태 기록), c(대상 호출 기록), role, round(회차 번호), cfg(roles.sum), logFile(대상 호출 로그), root(격리 사본 — 경로를 상대 경로로),
 *   files(n) → { log, schema, out, prompt }(요약 호출 기록 파일), save(), addCost(usd)(요약 비용 반영), signal(Runner 중단 신호), agentOpts(플랫폼 인수),
 *   timing:{ gapMs, firstMs, pollMs, timeoutMs }, run(요약 실행 — 시험이 가짜로 바꾼다) }
 * 새 활동이 있고, 도는 요약이 없고, 첫 대기·직전 시작 뒤 간격이 지났고, 쓴 비용이 한도 안일 때만 요약 호출을 시작한다.
 * 결과는 c.summary = { at(응답 시각), upto(입력에 넣은 활동의 로그 경계 바이트), now, why, done, conditions }. 실패는 c.sumError에만 남긴다.
 * 비용은 문구와 따로 응답마다 한 번 addCost로 더한다(늦게 온 응답도 금액만).
 */
export class Summarizer {
  constructor({ st, c, role, round, cfg, logFile, root = '', files, save, addCost, signal, agentOpts = {}, timing = {}, run = runAgent }) {
    Object.assign(this, { st, c, role, round, cfg, logFile, files, save, signal, agentOpts, run });
    // 요약 비용 반영(엔진이 준다: 실행 중이면 지금 상태, 실행이 끝났으면 저장된 최신 상태의 같은 호출). 없으면 이 호출 기록에 더해 저장
    this.addCost =
      addCost ||
      ((usd) => {
        c.sumUsd = (c.sumUsd ?? 0) + usd;
        save();
      });
    this.gapMs = timing.gapMs ?? SUM_GAP_MS;
    this.firstMs = timing.firstMs ?? SUM_FIRST_MS;
    this.pollMs = timing.pollMs ?? SUM_POLL_MS;
    this.timeoutMs = timing.timeoutMs ?? SUM_TIMEOUT_MS;
    this.digest = digestTracker({ root });
    this.follow = logFollower();
    this.root = root;
    this.gen = 0; // stop()이 올린다: 늦게 온 결과를 버린다
    this.used = 0; // 직전 요약에 넣은 마지막 활동 번호
    this.count = 0;
    this.lastStart = null;
    this.ctl = null;
    this.timer = null;
  }

  start() {
    this.t0 = Date.now();
    this.timer = setInterval(() => this.tick(), this.pollMs);
    this.timer.unref?.();
    return this;
  }

  /** 멈춘다: 타이머를 끄고 도는 요약을 끝낸다(기다리지 않는다). 그 뒤 결과는 버린다 */
  stop() {
    this.gen++;
    clearInterval(this.timer);
    this.timer = null;
    this.ctl?.abort();
  }

  tick() {
    try {
      if (!this.timer) return;
      const at = new Date().toISOString();
      this.follow.read(this.logFile, { root: this.root }, (lines) => this.digest.push(lines, at));
      if (this.ctl) return; // 한 호출에 요약은 동시에 하나
      const now = Date.now();
      if (now - this.t0 < this.firstMs) return;
      if (this.lastStart != null && now - this.lastStart < this.gapMs) return;
      if (this.digest.seq <= this.used) return; // 새 활동이 없으면 부르지 않는다
      if (spentUsd(this.st) > this.st.task.limits.maxUsd) return; // 비용 한도를 넘었으면 새 요약을 시작하지 않는다
      this.launch(now);
    } catch (e) {
      this.c.sumError = `요약 준비 실패: ${e.message}`;
    }
  }

  launch(now) {
    const gen = this.gen;
    const { c, st } = this;
    const items = this.digest.since(this.used);
    this.used = this.digest.seq;
    // 입력에 넣은 활동의 경계: 이 위치(로그 바이트) 앞에서 끝난 줄까지 읽었다. 화면은 이 뒤에서 끝난 활동을 '요약 이후 새 활동'으로 안다
    const upto = this.follow.mark();
    this.lastStart = now;
    const n = ++this.count;
    const ctl = new AbortController();
    this.ctl = ctl;
    controllers.add(ctl);
    const onAbort = () => ctl.abort();
    this.signal?.addEventListener?.('abort', onAbort, { once: true });
    if (this.signal?.aborted) ctl.abort();
    if (!hooked) {
      hooked = true;
      process.on('exit', stopSummaries);
    }
    const work = this.role === 'impl' || this.role === 'fix';
    const prompt = buildSumPrompt({ task: st.task, round: this.round, attempt: n, role: this.role, call: c.n, items, prev: c.summary ?? null });
    const files = this.files(n);
    let pgid = null;
    const done = (r) => {
      controllers.delete(ctl);
      if (pgid) groups.delete(pgid);
      this.signal?.removeEventListener?.('abort', onAbort);
      if (this.ctl === ctl) this.ctl = null;
      // 비용은 문구 채택과 따로: 확인한 유한한 금액은 응답마다 한 번, 늦게 왔어도(본 호출이 끝남·중단·서버 종료 뒤) 원래 호출의 요약 소계에 더한다
      if (typeof r?.usd === 'number' && Number.isFinite(r.usd)) {
        try {
          this.addCost(r.usd);
        } catch {}
      }
      // 문구·오류 상태: 멈춘 뒤(본 호출이 끝남·중단)나 본 호출이 더 이상 진행 중이 아니면 버린다
      if (gen !== this.gen || c.status !== 'running' || r?.aborted) return;
      const v = r?.failed ? null : r?.output === undefined ? null : validateSum(r.output, { task: st.task, work });
      if (v?.ok) {
        c.summary = { at: new Date().toISOString(), upto, ...v.value };
        delete c.sumError;
      } else {
        c.sumError = r?.failed || (r?.timedOut ? '요약 시간 초과' : v ? `요약 형식 오류: ${v.errors.join('; ').slice(0, 300)}` : `요약 반환을 해석할 수 없음: ${String(r?.raw ?? '').slice(0, 200)}`);
      }
      try {
        this.save();
      } catch {}
    };
    let p;
    try {
      fs.writeFileSync(files.prompt, prompt);
      p = this.run({
        kind: this.cfg.kind,
        role: 'sum',
        model: this.cfg.model,
        effort: this.cfg.effort,
        cwd: emptyDir(),
        prompt,
        schema: SCHEMAS.sum,
        files,
        timeoutMs: this.timeoutMs,
        signal: ctl.signal,
        onSpawn: (g) => {
          pgid = g;
          groups.add(g);
        },
        ...this.agentOpts,
      });
    } catch (e) {
      p = Promise.reject(e);
    }
    Promise.resolve(p).then(done, (e) => done({ failed: `요약 실패: ${e?.message || e}` }));
  }
}
