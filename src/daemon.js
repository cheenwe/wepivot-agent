// 兼容入口：转交 src/daemon/index.js（单连接多路复用 SSE + 全局 Semaphore）
'use strict';

module.exports = require('./daemon/index');
