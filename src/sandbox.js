// 실행 경계 (수정 1차): 에이전트와 관문 명령을 OS 샌드박스 안에서 띄워, 원본 저장소·앱 상태(data)·승인 기록 쓰기를
// 실행 단계에서 거부한다. 격리 공간(과 관문의 실행 보고 폴더)에는 쓸 수 있다. 시도 기록 서명 키는 읽지도 못한다.
//
// 첫 지원 환경은 macOS(sandbox-exec, Seatbelt 프로필). 쓸 수 없는 환경이면 available()이 사유를 돌려주고,
// 실행기는 보호되지 않은 실행을 하지 않고 작업을 막는다. 권한 규칙(--disallowedTools)과 호출 뒤 검사는 그대로 함께 쓴다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export const SANDBOX_BIN = '/usr/bin/sandbox-exec';
const cache = new Map();

/** 이 환경에서 경계를 쓸 수 있는가: { ok: true } | { ok: false, reason } (bin별로 한 번만 확인) */
export function available(bin = SANDBOX_BIN) {
  if (cache.has(bin)) return cache.get(bin);
  let r;
  if (process.platform !== 'darwin') r = { ok: false, reason: `실행 경계(쓰기 차단)는 아직 macOS(sandbox-exec)만 지원 — 이 OS: ${process.platform}` };
  else if (!fs.existsSync(bin)) r = { ok: false, reason: `실행 경계 도구가 없음: ${bin}` };
  else {
    const p = spawnSync(bin, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8', timeout: 10_000 });
    r = p.status === 0 ? { ok: true } : { ok: false, reason: `실행 경계를 적용할 수 없음 (${bin}): ${(p.error?.message || p.stderr || `exit ${p.status}`).trim().slice(0, 300)}` };
  }
  cache.set(bin, r);
  return r;
}

const q = (p) => `"${String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Seatbelt 프로필. 뒤에 오는 규칙이 앞 규칙보다 우선한다.
 * deny: 쓰기 거부 폴더, denyRead: 읽기도 거부할 파일, allow: deny 안에서도 쓰기를 허용할 폴더(격리 공간·보고 폴더),
 * denyInAllow: allow 안에서 다시 거부할 폴더(격리 공간의 앱 전용 ref).
 */
export function profile({ deny = [], denyRead = [], allow = [], denyInAllow = [] }) {
  const lines = ['(version 1)', '(allow default)'];
  if (deny.length) lines.push(`(deny file-write* ${deny.map((p) => `(subpath ${q(p)})`).join(' ')})`);
  if (allow.length) lines.push(`(allow file-write* ${allow.map((p) => `(subpath ${q(p)})`).join(' ')})`);
  if (denyInAllow.length) lines.push(`(deny file-write* ${denyInAllow.map((p) => `(subpath ${q(p)})`).join(' ')})`);
  if (denyRead.length) lines.push(`(deny file-read* file-write* ${denyRead.map((p) => `(literal ${q(p)})`).join(' ')})`);
  return lines.join('\n');
}

/** spawn 인수를 경계 안 실행으로 바꾼다: [bin, args] → [sandbox-exec, ['-p', profile, bin, ...args]] */
export function wrap(sb, bin, args) {
  if (!sb?.profile) return [bin, args];
  return [sb.bin || SANDBOX_BIN, ['-p', sb.profile, bin, ...args]];
}
