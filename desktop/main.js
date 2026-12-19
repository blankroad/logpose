#!/usr/bin/env node
// 데스크톱 앱 진입점: npm run app, 포장 앱의 실행기, logpose up. (logpose app은 bin/logpose.js가 같은 runApp을 부른다)
import { runApp } from './app.js';

runApp(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e.stack || String(e));
    process.exit(1);
  },
);
