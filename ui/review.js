// 의도 확인 화면의 판단: 승인할 수 있는지, 입력 중인 글을 어디에 보존할지. app.js와 테스트(vm)가 같이 쓴다.

/** 지금 보이는 확인 패널 종류: 'intent' | 'plan' | 'accept' | '' */
function panelOf(t) {
  if (t.phase === 'intent_review' || t.phase === 'intent_revise') return 'intent';
  if (t.phase === 'plan_review') return 'plan';
  if (t.phase === 'accept_review') return 'accept';
  return '';
}

/** 승인을 막는 사유. 빈 문자열이면 승인 가능. typed = 아직 보내지 않은 수정 요청 글. */
function approveBlocker(t, typed) {
  const d = t.reqs && t.reqs.draft;
  if (!d) return '요구 초안이 없습니다';
  if (t.phase === 'intent_revise') return '수정안을 만드는 중이라 승인할 수 없습니다';
  const open = ((d.pending && d.pending.changes) || []).filter((c) => c.kind !== 'same' && !c.decision);
  if (open.length) return `채택/거절하지 않은 변경이 ${open.length}건 남아 있어 승인할 수 없습니다`;
  if (!d.items.some((r) => r.on)) return '남은 요구가 없어 승인할 수 없습니다';
  if (String(typed || '').trim()) return '작성 중인 수정 요청이 있습니다. "수정안 받기"로 보내거나 지워야 승인할 수 있습니다';
  return '';
}

/** 보내지 않은 입력을 작업·패널 단위로 보존한다. 다른 작업이나 다른 패널로는 옮겨 가지 않는다. */
class TextStash {
  constructor() {
    this.map = new Map();
  }
  key(t) {
    return `${t.id}|${panelOf(t)}`;
  }
  get(t) {
    return this.map.get(this.key(t)) || '';
  }
  set(t, value) {
    if (value) this.map.set(this.key(t), value);
    else this.map.delete(this.key(t));
  }
  clear(t) {
    this.map.delete(this.key(t));
  }
}
