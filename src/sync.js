// 全量扫描：待分析 / 打回 / 已批准 需求批量分发（事件漏收时的兜底）
'use strict';

const { dispatchDemand } = require('./tasks');

const STAGE_GROUPS = [
  { key: 'analysis', stage: 'pending_analysis,rejected' },
  { key: 'implementation', stage: 'approved' }
];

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
  return result;
}

module.exports = { STAGE_GROUPS, syncOnce };
