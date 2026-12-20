// 发版回写：守护进程轮询本机发版记录，给对应任务补「已发版」标签
// - 发版脚本追加一行 JSON 到 ~/.wepivot/releases.jsonl：
//   {"demand_id":37,"tags":["已发版"],"version":"v1.0.4","project":"open-computing-power"}
// - 平台尚未提供任务标签接口时（404/405），记录排队等待，不重复刷日志
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveState } = require('./state');

const DEFAULT_TAGS = ['已发版'];

function ledgerPath() {
  const homeDir = process.env.WEPIVOT_HOME || path.join(os.homedir(), '.wepivot');
  return process.env.WEPIVOT_RELEASE_LEDGER || path.join(homeDir, 'releases.jsonl');
}

function readNewLines(offset) {
  const file = ledgerPath();
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (_err) {
    return { lines: [], offset };
  }
  // 文件被截断或轮转时从头再读
  const start = stat.size < offset ? 0 : offset;
  if (stat.size === start) return { lines: [], offset: start };
  const length = stat.size - start;
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  return { lines: buffer.toString('utf8').split('\n').filter((line) => line.trim()), offset: stat.size };
}

function parseEntry(line) {
  try {
    const entry = JSON.parse(line);
    const id = Number(entry.demand_id ?? entry.id);
    if (!Number.isFinite(id) || id <= 0) return null;
    const tags = Array.isArray(entry.tags) && entry.tags.length ? entry.tags.map(String) : DEFAULT_TAGS;
    return {
      demand_id: id,
      tags,
      version: entry.version ? String(entry.version) : '',
      project: entry.project ? String(entry.project) : ''
    };
  } catch (_err) {
    return null;
  }
}

function belongsToProfile(entry, cfg) {
  if (!entry.project) return true;
  const wanted = entry.project.toLowerCase();
  return [cfg.name, cfg.label, cfg.project_uuid]
    .filter(Boolean)
    .some((item) => String(item).toLowerCase() === wanted);
}

/**
 * 把新增的发版记录推送给平台；失败（含接口未上线）保留在 pending 里下次重试。
 */
async function flushReleased(api, cfg, state, log) {
  if (!state.releases || typeof state.releases !== 'object') {
    state.releases = { offset: 0, tagged: {}, pending: [], warned: {} };
  }
  const tracked = state.releases;
  tracked.tagged = tracked.tagged || {};
  tracked.pending = tracked.pending || [];
  tracked.warned = tracked.warned || {};

  const { lines, offset } = readNewLines(Number(tracked.offset) || 0);
  tracked.offset = offset;

  for (const line of lines) {
    const entry = parseEntry(line);
    if (!entry) continue;
    if (!belongsToProfile(entry, cfg)) continue;
    const done = tracked.tagged[entry.demand_id] || [];
    if (entry.tags.every((tag) => done.includes(tag))) continue;
    if (tracked.pending.some((item) => item.demand_id === entry.demand_id)) continue;
    tracked.pending.push(entry);
  }

  if (!tracked.pending.length) {
    saveState(cfg.name, state);
    return;
  }

  const remain = [];
  for (const entry of tracked.pending) {
    try {
      await api.addDemandTags(entry.demand_id, entry.tags);
      tracked.tagged[entry.demand_id] = [...new Set([...(tracked.tagged[entry.demand_id] || []), ...entry.tags])];
      delete tracked.warned[entry.demand_id];
      log(`#${entry.demand_id} 已标记${entry.tags.join('、')}${entry.version ? `（${entry.version}）` : ''}`);
    } catch (err) {
      remain.push(entry);
      if (err.status === 404 || err.status === 405) {
        if (!tracked.warned[entry.demand_id]) {
          tracked.warned[entry.demand_id] = true;
          log(`#${entry.demand_id} 平台暂未提供任务标签接口（HTTP ${err.status}），已排队等待`);
        }
      } else {
        log(`#${entry.demand_id} 标记失败：${err.message}，稍后重试`);
      }
    }
  }
  tracked.pending = remain;
  saveState(cfg.name, state);
}

module.exports = { flushReleased, ledgerPath };
