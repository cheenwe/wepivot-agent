#!/usr/bin/env node
// 入口：转交 src/cli.js（无第三方依赖，便于编辑器 / launchd 直接调用）
require('../src/cli').main(process.argv.slice(2));
