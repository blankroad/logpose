#!/usr/bin/env node
// 가짜 린트 도구 (시험용). 두 가지 모양이 있다.
//
// 1) 기본: 지금 폴더의 lint-out.txt를 표준 출력으로, lint-err.txt를 표준 오류로 그대로 낸다.
//   종료 코드: lint-exit 파일의 숫자, 없으면 출력이 있을 때 1(위반이 있으면 0이 아닌 도구 흉내), 없으면 0.
//   첫 인수(기록 파일 경로)가 있으면 실행한 폴더·lint-out.txt 내용을 한 줄 JSON으로 덧붙인다.
//   출력 속 자리표시자: {CWD} → 실행 폴더의 실제 경로(process.cwd()),
//     {LCWD} → 실행 폴더의 실행 경로(실제 경로 앞부분 realpath(LINT_DATA)를 환경 변수 LINT_DATA 그대로로 되돌린 것)
//   lint-wipe 파일이 있으면 lint-out.txt를 비운 뒤(파일을 고치는 린트 흉내) 빈 출력을 낸다.
//   lint-make 파일이 있으면 줄마다 그 경로(실행 폴더 기준, 절대 경로 가능)를 만든다: `/`로 끝나면 빈 폴더, 아니면 'cache' 내용의 파일
//     (캐시·보고서를 남기는 린트 흉내). lint-delete 파일이 있으면 줄마다 그 경로를 지운다(기존 파일을 지우는 린트 흉내).
//
// 2) `fake-lint.js cppcheck [옵션] <경로>...`: cppcheck MISRA 애드온 흉내.
//   <경로>(폴더면 그 안의 .c·.h, 이름순) 파일에서 `misra: <규칙> <메시지>` 표시가 있는 줄마다 진단 하나를 표준 오류로 낸다
//   (cppcheck처럼 진단은 stderr, 진행 표시 `Checking <파일> ...`는 --quiet가 없을 때 stdout). 파일 경로는 받은 경로 그대로 이어 붙인다
//   (`"$PWD/src"`를 주면 절대 경로). 종료 코드는 0(--error-exitcode가 없는 cppcheck처럼).
//   --template='{file}:{line}: {id} {message}' ({file} {line} {column} {id} {message} {severity})
//   --addon=misra: 규칙 id를 misra-c2012-<규칙>으로. 없으면 진단을 내지 않는다
//   --cppcheck-build-dir=<폴더>: 폴더가 없으면 cppcheck처럼 오류(exit 1). 있으면 files.txt와 파일마다 <이름>.a1 캐시를 쓴다
//   --fake-keep-cache: 빌드 폴더에 이미 있는 캐시 파일은 다시 쓰지 않는다(앞 호출이 남긴 무시 대상 캐시를 건드리지 않는 흉내)
//   --dump: 파일마다 <파일>.dump를 원본 옆에 쓴다
//   --fake-log=<파일>: 실행 폴더·진단 출력을 한 줄 JSON으로 덧붙인다 (시험용)
import fs from 'node:fs';
import path from 'node:path';

const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
const lines = (f) => read(f).split('\n').map((l) => l.trim()).filter(Boolean);

if (process.argv[2] === 'cppcheck') cppcheck(process.argv.slice(3));
else plain();

function plain() {
  const wipe = fs.existsSync('lint-wipe');
  if (wipe) fs.writeFileSync('lint-out.txt', '');
  for (const p of lines('lint-make')) {
    if (p.endsWith('/')) fs.mkdirSync(p, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
      fs.writeFileSync(p, 'cache');
    }
  }
  for (const p of lines('lint-delete')) fs.rmSync(p, { recursive: true, force: true });
  const cwd = process.cwd();
  const data = process.env.LINT_DATA;
  const lcwd = data && cwd.startsWith(fs.realpathSync(data)) ? data + cwd.slice(fs.realpathSync(data).length) : cwd;
  const fill = (s) => s.replaceAll('{LCWD}', lcwd).replaceAll('{CWD}', cwd);
  const out = fill(read('lint-out.txt'));
  const err = fill(read('lint-err.txt'));
  if (process.argv[2]) fs.appendFileSync(process.argv[2], `${JSON.stringify({ cwd, out, err })}\n`);
  process.stdout.write(out);
  process.stderr.write(err);
  const code = read('lint-exit').trim();
  process.exit(code ? Number(code) : out || err ? 1 : 0);
}

function cppcheck(args) {
  let build = null;
  let template = '{file}:{line}:{column}: {severity}: {message} [{id}]';
  let quiet = false;
  let misra = false;
  let dump = false;
  let log = null;
  let keep = false;
  const targets = [];
  for (const a of args) {
    if (a.startsWith('--cppcheck-build-dir=')) build = a.slice('--cppcheck-build-dir='.length);
    else if (a.startsWith('--template=')) template = a.slice('--template='.length);
    else if (a === '--quiet' || a === '-q') quiet = true;
    else if (a === '--addon=misra' || a === '--addon=misra.py') misra = true;
    else if (a === '--dump') dump = true;
    else if (a.startsWith('--fake-log=')) log = a.slice('--fake-log='.length);
    else if (a === '--fake-keep-cache') keep = true;
    else if (!a.startsWith('-')) targets.push(a);
  }
  if (build && !fs.statSync(build, { throwIfNoEntry: false })?.isDirectory()) {
    process.stderr.write(`cppcheck: error: Directory '${build}' specified by --cppcheck-build-dir argument has to be existent.\n`);
    process.exit(1);
  }
  const skip = build ? path.resolve(build) : null;
  const files = [];
  const walk = (p) => {
    const s = fs.statSync(p);
    if (s.isFile()) return /\.[ch]$/.test(p) && files.push(p);
    for (const name of fs.readdirSync(p).sort()) {
      const q = path.join(p, name);
      if (name === '.git' || path.resolve(q) === skip) continue;
      walk(q);
    }
  };
  for (const t of targets) walk(t);
  let err = '';
  for (const f of files) {
    if (!quiet) process.stdout.write(`Checking ${f} ...\n`);
    read(f).split('\n').forEach((l, i) => {
      const m = /misra:\s*(\d+\.\d+)\s+(.*?)\s*(\*\/)?\s*$/.exec(l);
      if (!m || !misra) return;
      const v = { file: f, line: i + 1, column: m.index + 1, id: `misra-c2012-${m[1]}`, message: m[2], severity: 'style' };
      err += `${template.replace(/\{(file|line|column|id|message|severity)\}/g, (_, k) => String(v[k]))}\n`;
    });
    if (dump) fs.writeFileSync(`${f}.dump`, '<dump/>\n');
  }
  if (build) {
    const put = (name, text) => {
      const p = path.join(build, name);
      if (!(keep && fs.existsSync(p))) fs.writeFileSync(p, text);
    };
    put('files.txt', files.map((f) => `${path.basename(f, path.extname(f))}.a1::${f}`).join('\n'));
    for (const f of files) put(`${path.basename(f, path.extname(f))}.a1`, '<analyzerinfo/>\n');
  }
  if (log) fs.appendFileSync(log, `${JSON.stringify({ cwd: process.cwd(), out: err })}\n`);
  process.stderr.write(err);
  process.exit(0);
}
