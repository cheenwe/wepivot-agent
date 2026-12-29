// 通用多角色阶段执行器（StageRunner）：
// - 支持 qa_verify（QA 功能校验）、review（独立安全/架构复核）、merge_deploy（发版确认）、distill（知识蒸馏）、mention（@会诊）
// - 每个角色使用独立的 AgentToken（防自审 & 最小权限），共享同一需求专属 git worktree（feat/wepivot-<id>）
// - 复用 executeAgentCli：spawn 直连、实时日志流上报（runs/:run_id/logs）、租约心跳续租、结构化 JSON 解析与提交
'use strict';

const fs = require('fs');
const { WepivotApi } = require('../api');
const { resolveRoleConfig } = require('../config/loader');
const {
  executeAgentCli,
  runtimePromptPath,
  wrapUntrustedDemand,
  extractErrorSnippet,
  classifyFailure,
  getQuotaPause,
  setQuotaPause
} = require('./executor');
const { createWorktreeSandbox } = require('./worktree');
const { describeAgent, toReportFields } = require('./agent_identity');
const { buildExecutionChain, shouldFallbackToNextModel } = require('./model_router');
const { getNodeId, generateRunId } = require('../daemon/scheduler');
const { formatCorrections } = require('../tasks');
const { sendAlert } = require('../alerts');
const {
  HEADLESS_ENGINEERING_RULES,
  formatProjectChecklist,
  formatProposedChanges,
  formatAnsweredQuestions
} = require('./prompt_builder');

/** 从 CLI 输出中提取最后一个 JSON 代码块或裸 JSON 对象 */
function parseStructuredJson(output) {
  const text = String(output || '').trim();
  if (!text) return null;

  const fenced = Array.from(text.matchAll(/```json\s*([\s\S]*?)```/gi));
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(fenced[i][1].trim());
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_err) {
      /* continue */
    }
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (_err) {
      /* ignore */
    }
  }
  return null;
}

function buildRolePrompt({ stage, role, demand, injectedKnowledge, diffArtifacts, mention, rule, cfg = null }) {
  const untrusted = wrapUntrustedDemand(
    `标题：${demand.title || ''}\n\n描述：\n${demand.content || ''}`,
    'demand'
  );
  const planMd = String(demand.ai_analysis_markdown || '').trim();
  const changesBlock =
    Array.isArray(demand.ai_proposed_changes) && demand.ai_proposed_changes.length
      ? formatProposedChanges(demand.ai_proposed_changes)
      : '';
  const answeredQuestions = formatAnsweredQuestions(demand);
  const correctionsText = formatCorrections(demand);
  const projectChecklist = formatProjectChecklist(cfg);
  const knowledgeList = Array.isArray(injectedKnowledge && injectedKnowledge.items)
    ? injectedKnowledge.items
    : Array.isArray(injectedKnowledge)
      ? injectedKnowledge
      : [];

  // Prefix-Cache 友好排列：完全静态的角色职责与 JSON 输出契约放最顶部，动态需求/清单/Diff 放最底部
  const staticTop = [
    `# WePivot 多 Agent 协同任务（角色：${role} / 阶段：${stage}）`,
    '',
    '## 核心工程红线（无头模式专用）',
    HEADLESS_ENGINEERING_RULES,
    ''
  ];

  if (stage === 'qa_verify') {
    staticTop.push(
      '## 你的唯一职责（QA 功能校验）',
      '1. 严格对照「已批准实施方案」「拟改造清单」与真实业务代码 Diff，重点核查：全入口功能闭环、前后端接口参数/校验/事务一致性、界面枚举与布局展示、既有人工字段防误覆盖，并在当前工作区真实运行相关语法检查或单元测试。',
      '2. 只关注真实代码功能完整性、边界条件与自动化测试通过情况；禁止对代码风格吹毛求疵。若因无 GUI 浏览器无法进行手工点击验收，仅在 `checklist` 或 `summary` 注明环境限制，不得仅因此驳回已通过静态检查与代码核验的正确实现。',
      '3. 若下方 Diff 出现截断提示，必须在当前工作区直接执行 `git diff <base>...HEAD -- <file>` 逐文件核查清单里的每一项，严禁仅因内联 Diff 截断而误判“未实现/漏改”。',
      '4. 在回答末尾**必须**输出一个合法的 ```json 代码块，格式如下：',
      '```json',
      '{',
      '  "decision": "passed 或 rejected",',
      '  "summary": "一句话验收结论",',
      '  "test_summary": "执行的测试命令与结果摘要",',
      '  "checklist": [{"item": "验收项", "passed": true}],',
      '  "issues": [{"file": "路径", "detail": "具体缺失或失败说明"}]',
      '}',
      '```'
    );
  } else if (stage === 'review') {
    staticTop.push(
      '## 你的唯一职责（独立安全与架构复核）',
      '1. 遵循「改善即批准（improve-to-approve）」原则：仅在存在安全红线问题、架构硬伤或阻塞性 Bug 时打回；非阻塞优化项写入 suggestions 并放行。',
      '2. 逐项核对 6 项安全红线：`uid_from_session`, `auth_middleware`, `sql_parameterized`, `no_hardcoded_secrets`, `input_boundary_validated`, `resource_ownership_checked`。',
      '3. 若下方 Diff 出现截断提示，必须在当前工作区用 `git diff <base>...HEAD -- <file>` 核对未展示文件后再下结论。',
      '4. 在回答末尾**必须**输出一个合法的 ```json 代码块，格式如下：',
      '```json',
      '{',
      '  "security_checks": {',
      '    "uid_from_session": true,',
      '    "auth_middleware": true,',
      '    "sql_parameterized": true,',
      '    "no_hardcoded_secrets": true,',
      '    "input_boundary_validated": true,',
      '    "resource_ownership_checked": true',
      '  },',
      '  "blocking_issues": [{"file": "路径", "summary": "阻塞问题描述"}],',
      '  "suggestions": ["非阻塞改进建议"]',
      '}',
      '```'
    );
  } else if (stage === 'merge_deploy') {
    staticTop.push(
      '## 你的唯一职责（发版最终核验与确认）',
      '1. 核对 QA 验收结果、独立 Review 结论与 CI 状态均已通过，整理简明发版说明与回滚预案。',
      '2. QA 与 Review 均已通过且无阻塞门禁问题时，必须输出 `decision: "confirmed"`；仅在存在未解决的阻塞问题时才输出 `rejected`。',
      '3. 在回答末尾**必须**输出一个合法的 ```json 代码块，格式如下：',
      '```json',
      '{',
      '  "decision": "confirmed 或 rejected",',
      '  "release_note": "发版变更摘要与回滚建议",',
      '  "deploy_url": ""',
      '}',
      '```'
    );
  } else if (stage === 'distill') {
    staticTop.push(
      '## 你的唯一职责（交付后知识蒸馏）',
      '1. 提炼本次需求交付过程中最值得团队复用的 1 条工程经验、避坑点或架构约定。',
      '2. 在回答末尾**必须**输出一个合法的 ```json 代码块，格式如下：',
      '```json',
      '{',
      '  "title": "简明知识标题",',
      '  "category": "pitfall 或 pattern 或 architecture 或 convention",',
      '  "scope_level": "engineering",',
      '  "knowledge_dim": "experience",',
      '  "summary": "一句话核心结论",',
      '  "content_markdown": "详细背景、根因、正确做法与验证方式",',
      '  "confidence": 0.85',
      '}',
      '```'
    );
  } else if (stage === 'approval') {
    staticTop.push(
      '## 你的唯一职责（业务预审复核 / approver）',
      '1. 你是只读业务预审官：严禁修改任何代码、提交或调用平台开放接口。',
      '2. 依据下方「确定性规则分级结果」与需求原文、分析文档、拟改造清单复核风险；规则可批准，你只能否决（veto），不能把规则判为高风险的需求升为低风险。',
      '3. 只要存在业务、数据、权限、资金、安全、范围或验收标准方面的疑虑，必须输出 `"veto": true` 或非 low 的 `risk_level` 转人工。',
      '4. 在回答末尾**必须**输出一个合法的 ```json 代码块，格式如下：',
      '```json',
      '{',
      '  "veto": false,',
      '  "risk_level": "low",',
      '  "reasons": ["单模块前端文案，2 个文件，无 DB/权限/资金变更"],',
      '  "conditions": ["上线后回归该页面文案"]',
      '}',
      '```'
    );
  } else if (mention) {
    staticTop.push(
      '## 协作 @会诊请求',
      `- 发起方：${mention.from_agent_name || '协作Agent'}`,
      `- 类型：${mention.mention_type || 'consult'}`,
      `- 消息：${mention.message || ''}`,
      '',
      '请基于当前代码库给出简明、可执行的回复，并在末尾输出 ```json {"reply": "你的回复内容"} ```。'
    );
  }

  if (projectChecklist) staticTop.push('', projectChecklist);
  if (knowledgeList.length) {
    staticTop.push('', '## 平台强注入组织知识');
    knowledgeList.slice(0, 8).forEach((k) => {
      staticTop.push(`- **${k.title || k.category || '经验'}**：${String(k.summary || k.content_markdown || '').slice(0, 300)}`);
    });
  }

  const dynamicTail = [
    '',
    '## 当前动态任务上下文',
    `- 需求编号：${demand.code || `#${demand.id}`}（ID: ${demand.id}）`,
    `- 流水线模式：${demand.pipeline_mode || 'full'}`,
    `- 当前分支：${(demand.gitlab && demand.gitlab.branch) || demand.gitlab_branch || `feat/wepivot-${demand.id}`}`,
    '',
    untrusted.guardNote,
    untrusted.wrapped,
    ''
  ];

  if (stage === 'approval' && rule && typeof rule === 'object') {
    const ruleSignals = {
      level: rule.level,
      autoApprove: rule.autoApprove,
      reasons: rule.reasons || [],
      signals: rule.signals || {}
    };
    dynamicTail.push('## 确定性规则分级结果', '```json', JSON.stringify(ruleSignals, null, 2), '```', '');
  }

  if (answeredQuestions) {
    dynamicTail.push('## 待确认/已确认问题', answeredQuestions, '');
  }
  if (planMd) {
    dynamicTail.push('## 已批准实施方案', '', planMd.slice(0, 10000), '');
  }
  if (changesBlock) {
    dynamicTail.push('## 拟改造清单（含符号与行号定位）', changesBlock, '');
  }
  if (correctionsText) {
    dynamicTail.push('## 历史纠偏与打回记录', '', correctionsText, '');
  }
  if (diffArtifacts && (diffArtifacts.diff_stat || diffArtifacts.diff_patch || (Array.isArray(diffArtifacts.changed_files) && diffArtifacts.changed_files.length))) {
    const changedFiles = Array.isArray(diffArtifacts.changed_files) ? diffArtifacts.changed_files : [];
    const patchStr = String(diffArtifacts.diff_patch || '');
    const isTruncated = patchStr.includes('Diff 已截断') || patchStr.length > 16000;
    const baseBranch = (demand.gitlab && demand.gitlab.target_branch) || (cfg && cfg.base_branch) || 'main';
    dynamicTail.push('## 当前分支代码变更（Git Diff）');
    if (changedFiles.length) {
      dynamicTail.push(`- 完整改动文件列表（共 ${changedFiles.length} 个）：${changedFiles.map((f) => `\`${f}\``).join('、')}`);
    }
    if (isTruncated && ['qa_verify', 'review'].includes(stage)) {
      dynamicTail.push(
        '',
        `> **⚠ Diff 截断防误判提醒**：内联 Patch 仅展示部分内容（已超过上下文上限）。请务必直接在本地 worktree 执行 \`git diff ${baseBranch}...HEAD -- <file>\`（或直接读取对应文件）逐个核查上述改动文件清单中的每一项，**严禁仅因内联 Patch 未展示某个文件而判定为“漏改/未实现”**。`
      );
    }
    if (diffArtifacts.diff_stat || patchStr) {
      dynamicTail.push(
        '',
        '```diff',
        (diffArtifacts.diff_stat ? `${diffArtifacts.diff_stat}\n\n` : '') + patchStr.slice(0, 16000),
        '```',
        ''
      );
    }
  }

  return [...staticTop, ...dynamicTail].join('\n');
}

/**
 * 校验各角色阶段的结构化输出契约：缺失关键结论时不得默认通过/确认，避免空输出被误判为"通过"
 * @returns {string} 空串表示合规，否则返回失败原因
 */
function validateRoleContract(stage, parsed) {
  if (!parsed || typeof parsed !== 'object') return '未在输出中找到合法 JSON 契约';
  if (stage === 'qa_verify') {
    if (!['passed', 'rejected'].includes(parsed.decision)) {
      return 'QA 输出缺少 decision（passed / rejected）';
    }
  } else if (stage === 'review') {
    const checks = parsed.security_checks;
    if (!checks || typeof checks !== 'object' || Array.isArray(checks) || Object.keys(checks).length === 0) {
      return 'Review 输出缺少 security_checks（安全六项复核结果）';
    }
  } else if (stage === 'merge_deploy') {
    if (!['confirmed', 'rejected'].includes(parsed.decision)) {
      return 'Releaser 输出缺少 decision（confirmed / rejected）';
    }
  } else if (stage === 'approval') {
    if (typeof parsed.veto !== 'boolean') {
      return '审批输出缺少 veto（boolean）';
    }
    if (!parsed.risk_level || typeof parsed.risk_level !== 'string') {
      return '审批输出缺少 risk_level（low / medium / high）';
    }
  }
  return '';
}

const ROLE_STAGE_MAX_ATTEMPTS = 2;
const ROLE_RETRYABLE_FAILURES = new Set(['MODEL_API_ERROR', 'CLI_TIMEOUT']);

function extractContractBlock(promptText) {
  const matches = Array.from(String(promptText || '').matchAll(/```json\s*[\s\S]*?```/gi));
  return matches.length ? matches[matches.length - 1][0] : '';
}

/** 输出缺少末尾 JSON 契约时，复用上一次输出结论做一次低成本的契约修复 */
function buildContractRepairPrompt({ stage, role, contractError, previousOutput, originalPrompt }) {
  const contract = extractContractBlock(originalPrompt);
  const prev = String(previousOutput || '').trim();
  const lines = [
    `# 输出契约修复（角色：${role} / 阶段：${stage}）`,
    '',
    `上一次执行未产出合规的末尾 JSON 契约：${contractError}`,
    '请仅输出一个合法的 ```json 代码块，不要输出其他内容；字段必须完整、取值必须符合契约。'
  ];
  if (contract) {
    lines.push('', '要求的 JSON 契约格式：', contract);
  }
  if (prev.length >= 80) {
    lines.push('', '## 上一次输出摘录（据此补全最终 JSON 结论）', prev.slice(-5000));
  }
  return lines.join('\n');
}

/** 阶段失败后释放认领锁，避免后续重试因 409 被锁到租约过期才卡住 */
async function releaseStageClaim(roleApi, cfg, demandId, stage, role, log, reason) {
  if (!['qa_verify', 'review', 'merge_deploy'].includes(stage)) return;
  try {
    await roleApi.release(
      demandId,
      `[${role}/${stage}] 阶段执行失败，释放认领锁等待自动重试：${String(reason || '').slice(0, 150)}`
    );
    log(`#${demandId} [${role}/${stage}] 已释放阶段认领锁`);
  } catch (err) {
    log(`#${demandId} [${role}/${stage}] 释放阶段认领锁失败：${err.message}`);
  }
}

/**
 * 执行单个多角色流水线阶段（qa_verify / review / merge_deploy / distill / mention）
 */
async function runRoleStage(cfg, demandId, { stage, role, mention = null, log = () => {}, overrideModel = '' } = {}) {
  const roleCfg = resolveRoleConfig(cfg, role);
  const remotePolicy = (cfg && cfg.remote_ai_policy) || {};
  const isDeterministicRelease =
    stage === 'merge_deploy' &&
    roleCfg.deterministic !== false &&
    remotePolicy.deterministic_release !== false;

  if (!isDeterministicRelease && (!roleCfg || !roleCfg.enabled || !roleCfg.command)) {
    return { skipped: true, reason: `role_not_enabled:${role}` };
  }
  if (isDeterministicRelease && roleCfg && roleCfg.enabled === false) {
    return { skipped: true, reason: `role_not_enabled:${role}` };
  }

  const rawExecChain = isDeterministicRelease
    ? []
    : buildExecutionChain({
        cfg,
        stage,
        role,
        command: roleCfg.command,
        overrideModel,
        readOnly: ['review', 'distill'].includes(stage)
      });
  const unpausedChain = rawExecChain.filter((step) => !getQuotaPause(step.command));
  const execChain = unpausedChain.length ? unpausedChain : rawExecChain;

  if (!isDeterministicRelease && getQuotaPause(roleCfg.command) && unpausedChain.length === 0) {
    const quotaPause = getQuotaPause(roleCfg.command);
    log(`#${demandId} [${role}/${stage}] Provider（${quotaPause.key}）及全部备选 CLI 均暂停中，跳过认领`);
    return { skipped: true, reason: 'quota_paused', failure_category: 'QUOTA_EXCEEDED' };
  }

  const roleApi = new WepivotApi({ ...cfg, token: roleCfg.token || cfg.token });
  const runId = generateRunId();
  const startedAtIso = new Date().toISOString();
  const agentMeta = isDeterministicRelease
    ? { agent: 'deterministic', agent_label: '确定性门禁', agent_version: 'rule-v1', usage_source: 'unknown' }
    : describeAgent((execChain[0] && execChain[0].command) || roleCfg.command);
  const modelName = isDeterministicRelease ? 'rule-gate' : (overrideModel || roleCfg.model || agentMeta.agent || 'default');

  let demand = null;
  let injectedKnowledge = null;

  // 1. 认领阶段租约（distill 与 mention 不强制抢占主阶段锁）
  if (['qa_verify', 'review', 'merge_deploy'].includes(stage)) {
    try {
      const claimed = await roleApi.claimStage(demandId, {
        stage,
        agent_role: role,
        agent_name: `${cfg.label || cfg.name}:${role}`,
        lock_minutes: Math.max(15, Math.ceil((roleCfg.timeout_minutes || 15) * 1.5))
      });
      demand = (claimed && claimed.demand) || (await roleApi.getDemand(demandId));
      injectedKnowledge = claimed && claimed.injected_knowledge;
    } catch (err) {
      if (err && (err.status === 409 || err.status === 403 || err.status === 429)) {
        log(`#${demandId} [${role}/${stage}] 认领跳过（HTTP ${err.status}）：${err.message}`);
        return {
          skipped: true,
          status: err.status,
          handedToHuman: err.status === 429,
          reason: err.message
        };
      }
      throw err;
    }
  } else {
    demand = await roleApi.getDemand(demandId);
  }

  if (!demand) return { skipped: true, reason: 'demand_not_found' };

  // P1-1: 冗余 distill 跳过（若开启 skip_post_release_distill 且本需求无打回纠偏记录）
  if (
    stage === 'distill' &&
    remotePolicy.skip_post_release_distill === true &&
    (!Array.isArray(demand.corrections) || demand.corrections.length === 0)
  ) {
    log(`#${demandId} [${role}/distill] 无打回纠偏记录，按策略跳过重复蒸馏`);
    return { skipped: true, reason: 'skip_redundant_distill' };
  }

  // P1-1: 确定性 merge_deploy 门禁（0 LLM Token，核验 QA / Review / CI 三绿即直接确认发版）
  if (isDeterministicRelease) {
    const mode = String(demand.pipeline_mode || 'full');
    const qaOk = mode === 'fast' || demand.qa_status === 'passed' || demand.qa_status === 'skipped';
    const reviewVerdict = demand.review_report && demand.review_report.verdict;
    const reviewOk = !reviewVerdict || reviewVerdict === 'approved';
    const ciStatus = (demand.gitlab && demand.gitlab.pipeline_status) || '';
    const ciOk = !ciStatus || ['success', 'passed'].includes(String(ciStatus).toLowerCase());
    if (!qaOk || !reviewOk || !ciOk) {
      const reasons = [
        !qaOk ? `qa_status=${demand.qa_status || 'pending'}` : '',
        !reviewOk ? `review=${reviewVerdict}` : '',
        !ciOk ? `ci=${ciStatus}` : ''
      ].filter(Boolean);
      const reason = `确定性发版门禁未通过（${reasons.join('，')}），跳过自动发版`;
      log(`#${demandId} [${role}/merge_deploy] ${reason}`);
      await releaseStageClaim(roleApi, cfg, demandId, stage, role, log, reason);
      return { skipped: true, reason };
    }
    const skipDistill =
      remotePolicy.skip_post_release_distill === true &&
      (!Array.isArray(demand.corrections) || demand.corrections.length === 0);
    const releaseNote = `确定性发版门禁通过（mode=${mode}，qa=${demand.qa_status || 'skipped'}，review=${reviewVerdict || 'approved'}${ciStatus ? `，ci=${ciStatus}` : ''}），0 Token 自动确认`;
    const submitResult = await roleApi.submitRelease(demandId, {
      decision: 'confirmed',
      release_note: releaseNote,
      skip_distill: skipDistill
    });
    await roleApi.reportRun({
      run_id: runId,
      project_uuid: cfg.project_uuid || demand.project_uuid || '',
      demand_id: Number(demandId),
      node_id: getNodeId(),
      stage: 'merge_deploy',
      agent_role: role,
      status: 'succeeded',
      attempt: 1,
      model: 'rule-gate',
      duration_ms: 0,
      input_tokens: 0,
      output_tokens: 0,
      ...toReportFields(agentMeta),
      started_at: startedAtIso,
      finished_at: new Date().toISOString()
    }).catch(() => {});
    log(`#${demandId} [${role}/merge_deploy] ${releaseNote}`);
    return { ok: true, deterministic: true, runId, result: submitResult };
  }

  // 2. 上报 AgentRun 启动
  try {
    await roleApi.reportRun({
      run_id: runId,
      project_uuid: cfg.project_uuid || demand.project_uuid || '',
      demand_id: Number(demandId),
      node_id: getNodeId(),
      stage,
      agent_role: role,
      status: 'running',
      attempt: 1,
      model: modelName,
      ...toReportFields(agentMeta),
      started_at: startedAtIso
    });
  } catch (err) {
    log(`#${demandId} [${role}/${stage}] 上报 AgentRun(running) 失败：${err.message}`);
  }

  // 3. 复用需求专属 worktree，采集 diff 供 QA / Review / Release 检视
  let sandbox = null;
  let shouldCleanupWorktree = ['merge_deploy', 'distill'].includes(stage);
  let workDir = cfg.workspace || process.cwd();
  let diffArtifacts = { diff_stat: '', diff_patch: '', added_lines: 0, deleted_lines: 0 };

  try {
    if (cfg.workspace && ['qa_verify', 'review', 'merge_deploy', 'distill'].includes(stage)) {
      sandbox = createWorktreeSandbox({
        profile: cfg.name,
        demandId,
        workspace: cfg.workspace,
        baseBranch: (cfg.auto_implementation && cfg.auto_implementation.base_branch) || cfg.base_branch || '',
        preserveExistingBranch: true,
        worktreeLinks: (cfg.auto_implementation && cfg.auto_implementation.worktree_links) || [],
        worktreeCopy: (cfg.auto_implementation && cfg.auto_implementation.worktree_copy) || [],
        repoAllowlist: (cfg.auto_implementation && cfg.auto_implementation.worktree_repos) || [],
        log
      });
      if (sandbox && sandbox.enabled) {
        workDir = sandbox.sandboxDir;
        diffArtifacts = sandbox.collectDiff();
      }
    }

    // 3.5 QA / Review 前置空 Diff 拦截：分支无非 .wepivot 真实业务代码改动时直接短路，避免空耗 CLI Token
    if (
      ['qa_verify', 'review'].includes(stage) &&
      sandbox &&
      sandbox.enabled &&
      Array.isArray(diffArtifacts.business_files) &&
      diffArtifacts.business_files.length === 0 &&
      (diffArtifacts.added_lines || 0) === 0 &&
      (diffArtifacts.deleted_lines || 0) === 0
    ) {
      const emptyReason = '当前特性分支无真实业务代码改动（仅含 .wepivot 元数据或为空分支），请重新实施并确认子仓库已提交';
      log(`#${demandId} [${role}/${stage}] ${emptyReason}`);
      let submitResult = null;
      if (stage === 'qa_verify') {
        submitResult = await roleApi.submitQa(demandId, {
          decision: 'rejected',
          summary: emptyReason,
          test_summary: '前置分支 Diff 检查失败：未检测到非 .wepivot 业务文件改动',
          checklist: [{ item: '分支业务代码变更检查', passed: false }],
          issues: [{ file: 'git-branch', detail: emptyReason }]
        }).catch(() => null);
      } else if (stage === 'review') {
        // Review 遇到空分支时同样走 rejected 打回编码自愈，而不是只报失败把阶段卡在锁里
        submitResult = await roleApi.submitReview(demandId, {
          security_checks: {
            uid_from_session: true,
            auth_middleware: true,
            sql_parameterized: true,
            no_hardcoded_secrets: true,
            input_boundary_validated: true,
            resource_ownership_checked: true
          },
          blocking_issues: [{ file: 'git-branch', summary: emptyReason }],
          suggestions: []
        }).catch(() => null);
      }
      await roleApi.reportRun({
        run_id: runId,
        project_uuid: cfg.project_uuid || demand.project_uuid || '',
        demand_id: Number(demandId),
        node_id: getNodeId(),
        stage,
        agent_role: role,
        status: 'failed',
        attempt: 1,
        model: modelName,
        duration_ms: 0,
        input_tokens: 0,
        output_tokens: 0,
        ...toReportFields({ ...agentMeta, agent: roleCfg.agent || agentMeta.agent }),
        failure_category: 'EMPTY_CODE_DIFF',
        error_snippet: emptyReason,
        started_at: startedAtIso,
        finished_at: new Date().toISOString()
      }).catch((err) => {
        log(`#${demandId} [${role}/${stage}] 上报 AgentRun(empty_diff) 失败：${err.message}`);
      });
      if (!submitResult) {
        await releaseStageClaim(roleApi, cfg, demandId, stage, role, log, emptyReason);
      }
      return { ok: false, failure_category: 'EMPTY_CODE_DIFF', error: emptyReason, result: submitResult };
    }

    // 4. 组装 Prompt 并拉起角色专属 CLI（契约缺失或瞬时失败时在同一轮内自动修复/重试）
    const promptText = buildRolePrompt({ stage, role, demand, injectedKnowledge, diffArtifacts, mention, cfg });
    const promptFile = runtimePromptPath(cfg, demandId, `${role}-${stage}-`);
    fs.writeFileSync(promptFile, promptText, 'utf8');

    let execRes = null;
    let parsed = {};
    let lastFailureCategory = '';
    let lastErrorSnippet = '';
    let contractError = '';
    let usedAttempts = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalDurationMs = 0;
    let activeCmd = (execChain[0] && execChain[0].command) || roleCfg.command;
    let activeStepModel = (execChain[0] && execChain[0].model) || overrideModel || roleCfg.model || '';
    let execIdx = 0;

    for (let attempt = 1; attempt <= Math.max(ROLE_STAGE_MAX_ATTEMPTS, execChain.length); attempt += 1) {
      usedAttempts = attempt;
      const step = execChain[Math.min(execIdx, execChain.length - 1)] || { command: activeCmd, model: activeStepModel };
      activeCmd = step.command || roleCfg.command;
      activeStepModel = step.model || '';
      const prevOutput = String((execRes && execRes.output) || '');
      const useContractRepair = attempt > 1 && Boolean(contractError);
      const attemptPrompt = useContractRepair
        ? buildContractRepairPrompt({ stage, role, contractError, previousOutput: prevOutput, originalPrompt: promptText })
        : promptText;
      fs.writeFileSync(promptFile, attemptPrompt, 'utf8');
      const stepAgentMeta = describeAgent(activeCmd);
      log(
        `#${demandId} [${role}/${stage}] 启动本地 CLI：${stepAgentMeta.agent_label}（cli=${step.cli || stepAgentMeta.agent}，model=${activeStepModel || 'default'}）${
          attempt > 1 ? (useContractRepair ? '（契约自愈重试）' : execIdx > 0 ? '（跨 CLI 降级重试）' : '（瞬时失败重试）') : ''
        }`
      );
      execRes = await executeAgentCli(cfg, {
        command: activeCmd,
        promptText: attemptPrompt,
        promptFile,
        demandId,
        workspace: workDir,
        timeoutMinutes: roleCfg.timeout_minutes || 15,
        timeoutMultiplier: roleCfg.timeout_multiplier || 2,
        idleTimeoutMinutes: roleCfg.idle_timeout_minutes || 10,
        logPrefix: `${role}-${stage}${attempt > 1 ? `-retry${attempt - 1}` : ''}`,
        overrideModel: activeStepModel,
        runId,
        stage,
        readOnly: ['review', 'distill'].includes(stage),
        onLogChunk: async (lines) => {
          await roleApi.pushRunLogs(runId, { lines });
        },
        onHeartbeat: async () => {
          if (['qa_verify', 'review', 'merge_deploy'].includes(stage)) {
            await roleApi.renewLease(demandId, { stage, extend_minutes: 15 });
          }
        }
      });
      totalDurationMs += Number(execRes.durationMs) || 0;
      totalInputTokens += (execRes.usage && execRes.usage.input_tokens) || 0;
      totalOutputTokens += (execRes.usage && execRes.usage.output_tokens) || 0;

      if (execRes.code !== 0 || execRes.timedOut || execRes.cancelled || execRes.leaseLost) {
        const cat = classifyFailure(execRes);
        const snippet = extractErrorSnippet(execRes.output);
        lastFailureCategory = cat;
        lastErrorSnippet = snippet || `exit=${execRes.code}`;
        if (cat === 'QUOTA_EXCEEDED' || cat === 'AUTH_ERROR') {
          setQuotaPause(activeCmd, snippet);
          const failedCli = step.cli || '';
          while (execIdx + 1 < execChain.length && execChain[execIdx + 1].cli === failedCli && failedCli) {
            execIdx += 1;
          }
        }
        if (
          execIdx + 1 < execChain.length &&
          shouldFallbackToNextModel({ timedOut: execRes.timedOut, code: execRes.code, failureCategory: cat, output: execRes.output })
        ) {
          execIdx += 1;
          log(`#${demandId} [${role}/${stage}] CLI 执行失败（${cat}），自动降级切换备选 CLI → ${execChain[execIdx].cli || 'fallback'}`);
          continue;
        }
        if (attempt < ROLE_STAGE_MAX_ATTEMPTS && ROLE_RETRYABLE_FAILURES.has(cat)) {
          log(`#${demandId} [${role}/${stage}] CLI 执行失败（${cat}），自动重试一次`);
          await new Promise((resolve) => setTimeout(resolve, 3000));
          continue;
        }
        break;
      }

      const candidate = parseStructuredJson(execRes.output) || {};
      const error = validateRoleContract(stage, candidate);
      if (!error) {
        parsed = candidate;
        contractError = '';
        lastFailureCategory = '';
        lastErrorSnippet = '';
        break;
      }
      contractError = error;
      lastFailureCategory = 'CONTRACT_INVALID';
      lastErrorSnippet = error;
      if (attempt < ROLE_STAGE_MAX_ATTEMPTS) {
        log(`#${demandId} [${role}/${stage}] 输出契约不合规（${error}），自动修复契约后重试`);
        continue;
      }
    }

    if (lastFailureCategory) {
      if (['AUTH_ERROR', 'QUOTA_EXCEEDED', 'BUDGET_EXCEEDED', 'CIRCUIT_BREAKER_TRIPPED', 'CLI_CONFIG_ERROR'].includes(lastFailureCategory)) {
        shouldCleanupWorktree = true;
      }
      const lastAgentMeta = (execRes && execRes.agent) || describeAgent(activeCmd) || agentMeta;
      if (lastFailureCategory === 'QUOTA_EXCEEDED') {
        const pause = setQuotaPause(activeCmd, lastErrorSnippet);
        if (pause.shouldAlert) {
          sendAlert(cfg, {
            level: 'error',
            title: `[${role}] 模型账户余额/额度不足（已暂停 ${pause.key} 30 分钟）`,
            message: `#${demandId} [${role}/${stage}] ${lastErrorSnippet || 'ACCOUNT_QUOTA'}`.slice(0, 220),
            demand_id: Number(demandId),
            key: `quota_exceeded:${pause.key}`
          });
        }
      } else if (lastFailureCategory === 'CLI_CONFIG_ERROR' || lastFailureCategory === 'AUTH_ERROR') {
        sendAlert(cfg, {
          level: 'error',
          title: `[${role}] ${lastFailureCategory === 'AUTH_ERROR' ? '鉴权失败' : '本地 CLI 配置错误'}`,
          message: `#${demandId} [${role}/${stage}] ${lastErrorSnippet || 'CLI 配置异常'}`.slice(0, 220),
          demand_id: Number(demandId),
          key: `${lastFailureCategory.toLowerCase()}:${role}:${cfg.name}`
        });
      }
      await roleApi.reportRun({
        run_id: runId,
        project_uuid: cfg.project_uuid || demand.project_uuid || '',
        demand_id: Number(demandId),
        node_id: getNodeId(),
        stage,
        agent_role: role,
        status: 'failed',
        attempt: usedAttempts,
        model: (execRes && execRes.model) || modelName,
        duration_ms: totalDurationMs,
        input_tokens: totalInputTokens,
        output_tokens: totalOutputTokens,
        ...toReportFields(lastAgentMeta),
        failure_category: lastFailureCategory,
        error_snippet: lastErrorSnippet,
        started_at: startedAtIso,
        finished_at: new Date().toISOString()
      }).catch((err) => {
        log(`#${demandId} [${role}/${stage}] 上报 AgentRun(failed) 失败：${err.message}`);
      });
      await releaseStageClaim(roleApi, cfg, demandId, stage, role, log, lastErrorSnippet);
      return { ok: false, failure_category: lastFailureCategory, error: lastErrorSnippet };
    }

    // 5. 解析结构化 JSON 并提交对应后端接口
    let submitResult = null;

    if (stage === 'qa_verify') {
      const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
      const decision = parsed.decision;
      submitResult = await roleApi.submitQa(demandId, {
        decision,
        summary: parsed.summary || (decision === 'passed' ? '功能校验通过' : '功能校验未通过'),
        test_summary: parsed.test_summary || '',
        checklist: Array.isArray(parsed.checklist) ? parsed.checklist : [],
        issues
      });
    } else if (stage === 'review') {
      submitResult = await roleApi.submitReview(demandId, {
        security_checks: parsed.security_checks,
        blocking_issues: Array.isArray(parsed.blocking_issues) ? parsed.blocking_issues : [],
        suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : []
      });
    } else if (stage === 'merge_deploy') {
      submitResult = await roleApi.submitRelease(demandId, {
        decision: parsed.decision,
        release_note: parsed.release_note || '经自动化核验通过，确认发版',
        deploy_url: parsed.deploy_url || ''
      });
    } else if (stage === 'distill') {
      // 平台契约：POST /knowledge/distill 必须携带 assets[]（仅有 demand_id/title 会被 422「assets 不能为空」拒绝）
      const distillAsset = {
        title: parsed.title || `${demand.code || `#${demandId}`} 交付经验沉淀`,
        category: parsed.category || 'pitfall',
        scope_level: parsed.scope_level || 'engineering',
        knowledge_dim: parsed.knowledge_dim || 'experience',
        summary: parsed.summary || '交付完成后自动蒸馏沉淀',
        content_markdown: parsed.content_markdown || String(execRes.output || '').slice(0, 4000),
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.8,
        tags: ['auto_distill', 'role_stage']
      };
      submitResult = await roleApi.distillKnowledge({
        demand_id: Number(demandId),
        ...(demand.trace_id ? { trace_id: demand.trace_id } : {}),
        stage: 'distill',
        complete_demand: true,
        assets: [distillAsset]
      });
    } else if (mention) {
      submitResult = await roleApi.mentionAgent(demandId, {
        target_role: mention.from_agent_name || 'analyst',
        mention_type: 'reply',
        message: parsed.reply || execRes.output.slice(0, 1500)
      });
    }

    const nextStage = submitResult && submitResult.demand && submitResult.demand.pipeline_stage;
    if (nextStage === 'handed_to_human' || nextStage === 'done') {
      shouldCleanupWorktree = true;
    }

    // 6. 上报 AgentRun 成功
    const actualAgentMeta = (execRes && execRes.agent) || describeAgent(activeCmd) || agentMeta;
    await roleApi.reportRun({
      run_id: runId,
      project_uuid: cfg.project_uuid || demand.project_uuid || '',
      demand_id: Number(demandId),
      node_id: getNodeId(),
      stage,
      agent_role: role,
      status: 'succeeded',
      attempt: usedAttempts,
      model: execRes.model || modelName,
      duration_ms: totalDurationMs,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      ...toReportFields(actualAgentMeta),
      started_at: startedAtIso,
      finished_at: new Date().toISOString()
    }).catch((err) => {
      log(`#${demandId} [${role}/${stage}] 上报 AgentRun(succeeded) 失败：${err.message}`);
    });

    log(`#${demandId} [${role}/${stage}] 执行完成（${Math.round(totalDurationMs / 1000)}s，尝试 ${usedAttempts} 次）`);
    return { ok: true, runId, result: submitResult };
  } finally {
    if (sandbox && sandbox.enabled && shouldCleanupWorktree) {
      sandbox.cleanup();
    }
  }
}

module.exports = {
  runRoleStage,
  parseStructuredJson,
  buildRolePrompt,
  validateRoleContract
};
