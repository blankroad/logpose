// 요구(REQ) 합의본: 초안 → 사용자 확인 → 승인 버전.
// 계획·재계획·구현·문서와 계획 검사는 승인된 최신 버전만 읽는다. 초안은 사용자만 바꿀 수 있다
// (체크 해제, 에이전트 수정안의 변경을 하나씩 채택). 데이터 모양:
//
//   t.reqs = {
//     rev,                       초안이 바뀔 때마다 오르는 번호 (승인 요청은 이 번호가 맞아야 받는다)
//     seen: [{id, text}],        지금 계획 세션(planSession)이 본 요구. 승인본에 없는 것이 있으면 세션을 버린다
//     draft: { rev, base, items: [{id, text, on}], pending, revisions, resume, reviseSession } | null,
//       reviseSession: 수정안 호출 전용 세션 (계획 세션과 섞지 않는다. 초안이 닫히면 버린다)
//     approved: [{ version, at, items: [{id, text}], diff: [{id, kind, before, after}], revisions }],
//   }
//   pending = { token, request, status: 'running'|'ready', at, baseItems, proposal, changes: [{id, kind, before, after, decision}], notes }
//     token: 수정안 호출마다 새로 붙는다. 응답이 왔을 때 지금 pending의 token과 다르면(취소·새 요청) 그 응답은 버린다

export const KIND_KO = { add: '추가', remove: '삭제', edit: '문장 변경', same: '그대로' };

export const emptyReqs = () => ({ rev: 0, seen: [], draft: null, approved: [] });
export const approvedReqs = (t) => t.reqs?.approved?.at(-1)?.items || [];
export const approvedVersion = (t) => t.reqs?.approved?.at(-1)?.version || 0;
const strip = (items) => items.map(({ id, text }) => ({ id, text }));

/** 에이전트가 돌려준 REQ 목록 정리: id가 없거나 앞에서 이미 쓰였으면, 목록 어디에도 없는 새 번호를 붙인다. */
export function cleanReqs(list) {
  const raw = (list || []).map((r) => ({ id: String(r.id || '').trim(), text: String(r.text || '').trim() }));
  const used = new Set(raw.map((r) => r.id).filter(Boolean));
  const taken = new Set();
  return raw.map((r) => {
    let id = r.id;
    if (!id || taken.has(id)) {
      id = nextId(used);
      used.add(id);
    }
    taken.add(id);
    return { id, text: r.text };
  });
}

/** 계획 세션이 본 요구가 모두 승인본에 같은 문구로 있는가. 아니면 그 세션에는 삭제·변경 전 요구가 남아 있다. */
export function seenAllIn(seen, items) {
  const ok = new Set(items.map((r) => `${r.id}\u0000${r.text}`));
  return (seen || []).every((r) => ok.has(`${r.id}\u0000${r.text}`));
}

/** 계획 세션이 본 요구를 기록한다 (세션이 새로 시작하면 비운 뒤 기록). */
export function markSeen(t, items, fresh) {
  const seen = fresh ? [] : t.reqs.seen || [];
  const keys = new Set(seen.map((r) => `${r.id}\u0000${r.text}`));
  for (const r of items) {
    const k = `${r.id}\u0000${r.text}`;
    if (!keys.has(k)) {
      keys.add(k);
      seen.push({ id: r.id, text: r.text });
    }
  }
  t.reqs.seen = seen;
}

/** 두 목록을 ID별로 비교한다. from 순서대로 remove/edit/same, 그다음 to에만 있는 add. */
export function diffReqs(from, to) {
  const next = new Map(to.map((r) => [r.id, r]));
  const prev = new Set(from.map((r) => r.id));
  const out = [];
  for (const r of from) {
    const n = next.get(r.id);
    if (!n) out.push({ id: r.id, kind: 'remove', before: r.text, after: null });
    else out.push({ id: r.id, kind: n.text === r.text ? 'same' : 'edit', before: r.text, after: n.text });
  }
  for (const r of to) if (!prev.has(r.id)) out.push({ id: r.id, kind: 'add', before: null, after: r.text });
  return out;
}

/** 개수만 센 요약. 삭제된 ID를 프롬프트에 흘리지 않도록 ID는 넣지 않는다. */
export function diffSummary(diff) {
  const n = (k) => diff.filter((c) => c.kind === k).length;
  return ['add', 'edit', 'remove'].filter((k) => n(k)).map((k) => `${KIND_KO[k]} ${n(k)}`).join(' · ') || '변경 없음';
}

export function bump(t) {
  t.reqs.rev += 1;
  if (t.reqs.draft) t.reqs.draft.rev = t.reqs.rev;
}

/** 새 초안을 연다. resume = 요구 변경으로 열었을 때 돌아갈 단계와 보류한 계획안. */
export function openDraft(t, items, { resume = null } = {}) {
  t.reqs.rev += 1;
  t.reqs.draft = {
    rev: t.reqs.rev,
    base: approvedVersion(t),
    items: items.map((r) => ({ id: r.id, text: r.text, on: true })),
    pending: null,
    revisions: [],
    resume,
    reviseSession: null,
  };
  return t.reqs.draft;
}

export const activeItems = (d) => strip(d.items.filter((r) => r.on));
export const undecided = (d) => (d?.pending?.changes || []).filter((c) => c.kind !== 'same' && !c.decision);

/** 쓰인 ID 문자열 집합에 없는 가장 작은 REQ-n. 숫자 크기와 상관없이 문자열로 비교하므로 항상 고유하다. */
export function nextId(used) {
  const set = used instanceof Set ? used : new Set(used);
  let n = 1;
  while (set.has(`REQ-${n}`)) n += 1;
  return `REQ-${n}`;
}

/**
 * 에이전트 수정안을 지금 초안(체크된 항목)과 ID별로 비교한다. 새 요구의 ID가 초안·이력에서 이미 쓰인 것이면
 * 새 번호를 붙인다 (삭제된 요구의 ID가 다른 뜻으로 되살아나지 않게). 모든 변경은 미채택(decision=null)으로 시작한다.
 */
export function proposeChanges(t, base, raw) {
  const used = new Set([...t.reqs.draft.items.map((r) => r.id), ...t.reqs.approved.flatMap((v) => v.items.map((r) => r.id))]);
  const baseIds = new Set(base.map((r) => r.id));
  const taken = new Set();
  const proposal = [];
  for (const r of raw || []) {
    let id = String(r.id || '').trim();
    const text = String(r.text || '').trim();
    if (!text) continue;
    if (!(baseIds.has(id) && !taken.has(id))) {
      if (!id || used.has(id) || taken.has(id)) id = nextId([...used, ...taken]);
    }
    taken.add(id);
    proposal.push({ id, text });
  }
  const changes = diffReqs(base, proposal).map((c) => ({ ...c, decision: null }));
  return { proposal, changes };
}

/** 수정안 받기 전 초안(baseItems)에 채택한 변경만 적용해 초안 목록을 다시 만든다. 체크 상태는 지금 것을 유지. */
export function applyPending(d) {
  const p = d.pending;
  const on = new Map(d.items.map((r) => [r.id, r.on]));
  const adopted = new Map(p.changes.filter((c) => c.decision === 'adopt').map((c) => [c.id, c]));
  const items = [];
  for (const r of p.baseItems) {
    const c = adopted.get(r.id);
    if (c?.kind === 'remove') continue;
    items.push({ id: r.id, text: c?.kind === 'edit' ? c.after : r.text, on: on.get(r.id) ?? r.on });
  }
  for (const c of p.changes) {
    if (c.kind === 'add' && c.decision === 'adopt') items.push({ id: c.id, text: c.after, on: on.get(c.id) ?? true });
  }
  d.items = items;
}

/** 끝난 수정 요청을 이력용으로 줄인다. */
export function closePending(p) {
  return {
    request: p.request,
    at: p.at,
    notes: p.notes || '',
    adopted: p.changes.filter((c) => c.decision === 'adopt').map((c) => `${c.id}:${c.kind}`),
    rejected: p.changes.filter((c) => c.decision === 'reject').map((c) => `${c.id}:${c.kind}`),
  };
}

/**
 * 글이 가리키는 요구 ID 중 items(지금 유효한 목록)에 없는 것. 이력·초안에 있던 ID와 REQ-n 꼴 문자열을 찾는다.
 * (ID 뒤에 영숫자가 이어지면 다른 ID로 본다: REQ-1은 REQ-12에 걸리지 않는다)
 */
export function foreignRefs(t, text, items, extra = []) {
  const known = new Set([
    ...t.reqs.approved.flatMap((v) => v.items.map((r) => r.id)),
    ...(t.reqs.draft?.items || []).map((r) => r.id),
    ...extra.map((r) => r.id),
  ]);
  const found = new Set(String(text).match(/REQ-\d+/g) || []);
  for (const id of known) {
    const lit = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![A-Za-z0-9_-])${lit}(?![A-Za-z0-9_])`).test(text)) found.add(id);
  }
  const ok = new Set(items.map((r) => r.id));
  return [...found].filter((id) => !ok.has(id));
}

/** 계획안 식별자: 계획안이 만들어질 때마다 새로 붙는다. 화면이 본 계획안과 승인 대상이 같은지 대조하는 데 쓴다. */
export function newPlanId(t) {
  t.planSeq = (t.planSeq || 0) + 1;
  return `plan-${t.planSeq}`;
}

/** 예전 작업 JSON(t.intent.reqs)을 새 구조로 옮긴다. 의도 확인 대기 중이면 초안, 그 뒤 단계면 승인 버전 1. */
export function upgradeTask(t) {
  // 식별자 없이 저장된 계획안(승인 대기·요구 변경 중 보류)에 식별자를 붙여 승인할 수 있게 한다.
  for (const p of [t.pendingPlan, t.reqs?.draft?.resume?.pendingPlan]) if (p && !p.id) p.id = newPlanId(t);
  if (t.reqs) return t;
  const old = cleanReqs(t.intent?.reqs);
  t.reqs = emptyReqs();
  // 예전 계획(의도 확인) 세션이 무엇을 봤는지 알 수 없으므로 끊는다. 다음 계획은 승인본만 담은 새 세션에서 시작한다.
  t.planSession = null;
  if (t.intent) {
    const { reqs, ...rest } = t.intent;
    t.intent = { ...rest, basis: old };
  }
  const phase = t.phase === 'blocked' ? t.blockedFrom : t.phase;
  // 의도 확인 대기면 빈 목록이어도 편집할 수 있는 초안을 만든다 (수정 요청으로 요구를 추가할 수 있게).
  if (phase === 'intent_review') {
    openDraft(t, old);
    return t;
  }
  if (!old.length || phase === 'intent') return t;
  t.reqs.approved.push({
    version: 1,
    at: t.createdAt || new Date().toISOString(),
    items: old,
    diff: diffReqs([], old),
    revisions: [],
    migrated: true,
  });
  return t;
}
