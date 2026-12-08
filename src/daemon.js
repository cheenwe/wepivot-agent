// 常驻守护：每个连接（profile）一个游标长轮询循环，跑在同一进程内
'use strict';

const { WepivotApi } = require('./api');
const { loadState, saveState, rememberEvent, acquireLock, releaseLock } = require('./state');
const { syncOnce } = require('./sync');
const { dispatchDemand } = require('./tasks');
const { ensureRules } = require('./rules');
const { analyzeDemand } = require('./auto');
const { implementDemand } = require('./implement');

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logger(name) {
  return (msg) => process.stdout.write(`[${stamp()}] [${name}] ${msg}\n`);
}

async function runOne(cfg, ctx) {
  const log = logger(cfg.name);
  const api = new WepivotApi(cfg);
  const state = loadState(cfg.name);

  const lock = acquireLock(cfg.name);
  if (!lock.ok) {
    log(`已有 daemon 在运行（pid=${lock.pid}），跳过该连接`);
    return;
  }

  log(`启动：${cfg.domain} → 收件箱 ${cfg.inbox_dir}`);

  // 连接后第一步：拉取平台 Agent 规则（失败不阻塞监控，但会持续重试）
  let lastRulesAt = 0;
  try {
    const rules = await ensureRules(cfg, api);
    lastRulesAt = Date.now();
    log(
      `平台规则${rules.refreshed ? '已拉取' : '使用缓存'}：spec ${rules.meta.spec_version || '-'}，${(rules.instructions || '').length} 字符 → ${rules.dir}`
    );
  } catch (err) {
    log(`拉取平台规则失败（稍后重试）：${err.message}`);
  }

  if (!state.cursor) {
    try {
      const res = await api.events('latest', 0);
      state.cursor = (res && (res.next_cursor ?? res.cursor)) || 0;
      saveState(cfg.name, state);
      log(`初始化游标 next_cursor=${state.cursor}`);
    } catch (err) {
      log(`初始化游标失败（稍后重试）：${err.message}`);
    }
  }

  let lastSyncAt = 0;
  let backoff = cfg.poll.idle_backoff_ms;

  // ---- 自动分析调度：同一连接串行执行，避免并发抢占 ----
  const autoPending = new Set();
  let autoChain = Promise.resolve();

  const scheduleAuto = (demandId, cardFile) => {
    if (!cfg.auto_analysis || !cfg.auto_analysis.enabled) return;
    const key = String(demandId);
    if (autoPending.has(key)) return;
    const entry = state.queue[key];
    if (entry && entry.auto && ['submitted', 'skipped', 'gave_up'].includes(entry.auto.status)) return;
    autoPending.add(key);
    autoChain = autoChain.then(async () => {
      try {
        const demand = await api.getDemand(demandId);
        if (!demand) return;
        if (!['pending_analysis', 'rejected'].includes(String(demand.ai_stage))) return;
        const out = await analyzeDemand(api, cfg, state, demand, {
          cardFile: cardFile || (entry && entry.card),
          log
        });
        if (out && out.ok) log(`#${demandId} 自动分析完成`);
        saveState(cfg.name, state);
      } catch (err) {
        log(`自动分析异常：#${demandId} ${err.message}`);
      } finally {
        autoPending.delete(key);
      }
    });
  };

  const scheduleQueuedAnalysis = () => {
    if (!cfg.auto_analysis || !cfg.auto_analysis.enabled) return;
    for (const [id, entry] of Object.entries(state.queue || {})) {
      if (entry.stage !== 'analysis' || entry.acked) continue;
      scheduleAuto(id, entry.card);
    }
  };

  // ---- 自动实施调度：同一连接串行执行（共享同一工作目录，不能并发）----
  const implPending = new Set();
  let implChain = Promise.resolve();

  const scheduleImplement = (demandId, cardFile) => {
    if (!cfg.auto_implementation || !cfg.auto_implementation.enabled) return;
    const key = String(demandId);
    if (implPending.has(key)) return;
    const entry = state.queue[key];
    if (entry && entry.impl && ['completed', 'skipped', 'gave_up'].includes(entry.impl.status)) return;
    implPending.add(key);
    implChain = implChain.then(async () => {
      try {
        const demand = await api.getDemand(demandId);
        if (!demand) return;
        if (String(demand.ai_stage) !== 'approved') return;
        const out = await implementDemand(api, cfg, state, demand, {
          cardFile: cardFile || (entry && entry.card),
          log
        });
        if (out && out.ok) log(`#${demandId} 自动实施完成`);
        saveState(cfg.name, state);
      } catch (err) {
        log(`自动实施异常：#${demandId} ${err.message}`);
      } finally {
        implPending.delete(key);
      }
    });
  };

  const scheduleQueuedImplementation = () => {
    if (!cfg.auto_implementation || !cfg.auto_implementation.enabled) return;
    for (const [id, entry] of Object.entries(state.queue || {})) {
      if (entry.stage !== 'implementation') continue;
      scheduleImplement(id, entry.card);
    }
  };

  while (!ctx.stopping) {
    try {
      // 平台规则每 6 小时自动刷新一次，保证后续实施始终按最新规则
      if (!lastRulesAt || Date.now() - lastRulesAt > 6 * 60 * 60 * 1000) {
        try {
          const rules = await ensureRules(cfg, api, { force: true });
          lastRulesAt = Date.now();
          log(`平台规则已更新：spec ${rules.meta.spec_version || '-'}，${(rules.instructions || '').length} 字符`);
        } catch (err) {
          log(`平台规则刷新失败（沿用缓存）：${err.message}`);
        }
      }

      if (Date.now() - lastSyncAt >= cfg.sync_interval_ms) {
        const out = await syncOnce(api, cfg, state, { log });
        lastSyncAt = Date.now();
        saveState(cfg.name, state);
        log(`[sync] 分发 ${out.dispatched}，跳过 ${out.skipped}，失败 ${out.failed}；游标 ${state.cursor}`);
        scheduleQueuedAnalysis();
        scheduleQueuedImplementation();
      }

      // 长轮询会挂起 20 秒，先落心跳，status 里能立刻看到存活
      state.heartbeat_at = new Date().toISOString();
      saveState(cfg.name, state);

      const res = await api.events(state.cursor || 'latest', cfg.poll.wait_seconds);      const events = Array.isArray(res && res.events) ? res.events : [];
      const nextCursor = res && (res.next_cursor ?? res.cursor);

      if (nextCursor !== undefined && nextCursor !== null) state.cursor = nextCursor;
      state.last_event_at = events.length ? new Date().toISOString() : state.last_event_at;
      state.heartbeat_at = new Date().toISOString();
      state.stats = state.stats || {};
      state.stats.events = (state.stats.events || 0) + events.length;

      if (events.length) {
        log(`收到 ${events.length} 条变更（next_cursor=${state.cursor}）`);
        const demandIds = [];
        for (const ev of events) {
          if (!rememberEvent(state, ev.id ?? ev.event_id)) continue;
          const demandId = (ev.demand && ev.demand.id) ?? ev.demand_id;
          if (demandId && !demandIds.includes(demandId)) demandIds.push(demandId);
        }

        for (const demandId of demandIds) {
          try {
            const out = await dispatchDemand(api, cfg, state, demandId, { source: 'event' });
            if (!out.skipped) {
              log(`[event] 分发 #${demandId}（${out.stage}）→ ${out.file}`);
              if (out.stage === 'analysis') scheduleAuto(demandId, out.file);
              if (out.stage === 'implementation') scheduleImplement(demandId, out.file);
            }
          } catch (err) {
            log(`[event] 分发 #${demandId} 失败：${err.message}`);
          }
        }
      }

      saveState(cfg.name, state);
      backoff = cfg.poll.idle_backoff_ms;
      if (!events.length) await sleep(cfg.poll.idle_backoff_ms);
    } catch (err) {
      state.stats = state.stats || {};
      state.stats.errors = (state.stats.errors || 0) + 1;
      state.heartbeat_at = new Date().toISOString();
      saveState(cfg.name, state);

      const status = err.status || 0;
      if (status === 401 || status === 403) {
        log(`鉴权失败（${status}）：请检查 Token 是否有效 / 是否过期`);
      } else if (status === 409) {
        log(`409 冲突：${err.message}（跳过本次）`);
      } else {
        log(`轮询异常：${err.message}（${Math.round(backoff / 1000)}s 后重试）`);
      }
      await sleep(backoff);
      backoff = Math.min(Math.round(backoff * 1.6), cfg.poll.max_backoff_ms);
    }
  }

  saveState(cfg.name, state);
  releaseLock(cfg.name);
  log('已退出');
}

async function runDaemons(cfgs) {
  const ctx = { stopping: false };
  const onSignal = (signal) => {
    if (ctx.stopping) return;
    ctx.stopping = true;
    process.stdout.write(`[${stamp()}] 收到 ${signal}，准备退出\n`);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  await Promise.all(cfgs.map((cfg) => runOne(cfg, ctx)));
  return 0;
}

module.exports = { runDaemons, runOne };
