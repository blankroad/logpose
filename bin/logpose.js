#!/usr/bin/env node
// logpose CLI: 서버·앱·설치. 작업을 만들고 다루는 일은 lp(skills/logpose/scripts/lp.mjs)가 서버를 거쳐 한다.
// 종료 코드: 성공 0, 실패 1, 사용자 입력 오류 2.
import { fileURLToPath } from 'node:url';
import { AppUsage, parseFlags } from '../src/appconfig.js';

const USAGE = `사용법:
  logpose serve [--port N]              현황판 서버 (127.0.0.1, 기본 포트 4777, 0이면 빈 포트)
  logpose app --remote <ssh대상> [--remote-port N] [--port N] [--timeout 초] [--save]
                                        SSH 터널로 원격 서버의 현황판을 여는 앱
  logpose app [--local] [--port N]      이 기기에 떠 있는 서버의 현황판을 여는 앱
  logpose install                       logpose 명령과 Claude·Codex 스킬 링크 만들기 (macOS·Linux·Windows)
데이터 폴더: LOGPOSE_DATA (기본 ./data)
Herdr 안에서 켜면 에이전트와 검사를 작업별 Herdr 워크스페이스의 패인에서 돌린다 (끄기: LOGPOSE_PANES=off)`;

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  switch (cmd) {
    case 'serve': {
      const i = rest.indexOf('--port');
      const v = i >= 0 ? rest[i + 1] : rest.find((a) => a.startsWith('--port='))?.slice(7);
      let port = 4777;
      if (v !== undefined) {
        if (!/^\d+$/.test(v) || Number(v) > 65535) throw new AppUsage(`--port는 0~65535 정수여야 함 (${v})`);
        port = Number(v);
      }
      const { dataDir } = await import('../src/store.js');
      const { startServer } = await import('../src/server.js');
      const srv = await startServer({ dataDir: dataDir(), port, panes: process.env.LOGPOSE_PANES !== 'off' });
      console.log(`logpose: ${srv.url}`);
      await new Promise((resolve) => {
        if (process.platform === 'win32') {
          // Windows: 그룹 신호가 없어 끝나도 자식이 남는다 — 곧바로 수신을 닫고 새 작업·호출을 막은 뒤, 돌던 호출의 프로세스 트리를 끝낸다(시간 한도)
          let once = false;
          const stopWin = async () => {
            if (once) return;
            once = true;
            const stopping = srv.stop().catch(() => {}); // 첫 대기 전에 동기로 시작
            await Promise.race([stopping, new Promise((r) => setTimeout(r, 25_000))]);
            resolve();
          };
          for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.once(sig, stopWin);
          return;
        }
        // macOS·Linux: 에이전트·검사는 별도 프로세스 그룹이라 서버만 끝나면 남는다 — 같은 서버 종료 처리(srv.stop)로 돌던 Runner(모든 팀)에 알려
        // 진행 중 호출의 프로세스 그룹을 끝내고 사라진 것을 확인한 뒤(BLOCKED 재시작으로 끊김: 다시 시도로 이어 감) 서버를 끝낸다
        let once = false;
        const stop = async () => {
          if (once) return;
          once = true;
          await srv.stop().catch(() => {});
          resolve();
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        process.once('SIGHUP', stop); // 터미널 창을 닫을 때: 별도 프로세스 그룹인 진행 요약이 남지 않게 같은 정리를 거친다
      });
      return 0;
    }
    case 'app': {
      const { runApp } = await import('../desktop/app.js');
      return runApp(rest);
    }
    case 'install': {
      parseFlags(rest, {}); // 받는 옵션이 없다
      const { install } = await import('../src/install.js');
      const r = install({ root: fileURLToPath(new URL('..', import.meta.url)), platform: process.platform });
      console.log(r.lines.join('\n'));
      return r.code;
    }
    default:
      throw new AppUsage(`알 수 없는 명령: ${cmd}`);
  }
}

// Windows: 파이프로 받는 출력이 process.exit에 잘리지 않게 표준 출력·오류를 비운 뒤 끝낸다. macOS·Linux는 지금 그대로
const exit = (code) => {
  if (process.platform !== 'win32') return process.exit(code);
  process.exitCode = code;
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
};

main(process.argv.slice(2)).then(
  (code) => exit(code),
  (e) => {
    if (e instanceof AppUsage) {
      console.error(`${e.message}\n${USAGE}`);
      return exit(2);
    }
    console.error(e.stack || String(e));
    exit(1);
  },
);
