// 运行状态：按连接（profile）隔离在 ~/.wepivot/runtime/<profile>/（cursor.json / state.json / daemon.pid）
'use strict';

const fs = require('fs');
const path = require('path');
const { HOME_DIR, ensureDir, readJson, atomicWriteJson } = require('./config/loader');
const { safeProfileFilename } = require('./config/migrator');
const { getRuntimePaths } = require('./daemon/scheduler');

const MAX_EVENT_IDS = 300;

function safeName(profile) {
  return safeProfileFilename(profile);
}

function legacyStatePath(profile) {
  return path.join(HOME_DIR, `state-${safeName(profile)}.json`);
}

function legacyPidPath(profile) {
  return path.join(HOME_DIR, `daemon-${safeName(profile)}.pid`);
}

function statePath(profile) {
  return getRuntimePaths(profile).stateFile;
}

function cursorPath(profile) {
  return getRuntimePaths(profile).cursorFile;
}

function pidPath(profile) {
  return getRuntimePaths(profile).pidFile;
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
  const paths = getRuntimePaths(profile);
  let loaded = readJson(paths.stateFile);
  if (!loaded) {
    const legacy = readJson(legacyStatePath(profile));
    if (legacy) {
      loaded = legacy;
    }
  }
  const cursorObj = readJson(paths.cursorFile);
  const merged = { ...defaultState(), ...(loaded || {}), profile };
  if (cursorObj && cursorObj.cursor !== undefined && cursorObj.cursor !== null) {
    merged.cursor = cursorObj.cursor;
  }
  return merged;
}

function saveState(profile, state) {
  const paths = getRuntimePaths(profile);
  ensureDir(paths.dir);
  state.seen_event_ids = (state.seen_event_ids || []).slice(-MAX_EVENT_IDS);
  atomicWriteJson(paths.stateFile, state, 0o600);
  atomicWriteJson(
    paths.cursorFile,
    {
      profile,
      cursor: state.cursor || 0,
      updated_at: new Date().toISOString()
    },
    0o600
  );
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
  for (const file of [pidPath(profile), legacyPidPath(profile)]) {
    try {
      const pid = Number(fs.readFileSync(file, 'utf8').trim()) || 0;
      if (pid) return pid;
    } catch (_err) {
      /* ignore */
    }
  }
  return 0;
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
  const paths = getRuntimePaths(profile);
  ensureDir(paths.dir);
  const existing = readPid(profile);
  if (existing && isRunning(existing) && existing !== process.pid) {
    return { ok: false, pid: existing };
  }
  const tmp = `${paths.pidFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, String(process.pid), { mode: 0o600 });
  fs.renameSync(tmp, paths.pidFile);
  return { ok: true, pid: process.pid };
}

function releaseLock(profile) {
  for (const file of [pidPath(profile), legacyPidPath(profile)]) {
    try {
      const current = Number(fs.readFileSync(file, 'utf8').trim()) || 0;
      if (current === process.pid) fs.unlinkSync(file);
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
  cursorPath,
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
