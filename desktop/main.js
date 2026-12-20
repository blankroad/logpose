#!/usr/bin/env node
// 데스크톱 앱 진입점: npm run app, Windows 앱 묶음의 실행기. (logpose app은 bin/logpose.js가 같은 runApp을 부른다)
import { runApp } from './app.js';

runApp(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e.stack || String(e));
    process.exit(1);
  },
);
