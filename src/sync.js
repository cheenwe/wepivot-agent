// 全量扫描：待分析 / 打回 / 已批准 需求批量分发（事件漏收时的兜底）
'use strict';

const { dispatchDemand } = require('./tasks');
const { AI_STAGE_LABELS } = require('./tasks');

const STAGE_GROUPS = [
  { key: 'analysis', stage: 'pending_analysis,rejected' },
  { key: 'implementation', stage: 'approved' }
];

const PIPELINE_SYNC_STAGES = ['qa_verify', 'review', 'merge_deploy', 'distill'];

/**
 * 刷新本地队列里的状态字段，避免插件显示的阶段落后于平台任务列表。
 * 只更新状态，不重新分发卡片。
 */
async function refreshQueueStatus(api, cfg, state, { log = () => {}, limit = 30 } = {}) {
  // 未完成的优先刷新；已完成/已移除的排在后面顺带校验是否已进回收站
  const entries = Object.values(state.queue || {})
    .filter((entry) => entry && entry.id !== undefined && entry.id !== null)
    .sort((a, b) => {
      const aDone = a.ai_stage === 'completed' ? 1 : 0;
      const bDone = b.ai_stage === 'completed' ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      return String(a.updated_at || '').localeCompare(String(b.updated_at || ''));
    })
    .slice(0, limit);

  let removed = 0;
  for (const entry of entries) {
    const id = String(entry.id);
    try {
      const demand = await api.getDemand(entry.id);
      // 平台已删除/移入回收站的需求不在 active 范围，取不到就清出本地队列，避免一直挂在待分析
      if (!demand || !demand.ai_stage) {
        delete state.queue[id];
        removed += 1;
        log(`#${id} 已不在平台（可能被移入回收站），已从本地队列移除`);
        continue;
      }
      entry.ai_stage = demand.ai_stage;
      entry.ai_stage_label =
        demand.ai_stage_label || AI_STAGE_LABELS[demand.ai_stage] || demand.ai_stage || '';
      entry.pipeline_stage = demand.pipeline_stage || entry.pipeline_stage || '';
      entry.pipeline_mode = demand.pipeline_mode || entry.pipeline_mode || 'full';
      entry.status = demand.status;
      entry.status_label = demand.status_label || '';
      entry.updated_at = demand.updated_at;
    } catch (err) {
      if (err.status === 404) {
        delete state.queue[id];
        removed += 1;
        log(`#${id} 已不在平台（可能被移入回收站），已从本地队列移除`);
      }
      /* 其它错误（网络等）保留本地状态，下轮再试 */
    }
  }
  return { refreshed: entries.length - removed, removed };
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

  // 多角色流水线阶段兜底扫描（Daemon 重启或 SSE 漏帧时自动接手 qa_verify / review / merge_deploy / distill）
  for (const pStage of PIPELINE_SYNC_STAGES) {
    let list = [];
    try {
      list = await api.listDemands({ pipeline_stage: pStage });
    } catch (_err) {
      continue;
    }
    for (const item of list) {
      if (!item || !item.id) continue;
      const key = String(item.id);
      const prev = state.queue[key] || {};
      state.queue[key] = {
        ...prev,
        id: item.id,
        code: item.code || prev.code || '',
        title: item.title || prev.title || '',
        ai_stage: item.ai_stage || prev.ai_stage || '',
        pipeline_stage: item.pipeline_stage || pStage,
        pipeline_mode: item.pipeline_mode || prev.pipeline_mode || 'full',
        status: item.status || prev.status || '',
        updated_at: item.updated_at || prev.updated_at || '',
        acked: false
      };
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
