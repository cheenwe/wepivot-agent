// 运行状态：按连接（profile）隔离的游标 / 队列 / 心跳 / 单实例锁
'use strict';

const fs = require('fs');
const path = require('path');
const { HOME_DIR, ensureDir, readJson } = require('./config');

const MAX_EVENT_IDS = 300;

function safeName(profile) {
  return String(profile || 'default').replace(/[^\w.-]+/g, '_');
}

function statePath(profile) {
  return path.join(HOME_DIR, `state-${safeName(profile)}.json`);
}

function pidPath(profile) {
  return path.join(HOME_DIR, `daemon-${safeName(profile)}.pid`);
}

function defaultState() {
  return {
    profile: '',
    cursor: 0,
    queue: {},
    seen_event_ids: [],
    last_event_at: '',
    last_sync_at: '',
    heartbeat_at: '',
    stats: { dispatched: 0, events: 0, errors: 0 }
  };
}

function loadState(profile) {
  return { ...defaultState(), ...(readJson(statePath(profile)) || {}), profile };
}

function saveState(profile, state) {
  ensureDir(HOME_DIR);
  state.seen_event_ids = (state.seen_event_ids || []).slice(-MAX_EVENT_IDS);
  const file = statePath(profile);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return state;
}

function rememberEvent(state, eventId) {
  if (eventId === undefined || eventId === null) return false;
  const key = String(eventId);
  state.seen_event_ids = state.seen_event_ids || [];
  if (state.seen_event_ids.includes(key)) return false;
  state.seen_event_ids.push(key);
  return true;
}

function readPid(profile) {
  try {
    return Number(fs.readFileSync(pidPath(profile), 'utf8').trim()) || 0;
  } catch (_err) {
    return 0;
  }
}

function isRunning(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_err) {
    return false;
  }
}

function acquireLock(profile) {
  ensureDir(HOME_DIR);
  const existing = readPid(profile);
  if (existing && isRunning(existing) && existing !== process.pid) {
    return { ok: false, pid: existing };
  }
  fs.writeFileSync(pidPath(profile), String(process.pid), { mode: 0o600 });
  return { ok: true, pid: process.pid };
}

function releaseLock(profile) {
  if (readPid(profile) === process.pid) {
    try {
      fs.unlinkSync(pidPath(profile));
    } catch (_err) {
      /* ignore */
    }
  }
}

function stopProfile(profile) {
  const pid = readPid(profile);
  if (!pid || !isRunning(pid)) return { ok: false, reason: 'not_running' };
  try {
    process.kill(pid, 'SIGTERM');
    return { ok: true, pid };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

module.exports = {
  statePath,
  pidPath,
  defaultState,
  loadState,
  saveState,
  rememberEvent,
  readPid,
  isRunning,
  acquireLock,
  releaseLock,
  stopProfile
};
