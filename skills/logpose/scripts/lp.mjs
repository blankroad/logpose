#!/usr/bin/env node
// logpose v2 서버를 다루는 도우미 (의존성 없음, Node 20+). API를 curl로 직접 부르지 말고 이것을 쓴다.
// 사용법: node lp.mjs [--port 4777] <명령> ...
//   status [id]                  서버 확인과 작업 목록. id를 주면 완료 조건 표·남은 것·막힌 사유·할 수 있는 동작
//   create <작업 파일.json | ->   작업 만들기 (POST /api/tasks) → 작업 id
//   wait <id> [--timeout 초]      RUNNING이 끝나거나 멈출 때(PLANNED·READY·LIMIT·BLOCKED·ABORTED·DONE)까지 기다린 뒤 status <id>
//                                시간 초과는 종료 코드 2 (실패 아님, 다시 건다). 기본 3600초, 확인 간격 --interval 초(기본 5)
//   approve <id> [--rounds n] [--usd x] [--min m] [--goal "…"] [--answer "…"]… [--one-team]
//                                PLANNED 작업의 계획을 승인하고 1회차 구현 시작 (적지 않은 한도는 제안값, 고정 한도는 바꿀 수 없음,
//                                --goal을 주면 그 글이 확정 목표, 없으면 계획의 목표. --answer는 계획의 질문 순서대로 질문마다 하나,
//                                답 없는 질문은 --answer "" — 개수가 질문 수와 다르면 서버가 거부.
//                                계획이 팀을 나눴으면 기본은 팀대로 동시에, --one-team이면 한 팀으로(한도 제안도 한 팀 기준))
//   abort <id>                   중단 (RUNNING·PLANNED·BLOCKED)
//   retry <id> [--usd x] [--min m]
//                                BLOCKED 작업을 막힌 단계부터 다시. --usd·--min을 주면 비용 한도·호출 시간을 그 값으로 올린 뒤
//                                (지금 값보다 커야 함, 회차 한도는 바꾸지 않음)
//   import <id> patch|branch     READY·LIMIT 작업을 원본에 가져오기
//   cleanup <id>                 끝난 작업(DONE·ABORTED) 정리: 격리 사본과 원본에 합쳐진 가져오기 브랜치를 지운다(기록은 남김)
//   cleanup --done <저장소 경로>  그 저장소의 DONE·ABORTED 중 정리 안 한 것 전부 정리
//   diff <id> [파일]              시작 상태 대비 바뀐 파일(조건 표시), 파일을 주면 그 파일의 diff
//   call <id> <n>                호출 n의 역할·모델·시간·비용·토큰·오류·구조화 반환·출력 끝
//   url [id]                     화면 주소
//   wake <id>                    작업이 멈추면 깨울 곳을 지금 이 Herdr 패인의 에이전트로 (create·approve·retry는 저절로 등록한다)
// Herdr 안의 에이전트가 create·approve·retry를 하면, 작업이 멈출 때(승인 대기·통합 준비됨·한도 도달·막힘·중단됨) 서버가 그 패인에 알린다
// 종료 코드: 0 성공, 1 서버 거부·연결 실패·사용법 오류, 2 wait 시간 초과
import fs from 'node:fs';
import path from 'node:path';

// 승인 옵션(--rounds·--usd·--min·--goal·--answer)은 다른 옵션을 떼거나 같은 옵션의 값을 덮기 전에 원래 순서에서 모든 등장을 검사한다:
// 바로 뒤 토큰이 없거나 빈 문자열이거나 다른 옵션(--port 등)이면 그 옵션을 limitMissing에 적는다(첫 것). 같은 옵션이 여러 번이면 마지막 값.
// --answer만은 여러 번 쓰면 순서대로 모으고(answer 배열), 바로 뒤 인수를 무엇이든(빈 문자열 '답 없음', --로 시작하는 글도) 답으로 받는다.
// 등록한 이름만 일치시키고(Map: constructor 같은 이름은 옵션이 아님), 명령에 맞는 옵션만 뗀다(approve는 승인 옵션, retry는 --usd·--min,
// 그 밖의 명령은 떼지 않는다 — 다른 명령의 위치 인수 보존)
const LIMIT_FLAGS = new Map([
  ['--rounds', 'maxRounds'],
  ['--usd', 'maxUsd'],
  ['--min', 'callTimeoutMin'],
  ['--goal', 'goal'], // 한도가 아니라 확정 목표(글). 값 검사는 한도 옵션과 같다
  ['--answer', 'answer'], // 계획 질문의 답(질문 순서대로 반복)
]);
const RETRY_FLAGS = new Map([
  ['--usd', 'maxUsd'],
  ['--min', 'callTimeoutMin'],
]);
const USAGE_APPROVE = 'lp approve <id> [--rounds n] [--usd x] [--min m] [--goal "…"] [--answer "…"]…'; // 팀을 나눈 계획만 [--one-team] (상태 출력의 동작 줄에)
const USAGE_RETRY = 'lp retry <id> [--usd x] [--min m]';
function parseArgs(raw, flags) {
  const args = [];
  const limitFlags = {};
  let limitMissing = null;
  for (let i = 0; i < raw.length; i++) {
    const k = flags ? flags.get(raw[i]) : undefined;
    if (!k) {
      args.push(raw[i]);
      continue;
    }
    const v = raw[i + 1];
    // --answer는 바로 뒤 인수를 접두사와 관계없이 답으로 소비한다(--specs=nano.specs 같은 빌드 옵션도 답). 뒤에 인수가 없을 때만 값 없음
    if (k === 'answer' ? v === undefined : v === undefined || v === '' || v.startsWith('--')) {
      limitMissing ??= raw[i];
      continue;
    }
    if (k === 'answer') (limitFlags.answer ??= []).push(v);
    else limitFlags[k] = v;
    i++;
  }
  const take = (name, def) => {
    const i = args.indexOf(`--${name}`);
    if (i < 0) return def;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const port = take('port', process.env.LOGPOSE_PORT || '4777');
  const timeout = take('timeout', '3600');
  const interval = take('interval', '5');
  return { args, limitFlags, limitMissing, port, timeout, interval };
}
let parsed = parseArgs(process.argv.slice(2), LIMIT_FLAGS);
if (parsed.args[0] === 'retry') parsed = parseArgs(process.argv.slice(2), RETRY_FLAGS);
else if (parsed.args[0] !== 'approve') parsed = parseArgs(process.argv.slice(2), null);
// approve --one-team: 값 없는 옵션 (계획이 나눈 팀을 한 팀으로 돌려 승인). --answer 값으로 쓰인 것은 옵션이 아니다
let oneTeam = false;
if (parsed.args[0] === 'approve') {
  const i = parsed.args.indexOf('--one-team');
  if (i >= 0) {
    oneTeam = true;
    parsed.args.splice(i, 1);
  }
}
const { args, port } = parsed;
const { goal: goalFlag, answer: answerFlags, ...approveFlags } = parsed.limitFlags;
const approveMissing = parsed.limitMissing;
const timeoutSec = Number(parsed.timeout);
const intervalSec = Number(parsed.interval);
const base = `http://127.0.0.1:${port}`;
const END = new Set(['PLANNED', 'READY', 'LIMIT', 'BLOCKED', 'ABORTED', 'DONE']);

// Windows: 파이프로 받는 출력이 process.exit에 잘리지 않게, 끝낼 때 표준 출력·오류를 비운 뒤 나간다(quit가 던진 Quit를 받아서).
// macOS·Linux는 지금처럼 process.exit
const WIN = process.platform === 'win32';
class Quit extends Error {}
const flushExit = (code) => process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
if (WIN) {
  process.on('uncaughtException', (e) => {
    if (!(e instanceof Quit)) {
      console.error(e?.stack || String(e));
      process.exitCode = 1;
    }
    flushExit(process.exitCode ?? 0);
  });
}
function quit(code) {
  if (!WIN) process.exit(code);
  process.exitCode = code;
  throw new Quit();
}

function die(msg, code = 1) {
  console.error(msg);
  quit(code);
}

/** quiet: 거부돼도 끝내지 않고 { error }를 돌려준다 (여러 작업을 차례로 다룰 때) */
async function api(method, path, body, { quiet = false } = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: method === 'POST' ? { 'x-todo-client': '1', 'content-type': 'application/json' } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    die(`서버에 연결할 수 없음: ${base}\n서버를 먼저 띄운다 (SKILL.md "1. 서버").`);
  }
  const text = await res.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    j = { error: text };
  }
  if (!res.ok) {
    if (quiet) return { error: `거부됨 (${res.status}) ${j.error || text}` };
    const errs = (j.errors || []).map((e) => `- ${e.field}: ${e.message}`).join('\n');
    die(`거부됨 (${res.status}) ${method} ${path}\n${j.error || text}${errs ? `\n${errs}` : ''}`);
  }
  return j;
}

// ───────────── 표 ─────────────
const wide = (ch) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch);
const width = (s) => [...String(s)].reduce((n, ch) => n + (wide(ch) ? 2 : 1), 0);
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - width(s)));
function table(head, rows) {
  const all = [head, ...rows].map((r) => r.map((c) => (c === null || c === undefined ? '' : String(c))));
  const ws = head.map((_, i) => Math.max(...all.map((r) => width(r[i] || ''))));
  return all.map((r) => r.map((c, i) => (i === r.length - 1 ? c : pad(c, ws[i]))).join('  ').trimEnd()).join('\n');
}

// 표 칸: 줄바꿈·연속 공백만 접고 자르지 않는다 (사용자에게 원문을 그대로 전해야 하므로). 여러 줄 원문은 아래 "원문" 절에 그대로
const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const multi = (s) => one(s) !== String(s ?? '');
/** 원문 한 항목: 한 줄이면 "  이름: 글", 여러 줄이면 "  이름:" 다음 줄부터 글 그대로 */
const field = (name, s) => (s == null || s === '' ? null : multi(s) ? `  ${name}:\n${s}` : `  ${name}: ${s}`);
const money = (usd, unknown) => `$${(Number(usd) || 0).toFixed(2)}${unknown ? ` (+codex 비용 미상 ${unknown}건)` : ''}`;
/** 경과: 42s · 3m5s. 초로 먼저 반올림한 뒤 분·초로 나눈다(59분 59.6초 → 60m0s, '59m60s'나 '60s'가 나오지 않는다) */
const dur = (ms) => {
  if (ms == null || !Number.isFinite(Number(ms))) return '-';
  const s = Math.round(Number(ms) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
};
const COND = { met: '충족', unmet: '미충족', checking: '확인 중', 'n/a': '-' };
const JUDGE = { met: '✓', unmet: '✗', unknown: '?' };
const judge = (v) => (v == null ? '·' : JUDGE[v] || v);
const ROLE = { plan: '계획', impl: '구현', fix: '수정', check: '검사', rev1: '검증1', rev2: '검증2', med: '중재', lint: '린트', lintStart: '린트(시작 상태)' };
const screen = (id) => (id ? `${base}/#/${id}` : base);
// 진행 단계 글: 계획 | 팀 단계 | 합치기 | 전체 검증 n/m회차 (팀이 없는 작업은 계획 또는 n/m회차 — 지금과 같다)
const PHASE = { plan: '계획', teams: '팀 단계', merge: '합치기' };
const TEAM_PHASE = { teams: '팀마다 동시에 회차를 도는 중', merge: '팀 결과를 합치는 중', all: '팀 결과를 합친 뒤 전체 검증' };
const phaseText = (d) => (d.phase === 'all' ? `전체 검증 ${d.round}/${d.maxRounds}회차` : PHASE[d.phase] ?? `${d.round}/${d.maxRounds}회차`);

/** 줄바꿈(과 그 앞뒤 공백)을 공백 하나로: 여러 줄 오류 메시지도 한 줄에 */
const oneLine = (s) => String(s ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
/** 정리 기록 한 줄: '지움: … · 남김: what (이유)'. 항목명·이유의 줄바꿈은 공백으로 */
const cleanedText = (c) => `${c.removed?.length ? `지움: ${c.removed.map(oneLine).join(', ')}` : '지운 것 없음'}${c.kept?.length ? ` · 남김: ${c.kept.map((k) => `${oneLine(k.what)} (${oneLine(k.reason)})`).join(', ')}` : ''}`;

let teamsOf = false; // 보이는 작업의 계획이 팀을 나눴나 (승인 동작 줄에 --one-team)
function actionLine(id, a) {
  if (a.op === 'import') return `lp import ${id} ${a.mode}`;
  if (a.op === 'approve') return `lp approve ${id} [--rounds n] [--usd x] [--min m] [--goal "…"] [--answer "…"]…${teamsOf ? ' [--one-team]' : ''}`;
  return `lp ${a.op} ${id}`;
}

const SIZE = { small: '작음', medium: '보통', large: '큼' };
const LIMIT = [
  ['maxRounds', '회차', (v) => `${v}회차`],
  ['maxUsd', '비용', (v) => `$${v}`],
  ['callTimeoutMin', '호출 시간', (v) => `${v}분`],
];

const GOAL_IMPACT = { breaks: '목표를 깨뜨림', minor: '작음', none: '목표 밖' };
const bullets = (xs) => (xs?.length ? xs.map((x) => `- ${x}`) : ['(없음)']);

/** 계획 전체(원문 그대로)와 한도 제안(근거). PLANNED에서 사용자에게 보이고 승인을 받는다. 맨 앞은 목표·방향·하지 않을 것 */
function showPlan(d) {
  const p = d.plan?.result;
  if (!p) return ['', '계획: (없음)'];
  const out = ['', `계획 (호출 #${d.plan.call}) — 규모 ${SIZE[p.size] || p.size} · 예상 ${p.rounds}회차`];
  // 이전 기록(목표 없는 계획)은 목표 절이 없다
  if (p.goal) out.push('', '목표 (승인 때 --goal로 고칠 수 있다):', p.goal, '', '방향 (우선할 것):', ...bullets(p.direction), '', '하지 않을 것:', ...bullets(p.notGoals));
  // 질문 번호: 승인 때 --answer를 이 순서대로 하나씩 (답 없는 질문은 --answer "")
  if (p.questions.length) out.push('', `질문 ${p.questions.length}건 (승인 전에 사용자에게 묻는다. 답은 lp approve --answer "…"를 이 순서대로)`, ...p.questions.map((q, i) => `${i + 1}. ${q}`));
  if (p.split) out.push('', `나누기 제안: ${p.split}`);
  // 팀 나누기 (둘 이상의 팀일 때만): 팀마다 조건·파일·이유. 승인은 그대로(팀대로 동시에) 또는 --one-team(한 팀으로)
  if (d.plan.teams?.length) {
    out.push('', `팀 ${d.plan.teams.length}개로 나눔 (그대로 승인하면 팀마다 자기 사본에서 동시에 돌고, 앱이 합쳐 전체를 다시 검증한다 · 한 팀으로 돌리려면 lp approve --one-team)`);
    out.push(table(['팀', '조건', '파일', '이유'], d.plan.teams.map((t) => [t.name, t.conditions.join(', '), t.files.join(', ') || '-', one(t.why)])));
  }
  out.push('', '고른 설계:', p.approach);
  out.push('', '버린 대안:', ...p.alternatives.map((a) => `- ${a.shape} — ${a.whyNot}`));
  out.push('', `바꿀 파일 (${p.files.length}):`, ...(p.files.length ? p.files.map((f) => `- ${f.path}${f.why ? ` — ${f.why}` : ''}`) : ['(없음)']));
  out.push('', '조건별 단계:');
  for (const x of p.steps) out.push(`- [${x.conditions.join(', ')}] 바꿀 것: ${x.change}`, `  확인: ${x.verify}`);
  out.push('', '위험:', ...(p.risks.length ? p.risks.map((r) => `- ${r}`) : ['(없음)']));
  const sg = d.plan.suggestion || {};
  const limitTable = (s) => table(['한도', '값', '근거'], LIMIT.map(([k, label, f]) => [label, s[k] ? `${f(s[k].value)}${s[k].fixed ? ' (고정)' : ''}` : f(d.task.limits[k]), s[k] ? (s[k].fixed ? '작업 파일에 고정' : s[k].basis) : '-']));
  out.push('', d.plan.teams?.length ? `한도 제안 (팀 ${d.plan.teams.length}개대로)` : '한도 제안');
  out.push(limitTable(sg));
  if (d.plan.teams?.length && d.plan.suggestionOne) out.push('', '한도 제안 (한 팀으로: --one-team)', limitTable(d.plan.suggestionOne));
  return out;
}

/** 마지막 알림: 보냄 | 못 보냄·기다리는 중(사유) */
const wakeLast = (l) => (l ? ` · ${{ sent: '알림 보냄', waiting: '알림 못 보냄, 다시 시도 중', failed: '알림 못 보냄' }[l.result] || l.result}${l.reason ? ` (${l.reason})` : ''}` : '');

/** 작업 상세 → 터미널 글: 머리, 완료 조건 표, 남은 것 두 목록, 지적, 할 수 있는 동작 */
function show(d) {
  const out = [];
  teamsOf = !!d.plan?.teams?.length;
  const h = d.headline || {};
  out.push(`${d.id} · ${d.statusText} · ${d.title}`);
  out.push(`목적: ${d.task.purpose}`);
  if (d.goal) out.push(`목표: ${one(d.goal.text)}`);
  // 비용: 합계는 진행 요약 비용 포함, 요약에 쓴 금액은 따로 (요약 비용이 없으면 지금과 같다)
  const sumCost = d.sumUsd > 0 ? ` (요약 $${d.sumUsd.toFixed(2)})` : '';
  out.push(`저장소: ${d.origin} · ${phaseText(d)} · 비용 ${money(d.usd, d.usdUnknown)}${sumCost} / 한도 $${d.task.limits.maxUsd} · 경과 ${dur(d.elapsedMs)}`);
  out.push(`화면: ${screen(d.id)}`);
  if (d.blocked) out.push(`막힌 사유: [${d.blocked.label}] ${d.blocked.reason}${d.blocked.files?.length ? ` (${d.blocked.files.join(', ')})` : ''}`);
  if (d.cleaned) out.push(`정리함: ${d.cleaned.at} — ${cleanedText(d.cleaned)}`);
  if (d.imported) out.push(`가져옴: ${d.imported.mode === 'branch' ? `브랜치 ${d.imported.branch}` : `작업 트리에 적용 (${(d.imported.files || []).join(', ') || '변경 없음'})`}`);
  out.push(`지금: ${h.waiting || '-'}`);
  // 진행 중 호출의 진행 요약(sum 역할): 지금 하는 일과 사정 (작업 기록을 정리한 것이며 판정이 아니다)
  if (d.status === 'RUNNING') {
    for (const c of (h.live || []).flatMap((l) => l.calls || [])) {
      if (!c.summary?.now) continue;
      out.push(`  ${ROLE[c.role] || c.role}(#${c.n}) 지금 하는 일: ${one(c.summary.now)}`);
      if (c.summary.why) out.push(`  ${ROLE[c.role] || c.role}(#${c.n}) 사정: ${one(c.summary.why)}`);
    }
  }
  if (h.next) out.push(`다음: ${h.next}`);
  if (d.wake) out.push(`깨우기: ${d.wake.to.agent || '에이전트'} (Herdr ${d.wake.to.session} ${d.wake.to.pane})${wakeLast(d.wake.last)}`);
  if (d.panes?.hidden) out.push(`패인: 숨겨서 돌림 — ${d.panes.hidden}`);
  else if (d.panes?.workspace) out.push(`패인: Herdr 워크스페이스 "${d.panes.label}" (${d.panes.session} ${d.panes.workspace})`);
  // 팀으로 나눠 도는 작업: 팀마다 상태·회차·지금·맡은 조건 충족·비용 (팀이 없는 작업은 이 절이 없다)
  if (d.teams?.length) {
    out.push('', `팀 ${d.teams.length}개 — ${TEAM_PHASE[d.phase] || ''}`);
    out.push(table(['팀', '상태', '회차', '지금', '조건 충족', '비용', '맡은 조건'], d.teams.map((t) => [t.name, t.statusText, t.round || '-', one(t.summary ? `${t.now} — ${t.summary}` : t.now), `${t.met}/${t.total}`, money(t.usd), t.conditions.join(', ')])));
    for (const t of d.teams.filter((x) => x.blocked)) out.push(`팀 ${t.name} 막힘: [${t.blocked.label}] ${t.blocked.reason}`);
    if (d.merge) out.push(`합치기: 호출 #${d.merge.call} · ${d.merge.conflicts.length ? `충돌 ${d.merge.conflicts.length}파일 (${d.merge.conflicts.map((x) => x.path).join(', ')})${d.merge.resolve ? ` → 충돌 해결 호출 #${d.merge.resolve}` : ''}` : '충돌 없음'}`);
  }
  // 린트 관문(작업에 lint가 있을 때만): 마지막 린트 결과 한 줄
  if (d.status === 'PLANNED') out.push(...showPlan(d));
  else if (d.plan?.approvedAt) out.push(`계획: ${d.plan.approvedAt} 승인 — 한도 ${LIMIT.map(([k, , f]) => f(d.plan.limits[k])).join(' · ')} (호출 #${d.plan.call})`);
  if (d.lint) out.push(`린트: ${d.lint.ran ? `${d.lint.text} (${d.lint.round}회차, 호출 #${d.lint.call})` : d.lint.text} — 명령 ${d.lint.command}`);

  const met = d.conditions.filter((c) => c.now.status === 'met').length;
  out.push('', `완료 조건 (충족 ${met}/${d.conditions.length}) — 판정 ✓ 충족 · ✗ 미충족 · ? 판정 없음 · · 아직`);
  const rounds = d.conditions[0]?.rounds.map((r) => `${r.round}회차`) || [];
  out.push(
    table(
      ['조건', '검증', ...rounds, '검사', '검증1', '검증2', '지금', '증거', '내용'],
      d.conditions.map((c) => {
        const j = c.cur?.judges || {};
        const rev = c.verify === 'review';
        return [c.id, c.verify, ...c.rounds.map((r) => COND[r.status] || r.status), judge(j.check), rev ? judge(j.rev1) : '-', rev ? judge(j.rev2) : '-', COND[c.now.status] || c.now.status, `${c.now.have}/${c.now.need}`, one(c.text)];
      }),
    ),
  );
  for (const c of d.conditions.filter((x) => multi(x.text))) out.push(`${c.id} 원문:\n${c.text}`);

  const R = d.remaining;
  const toReady = [
    ...R.toReady.waiting.map((w) => [w.id, '판정 대기', w.missing.map((m) => ROLE[m] || m).join('·')]),
    ...R.toReady.openFixes.map((l) => [l.id, `${l.condition ?? '-'} 수정 대기`, one(`${l.fix ? `${l.fix.id}: ${l.fix.instruction}` : l.text}`)]),
    ...(R.toReady.check ? [['검사', `실패 (${R.toReady.check.round}회차)`, `exit ${R.toReady.check.exit} — lp call ${d.id} ${R.toReady.check.call}`]] : []),
    ...(R.toReady.lint || []).map((x, i) => [`L${i + 1}`, `린트 새 위반 (${x.round}회차)`, x.line]),
  ];
  out.push('', `남은 것 — 통합 준비됨까지${R.now.running.length ? ` (진행 중: ${R.now.running.map((r) => ROLE[r] || r).join('·')})` : ''}`);
  out.push(toReady.length ? table(['항목', '상태', '내용'], toReady) : '(없음)');
  // 린트 새 위반 원문: 린트 출력 줄 그대로 (사용자에게 인용할 때는 이 절을 쓴다)
  if (d.lint?.lines.length) out.push('', `린트 새 위반 원문 (${d.lint.round}회차)`, ...d.lint.lines);
  const WHY = { hold: '보류', record: '기록만', nonblocking: '비차단', outOfScope: '범위 밖', blocking: '차단(중재 전)' };
  // 출처: 팀이 없는 작업은 '1회차 검증1', 팀 작업은 단계까지 — '팀 a 2회차 검증1', '전체 1회차 검증2'.
  // 팀에서 넘어와 전체 중재가 판정한 지적은 찾은 곳(지적 표의 출처와 같다)과 판정한 곳을 나눠: '팀 a 2회차 검증2 → 전체 1회차 중재'
  const from = (l) => {
    const by = `${l.round}회차 ${ROLE[l.source] || l.source}`;
    if (l.stage === 'team') return `팀 ${l.team} ${by}`;
    if (l.stage !== 'all') return by;
    return l.team ? `${d.findings.find((f) => f.id === l.id)?.sourceLabel ?? `팀 ${l.team}`} → 전체 ${l.round}회차 중재` : `전체 ${by}`;
  };
  out.push('', '남은 것 — 조건 밖으로 남는 것');
  out.push(R.outside.length ? table(['지적', '조건', '구분', '출처', '내용'], R.outside.map((l) => [l.id, l.condition ?? '-', WHY[l.why] || l.why, from(l), one(l.text)])) : '(없음)');

  if (d.findings.length) {
    // 목표 영향 칸: 목표가 있는 작업이거나 목표 영향이 적힌 지적이 있을 때만
    const gi = !!d.goal || d.findings.some((f) => f.goalImpact);
    const giCell = (f) => (gi ? [f.goalImpactLabel || GOAL_IMPACT[f.goalImpact] || '-'] : []);
    out.push('', '지적');
    out.push(table(['지적', '조건', '위치', '출처', '심각도', ...(gi ? ['목표 영향'] : []), '중재', '지금', '내용'], d.findings.map((f) => [f.id, f.condition ?? '-', f.location || '-', f.sourceLabel, f.severityLabel, ...giCell(f), f.decisionLabel, f.nowLabel, one(f.text)])));
    // 원문: 사용자에게 인용할 때는 이 절을 쓴다 (검증 반환·중재 판정·수정 지시 그대로)
    out.push('', '지적 원문');
    for (const f of d.findings) {
      out.push(`${f.id} · ${f.condition ?? '-'} · ${f.location || '-'} · ${f.sourceLabel} · ${f.severityLabel}${f.criterion ? ` (${f.criterion})` : ''} · 중재 ${f.decisionLabel} · 지금 ${f.nowLabel}`);
      const impact = f.goalImpact ? `${f.goalImpactLabel || GOAL_IMPACT[f.goalImpact] || f.goalImpact}${f.goalWhy ? ` — ${f.goalWhy}` : ''}` : null;
      for (const x of [field('내용', f.text), field('이유', f.reason), field('재현', f.repro), field('목표 영향', impact), field('중재 사유', f.decision?.reason), field(`수정 지시 ${f.fix?.id ?? ''}`.trim(), f.fix?.instruction)]) if (x) out.push(x);
    }
  }
  const acts = (h.actions || []).map((a) => actionLine(d.id, a));
  out.push('', acts.length ? `할 수 있는 동작 (사용자 확인 뒤): ${acts.join(' | ')}` : '할 수 있는 동작: 없음');
  if (d.status === 'RUNNING') out.push(`진행 중 — 기다리려면 lp wait ${d.id}`);
  if (d.status === 'PLANNED') out.push(`계획 승인 대기 — 목표·방향·하지 않을 것과 계획 요약, 질문, 한도 제안을 사용자에게 보이고, 목표·답·한도와 승인을 받은 뒤에만 lp approve ${d.id} (목표를 고치면 --goal "…", 질문의 답은 --answer "…"를 질문 순서대로${teamsOf ? ', 팀 나누기는 그대로 또는 한 팀으로 --one-team — 비용은 팀 수만큼 는다' : ''})`);
  return out.join('\n');
}

function readTask(arg) {
  if (!arg) die('작업 파일 경로 또는 - 가 필요함');
  let text;
  try {
    text = arg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(arg, 'utf8');
  } catch (e) {
    die(`작업 파일을 읽을 수 없음: ${e.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    die(`작업 파일이 JSON이 아님: ${e.message}`);
  }
}

const need = (v, what) => v || die(`${what}가 필요함`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 이 명령을 실행한 Herdr 패인 { session, pane } | null */
function herdrPane() {
  const { HERDR_ENV, HERDR_PANE_ID, HERDR_SESSION } = process.env;
  return HERDR_ENV === '1' && HERDR_PANE_ID ? { session: HERDR_SESSION || 'default', pane: HERDR_PANE_ID } : null;
}

/** 작업이 멈추면 이 패인의 에이전트를 깨우게 등록 → { ok, text } (Herdr 밖이면 null) */
async function registerWake(id) {
  const me = herdrPane();
  if (!me) return null;
  const r = await api('POST', `/api/tasks/${encodeURIComponent(id)}/wake`, me, { quiet: true });
  if (!r.ok) return { ok: false, text: `깨우기: 등록 못 함 — ${r.reason || r.error}. lp wait ${id}를 네 백그라운드 명령으로 건다(다른 터미널·Loom 패인에서 돌리면 끝나도 네가 모른다)` };
  if (END.has(r.status)) return { ok: true, text: `이미 멈춤 (${r.status}) — lp status ${id}` };
  return { ok: true, text: `깨우기: 작업이 멈추면 logpose가 이 패인(${r.agent || '에이전트'}, ${r.session} ${r.pane})에 알린다 — 기다리지 말고 턴을 끝낸다` };
}

const clock = () => new Date().toTimeString().slice(0, 8);

const [cmd, ...rest] = args;
switch (cmd) {
  case 'status': {
    if (rest[0]) {
      console.log(show(await api('GET', `/api/tasks/${encodeURIComponent(rest[0])}`)));
      break;
    }
    const { tasks } = await api('GET', '/api/tasks');
    console.log(`서버: ${base} (응답함)`);
    console.log(
      tasks.length
        ? table(['작업', '상태', '회차', '조건 충족', '비용', '경과', '제목'], tasks.map((t) => [t.id, t.cleaned ? `${t.statusText} · 정리함` : t.statusText, t.phase === 'plan' || t.phase === 'teams' || t.phase === 'merge' ? PHASE[t.phase] : `${t.round}/${t.maxRounds}`, `${t.met}/${t.total}`, money(t.usd, t.usdUnknown), dur(t.elapsedMs), t.title]))
        : '(작업 없음)',
    );
    break;
  }
  case 'create': {
    const r = await api('POST', '/api/tasks', readTask(rest[0]));
    const w = await registerWake(r.id);
    console.log(`만듦: ${r.id} (${r.status})\n화면: ${screen(r.id)}\n${w?.ok ? w.text : `다음: lp wait ${r.id}${w ? `\n${w.text}` : ''}`}`);
    break;
  }
  case 'wait': {
    const id = need(rest[0], '작업 id');
    const end = Date.now() + timeoutSec * 1000;
    let last = '';
    for (;;) {
      const d = await api('GET', `/api/tasks/${encodeURIComponent(id)}`);
      if (END.has(d.status)) {
        console.log(show(d));
        break;
      }
      // 팀 작업은 단계(팀 단계·합치기·전체 검증)와 팀마다의 지금 (headline.waiting에 팀별 문구)
      const now = `${d.teams?.length ? phaseText(d) : `${d.round}회차`} · ${d.headline?.waiting || d.statusText}`;
      if (now !== last) console.log(`[${clock()}] ${now}`);
      last = now;
      if (Date.now() > end) {
        console.log(`아직 진행 중 (${d.statusText}). 시간 초과는 실패가 아니다 — 다시 lp wait ${id}`);
        quit(2);
      }
      await sleep(intervalSec * 1000);
    }
    break;
  }
  case 'approve': {
    const id = need(rest[0], '작업 id');
    const limits = {};
    const FLAG = { maxRounds: 'rounds', maxUsd: 'usd', callTimeoutMin: 'min' };
    // 모든 옵션을 검사한 뒤에만 요청을 보낸다
    if (approveMissing) die(`${approveMissing} 뒤에 값이 없음\n사용법: ${USAGE_APPROVE}`);
    for (const [k, v] of Object.entries(approveFlags)) {
      const n = Number(v);
      if (!v || !Number.isFinite(n)) die(`--${FLAG[k]}은 숫자여야 함 (${v})`);
      limits[k] = n;
    }
    if (goalFlag !== undefined && !goalFlag.trim()) die(`--goal이 비어 있음\n사용법: ${USAGE_APPROVE}`);
    // 답의 개수·형식은 서버(엔진)가 검사하고 거부 사유를 그대로 보인다
    const body = { limits, ...(goalFlag !== undefined ? { goal: goalFlag } : {}), ...(answerFlags ? { answers: answerFlags } : {}), ...(oneTeam ? { teams: 'one' } : {}) };
    const r = await api('POST', `/api/tasks/${encodeURIComponent(id)}/approve`, body);
    const w = await registerWake(id);
    const start = r.teams === 'plan' && r.teamCount > 1 ? `팀 ${r.teamCount}개가 동시에 1회차 구현 시작` : r.teams === 'one' ? '한 팀으로 1회차 구현 시작' : '1회차 구현 시작';
    console.log(`${id} 승인 — 한도 ${LIMIT.map(([k, , f]) => f(r.limits[k])).join(' · ')}, ${start} (${r.status})${w?.ok ? '' : ` — lp wait ${id}`}`);
    if (r.goal) console.log(`목표: ${one(r.goal)}`);
    if (w) console.log(w.text);
    break;
  }
  case 'abort': {
    const id = need(rest[0], '작업 id');
    const me = herdrPane();
    const r = await api('POST', `/api/tasks/${encodeURIComponent(id)}/abort`, me ? { herdr: me } : undefined);
    console.log(`${id} ${r.statusText}`);
    break;
  }
  case 'retry': {
    const id = need(rest[0], '작업 id');
    if (approveMissing) die(`${approveMissing} 뒤에 값이 없음\n사용법: ${USAGE_RETRY}`);
    const FLAG = { maxUsd: 'usd', callTimeoutMin: 'min' };
    const limits = {};
    for (const [k, v] of Object.entries(approveFlags)) {
      const n = Number(v);
      if (!v || !Number.isFinite(n)) die(`--${FLAG[k]}은 숫자여야 함 (${v})\n사용법: ${USAGE_RETRY}`);
      limits[k] = n;
    }
    // 한도 없이는 지금처럼 본문 없이 보낸다. 올린 값이 지금보다 큰지 등은 서버(엔진)가 검사한다
    const raised = Object.keys(limits).length > 0;
    const r = await api('POST', `/api/tasks/${encodeURIComponent(id)}/retry`, raised ? { limits } : undefined);
    const lim = raised && r.limits ? ` — 한도 ${LIMIT.filter(([k]) => k in limits).map(([k, , f]) => f(r.limits[k])).join(' · ')}로 올림` : '';
    const w = await registerWake(id);
    console.log(`${id} 다시 시도 (${r.status})${lim}${w?.ok ? '' : ` — lp wait ${id}`}`);
    if (w) console.log(w.text);
    break;
  }
  case 'wake': {
    const id = need(rest[0], '작업 id');
    const w = await registerWake(id);
    if (!w) die('Herdr 패인이 아님 (HERDR_ENV·HERDR_PANE_ID가 없음) — lp wait를 네 백그라운드 명령으로 건다');
    if (!w.ok) die(w.text);
    console.log(w.text);
    break;
  }
  case 'import': {
    const id = need(rest[0], '작업 id');
    const mode = rest[1];
    if (mode !== 'patch' && mode !== 'branch') die('방식은 patch | branch');
    const r = await api('POST', `/api/tasks/${encodeURIComponent(id)}/import`, { mode });
    const im = r.imported || {};
    console.log(`${id} ${r.statusText} — ${im.mode === 'branch' ? `원본에 브랜치 ${im.branch} (${String(im.commit).slice(0, 10)})` : `원본 작업 트리에 적용: ${(im.files || []).join(', ') || '변경 없음'}`}`);
    break;
  }
  case 'cleanup': {
    let ids;
    if (rest[0] === '--done') {
      const repo = need(rest[1], '저장소 경로');
      const want = new Set([(WIN ? path.win32 : path).resolve(repo)]);
      try {
        want.add(fs.realpathSync(repo));
      } catch {}
      // Windows: 구분자(\\ /)·대소문자·끝 구분자를 가리지 않는다 (C:\\Repo와 c:/repo는 같은 저장소)
      const key = (p) => (WIN && typeof p === 'string' ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p);
      const wantKeys = new Set([...want].map(key));
      const { tasks } = await api('GET', '/api/tasks');
      ids = tasks.filter((t) => wantKeys.has(key(t.repo)) && (t.status === 'DONE' || t.status === 'ABORTED') && !t.cleaned).map((t) => t.id).reverse();
      if (!ids.length) {
        console.log(`정리할 끝난 작업 없음: ${repo}`);
        break;
      }
    } else ids = [need(rest[0], '작업 id')];
    let failed = 0;
    for (const id of ids) {
      const r = await api('POST', `/api/tasks/${encodeURIComponent(id)}/cleanup`, undefined, { quiet: ids.length > 1 });
      if (r.error) {
        failed++;
        console.log(`${id} 정리 실패 — ${oneLine(r.error)}`);
      } else console.log(`${id} 정리함 — ${cleanedText(r.cleaned)}`);
    }
    if (failed) quit(1);
    break;
  }
  case 'diff': {
    const id = need(rest[0], '작업 id');
    const q = rest[1] ? `?file=${encodeURIComponent(rest[1])}` : '';
    const r = await api('GET', `/api/tasks/${encodeURIComponent(id)}/diff${q}`);
    console.log(`바뀐 파일 ${r.files.length}개 (+${r.add} −${r.del})`);
    if (r.files.length) console.log(table(['상태', '파일', '+', '−', '조건'], r.files.map((f) => [f.status, f.path, f.add, f.del, f.conditions.join(',') || '-'])));
    if (r.patch) console.log(`\n${r.patch}${r.truncated ? '\n… (잘림)' : ''}`);
    break;
  }
  case 'call': {
    const id = need(rest[0], '작업 id');
    const n = need(rest[1], '호출 번호');
    const r = await api('GET', `/api/tasks/${encodeURIComponent(id)}/calls/${encodeURIComponent(n)}`);
    const c = r.call;
    const tk = c.tokens ? `입력 ${c.tokens.input} / 출력 ${c.tokens.output}` : '토큰 미상';
    console.log(`#${c.n} ${c.round}회차 ${ROLE[c.role] || c.role}${c.attempt > 1 ? ` (재시도 ${c.attempt})` : ''} · ${c.kind}${c.model ? `:${c.model}` : ''}${c.effort ? ` (${c.effort})` : ''} · ${c.status} · ${dur(c.ms)} · ${c.usd == null ? '비용 미상' : `$${c.usd.toFixed(4)}`} · ${tk}`);
    if (c.error) console.log(`오류: ${c.error}`);
    console.log(`\n구조화 반환:\n${r.result !== null ? JSON.stringify(r.result, null, 2) : r.raw ?? '(없음)'}`);
    console.log(`\n출력 끝:\n${r.lines.slice(-40).map((l) => `  ${l.text}`).join('\n') || '  (없음)'}`);
    break;
  }
  case 'url':
    console.log(screen(rest[0]));
    break;
  default:
    die(`알 수 없는 명령: ${cmd ?? '(없음)'}\n명령: status [id] | create <파일|-> | wait <id> | approve <id> [--rounds n] [--usd x] [--min m] [--goal "…"] [--answer "…"]… | abort <id> | wake <id> | retry <id> [--usd x] [--min m] | import <id> patch|branch | cleanup <id> | cleanup --done <저장소> | diff <id> [파일] | call <id> <n> | url [id]`);
}
