#!/usr/bin/env node
// logpose CLI. 종료 코드: 성공 0, 사용자 입력 오류 2, 작업이 BLOCKED·LIMIT·ABORTED로 끝남(또는 가져오기 거부) 1.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AppUsage, parseFlags } from '../src/appconfig.js';
import * as D from '../src/derive.js';
import * as E from '../src/engine.js';
import * as S from '../src/store.js';

const USAGE = `사용법:
  logpose create <작업 파일.json | ->   작업을 만들고 끝까지 실행 (첫 줄에 작업 id)
  logpose list                          작업 목록
  logpose show <id>                     조건 표·회차 요약·남은 것
  logpose abort <id>                    중단 (실행 중이면 프로세스 정리 뒤 ABORTED)
  logpose retry <id>                    BLOCKED 작업을 막힌 단계부터 다시
  logpose import <id> --mode patch|branch
  logpose serve [--port N]              현황판 서버 (127.0.0.1, 기본 포트 4777, 0이면 빈 포트)
  logpose app [--local] [--port N]      데스크톱 앱 (떠 있는 서버를 쓰거나 서버와 함께 시작)
  logpose app --remote <ssh대상> [--remote-port N] [--port N] [--timeout 초] [--save]
                                        SSH 터널로 원격 서버의 현황판을 여는 앱
  logpose up [--port N] [--timeout 초]  서버가 없으면 앱을 띄우고 응답할 때까지 기다림 (에이전트용)
  logpose install [--bin DIR] [--no-skills] [--no-path]
                                        logpose 명령과 Claude·Codex 스킬 링크 만들기
  logpose uninstall [--bin DIR] [--no-path]
데이터 폴더: LOGPOSE_DATA (기본 ./data)`;

class Usage extends Error {}

// ───────────── 표 ─────────────
const wide = (ch) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch);
const width = (s) => [...String(s)].reduce((n, ch) => n + (wide(ch) ? 2 : 1), 0);
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - width(s)));
function table(head, rows) {
  const all = [head, ...rows].map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c))));
  const ws = head.map((_, i) => Math.max(...all.map((r) => width(r[i] || ''))));
  return all.map((r) => r.map((c, i) => (i === r.length - 1 ? c : pad(c, ws[i]))).join('  ').trimEnd()).join('\n');
}

const money = (usd, unknown) => `$${(usd || 0).toFixed(2)}${unknown ? ` (+미상 ${unknown}건)` : ''}`;
const secs = (ms) => (ms == null ? '-' : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);
const statusText = (st) => (st.status === 'BLOCKED' && st.blocked ? `BLOCKED(${st.blocked.label})` : st.status);

function finalLine(st) {
  const o = D.overview(st);
  let s = `${st.id} ${statusText(st)} — ${o.round}회차, 조건 ${o.met}/${o.total} 충족, 비용 ${money(o.usd, o.usdUnknown)}`;
  if (st.status === 'BLOCKED' && st.blocked) s += `\n사유: ${st.blocked.reason}${st.blocked.files?.length ? `\n바뀐 원본 파일: ${st.blocked.files.join(', ')}` : ''}`;
  return s;
}
const endCode = (st) => (st.status === 'READY' || st.status === 'DONE' ? 0 : 1);

function show(st) {
  const out = [];
  const o = D.overview(st);
  out.push(`${st.id}  ${statusText(st)}  ${st.title}`, `목적: ${st.task.purpose}`, `저장소: ${st.origin} · 기준 ${String(st.base.commit || '').slice(0, 10)} · ${o.round}/${st.task.limits.maxRounds}회차 · 비용 ${money(o.usd, o.usdUnknown)} / 한도 $${st.task.limits.maxUsd}`);
  if (st.blocked) out.push(`사유: ${st.blocked.reason}${st.blocked.files?.length ? ` (${st.blocked.files.join(', ')})` : ''}`);
  if (st.imported) out.push(`가져옴: ${st.imported.mode}${st.imported.branch ? ` → ${st.imported.branch}` : ''} (${st.imported.at})`);

  const tbl = D.conditionTable(st);
  const rounds = st.rounds.map((r) => `${r.n}회차`);
  out.push('', '완료 조건');
  out.push(table(['조건', '검증', ...rounds, '지금', '증거', '내용'], tbl.map((c) => [c.id, c.verify, ...c.rounds.map((r) => r.status), c.now.status, `${c.now.have}/${c.now.need}`, c.text])));

  out.push('', '회차별 과정');
  for (const r of D.roundSummaries(st)) {
    const aimed = r.aimed.kind === 'impl' ? '구현 (조건 전체)' : `수정 ${r.aimed.fixes.map((f) => `${f.id}${f.condition ? `(${f.condition})` : ''}`).join(', ')}`;
    const steps = r.steps.map((s) => `#${s.n} ${s.role}${s.attempt > 1 ? `·재${s.attempt}` : ''} ${s.status} ${secs(s.ms)}${s.usd != null ? ` $${s.usd.toFixed(2)}` : ''}`).join(' → ');
    const ch = r.result.changes.map((c) => `${c.id} ${c.from ?? '-'}→${c.to}`).join(', ');
    out.push(`${r.round}회차  풀려던 것: ${aimed}`, `       거친 단계: ${steps || '(없음)'}`, `       결과: ${ch || '변화 없음'} · 새 지적 ${r.result.newFindings}(차단 ${r.result.blocking}) · 수정 ${r.result.fixes ?? '-'} · ${r.result.outcome ?? '진행 중'} · ${secs(r.ms)} ${money(r.usd, r.usdUnknown)}`);
  }

  const R = D.remaining(st);
  out.push('', `남은 것 — READY까지${R.now.running.length ? ` (진행 중: ${R.now.running.join('·')})` : ''}`);
  const toReady = [
    ...R.toReady.waiting.map((w) => [w.id, '판정 대기', w.missing.join('·')]),
    ...R.toReady.openFixes.map((l) => [l.id, `${l.condition ?? '-'} ${l.now}`, `${l.fix?.id ?? ''} ${l.text}`]),
  ];
  out.push(toReady.length ? table(['항목', '상태', '내용'], toReady) : '(없음)');
  out.push('', '남은 것 — 조건 밖');
  out.push(R.outside.length ? table(['지적', '조건', '구분', '출처', '내용'], R.outside.map((l) => [l.id, l.condition ?? '-', l.why, `${l.source} ${l.round}회차`, l.text])) : '(없음)');

  const lives = D.findingLives(st);
  if (lives.length) {
    out.push('', '지적');
    out.push(table(['지적', '조건', '위치', '심각도', '중재', '지금', '내용'], lives.map((l) => [l.id, l.condition ?? '-', `${l.file}${l.line ? `:${l.line}` : ''}`, l.severity, l.decision?.decision ?? '-', l.now, l.text])));
  }
  return out.join('\n');
}

// ───────────── 명령 ─────────────
function readTaskFile(arg) {
  if (!arg) throw new Usage('작업 파일 경로 또는 - 가 필요함');
  let text;
  try {
    text = arg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(arg, 'utf8');
  } catch (e) {
    throw new Usage(`작업 파일을 읽을 수 없음: ${e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Usage(`작업 파일이 JSON이 아님: ${e.message}`);
  }
}

const needId = (id) => {
  if (!id) throw new Usage('작업 id가 필요함');
  return id;
};

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  const dataDir = S.dataDir();
  switch (cmd) {
    case 'create': {
      const raw = readTaskFile(rest[0]);
      await E.recover({ dataDir });
      const { id } = E.createTask(raw, { dataDir });
      console.log(id);
      const st = await E.runTask(id, { dataDir });
      console.log(finalLine(st));
      return endCode(st);
    }
    case 'list': {
      await E.recover({ dataDir });
      const rows = S.list(dataDir).map((id) => {
        const o = D.overview(S.load(dataDir, id));
        return [o.id, o.status === 'BLOCKED' && o.blocked ? `BLOCKED(${o.blocked.label})` : o.status, o.round, `${o.met}/${o.total}`, money(o.usd, o.usdUnknown), o.title];
      });
      console.log(rows.length ? table(['작업', '상태', '회차', '조건', '비용', '제목'], rows) : '(작업 없음)');
      return 0;
    }
    case 'show': {
      await E.recover({ dataDir });
      const st = S.load(dataDir, needId(rest[0]));
      if (!st) throw new E.UserError(`작업 없음: ${rest[0]}`);
      console.log(show(st));
      return 0;
    }
    case 'abort': {
      const st = await E.abortTask(needId(rest[0]), { dataDir });
      console.log(finalLine(st));
      return st.status === 'ABORTED' ? 0 : 1;
    }
    case 'retry': {
      const st = await E.retryTask(needId(rest[0]), { dataDir });
      console.log(finalLine(st));
      return endCode(st);
    }
    case 'import': {
      const id = needId(rest.find((a, i) => !a.startsWith('--') && rest[i - 1] !== '--mode'));
      const i = rest.indexOf('--mode');
      const mode = i >= 0 ? rest[i + 1] : rest.find((a) => a.startsWith('--mode='))?.slice(7);
      if (!mode) throw new Usage('--mode patch|branch 가 필요함');
      const st = await E.importTask(id, mode, { dataDir });
      console.log(`${id} DONE — ${st.imported.mode === 'branch' ? `브랜치 ${st.imported.branch} (${st.imported.commit.slice(0, 10)})` : `원본 작업 트리에 적용: ${st.imported.files.join(', ') || '변경 없음'}`}`);
      return 0;
    }
    case 'serve': {
      const i = rest.indexOf('--port');
      const v = i >= 0 ? rest[i + 1] : rest.find((a) => a.startsWith('--port='))?.slice(7);
      let port = 4777;
      if (v !== undefined) {
        if (!/^\d+$/.test(v) || Number(v) > 65535) throw new Usage(`--port는 0~65535 정수여야 함 (${v})`);
        port = Number(v);
      }
      const { startServer } = await import('../src/server.js');
      const srv = await startServer({ dataDir, port });
      console.log(`logpose: ${srv.url}`);
      await new Promise((resolve) => {
        const stop = () => srv.close().then(resolve);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }
    case 'app': {
      const { runApp } = await import('../desktop/app.js');
      return runApp(rest);
    }
    case 'up': {
      const { up } = await import('../src/up.js');
      return up(rest);
    }
    case 'install':
    case 'uninstall': {
      const I = await import('../src/install.js');
      const f = parseFlags(rest, { bin: 'value', 'no-path': 'flag', ...(cmd === 'install' && { 'no-skills': 'flag' }) });
      const r = I[cmd]({ root: fileURLToPath(new URL('..', import.meta.url)), bin: f.bin, skills: !f['no-skills'], path: !f['no-path'] });
      console.log(r.lines.join('\n'));
      return r.code;
    }
    default:
      throw new Usage(`알 수 없는 명령: ${cmd}`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    const usage = e instanceof Usage || e instanceof AppUsage;
    if (usage || e instanceof E.UserError || e instanceof E.TaskFileError) {
      console.error(e.message);
      if (usage) console.error(USAGE);
      process.exit(2);
    }
    console.error(e instanceof E.ImportError ? e.message : e.stack || String(e));
    process.exit(1);
  },
);
