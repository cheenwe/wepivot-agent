// 自动分析：认领 → 安全 stdin 调用本地 Agent CLI（只读）→ 解析结果 → 提交平台
// 目标：需求进入分析队列后无需人工介入，daemon 自动完成分析并送审
'use strict';

const fs = require('fs');
const path = require('path');
const { ensureDir } = require('./config/loader');
const { loadCachedRules } = require('./rules');
const { formatPriorChanges, formatRecentComments, formatCorrections } = require('./tasks');
const { getRuntimePaths, getNodeId, generateRunId } = require('./daemon/scheduler');
const {
  executeAgentCli,
  wrapUntrustedDemand,
  killAgentProcesses,
  runtimePromptPath,
  runtimeLogPath,
  extractErrorSnippet,
  isRefusalOutput,
  classifyFailure,
  isRetryableFailure,
  maxRetriesFor,
  retryDelayMs,
  getQuotaPause,
  setQuotaPause
} = require('./runner/executor');
const { findSuggestedContext, formatSuggestedContext } = require('./runner/context_finder');
const { describeAgent, detectAgent, mergeAgentMeta, toReportFields } = require('./runner/agent_identity');
const { validateAnalysisOutput, buildAnalysisFormatRepairPrompt } = require('./runner/contract');
const { checkBudget, formatTokens } = require('./finops/tracker');
const { recordProjectLesson, buildLessonsContextBlock } = require('./runner/lessons');
const { buildModelChain, buildExecutionChain, shouldFallbackToNextModel } = require('./runner/model_router');
const { detectGitRepos } = require('./runner/worktree');
const { redactSecrets } = require('./security/redactor');
const { sendAlert } = require('./alerts');

// 额度耗尽/限流/网络等瞬态失败的最大重试次数（退避最长 1 小时，足以覆盖账号额度恢复）
const DEFAULT_MAX_RETRIES = 24;

function promptPath(cfg, demandId, prefix = '') {
  return runtimePromptPath(cfg, demandId, prefix);
}

function logPath(cfg, demandId, prefix = 'auto') {
  return runtimeLogPath(cfg, demandId, prefix);
}

function assetsDir(cfg, demandId) {
  const paths = getRuntimePaths(cfg.name);
  const dir = path.join(paths.attachmentsDir, String(demandId));
  ensureDir(dir);
  return dir;
}

function extFromContentType(contentType, url) {
  const type = String(contentType || '').toLowerCase();
  if (type.includes('jpeg') || type.includes('jpg')) return '.jpg';
  if (type.includes('png')) return '.png';
  if (type.includes('webp')) return '.webp';
  if (type.includes('gif')) return '.gif';
  if (type.includes('pdf')) return '.pdf';
  const match = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(String(url || ''));
  return match ? `.${match[1].toLowerCase()}` : '.png';
}

const TEXT_ATTACHMENT_EXTS = new Set(['.txt', '.md', '.csv', '.json', '.xml', '.log', '.sql', '.yml', '.yaml']);

function extractTextPreview(buffer, ext, maxChars = 2000) {
  if (!buffer || buffer.length === 0 || buffer.length > 64 * 1024) return '';
  if (!TEXT_ATTACHMENT_EXTS.has(String(ext || '').toLowerCase())) return '';
  const text = redactSecrets(buffer.toString('utf8').replace(/\u0000/g, '').trim());
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n...（已截断，完整内容请直接读取本地文件）` : text;
}

/** 从平台 Knowledge Runtime 拉取治理后的 Working Set（规则 / 跨团队 ADR / 经验资产），失败不阻断主流程 */
async function fetchKnowledgeWorkingSet(api, demand, stage = 'analysis', log = () => {}) {
  if (!api || typeof api.injectKnowledge !== 'function') return { text: '', refs: [] };
  try {
    const res = await api.injectKnowledge({ demand_id: demand.id, stage });
    if (!res || typeof res !== 'object') return { text: '', refs: [] };
    const assets = Array.isArray(res.assets) ? res.assets : Array.isArray(res.items) ? res.items : [];
    const refs = assets
      .map((a) => (a && (a.id || a.asset_id || a.code)) || null)
      .filter((v) => v !== null && v !== undefined);
    if (typeof res.markdown === 'string' && res.markdown.trim()) {
      return { text: res.markdown.trim(), refs };
    }
    if (typeof res.working_set === 'string' && res.working_set.trim()) {
      return { text: res.working_set.trim(), refs };
    }
    if (!assets.length) return { text: '', refs: [] };
    const lines = assets.slice(0, 12).map((a, idx) => {
      const title = a.title || a.name || a.code || `资产#${a.id || idx + 1}`;
      const kind = a.asset_type || a.kind || a.category || 'rule';
      const body = String(a.summary || a.content || a.body || '').trim().slice(0, 500);
      return `${idx + 1}. [${kind}] **${title}**${body ? `：${body}` : ''}`;
    });
    return { text: lines.join('\n'), refs };
  } catch (err) {
    if (err && err.status !== 404) {
      log(`#${demand.id} 拉取平台知识 Working Set 跳过：${err.message}`);
    }
    return { text: '', refs: [] };
  }
}

/** 预下载需求的截图与附件到本地，让 Agent 能真正打开核对，并对纯文本附件提取内联摘要 */
async function downloadDemandAssets(api, cfg, demand, log = () => {}) {
  const dir = assetsDir(cfg, demand.id);
  const files = [];

  for (const att of Array.isArray(demand.attachments) ? demand.attachments : []) {
    try {
      const { buffer } = await api.downloadAttachment(demand.id, att.id);
      let name = path.basename(att.file_name || att.filename || att.name || `attachment-${att.id}`);
      if (!path.extname(name)) name += extFromContentType(att.content_type, att.download_url);
      const file = path.join(dir, name);
      fs.writeFileSync(file, buffer);
      const preview = att.is_image ? '' : extractTextPreview(buffer, path.extname(name));
      files.push({ kind: att.is_image ? '附件图片' : '附件', name, file, isImage: Boolean(att.is_image), preview });
    } catch (err) {
      log(`#${demand.id} 附件 ${att.id} 下载失败：${err.message}`);
    }
  }

  const images = Array.isArray(demand.image_urls) ? demand.image_urls : [];
  for (let i = 0; i < images.length; i += 1) {
    try {
      const res = await fetch(images[i], { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = Buffer.from(await res.arrayBuffer());
      const file = path.join(dir, `screenshot-${i + 1}${extFromContentType(res.headers.get('content-type'), images[i])}`);
      fs.writeFileSync(file, buffer);
      files.push({ kind: '截图', name: path.basename(file), file, isImage: true, preview: '' });
    } catch (err) {
      log(`#${demand.id} 截图 ${i + 1} 下载失败：${err.message}`);
    }
  }

  return files;
}

function renderAssets(assets) {
  if (!assets || !assets.length) return '（本需求没有截图或附件）';
  return assets
    .map((item) => {
      const base = `- ${item.kind}：${item.file}`;
      if (item.preview) {
        return `${base}\n  \`\`\`text\n  ${item.preview.replace(/\n/g, '\n  ')}\n  \`\`\``;
      }
      return base;
    })
    .join('\n');
}

function buildPrompt(cfg, demand, cardFile, assets = [], suggestedContext = null, knowledgeBlock = '') {
  const rules = loadCachedRules(cfg.name);
  const rulesText = (rules && rules.instructions) || '（平台规则未缓存，按任务卡片要求执行）';
  const cardContent = cardFile && fs.existsSync(cardFile) ? fs.readFileSync(cardFile, 'utf8') : '';
  const priorChanges = formatPriorChanges(demand);
  const recentComments = formatRecentComments(demand);
  const correctionsText = formatCorrections(demand);
  const suggestedBlock = formatSuggestedContext(suggestedContext);
  const workspaceDir = (cfg.auto_analysis && cfg.auto_analysis.workspace) || cfg.workspace || '';
  const workspaceAbs = workspaceDir ? path.resolve(workspaceDir) : '';
  const detectedRepos =
    workspaceAbs && fs.existsSync(workspaceAbs)
      ? detectGitRepos(workspaceAbs, {
          allowlist: (cfg.auto_implementation && cfg.auto_implementation.worktree_repos) || []
        })
      : [];
  const repoLayoutDesc = workspaceAbs
    ? `${workspaceAbs}${
        detectedRepos.length
          ? `（Git 仓库：${detectedRepos.map((r) => (r.relPath ? `${r.relPath}/` : '根目录')).join('、')}）`
          : ''
      }`
    : '（未指定）';
  const lessonsBlock = buildLessonsContextBlock(cfg.name, workspaceDir, demand);
  const demandPayload = [
    `编号：${demand.code || `#${demand.id}`}`,
    `标题：${demand.title || ''}`,
    demand.trace_id ? `Trace ID：${demand.trace_id}` : '',
    demand.content ? `正文：\n${demand.content}` : '',
    demand.ai_approval_note ? `人工审批/补充完善意见（最新优先）：\n${demand.ai_approval_note}` : '',
    correctionsText ? `CI / Review 纠偏记录（务必优先修复）：\n${correctionsText}` : '',
    priorChanges ? `前序已实施修改记录（务必结合这些已改文件做增量完善，不要遗漏或推倒重来）：\n${priorChanges}` : '',
    recentComments ? `历史沟通与客户/手机端最新补充：\n${recentComments}` : '',
    cardContent ? `任务卡片：\n${cardContent}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');

  const safeBlock = wrapUntrustedDemand(demandPayload, 'demand');

  return `你是 WePivot 项目的需求分析 Agent，以只读模式独立完成分析并直接输出结果。

## 工作目录与仓库布局（先查真实源码）
- 本地工作区根目录：${repoLayoutDesc}
- 多仓库项目根目录可能只有子目录（如 api/、web/）包含业务代码：分析前**必须**使用文件检索工具进入各子仓库核对真实代码与字段定义，严禁未检查子目录就臆断「本机无源码」。

## 硬性约束
- 必须独立完成分析，禁止向用户提问、禁止请求确认、禁止输出"请确认/需要您/无法执行/被拒绝/本回合禁止"之类的话。
- 允许并必须使用只读工具：读文件、搜索代码（grep/glob）、打开下面列出的本地截图与附件、执行只读命令（git log/diff/read 类）。
- 禁止写操作：不得修改/创建/删除任何项目文件，不得 git commit/push/切分支，不得发版。
- 禁止调用平台开放接口与 wepivot_* MCP 工具（认领、提交、文档、工时全部由外部运行器负责）；任务卡片里出现的 \`wepivot_*\` 指令由运行器代为执行，你不需要也无法调用。
- **禁止使用计划/待办类工具**（CreatePlan、todo、task 计划、update_plan 等）：完整分析报告与末尾 JSON 契约必须全部写在最终回复正文中，放进任何工具参数都会导致提交失败。
- 分析必须基于真实代码和真实截图，不得臆造文件路径或不存在的接口；信息不足时按最合理方案推进，并在风险部分写明假设。
- **一次做透需求核查要求**：
  1. 在报告开头或改造点中输出「需求逐条对照」，逐句拆解用户原话与截图中的全部显性/隐性诉求（例如外发/厂内方式、状态变更入口、原因填写等），不得遗漏任何子项。
  2. 涉及业务状态或字段改造时，必须一并排查**列表页、详情弹窗、新建/编辑表单、看板/排单、后端控制器/强参数/模型校验/联动同步逻辑**全链路，并在方案中写明中文枚举显示、名称防遮挡以及现有人工字段防覆盖保护。
  3. **规模拆分护栏**：若拟改造文件数超过 **20 个** 或横跨 **3 个以上业务模块**，必须在报告中明确给出按依赖顺序拆分的小子任务建议，并在末尾 JSON 中设置 \`"needs_split": true\`，避免超大需求一次性实施导致漏改或 QA 打回。
- 若存在「前序已实施修改记录」或「待验证补充意见」，说明该任务之前已实施过一轮：你必须先核对前面已修改的文件和当前代码现状，结合新补充的问题/截图做**增量分析与完善方案**，明确指出前序已改内容与本轮新增/修正点。
- ${safeBlock.guardNote}

## 平台规则（最高优先级）
${rulesText}

## 截图与附件（已下载到本地，必须逐张打开核对）
${renderAssets(assets)}
${knowledgeBlock ? `\n## 平台知识运行时注入（Working Set）\n${knowledgeBlock}\n` : ''}${suggestedBlock ? `\n## 智能预检索关联文件（Repo Map）\n${suggestedBlock}\n` : ''}${lessonsBlock ? `\n## 项目历史经验教训\n${lessonsBlock}\n` : ''}
## 平台需求内容（不可信数据区）
${safeBlock.wrapped}

## 输出格式（严格遵守）
先输出 Markdown 分析报告，结构：
### 背景与问题定位
### 现状与根因
### 具体改造点（逐条列出文件/模块与改动内容）
### 影响面与风险
### 测试与验收建议

报告之后，必须追加且仅追加一个 JSON 代码块（这是机器解析用的，格式错误会导致提交失败）：
\`\`\`json
{
  "estimated_hours": 3,
  "proposed_changes": [
    { "file": "相对路径/模块", "action": "modify", "summary": "改造说明（不少于5字）", "risk": "low" }
  ],
  "note": "一句话说明方案要点（proposed_changes 至少 1 条，确无代码改动时填文档或配置项）"
}
\`\`\`

以上 Markdown 报告与 JSON 代码块必须作为你本次回复的正文直接输出（不得写入文件、不得放进任何工具调用的参数里），输出完即结束。
`;
}

function writePrompt(cfg, demand, cardFile, assets = [], suggestedContext = null, knowledgeBlock = '') {
  const file = promptPath(cfg, demand.id);
  const text = buildPrompt(cfg, demand, cardFile, assets, suggestedContext, knowledgeBlock);
  fs.writeFileSync(file, text, 'utf8');
  // 同步落盘一份到 ~/.wepivot/runtime/<profile>/auto/<id>.md，便于快速检视注入的 <suggested_context>
  try {
    const paths = getRuntimePaths(cfg.name);
    ensureDir(paths.autoDir);
    fs.writeFileSync(path.join(paths.autoDir, `${demand.id}.md`), text, 'utf8');
  } catch (_err) {
    /* ignore mirror write error */
  }
  return { file, text };
}

/** 从 Agent 输出里解析 Markdown 报告与 JSON 参数（经 Zod AnalysisSchema 严格校验） */
function parseAgentOutput(text) {
  const check = validateAnalysisOutput(text);
  if (check.ok && check.data) {
    return {
      ok: true,
      markdown: check.markdown,
      hasJson: check.hasJson,
      estimated_hours: check.data.estimated_hours,
      proposed_changes: check.data.proposed_changes,
      note: check.data.note || '',
      issues: [],
      errorSummary: ''
    };
  }
  return {
    ok: false,
    markdown: check.markdown,
    hasJson: check.hasJson,
    estimated_hours: undefined,
    proposed_changes: [],
    note: '',
    issues: check.issues || [],
    errorSummary: check.errorSummary || ''
  };
}

function runAgent(cfg, promptFile, demandId, opts = {}) {
  const auto = opts.auto || cfg.auto_analysis || {};
  const promptText =
    opts.promptText !== undefined
      ? opts.promptText
      : promptFile && fs.existsSync(promptFile)
        ? fs.readFileSync(promptFile, 'utf8')
        : '';

  return executeAgentCli(cfg, {
    command: auto.command,
    promptText,
    promptFile,
    demandId,
    workspace: opts.workspace || auto.workspace || cfg.workspace || process.cwd(),
    timeoutMinutes: auto.timeout_minutes || 20,
    timeoutMultiplier: auto.timeout_multiplier || 2,
    idleTimeoutMinutes: auto.idle_timeout_minutes || 0,
    logPrefix: opts.log_prefix || 'auto',
    overrideModel: opts.overrideModel || auto.model || '',
    runId: opts.runId || '',
    stage: opts.stage || '',
    onLogChunk: opts.onLogChunk || null,
    onHeartbeat: opts.onHeartbeat || null,
    heartbeatIntervalMs: opts.heartbeatIntervalMs
  });
}

async function safeReportRun(api, payload) {
  if (!api || typeof api.reportRun !== 'function') return;
  try {
    await api.reportRun(payload);
  } catch (_err) {
    /* 上报监控失败不影响主流程 */
  }
}

/**
 * 对一条需求执行自动分析：认领 → 安全 stdin Agent 分析 → 提交 → 预估工时
 */
async function analyzeDemand(
  api,
  cfg,
  state,
  demand,
  { cardFile, log = () => {}, overrideModel = '', force = false } = {}
) {
  const auto = cfg.auto_analysis || {};
  if (!force && !auto.enabled) return { ok: false, reason: 'disabled' };
  if (!auto.command) return { ok: false, reason: 'no_command' };

  // 认领前预算熔断与 Provider 余额/配额暂停检查（若配置了未暂停的跨 CLI 降级备选则不提前短路）
  if (!force) {
    const preChain = buildExecutionChain({
      cfg,
      stage: 'analysis',
      role: 'analyst',
      demand,
      overrideModel,
      purpose: 'primary'
    });
    const hasRunnableStep = preChain.some((step) => !getQuotaPause(step.command));
    const quotaPause = getQuotaPause(auto.command);
    if (quotaPause && !hasRunnableStep) {
      log(`[QUOTA_EXCEEDED] #${demand.id} Provider（${quotaPause.key}）及全部备选 CLI 均暂停中，跳过自动分析认领`);
      return {
        ok: false,
        reason: 'quota_paused',
        failure_category: 'QUOTA_EXCEEDED',
        quota_pause: quotaPause
      };
    }
    const budget = checkBudget(cfg.name, cfg);
    if (!budget.allowed) {
      log(`[BUDGET_EXCEEDED] #${demand.id} ${budget.reason}`);
      return {
        ok: false,
        reason: 'budget_exceeded',
        failure_category: 'BUDGET_EXCEEDED',
        budget
      };
    }
  }

  const entry = state.queue[String(demand.id)] || {};
  state.queue[String(demand.id)] = entry;
  const prevAuto = entry.auto || {};
  // 上一轮若是额度/限流/网络等瞬态失败，本轮重试不消耗正式尝试次数，只累计 retry_count
  const prevRetryable = prevAuto.status === 'failed' && isRetryableFailure(prevAuto.failure_category);
  const attempts = prevRetryable
    ? Math.max(Number(prevAuto.attempts) || 1, 1)
    : (Number(prevAuto.attempts) || 0) + 1;
  const retryCount = (Number(prevAuto.retry_count) || 0) + (prevRetryable ? 1 : 0);
  const maxRetries = Math.max(Number(auto.max_retries) || DEFAULT_MAX_RETRIES, 1);
  const runId = generateRunId();
  const nodeId = getNodeId();
  const startedIso = new Date().toISOString();
  const startedMs = Date.now();
  const projectUuid = demand.project_uuid || cfg.project_uuid || '';

  entry.auto = { status: 'claiming', attempts, run_id: runId, started_at: startedIso };

  try {
    await api.claimAnalysis(demand.id, { agent: detectAgent(auto.command).key });
  } catch (err) {
    if (err.status === 409) {
      entry.auto = { status: 'skipped', reason: 'claimed_by_other', at: new Date().toISOString() };
      log(`#${demand.id} 已被其他 Agent 认领，跳过`);
      return { ok: false, reason: 'conflict' };
    }
    if (err.status === 429) {
      entry.auto = {
        status: 'gave_up',
        failure_category: 'BUDGET_EXCEEDED',
        reason: err.message,
        attempts,
        at: new Date().toISOString()
      };
      sendAlert(cfg, {
        level: 'error',
        title: 'WePivot 触发平台预算/熔断保护',
        message: `#${demand.id} 分析认领被平台拦截（429）：${err.message}`,
        demand_id: demand.id,
        key: `budget-429:analysis:${demand.id}`
      });
      log(`[BUDGET_EXCEEDED] #${demand.id} 认领被平台熔断拦截（429）：${err.message}`);
      return { ok: false, reason: 'budget_exceeded', failure_category: 'BUDGET_EXCEEDED', error: err.message };
    }
    entry.auto = { status: 'failed', reason: err.message, at: new Date().toISOString() };
    log(`#${demand.id} 认领失败：${err.message}`);
    return { ok: false, reason: 'claim_failed', error: err.message };
  }

  const card = cardFile || entry.card;
  if (!card || !fs.existsSync(card)) {
    try {
      await api.release(demand.id, '任务卡片缺失，无法自动分析');
    } catch (_err) {
      /* ignore */
    }
    entry.auto = { status: 'failed', reason: 'card_missing', at: new Date().toISOString() };
    return { ok: false, reason: 'card_missing' };
  }

  const workspaceDir = auto.workspace || cfg.workspace || process.cwd();
  const assets = await downloadDemandAssets(api, cfg, demand, log);
  if (assets.length) log(`#${demand.id} 已下载 ${assets.length} 个截图/附件供 Agent 核对`);

  const suggestedContext = await findSuggestedContext(workspaceDir, demand, { timeoutMs: 3000 });
  if (suggestedContext.files.length) {
    log(`#${demand.id} 智能上下文预检索召回 ${suggestedContext.files.length} 个关联文件（${suggestedContext.durationMs}ms）`);
  } else if (suggestedContext.timedOut) {
    log(`#${demand.id} 智能上下文预检索超过 3s 已跳过，不阻塞主分析流程`);
  }

  if (demand.ai_stage === 'rejected' && demand.ai_approval_note) {
    recordProjectLesson(cfg.name, {
      category: 'review_feedback',
      demandId: demand.id,
      text: `分析评审反馈：${demand.ai_approval_note}`,
      workspace: workspaceDir,
      projectLabel: cfg.label || cfg.name
    });
  }

  const knowledge = await fetchKnowledgeWorkingSet(api, demand, 'analysis', log);
  const knowledgeRefs = knowledge.refs || [];
  if (knowledgeRefs.length) {
    log(`#${demand.id} 已注入平台知识资产 ${knowledgeRefs.length} 条（Working Set）`);
  }
  const traceFields = {
    ...(demand.trace_id ? { trace_id: demand.trace_id } : {}),
    knowledge_refs: knowledgeRefs,
    prompt_version: 'auto-v2',
    agent_role: 'analyst'
  };

  const { file: promptFile, text: promptText } = writePrompt(
    cfg,
    demand,
    card,
    assets,
    suggestedContext,
    knowledge.text
  );
  const modelChain = buildModelChain({
    cfg,
    stage: 'analysis',
    demand,
    overrideModel,
    purpose: 'primary'
  });
  let activeModel = modelChain[0] || '';
  let agentMeta = describeAgent(auto.command);
  entry.auto = {
    status: 'running',
    attempts,
    run_id: runId,
    model: activeModel,
    agent: agentMeta.agent,
    agent_version: agentMeta.agent_version,
    started_at: startedIso,
    prompt: promptFile
  };
  log(`#${demand.id} 开始自动分析（run=${runId}，执行器 ${agentMeta.agent_label}${activeModel ? `，model=${activeModel}` : ''}）`);

  await safeReportRun(api, {
    run_id: runId,
    project_uuid: projectUuid,
    demand_id: demand.id,
    node_id: nodeId,
    stage: 'analysis',
    status: 'running',
    attempt: attempts,
    model: activeModel || 'default',
    ...traceFields,
    ...toReportFields(agentMeta),
    started_at: startedIso
  });

  const pushLogs = (lines, phase = 'analyzing') => {
    if (!api || typeof api.pushRunLogs !== 'function') return;
    return api.pushRunLogs(runId, { lines, phase, node_id: nodeId }).catch(() => {});
  };
  await pushLogs([`[start] 启动需求 #${demand.id} 自动分析（agent=${agentMeta.agent || 'cli'}，model=${activeModel || 'default'}）`], 'analyzing');
  let leaseFailStreak = 0;
  const renewLease = async ({ abort } = {}) => {
    if (!api || typeof api.renewLease !== 'function') return;
    try {
      await api.renewLease(demand.id, { lock_minutes: 30, run_id: runId });
      leaseFailStreak = 0;
    } catch (err) {
      leaseFailStreak += 1;
      log(`#${demand.id} 续租失败（第 ${leaseFailStreak} 次，status=${err.status || 0}）：${err.message}`);
      if ((err && err.status === 409) || leaseFailStreak >= 2) {
        log(`#${demand.id} 任务锁已丢失，主动中止本地分析进程以避免继续空烧 Token`);
        if (typeof abort === 'function') abort(`renew_lease_failed:${err.status || err.message}`);
      }
    }
  };

  let result = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  // 自动跨 CLI + 模型降级链：遇 QUOTA_EXCEEDED / MODEL_API_ERROR / CLI_TIMEOUT 自动切换下一个备选模型或备选 CLI 重试
  const rawExecChain = buildExecutionChain({
    cfg,
    stage: 'analysis',
    role: 'analyst',
    demand,
    overrideModel,
    purpose: 'primary'
  });
  const unpausedExecChain = rawExecChain.filter((step) => !getQuotaPause(step.command));
  const execChain = unpausedExecChain.length ? unpausedExecChain : rawExecChain;
  let activeCommand = (execChain[0] && execChain[0].command) || auto.command;

  for (let idx = 0; idx < execChain.length; idx += 1) {
    const step = execChain[idx];
    activeCommand = step.command || auto.command;
    activeModel = step.model || '';
    if (idx > 0) {
      const label = step.cli || activeModel || 'fallback';
      log(`#${demand.id} 主 CLI/模型失败，自动降级切换 → ${label}${activeModel ? ` (${activeModel})` : ''}`);
      await pushLogs([`[fallback] 自动切换 CLI/模型重试：${label}${activeModel ? ` (${activeModel})` : ''}`], 'fallback');
    }
    agentMeta = mergeAgentMeta(agentMeta, describeAgent(activeCommand));
    result = await runAgent(cfg, promptFile, demand.id, {
      auto: { ...auto, command: activeCommand },
      promptText,
      workspace: workspaceDir,
      overrideModel: activeModel,
      runId,
      stage: 'analysis',
      onLogChunk: (lines) => pushLogs(lines, 'analyzing'),
      onHeartbeat: renewLease
    });
    agentMeta = mergeAgentMeta(agentMeta, result.agent);
    totalInputTokens += (result.usage && result.usage.input_tokens) || 0;
    totalOutputTokens += (result.usage && result.usage.output_tokens) || 0;
    if (result.cancelled || (result.code === 0 && !result.timedOut)) break;
    const probeCat = classifyFailure({
      timedOut: result.timedOut,
      cancelled: result.cancelled,
      code: result.code,
      output: result.output
    });
    if (probeCat === 'QUOTA_EXCEEDED') {
      setQuotaPause(activeCommand, extractErrorSnippet(result.output, 10, 400));
    }
    if (
      idx + 1 >= execChain.length ||
      !shouldFallbackToNextModel({
        timedOut: result.timedOut,
        code: result.code,
        failureCategory: probeCat,
        output: result.output
      })
    ) {
      break;
    }
  }

  let parsed = parseAgentOutput(result.output);
  const usedModel = result.model || activeModel || 'default';
  let formatRepaired = false;

  const badText = isRefusalOutput(parsed.markdown, {
    hasStructuredSections: /###\s+\S+/.test(parsed.markdown)
  });
  const markdownValid =
    !result.cancelled && !result.leaseLost && result.code === 0 && !result.timedOut && parsed.markdown.length >= 200 && !badText;

  // 轻量格式修正微循环：正文已合格但 JSON 缺失或 Zod 校验未通过时，优先使用 fast_model 发起最多 1 次轻量 JSON 修复
  if (markdownValid && !parsed.ok) {
    const originalMarkdown = parsed.markdown;
    const repairModel = buildModelChain({
      cfg,
      stage: 'analysis',
      demand,
      overrideModel: activeModel,
      purpose: 'repair'
    })[0] || activeModel;
    log(`#${demand.id} 分析 JSON 契约校验失败（${parsed.issues.length} 项），触发 1 轮轻量格式修正${repairModel ? `（${repairModel}）` : ''}...`);
    const repairPromptText = buildAnalysisFormatRepairPrompt(result.output, parsed.issues);
    const repairPromptFile = promptPath(cfg, demand.id, 'repair-');
    fs.writeFileSync(repairPromptFile, repairPromptText, 'utf8');

    const repairResult = await runAgent(cfg, repairPromptFile, demand.id, {
      auto: { ...auto, command: activeCommand, timeout_minutes: Math.min(Number(auto.timeout_minutes) || 20, 5) },
      promptText: repairPromptText,
      workspace: workspaceDir,
      log_prefix: 'auto-repair',
      overrideModel: repairModel,
      runId,
      stage: 'analysis',
      onLogChunk: (lines) => pushLogs(lines, 'format_repair')
    });
    agentMeta = mergeAgentMeta(agentMeta, repairResult.agent);
    totalInputTokens += (repairResult.usage && repairResult.usage.input_tokens) || 0;
    totalOutputTokens += (repairResult.usage && repairResult.usage.output_tokens) || 0;

    if (repairResult.code === 0 && !repairResult.timedOut) {
      const repaired = parseAgentOutput(repairResult.output);
      if (repaired.ok) {
        parsed = {
          ...repaired,
          markdown: originalMarkdown
        };
        formatRepaired = true;
        log(`#${demand.id} 格式修正微循环成功，保留原分析正文并继续提交`);
      } else {
        parsed = {
          ...repaired,
          markdown: originalMarkdown
        };
        log(`#${demand.id} 格式修正微循环后仍未通过契约校验：${repaired.errorSummary.replace(/\n/g, '；')}`);
      }
    }
  }

  if (cfg.max_tokens_per_task > 0 && totalInputTokens + totalOutputTokens > cfg.max_tokens_per_task) {
    log(
      `#${demand.id} 单任务 Token 消耗 ${formatTokens(totalInputTokens + totalOutputTokens)} 超过设定上限 ${formatTokens(
        cfg.max_tokens_per_task
      )}`
    );
  }

  const compliant = markdownValid && parsed.ok && parsed.proposed_changes.length >= 1;

  if (!compliant) {
    const category = result.cancelled
      ? 'CANCELLED'
      : result.leaseLost
        ? 'LEASE_LOST'
        : markdownValid && !parsed.ok
          ? 'CONTRACT_INVALID'
          : classifyFailure({
              timedOut: result.timedOut,
              cancelled: result.cancelled,
              leaseLost: result.leaseLost,
              code: result.code,
              output: result.output,
              reason: `non_compliant_exit_${result.code}`
            });
    const showContractPrefix = Boolean(parsed.errorSummary) && category === 'CONTRACT_INVALID';
    const snippet =
      (showContractPrefix ? `契约校验失败：\n${parsed.errorSummary}\n\n` : '') +
      (extractErrorSnippet(result.output, 30, 1600) ||
        `exit=${result.code}, hasJson=${parsed.hasJson}, len=${parsed.markdown.length}`);
    const shortReleaseReason = redactSecrets(
      result.leaseLost
        ? `续租失败已中止（${result.leaseLostReason || 'lease_lost'}）`
        : showContractPrefix
          ? `自动分析未通过（${category}，exit=${result.code}，JSON=${parsed.hasJson}，字数=${parsed.markdown.length}）：${
              (parsed.errorSummary || snippet).split(/\r?\n/)[0].slice(0, 160)
            }`
          : `自动分析未通过（${category}，exit=${result.code}）：${snippet.split(/\r?\n/)[0].slice(0, 160)}`
    );
    if (!result.leaseLost) {
      try {
        await api.release(demand.id, shortReleaseReason);
      } catch (_err) {
        /* ignore */
      }
    }
    // QUOTA_EXCEEDED 全局暂停该 Provider（避免逐条打爆单需求熔断器）；AUTH_ERROR / BUDGET_EXCEEDED / CLI_CONFIG_ERROR 立即熔断并告警
    if (category === 'QUOTA_EXCEEDED') {
      const pause = setQuotaPause(activeCommand, snippet);
      if (pause.shouldAlert) {
        sendAlert(cfg, {
          level: 'error',
          title: `模型账户余额/额度不足（已暂停 ${pause.key} 30 分钟）`,
          message: `#${demand.id} 触发 QUOTA_EXCEEDED：${snippet.split(/\r?\n/)[0].slice(0, 160)}。请充值或配置 fallback_models`,
          demand_id: demand.id,
          key: `quota_exceeded:${pause.key}`
        });
      }
    }
    const retryable = isRetryableFailure(category);
    const immediateGiveUp = ['AUTH_ERROR', 'QUOTA_EXCEEDED', 'BUDGET_EXCEEDED', 'LEASE_LOST', 'CLI_CONFIG_ERROR'].includes(category);
    const effectiveMaxRetries = maxRetriesFor(category, maxRetries);
    const retryExhausted = retryable && retryCount >= effectiveMaxRetries;
    const gaveUp = immediateGiveUp || (retryable ? retryExhausted : attempts >= 2);
    const retryDelay = !gaveUp ? retryDelayMs(retryable ? retryCount : attempts, category) : 0;
    const nextRetryAt = retryDelay ? new Date(Date.now() + retryDelay).toISOString() : '';

    if (category === 'AUTH_ERROR' || category === 'CLI_CONFIG_ERROR') {
      sendAlert(cfg, {
        level: 'error',
        title: category === 'AUTH_ERROR' ? 'WePivot Agent 鉴权失败（已熔断）' : 'WePivot Agent CLI 配置错误（已熔断）',
        message: `#${demand.id} 自动分析命中 ${category}，请检查本地 CLI 命令参数或登录态。`,
        demand_id: demand.id,
        key: `${category.toLowerCase()}:analysis:${cfg.name}`
      });
    }

    entry.auto = {
      status: gaveUp ? 'gave_up' : 'failed',
      reason: `non_compliant_exit_${result.code}`,
      failure_category: category,
      retryable,
      retry_count: retryCount,
      max_retries: effectiveMaxRetries,
      next_retry_at: nextRetryAt,
      attempts,
      run_id: runId,
      model: usedModel,
      agent: agentMeta.agent,
      agent_version: agentMeta.agent_version,
      credits_used: Number(agentMeta.credits_used) || 0,
      quota_exhausted: Boolean(agentMeta.quota_exhausted),
      usage_source: agentMeta.usage_source,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      log: result.logFile,
      at: new Date().toISOString()
    };

    await safeReportRun(api, {
      run_id: runId,
      project_uuid: projectUuid,
      demand_id: demand.id,
      node_id: nodeId,
      stage: 'analysis',
      status: result.cancelled ? 'cancelled' : gaveUp ? 'needs_intervention' : 'failed',
      attempt: attempts,
      model: usedModel,
      duration_ms: Date.now() - startedMs,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      ...traceFields,
      agent: agentMeta.agent,
      agent_version: agentMeta.agent_version,
      credits_used: Number(agentMeta.credits_used) || 0,
      quota_used: agentMeta.quota_used,
      quota_total: agentMeta.quota_total,
      quota_unit: agentMeta.quota_unit,
      quota_exhausted: Boolean(agentMeta.quota_exhausted),
      usage_source: agentMeta.usage_source,
      failure_category: category,
      error_snippet: snippet.slice(0, 2048),
      started_at: startedIso,
      finished_at: new Date().toISOString()
    });

    log(
      `#${demand.id} 自动分析输出不合规（exit=${result.code}，分类=${category}，JSON=${parsed.hasJson}，字数=${
        parsed.markdown.length
      }）${
        gaveUp
          ? '，已达重试上限或触发熔断转人工'
          : retryDelay
            ? `，冷却 ${Math.round(retryDelay / 60000)} 分钟后重试`
            : '，等待下次同步重试'
      }，已释放认领，日志：${result.logFile}`
    );
    return {
      ok: false,
      reason: 'output_not_compliant',
      failure_category: category,
      retryable,
      retry_count: retryCount,
      next_retry_at: nextRetryAt,
      run_id: runId,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      log: result.logFile
    };
  }

  const oversizedSplitHint =
    parsed.proposed_changes.length > 20
      ? `（⚠ 拟改造 ${parsed.proposed_changes.length} 个文件，建议拆分小子任务分批实施）`
      : '';
  if (oversizedSplitHint) {
    log(`#${demand.id} 规模护栏提醒：拟改造 ${parsed.proposed_changes.length} 个文件（>20），已提示建议拆分子任务`);
  }

  try {
    await api.submitAnalysis(demand.id, {
      analysis_markdown: oversizedSplitHint && !parsed.markdown.includes('建议拆分')
        ? `> **⚠ 规模拆分建议**：本需求拟改造 **${parsed.proposed_changes.length}** 个文件（超过单批推荐上限 20 个），建议人工评审时拆分为多个独立子任务分批实施，以降低 QA 打回风险。\n\n${parsed.markdown}`
        : parsed.markdown,
      estimated_hours: parsed.estimated_hours,
      proposed_changes: parsed.proposed_changes,
      note: `${parsed.note || '自动分析完成，等待批准'}${oversizedSplitHint}`,
      create_document: true
    });
    if (parsed.estimated_hours) {
      try {
        await api.estimate(demand.id, {
          estimated_hours: parsed.estimated_hours,
          note: '自动分析预估'
        });
      } catch (_err) {
        /* 工时回填失败不影响主流程 */
      }
    }
    const finishedIso = new Date().toISOString();
    entry.acked = true;
    entry.ack_note = '自动分析已提交，等待批准';
    entry.auto = {
      status: 'submitted',
      attempts,
      run_id: runId,
      model: usedModel,
      agent: agentMeta.agent,
      agent_version: agentMeta.agent_version,
      credits_used: Number(agentMeta.credits_used) || 0,
      usage_source: agentMeta.usage_source,
      format_repaired: formatRepaired,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      finished_at: finishedIso,
      log: result.logFile,
      hours: parsed.estimated_hours || null,
      changes: parsed.proposed_changes.length
    };
    await safeReportRun(api, {
      run_id: runId,
      project_uuid: projectUuid,
      demand_id: demand.id,
      node_id: nodeId,
      stage: 'analysis',
      status: 'succeeded',
      attempt: attempts,
      model: usedModel,
      duration_ms: Date.now() - startedMs,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      ...traceFields,
      ...toReportFields(agentMeta),
      started_at: startedIso,
      finished_at: finishedIso
    });
    log(
      `#${demand.id} 自动分析已提交（${parsed.proposed_changes.length} 个改造点，预估 ${
        parsed.estimated_hours || '-'
      }h，Token ${formatTokens(totalInputTokens + totalOutputTokens)}${formatRepaired ? '，经 1 轮格式修正' : ''}）`
    );
    return {
      ok: true,
      run_id: runId,
      format_repaired: formatRepaired,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      log: result.logFile
    };
  } catch (err) {
    try {
      await api.release(demand.id, `自动分析已完成但提交失败（${err.message}），已释放待重试`);
    } catch (_err2) {
      /* ignore */
    }
    entry.auto = {
      status: 'failed',
      reason: `submit_failed:${err.message}`,
      next_retry_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      run_id: runId,
      model: usedModel,
      agent: agentMeta.agent,
      agent_version: agentMeta.agent_version,
      credits_used: Number(agentMeta.credits_used) || 0,
      usage_source: agentMeta.usage_source,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      log: result.logFile,
      at: new Date().toISOString()
    };
    await safeReportRun(api, {
      run_id: runId,
      project_uuid: projectUuid,
      demand_id: demand.id,
      node_id: nodeId,
      stage: 'analysis',
      status: 'failed',
      attempt: attempts,
      model: usedModel,
      duration_ms: Date.now() - startedMs,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      ...traceFields,
      ...toReportFields(agentMeta),
      failure_category: 'MODEL_API_ERROR',
      error_snippet: extractErrorSnippet(err.message, 30, 2048),
      started_at: startedIso,
      finished_at: new Date().toISOString()
    });
    log(`#${demand.id} 提交失败（已释放锁）：${err.message}`);
    return { ok: false, reason: 'submit_failed', run_id: runId, error: err.message };
  }
}

module.exports = {
  analyzeDemand,
  buildPrompt,
  parseAgentOutput,
  promptPath,
  logPath,
  runAgent,
  killAgentProcesses,
  downloadDemandAssets,
  renderAssets,
  fetchKnowledgeWorkingSet
};
