// 플랫폼별 조립·판정 (순수 함수: platform·env·파일 확인을 인수로 받아 macOS에서도 win32 경로를 시험한다).
//   shellCommand   검사·린트 명령을 돌릴 셸 (POSIX /bin/sh -c, Windows cmd.exe /d /s /c)
//   cantRun        "명령을 실행할 수 없음" 판정 (POSIX 126·127, Windows 9009 또는 cmd.exe의 "명령이 아님" 진단)
//   resolveAgentBin claude·codex 실행 파일 (Windows: .exe는 그대로, npm .cmd 실행기는 풀어 node로 직접 — cmd.exe를 거치지 않는다)
//   findGitBash    claude가 Windows에서 Bash 도구로 쓰는 Git Bash
//   samePath       경로 비교 (Windows는 구분자·대소문자 무시)
import fs from 'node:fs';
import path from 'node:path';

const WIN = (platform) => platform === 'win32';

/** 환경 변수 읽기: Windows 환경 블록은 이름의 대소문자를 가리지 않는다(Path·PATH). 객체로 받은 env도 그렇게 읽는다 */
export function envGet(env, name, platform = process.platform) {
  if (!env) return undefined;
  if (env[name] !== undefined || !WIN(platform)) return env[name];
  const k = Object.keys(env).find((x) => x.toLowerCase() === name.toLowerCase());
  return k === undefined ? undefined : env[k];
}

/**
 * 검사·린트 명령 → { bin, args, windowsVerbatimArguments? }.
 * POSIX: ['/bin/sh', ['-c', cmd]] (지금 그대로). Windows: %ComSpec%(없으면 cmd.exe) /d /s /c "<cmd>" — Node의 shell:true와 같은 꼴.
 * /s와 바깥 따옴표 한 쌍이면 cmd.exe는 그 따옴표만 벗기고 안쪽을 터미널에 친 것처럼 해석한다. 인수 따옴표를 Node가 덧붙이지 않게 verbatim
 */
export function shellCommand(cmd, { platform = process.platform, env = process.env } = {}) {
  if (!WIN(platform)) return { bin: '/bin/sh', args: ['-c', cmd] };
  return { bin: envGet(env, 'ComSpec', platform) || 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}"`], windowsVerbatimArguments: true };
}

/**
 * 셸이 "명령을 찾을 수 없음·실행할 수 없음"으로 끝냈나 (보통의 실패 종료 코드는 검사 실패).
 * POSIX: 126·127 (지금 그대로). Windows: 9009, 또는 0이 아닌 종료 코드(파이프 뒤 명령의 1 등)와 함께 cmd.exe가 "명령이 아님" 진단을
 * 표준 오류에 냈고 그 이름이 이 명령 줄의 명령 자리 낱말일 때 (evidence: { command, stderr(바이트 또는 글) }).
 * 실행된 도구가 낸 1이나, 그 도구 안에서 다른 이름(npm test 안의 jest 등)을 못 찾은 진단은 검사 실패로 둔다
 */
export function cantRun(code, platform = process.platform, { command, stderr } = {}) {
  if (!WIN(platform)) return code === 126 || code === 127;
  if (code === 9009) return true;
  return Number.isInteger(code) && code !== 0 && notFoundName(stderr, command) !== null;
}

// cmd.exe의 "명령이 아님" 진단 (Windows 표시 언어별). 이름을 잡는다
const NOT_FOUND = [
  /'([^'\r\n]+)' is not recognized as an internal or external command/,
  /'([^'\r\n]+)'은\(는\) 내부 또는 외부 명령/,
  /'([^'\r\n]+)'\s*は、内部コマンドまたは外部コマンド/,
  /'([^'\r\n]+)'\s*不是内部或外部命令/,
  /'([^'\r\n]+)'\s*不是內部或外部命令/,
  /'([^'\r\n]+)' n'est pas reconnu en tant que commande interne/,
  /Der Befehl "([^"\r\n]+)" ist entweder falsch geschrieben/,
  /"([^"\r\n]+)" no se reconoce como un comando interno/,
];
// cmd.exe는 파이프로 내보낼 때 콘솔 코드 페이지로 쓴다: UTF-8(65001)과 흔한 코드 페이지(949 한국어, 932 일본어, 936·950 중국어, 1252·437 서유럽)로 풀어 본다
const DECODERS = ['utf-8', 'euc-kr', 'shift_jis', 'gbk', 'big5', 'windows-1252'];

/** 명령 줄을 따옴표 밖의 명령 구분자(&·&&·||·|·괄호·줄바꿈)에서만 나눈 조각들 (따옴표 안의 &·|·괄호는 이름의 일부) */
function commandSegments(command) {
  const segs = [];
  let cur = '';
  let quoted = false;
  for (const ch of String(command ?? '')) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && /[&|()\r\n]/.test(ch)) {
      segs.push(cur);
      cur = '';
    } else cur += ch;
  }
  segs.push(cur);
  return segs;
}

/**
 * 명령 줄의 명령 자리 낱말들(소문자): 따옴표 밖의 &·&&·||·|·괄호로 나눈 각 조각의 첫 낱말 (@·call 다음).
 * 따옴표로 감싼 실행 경로는 따옴표를 벗긴 경로 전체가 한 낱말이다(안에 공백·&·괄호가 있어도)
 */
export function commandWords(command) {
  const out = new Set();
  for (const seg of commandSegments(command)) {
    let t = seg.trim().replace(/^@/, '');
    if (/^call\s/i.test(t)) t = t.slice(5).trim();
    const m = /^"([^"]+)"|^([^\s"<>]+)/.exec(t);
    if (m) out.add((m[1] ?? m[2]).toLowerCase());
  }
  return out;
}

/** 표준 오류(바이트 또는 글)에서 명령 줄의 명령 자리 낱말을 "명령이 아님"으로 진단한 이름 | null */
export function notFoundName(stderr, command) {
  if (stderr == null || !command) return null;
  const words = commandWords(command);
  const texts = typeof stderr === 'string' ? [stderr] : DECODERS.map((e) => {
    try {
      return new TextDecoder(e).decode(stderr);
    } catch {
      return '';
    }
  });
  for (const text of texts) {
    for (const re of NOT_FOUND) {
      for (const m of text.matchAll(new RegExp(re.source, 'g'))) {
        const name = m[1].replace(/^"(.*)"$/, '$1').toLowerCase();
        if (words.has(name)) return m[1];
      }
    }
  }
  return null;
}

/** 지시문에 넣을 검사 명령 셸 안내 (Windows만, 그 밖은 null) */
export const shellNote = (platform) =>
  WIN(platform) ? '검사 명령 셸: 이 서버는 Windows라 검사·린트 명령을 cmd.exe(`cmd.exe /d /s /c "<명령>"`)로 돌린다. cmd 터미널에 친 것과 같이 동작한다(sh 문법이 아님).' : null;

const PKG = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };
const ENV_BIN = { claude: 'LOGPOSE_CLAUDE_BIN', codex: 'LOGPOSE_CODEX_BIN' };

/** PATH 폴더 목록 (Windows: `;`로 나누고 감싼 따옴표를 벗긴다) */
const pathDirs = (env, platform) =>
  String(envGet(env, 'PATH', platform) ?? '')
    .split(WIN(platform) ? ';' : ':')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

const pathExts = (env, platform) =>
  String(envGet(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * npm cmd-shim 실행기(.cmd) 글 → 띄울 대상의 실행기 폴더 기준 상대 경로 | null.
 * `"%dp0%\node_modules\…\cli.js" %*`(지금 꼴), `"%~dp0\node_modules\…" %*`(옛 꼴)에서 node.exe가 아닌 마지막 대상
 */
export function cmdShimTarget(text) {
  const all = [...String(text).matchAll(/"%~?dp0%?\\([^"%]+)"/gi)].map((m) => m[1]).filter((p) => !/(^|\\)node(\.exe)?$/i.test(p));
  return all.length ? all.at(-1) : null;
}

/**
 * claude·codex 실행 파일 → { bin, pre:[앞에 붙일 인수], via } | { error }.
 * POSIX: LOGPOSE_*_BIN 또는 이름 그대로 (지금 그대로, PATH 찾기는 spawn에 맡긴다).
 * Windows: LOGPOSE_*_BIN(파일 경로·이름) 또는 PATH × PATHEXT에서 찾는다. .exe·.com은 그대로 띄우고, .cmd·.bat은 npm 실행기 글에서
 * 대상 스크립트를 풀어 node로 직접 띄운다(대상이 .exe면 그것을 그대로) — JSON 스키마 같은 인수가 cmd.exe 해석을 거치지 않게.
 * .js 등 스크립트를 가리키면 node로. 찾지 못하거나 풀지 못하면 무엇을 찾았고 어떻게 고치는지 적은 error.
 * 돌려주는 bin·스크립트는 모두 절대 경로다(상대 지정은 서버 기준 폴더 cwd로 푼다).
 * pathImpl: 경로 조립 (기본 이 기기의 path — 시험은 macOS 파일로 win32 판정을 돌리거나 path.win32와 가짜 파일로)
 */
export function resolveAgentBin(kind, { platform = process.platform, env = process.env, cwd = process.cwd(), pathImpl = path, exists = isFile, read = (p) => fs.readFileSync(p, 'utf8'), execPath = process.execPath } = {}) {
  const set = envGet(env, ENV_BIN[kind], platform);
  if (!WIN(platform)) return { bin: set || kind, pre: [], via: set ? 'env' : 'name' };
  // 상대 경로(LOGPOSE_*_BIN, PATH의 상대 폴더)는 서버 기준 폴더(cwd)로 푼다: 격리 사본을 spawn의 cwd로 써도 서버 쪽 파일이 돈다
  const abs = (p) => pathImpl.resolve(cwd, p);
  const exts = pathExts(env, platform);
  const hasDir = (s) => /[\\/]/.test(s);
  const extOf = (s) => pathImpl.extname(s).toLowerCase();
  const name = set || kind;
  const tried = [];
  let file = null;
  const tryAll = (base) => {
    const list = extOf(base) ? [base] : exts.map((e) => base + e);
    for (const c of list) {
      tried.push(c);
      if (exists(c)) return c;
    }
    return null;
  };
  if (set && hasDir(set)) file = tryAll(abs(set));
  else for (const d of pathDirs(env, platform)) if ((file = tryAll(pathImpl.join(abs(d), name)))) break;
  const fix =
    `해결: ${PKG[kind]}를 설치(npm i -g ${PKG[kind]} 등)하고 로그인한 뒤 새 터미널에서 서버를 다시 띄우거나, ` +
    `${ENV_BIN[kind]}에 ${kind}.exe 또는 node로 띄울 스크립트(.js) 경로를 지정한다`;
  if (!file) {
    const where = set && hasDir(set) ? `${ENV_BIN[kind]}=${set}` : `PATH 폴더 ${pathDirs(env, platform).length}개${set ? ` (${ENV_BIN[kind]}=${set})` : ''}`;
    const shown = tried.slice(0, 8).join(', ') + (tried.length > 8 ? ` 외 ${tried.length - 8}개` : '');
    return { error: `${kind} 실행 파일을 찾을 수 없음 (Windows, ${where}에서 ${exts.join('·')}로 찾음: ${shown || '후보 없음'}). ${fix}` };
  }
  const node = (dir) => {
    const local = pathImpl.join(dir, 'node.exe');
    return exists(local) ? local : abs(execPath);
  };
  const ext = extOf(file);
  if (ext === '.exe' || ext === '.com') return { bin: file, pre: [], via: 'exe' };
  if (ext === '.cmd' || ext === '.bat') {
    let rel = null;
    try {
      rel = cmdShimTarget(read(file));
    } catch {}
    const dir = pathImpl.dirname(file);
    const target = rel ? pathImpl.join(dir, ...rel.split(/[\\/]+/)) : null;
    if (!target || !exists(target)) {
      return { error: `${kind} 실행기 ${file}를 찾았지만 npm 실행기 꼴이 아니거나 대상${target ? ` ${target}` : ''}이 없어 셸 없이 띄울 수 없음 (cmd.exe를 거치면 인수가 바뀔 수 있음). ${fix}` };
    }
    const t = extOf(target);
    if (t === '.exe' || t === '.com') return { bin: target, pre: [], via: 'cmd-exe' };
    return { bin: node(dir), pre: [target], via: 'cmd-node' };
  }
  return { bin: node(pathImpl.dirname(file)), pre: [file], via: 'script' };
}

/**
 * Git Bash(bash.exe) 경로 → { path } | { error }. claude는 Windows에서 Bash 도구를 Git Bash로 돈다(도구 허용 목록·git 금지 규칙도 Bash 기준).
 * 찾는 순서: CLAUDE_CODE_GIT_BASH_PATH → PATH의 git.exe 옆(…\cmd\git.exe → …\bin\bash.exe) → %ProgramFiles%\Git\bin\bash.exe → %LOCALAPPDATA%\Programs\Git\bin\bash.exe
 */
export function findGitBash({ env = process.env, exists = isFile, pathImpl = path, platform = 'win32' } = {}) {
  const set = envGet(env, 'CLAUDE_CODE_GIT_BASH_PATH', platform);
  const fix = '해결: Git for Windows(https://git-scm.com/downloads/win)를 설치하거나, bash.exe 경로를 CLAUDE_CODE_GIT_BASH_PATH 환경 변수로 지정한 뒤 서버를 다시 띄운다';
  if (set) {
    if (exists(set)) return { path: set };
    return { error: `CLAUDE_CODE_GIT_BASH_PATH=${set}가 가리키는 파일이 없음. claude 역할은 Windows에서 Git Bash가 필요함. ${fix}` };
  }
  const tried = [];
  const cands = [];
  for (const d of pathDirs(env, platform)) {
    if (exists(pathImpl.join(d, 'git.exe'))) cands.push(pathImpl.join(d, '..', 'bin', 'bash.exe'), pathImpl.join(d, 'bash.exe'));
  }
  const pf = envGet(env, 'ProgramFiles', platform);
  cands.push(pathImpl.join(pf || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'));
  const la = envGet(env, 'LOCALAPPDATA', platform);
  if (la) cands.push(pathImpl.join(la, 'Programs', 'Git', 'bin', 'bash.exe'));
  for (const c of cands) {
    if (tried.includes(c)) continue;
    tried.push(c);
    if (exists(c)) return { path: c };
  }
  return { error: `Git Bash(bash.exe)를 찾을 수 없음 (찾은 곳: ${tried.join(', ')}). claude 역할은 Windows에서 Git Bash가 필요해 에이전트를 부르지 않고 멈춤. ${fix}` };
}

/** Windows 경로 꼴(드라이브 문자로 시작)인가 */
export const isWinAbs = (p) => /^[A-Za-z]:[\\/]/.test(String(p));

/** 같은 경로인가: Windows는 구분자(\\ /)·대소문자·끝 구분자를 무시한다. 그 밖은 글자 그대로 */
export function samePath(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (!WIN(platform)) return a === b;
  const n = (p) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return n(a) === n(b);
}

/** 저장소 상대 경로(이 기기 구분자) → git pathspec용 `/` 경로 */
export const toSlash = (rel, pathImpl = path) => rel.split(pathImpl.sep).join('/');
