// AI 业务审批 Agent：规则分级 → LLM 复核（只能否决）→ 自动批准 / 转人工 → 审计
'use strict';

const fs = require('fs');
const { WepivotApi } = require('../api');
const { resolveRoleConfig, loadRaw, saveRaw } = require('../config/loader');
const { loadState, saveState } = require('../state');
const { sendAlert, recentAlert } = require('../alerts');
const { executeAgentCli, runtimePromptPath } = require('../runner/executor');
const { buildRolePrompt, parseStructuredJson, validateRoleContract } = require('../runner/stage_runner');
const { AI_STAGE_LABELS } = require('../tasks');
const { classifyRisk, wasRejectedBefore } = require('./risk');
const { recordApprovalDecision } = require('./stats');

const APPROVAL_LLM_TIMEOUT_MS = 5 * 60 * 1000;
const APPROVER_403_DISABLE_THRESHOLD = 3;

const TAGS = {
  low: 'AI审批·低风险',
  dryRunLow: 'AI审批建议·低风险',
  manual: '转人工·高风险',
  suggestReject: '建议驳回'
};

function approvalIdempotencyKey(demand) {
  if (!demand) return '';
  return String(demand.ai_analyzed_at || demand.updated_at || '');
}

function buildApprovalNote({ rule, review, reasons, conditions }) {
  const s = (rule && rule.signals) || {};
  const signalParts = [
    `风险等级=${rule.level}`,
    `模块数=${s.modules || 0}`,
    `改动文件=${s.files || 0}个`,
    `新增文件=${s.newFiles || 0}个`,
    `预估工时=${s.hours || 0}h`,
    `高风险关键词=${s.highKeyword ? (s.highKeywordHits || []).join('/') : '未命中'}`,
    `改造清单风险=${s.highRiskChanges || s.mediumRiskChanges ? '存在中高风险' : '均为低风险'}`,
    `验收标准=${s.hasAcceptanceCriteria ? '分析文档已包含明确验收项' : '缺少'}`
  ];
  const llmReasons =
    review && Array.isArray(review.reasons) && review.reasons.length
      ? `。LLM 复核：${review.reasons.join('；')}`
      : '';
  const condText = conditions && conditions.length ? `。上线条件：${conditions.join('；')}` : '';
  return `AI 预审自动批准（低风险）：${reasons.join('；')}。${signalParts.join('，')}${llmReasons}${condText}`;
}

function buildApprovalRetryPrompt(promptBase, previousOutput, contractError) {
  const lines = [
    promptBase,
    '',
    '## 输出契约修复',
    `上一次输出未通过 JSON 契约校验：${contractError}`,
    '请只输出一个合法的 ```json 代码块，字段必须完整：veto(boolean)、risk_level("low"|"medium"|"high")、reasons(string[])、conditions(string[])。'
  ];
  const prev = String(previousOutput || '').trim();
  if (prev) {
    lines.push('', '## 上一次输出摘录', prev.slice(-3000));
  }
  return lines.join('\n');
}

function withApprovalTimeout(promise, ms) {
  const err = () => {
    const e = new Error(`审批 LLM 评审超时（>${Math.max(1, Math.round(ms / 60000))}min）`);
    e.code = 'APPROVAL_TIMEOUT';
    return e;
  };
  if (!ms || ms <= 0) return Promise.reject(err());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(err()), ms);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function defaultApproverLlmRunner({ cfg, demand, roleCfg, promptText, promptFile, attempt, log }) {
  return executeAgentCli(cfg, {
    command: roleCfg.command,
    promptText,
    promptFile,
    demandId: demand.id,
    workspace: cfg.workspace || process.cwd(),
    timeoutMinutes: Math.min(Number(roleCfg.timeout_minutes) || 5, 5),
    timeoutMultiplier: 1,
    idleTimeoutMinutes: 5,
    logPrefix: `approver-approval${attempt > 1 ? `-retry${attempt - 1}` : ''}`,
    overrideModel: roleCfg.model || '',
    runId: '',
    stage: 'approval',
    readOnly: true,
    onLogChunk: (lines) => {
      if (typeof log === 'function') log(`[approver/approval] ${(lines || []).join(' ').slice(0, 300)}`);
    }
  });
}

/** 调用 approver 角色 LLM 做只读复核；非法 JSON 重试一次，仍失败返回错误 */
async function runLlmReview({
  cfg,
  demand,
  rule,
  roleCfg,
  log = () => {},
  llmReview = null,
  timeoutMs = APPROVAL_LLM_TIMEOUT_MS
}) {
  if (!roleCfg.command) {
    return { ok: false, error: '未配置 approver 评审 CLI 命令' };
  }
  const promptBase = buildRolePrompt({ stage: 'approval', role: 'approver', demand, rule });
  const promptFile = runtimePromptPath(cfg, demand.id, `approver-approval-`);
  const deadline = Date.now() + Math.max(Number(timeoutMs) || APPROVAL_LLM_TIMEOUT_MS, 1);
  const runner = llmReview || defaultApproverLlmRunner;
  let lastError = '';
  let lastOutput = '';

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const promptText =
      attempt === 1 || !lastOutput
        ? promptBase
        : buildApprovalRetryPrompt(promptBase, lastOutput, lastError);
    try {
      fs.writeFileSync(promptFile, promptText, 'utf8');
    } catch (_err) {
      /* prompt 落盘失败不影响执行 */
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, error: '审批 LLM 评审超时（>5min）', timedOut: true };
    }
    let res;
    try {
      res = await withApprovalTimeout(
        runner({ cfg, demand, rule, roleCfg, promptText, promptFile, attempt, log }),
        remaining
      );
    } catch (err) {
      if (err && err.code === 'APPROVAL_TIMEOUT') {
        log(`#${demand.id} 审批 LLM 评审超时（>5min），转人工`);
        return { ok: false, error: err.message, timedOut: true };
      }
      lastError = `评审执行异常：${err.message}`;
      log(`#${demand.id} 审批 LLM 评审异常（第 ${attempt} 次）：${err.message}`);
      if (attempt === 1) continue;
      return { ok: false, error: lastError };
    }

    if (!res || res.code !== 0 || res.timedOut || res.cancelled) {
      if (res && res.timedOut) {
        return { ok: false, error: '审批 LLM 评审超时（>5min）', timedOut: true };
      }
      lastError = `评审 CLI 执行失败（exit=${res ? res.code : 'unknown'}）`;
      log(`#${demand.id} 审批 LLM 评审失败（第 ${attempt} 次）：${lastError}`);
      if (attempt === 1) continue;
      return { ok: false, error: lastError };
    }

    lastOutput = String(res.output || '');
    const parsed = parseStructuredJson(lastOutput);
    const contractError = validateRoleContract('approval', parsed || {});
    if (contractError) {
      lastError = `LLM 输出非法 JSON：${contractError}`;
      log(
        `#${demand.id} 审批 LLM 输出不合规（${contractError}），${
          attempt === 1 ? '重试一次' : '转人工'
        }`
      );
      if (attempt === 1) continue;
      return { ok: false, error: lastError, invalidJson: true };
    }
    return { ok: true, parsed, attempts: attempt };
  }
  return { ok: false, error: lastError || '审批 LLM 评审失败' };
}

function disableApproverRole(cfg, log) {
  try {
    const raw = loadRaw();
    const profile = raw && raw.profiles && raw.profiles[cfg.name];
    if (!profile) return false;
    profile.pipeline_roles = profile.pipeline_roles || {};
    profile.pipeline_roles.approver = {
      ...(profile.pipeline_roles.approver || {}),
      enabled: false
    };
    saveRaw(raw);
    log(`[approval] 已自动关闭连接「${cfg.name}」的 approver.enabled`);
    return true;
  } catch (err) {
    log(`[approval] 自动关闭 approver.enabled 失败：${err.message}`);
    return false;
  }
}

/**
 * 执行一次审批（规则 → LLM 复核 → 批准/转人工 → 审计）
 * 可传 state 由 daemon 复用内存状态；不传则自行加载并落盘。
 */
async function runApprovalReview({
  cfg,
  api,
  demand,
  log = () => {},
  state: providedState = null,
  llmReview = null,
  timeoutMs = APPROVAL_LLM_TIMEOUT_MS,
  alert = sendAlert
}) {
  if (!demand || !demand.id) return { skipped: true, reason: 'no_demand' };
  const roleCfg = resolveRoleConfig(cfg, 'approver');
  if (!roleCfg || !roleCfg.enabled) return { skipped: true, reason: 'approver_disabled' };

  const state = providedState || loadState(cfg.name);
  state.queue = state.queue || {};
  const idKey = String(demand.id);
  const entry = state.queue[idKey] || (state.queue[idKey] = { id: demand.id });
  const idempotencyKey = approvalIdempotencyKey(demand);
  const prev = entry.approval;
  if (
    prev &&
    ['approved', 'escalated'].includes(prev.status) &&
    prev.key === idempotencyKey
  ) {
    return { skipped: true, reason: 'already_handled', approval: prev };
  }

  const dryRun = Boolean(roleCfg.dry_run);
  const attempts = Number(prev && prev.attempts ? prev.attempts : 0) + 1;
  const persist = () => {
    if (!providedState) saveState(cfg.name, state);
  };

  const emitAlert = (payload, { once = false } = {}) => {
    if (!payload || typeof alert !== 'function') return null;
    if (once && alert === sendAlert && recentAlert(cfg.name, payload.key, 360)) return null;
    return alert(cfg, payload);
  };

  const rule = classifyRisk(demand);
  entry.approval = {
    status: 'pending',
    level: rule.level,
    reasons: rule.reasons,
    attempts,
    dry_run: dryRun,
    key: idempotencyKey
  };
  persist();

  const finishEscalate = async (
    reasonsList,
    { level = rule.level, llm = null, suggestReject = false, alertOnce = false } = {}
  ) => {
    const reasons = (reasonsList || []).filter(Boolean);
    const tags = [TAGS.manual];
    if (suggestReject) tags.push(TAGS.suggestReject);
    const approval = {
      status: 'escalated',
      level,
      reasons,
      attempts,
      dry_run: dryRun,
      key: idempotencyKey,
      conditions: (llm && Array.isArray(llm.conditions) && llm.conditions) || [],
      suggested_reject: suggestReject,
      escalated_at: new Date().toISOString()
    };
    entry.approval = approval;
    persist();

    try {
      if (api && typeof api.addDemandTags === 'function') {
        await api.addDemandTags(demand.id, tags);
      }
    } catch (err) {
      log(`#${demand.id} 写入审批标签失败：${err.message}`);
    }

    if (!dryRun) {
      if (suggestReject && api && typeof api.addApprovalNote === 'function') {
        try {
          await api.addApprovalNote(demand.id, {
            approval_note: `AI 预审建议驳回：${reasons.join('；')}`.slice(0, 2000)
          });
        } catch (err) {
          if (!err || ![404, 405].includes(err.status)) {
            log(`#${demand.id} 写入建议驳回 approval_note 失败：${err.message}`);
          }
        }
      }
      try {
        if (api && typeof api.mentionAgent === 'function') {
          await api.mentionAgent(demand.id, {
            target_role: 'approver',
            message: `${suggestReject ? '建议驳回需求待人工审批' : '高风险需求待人工审批'}：${reasons.join(
              '；'
            )}`.slice(0, 1000),
            mention_type: 'approval'
          });
        }
      } catch (err) {
        log(`#${demand.id} @审批人失败：${err.message}`);
      }
    }

    recordApprovalDecision(cfg.name, {
      status: 'escalated',
      dry_run: dryRun,
      suggested_reject: suggestReject,
      vetoed: Boolean(
        llm &&
          (llm.veto === true ||
            (llm.risk_level && String(llm.risk_level).toLowerCase() !== 'low'))
      )
    });

    emitAlert(
      {
        level: 'warning',
        title: `#${demand.id} ${suggestReject ? '建议驳回待人工处理' : '高风险需求待人工审批'}`,
        message: reasons.join('；') || '转人工处理',
        demand_id: Number(demand.id),
        key: `approval_escalate:${demand.id}:${idempotencyKey}${dryRun ? ':dry' : ''}`
      },
      { once: alertOnce }
    );
    return { ok: true, status: 'escalated', level, reasons, approval, dry_run: dryRun };
  };

  // 退回后重新分析产生的 awaiting_approval：只转人工，避免驳回循环
  if (wasRejectedBefore(demand)) {
    log(`#${demand.id} 曾被退回重析，不再自动批准，转人工`);
    return finishEscalate(
      ['需求曾被退回重析，按规则不自动批准', ...rule.reasons],
      { level: rule.level === 'low' ? 'unknown' : rule.level }
    );
  }

  // 规则分级非低风险：直接转人工，不调用 LLM
  if (rule.level !== 'low' || !rule.autoApprove) {
    const suggestReject =
      Boolean(rule.signals.openQuestions) ||
      !rule.signals.hasAcceptanceCriteria ||
      (rule.level === 'unknown' && rule.reasons.some((r) => /验收标准|保守转人工/.test(r)));
    return finishEscalate(rule.reasons, { level: rule.level, suggestReject });
  }

  // 低风险候选：真实批准必须使用 approver 角色专用 Token
  const approverToken = String(roleCfg.token || '').trim();
  const tokenUsable = Boolean(approverToken && approverToken !== cfg.token);
  if (!dryRun && !tokenUsable) {
    log(`#${demand.id} 缺少 approver 角色专用 Token（禁止复用主 Token），转人工`);
    return finishEscalate(
      ['缺少 approver 角色专用 Token（禁止复用主 Token），无法自动批准', ...rule.reasons],
      { level: 'low', alertOnce: true }
    );
  }

  // LLM 复核（只能否决，不能把规则高风险升为低风险）
  const llmOut = await runLlmReview({
    cfg,
    demand,
    rule,
    roleCfg,
    log,
    llmReview,
    timeoutMs
  });
  if (!llmOut.ok) {
    log(`#${demand.id} 审批 LLM 复核失败：${llmOut.error}`);
    return finishEscalate([`LLM 复核失败：${llmOut.error}`, ...rule.reasons], {
      level: 'low',
      alertOnce: true
    });
  }

  const parsed = llmOut.parsed || {};
  const llmRisk = String(parsed.risk_level || '').toLowerCase();
  const llmReasons = Array.isArray(parsed.reasons)
    ? parsed.reasons.map((item) => String(item).trim()).filter(Boolean)
    : [];
  const conditions = Array.isArray(parsed.conditions)
    ? parsed.conditions.map((item) => String(item).trim()).filter(Boolean)
    : [];
  const veto = parsed.veto === true || (llmRisk && llmRisk !== 'low');
  const combinedReasons = [...rule.reasons, ...llmReasons];

  if (veto) {
    log(
      `#${demand.id} LLM 复核否决（veto=${parsed.veto}, risk_level=${
        parsed.risk_level || '-'
      }），转人工`
    );
    return finishEscalate(
      [`LLM 复核否决（risk_level=${parsed.risk_level || 'unknown'}）`, ...llmReasons, ...rule.reasons],
      { level: llmRisk || 'unknown', llm: parsed }
    );
  }

  // dry_run：只写建议标签 + 告警，不调用 human_approve / mention
  if (dryRun) {
    const approval = {
      status: 'escalated',
      level: 'low',
      reasons: combinedReasons,
      attempts,
      dry_run: true,
      key: idempotencyKey,
      conditions,
      suggested_approval: true,
      approved_at: null
    };
    entry.approval = approval;
    persist();
    try {
      if (api && typeof api.addDemandTags === 'function') {
        await api.addDemandTags(demand.id, [TAGS.dryRunLow]);
      }
    } catch (err) {
      log(`#${demand.id} 写入 dry_run 审批标签失败：${err.message}`);
    }
    recordApprovalDecision(cfg.name, { status: 'escalated', dry_run: true });
    emitAlert(
      {
        level: 'info',
        title: `#${demand.id} AI 预审建议自动批准（dry_run）`,
        message: `低风险：${combinedReasons.join('；')}`.slice(0, 200),
        demand_id: Number(demand.id),
        key: `approval_dryrun:${demand.id}:${idempotencyKey}`
      },
      { once: true }
    );
    log(`#${demand.id} AI 预审完成（dry_run，建议自动批准）`);
    return { ok: true, status: 'escalated', level: 'low', reasons: combinedReasons, approval, dry_run: true };
  }

  // 批准前二次校验：必须是 awaiting_approval
  let latest = demand;
  try {
    if (api && typeof api.getDemand === 'function') {
      latest = (await api.getDemand(demand.id)) || demand;
    }
  } catch (_err) {
    latest = demand;
  }
  if (String(latest && latest.ai_stage) !== 'awaiting_approval') {
    log(
      `#${demand.id} 批准前二次校验未通过（ai_stage=${latest && latest.ai_stage}），跳过自动批准`
    );
    const approval = {
      status: 'failed',
      level: 'low',
      reasons: [`批准前阶段校验失败：ai_stage=${latest && latest.ai_stage}`],
      attempts,
      dry_run: false,
      key: idempotencyKey
    };
    entry.approval = approval;
    persist();
    recordApprovalDecision(cfg.name, { status: 'failed', dry_run: false });
    return { ok: false, status: 'failed', reason: 'not_awaiting_approval', approval };
  }

  const approvalNote = buildApprovalNote({ rule, review: parsed, reasons: combinedReasons, conditions });
  const approverApi = new WepivotApi({ ...cfg, token: approverToken });
  let approveRes = null;
  try {
    approveRes = await approverApi.humanApprove(demand.id, { approval_note: approvalNote });
  } catch (err) {
    const status = err && err.status;
    log(`#${demand.id} 自动批准调用失败（HTTP ${status || 0}）：${err.message}`);
    if (status === 403) {
      const failures = Number(state.approval_403_failures || 0) + 1;
      state.approval_403_failures = failures;
      if (failures >= APPROVER_403_DISABLE_THRESHOLD) {
        disableApproverRole(cfg, log);
        emitAlert(
          {
            level: 'error',
            title: `approver Token 连续 ${failures} 次 403，已自动关闭 AI 自动审批`,
            message: `连接「${cfg.name}」approver Token 权限无效，已自动关闭 approver.enabled，请更新 Token 后重新启用`,
            key: `approval_403_disabled:${cfg.name}`
          },
          { once: true }
        );
      }
      return finishEscalate([`approver Token 无权限（HTTP 403）：${err.message}`, ...rule.reasons], {
        level: 'low',
        alertOnce: true
      });
    }
    if (status === 409 || status === 422) {
      return finishEscalate([`平台拒绝自动批准（HTTP ${status}）：${err.message}`, ...rule.reasons], {
        level: 'low',
        alertOnce: true
      });
    }
    return finishEscalate([`自动批准调用失败：${err.message}`, ...rule.reasons], {
      level: 'low',
      alertOnce: true
    });
  }

  state.approval_403_failures = 0;
  try {
    if (api && typeof api.addDemandTags === 'function') {
      await api.addDemandTags(demand.id, [TAGS.low]);
    }
  } catch (err) {
    log(`#${demand.id} 写入自动批准标签失败：${err.message}`);
  }

  const nextStage =
    (approveRes && approveRes.demand && approveRes.demand.ai_stage) || 'approved';
  if (nextStage) {
    entry.ai_stage = nextStage;
    entry.ai_stage_label = AI_STAGE_LABELS[nextStage] || nextStage;
  }
  const approval = {
    status: 'approved',
    level: 'low',
    reasons: combinedReasons,
    attempts,
    dry_run: false,
    key: idempotencyKey,
    approved_at: new Date().toISOString(),
    conditions,
    approval_note: approvalNote
  };
  entry.approval = approval;
  persist();
  recordApprovalDecision(cfg.name, { status: 'approved', dry_run: false });
  log(`#${demand.id} AI 预审自动批准成功（低风险）`);
  return { ok: true, status: 'approved', level: 'low', reasons: combinedReasons, approval, dry_run: false };
}

module.exports = {
  runApprovalReview,
  runLlmReview,
  buildApprovalNote,
  approvalIdempotencyKey,
  APPROVAL_LLM_TIMEOUT_MS,
  TAGS
};
