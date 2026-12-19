// 데스크톱 앱 설정: 명령줄 > 설정 파일(~/.logpose/app.json) > 기본값.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 4777;
export const APP_USAGE = `사용법:
  logpose app [--local] [--port 4777]
  logpose app --remote <ssh대상> [--remote-port 4777] [--port <로컬 포트, 기본 빈 포트>] [--timeout 30] [--save]
설정 파일: ~/.logpose/app.json (LOGPOSE_APP_CONFIG) { "remote": "<ssh대상>", "remotePort": 4777, "port": 0 }`;

/** 사용법·설정 오류 (종료 코드 2) */
export class AppUsage extends Error {}

/**
 * --이름 값, --이름=값, 값 없는 --이름을 읽는다. spec: { 이름: 'value' | 'flag' }. 모르는 인수는 AppUsage
 */
export function parseFlags(argv, spec) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const m = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(argv[i]);
    const kind = m && Object.hasOwn(spec, m[1]) ? spec[m[1]] : null;
    if (!kind || (kind === 'flag' && m[2] !== undefined)) throw new AppUsage(`알 수 없는 인수: ${argv[i]}`);
    if (kind === 'flag') flags[m[1]] = true;
    else {
      const v = m[2] ?? argv[(i += 1)];
      if (v === undefined) throw new AppUsage(`--${m[1]}에 값이 필요함`);
      flags[m[1]] = v;
    }
  }
  return flags;
}

export function intFlag(flags, name, min, max) {
  const v = flags[name];
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) throw new AppUsage(`--${name}는 ${min}~${max} 정수여야 함 (${v})`);
  return Number(v);
}

// "-"로 시작하면 ssh가 옵션으로 읽는다
const goodTarget = (s) => typeof s === 'string' && /^[^-\s][^\s]*$/.test(s);

export function configPath(env = process.env, home = os.homedir()) {
  return env.LOGPOSE_APP_CONFIG ? path.resolve(env.LOGPOSE_APP_CONFIG) : path.join(home, '.logpose', 'app.json');
}

/** 설정 파일을 읽고 검사한다. 없으면 {} */
export function readConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new AppUsage(`설정 파일을 읽을 수 없음: ${file}: ${e.message}`);
  }
  const bad = (why) => new AppUsage(`설정 파일 오류: ${file}: ${why}`);
  let c;
  try {
    c = JSON.parse(text);
  } catch (e) {
    throw bad(`JSON이 아님 (${e.message})`);
  }
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw bad('최상위는 객체여야 함');
  const int = (v, min) => Number.isInteger(v) && v >= min && v <= 65535;
  if (c.remote !== undefined && !goodTarget(c.remote)) throw bad('remote는 ssh 대상 문자열이어야 함 (공백 없음, "-"로 시작하지 않음)');
  if (c.remotePort !== undefined && !int(c.remotePort, 1)) throw bad('remotePort는 1~65535 정수여야 함');
  if (c.port !== undefined && !int(c.port, 0)) throw bad('port는 0~65535 정수여야 함');
  return c;
}

export function saveConfig(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * 최종 값. → { mode: 'local', port, timeoutMs, save } | { mode: 'remote', remote, remotePort, port(0 = 빈 포트), timeoutMs, save }
 * save: --save일 때 설정 파일에 쓸 내용(기존 설정 + 명령줄로 준 값), 아니면 null
 */
export function resolveApp(argv, config) {
  const f = parseFlags(argv, { local: 'flag', save: 'flag', remote: 'value', 'remote-port': 'value', port: 'value', timeout: 'value' });
  if (f.local && (f.remote !== undefined || f['remote-port'] !== undefined)) throw new AppUsage('--local과 --remote는 함께 쓸 수 없음');
  if (f.save && f.remote === undefined) throw new AppUsage('--save는 --remote와 함께 쓴다');
  if (f.remote !== undefined && !goodTarget(f.remote)) throw new AppUsage(`--remote는 ssh 대상이어야 함 (공백 없음, "-"로 시작하지 않음): ${f.remote}`);
  const remotePort = intFlag(f, 'remote-port', 1, 65535);
  const timeoutMs = (intFlag(f, 'timeout', 1, 86_400) ?? 30) * 1000;
  const remote = f.local ? undefined : (f.remote ?? config.remote);
  if (remote === undefined) {
    if (remotePort !== undefined) throw new AppUsage('--remote-port는 원격 모드에서만 쓴다 (--remote 또는 설정 파일의 remote)');
    return { mode: 'local', port: intFlag(f, 'port', 1, 65535) ?? (config.port || DEFAULT_PORT), timeoutMs, save: null };
  }
  const port = intFlag(f, 'port', 0, 65535);
  const given = { remote: f.remote, remotePort, port };
  const save = f.save ? { ...config, ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)) } : null;
  return { mode: 'remote', remote, remotePort: remotePort ?? config.remotePort ?? DEFAULT_PORT, port: port ?? config.port ?? 0, timeoutMs, save };
}
