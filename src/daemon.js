// 常驻守护：每个连接（profile）一个游标长轮询循环，跑在同一进程内
'use strict';

const { WepivotApi } = require('./api');
const { loadState, saveState, rememberEvent, acquireLock, releaseLock } = require('./state');
const { syncOnce } = require('./sync');
const { dispatchDemand } = require('./tasks');
const { ensureRules } = require('./rules');
const { analyzeDemand, killAgentProcesses } = require('./auto');
const { implementDemand } = require('./implement');
const { sendAlert } = require('./alerts');

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logger(name) {
  return (msg) => process.stdout.write(`[${stamp()}] [${name}] ${msg}\n`);
}

/**
 * 启动自愈：上次进程中断留下的「运行中」记录，平台侧锁往往还没过期，
 * 会一直卡住不再重试。这里主动释放认领并标记中断，交给调度重新排队。
 */
async function recoverStaleRuns(api, cfg, state, log) {
  const stale = [];
  for (const [id, entry] of Object.entries(state.queue || {})) {
    if (!entry) continue;
    if (entry.impl && entry.impl.status === 'running') stale.push({ id, kind: 'impl' });
    else if (entry.auto && entry.auto.status === 'running') stale.push({ id, kind: 'auto' });
  }
  if (!stale.length) return;

  for (const item of stale) {
    try {
      const demand = await api.getDemand(item.id);
      const entry = state.queue[String(item.id)] || {};
      const stage = String((demand && demand.ai_stage) || '');
      if (['analyzing', 'implementing'].includes(stage)) {
        await api.release(item.id, '守护进程重启，释放上次中断的运行');
        log(`#${item.id} 上次${item.kind === 'impl' ? '实施' : '分析'}中断（阶段 ${stage}），已释放认领`);
      }
      if (item.kind === 'impl') {
        entry.impl = { ...(entry.impl || {}), status: 'failed', reason: 'interrupted' };
      } else {
        entry.auto = { ...(entry.auto || {}), status: 'failed', reason: 'interrupted' };
      }
    } catch (err) {
      log(`#${item.id} 中断恢复失败：${err.message}`);
    }
  }
  saveState(cfg.name, state);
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

  // 上次异常退出（重启/崩溃）可能留下「运行中」记录与未过期锁，先自愈
  await recoverStaleRuns(api, cfg, state, log);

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

  // ---- Agent 调度：分析与实施共用一条串行链 ----
  // 两者都会调用本地 Agent CLI，并发会争抢同一工作目录并出现空输出，必须串行
  const autoPending = new Set();
  const implPending = new Set();
  let agentChain = Promise.resolve();

  const scheduleAuto = (demandId, cardFile) => {
    if (!cfg.auto_analysis || !cfg.auto_analysis.enabled) return;
    const key = String(demandId);
    if (autoPending.has(key)) return;
    const entry = state.queue[key];
    if (entry && entry.auto && ['submitted', 'skipped', 'gave_up'].includes(entry.auto.status)) return;
    autoPending.add(key);
    agentChain = agentChain.then(async () => {
      try {
        const demand = await api.getDemand(demandId);
        if (!demand) return;
        if (!['pending_analysis', 'rejected'].includes(String(demand.ai_stage))) return;
        const out = await analyzeDemand(api, cfg, state, demand, {
          cardFile: cardFile || (entry && entry.card),
          log
        });
        if (out && out.ok) {
          log(`#${demandId} 自动分析完成`);
          sendAlert(cfg, {
            level: 'info',
            title: `#${demandId} 分析完成，待批准`,
            message: `${demand.code || ''} ${demand.title || ''}`.trim(),
            demand_id: Number(demandId),
            key: `analysis_done:${demandId}`
          });
        } else if (out && out.reason) {
          const autoState = state.queue[key] && state.queue[key].auto;
          if (autoState && autoState.status === 'gave_up') {
            log(`#${demandId} 自动分析已放弃：${out.reason}`);
            sendAlert(cfg, {
              level: 'warning',
              title: `#${demandId} 自动分析失败，需人工处理`,
              message: `${out.reason}${autoState.log ? `（日志 ${autoState.log}）` : ''}`,
              demand_id: Number(demandId),
              key: `analysis_gaveup:${demandId}`
            });
          }
        }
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
      // 人工退回（rejected）后允许用新意见重新分析，但放弃过的（gave_up）不再自动重试
      if (entry.ai_stage === 'rejected' && entry.auto && entry.auto.status === 'submitted') {
        entry.auto = undefined;
      }
      scheduleAuto(id, entry.card);
    }
  };

  // ---- 自动实施调度：与自动分析共用串行链（共享同一工作目录，不能并发）----
  const scheduleImplement = (demandId, cardFile) => {
    if (!cfg.auto_implementation || !cfg.auto_implementation.enabled) return;
    const key = String(demandId);
    if (implPending.has(key)) return;
    const entry = state.queue[key];
    if (entry && entry.impl && ['completed', 'skipped', 'gave_up'].includes(entry.impl.status)) return;
    implPending.add(key);
    agentChain = agentChain.then(async () => {
      try {
        const demand = await api.getDemand(demandId);
        if (!demand) return;
        const stage = String(demand.ai_stage);
        // 已批准，或认领锁已过期的实施中（上次运行中断/上游失败）才重试
        if (stage !== 'approved' && !(stage === 'implementing' && demand.ai_lock_expired)) return;
        const out = await implementDemand(api, cfg, state, demand, {
          cardFile: cardFile || (entry && entry.card),
          log
        });
        if (out && out.ok) {
          log(`#${demandId} 自动实施完成`);
          sendAlert(cfg, {
            level: 'info',
            title: `#${demandId} 实施完成，待测试验证`,
            message: `${demand.code || ''} ${demand.title || ''}`.trim(),
            demand_id: Number(demandId),
            key: `impl_done:${demandId}`
          });
        } else if (out && out.reason) {
          const implState = state.queue[key] && state.queue[key].impl;
          const gaveUp = implState && implState.status === 'gave_up';
          const detail = out.problems && out.problems.length ? out.problems.join('；') : out.reason;
          log(`#${demandId} 自动实施未完成：${detail}`);
          sendAlert(cfg, {
            level: gaveUp ? 'error' : 'warning',
            title: gaveUp
              ? `#${demandId} 自动实施多次失败，已放弃`
              : `#${demandId} 实施失败，稍后重试`,
            message: String(detail).slice(0, 180),
            demand_id: Number(demandId),
            key: `impl_fail:${demandId}:${(implState && implState.attempts) || 0}`
          });
        }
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

  let pollFailures = 0;
  let lastSilenceAlertAt = 0;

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
      pollFailures = 0;

      // 诚实反馈：长时间没有任何平台事件时主动提醒一次，避免任务看起来「消失」
      const lastSeen = Date.parse(state.last_event_at || '') || 0;
      const silentMs = lastSeen ? Date.now() - lastSeen : 0;
      if (silentMs > 90 * 60 * 1000 && Date.now() - lastSilenceAlertAt > 90 * 60 * 1000) {
        lastSilenceAlertAt = Date.now();
        sendAlert(cfg, {
          level: 'info',
          title: '已 90 分钟没有新任务',
          message: '守护进程仍在正常轮询，期间无平台事件',
          key: 'silence'
        });
      }

      if (!events.length) await sleep(cfg.poll.idle_backoff_ms);
    } catch (err) {
      state.stats = state.stats || {};
      state.stats.errors = (state.stats.errors || 0) + 1;
      state.heartbeat_at = new Date().toISOString();
      saveState(cfg.name, state);

      const status = err.status || 0;
      pollFailures += 1;
      if (status === 401 || status === 403) {
        log(`鉴权失败（${status}）：请检查 Token 是否有效 / 是否过期`);
        sendAlert(cfg, {
          level: 'error',
          title: 'WePivot 鉴权失败',
          message: `Token 返回 ${status}，请检查是否过期或被吊销`,
          key: 'auth'
        });
      } else if (status === 409) {
        log(`409 冲突：${err.message}（跳过本次）`);
      } else {
        log(`轮询异常：${err.message}（${Math.round(backoff / 1000)}s 后重试）`);
        if (pollFailures >= 3) {
          sendAlert(cfg, {
            level: 'warning',
            title: `WePivot 轮询连续失败 ${pollFailures} 次`,
            message: `最近错误：${err.message}`,
            key: 'poll_fail'
          });
        }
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
    const killed = killAgentProcesses();
    process.stdout.write(
      `[${stamp()}] 收到 ${signal}，准备退出${killed ? `（已终止 ${killed} 个运行中的 Agent 进程）` : ''}\n`
    );
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  await Promise.all(cfgs.map((cfg) => runOne(cfg, ctx)));
  return 0;
}

module.exports = { runDaemons, runOne };
