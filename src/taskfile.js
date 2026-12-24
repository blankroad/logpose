// 작업 파일 검증 (DESIGN.md 2). 파일 시스템에 쓰지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { toplevel } from './git.js';
import { samePath } from './platform.js';

export const ROLES = ['impl', 'rev1', 'rev2', 'med'];
/**
 * 선택 역할. plan: 있으면(그리고 plan이 false가 아니면) 구현 전에 계획 단계를 돈다.
 * sum: 있으면 에이전트 호출이 도는 동안 활동 기록을 그 모델로 한국어 요약한다(진행 중 화면 표시용, 판정·흐름에 영향 없음). 없으면 요약 호출이 없다
 */
export const OPTIONAL_ROLES = ['plan', 'sum'];
export const DEFAULT_LIMITS = { maxRounds: 3, maxUsd: 5, callTimeoutMin: 20 };
/** 조건의 짧은 이름(선택 필드 name) 최대 글자 수: 진행 중 화면 오른쪽 조건 목록의 한 줄 */
export const NAME_MAX = 30;
/** 계획이 나눌 수 있는 팀 수의 기본 상한 (작업 파일 maxTeams로 바꾼다) */
export const DEFAULT_MAX_TEAMS = 3;

const isStr = (v) => typeof v === 'string' && v.trim() !== '';
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/**
 * raw → { ok, task, errors: [{ field, message }] }. task는 기본값을 채운 정규화본.
 * cwd: 상대 repo 경로의 기준 (기본 process.cwd()).
 */
export function validateTask(raw, { cwd = process.cwd() } = {}) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  if (!isObj(raw)) return { ok: false, errors: [{ field: '(전체)', message: 'JSON 객체가 아님' }] };

  const need = (f, check, what) => {
    if (raw[f] === undefined || raw[f] === null) err(f, '필수 필드가 없음');
    else if (!check(raw[f])) err(f, what);
  };
  need('title', isStr, '비어 있지 않은 문자열이어야 함');
  need('purpose', isStr, '비어 있지 않은 문자열이어야 함');
  need('check', isStr, '비어 있지 않은 문자열(검사 명령)이어야 함');
  need('owned', (v) => Array.isArray(v) && v.every(isStr), '문자열 배열이어야 함');
  need('repo', isStr, '비어 있지 않은 문자열(경로)이어야 함');
  need('conditions', (v) => Array.isArray(v) && v.length > 0, '항목이 하나 이상인 배열이어야 함');
  need('roles', isObj, '객체여야 함');

  let repo = null;
  if (isStr(raw.repo)) {
    const abs = path.resolve(cwd, raw.repo);
    let real = null;
    try {
      real = fs.realpathSync(abs);
    } catch {
      err('repo', `경로가 없음 (${abs})`);
    }
    if (real) {
      const top = toplevel(real);
      if (!top) err('repo', `git 저장소가 아님 (${real})`);
      else if (!samePath(fs.realpathSync(top), real)) err('repo', `git 저장소의 최상위가 아님 (최상위: ${top})`);
      else repo = real;
    }
  }

  const conditions = [];
  if (Array.isArray(raw.conditions)) {
    const seen = new Set();
    raw.conditions.forEach((c, i) => {
      const f = `conditions[${i}]`;
      if (!isObj(c)) return err(f, '객체여야 함');
      if (!isStr(c.id)) err(`${f}.id`, '필수 필드가 없음 (비어 있지 않은 문자열)');
      else if (seen.has(c.id)) err(`${f}.id`, `조건 id 중복 (${c.id})`);
      else seen.add(c.id);
      if (!isStr(c.text)) err(`${f}.text`, '필수 필드가 없음 (비어 있지 않은 문자열)');
      if (c.verify !== 'check' && c.verify !== 'review') err(`${f}.verify`, `check | review 중 하나여야 함 (${JSON.stringify(c.verify)})`);
      // 짧은 이름(선택): 적으면 비어 있지 않은 NAME_MAX자 이내 문자열
      const named = c.name !== undefined;
      if (named && (!isStr(c.name) || [...c.name.trim()].length > NAME_MAX)) err(`${f}.name`, `${NAME_MAX}자 이내의 비어 있지 않은 문자열이어야 함 (${JSON.stringify(c.name)})`);
      conditions.push({ id: c.id, ...(named && isStr(c.name) ? { name: c.name.trim() } : {}), text: c.text, verify: c.verify });
    });
  }

  const roles = {};
  if (isObj(raw.roles)) {
    for (const r of [...ROLES, ...OPTIONAL_ROLES]) {
      const v = raw.roles[r];
      const f = `roles.${r}`;
      if (v === undefined && OPTIONAL_ROLES.includes(r)) continue;
      if (!isObj(v)) {
        err(f, v === undefined ? '필수 필드가 없음' : '객체여야 함');
        continue;
      }
      if (v.kind !== 'claude' && v.kind !== 'codex') err(`${f}.kind`, `claude | codex 중 하나여야 함 (${JSON.stringify(v.kind)})`);
      if (!isStr(v.model)) err(`${f}.model`, '필수 필드가 없음 (모델 이름)');
      if (v.effort !== undefined && v.effort !== null && !isStr(v.effort)) err(`${f}.effort`, '문자열이어야 함');
      roles[r] = { kind: v.kind, model: v.model, ...(isStr(v.effort) ? { effort: v.effort } : {}) };
    }
  }

  const limits = { ...DEFAULT_LIMITS };
  const fixed = []; // 작업 파일에 적은 한도 항목: 계획 단계가 있으면 고정값, 나머지는 계획 뒤 제안값으로 채운다
  if (raw.limits !== undefined) {
    if (!isObj(raw.limits)) err('limits', '객체여야 함');
    else {
      for (const k of Object.keys(DEFAULT_LIMITS)) {
        const v = raw.limits[k];
        if (v === undefined) continue;
        const okv = typeof v === 'number' && Number.isFinite(v) && v > 0 && (k !== 'maxRounds' || Number.isInteger(v));
        if (!okv) err(`limits.${k}`, `양수${k === 'maxRounds' ? ' 정수' : ''}여야 함 (${JSON.stringify(v)})`);
        else {
          limits[k] = v;
          fixed.push(k);
        }
      }
    }
  }

  let nonScope = [];
  if (raw.nonScope !== undefined) {
    if (!Array.isArray(raw.nonScope) || !raw.nonScope.every((s) => typeof s === 'string')) err('nonScope', '문자열 배열이어야 함');
    else nonScope = raw.nonScope;
  }

  // 린트 명령(선택): 끝 관문에서 시작 상태와 결과에 각각 돌려 새 위반만 막는다. 생략만 없음이고, 적은 값(null 포함)은 비어 있지 않은 문자열이어야 한다
  let lint = null;
  if (raw.lint !== undefined) {
    if (!isStr(raw.lint)) err('lint', `비어 있지 않은 문자열(린트 명령)이어야 함 (${JSON.stringify(raw.lint)})`);
    else lint = raw.lint;
  }

  // 계획 단계(선택): roles.plan이 있고 plan이 false가 아니면 돈다. plan은 적으면 불리언이어야 한다
  if (raw.plan !== undefined && typeof raw.plan !== 'boolean') err('plan', `true | false 중 하나여야 함 (${JSON.stringify(raw.plan)})`);
  const planStage = !!roles.plan && raw.plan !== false;

  // 목표(선택): 왜 하는지, 성공하면 어떤 모습인지, 실제 사용 환경. 적으면 비어 있지 않은 문자열
  let goal = null;
  if (raw.goal !== undefined) {
    if (!isStr(raw.goal)) err('goal', `비어 있지 않은 문자열(목표)이어야 함 (${JSON.stringify(raw.goal)})`);
    else goal = raw.goal.trim();
  }

  // 팀 수 상한(선택): 계획이 작업을 나눌 수 있는 최대 팀 수. 적으면 양의 정수. 적은 값만 기록한다(없으면 기본 DEFAULT_MAX_TEAMS — 이전 작업 기록과 모양이 같게)
  let maxTeams = null;
  if (raw.maxTeams !== undefined) {
    if (!Number.isInteger(raw.maxTeams) || raw.maxTeams < 1) err('maxTeams', `양의 정수여야 함 (${JSON.stringify(raw.maxTeams)})`);
    else maxTeams = raw.maxTeams;
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    task: {
      title: raw.title,
      repo,
      purpose: raw.purpose,
      ...(goal ? { goal } : {}),
      conditions,
      nonScope,
      owned: raw.owned,
      check: raw.check,
      ...(lint ? { lint } : {}),
      roles,
      limits,
      ...(planStage ? { plan: true, limitsFixed: fixed } : {}),
      ...(maxTeams ? { maxTeams } : {}),
    },
  };
}
