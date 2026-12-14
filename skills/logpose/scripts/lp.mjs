#!/usr/bin/env node
// logpose 서버를 다루는 도우미 (의존성 없음, Node 20+).
// 사용법: node lp.mjs [--port 4777] <명령> ...
//   status                      서버 확인과 작업 목록
//   config <repo>               저장소별로 기억된 설정 (새 작업 spec의 출발점)
//   create <spec.json | ->      작업 생성. spec = {repo, title, request, config, approveProfile, waivers}
//   show <id>                   지금 단계에서 사용자에게 보여 줄 내용과 고를 수 있는 동작
//   wait <id> [--timeout 초]    사용자 결정 대기·막힘·끝 단계가 될 때까지 기다린 뒤 show (기본 3600초)
//   act <id> <동작> [json]       동작 보내기 (예: act <id> plan-approve '{"plan":"P2"}')
//   diff <id> [n]               검증본 n(기본 마지막)의 시작 대비 누적 변경 파일과 diff
//   url <id>                    화면 주소
import fs from 'node:fs';

const args = process.argv.slice(2);
const take = (name, def) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const port = take('port', process.env.LOGPOSE_PORT || '4777');
const timeoutSec = Number(take('timeout', '3600'));
const base = `http://127.0.0.1:${port}`;

const PHASE_KO = {
  intent: '의도 확인 중', intent_review: '의도 확인 대기', intent_revise: '요구 수정안 받는 중',
  planning: '계획 중', plan_review: '계획 승인 대기', running: '진행 중', replanning: '재계획 중',
  docs: '문서화 중', review: '교차 검토 중', accept_review: '수락 대기', done: '완료', rejected: '반려',
  blocked: '막힘', aborting: '중단 중', aborted: '중단',
};
const WAIT = new Set(['intent_review', 'plan_review', 'blocked', 'accept_review']);
const END = new Set(['done', 'rejected', 'aborted']);

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

async function api(method, path, body) {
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
  try { j = JSON.parse(text); } catch { j = { error: text }; }
  if (!res.ok) die(`거부됨 (${res.status}) ${method} ${path}\n${j.error || text}`);
  return j;
}

const usd = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const cut = (s, n = 300) => {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

function header(t) {
  const p = t.progress || {};
  const lines = [
    `작업 ${t.id} · ${t.title}`,
    `단계: ${t.phase} (${PHASE_KO[t.phase] || '?'})${t.paused ? ' · 일시정지됨' : ''} · 항목 ${p.itemsDone ?? 0}/${p.items ?? 0} · 비용 ${usd(t.costUsd)}`,
    `저장소: ${t.repo}`,
    `화면: ${base}/#${t.id}`,
  ];
  if (t.current) lines.push(`지금 실행: ${t.current.stage}${t.current.item ? ` (${t.current.item})` : ''}`);
  return lines.join('\n');
}

function recentEvents(t, n = 5) {
  const ev = (t.events || []).slice(-n);
  if (!ev.length) return '';
  return `\n최근 기록:\n${ev.map((e) => `- [${e.status || e.type}] ${e.item ? `${e.item} ` : ''}${cut(e.summary, 200)}`).join('\n')}`;
}

function showIntent(t) {
  const out = [];
  const i = t.intent || {};
  const d = t.reqs?.draft;
  if (i.restatement) out.push(`\n에이전트의 이해(재진술):\n${i.restatement}`);
  if (i.assumptions?.length) out.push(`\n가정:\n${i.assumptions.map((a) => `- ${a}`).join('\n')}`);
  if (i.questions?.length) out.push(`\n에이전트의 질문:\n${i.questions.map((a) => `- ${a}`).join('\n')}`);
  if (!d) {
    out.push('\n요구 초안 없음.');
    return out.join('\n');
  }
  out.push(`\n요구 초안 rev ${d.rev}${d.resume ? ' (요구 변경으로 연 초안)' : ''}:`);
  for (const r of d.items) out.push(`- [${r.on ? 'x' : ' '}] ${r.id}: ${r.text}`);
  if (d.pending) {
    const pd = d.pending;
    out.push(`\n수정안 (상태 ${pd.status}, token ${pd.token ?? '-'}): 요청 "${cut(pd.request, 200)}"`);
    for (const c of pd.changes || []) {
      if (c.kind === 'same') continue;
      out.push(`- ${c.id} ${c.kind} (${c.decision || '미결정'}): ${cut(c.before ?? '없음', 150)} → ${cut(c.after ?? '삭제', 150)}`);
    }
    if (pd.notes) out.push(`메모: ${cut(pd.notes)}`);
  }
  out.push(`
사용자가 고를 동작:
- 승인: act ${t.id} intent-approve '{"rev":${d.rev}}'  (글 붙이면 거부됨, 미결정 수정안이 있으면 거부됨)
- 요구 하나 끄기/켜기: act ${t.id} req-toggle '{"id":"REQ-n","on":false,"rev":${d.rev}}'
- 글로 수정 요청: act ${t.id} req-revise '{"text":"..."}' → 수정안이 오면 변경마다 req-adopt '{"id":"REQ-n","adopt":true,"rev":${d.rev},"token":<token>}'
- 처음부터 다시 이해시키기: act ${t.id} intent-reject '{"text":"..."}'${d.resume ? `\n- 요구 변경 취소: act ${t.id} req-change-cancel '{"rev":${d.rev}}'` : ''}`);
  return out.join('\n');
}

function showPlan(t) {
  const p = t.pendingPlan;
  if (!p) return '\n승인 대기 계획안 없음.';
  const out = [`\n계획안 ${p.id} (${p.kind === 'replan' ? '재계획' : '계획'})`];
  if (p.reason) out.push(`재계획 사유: ${cut(p.reason, 500)}`);
  if (p.notes) out.push(`메모: ${cut(p.notes, 500)}`);
  for (const it of p.items || []) {
    out.push(`- ${it.id} [${it.kind}] ${it.title} — 요구 ${(it.reqs || []).join(', ') || '없음'}`);
    if (it.acceptance) out.push(`    완료 조건: ${cut(it.acceptance, 300)}`);
    if (it.testFiles?.length) out.push(`    테스트 파일: ${it.testFiles.join(', ')}`);
    if (it.testCases?.length) out.push(`    케이스 ${it.testCases.length}개: ${cut(it.testCases.map((c) => c.name).join(' / '), 300)}`);
    if (it.verify) out.push(`    검증 명령: ${it.verify}`);
    if (it.allowProtected?.length) out.push(`    보호 파일 허용: ${JSON.stringify(it.allowProtected)}`);
  }
  if (p.errors?.length) out.push(`\n계획 검사 오류 (승인 불가):\n${p.errors.map((e) => `- ${typeof e === 'string' ? e : cut(JSON.stringify(e))}`).join('\n')}`);
  out.push(`
사용자가 고를 동작:
${p.errors?.length ? '- (검사 오류가 있어 승인할 수 없음)' : `- 승인: act ${t.id} plan-approve '{"plan":"${p.id}"}'`}
- 수정 요청: act ${t.id} plan-reject '{"plan":"${p.id}","text":"..."}'
- 의도부터 다시: act ${t.id} plan-reject '{"plan":"${p.id}","text":"...","toIntent":true}'`);
  return out.join('\n');
}

const BLOCK_HINT = {
  prefail: '기존 테스트 실패로 시작 기준을 못 세움 → 원인을 고친 뒤 resume(다시 측정), 또는 사용자 사유와 함께 prefail-waive {"text"}',
  baseline: '시작 기준을 잴 수 없음 → 원인을 없앤 뒤 resume',
  budget: '비용 상한 도달 → 사용자가 정한 값으로 budget {"maxItemUsd":..,"maxTaskUsd":..} 뒤 resume, 또는 abort',
  agent: '에이전트가 진행 불가라고 함 → 사유를 사용자에게 보이고 feedback {"text"} 뒤 resume, block-replan, 요구 변경(req-change), 또는 abort',
  procs: '자식 프로세스 종료를 확인하지 못함 → 프로세스를 확인한 뒤 resume',
  tamper: '원본·앱 상태가 바뀐 것을 감지함 → 무엇이 바꿨는지 확인한 뒤 resume (임의로 되돌리지 않는다)',
  sandbox: '실행 경계(macOS sandbox-exec / Linux bwrap)를 쓸 수 없음 → 서버 기기의 환경 문제. 사유를 그대로 보이고 사용자가 고친 뒤 resume (경계를 끄지 않는다)',
  error: '하네스 오류 → 사유를 사용자에게 보이고 resume 또는 abort',
};

function showBlocked(t) {
  const out = [`\n막힘 종류: ${t.blockKind || 'error'}${t.blockItem ? ` · 항목 ${t.blockItem}` : ''}${t.blockedFrom ? ` · 막히기 전 단계 ${t.blockedFrom}` : ''}`];
  out.push(`사유: ${t.blockReason || '(없음)'}`);
  out.push(`\n처리 선택지: ${BLOCK_HINT[t.blockKind] || BLOCK_HINT.error}`);
  out.push(`동작 형식: act ${t.id} resume | act ${t.id} feedback '{"text":"...","item":"T1"}' | act ${t.id} abort`);
  return out.join('\n');
}

function showAccept(t) {
  const out = [];
  const r = t.results || {};
  out.push(`\n결과: 통과 ${r.pass ?? 0} · 제한 ${r.limited ?? 0} · 지금 실패 ${r.failingNow ?? 0} · 누적 실패 ${r.failures ?? 0} · 비용 ${usd(r.costUsd)}`);
  if (t.evidence) out.push(`판정 근거: ${Object.entries(t.evidence).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || '없음'}`);
  if (t.verifyLimit) out.push(`검증 제한: ${t.verifyLimit}`);
  for (const l of t.limits || []) out.push(`검증 제한(${l.kind}): ${cut(l.reason || JSON.stringify(l), 200)}`);
  if (t.reqProgress?.length) {
    out.push('\n요구별:');
    for (const q of t.reqProgress) out.push(`- ${q.id} ${q.statusKo || q.status}: ${cut(q.text, 160)}`);
  }
  const ex = t.acceptCheck?.exceptions || [];
  if (ex.length) out.push(`\n수락 예외:\n${ex.map((e) => `- ${typeof e === 'string' ? e : cut(e.ko || e.text || JSON.stringify(e), 200)}`).join('\n')}`);
  const rv = t.review;
  if (rv?.enabled) {
    const c = rv.current;
    out.push(`\n교차 검토 (${rv.backend} ${rv.model}${rv.required ? ', 필수' : ''}): ${c ? `${c.kind}${c.expired ? ' (만료)' : ''}${c.blocked ? ' (막힘)' : ''} — ${cut(c.reason || c.summary, 400)}` : '판정 없음'}`);
    for (const d of (c?.dissents || []).filter((x) => x.valid)) out.push(`- 유효한 이견 ${d.file}:${d.line}: ${cut(d.text || d.reason, 200)}`);
  }
  if (t.docCheck) out.push(`\n문서 검사: ${t.docCheck.ok ? '통과' : '실패'}${t.docCheck.summary ? ` — ${cut(t.docCheck.summary, 200)}` : ''}`);
  const cps = t.checkpoints || [];
  out.push(`\n검증본 ${cps.length}개${cps.length ? ` (마지막 ${cps[cps.length - 1].n}). 변경 보기: diff ${t.id}` : ''}`);
  out.push(`
사용자가 고를 동작:
- 수락: act ${t.id} accept   (교차 검토가 보류하면 거부됨)
- 반려: act ${t.id} reject '{"text":"사유"}'
- 교차 검토: review-retry | review-waive '{"text":"사유"}'(필수 검토 막힘) | review-accept '{"text":"사유"}'(유효한 이견 수용)
- 요구 변경: act ${t.id} req-change
수락 뒤 원본에 반영: act ${t.id} import '{"checkpoint":"last","mode":"patch"}' (또는 "branch")`);
  return out.join('\n');
}

function showEnd(t) {
  const out = [];
  const a = t.acceptance;
  if (a) out.push(`\n결정: ${a.decision}${a.unconfirmed ? ' (자동 완료 · 사용자 미확인 → accept 또는 reject로 확인 필요)' : ''}${a.text ? ` — ${cut(a.text, 200)}` : ''}`);
  const imps = t.imports || [];
  out.push(`가져오기: ${imps.length ? imps.map((x) => `${x.mode || 'patch'} 검증본 ${x.checkpoint ?? x.n ?? '?'}${x.ok === false ? ' 실패' : ''}`).join(', ') : '아직 없음'}`);
  if (t.phase === 'done' && !imps.length) out.push(`원본 반영: act ${t.id} import '{"checkpoint":"last","mode":"patch"}' (사용자 확인 후)`);
  if (t.workspace && !t.workspace.removedAt) out.push(`격리 공간 정리(가져온 뒤): act ${t.id} cleanup`);
  return out.join('\n');
}

function show(t) {
  const parts = [header(t)];
  if (t.phase === 'intent_review') parts.push(showIntent(t));
  else if (t.phase === 'plan_review') parts.push(showPlan(t));
  else if (t.phase === 'blocked') parts.push(showBlocked(t));
  else if (t.phase === 'accept_review') parts.push(showAccept(t));
  else if (END.has(t.phase)) parts.push(showAccept(t).split('\n사용자가 고를 동작:')[0], showEnd(t));
  else parts.push(`\n진행 중 — 사용자 결정이 필요 없음. wait ${t.id}로 기다린다.`);
  parts.push(recentEvents(t));
  return parts.join('\n');
}

async function readSpec(arg) {
  if (!arg) die('create에는 spec 파일 경로나 - (표준 입력)가 필요함');
  const text = arg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(arg, 'utf8');
  try { return JSON.parse(text); } catch (e) { die(`spec JSON을 읽을 수 없음: ${e.message}`); }
}

const [cmd, ...rest] = args;
const need = (v, what) => v || die(`${cmd}: ${what}가 필요함`);

switch (cmd) {
  case 'status': {
    const list = await api('GET', '/api/tasks');
    console.log(`서버 ${base} 응답함. 작업 ${list.length}개`);
    for (const t of list) {
      const p = t.progress || {};
      console.log(`${t.id}  ${t.phase.padEnd(13)} ${PHASE_KO[t.phase] || ''} · 항목 ${p.itemsDone ?? 0}/${p.items ?? 0} · ${usd(t.costUsd)} · ${t.title} (${t.repo})${t.unconfirmed ? ' · 미확인 자동 완료' : ''}`);
    }
    break;
  }
  case 'config': {
    const repo = need(rest[0], '저장소 경로');
    console.log(JSON.stringify(await api('GET', `/api/repo-config?repo=${encodeURIComponent(repo)}`), null, 2));
    break;
  }
  case 'create': {
    const spec = await readSpec(rest[0]);
    const t = await api('POST', '/api/tasks', spec);
    console.log(`만듦: ${t.id} (단계 ${t.phase})\n화면: ${base}/#${t.id}\n다음: wait ${t.id}`);
    break;
  }
  case 'show': {
    console.log(show(await api('GET', `/api/tasks/${need(rest[0], '작업 id')}`)));
    break;
  }
  case 'wait': {
    const id = need(rest[0], '작업 id');
    const until = Date.now() + timeoutSec * 1000;
    for (;;) {
      const t = await api('GET', `/api/tasks/${id}`);
      if ((WAIT.has(t.phase) || END.has(t.phase)) && !t.active) {
        console.log(show(t));
        break;
      }
      if (t.paused) {
        console.log(`일시정지됨 — 재개하려면 사용자 확인 후 act ${id} resume\n${show(t)}`);
        break;
      }
      if (Date.now() > until) {
        console.log(`아직 진행 중 (${t.phase}). 시간 초과는 실패가 아니다 — 다시 wait.\n${header(t)}`);
        process.exit(2);
      }
      await new Promise((r) => setTimeout(r, 5000));
    }
    break;
  }
  case 'act': {
    const id = need(rest[0], '작업 id');
    const action = need(rest[1], '동작 이름');
    let body = {};
    if (rest[2]) {
      try { body = JSON.parse(rest[2]); } catch (e) { die(`동작 JSON을 읽을 수 없음: ${e.message}`); }
    }
    const t = await api('POST', `/api/tasks/${id}/${action}`, body);
    console.log(`${action} 보냄 → 단계 ${t.phase} (${PHASE_KO[t.phase] || '?'})`);
    break;
  }
  case 'diff': {
    const id = need(rest[0], '작업 id');
    let n = rest[1];
    if (!n) {
      const t = await api('GET', `/api/tasks/${id}`);
      const cps = t.checkpoints || [];
      if (!cps.length) die('아직 검증본이 없음');
      n = cps[cps.length - 1].n;
    }
    const v = await api('GET', `/api/tasks/${id}/checkpoints/${n}`);
    console.log(`검증본 ${n} (시작 대비 누적) 파일:\n${(v.files || []).map((f) => `- ${typeof f === 'string' ? f : `${f.status || ''} ${f.path || f.file || JSON.stringify(f)}`}`).join('\n')}\n\n${v.diff || ''}`);
    break;
  }
  case 'url': {
    console.log(`${base}/#${need(rest[0], '작업 id')}`);
    break;
  }
  default:
    die('사용법: node lp.mjs [--port N] status | config <repo> | create <spec.json|-> | show <id> | wait <id> [--timeout 초] | act <id> <동작> [json] | diff <id> [n] | url <id>');
}
