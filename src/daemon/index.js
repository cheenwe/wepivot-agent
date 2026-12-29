// 常驻守护进程（单连接多路复用 SSE + 全局并发 Semaphore + 自动降级长轮询）
// - 同源同 Token 的多项目 Profile 复用 1 条 SSE 连接（GET /api/open/agent/stream?projects=...）
// - 全局并发 Semaphore 限制本机同时运行的 Agent CLI 数（默认 3），配合 git worktree 解除同项目串行限制
// - 收到 event: run_retry 时立即以 override_model 重新拉起对应任务
// - 若服务端不支持 SSE 或防火墙拦截，自动降级回 /events?wait_seconds=20 长轮询
'use strict';

const fs = require('fs');
const path = require('path');
const { WepivotApi } = require('../api');
const { SseClient } = require('../api/sse_client');
const { HOME_DIR, loadGlobalConfig, resolveRoleConfig, listProfiles, loadConfig, snapshotLocalConfig, applyRemoteRuntimeConfig } = require('../config/loader');
const { loadState, saveState, rememberEvent, acquireLock, releaseLock } = require('../state');
const { syncOnce } = require('../sync');
const { dispatchDemand, isDemandClosedForAi, AI_STAGE_LABELS } = require('../tasks');
const { ensureRules } = require('../rules');
const { analyzeDemand, killAgentProcesses } = require('../auto');
const { implementDemand } = require('../runner/implementer');
const { runRoleStage } = require('../runner/stage_runner');
const { cancelRunProcess, clearQuotaPause, getActiveQuotaPauses, onQuotaPauseChange } = require('../runner/executor');
const { detectInstalledClis } = require('../runner/model_router');
const { pruneOrphanWorktrees } = require('../runner/worktree');
const { sendAlert } = require('../alerts');
const { FairConcurrencyGate, getNodeId, generateRunId, ensureRuntimeDirs } = require('./scheduler');
const { checkBudget } = require('../finops/tracker');
const { flushReleased } = require('../release');
const { describeAgent, toReportFields } = require('../runner/agent_identity');
const { runApprovalReview } = require('../approval/review');
const { recordApprovalDecision } = require('../approval/stats');

function stamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logger(name) {
  return (msg) => process.stdout.write(`[${stamp()}] [${name}] ${msg}\n`);
}

const DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024;

/** 守护进程日志原地轮转（launchd O_APPEND 下 copy+truncate 不丢句柄） */
function rotateDaemonLogIfNeeded(logPath = path.join(HOME_DIR, 'logs', 'daemon.log')) {
  try {
    if (!fs.existsSync(logPath)) return false;
    const stat = fs.statSync(logPath);
    if (stat.size < DAEMON_LOG_MAX_BYTES) return false;
    const backup = `${logPath}.1`;
    fs.copyFileSync(logPath, backup);
    fs.truncateSync(logPath, 0);
    return true;
  } catch (_err) {
    return false;
  }
}

/** 启动自愈：释放上次进程崩溃/重启残留的运行中记录、僵尸 AgentRun 与平台锁 */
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
      const runRecord = entry[item.kind] || {};
      const stage = String((demand && demand.ai_stage) || '');
      if (['analyzing', 'implementing'].includes(stage)) {
        await api.release(item.id, '守护进程重启，释放上次中断的运行');
        log(`#${item.id} 上次${item.kind === 'impl' ? '实施' : '分析'}中断（阶段 ${stage}），已释放认领`);
      }
      if (runRecord.run_id) {
        try {
          await api.reportRun({
            run_id: runRecord.run_id,
            project_uuid: cfg.project_uuid || (demand && demand.project_uuid) || '',
            demand_id: Number(item.id),
            node_id: getNodeId(),
            stage: item.kind === 'impl' ? 'implementation' : 'analysis',
            status: 'cancelled',
            failure_category: 'CANCELLED',
            error_snippet: '守护进程重启，上次中断运行已自动收敛关闭',
            finished_at: new Date().toISOString()
          });
          log(`#${item.id} 已收敛中断的运行记录 ${runRecord.run_id} → cancelled`);
        } catch (reportErr) {
          log(`#${item.id} 收敛中断运行记录 ${runRecord.run_id} 失败：${reportErr.message}`);
        }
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

function entryStage(entry) {
  if (!entry) return null;
  if (entry.stage) return entry.stage;
  const stage = String(entry.ai_stage || '');
  if (['pending_analysis', 'rejected', 'analyzing'].includes(stage)) return 'analysis';
  if (['approved', 'implementing'].includes(stage)) return 'implementation';
  return null;
}

/** 构建单个 Profile 的执行上下文（共享全局公平并发闸门） */
function createProfileWorker(cfg, gate) {
  const log = logger(cfg.name);
  const api = new WepivotApi(cfg);
  ensureRuntimeDirs(cfg.name);
  snapshotLocalConfig(cfg);
  const state = loadState(cfg.name);
  const projectLimit = Number(cfg.max_concurrent_per_project) || 0;
  const runGated = (fn) => gate.run(cfg.name, projectLimit, fn);
  const autoPending = new Set();
  const implPending = new Set();
  const approvalPending = new Set();
  const roleStagePending = new Set();
  const roleStageCooldown = new Map();
  const roleStageDone = new Map();
  const roleStageFailures = new Map();
  const roleSkipLogged = new Set();
  const ROLE_STAGE_COOLDOWN_MS = 60 * 1000;
  const MERGE_DEPLOY_IDEMPOTENCY_MS = 5 * 60 * 1000;
  const DISTILL_MAX_ATTEMPTS = 2;
  const DISTILL_BACKOFF_MS = [10 * 60 * 1000, 30 * 60 * 1000];
  const EMPTY_DIFF_COOLDOWN_MS = 15 * 60 * 1000;
  const syncErrorState = { count: 0, lastLoggedAt: 0 };
  const budgetReportedToday = new Set();
  let lastRemoteRuntimeData = null;

  const isDeterministicReleaseAllowed = (roleCfg) =>
    Boolean(
      roleCfg &&
        roleCfg.enabled !== false &&
        roleCfg.deterministic !== false &&
        !(cfg.remote_ai_policy && cfg.remote_ai_policy.deterministic_release === false)
    );

  const summarizeEffectiveRoles = (targetCfg) => {
    const out = {};
    const roles = ['analyst', 'coder', 'qa', 'reviewer', 'releaser', 'approver'];
    for (const r of roles) {
      const rc = resolveRoleConfig(targetCfg, r) || {};
      const meta = describeAgent(rc.command || '');
      const agentKey = meta && meta.agent ? meta.agent : 'unknown';
      const entry = {
        cli: rc.cli || (agentKey !== 'unknown' ? agentKey : ''),
        agent: agentKey,
        model: rc.model || '',
        enabled: rc.enabled !== false
      };
      if (r === 'releaser') {
        entry.deterministic =
          rc.deterministic !== false &&
          !(targetCfg.remote_ai_policy && targetCfg.remote_ai_policy.deterministic_release === false);
        entry.auto_confirm = Boolean(rc.auto_confirm);
      } else if (r === 'approver') {
        entry.dry_run = Boolean(rc.dry_run);
      }
      out[r] = entry;
    }
    return out;
  };

  let quotaAckTimer = null;
  const sendRuntimeAck = (version = '') => {
    void api
      .ackRuntimeConfig({
        node_id: getNodeId(),
        project_uuid: cfg.project_uuid || '',
        config_version: version || cfg._remote_config_version || '',
        installed_clis: detectInstalledClis(),
        quota_pauses: getActiveQuotaPauses(),
        effective_roles: summarizeEffectiveRoles(cfg)
      })
      .catch(() => {});
  };
  onQuotaPauseChange(() => {
    if (quotaAckTimer) return;
    quotaAckTimer = setTimeout(() => {
      quotaAckTimer = null;
      sendRuntimeAck();
    }, 300);
    if (typeof quotaAckTimer.unref === 'function') quotaAckTimer.unref();
  });

  const syncRemoteConfig = async (reason = 'sync') => {
    try {
      const data = await api.getRuntimeConfig(cfg.project_uuid || '', getNodeId());
      if (!data || typeof data !== 'object') return { ok: false, skipped: true };
      lastRemoteRuntimeData = data;
      const res = applyRemoteRuntimeConfig(cfg, data);
      if (res.changedRoles.length > 0) {
        clearQuotaPause();
        roleStageCooldown.clear();
        roleStageFailures.clear();
        let clearedQueueRetries = 0;
        for (const entry of Object.values(state.queue || {})) {
          if (!entry) continue;
          if (entry.auto && entry.auto.status !== 'gave_up' && entry.auto.next_retry_at) {
            entry.auto.next_retry_at = null;
            clearedQueueRetries += 1;
          }
          if (entry.impl && entry.impl.status !== 'gave_up' && entry.impl.next_retry_at) {
            entry.impl.next_retry_at = null;
            clearedQueueRetries += 1;
          }
        }
        if (clearedQueueRetries > 0) saveState(cfg.name, state);
        log(
          `[config] 已热更新岗位路由（来源=${reason}，版本=${res.version || '-'}，变更岗位=${res.changedRoles.join(',')}），已重置额度冷却与任务退避${
            clearedQueueRetries > 0 ? `（唤醒 ${clearedQueueRetries} 条等待重试任务）` : ''
          }`
        );
        setImmediate(() => {
          try {
            scheduleQueued();
            runDueRetries();
          } catch (_err) {
            /* ignore */
          }
        });
      } else if (res.changed && reason !== 'sync') {
        log(`[config] 已同步远端运行策略（来源=${reason}，版本=${res.version || '-'}）`);
      }
      sendRuntimeAck(res.version);
      return { ok: true, ...res };
    } catch (err) {
      // 兼容旧版服务端（尚未上线 /runtime_config）或临时网络波动
      if (err && (err.status === 404 || err.status === 405)) return { ok: false, skipped: true };
      if (reason === 'sse') {
        log(`[config] SSE 触发热更新拉取失败：${err.message}`);
      }
      return { ok: false, error: err.message };
    }
  };

  const reapplyCachedRemoteConfig = () => {
    if (!lastRemoteRuntimeData) return { changed: false, changedRoles: [] };
    return applyRemoteRuntimeConfig(cfg, lastRemoteRuntimeData);
  };

  const roleApiFor = (role) => {
    const rcfg = resolveRoleConfig(cfg, role);
    return rcfg && rcfg.token && rcfg.token !== cfg.token ? new WepivotApi({ ...cfg, token: rcfg.token }) : api;
  };
  let lastRulesAt = 0;
  let lastSyncAt = 0;

  const checkBudgetOrTrip = async (demandId, stage) => {
    const budget = checkBudget(cfg.name, cfg);
    if (budget.allowed) return true;

    log(`[BUDGET_EXCEEDED] #${demandId} ${budget.reason}，暂停自动认领`);
    sendAlert(cfg, {
      level: 'warning',
      title: `BUDGET_EXCEEDED：连接「${cfg.name}」已触发每日预算熔断`,
      message: budget.reason,
      demand_id: Number(demandId),
      key: `budget_exceeded:${cfg.name}:${budget.date}`
    });

    const dedupeKey = `${budget.date}:${stage}:${demandId}`;
    if (!budgetReportedToday.has(dedupeKey)) {
      budgetReportedToday.add(dedupeKey);
      const stageCfg = stage === 'implementation' ? cfg.auto_implementation : cfg.auto_analysis;
      try {
        await api.reportRun({
          run_id: generateRunId(),
          project_uuid: cfg.project_uuid || '',
          demand_id: Number(demandId),
          node_id: getNodeId(),
          stage: stage === 'implementation' ? 'implementation' : 'analysis',
          status: 'needs_intervention',
          attempt: 1,
          model:
            (stage === 'implementation'
              ? cfg.auto_implementation && cfg.auto_implementation.model
              : cfg.auto_analysis && cfg.auto_analysis.model) || 'default',
          duration_ms: 0,
          input_tokens: 0,
          output_tokens: 0,
          ...toReportFields(describeAgent((stageCfg && stageCfg.command) || '')),
          failure_category: 'BUDGET_EXCEEDED',
          error_snippet: budget.reason,
          started_at: new Date().toISOString(),
          finished_at: new Date().toISOString()
        });
      } catch (_err) {
        /* 上报失败不影响熔断拦截 */
      }
    }
    return false;
  };

  const scheduleAuto = (demandId, cardFile, { overrideModel = '', force = false } = {}) => {
    if (!force && (!cfg.auto_analysis || !cfg.auto_analysis.enabled)) return;
    const key = String(demandId);
    if (autoPending.has(key)) return;
    const entry = state.queue[key];
    if (!force && entry && entry.auto) {
      if (['submitted', 'skipped', 'gave_up'].includes(entry.auto.status)) return;
      // 瞬态失败（额度/限流/网络）按退避时间等待，未到点不重复拉起 Agent
      const nextAt = entry.auto.next_retry_at ? Date.parse(entry.auto.next_retry_at) : 0;
      if (nextAt && Date.now() < nextAt) return;
    }
    if (force && entry && entry.auto) {
      entry.auto = { ...entry.auto, status: 'retrying' };
    }

    let analysisApproved = false;
    autoPending.add(key);
    runGated(async () => {
        try {
          if (!force && !(await checkBudgetOrTrip(demandId, 'analysis'))) return;
          const demand = await api.getDemand(demandId);
          if (!demand) return;
          // 已完成 / 已打「已实施」标签：不再重复分析
          if (!force && isDemandClosedForAi(demand)) {
            const closedEntry = state.queue[String(demandId)];
            if (closedEntry) {
              closedEntry.acked = true;
              closedEntry.ack_note = '需求已完成或已标记「已实施」，AI 跳过';
              closedEntry.ai_stage = 'completed';
              closedEntry.ai_stage_label = AI_STAGE_LABELS.completed || '已实施';
              saveState(cfg.name, state);
            }
            log(`#${demandId} 已完成或已标记「已实施」，跳过自动分析`);
            return;
          }
          if (!force && !['pending_analysis', 'rejected'].includes(String(demand.ai_stage))) return;
          let resolvedCard = cardFile || (state.queue[key] && state.queue[key].card);
          if (!resolvedCard) {
            const disp = await dispatchDemand(api, cfg, state, demandId, { source: 'retry', force: true });
            resolvedCard = disp.file || (state.queue[key] && state.queue[key].card);
          }
          const out = await analyzeDemand(roleApiFor('analyst'), cfg, state, demand, {
            cardFile: resolvedCard,
            log,
            overrideModel,
            force
          });
          if (out && out.ok) {
            analysisApproved = true;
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
              log(`#${demandId} 自动分析已放弃（${out.failure_category || out.reason}）`);
              sendAlert(cfg, {
                level: 'warning',
                title: `#${demandId} 自动分析失败，需人工干预`,
                message: `${out.failure_category || out.reason}${autoState.log ? `（日志 ${autoState.log}）` : ''}`,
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
      })
      .then(() => {
        if (analysisApproved) scheduleApprovalReview(demandId, cardFile);
      })
      .catch((err) => {
        autoPending.delete(key);
        log(`调度自动分析失败：#${demandId} ${err.message}`);
      });
  };

  const scheduleApprovalReview = (demandId, cardFile) => {
    const roleCfg = resolveRoleConfig(cfg, 'approver');
    if (!roleCfg || !roleCfg.enabled) return false;
    const key = String(demandId);
    if (approvalPending.has(key)) return true;
    const entry = state.queue[key];
    if (entry && entry.approval && ['approved', 'escalated'].includes(entry.approval.status)) {
      return false;
    }
    approvalPending.add(key);
    const dryRun = Boolean(roleCfg.dry_run);
    runGated(async () => {
        try {
          const demand = await api.getDemand(demandId);
          if (!demand) return;
          if (String(demand.ai_stage) !== 'awaiting_approval') return;
          const out = await runApprovalReview({ cfg, api, demand, log, state });
          if (out && out.skipped) {
            if (out.reason !== 'already_handled') {
              log(`#${demandId} AI 审批跳过：${out.reason || 'unknown'}`);
            }
            return;
          }
          saveState(cfg.name, state);
          if (out && out.status === 'approved') {
            log(`#${demandId} AI 预审自动批准通过（低风险），进入自动实施`);
            if (cfg.auto_implementation && cfg.auto_implementation.enabled) {
              scheduleImplement(demandId, cardFile || (state.queue[key] && state.queue[key].card));
            }
          } else if (out && out.status === 'escalated') {
            log(
              `#${demandId} AI 预审转人工（${out.level || '-'}${out.dry_run ? '，dry_run' : ''}）：${(
                out.reasons || []
              ).join('；')}`
            );
          } else if (out && out.status === 'failed') {
            log(`#${demandId} AI 预审未批准（${out.reason || 'failed'}）`);
          }
        } catch (err) {
          log(`AI 审批异常：#${demandId} ${err.message}`);
        } finally {
          approvalPending.delete(key);
        }
      })
      .catch((err) => {
        approvalPending.delete(key);
        log(`调度 AI 审批失败：#${demandId} ${err.message}`);
      });
    if (dryRun) {
      log(`#${demandId} 已加入 AI 预审队列（dry_run=true，仅记录不自动批准）`);
    }
    return true;
  };

  const scheduleImplement = (demandId, cardFile, { overrideModel = '', force = false } = {}) => {
    if (!force && (!cfg.auto_implementation || !cfg.auto_implementation.enabled)) return;
    const key = String(demandId);
    if (implPending.has(key)) return;
    const entry = state.queue[key];
    if (!force && entry && entry.impl) {
      if (['completed', 'skipped', 'gave_up'].includes(entry.impl.status)) return;
      const nextAt = entry.impl.next_retry_at ? Date.parse(entry.impl.next_retry_at) : 0;
      if (nextAt && Date.now() < nextAt) return;
    }
    if (force && entry && entry.impl) {
      entry.impl = { ...entry.impl, status: 'retrying' };
    }

    implPending.add(key);
    runGated(async () => {
        try {
          if (!force && !(await checkBudgetOrTrip(demandId, 'implementation'))) return;
          const demand = await api.getDemand(demandId);
          if (!demand) return;
          // 已完成 / 已打「已实施」标签：不再重复实施
          if (!force && isDemandClosedForAi(demand)) {
            const closedEntry = state.queue[String(demandId)];
            if (closedEntry) {
              closedEntry.acked = true;
              closedEntry.ack_note = '需求已完成或已标记「已实施」，AI 跳过';
              closedEntry.ai_stage = 'completed';
              closedEntry.ai_stage_label = AI_STAGE_LABELS.completed || '已实施';
              saveState(cfg.name, state);
            }
            log(`#${demandId} 已完成或已标记「已实施」，跳过自动实施`);
            return;
          }
          const stage = String(demand.ai_stage);
          if (!force && stage !== 'approved' && !(stage === 'implementing' && demand.ai_lock_expired)) return;
          let resolvedCard = cardFile || (state.queue[key] && state.queue[key].card);
          if (!resolvedCard) {
            const disp = await dispatchDemand(api, cfg, state, demandId, { source: 'retry', force: true });
            resolvedCard = disp.file || (state.queue[key] && state.queue[key].card);
          }
          const out = await implementDemand(roleApiFor('coder'), cfg, state, demand, {
            cardFile: resolvedCard,
            log,
            overrideModel,
            force
          });
          if (out && out.ok) {
            log(`#${demandId} 自动实施完成${out.branch ? `（分支 ${out.branch}）` : ''}`);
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
            log(`#${demandId} 自动实施未完成（${out.failure_category || out.reason}）：${detail}`);
            sendAlert(cfg, {
              level: gaveUp ? 'error' : 'warning',
              title: gaveUp ? `#${demandId} 自动实施失败，需人工干预` : `#${demandId} 实施失败，稍后重试`,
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
      })
      .catch((err) => {
        implPending.delete(key);
        log(`调度自动实施失败：#${demandId} ${err.message}`);
      });
  };

  const scheduleRoleStage = (demandId, { stage, role, mention = null, overrideModel = '', force = false } = {}) => {
    const key = `${demandId}:${role}:${stage}`;
    const roleCfg = resolveRoleConfig(cfg, role);
    const allowDeterministic = stage === 'merge_deploy' && isDeterministicReleaseAllowed(roleCfg);
    if (!allowDeterministic && (!roleCfg || !roleCfg.enabled || !roleCfg.command)) {
      if (!roleSkipLogged.has(key)) {
        roleSkipLogged.add(key);
        log(`#${demandId} [${role}/${stage}] 未启用自动 CLI，已跳过自动调度`);
      }
      return false;
    }
    if (allowDeterministic && roleCfg && roleCfg.enabled === false) {
      return false;
    }
    roleSkipLogged.delete(key);
    if (roleStagePending.has(key)) return true;
    // merge_deploy 幂等保护：刚成功确认发版的需求在冷却窗内不再重复触发
    if (stage === 'merge_deploy') {
      const doneAt = roleStageDone.get(key) || 0;
      if (doneAt && Date.now() - doneAt < MERGE_DEPLOY_IDEMPOTENCY_MS) {
        return true;
      }
    }
    if (!force) {
      const cooldownUntil = roleStageCooldown.get(key) || 0;
      if (Date.now() < cooldownUntil) return true;
    } else {
      roleStageCooldown.delete(key);
    }
    roleStagePending.add(key);
    runGated(async () => {
        try {
          if (!allowDeterministic && !(await checkBudgetOrTrip(demandId, stage))) return;
          const out = await runRoleStage(cfg, demandId, { stage, role, mention, log, overrideModel });
          if (out && out.ok) {
            const entry = state.queue && state.queue[String(demandId)];
            const nextDemand = out.result && out.result.demand;
            if (stage === 'merge_deploy') {
              roleStageDone.set(key, Date.now());
            }
            if (entry) {
              if (nextDemand && nextDemand.pipeline_stage) {
                entry.pipeline_stage = nextDemand.pipeline_stage;
                if (nextDemand.ai_stage) entry.ai_stage = nextDemand.ai_stage;
              } else if (stage === 'merge_deploy') {
                entry.pipeline_stage = 'done';
              } else if (stage === 'distill') {
                entry.pipeline_stage = 'done';
              }
              saveState(cfg.name, state);
            }
            roleStageFailures.delete(key);
            roleStageCooldown.set(key, Date.now() + ROLE_STAGE_COOLDOWN_MS);
            log(`#${demandId} [${role}/${stage}] 多角色阶段执行完成`);
          } else if (out && out.skipped) {
            if (out.status === 429 || out.handedToHuman) {
              const entry = state.queue && state.queue[String(demandId)];
              if (entry) {
                entry.pipeline_stage = 'handed_to_human';
                entry.acked = true;
                entry.ack_note = `平台熔断转人工：${String(out.reason || '').slice(0, 140)}`;
                saveState(cfg.name, state);
              }
              roleStageCooldown.set(key, Date.now() + 30 * 60 * 1000);
              log(`#${demandId} [${role}/${stage}] 已同步本地状态为 handed_to_human，暂停自动认领`);
            } else if (out.reason === 'quota_paused') {
              roleStageCooldown.set(key, Date.now() + 10 * 60 * 1000);
            } else {
              roleStageCooldown.set(key, Date.now() + ROLE_STAGE_COOLDOWN_MS);
            }
          } else if (out) {
            const failCat = String(out.failure_category || '');
            const isConfigOrAuthErr = ['CLI_CONFIG_ERROR', 'AUTH_ERROR', 'QUOTA_EXCEEDED'].includes(failCat);
            const isEmptyDiff = failCat === 'EMPTY_CODE_DIFF';
            const failures = (roleStageFailures.get(key) || 0) + 1;
            roleStageFailures.set(key, failures);

            // distill（交付后知识蒸馏）为非阻塞辅助任务：最多重试 2 次，耗尽后静默归档不刷告警
            if (stage === 'distill') {
              if (failures >= DISTILL_MAX_ATTEMPTS) {
                const entry = state.queue && state.queue[String(demandId)];
                if (entry) {
                  entry.distill_skipped = true;
                  entry.pipeline_stage = 'done';
                  saveState(cfg.name, state);
                }
                roleStageFailures.delete(key);
                roleStageCooldown.set(key, Date.now() + 24 * 60 * 60 * 1000);
                log(`#${demandId} [${role}/distill] 已连续失败 ${failures} 次（${failCat || out.error || 'unknown'}），已静默归档不再重试`);
              } else {
                const dBackoff = DISTILL_BACKOFF_MS[Math.min(failures - 1, DISTILL_BACKOFF_MS.length - 1)];
                roleStageCooldown.set(key, Date.now() + dBackoff);
                log(`#${demandId} [${role}/distill] 失败（${failCat || 'unknown'}，第 ${failures}/${DISTILL_MAX_ATTEMPTS} 次），${Math.round(dBackoff / 60000)} 分钟后重试`);
              }
              return;
            }

            // 连续失败做指数退避：空 diff 至少 15 分钟，配置/鉴权/余额不足 30 分钟，常规 1/2/4/8/16 分钟（封顶 30 分钟）
            const backoffMs = isConfigOrAuthErr
              ? 30 * 60 * 1000
              : isEmptyDiff
                ? Math.min(60 * 60 * 1000, EMPTY_DIFF_COOLDOWN_MS * Math.pow(2, failures - 1))
                : Math.min(30 * 60 * 1000, ROLE_STAGE_COOLDOWN_MS * Math.pow(2, failures - 1));
            roleStageCooldown.set(key, Date.now() + backoffMs);
            log(
              `#${demandId} [${role}/${stage}] 执行失败（${failCat || out.error || 'unknown'}，连续第 ${failures} 次），${
                failCat === 'QUOTA_EXCEEDED'
                  ? '已暂停该 Provider 30 分钟'
                  : isConfigOrAuthErr
                    ? '已冷却 30 分钟等待修复配置'
                    : `冷却 ${Math.round(backoffMs / 60000)} 分钟后重试`
              }`
            );
            if (failCat !== 'QUOTA_EXCEEDED') {
              sendAlert(cfg, {
                level: isConfigOrAuthErr ? 'error' : 'warning',
                title: `#${demandId} [${role}] ${stage} 阶段执行失败`,
                message: String(out.error || failCat || '').slice(0, 180),
                demand_id: Number(demandId),
                key: `role_stage_fail:${demandId}:${role}:${stage}`
              });
            }
          }
        } catch (err) {
          const failures = (roleStageFailures.get(key) || 0) + 1;
          roleStageFailures.set(key, failures);
          const backoffMs = Math.min(30 * 60 * 1000, ROLE_STAGE_COOLDOWN_MS * Math.pow(2, failures - 1));
          roleStageCooldown.set(key, Date.now() + backoffMs);
          log(`#${demandId} [${role}/${stage}] 调度异常（连续第 ${failures} 次）：${err.message}`);
        } finally {
          roleStagePending.delete(key);
        }
      })
      .catch((err) => {
        roleStagePending.delete(key);
        log(`#${demandId} [${role}/${stage}] 加入队列失败：${err.message}`);
      });
    return true;
  };

  const scheduleQueued = () => {
    let closedMarked = false;
    for (const [id, entry] of Object.entries(state.queue || {})) {
      if (!entry) continue;
      // 工作流已完成 / 已关闭：本地 AI 阶段直接归为「已实施」，不再自动分析或实施；
      // 但平台因新需求/退回重新打开（ai_stage 回到待分析/退回/待批准/已批准等）时不能误判为已完成
      const closeStatus = String(entry.status || '').toLowerCase();
      const closeLabel = String(entry.status_label || '').trim();
      const pStage = String(entry.pipeline_stage || '');
      const aiStageForClosed = String(entry.ai_stage || '').toLowerCase();
      const activeAiRework = [
        'pending_analysis',
        'rejected',
        'analyzing',
        'awaiting_approval',
        'approved',
        'implementing'
      ].includes(aiStageForClosed);
      const closed =
        ['done', 'closed', 'completed', 'cancelled', 'canceled'].includes(closeStatus) ||
        ['已完成', '已关闭', '已取消'].includes(closeLabel) ||
        (!activeAiRework && pStage.toLowerCase() === 'done');
      if (closed) {
        if (entry.ai_stage !== 'completed') {
          entry.ai_stage = 'completed';
          entry.ai_stage_label = AI_STAGE_LABELS.completed || '已实施';
          entry.acked = true;
          entry.ack_note = '需求已完成，AI 跳过';
          closedMarked = true;
        }
        continue;
      }
      if (pStage === 'handed_to_human') {
        continue;
      }
      // AI 业务审批兜底调度：分析完成待批准且尚未审批过时补调度
      if (String(entry.ai_stage || '') === 'awaiting_approval' && !entry.approval) {
        scheduleApprovalReview(id, entry.card);
        continue;
      }
      // 多角色流水线阶段兜底调度（Daemon 重启或 SSE 漏帧时自动续跑）
      if (pStage === 'qa_verify') {
        scheduleRoleStage(id, { stage: 'qa_verify', role: 'qa' });
        continue;
      }
      if (pStage === 'review') {
        scheduleRoleStage(id, { stage: 'review', role: 'reviewer' });
        continue;
      }
      if (pStage === 'merge_deploy') {
        const releaserCfg = resolveRoleConfig(cfg, 'releaser');
        if (releaserCfg.enabled && releaserCfg.auto_confirm && (releaserCfg.command || isDeterministicReleaseAllowed(releaserCfg))) {
          scheduleRoleStage(id, { stage: 'merge_deploy', role: 'releaser' });
        }
        continue;
      }
      if (pStage === 'distill') {
        if (!entry.distill_skipped) {
          scheduleRoleStage(id, { stage: 'distill', role: 'analyst' });
        }
        continue;
      }

      const st = entryStage(entry);
      if (st === 'analysis') {
        // 人工退回 / 手机端待验证补充重新进入分析：清理上一轮 submitted / acked 状态以触发二轮分析
        if (['rejected', 'pending_analysis'].includes(String(entry.ai_stage || '')) && entry.auto && entry.auto.status === 'submitted') {
          entry.auto = undefined;
          entry.acked = false;
        }
        if (!entry.acked) scheduleAuto(id, entry.card);
      } else if (st === 'implementation') {
        // 二轮批准后若 updated_at 晚于上一轮 impl.finished_at，重置 completed 状态允许继续实施
        if (
          entry.ai_stage === 'approved' &&
          entry.impl &&
          entry.impl.status === 'completed' &&
          entry.updated_at &&
          entry.impl.finished_at &&
          String(entry.updated_at) > String(entry.impl.finished_at)
        ) {
          entry.impl = undefined;
          entry.acked = false;
        }
        scheduleImplement(id, entry.card);
      }
    }
    if (closedMarked) saveState(cfg.name, state);
  };

  const refreshRulesIfNeeded = async (force = false) => {
    if (!force && lastRulesAt && Date.now() - lastRulesAt <= 6 * 60 * 60 * 1000) return;
    try {
      const rules = await ensureRules(cfg, api, { force: lastRulesAt > 0 || force });
      lastRulesAt = Date.now();
      log(
        `平台规则${rules.refreshed ? '已拉取' : '使用缓存'}：spec ${rules.meta.spec_version || '-'}，${
          (rules.instructions || '').length
        } 字符 → ${rules.dir}`
      );
    } catch (err) {
      log(`平台规则刷新失败（沿用缓存）：${err.message}`);
    }
  };

  const runSync = async () => {
    const out = await syncOnce(api, cfg, state, { log });
    lastSyncAt = Date.now();
    state.heartbeat_at = new Date().toISOString();
    saveState(cfg.name, state);
    log(`[sync] 分发 ${out.dispatched}，跳过 ${out.skipped}，失败 ${out.failed}；游标 ${state.cursor}`);
    scheduleQueued();
  };

  const handleTaskDispatch = async (payload) => {
    const demandId = payload && payload.demand_id;
    if (!demandId) return;
    const evName = String((payload && payload.event) || '');
    log(`[sse] 收到 task_dispatch：#${demandId}（${evName || payload.ai_stage || '-'}）`);
    // 多机同项目并发防惊群抖动（0~600ms）
    if (process.env.WEPIVOT_NO_JITTER !== '1' && process.env.NODE_ENV !== 'test') {
      const jitterMs = Math.floor(Math.random() * 600);
      if (jitterMs > 0) await sleep(jitterMs);
    }
    try {
      // 自动批准后的回流拒绝计入误判率（同一需求只记一次）
      if (['demand.qa_rejected', 'demand.review_rejected', 'demand.ci_failed'].includes(evName)) {
        const approvedEntry = state.queue && state.queue[String(demandId)];
        if (
          approvedEntry &&
          approvedEntry.approval &&
          approvedEntry.approval.status === 'approved' &&
          !approvedEntry.approval.overturned
        ) {
          approvedEntry.approval.overturned = true;
          approvedEntry.approval.overturned_at = new Date().toISOString();
          approvedEntry.approval.overturned_event = evName;
          recordApprovalDecision(cfg.name, { overturned: true });
          saveState(cfg.name, state);
          log(`#${demandId} 自动批准后收到 ${evName}，已记录为误判退回`);
        }
      }
      // 多 Agent 五岗位协同事件自动路由（QA 功能校验 / 独立复核 / 发版确认 / 知识蒸馏 / @会诊）
      if (evName === 'demand.qa_verify') {
        const launched = scheduleRoleStage(demandId, { stage: 'qa_verify', role: 'qa', force: true });
        if (!launched) {
          sendAlert(cfg, {
            level: 'info',
            title: `#${demandId} 已进入功能校验（qa_verify）`,
            message: '请在 Cursor / QA Agent 中认领并完成验收',
            demand_id: Number(demandId),
            key: `qa_verify:${demandId}`
          });
        }
        return;
      }
      if (evName === 'demand.review') {
        const launched = scheduleRoleStage(demandId, { stage: 'review', role: 'reviewer', force: true });
        if (!launched) {
          sendAlert(cfg, {
            level: 'info',
            title: `#${demandId} 已进入独立复核（review）`,
            message: '请在 Gemini / Reviewer Agent 中认领并完成复核',
            demand_id: Number(demandId),
            key: `review:${demandId}`
          });
        }
        return;
      }
      if (evName === 'demand.merge_deploy') {
        const releaserCfg = resolveRoleConfig(cfg, 'releaser');
        if (releaserCfg.enabled && releaserCfg.auto_confirm && (releaserCfg.command || isDeterministicReleaseAllowed(releaserCfg))) {
          scheduleRoleStage(demandId, { stage: 'merge_deploy', role: 'releaser', force: true });
        } else {
          sendAlert(cfg, {
            level: 'info',
            title: `#${demandId} 已通过 QA 与复核，等待 Trae / 监控台确认发版`,
            message: '可在 Trae MCP 调用 wepivot_submit_stage(stage=release) 或在监控台一键确认发版',
            demand_id: Number(demandId),
            key: `merge_deploy:${demandId}`
          });
        }
        return;
      }
      if (evName === 'demand.ready_for_distill') {
        const entry = state.queue && state.queue[String(demandId)];
        if (entry && entry.distill_skipped) return;
        const launched = scheduleRoleStage(demandId, { stage: 'distill', role: 'analyst', force: true });
        if (!launched) {
          sendAlert(cfg, {
            level: 'info',
            title: `#${demandId} 已发版，待知识蒸馏`,
            message: '请通过 wepivot_knowledge(action=distill) 沉淀可复用经验至知识库',
            demand_id: Number(demandId),
            key: `distill:${demandId}`
          });
        }
        return;
      }
      if (evName === 'demand.agent_mention' && payload.mention) {
        const m = payload.mention;
        sendAlert(cfg, {
          level: 'info',
          title: `#${demandId} 收到 @${m.target_role || 'agent'} 会诊请求`,
          message: `[${m.mention_type || 'consult'}] ${m.from_agent_name || '协作Agent'}：${String(m.message || '').slice(0, 140)}`,
          demand_id: Number(demandId),
          key: `mention:${demandId}:${m.mentioned_at || Date.now()}`
        });
        if (m.target_role) {
          scheduleRoleStage(demandId, { stage: 'mention', role: m.target_role, mention: m });
        }
        return;
      }
      if (evName === 'demand.subtasks_converged') {
        sendAlert(cfg, {
          level: 'info',
          title: `#${demandId} 并行子任务已全部汇聚完成`,
          message: `共 ${payload.subtask_count || ''} 条子任务已交付，父需求可继续合并与蒸馏`,
          demand_id: Number(demandId),
          key: `converged:${demandId}`
        });
      }

      const out = await dispatchDemand(api, cfg, state, demandId, { source: evName || 'sse', force: true });
      const entry = state.queue[String(demandId)];
      if (entry && out.stage === 'analysis' && entry.auto && entry.auto.status === 'submitted') {
        entry.auto = undefined;
        entry.acked = false;
      }
      const needsReImpl =
        evName === 'demand.qa_rejected' ||
        evName === 'demand.ci_failed' ||
        evName === 'demand.review_rejected' ||
        evName === 'demand.subtask_spawned' ||
        evName === 'demand.lease_reaped';
      if (entry && (out.stage === 'implementation' || needsReImpl) && entry.impl && ['completed', 'failed', 'skipped'].includes(entry.impl.status)) {
        entry.impl = undefined;
        entry.acked = false;
      }
      saveState(cfg.name, state);
      if (!out.skipped) {
        if (out.stage === 'analysis') scheduleAuto(demandId, out.file);
        if (out.stage === 'implementation' || needsReImpl) scheduleImplement(demandId, out.file);
      }
    } catch (err) {
      if (err && err.status === 429) {
        const entry = state.queue && state.queue[String(demandId)];
        if (entry) {
          entry.pipeline_stage = 'handed_to_human';
          entry.acked = true;
          entry.ack_note = `平台熔断转人工：${String(err.message || '').slice(0, 140)}`;
          saveState(cfg.name, state);
        }
        log(`[sse] #${demandId} 触发平台预算/熔断保护（429），已转人工：${err.message}`);
        sendAlert(cfg, {
          level: 'error',
          title: `#${demandId} 已触发平台安全熔断（429）`,
          message: err.message,
          demand_id: Number(demandId),
          key: `circuit_breaker:${demandId}`
        });
        return;
      }
      log(`[sse] 分发 #${demandId} 失败：${err.message}`);
    }
  };

  const handleRunRetry = async (payload) => {
    const demandId = payload && payload.demand_id;
    if (!demandId) return;
    const overrideModel = (payload.override_model || '').trim();
    const stage = payload.stage === 'implementation' ? 'implementation' : 'analysis';
    log(
      `[sse] 收到 run_retry：#${demandId}（stage=${stage}${overrideModel ? `，override_model=${overrideModel}` : ''}）`
    );
    try {
      const out = await dispatchDemand(api, cfg, state, demandId, { source: 'run_retry', force: true });
      const cardFile = out.file || (state.queue[String(demandId)] && state.queue[String(demandId)].card);
      saveState(cfg.name, state);
      if (stage === 'implementation') {
        scheduleImplement(demandId, cardFile, { overrideModel, force: true });
      } else {
        scheduleAuto(demandId, cardFile, { overrideModel, force: true });
      }
    } catch (err) {
      log(`[sse] 执行 run_retry #${demandId} 失败：${err.message}`);
    }
  };

  /** 降级回长轮询模式（兼容不支持 SSE 或被代理阻断的场景） */
  const runLongPollingFallback = async (ctx) => {
    log(`已切换为长轮询模式（/events?wait_seconds=${cfg.poll.wait_seconds}）`);
    let backoff = cfg.poll.idle_backoff_ms;
    let pollFailures = 0;
    let lastSilenceAlertAt = 0;

    if (!state.cursor) {
      try {
        const res = await api.events('latest', 0);
        state.cursor = (res && (res.next_cursor ?? res.cursor)) || 0;
        saveState(cfg.name, state);
      } catch (_err) {
        /* ignore */
      }
    }

    while (!ctx.stopping) {
      try {
        await refreshRulesIfNeeded();
        if (Date.now() - lastSyncAt >= cfg.sync_interval_ms) {
          await runSync();
        }
        state.heartbeat_at = new Date().toISOString();
        saveState(cfg.name, state);

        const res = await api.events(state.cursor || 'latest', cfg.poll.wait_seconds);
        const events = Array.isArray(res && res.events) ? res.events : [];
        const nextCursor = res && (res.next_cursor ?? res.cursor);
        if (nextCursor !== undefined && nextCursor !== null) state.cursor = nextCursor;
        state.last_event_at = events.length ? new Date().toISOString() : state.last_event_at;
        state.heartbeat_at = new Date().toISOString();
        state.stats = state.stats || {};
        state.stats.events = (state.stats.events || 0) + events.length;

        if (events.length) {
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
      } catch (err) {
        pollFailures += 1;
        state.stats = state.stats || {};
        state.stats.errors = (state.stats.errors || 0) + 1;
        saveState(cfg.name, state);
        log(`轮询异常（${Math.round(backoff / 1000)}s 后重试）：${err.message}`);
        if (pollFailures >= 5 && Date.now() - lastSilenceAlertAt > 30 * 60 * 1000) {
          lastSilenceAlertAt = Date.now();
          sendAlert(cfg, {
            level: 'warning',
            title: `WePivot 连接「${cfg.name}」连续 ${pollFailures} 次异常`,
            message: err.message,
            key: `poll_fail:${cfg.name}`
          });
        }
        await sleep(backoff);
        backoff = Math.min(backoff * 2, cfg.poll.max_backoff_ms);
      }
    }
  };

  // 到期的瞬态失败重试：不必等下一次 5 分钟对账，按 next_retry_at 准时拉起
  const runDueRetries = () => {
    const now = Date.now();
    for (const [id, entry] of Object.entries(state.queue || {})) {
      try {
        if (entry.auto && entry.auto.next_retry_at && Date.parse(entry.auto.next_retry_at) <= now) {
          scheduleAuto(id, entry.card);
        }
        if (entry.impl && entry.impl.next_retry_at && Date.parse(entry.impl.next_retry_at) <= now) {
          scheduleImplement(id, entry.card);
        }
      } catch (err) {
        log(`重试调度失败：#${id} ${err.message}`);
      }
    }
  };

  return {
    cfg,
    api,
    state,
    log,
    refreshRulesIfNeeded,
    syncRemoteConfig,
    reapplyCachedRemoteConfig,
    recoverStale: () => recoverStaleRuns(api, cfg, state, log),
    logSyncError: (err) => {
      syncErrorState.count += 1;
      const now = Date.now();
      const isTransient = /fetch failed|ECONNRESET|ETIMEDOUT|terminated/i.test(String((err && err.message) || ''));
      if (!isTransient || syncErrorState.count === 1 || now - syncErrorState.lastLoggedAt >= 30 * 60 * 1000) {
        syncErrorState.lastLoggedAt = now;
        const suffix = syncErrorState.count > 1 ? `（累计 ${syncErrorState.count} 次）` : '';
        log(`[sync] 定时对账失败：${err.message}${suffix}`);
      }
    },
    clearSyncError: () => {
      if (syncErrorState.count > 1) {
        log(`[sync] 对账连接已恢复（此前累计异常 ${syncErrorState.count} 次）`);
      }
      syncErrorState.count = 0;
      syncErrorState.lastLoggedAt = 0;
    },
    runSync,
    runDueRetries,
    handleTaskDispatch,
    handleRunRetry,
    runLongPollingFallback
  };
}

/**
 * 启动常驻守护：
 * - 所有 Profile 共享全局并发 Semaphore（max_concurrent_agents，默认 3）
 * - 共享相同 domain + token 的多项目 Profile 合并复用 1 条 SSE 长连接
 */
async function runDaemons(configs) {
  rotateDaemonLogIfNeeded();
  const logRotateTimer = setInterval(() => rotateDaemonLogIfNeeded(), 60 * 60 * 1000);
  if (typeof logRotateTimer.unref === 'function') logRotateTimer.unref();
  const globalCfg = loadGlobalConfig();
  const maxConcurrent = Number(globalCfg.max_concurrent_agents) || 3;
  const perProjectMax = Number(globalCfg.max_concurrent_per_project) || 2;
  const gate = new FairConcurrencyGate({ globalMax: maxConcurrent, perProfileMax: perProjectMax });
  const nodeId = getNodeId();
  const ctx = { stopping: false };
  const workers = [];
  const startedProfiles = new Set();
  const profileMtimes = new Map();
  const globalConfigPath = path.join(HOME_DIR, 'config.json');
  let lastGlobalConfigMtime = 0;
  try {
    lastGlobalConfigMtime = fs.statSync(globalConfigPath).mtimeMs;
  } catch (_err) {
    /* ignore */
  }
  const lockedProfiles = [];
  const groups = new Map(); // key -> { members, stop }
  let resolveDone = null;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const stop = () => {
    if (ctx.stopping) return;
    ctx.stopping = true;
    for (const group of groups.values()) {
      try {
        group.stop();
      } catch (_err) {
        /* ignore */
      }
    }
    const killed = killAgentProcesses();
    process.stdout.write(
      `\n[${stamp()}] 收到退出信号，正在停止守护进程${killed ? `（已终止 ${killed} 个运行中的 Agent）` : ''}...\n`
    );
    if (resolveDone) resolveDone();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // 为单个 Profile 获取单实例锁并初始化 worker（启动与热加载共用）
  const startWorker = async (cfg) => {
    if (!cfg || !cfg.name || startedProfiles.has(cfg.name)) return null;
    const lock = acquireLock(cfg.name);
    if (!lock.ok) {
      logger(cfg.name)(`已有 daemon 在运行（pid=${lock.pid}），跳过该连接`);
      return null;
    }
    startedProfiles.add(cfg.name);
    lockedProfiles.push(cfg.name);
    try {
      if (cfg.profile_path) profileMtimes.set(cfg.name, fs.statSync(cfg.profile_path).mtimeMs);
    } catch (_err) {
      /* ignore */
    }
    const worker = createProfileWorker(cfg, gate);
    const projectLimit = Number(cfg.max_concurrent_per_project) || perProjectMax;
    worker.log(
      `启动（node=${nodeId}，全局并发=${maxConcurrent}，单项目并发=${projectLimit}）：${cfg.domain} → ${cfg.inbox_dir}`
    );
    pruneOrphanWorktrees(cfg.name, cfg.workspace, { log: worker.log });
    await worker.recoverStale();
    await worker.refreshRulesIfNeeded();
    workers.push(worker);
    return worker;
  };

  for (const cfg of configs) {
    await startWorker(cfg);
  }

  if (!workers.length) return;

  // 发版回写：轮询本机发版记录，给对应任务补「已发版」标签（平台接口未上线时自动排队）
  const flushRelease = () => {
    if (ctx.stopping) return;
    for (const w of workers) {
      flushReleased(w.api, w.cfg, w.state, w.log).catch((err) => w.log(`[release] 标记失败：${err.message}`));
    }
  };
  const releaseTimer = setInterval(flushRelease, 30 * 1000);
  flushRelease();

  // 按 (domain, token) 分组：同源同 Token 的所有项目复用同一条 SSE 长连接！
  const groupKeyOf = (worker) => `${worker.cfg.domain.replace(/\/+$/, '')}::${worker.cfg.token}`;

  const startGroup = (key, groupWorkers) => {
    const groupCtx = { stopping: false };
    const primary = groupWorkers[0];
    const projectUuids = groupWorkers.map((w) => w.cfg.project_uuid).filter(Boolean);
    const anyAutoAnalysis = groupWorkers.some((w) => w.cfg.auto_analysis && w.cfg.auto_analysis.enabled);
    const anyAutoImpl = groupWorkers.some((w) => w.cfg.auto_implementation && w.cfg.auto_implementation.enabled);
    const groupLog = logger(groupWorkers.length > 1 ? `sse:${groupWorkers.length}projects` : primary.cfg.name);

    const routeWorkersForProject = (projectUuid) => {
      if (!projectUuid) return groupWorkers;
      const norm = String(projectUuid).replace(/-/g, '').toLowerCase();
      const matched = groupWorkers.filter(
        (w) => !w.cfg.project_uuid || String(w.cfg.project_uuid).replace(/-/g, '').toLowerCase() === norm
      );
      return matched.length ? matched : [primary];
    };

    // 定期全量对账循环（保底，SSE 模式下不轮询 /events，仅按 sync_interval_ms 轻量对账）
    let lastReapAt = 0;
    let lastPruneWorktreesAt = 0;
    let syncInFlight = false;
    const collectActiveDemandIds = () => {
      const ids = new Set();
      for (const w of groupWorkers) {
        const q = (w.state && w.state.queue) || {};
        for (const [id, ent] of Object.entries(q)) {
          if (!ent || typeof ent !== 'object') continue;
          if ((ent.auto && ent.auto.status === 'running') || (ent.impl && ent.impl.status === 'running')) {
            ids.add(String(id));
          }
        }
      }
      return ids;
    };
    const syncTimer = setInterval(async () => {
      if (ctx.stopping || groupCtx.stopping || syncInFlight) return;
      syncInFlight = true;
      try {
        if (Date.now() - lastReapAt >= 10 * 60 * 1000 && typeof primary.api?.reapStaleLocks === 'function') {
          lastReapAt = Date.now();
          try {
            const reapRes = await primary.api.reapStaleLocks();
            const reapedDemands = Number(reapRes?.reaped_count || 0);
            const reapedRuns = Number(reapRes?.reaped_runs || 0);
            if (reapedDemands > 0 || reapedRuns > 0) {
              primary.log(`[reap] 自动收割过期租约 ${reapedDemands} 条、超时运行 ${reapedRuns} 条`);
            }
          } catch (_err) {
            /* ignore */
          }
        }
        if (Date.now() - lastPruneWorktreesAt >= 60 * 60 * 1000) {
          lastPruneWorktreesAt = Date.now();
          const activeIds = collectActiveDemandIds();
          for (const w of groupWorkers) {
            if (!w.cfg.workspace) continue;
            try {
              const pruned = pruneOrphanWorktrees(w.cfg.name, w.cfg.workspace, {
                maxAgeMs: 2 * 60 * 60 * 1000,
                activeDemandIds: activeIds,
                log: w.log
              });
              if (pruned > 0) {
                w.log(`[worktree] 定时回收 ${pruned} 个超龄孤儿 worktree`);
              }
            } catch (_err) {
              /* ignore */
            }
          }
        }
        for (const w of groupWorkers) {
          try {
            await w.syncRemoteConfig('sync');
            await w.refreshRulesIfNeeded();
            await w.runSync();
            w.clearSyncError();
          } catch (err) {
            w.logSyncError(err);
          }
        }
      } finally {
        syncInFlight = false;
      }
    }, primary.cfg.sync_interval_ms || 5 * 60 * 1000);

    // 启动即拉取远端岗位路由并同步一次现有队列（不阻塞 SSE 建连）
    for (const w of groupWorkers) {
      void w
        .syncRemoteConfig('startup')
        .catch(() => {})
        .finally(() => {
          void w.runSync().catch((err) => w.log(`[sync] 首次对账失败：${err.message}`));
        });
    }

    // 每 30 秒检查到期重试（额度/限流/网络类失败按 next_retry_at 退避后自动继续）
    const retryTimer = setInterval(() => {
      if (ctx.stopping || groupCtx.stopping) return;
      for (const w of groupWorkers) w.runDueRetries();
    }, 30 * 1000);

    let fellBack = false;
    let lastHeartbeatWriteAt = 0;
    const touchLocalHeartbeat = (force = false) => {
      const now = Date.now();
      if (!force && now - lastHeartbeatWriteAt < 45 * 1000) return;
      lastHeartbeatWriteAt = now;
      const iso = new Date(now).toISOString();
      for (const w of groupWorkers) {
        w.state.heartbeat_at = iso;
        try {
          saveState(w.cfg.name, w.state);
        } catch (_err) {
          /* ignore */
        }
      }
    };

    let sseConnectedCount = 0;
    let lastSseConnectedLogAt = 0;
    const sse = new SseClient({
      domain: primary.cfg.domain,
      token: primary.cfg.token,
      nodeId,
      projectUuids,
      autoAnalysis: anyAutoAnalysis,
      autoImplementation: anyAutoImpl,
      maxConcurrentAgents: maxConcurrent,
      log: groupLog,
      onConnected: ({ projects }) => {
        touchLocalHeartbeat(true);
        sseConnectedCount += 1;
        const now = Date.now();
        if (sseConnectedCount === 1 || now - lastSseConnectedLogAt >= 60 * 60 * 1000) {
          lastSseConnectedLogAt = now;
          groupLog(
            `[sse] 单连接已建立（node=${nodeId}，复用监听 ${projects.length || groupWorkers.length} 个项目：${
              projects.join(',') || 'all'
            }）${sseConnectedCount > 1 ? `（近 1h 静默重连累计 #${sseConnectedCount}）` : ''}`
          );
        }
        for (const w of groupWorkers) {
          void w.syncRemoteConfig('reconnect');
        }
      },
      onKeepalive: () => {
        touchLocalHeartbeat(false);
      },
      onEvent: (eventName, payload) => {
        if (eventName === 'task_dispatch') {
          for (const w of routeWorkersForProject(payload && payload.project_uuid)) {
            void w.handleTaskDispatch(payload);
          }
        } else if (eventName === 'run_retry') {
          for (const w of routeWorkersForProject(payload && payload.project_uuid)) {
            void w.handleRunRetry(payload);
          }
        } else if (eventName === 'run_cancel') {
          const rid = payload && payload.run_id;
          const killed = cancelRunProcess(rid);
          groupLog(`[sse] 收到 run_cancel：${rid || '-'}（${killed ? '已发送 SIGTERM 终止进程组' : '本机无该活跃进程'}）`);
        } else if (eventName === 'config_updated') {
          const targetNode = payload && payload.node_id;
          if (targetNode && targetNode !== nodeId) return;
          const targetProject = payload && payload.project_uuid;
          const targets = targetProject ? routeWorkersForProject(targetProject) : groupWorkers;
          groupLog(
            `[sse] 收到 config_updated（reason=${(payload && payload.reason) || '-'}，node=${targetNode || 'all'}，project=${targetProject || 'all'}），正在热拉取配置…`
          );
          for (const w of targets) {
            void w.syncRemoteConfig('sse');
          }
        }
      },
      onFallback: () => {
        fellBack = true;
      }
    });

    const task = (async () => {
      try {
        const res = await sse.start();
        if ((fellBack || (res && res.fallback)) && !ctx.stopping && !groupCtx.stopping) {
          clearInterval(syncTimer);
          await Promise.all(groupWorkers.map((w) => w.runLongPollingFallback(groupCtx)));
        }
      } finally {
        clearInterval(syncTimer);
        clearInterval(retryTimer);
      }
    })();

    void task;
    return {
      members: groupWorkers,
      stop: () => {
        groupCtx.stopping = true;
        clearInterval(syncTimer);
        clearInterval(retryTimer);
        try {
          sse.stop();
        } catch (_err) {
          /* ignore */
        }
      }
    };
  };

  // 重建 SSE 分组：新增项目合入同 Token 连接，成员变化时重启该分组
  const stopGroupQuiet = (group) => {
    try {
      group.stop();
    } catch (_err) {
      /* ignore */
    }
  };
  const refreshGroups = () => {
    const desired = new Map();
    for (const worker of workers) {
      const key = groupKeyOf(worker);
      if (!desired.has(key)) desired.set(key, []);
      desired.get(key).push(worker);
    }
    for (const [key, members] of desired.entries()) {
      const existing = groups.get(key);
      const same =
        existing &&
        existing.members.length === members.length &&
        existing.members.every((w, idx) => w === members[idx]);
      if (same) continue;
      if (existing) stopGroupQuiet(existing);
      groups.set(key, startGroup(key, members));
    }
    for (const [key, group] of groups.entries()) {
      if (!desired.has(key)) {
        stopGroupQuiet(group);
        groups.delete(key);
      }
    }
  };

  refreshGroups();

  // 每 60 秒热加载新增连接与变更配置：无需重启守护进程，也不打断其它项目正在跑的 Agent
  const hotReload = async () => {
    if (ctx.stopping) return;
    let globalChanged = false;
    try {
      const gm = fs.statSync(globalConfigPath).mtimeMs;
      if (gm && lastGlobalConfigMtime && gm > lastGlobalConfigMtime) {
        globalChanged = true;
      }
      if (gm) lastGlobalConfigMtime = gm;
    } catch (_err) {
      /* ignore */
    }
    let names = [];
    try {
      names = listProfiles().map((p) => p.name);
    } catch (err) {
      return;
    }
    for (const name of names) {
      if (startedProfiles.has(name)) {
        try {
          const cfg = loadConfig({ profile: name });
          const mtime = cfg.profile_path ? fs.statSync(cfg.profile_path).mtimeMs : 0;
          const prev = profileMtimes.get(name) || 0;
          const profileChanged = Boolean(mtime && prev && mtime > prev);
          if (mtime) profileMtimes.set(name, mtime);
          if (profileChanged || globalChanged) {
            const worker = workers.find((w) => w.cfg && w.cfg.name === name);
            if (worker) {
              worker.cfg.auto_analysis = cfg.auto_analysis;
              worker.cfg.auto_implementation = cfg.auto_implementation;
              worker.cfg.pipeline_roles = cfg.pipeline_roles;
              snapshotLocalConfig(worker.cfg);
              worker.reapplyCachedRemoteConfig();
              clearQuotaPause();
              void worker.syncRemoteConfig('local-reload');
              worker.log('[hot-reload] 本地配置已免重启热更新');
            }
          }
        } catch (_err) {
          /* ignore */
        }
        continue;
      }
      try {
        const cfg = loadConfig({ profile: name });
        const worker = await startWorker(cfg);
        if (!worker) continue;
        refreshGroups();
        worker.log(`[hot-reload] 已热加载新连接（全局并发=${gate.globalMax}，单项目并发=${cfg.max_concurrent_per_project || gate.perProfileMax}）`);
      } catch (err) {
        logger(name)(`[hot-reload] 加载新连接失败：${err.message}`);
      }
    }
  };
  const reloadTimer = setInterval(() => {
    void hotReload();
  }, 60 * 1000);

  try {
    await done;
  } finally {
    clearInterval(releaseTimer);
    clearInterval(reloadTimer);
    for (const group of groups.values()) stopGroupQuiet(group);
    for (const name of lockedProfiles) releaseLock(name);
  }
}

module.exports = { runDaemons, createProfileWorker, rotateDaemonLogIfNeeded };
