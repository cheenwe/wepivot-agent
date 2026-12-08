// 全量扫描：待分析 / 打回 / 已批准 需求批量分发（事件漏收时的兜底）
'use strict';

const { dispatchDemand } = require('./tasks');
const { AI_STAGE_LABELS } = require('./tasks');

const STAGE_GROUPS = [
  { key: 'analysis', stage: 'pending_analysis,rejected' },
  { key: 'implementation', stage: 'approved' }
];

/**
 * 刷新本地队列里的状态字段，避免插件显示的阶段落后于平台任务列表。
 * 只更新状态，不重新分发卡片。
 */
async function refreshQueueStatus(api, cfg, state, { log = () => {}, limit = 30 } = {}) {
  const entries = Object.values(state.queue || {})
    .filter((entry) => entry && entry.ai_stage !== 'completed')
    .sort((a, b) => String(a.updated_at || '').localeCompare(String(b.updated_at || '')))
    .slice(-limit);

  for (const entry of entries) {
    try {
      const demand = await api.getDemand(entry.id);
      if (!demand) continue;
      entry.ai_stage = demand.ai_stage;
      entry.ai_stage_label =
        demand.ai_stage_label || AI_STAGE_LABELS[demand.ai_stage] || demand.ai_stage || '';
      entry.status = demand.status;
      entry.status_label = demand.status_label || '';
      entry.updated_at = demand.updated_at;
    } catch (_err) {
      /* 单条刷新失败不影响整体 */
    }
  }
  return entries.length;
}

async function syncOnce(api, cfg, state, { log = () => {}, force = false } = {}) {
  const result = { dispatched: 0, skipped: 0, failed: 0, items: [] };

  for (const group of STAGE_GROUPS) {
    let list = [];
    try {
      list = await api.listDemands(group.stage);
    } catch (err) {
      result.failed += 1;
      log(`[sync] 拉取 ${group.key} 列表失败：${err.message}`);
      continue;
    }

    for (const item of list) {
      try {
        const out = await dispatchDemand(api, cfg, state, item.id, {
          force,
          source: `sync:${group.key}`
        });
        if (out.skipped) {
          result.skipped += 1;
        } else {
          result.dispatched += 1;
          result.items.push({ id: item.id, code: item.code, stage: out.stage, file: out.file });
          log(`[sync] 已分发 #${item.id} ${item.code || ''} → ${out.file}`);
        }
      } catch (err) {
        result.failed += 1;
        log(`[sync] 分发 #${item.id} 失败：${err.message}`);
      }
    }
  }

  state.last_sync_at = new Date().toISOString();
  try {
    await refreshQueueStatus(api, cfg, state, { log });
  } catch (_err) {
    /* 状态刷新失败不影响分发结果 */
  }
  return result;
}

module.exports = { STAGE_GROUPS, syncOnce, refreshQueueStatus };
