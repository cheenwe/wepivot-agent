// AI 业务预审每日统计：落盘 ~/.wepivot/runtime/<profile>/approval_stats.json（遵守 WEPIVOT_HOME 隔离）
'use strict';

const fs = require('fs');
const path = require('path');
const { RUNTIME_DIR, ensureDir } = require('../config/loader');
const { safeProfileFilename } = require('../config/migrator');

function todayKey(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function statsPath(profile) {
  const safe = safeProfileFilename(profile || 'default').replace(/\.json$/i, '');
  return path.join(RUNTIME_DIR, safe, 'approval_stats.json');
}

function emptyBucket(date) {
  return {
    date,
    total: 0,
    auto_approved: 0,
    escalated: 0,
    suggested_reject: 0,
    dry_run: 0,
    vetoed: 0,
    failed: 0,
    overturned: 0
  };
}

function readAll(profile) {
  try {
    const raw = fs.readFileSync(statsPath(profile), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { days: {} };
  } catch (_err) {
    return { days: {} };
  }
}

function writeAll(profile, data) {
  try {
    const file = statsPath(profile);
    ensureDir(path.dirname(file));
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (_err) {
    /* 统计落盘失败不阻塞审批主流程 */
  }
}

function recordApprovalDecision(profile, event = {}, now = new Date()) {
  const date = todayKey(now);
  const data = readAll(profile);
  data.days = data.days && typeof data.days === 'object' ? data.days : {};
  const bucket = { ...emptyBucket(date), ...(data.days[date] || {}) };

  if (event.overturned) {
    bucket.overturned += 1;
  } else {
    bucket.total += 1;
    if (event.status === 'approved') bucket.auto_approved += 1;
    else if (event.status === 'failed') bucket.failed += 1;
    else bucket.escalated += 1;

    if (event.dry_run) bucket.dry_run += 1;
    if (event.suggested_reject) bucket.suggested_reject += 1;
    if (event.vetoed) bucket.vetoed += 1;
  }

  data.days[date] = bucket;
  // 仅保留最近 90 天避免文件无限膨胀
  const keys = Object.keys(data.days).sort();
  if (keys.length > 90) {
    for (const old of keys.slice(0, keys.length - 90)) delete data.days[old];
  }
  writeAll(profile, data);
  return summarizeBucket(bucket);
}

function summarizeBucket(bucket) {
  const total = Number(bucket.total) || 0;
  const approved = Number(bucket.auto_approved) || 0;
  const overturned = Number(bucket.overturned) || 0;
  return {
    ...bucket,
    auto_approve_rate: total > 0 ? Number((approved / total).toFixed(4)) : 0,
    false_positive_rate: approved > 0 ? Number((overturned / approved).toFixed(4)) : 0
  };
}

function getTodayApprovalStats(profile, now = new Date()) {
  const date = todayKey(now);
  const data = readAll(profile);
  const bucket = { ...emptyBucket(date), ...((data.days && data.days[date]) || {}) };
  return summarizeBucket(bucket);
}

module.exports = {
  recordApprovalDecision,
  getTodayApprovalStats,
  statsPath,
  todayKey
};
