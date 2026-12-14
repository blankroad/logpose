// 실행 경계 (수정 1차): 에이전트와 관문 명령을 OS 샌드박스 안에서 띄워, 원본 저장소·앱 상태(data)·승인 기록 쓰기를
// 실행 단계에서 거부한다. 격리 공간(과 관문의 실행 보고 폴더)에는 쓸 수 있다. 시도 기록 서명 키는 읽지도 못한다.
//
// 지원 환경
//  - macOS: sandbox-exec(Seatbelt 프로필). 뒤 규칙이 앞 규칙보다 우선한다.
//  - Linux: bubblewrap(bwrap). 루트(/)를 그대로 묶고, 거부 폴더를 읽기 전용으로 다시 묶은 뒤 허용 폴더를 쓰기 가능으로,
//    허용 안의 거부 폴더를 다시 읽기 전용으로 묶는다(뒤에 묶은 것이 우선). 읽기 거부 파일은 권한 000인 빈 파일로 가린다.
//    네트워크·프로세스 번호 공간은 나누지 않는다(실행기가 프로세스 그룹을 그대로 추적·종료한다).
// 쓸 수 없는 환경이면 available()이 사유를 돌려주고, 실행기는 보호되지 않은 실행을 하지 않고 작업을 막는다.
// 권한 규칙(--disallowedTools)과 호출 뒤 검사는 그대로 함께 쓴다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** PATH에서 실행 파일을 찾는다 (없으면 null) */
function which(name) {
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {}
  }
  return null;
}

/** 이 OS의 경계 방식: 'seatbelt' | 'bwrap' | null */
export function kindOf(platform = process.platform) {
  return platform === 'darwin' ? 'seatbelt' : platform === 'linux' ? 'bwrap' : null;
}

/** 기본 경계 도구 경로 */
export const SANDBOX_BIN =
  process.platform === 'darwin' ? '/usr/bin/sandbox-exec' : process.platform === 'linux' ? which('bwrap') || '/usr/bin/bwrap' : '';

const cache = new Map();

/** 이 환경에서 경계를 쓸 수 있는가: { ok: true } | { ok: false, reason } (bin별로 한 번만 확인) */
export function available(bin = SANDBOX_BIN) {
  if (cache.has(bin)) return cache.get(bin);
  const kind = kindOf();
  let r;
  if (!kind) r = { ok: false, reason: `실행 경계(쓰기 차단)는 macOS(sandbox-exec)와 Linux(bwrap)만 지원 — 이 OS: ${process.platform}` };
  else if (!bin || !fs.existsSync(bin))
    r = { ok: false, reason: `실행 경계 도구가 없음: ${bin || '(없음)'}${kind === 'bwrap' ? ' — bubblewrap을 설치한다 (예: apt install bubblewrap)' : ''}` };
  else {
    const t = fs.realpathSync(os.tmpdir());
    const probe = kind === 'seatbelt' ? ['-p', '(version 1)(allow default)', '/usr/bin/true'] : ['--dev-bind', '/', '/', '--ro-bind', t, t, '--', '/bin/sh', '-c', 'exit 0'];
    const p = spawnSync(bin, probe, { encoding: 'utf8', timeout: 10_000 });
    if (p.status === 0) r = { ok: true };
    else {
      const why = (p.error?.message || p.stderr || `exit ${p.status}`).trim().slice(0, 300);
      const hint =
        kind === 'bwrap' ? ' — 비특권 사용자 이름공간이 막혀 있을 수 있다 (예: Ubuntu 24.04의 kernel.apparmor_restrict_unprivileged_userns, 컨테이너의 seccomp)' : '';
      r = { ok: false, reason: `실행 경계를 적용할 수 없음 (${bin}): ${why}${hint}` };
    }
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

let blank = null;
/** 읽기 거부 파일을 가릴 권한 000 빈 파일 (프로세스마다 한 번 만든다) */
function blankFile() {
  if (blank && fs.existsSync(blank)) return blank;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'logpose-sb-'));
  blank = path.join(d, 'blank');
  fs.writeFileSync(blank, '');
  fs.chmodSync(blank, 0o000);
  return blank;
}

/**
 * bwrap 인수 (실행할 명령 앞부분, '--'까지). 규칙의 뜻은 profile()과 같고, 묶는 순서가 우선순위다.
 * 없는 거부·허용 폴더는 만들어 둔다: 거부 폴더를 묶지 않으면 경계 안에서 새로 만들어 쓸 수 있기 때문이다(subpath 거부와 같게).
 * 없는 읽기 거부 파일은 가릴 것이 없으므로 건너뛴다(그 폴더가 쓰기 거부라 경계 안에서 만들 수도 없다).
 */
export function bwrapArgs({ deny = [], denyRead = [], allow = [], denyInAllow = [] }) {
  const args = ['--dev-bind', '/', '/'];
  const dir = (p) => {
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  for (const p of deny) args.push('--ro-bind', dir(p), p);
  for (const p of allow) args.push('--bind', dir(p), p);
  for (const p of denyInAllow) args.push('--ro-bind', dir(p), p);
  for (const p of denyRead) if (fs.existsSync(p)) args.push('--ro-bind', blankFile(), p);
  args.push('--');
  return args;
}

/** 이 OS에 맞는 경계 설정: { profile } (macOS) | { args } (Linux) */
export function rules(spec, kind = kindOf()) {
  if (kind === 'seatbelt') return { profile: profile(spec) };
  if (kind === 'bwrap') return { args: bwrapArgs(spec) };
  throw new Error(`지원하지 않는 실행 경계: ${process.platform}`);
}

/** spawn 인수를 경계 안 실행으로 바꾼다: sandbox-exec -p <프로필> <명령…> | bwrap <규칙…> -- <명령…> */
export function wrap(sb, bin, args) {
  if (sb?.profile) return [sb.bin || SANDBOX_BIN, ['-p', sb.profile, bin, ...args]];
  if (sb?.args) return [sb.bin || SANDBOX_BIN, [...sb.args, bin, ...args]];
  return [bin, args];
}
