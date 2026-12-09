// 全局并发信号量（Semaphore）与运行时目录隔离（~/.wepivot/runtime/<profile>/）
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { HOME_DIR, RUNTIME_DIR, ensureDir } = require('../config/loader');
const { safeProfileFilename } = require('../config/migrator');

class Semaphore {
  constructor(max = 3) {
    this.max = Math.max(Number(max) || 3, 1);
    this.active = 0;
    this.waiters = [];
  }

  setLimit(max) {
    this.max = Math.max(Number(max) || 3, 1);
    this._drain();
  }

  acquire() {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve(this._makeRelease());
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  async run(fn) {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  stats() {
    return {
      max: this.max,
      active: this.active,
      queued: this.waiters.length
    };
  }

  _makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this._drain();
    };
  }

  _drain() {
    while (this.active < this.max && this.waiters.length > 0) {
      this.active += 1;
      const next = this.waiters.shift();
      next(this._makeRelease());
    }
  }
}

let sharedSemaphore = null;

function getGlobalSemaphore(maxConcurrent = 3) {
  if (!sharedSemaphore) {
    sharedSemaphore = new Semaphore(maxConcurrent);
  } else if (maxConcurrent && Number(maxConcurrent) > 0) {
    sharedSemaphore.setLimit(Number(maxConcurrent));
  }
  return sharedSemaphore;
}

function getRuntimePaths(profile) {
  const safe = safeProfileFilename(profile);
  const dir = path.join(RUNTIME_DIR, safe);
  return {
    dir,
    cursorFile: path.join(dir, 'cursor.json'),
    stateFile: path.join(dir, 'state.json'),
    usageFile: path.join(dir, 'usage.json'),
    pidFile: path.join(dir, 'daemon.pid'),
    inboxDir: path.join(dir, 'inbox'),
    logsDir: path.join(dir, 'logs'),
    worktreesDir: path.join(dir, 'worktrees'),
    promptsDir: path.join(dir, 'prompts'),
    autoDir: path.join(dir, 'auto'),
    attachmentsDir: path.join(dir, 'attachments')
  };
}

function ensureRuntimeDirs(profile) {
  const paths = getRuntimePaths(profile);
  ensureDir(paths.dir);
  ensureDir(paths.inboxDir);
  ensureDir(paths.logsDir);
  ensureDir(paths.worktreesDir);
  ensureDir(paths.promptsDir);
  ensureDir(paths.autoDir);
  ensureDir(paths.attachmentsDir);
  return paths;
}

function getNodeId() {
  if (process.env.WEPIVOT_NODE_ID) return String(process.env.WEPIVOT_NODE_ID).trim();
  const file = path.join(HOME_DIR, 'node_id');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch (_err) {
    /* generate new */
  }
  ensureDir(HOME_DIR);
  const host = os.hostname().replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 32) || 'node';
  const suffix = crypto.randomBytes(3).toString('hex');
  const nodeId = `${host}-${suffix}`;
  try {
    fs.writeFileSync(file, `${nodeId}\n`, { mode: 0o600 });
  } catch (_err) {
    /* ignore */
  }
  return nodeId;
}

function generateRunId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const rand = crypto.randomBytes(4).toString('hex');
  return `run_${ymd}_${rand}`;
}

module.exports = {
  Semaphore,
  getGlobalSemaphore,
  getRuntimePaths,
  ensureRuntimeDirs,
  getNodeId,
  generateRunId
};
