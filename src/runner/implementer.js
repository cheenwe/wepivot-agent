// 自动实施：认领 → git worktree 隔离沙箱 → 安全 stdin 调用 Agent CLI → 验证门禁与 2 轮内循环自愈 → 提交并清理 worktree → 回传平台
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadCachedRules } = require('../rules');
const {
  formatPriorChanges,
  formatRecentComments,
  formatCorrections,
  normalizeDemandTags,
  implementationRoundOfTag,
  nextImplementationRoundTag
} = require('../tasks');
const { runAgent, promptPath, downloadDemandAssets, renderAssets, fetchKnowledgeWorkingSet } = require('../auto');
const { getNodeId, generateRunId } = require('../daemon/scheduler');
const {
  wrapUntrustedDemand,
  extractErrorSnippet,
  classifyFailure,
  isRetryableFailure,
  maxRetriesFor,
  retryDelayMs,
  getQuotaPause,
  setQuotaPause
} = require('./executor');
const { describeAgent, detectAgent, mergeAgentMeta, toReportFields } = require('./agent_identity');
const { createWorktreeSandbox, detectGitRepos } = require('./worktree');
const {
  validateImplementationOutput,
  buildImplementationFormatRepairPrompt,
  RESULT_FILE_REL
} = require('./contract');
const {
  HEADLESS_ENGINEERING_RULES,
  formatProjectChecklist,
  formatProposedChanges,
  formatAnsweredQuestions,
  ensureGitExclude
} = require('./prompt_builder');
const { prepareAssetsForCli, cleanupStagedAssets } = require('./vision');
const { checkBudget, formatTokens } = require('../finops/tracker');
const { evaluatePolicyGate } = require('./policy_gate');
const { buildModelChain, buildExecutionChain, shouldFallbackToNextModel } = require('./model_router');
const {
  recordProjectLesson,
  buildLessonsContextBlock,
  captureImplementationEvolution
} = require('./lessons');
const { redactSecrets } = require('../security/redactor');
const { sendAlert } = require('../alerts');

const PUBLIC_FALLBACK = '本地开发与自测已完成，进入测试验证环节。';
const MAX_TEST_DETAIL = 300;
const DEFAULT_MAX_VERIFY_REPAIRS = 2;
// 额度耗尽/限流/网络等瞬态失败的最大重试次数，独立于实施失败次数
const DEFAULT_MAX_RETRIES = 24;

function extractLastLines(text, maxLines = 100) {
  return String(text || '')
    .trim()
    .split(/\r?\n/)
    .slice(-maxLines)
    .join('\n');
}

function buildImplementationPrompt(cfg, demand, _cardFile, assets = [], knowledgeBlock = '') {
  const changes = formatProposedChanges(demand.ai_proposed_changes);
  const priorChanges = formatPriorChanges(demand);
  const recentComments = formatRecentComments(demand);
  const correctionsText = formatCorrections(demand);
  const answeredQuestions = formatAnsweredQuestions(demand);
  const projectChecklist = formatProjectChecklist(cfg);
  const workspaceDir = (cfg.auto_implementation && cfg.auto_implementation.workspace) || cfg.workspace || '';
  const detectedRepos =
    workspaceDir && fs.existsSync(workspaceDir)
      ? detectGitRepos(path.resolve(workspaceDir), {
          allowlist: (cfg.auto_implementation && cfg.auto_implementation.worktree_repos) || []
        })
      : [];
  const repoLayoutLine = detectedRepos.length
    ? `当前工作区包含 Git 子仓库：${detectedRepos.map((r) => (r.relPath ? `${r.relPath}/` : '根目录')).join('、')}`
    : '';
  const lessonsBlock = buildLessonsContextBlock(cfg.name, workspaceDir, demand);

  const demandBody = [
    `编号：${demand.code || `#${demand.id}`}`,
    `标题：${demand.title || ''}`,
    demand.trace_id ? `Trace ID：${demand.trace_id}` : '',
    `正文：${demand.content || '（无正文，见分析与附件）'}`,
    demand.ai_approval_note ? `人工审批与补充完善意见：${demand.ai_approval_note}` : '',
    answeredQuestions ? `人工已确认的问题：\n${answeredQuestions}` : '',
    correctionsText ? `CI / Review 纠偏记录（本轮必须优先修复）：\n${correctionsText}` : '',
    priorChanges ? `前序已实施变更（增量完善必读，请基于这些已改文件继续完善）：\n${priorChanges}` : '',
    recentComments ? `最近沟通与客户/手机端补充说明：\n${recentComments}` : ''
  ]
    .filter(Boolean)
    .join('\n\n');

  const safeBlock = wrapUntrustedDemand(demandBody, 'demand');

  // Prefix-Cache 友好排列：静态指令与输出契约置顶，半静态知识与经验居中，动态需求/清单/分析置底
  return `你是 WePivot 项目的实施 Agent，需要直接在当前工作目录中完成代码改造并自测，禁止只输出方案。

## 核心工程红线（无头模式专用）
${HEADLESS_ENGINEERING_RULES}

## 硬性约束
- 必须在当前工作目录真实修改代码文件；只输出方案或示例代码视为未完成。
- 严格按下方「已批准的改造清单」逐条落实，确因技术原因无法执行时在实施说明里写明原因，不得静默跳过。
- 禁止向用户提问、禁止输出"请确认/需要您/无法执行/本回合禁止"等推诿话术。
- 允许并必须使用本地工具：读文件、搜索代码、打开暂存到工作区的截图与附件、执行构建/测试命令。
- 禁止 git commit / git push / 切换分支 / 打 tag / 发版（提交由外部 worktree 运行器托管），禁止改动 CI 与部署密钥。
- 禁止在临时 git worktree 中执行 \`pnpm install\` / \`npm install\` / \`yarn install\`（\`node_modules\` 已从主仓库软链共享）。
- 禁止修改数据库结构，除非批准清单明确要求迁移；不得写占位实现、mock 通过或注释掉校验。
- **交付前通用自查清单**：
  1. **全入口闭环**：同步检查列表、详情、编辑表单与后端控制器/强参数/模型校验/事务一致性，避免界面直接暴露内部英文枚举值或新元素挤压主标题。
  2. **数据防误覆盖**：自动同步或联动更新既有记录时只写目标字段白名单，严禁覆盖人工修改值。
  3. **测试记录规范**：\`tests\` 数组中**只放真实执行通过的检查项（\`passed: true\`）**；因无 GUI 浏览器未执行的手工点击验证写进正文「风险与后续」。

## 输出格式（严格遵守）
先输出 Markdown 实施说明（### 实施内容 / ### 改动文件 / ### 测试与验证 / ### 风险与后续），随后追加且仅追加一个 \`\`\`json 代码块（也可额外写入 \`${RESULT_FILE_REL}\` 防止长文转义出错）：
\`\`\`json
{
  "implementation_summary": "改了什么、为什么（不少于 50 字）",
  "public_note": "面向客户的简短说明，禁止出现源码文件路径、表结构、密钥（允许中文如 上传/下载）",
  "actual_hours": 1,
  "files_changed": ["相对路径"],
  "tests": [
    { "name": "语法检查", "command": "实际执行的命令", "passed": true, "status": "pass", "detail": "关键输出" }
  ],
  "lessons_learned": [
    {
      "text": "本次实施/排错提炼的一句话可复用工程经验（禁止含密钥或客户隐私；若无可省略）",
      "scope": "project 或 global",
      "tags": ["rails", "vue"]
    }
  ]
}
\`\`\`
${projectChecklist ? `\n${projectChecklist}\n` : ''}${knowledgeBlock ? `\n## 平台知识运行时注入（Working Set）\n${knowledgeBlock}\n` : ''}${lessonsBlock ? `\n## 历史沉淀与跨项目反哺经验（自动进化库）\n${lessonsBlock}\n` : ''}
## 当前工作区与动态任务上下文
${repoLayoutLine ? `- ${repoLayoutLine}（请在对应子仓库真实改码）。\n` : ''}- ${safeBlock.guardNote}

### 截图与附件（已暂存至工作区，纯文本模型请参考视觉解析文字）
${renderAssets(assets)}

### 平台需求内容（不可信数据区）
${safeBlock.wrapped}

### 已批准的改造清单
${changes}

### 批准版分析（作为实施依据）
${demand.ai_analysis_markdown || '（平台未回传分析正文）'}
`;
}

/** 构造验证失败自愈提示词：携带压缩版需求目标、批准清单与改动文件，防止模型“失忆”回滚业务代码 */
function buildVerifyRepairPrompt(
  demand,
  failedItemOrList,
  repairRound,
  maxRounds,
  { changedFiles = [], diffStat = '' } = {}
) {
  const items = Array.isArray(failedItemOrList) ? failedItemOrList : [failedItemOrList].filter(Boolean);
  const linesPerItem = items.length > 1 ? 60 : 100;
  const failureBlocks = items
    .map((item, idx) => {
      const tail = extractLastLines(item.full_output || item.detail, linesPerItem);
      const header = items.length > 1 ? `### 失败命令 ${idx + 1}：\`${item.command}\`` : `## 失败的验证命令\n\`${item.command}\``;
      return `${header}\n\`\`\`text\n${tail}\n\`\`\``;
    })
    .join('\n\n');
  const goalLines = [
    `- 需求：${demand.code || `#${demand.id}`}「${demand.title || ''}」`,
    demand.content ? `- 核心目标：${String(demand.content).trim().slice(0, 800)}` : '',
    demand.ai_approval_note ? `- 审批要求：${String(demand.ai_approval_note).trim().slice(0, 400)}` : ''
  ].filter(Boolean);
  const changesBlock = Array.isArray(demand.ai_proposed_changes) && demand.ai_proposed_changes.length
    ? formatProposedChanges(demand.ai_proposed_changes)
    : '';
  const filesBlock = Array.isArray(changedFiles) && changedFiles.length
    ? changedFiles.slice(0, 30).map((f) => `- ${f}`).join('\n')
    : '';

  return `你是 WePivot 项目的实施自愈 Agent。你刚才为需求 ${demand.code || `#${demand.id}`}「${
    demand.title || ''
  }」修改的代码在本地验证门禁中失败了（共 ${items.length} 项失败），现在进入第 ${repairRound}/${maxRounds} 轮自动修复。

## 原需求与改动上下文（严禁遗忘业务目标）
${goalLines.join('\n')}
${changesBlock ? `\n### 已批准的改造清单\n${changesBlock}\n` : ''}${diffStat ? `\n### 当前改动统计（git diff --stat）\n\`\`\`text\n${String(diffStat).slice(0, 2000)}\n\`\`\`\n` : ''}${filesBlock ? `\n### 当前工作区已改动文件\n${filesBlock}\n` : ''}
${failureBlocks}

## 修复要求
1. 直接在当前工作目录一次性定位并修复上述全部失败验证命令对应的问题；**严禁通过回滚、删除或弱化刚才已实现的业务逻辑来让测试变绿**，严禁注释测试或伪造通过。
2. 修复后自行重新执行上述全部命令确认通过。
3. 禁止 git commit / git push / 切分支，禁止向用户提问。
4. 完成后输出简短修复说明，并在末尾附带更新后的 JSON 结果块（或写入 \`${RESULT_FILE_REL}\`，含 implementation_summary、public_note、actual_hours、files_changed、tests 与 lessons_learned）。
`;
}

function writeImplementationPrompt(cfg, demand, cardFile, assets = [], knowledgeBlock = '') {
  const file = promptPath(cfg, demand.id, 'impl-');
  const text = buildImplementationPrompt(cfg, demand, cardFile, assets, knowledgeBlock);
  fs.writeFileSync(file, text, 'utf8');
  return { file, text };
}

/** 从 Agent 输出或 .wepivot/result.json 里解析实施说明与 JSON 结果（经 Zod ImplementationSchema 校验） */
function parseImplementationOutput(text, { fallbackPassedTests = [], resultFilePath = '' } = {}) {
  const check = validateImplementationOutput(text, { fallbackPassedTests, resultFilePath });
  if (check.ok && check.data) {
    return {
      ok: true,
      markdown: check.markdown,
      hasJson: check.hasJson,
      implementation_summary: check.data.implementation_summary,
      public_note: check.data.public_note,
      actual_hours: check.data.actual_hours,
      files_changed: check.data.files_changed,
      lessons_learned: check.data.lessons_learned || [],
      tests: check.data.tests,
      issues: [],
      errorSummary: ''
    };
  }
  // 失败时仍尽量解析原始文本便于记录排查
  const raw = String(text || '');
  const blocks = [...raw.matchAll(/```json\s*([\s\S]*?)```/gi)];
  let meta = {};
  if (blocks.length) {
    try {
      meta = JSON.parse(blocks[blocks.length - 1][1]);
    } catch (_err) {
      meta = {};
    }
  }
  const tests = Array.isArray(meta.tests)
    ? meta.tests
        .filter((item) => item && (item.command || item.name))
        .map((item) => ({
          name: String(item.name || item.command),
          command: String(item.command || ''),
          status: item.passed === true || String(item.status || '').toLowerCase() === 'pass' ? 'pass' : 'fail',
          passed: item.passed === true || String(item.status || '').toLowerCase() === 'pass',
          detail: String(item.detail || '').slice(0, MAX_TEST_DETAIL)
        }))
    : [];
  return {
    ok: false,
    markdown: check.markdown,
    hasJson: check.hasJson,
    implementation_summary: String(meta.implementation_summary || '').trim(),
    public_note: String(meta.public_note || '').trim(),
    actual_hours: Number(meta.actual_hours) || undefined,
    files_changed: Array.isArray(meta.files_changed) ? meta.files_changed.map(String) : [],
    lessons_learned: [],
    tests,
    issues: check.issues || [],
    errorSummary: check.errorSummary || ''
  };
}

/** 按本次真实墙钟耗时折算上报工时：最少 1 小时、向上取整为正整数、单次上限 16 小时 */
function computeActualHours(startedMs, nowMs = Date.now()) {
  const elapsedMs = Math.max(1, Number(nowMs) - Number(startedMs));
  return Math.min(16, Math.max(1, Math.ceil(elapsedMs / 3600000)));
}

/** public_note 会展示给客户：允许正常中文斜杠（如 上传/下载、新建/编辑），仅拦截真实代码路径/文件后缀/表结构/密钥 */
function safePublicNote(note) {
  const text = String(note || '').trim();
  if (!text || text.length > 160) return PUBLIC_FALLBACK;
  if (
    /\\|[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+|\.(rb|ts|tsx|vue|js|sql|json|yml|yaml|md|py|go)\b|token|secret|password|_id\b/i.test(
      text
    )
  ) {
    return PUBLIC_FALLBACK;
  }
  return text;
}

/** 工作目录内 git 改动文件（兼容单仓与多子仓） */
function repoRoots(workspace) {
  const roots = [];
  if (fs.existsSync(path.join(workspace, '.git'))) roots.push({ dir: workspace, prefix: '' });
  try {
    for (const entry of fs.readdirSync(workspace, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (fs.existsSync(path.join(workspace, entry.name, '.git'))) {
        roots.push({ dir: path.join(workspace, entry.name), prefix: `${entry.name}/` });
      }
    }
  } catch (_err) {
    return roots;
  }
  return roots;
}

function gitChangedFiles(workspace) {
  const roots = repoRoots(workspace);
  if (!roots.length) return null;
  const files = [];
  for (const root of roots) {
    try {
      const out = execFileSync('git', ['status', '--porcelain'], {
        cwd: root.dir,
        encoding: 'utf8',
        timeout: 30000
      });
      out
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .forEach((line) => files.push(`${root.prefix}${line.slice(2).trim()}`));
    } catch (_err) {
      continue;
    }
  }
  return files;
}

function newFiles(before, after) {
  if (!after) return [];
  if (!before) return after;
  const base = new Set(before);
  return after.filter((item) => !base.has(item));
}

function matchesAnyPrefix(file, ifChanged) {
  const prefixes = (Array.isArray(ifChanged) ? ifChanged : [ifChanged])
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  if (!prefixes.length) return true;
  const f = String(file || '').replace(/^\.\//, '');
  return prefixes.some((p) => {
    const clean = p.replace(/^\.\//, '').replace(/\/+$/, '');
    return f === clean || f.startsWith(`${clean}/`);
  });
}

function buildVerifyEnv() {
  const home = os.homedir();
  const extraPaths = [
    path.join(home, '.rbenv', 'shims'),
    path.join(home, 'Library', 'pnpm'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin')
  ];
  const mergedPath = Array.from(new Set([...extraPaths, ...(process.env.PATH || '').split(':').filter(Boolean)])).join(':');
  return { ...process.env, PATH: mergedPath };
}

/** 执行全部验证命令（支持按 if_changed 子仓前缀按需触发，补全 macOS launchd PATH） */
function runVerifyCommands(commands, workspace, { failFast = false, changedFiles = [] } = {}) {
  const list = Array.isArray(commands) ? commands.filter(Boolean) : [];
  const changedList = Array.isArray(changedFiles) ? changedFiles.filter(Boolean) : [];
  const results = [];
  const verifyEnv = buildVerifyEnv();
  for (const rawItem of list) {
    const entry =
      typeof rawItem === 'object' && rawItem !== null
        ? {
            name: String(rawItem.name || rawItem.command || '').trim(),
            command: String(rawItem.command || '').trim(),
            ifChanged: rawItem.if_changed
          }
        : { name: String(rawItem), command: String(rawItem).trim(), ifChanged: null };
    if (!entry.command) continue;
    if (entry.ifChanged && changedList.length > 0 && !changedList.some((f) => matchesAnyPrefix(f, entry.ifChanged))) {
      continue;
    }
    try {
      const out = execFileSync('sh', ['-c', entry.command], {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 10 * 60 * 1000,
        env: verifyEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      results.push({
        name: entry.name || entry.command,
        command: entry.command,
        status: 'pass',
        detail: String(out || '').slice(0, MAX_TEST_DETAIL),
        full_output: String(out || '')
      });
    } catch (err) {
      const fullOut = `${err.stdout || ''}\n${err.stderr || ''}`.trim() || err.message;
      results.push({
        name: entry.name || entry.command,
        command: entry.command,
        status: 'fail',
        detail: String(fullOut).slice(0, MAX_TEST_DETAIL),
        full_output: fullOut
      });
      if (failFast) break;
    }
  }
  return results;
}

async function safeReportRun(api, payload) {
  if (!api || typeof api.reportRun !== 'function') return;
  try {
    await api.reportRun(payload);
  } catch (_err) {
    /* 上报失败不阻塞主流程 */
  }
}

/**
 * 对一条已批准需求执行自动实施：
 * 认领 → git worktree 沙箱 → Agent 改代码 → 验证门禁与 2 轮自愈 → 自动提交/推送并清理 worktree → 回传平台
 */
async function implementDemand(
  api,
  cfg,
  state,
  demand,
  { cardFile, log = () => {}, force = false, overrideModel = '' } = {}
) {
  const impl = cfg.auto_implementation || {};
  if (!force && !impl.enabled) return { ok: false, reason: 'disabled' };
  if (!impl.command) return { ok: false, reason: 'no_command' };

  if (!force) {
    const preChain = buildExecutionChain({
      cfg,
      stage: 'implementation',
      role: 'coder',
      demand,
      overrideModel,
      purpose: 'primary'
    });
    const hasRunnableStep = preChain.some((step) => !getQuotaPause(step.command));
    const quotaPause = getQuotaPause(impl.command);
    if (quotaPause && !hasRunnableStep) {
      log(`[QUOTA_EXCEEDED] #${demand.id} Provider（${quotaPause.key}）及全部备选 CLI 均暂停中，跳过自动实施认领`);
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

  const key = String(demand.id);
  const entry = state.queue[key] || (state.queue[key] = {});
  const prevImpl = entry.impl || {};
  // 上一轮若是额度/限流/网络等瞬态失败，本轮重试不消耗正式实施次数，只累计 retry_count
  const prevRetryable = prevImpl.status === 'failed' && isRetryableFailure(prevImpl.failure_category);
  const attempts = prevRetryable
    ? Math.max(Number(prevImpl.attempts) || 1, 1)
    : (Number(prevImpl.attempts) || 0) + 1;
  const retryCount = (Number(prevImpl.retry_count) || 0) + (prevRetryable ? 1 : 0);
  const maxRetries = Math.max(Number(impl.max_retries) || DEFAULT_MAX_RETRIES, 1);
  const baseWorkspace = impl.workspace || cfg.workspace || process.cwd();
  const at = () => new Date().toISOString();
  const startedIso = at();
  const startedMs = Date.now();
  const runId = generateRunId();
  const nodeId = getNodeId();
  const projectUuid = demand.project_uuid || cfg.project_uuid || '';

  if (!['approved', 'implementing'].includes(String(demand.ai_stage))) {
    entry.impl = { status: 'skipped', reason: `not_approved:${demand.ai_stage}`, at: at() };
    return { ok: false, reason: 'not_approved' };
  }
  if (String(demand.ai_stage) === 'implementing' && !demand.ai_lock_expired) {
    entry.impl = { status: 'skipped', reason: 'locked', at: at() };
    return { ok: false, reason: 'locked' };
  }

  // 分析产物门禁：防止把空方案/无效分析直接实施
  const analysisLen = String(demand.ai_analysis_markdown || '').trim().length;
  const changeCount = Array.isArray(demand.ai_proposed_changes) ? demand.ai_proposed_changes.length : 0;
  if (analysisLen < 200 || changeCount === 0) {
    entry.impl = { status: 'gave_up', reason: 'invalid_analysis', attempts, at: at() };
    log(`#${demand.id} 分析产物无效（${analysisLen} 字，${changeCount} 个改造点），拒绝自动实施`);
    return { ok: false, reason: 'invalid_analysis' };
  }

  entry.impl = { status: 'claiming', attempts, run_id: runId, started_at: startedIso };
  try {
    await api.claimImplementation(demand.id, { agent: detectAgent(impl.command).key });
  } catch (err) {
    if (err.status === 409) {
      entry.impl = { status: 'skipped', reason: 'claimed_by_other', attempts, at: at() };
      log(`#${demand.id} 实施已被其他 Agent 认领，跳过`);
      return { ok: false, reason: 'conflict' };
    }
    if (err.status === 429) {
      const reasonCode = (err.body && err.body.reason_code) || '';
      const isCircuitBreaker =
        reasonCode === 'CIRCUIT_BREAKER_TRIPPED' ||
        /连续失败|熔断阈值/.test(String(err.message || ''));
      const cat = isCircuitBreaker ? 'CIRCUIT_BREAKER_TRIPPED' : 'BUDGET_EXCEEDED';
      entry.impl = {
        status: 'gave_up',
        failure_category: cat,
        reason: err.message,
        attempts,
        at: at()
      };
      sendAlert(cfg, {
        level: 'error',
        title: isCircuitBreaker ? 'WePivot 触发连续失败安全熔断' : 'WePivot 触发平台预算保护',
        message: `#${demand.id} 实施认领被平台拦截（429）：${err.message}`,
        demand_id: demand.id,
        key: `${isCircuitBreaker ? 'circuit-429' : 'budget-429'}:implementation:${demand.id}`
      });
      log(`[${cat}] #${demand.id} 实施认领被平台熔断拦截（429）：${err.message}`);
      return { ok: false, reason: isCircuitBreaker ? 'circuit_breaker' : 'budget_exceeded', failure_category: cat, error: err.message };
    }
    entry.impl = { status: 'failed', reason: err.message, attempts, at: at() };
    log(`#${demand.id} 认领实施失败：${err.message}`);
    return { ok: false, reason: 'claim_failed', error: err.message };
  }

  const knowledge = await fetchKnowledgeWorkingSet(api, demand, 'implementation', log);
  const knowledgeRefs = knowledge.refs || [];
  if (knowledgeRefs.length) {
    log(`#${demand.id} 已注入平台知识资产 ${knowledgeRefs.length} 条（Working Set）`);
  }
  const traceFields = {
    ...(demand.trace_id ? { trace_id: demand.trace_id } : {}),
    knowledge_refs: knowledgeRefs,
    prompt_version: 'impl-v2',
    agent_role: 'coder'
  };

  const activeModel = overrideModel || impl.model || '';
  let agentMeta = describeAgent(impl.command);
  await safeReportRun(api, {
    run_id: runId,
    project_uuid: projectUuid,
    demand_id: demand.id,
    node_id: nodeId,
    stage: 'implementation',
    status: 'running',
    attempt: attempts,
    model: activeModel || 'default',
    ...traceFields,
    ...toReportFields(agentMeta),
    started_at: startedIso
  });

  // 创建 git worktree 沙箱（默认开启，可通过 impl.use_worktree: false 关闭）
  let sandbox = {
    enabled: false,
    sandboxDir: baseWorkspace,
    branch: '',
    entries: [],
    commitAndPush: () => ({ committed: false, pushed: false }),
    collectDiff: () => ({ diff_stat: '', diff_patch: '', added_lines: 0, deleted_lines: 0 }),
    createDraftPr: () => '',
    cleanup: () => {}
  };
  if (impl.use_worktree !== false) {
    try {
      sandbox = createWorktreeSandbox({
        profile: cfg.name,
        demandId: demand.id,
        workspace: baseWorkspace,
        baseBranch: impl.base_branch || cfg.base_branch || '',
        preserveExistingBranch: true,
        worktreeLinks: impl.worktree_links || [],
        worktreeCopy: impl.worktree_copy || [],
        repoAllowlist: impl.worktree_repos || [],
        setupCommands: impl.setup_commands || [],
        log
      });
    } catch (err) {
      log(`#${demand.id} worktree 准备失败，回退主工作区：${err.message}`);
    }
  }

  const workDir = sandbox.sandboxDir;

  try {
    const card = cardFile || entry.card;
    const rawAssets = await downloadDemandAssets(api, cfg, demand, log);
    const assets = await prepareAssetsForCli(cfg, rawAssets, {
      command: impl.command,
      workspaceDir: workDir,
      demandId: demand.id,
      log
    });
    ensureGitExclude(workDir, ['.wepivot/tmp-assets/', RESULT_FILE_REL]);
    const resultFilePath = path.join(workDir, RESULT_FILE_REL);
    try {
      if (fs.existsSync(resultFilePath)) fs.unlinkSync(resultFilePath);
    } catch (_err) {
      /* ignore */
    }
    const { file: promptFile, text: promptText } = writeImplementationPrompt(cfg, demand, card, assets, knowledge.text);
    const modelChain = buildModelChain({
      cfg,
      stage: 'implementation',
      demand,
      overrideModel,
      purpose: 'primary'
    });
    let currentModel = modelChain[0] || activeModel;
    entry.impl = {
      status: 'running',
      attempts,
      run_id: runId,
      model: currentModel,
      agent: agentMeta.agent,
      agent_version: agentMeta.agent_version,
      worktree: sandbox.enabled ? workDir : '',
      branch: sandbox.branch || '',
      started_at: startedIso,
      prompt: promptFile
    };
    log(`#${demand.id} 开始自动实施（run=${runId}，工作目录 ${workDir}${sandbox.branch ? `，分支 ${sandbox.branch}` : ''}）`);

    const pushLogs = (lines, phase = 'implementing') => {
      if (!api || typeof api.pushRunLogs !== 'function') return;
      return api.pushRunLogs(runId, { lines, phase, node_id: nodeId }).catch(() => {});
    };
    await pushLogs([`[start] 启动需求 #${demand.id} 自动实施（agent=${agentMeta.agent || 'cli'}，model=${currentModel || 'default'}）`], 'implementing');
    let leaseFailStreak = 0;
    const renewLease = async ({ abort } = {}) => {
      if (!api || typeof api.renewLease !== 'function') return;
      try {
        await api.renewLease(demand.id, { lock_minutes: 60, run_id: runId });
        leaseFailStreak = 0;
      } catch (err) {
        leaseFailStreak += 1;
        log(`#${demand.id} 实施续租失败（第 ${leaseFailStreak} 次，status=${err.status || 0}）：${err.message}`);
        if ((err && err.status === 409) || leaseFailStreak >= 2) {
          log(`#${demand.id} 实施锁已丢失，主动中止本地实施进程以避免继续空烧 Token`);
          if (typeof abort === 'function') abort(`renew_lease_failed:${err.status || err.message}`);
        }
      }
    };

    const before = gitChangedFiles(workDir);
    let result = null;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    const rawExecChain = buildExecutionChain({
      cfg,
      stage: 'implementation',
      role: 'coder',
      demand,
      overrideModel,
      purpose: 'primary'
    });
    const unpausedExecChain = rawExecChain.filter((step) => !getQuotaPause(step.command));
    const execChain = unpausedExecChain.length ? unpausedExecChain : rawExecChain;
    let activeCommand = (execChain[0] && execChain[0].command) || impl.command;

    for (let idx = 0; idx < execChain.length; idx += 1) {
      const step = execChain[idx];
      activeCommand = step.command || impl.command;
      currentModel = step.model || '';
      if (idx > 0) {
        const label = step.cli || currentModel || 'fallback';
        log(`#${demand.id} 主 CLI/模型失败，自动降级切换 → ${label}${currentModel ? ` (${currentModel})` : ''}`);
        await pushLogs([`[fallback] 自动切换 CLI/模型重试：${label}${currentModel ? ` (${currentModel})` : ''}`], 'fallback');
      }
      agentMeta = mergeAgentMeta(agentMeta, describeAgent(activeCommand));
      result = await runAgent(cfg, promptFile, demand.id, {
        auto: { ...impl, command: activeCommand },
        promptText,
        workspace: workDir,
        log_prefix: 'implement',
        overrideModel: currentModel,
        runId,
        stage: 'implementation',
        onLogChunk: (lines) => pushLogs(lines, 'implementing'),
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
      if (probeCat === 'QUOTA_EXCEEDED' || probeCat === 'AUTH_ERROR') {
        setQuotaPause(activeCommand, extractErrorSnippet(result.output, 10, 400));
        log(`#${demand.id} 主 CLI 不可用（${probeCat}），已暂停 30 分钟并尝试跨 CLI 降级`);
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
      if (probeCat === 'QUOTA_EXCEEDED' || probeCat === 'AUTH_ERROR') {
        const failedCli = step.cli || '';
        while (idx + 1 < execChain.length && execChain[idx + 1].cli === failedCli && failedCli) {
          idx += 1;
        }
        if (idx + 1 >= execChain.length) break;
      }
    }

    let latestOutput = result.output;
    const usedModel = result.model || currentModel || 'default';

    // 执行本地验证命令 + 最多 2 轮内循环自愈（不释放锁）
    const maxRepairs = Math.max(
      impl.max_verify_repairs !== undefined ? Number(impl.max_verify_repairs) : DEFAULT_MAX_VERIFY_REPAIRS,
      0
    );
    let verifyChanged = newFiles(before, gitChangedFiles(workDir));
    let verify = result.cancelled ? [] : runVerifyCommands(impl.verify_commands, workDir, { changedFiles: verifyChanged });
    let verifyFailed = verify.filter((item) => item.status !== 'pass');
    let repairRound = 0;
    const repairedCommands = [];

    while (!result.cancelled && !result.leaseLost && !result.timedOut && verifyFailed.length > 0 && repairRound < maxRepairs) {
      repairRound += 1;
      const failedItem = verifyFailed[0];
      const failedNames = verifyFailed.map((f) => f.command).join(' | ');
      const firstErrLine = String(failedItem.detail || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || '';
      log(
        `#${demand.id} 验证命令失败（${verifyFailed.length} 项：${failedNames}），启动第 ${repairRound}/${maxRepairs} 轮自愈修复...`
      );
      await pushLogs([`[verify] ${verifyFailed.length} 项命令失败，启动第 ${repairRound}/${maxRepairs} 轮自愈：${failedNames}`], 'verify_repair');
      let repairDiffStat = '';
      if (sandbox.enabled) {
        try {
          repairDiffStat = (sandbox.collectDiff && sandbox.collectDiff().diff_stat) || '';
        } catch (_err) {
          repairDiffStat = '';
        }
      }
      const repairPromptText = buildVerifyRepairPrompt(demand, verifyFailed, repairRound, maxRepairs, {
        changedFiles: verifyChanged,
        diffStat: repairDiffStat
      });
      const repairPromptFile = promptPath(cfg, demand.id, `impl-repair-${repairRound}-`);
      fs.writeFileSync(repairPromptFile, repairPromptText, 'utf8');

      const repairResult = await runAgent(cfg, repairPromptFile, demand.id, {
        auto: { ...impl, command: activeCommand },
        promptText: repairPromptText,
        workspace: workDir,
        log_prefix: `implement-repair-${repairRound}`,
        overrideModel: currentModel,
        runId,
        stage: 'implementation',
        onLogChunk: (lines) => pushLogs(lines, `verify_repair_${repairRound}`),
        onHeartbeat: renewLease
      });
      agentMeta = mergeAgentMeta(agentMeta, repairResult.agent);
      totalInputTokens += (repairResult.usage && repairResult.usage.input_tokens) || 0;
      totalOutputTokens += (repairResult.usage && repairResult.usage.output_tokens) || 0;
      result = repairResult;
      const repairParsedProbe = parseImplementationOutput(repairResult.output);
      if (repairParsedProbe.hasJson && repairParsedProbe.implementation_summary.length >= 30) {
        latestOutput = repairResult.output;
      }

      verifyChanged = newFiles(before, gitChangedFiles(workDir));
      verify = result.cancelled ? [] : runVerifyCommands(impl.verify_commands, workDir, { changedFiles: verifyChanged });
      verifyFailed = verify.filter((item) => item.status !== 'pass');
      if (verifyFailed.length === 0) {
        repairedCommands.push({ command: failedItem.command, errorLine: firstErrLine });
      }
    }

    let parsed = parseImplementationOutput(latestOutput, {
      fallbackPassedTests: verifyFailed.length === 0 ? verify : [],
      resultFilePath
    });

    const probeAfter = gitChangedFiles(workDir);
    const probeChanged = newFiles(before, probeAfter);
    // 实施阶段轻量格式修正微循环：验证已全过且确有改动时，避免因 JSON 格式/手动测试字段瑕疵丢弃整轮代码成果
    if (
      !result.cancelled &&
      !result.leaseLost &&
      verifyFailed.length === 0 &&
      probeChanged.length > 0 &&
      (result.code === 0 || result.timedOut) &&
      (!parsed.ok || !parsed.hasJson || parsed.implementation_summary.length < 30)
    ) {
      const repairModel =
        buildModelChain({
          cfg,
          stage: 'implementation',
          demand,
          overrideModel: currentModel,
          purpose: 'repair'
        })[0] || currentModel;
      log(
        `#${demand.id} 实施输出契约校验未通过（JSON=${parsed.hasJson}，摘要长度=${parsed.implementation_summary.length}），触发 1 轮轻量格式修正${
          repairModel ? `（${repairModel}）` : ''
        }...`
      );
      await pushLogs(['[format] 输出契约缺失或校验失败，触发 1 轮轻量 JSON 修正'], 'format_repair');
      const formatPromptText = buildImplementationFormatRepairPrompt(latestOutput, parsed.issues, {
        changedFiles: probeChanged,
        verifyResults: verify
      });
      const formatPromptFile = promptPath(cfg, demand.id, 'impl-format-repair-');
      fs.writeFileSync(formatPromptFile, formatPromptText, 'utf8');

      const formatResult = await runAgent(cfg, formatPromptFile, demand.id, {
        auto: { ...impl, command: activeCommand, timeout_minutes: 3, idle_timeout_minutes: 2 },
        promptText: formatPromptText,
        workspace: workDir,
        log_prefix: 'implement-format-repair',
        overrideModel: repairModel,
        runId,
        stage: 'implementation',
        onLogChunk: (lines) => pushLogs(lines, 'format_repair'),
        onHeartbeat: renewLease
      });
      agentMeta = mergeAgentMeta(agentMeta, formatResult.agent);
      totalInputTokens += (formatResult.usage && formatResult.usage.input_tokens) || 0;
      totalOutputTokens += (formatResult.usage && formatResult.usage.output_tokens) || 0;

      if (formatResult.code === 0 && !formatResult.timedOut) {
        const repaired = parseImplementationOutput(formatResult.output, {
          fallbackPassedTests: verifyFailed.length === 0 ? verify : [],
          resultFilePath
        });
        if (repaired.ok && repaired.implementation_summary.length >= 30) {
          parsed = {
            ...repaired,
            markdown: parsed.markdown || repaired.markdown
          };
          log(`#${demand.id} 实施格式修正微循环成功，继续提交`);
        } else {
          log(`#${demand.id} 实施格式修正后仍未通过校验：${(repaired.errorSummary || '').replace(/\n/g, '；')}`);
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

    const after = gitChangedFiles(workDir);
    const changed = newFiles(before, after);

    const problems = [];
    let failureCategory = '';
    let failureRawOutput = result.output;
    let timeoutAccepted = false;

    if (result.cancelled) {
      problems.push('管理员在监控台手动中止了本次运行');
      failureCategory = 'CANCELLED';
    } else if (result.leaseLost) {
      problems.push(`任务锁续租失败已主动中止（${result.leaseLostReason || 'lease_lost'}）`);
      failureCategory = 'LEASE_LOST';
    } else if (result.timedOut) {
      const contractComplete =
        parsed.hasJson &&
        parsed.ok &&
        parsed.implementation_summary.length >= 30 &&
        (parsed.tests.length > 0 || verify.some((item) => item.status === 'pass'));
      if (contractComplete && verifyFailed.length === 0 && changed.length > 0) {
        // 超时但改动完整且验证全过：按成功提交，避免把已完成的工作随 worktree 一起丢掉
        timeoutAccepted = true;
        log(
          `#${demand.id} ${result.timeoutReason || 'Agent 执行超时'}，但输出契约完整且验证全部通过，按成功提交`
        );
      } else {
        problems.push(`Agent 执行超时${result.timeoutReason ? `（${result.timeoutReason}）` : ''}`);
        failureCategory = 'CLI_TIMEOUT';
      }
    } else if (result.code !== 0) {
      problems.push(`Agent exit=${result.code}`);
      failureCategory = classifyFailure({
        timedOut: false,
        cancelled: false,
        leaseLost: false,
        code: result.code,
        output: result.output,
        reason: `exit_${result.code}`
      });
    }

    if (!result.cancelled && verifyFailed.length) {
      problems.push(`验证命令失败（已自愈 ${repairRound} 轮）：${verifyFailed[0].command}`);
      failureCategory = 'VERIFY_FAILED';
      failureRawOutput = verifyFailed[0].full_output || verifyFailed[0].detail;
      recordProjectLesson(cfg.name, {
        category: 'verify_failed',
        demandId: demand.id,
        text: `验证命令 ${verifyFailed[0].command} 失败：${String(verifyFailed[0].detail || '').slice(0, 140)}`,
        workspace: baseWorkspace,
        projectLabel: cfg.label || cfg.name
      });
    }

    // 确定性策略门禁：提交前校验受保护路径、变更规模上限与明文密钥扫描
    if (!result.cancelled) {
      const policyRes = evaluatePolicyGate({
        entries: sandbox.entries || [],
        workspace: sandbox.enabled ? '' : workDir,
        cfg,
        demand
      });
      if (!policyRes.ok) {
        problems.push(`触发确定性策略门禁：${policyRes.violations.join('；')}`);
        failureCategory = 'POLICY_VIOLATION';
        failureRawOutput = policyRes.violations.join('\n');
        recordProjectLesson(cfg.name, {
          category: 'policy_violation',
          demandId: demand.id,
          text: policyRes.violations[0],
          workspace: baseWorkspace,
          projectLabel: cfg.label || cfg.name
        });
      }
    }

    if (before && changed.length === 0) {
      const existing = after || [];
      const claimedAll =
        parsed.files_changed.length > 0 &&
        parsed.files_changed.every((file) =>
          existing.some((item) => item === file || item.endsWith(`/${file}`) || file.endsWith(item))
        );
      if (!claimedAll) {
        problems.push('工作目录未检测到代码改动');
        if (!failureCategory) failureCategory = 'NO_CODE_CHANGE';
      }
    }

    if (!parsed.hasJson) {
      problems.push('缺少 JSON 结果块');
      if (!failureCategory) failureCategory = 'CONTRACT_INVALID';
    } else if (!parsed.ok) {
      problems.push(`输出契约校验失败：${parsed.errorSummary.replace(/\n/g, '；')}`);
      if (!failureCategory) failureCategory = 'CONTRACT_INVALID';
    }
    if (parsed.implementation_summary.length < 30) {
      problems.push('实施说明过短');
      if (!failureCategory) failureCategory = 'CONTRACT_INVALID';
    }
    if (!parsed.tests.length && !verify.some((v) => v.status === 'pass')) {
      problems.push('未记录任何测试结果');
      if (!failureCategory) failureCategory = 'CONTRACT_INVALID';
    }
    if (parsed.tests.some((item) => item.status !== 'pass') && verifyFailed.length > 0) {
      problems.push('存在失败的测试');
    }

    if (problems.length) {
      const category =
        failureCategory ||
        classifyFailure({
          timedOut: result.timedOut,
          leaseLost: result.leaseLost,
          code: result.code,
          output: failureRawOutput,
          reason: problems.join('；')
        });
      const snippet = extractErrorSnippet(failureRawOutput, 30, 2048);

      if (!result.leaseLost) {
        try {
          await api.release(demand.id, redactSecrets(`自动实施未通过校验（${category}）：${problems.join('；')}`).slice(0, 300));
        } catch (_err) {
          /* ignore */
        }
      }

      if (category === 'QUOTA_EXCEEDED') {
        const pause = setQuotaPause(activeCommand, snippet);
        if (pause.shouldAlert) {
          sendAlert(cfg, {
            level: 'error',
            title: `模型账户余额/额度不足（已暂停 ${pause.key} 30 分钟）`,
            message: `#${demand.id} 触发 QUOTA_EXCEEDED：${(snippet || problems.join('；')).split(/\r?\n/)[0].slice(0, 160)}。请充值或配置 fallback_models`,
            demand_id: demand.id,
            key: `quota_exceeded:${pause.key}`
          });
        }
      }
      const maxAttempts = Math.max(Number(impl.max_attempts) || 2, 1);
      // AUTH_ERROR / QUOTA_EXCEEDED / BUDGET_EXCEEDED / LEASE_LOST / CLI_CONFIG_ERROR 立即熔断；瞬态失败走 retry_count，非瞬态失败也强制冷却退避
      const retryable = isRetryableFailure(category);
      const immediateGiveUp = ['AUTH_ERROR', 'QUOTA_EXCEEDED', 'BUDGET_EXCEEDED', 'LEASE_LOST', 'CLI_CONFIG_ERROR'].includes(category);
      const effectiveMaxRetries = maxRetriesFor(category, maxRetries);
      const retryExhausted = retryable && retryCount >= effectiveMaxRetries;
      const needsIntervention = immediateGiveUp || (retryable
        ? retryExhausted
        : attempts >= maxAttempts || category === 'VERIFY_FAILED');
      const retryDelay = !needsIntervention ? retryDelayMs(retryable ? retryCount : attempts, category) : 0;
      const nextRetryAt = retryDelay ? new Date(Date.now() + retryDelay).toISOString() : '';

      if (category === 'AUTH_ERROR' || category === 'CLI_CONFIG_ERROR') {
        sendAlert(cfg, {
          level: 'error',
          title: category === 'AUTH_ERROR' ? 'WePivot Agent 鉴权失败（已熔断）' : 'WePivot Agent CLI 配置错误（已熔断）',
          message: `#${demand.id} 自动实施命中 ${category}，请检查本地 CLI 命令参数或登录态。`,
          demand_id: demand.id,
          key: `${category.toLowerCase()}:implementation:${cfg.name}`
        });
      }

      entry.impl = {
        status: needsIntervention ? 'gave_up' : 'failed',
        reason: problems.join('；'),
        failure_category: category,
        retryable,
        retry_count: retryCount,
        max_retries: effectiveMaxRetries,
        next_retry_at: nextRetryAt,
        repairs: repairRound,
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
        at: at()
      };

      await safeReportRun(api, {
        run_id: runId,
        project_uuid: projectUuid,
        demand_id: demand.id,
        node_id: nodeId,
        stage: 'implementation',
        status: result.cancelled ? 'cancelled' : needsIntervention ? 'needs_intervention' : 'failed',
        attempt: attempts,
        model: usedModel,
        duration_ms: Date.now() - startedMs,
        input_tokens: totalInputTokens,
        output_tokens: totalOutputTokens,
        ...traceFields,
        ...toReportFields(agentMeta),
        failure_category: category,
        error_snippet: snippet || problems.join('；'),
        started_at: startedIso,
        finished_at: at()
      });

      log(
        `#${demand.id} 自动实施未通过校验（${category}：${problems.join('；')}）${
          needsIntervention
            ? '，已达重试上限或触发熔断转人工'
            : retryDelay
              ? `，冷却 ${Math.round(retryDelay / 60000)} 分钟后重试`
              : '，等待下次同步重试'
        }，已释放，日志：${result.logFile}`
      );
      // 失败/超时也先落一次 WIP 提交，避免 worktree 清理后整轮改动丢失，下一轮可在该分支上增量续跑
      if (sandbox.enabled && !result.cancelled && !result.leaseLost) {
        try {
          const wip = sandbox.commitAndPush({
            message: `chore(wepivot): #${demand.id} WIP 保留未完成改动（待续跑）`,
            autoPush: false
          });
          if (wip.committed) {
            log(
              `#${demand.id} 已提交 WIP 保留本轮改动：${wip.committedRepos.map((r) => r.relPath).join('、')}（分支 ${wip.committedRepos[0] && wip.committedRepos[0].branch}）`
            );
          }
        } catch (err) {
          log(`#${demand.id} WIP 提交失败（改动可能丢失）：${String(err.message || '').split('\n')[0]}`);
        }
      }
      return {
        ok: false,
        reason: 'not_compliant',
        failure_category: category,
        problems,
        repairs: repairRound,
        run_id: runId,
        input_tokens: totalInputTokens,
        output_tokens: totalOutputTokens,
        log: result.logFile
      };
    }

    // 自学习与跨项目经验进化：在 worktree 提交前把本次经验沉淀至项目 .wepivot/lessons.md，并同步蒸馏至平台 Knowledge Runtime
    let evolutionSummary = { projectSaved: 0, repoSynced: 0, globalPromoted: 0, platformDistilled: 0 };
    try {
      evolutionSummary = {
        ...captureImplementationEvolution({
          cfg,
          demand,
          workDir,
          baseWorkspace,
          lessonsLearned: parsed.lessons_learned || [],
          repairedCommands,
          persistToRepo: impl.persist_lessons !== false
        }),
        platformDistilled: 0
      };
      const distillCandidates = [
        ...(Array.isArray(parsed.lessons_learned) ? parsed.lessons_learned : []),
        ...repairedCommands.map((rc) => ({
          text: `修复验证命令 ${rc.command} 失败：${rc.errorLine || '已自愈通过'}`,
          scope: 'project',
          tags: ['verify_repair']
        }))
      ];
      const demandLabel = demand.code || `#${demand.id}`;
      const distillAssets = distillCandidates
        .map((item, idx) => {
          const text = String(typeof item === 'string' ? item : item && (item.text || item.summary || item.title) || '').trim();
          if (!text) return null;
          const tags = Array.isArray(item && item.tags) ? item.tags.map(String).filter(Boolean) : [];
          const isRepair = tags.includes('verify_repair');
          const rawScope = String((item && item.scope) || 'project').toLowerCase();
          const scopeLevel = rawScope === 'platform' ? 'platform' : rawScope === 'global' || rawScope === 'domain' ? 'domain' : 'engineering';
          return {
            title: `${demandLabel} ${isRepair ? '排错避坑' : '工程经验'}${distillCandidates.length > 1 ? ` #${idx + 1}` : ''}：${text.slice(0, 60)}`,
            summary: text.slice(0, 180),
            content_markdown: `## 来源需求\n- ${demandLabel}：${demand.title || ''}\n\n## 沉淀要点\n${text}\n`,
            scope_level: scopeLevel,
            knowledge_dim: 'fact',
            category: isRepair ? 'pitfall' : 'retrospective',
            tags: [...new Set(['auto_distill', ...tags])],
            confidence: 0.8
          };
        })
        .filter(Boolean);

      // 若本次实施一次通过且模型未单独输出 lessons_learned，也自动沉淀一份结构化实施复盘到项目知识文档库
      if (distillAssets.length === 0 && parsed.implementation_summary) {
        const filesList = (changed.length ? changed : parsed.files_changed || []).slice(0, 20);
        const testLines = [
          ...(parsed.tests || []).map((t) => `- ${t.name || t.command}：${t.status}`),
          ...verify.map((v) => `- ${v.command}：${v.status}`)
        ].slice(0, 15);
        distillAssets.push({
          title: `${demandLabel} ${String(demand.title || '自动实施').slice(0, 50)} - 实施复盘`,
          summary: String(parsed.implementation_summary).slice(0, 180),
          content_markdown: [
            `## 实施结论`,
            redactSecrets(parsed.implementation_summary),
            filesList.length ? `\n## 涉及改动文件\n${filesList.map((f) => `- \`${f}\``).join('\n')}` : '',
            testLines.length ? `\n## 验证记录\n${testLines.join('\n')}` : ''
          ]
            .filter(Boolean)
            .join('\n'),
          scope_level: 'engineering',
          knowledge_dim: 'fact',
          category: 'retrospective',
          tags: ['auto_distill', 'implementation'],
          confidence: 0.78
        });
      }

      if (distillAssets.length > 0 && typeof api.distillKnowledge === 'function') {
        try {
          await api.distillKnowledge({
            demand_id: demand.id,
            ...(demand.trace_id ? { trace_id: demand.trace_id } : {}),
            stage: 'implementation',
            complete_demand: false,
            assets: distillAssets
          });
          evolutionSummary.platformDistilled = distillAssets.length;
        } catch (distillErr) {
          log(`#${demand.id} 平台知识蒸馏同步失败（不阻断交付）：${distillErr.message}`);
        }
      }
      if (evolutionSummary.projectSaved > 0 || evolutionSummary.globalPromoted > 0 || evolutionSummary.platformDistilled > 0) {
        log(
          `#${demand.id} 自动学习进化：本地项目经验 ${evolutionSummary.projectSaved} 条，跨项目库 ${evolutionSummary.globalPromoted} 条，同步平台蒸馏 ${evolutionSummary.platformDistilled} 条`
        );
      }
    } catch (_err) {
      /* 自学习失败不阻断正常交付 */
    }

    // 提交前清理暂存附件与结果文件，确保不进入任何 git diff / commit
    cleanupStagedAssets(workDir, demand.id);
    try {
      if (fs.existsSync(resultFilePath)) fs.unlinkSync(resultFilePath);
    } catch (_err) {
      /* ignore */
    }

    // 验证全部通过：在 worktree 分支自动提交（可选 auto_push & auto_pr / GitLab MR 桥接）并采集脱敏 Diff 预览
    let gitOutcome = { committed: false, pushed: false };
    let diffArtifacts = {
      diff_stat: '',
      diff_patch: '',
      added_lines: 0,
      deleted_lines: 0,
      changed_files: [],
      business_files: []
    };
    let prUrl = '';
    const safeSummary = redactSecrets(parsed.implementation_summary);
    if (sandbox.enabled) {
      const commitMsg = `feat: [${demand.code || `#${demand.id}`}] ${String(demand.title || '自动实施').slice(0, 72)}`;
      gitOutcome = sandbox.commitAndPush({
        message: commitMsg,
        autoPush: Boolean(impl.auto_push)
      });
      diffArtifacts = sandbox.collectDiff();
      const isWepivotMeta = (f) => f === '.wepivot' || f.startsWith('.wepivot/') || f.includes('/.wepivot/');
      const changedBusinessFiles = changed.filter((f) => !isWepivotMeta(f));
      const hasCommitErrors = Array.isArray(gitOutcome.commitErrors) && gitOutcome.commitErrors.length > 0;
      const committedBusinessFiles = Array.isArray(diffArtifacts.business_files) ? diffArtifacts.business_files : [];
      const expectedBusinessWork =
        changedBusinessFiles.length > 0 || parsed.files_changed.some((f) => !isWepivotMeta(f));
      const missingBusinessCommit =
        hasCommitErrors ||
        (expectedBusinessWork && (!gitOutcome.committed || committedBusinessFiles.length === 0));

      // 硬门禁：严禁只提交 .wepivot/lessons.md 或子仓库提交报错时把空业务分支回传给 QA
      if (missingBusinessCommit) {
        const detail = hasCommitErrors
          ? gitOutcome.commitErrors.join('；')
          : gitOutcome.committed
            ? '仅提交了 .wepivot 元数据，feat 分支无真实业务代码 diff'
            : 'worktree 提交为空';
        const reason = `业务代码未成功提交到 feat 分支（${detail}）`;
        log(`#${demand.id} ${reason}，已中止回传并释放任务`);
        try {
          await api.release(demand.id, redactSecrets(`自动实施中止：${reason}`).slice(0, 300));
        } catch (_err) {
          /* ignore */
        }
        entry.impl = {
          ...(entry.impl || {}),
          status: 'failed',
          reason,
          failure_category: 'COMMIT_MISSING',
          branch: sandbox.branch || '',
          at: at()
        };
        await safeReportRun(api, {
          run_id: runId,
          project_uuid: projectUuid,
          demand_id: demand.id,
          node_id: nodeId,
          stage: 'implementation',
          status: 'failed',
          attempt: attempts,
          model: usedModel,
          duration_ms: Date.now() - startedMs,
          input_tokens: totalInputTokens,
          output_tokens: totalOutputTokens,
          ...traceFields,
          ...toReportFields(agentMeta),
          failure_category: 'COMMIT_MISSING',
          error_snippet: reason,
          started_at: startedIso,
          finished_at: at()
        });
        return {
          ok: false,
          reason: 'commit_missing',
          failure_category: 'COMMIT_MISSING',
          problems: [reason],
          run_id: runId,
          log: result.logFile
        };
      }
      if (gitOutcome.committed) {
        log(
          `#${demand.id} 已提交至分支 ${sandbox.branch}（业务文件 ${committedBusinessFiles.length} 个${
            gitOutcome.pushed ? '，已自动推送到远端' : ''
          }）`
        );
        if (gitOutcome.pushed && impl.auto_pr) {
          prUrl = sandbox.createDraftPr({
            demand,
            summary: safeSummary,
            autoPr: true,
            baseBranch: impl.base_branch || cfg.base_branch || '',
            log
          });
        }
        // GitLab MR 桥接：推送后调用平台 submit_mr（由后端按项目隔离 GitLab 配置建 MR 或登记 MR URL）
        if (gitOutcome.pushed && impl.auto_mr !== false && typeof api.submitMr === 'function') {
          try {
            const mrRes = await api.submitMr(demand.id, {
              source_branch: sandbox.branch,
              target_branch: impl.base_branch || cfg.base_branch || undefined,
              title: commitMsg,
              description: safeSummary,
              ...(prUrl ? { mr_url: prUrl } : {}),
              diff_stat: diffArtifacts.diff_stat || undefined
            });
            const returnedUrl = (mrRes && (mrRes.mr_url || (mrRes.demand && ((mrRes.demand.gitlab && mrRes.demand.gitlab.mr_url) || mrRes.demand.mr_url)))) || '';
            if (returnedUrl && !prUrl) prUrl = returnedUrl;
          } catch (_mrErr) {
            /* 未配置 GitLab 或后端版本不支持时静默跳过 */
          }
        }
      }
    }

    // 上报本地验证门禁结果到平台 CI 状态接口（best-effort）
    if (verify.length > 0 && typeof api.reportCi === 'function') {
      try {
        await api.reportCi(demand.id, {
          status: verifyFailed.length === 0 ? 'success' : 'failed',
          branch: sandbox.branch || undefined,
          summary: `${verify.filter((v) => v.status === 'pass').length}/${verify.length} 项本地验证通过`,
          checks: verify.map(({ full_output: _f, ...rest }) => ({ ...rest, detail: redactSecrets(rest.detail) }))
        });
      } catch (_ciErr) {
        /* 忽略 CI 上报错误 */
      }
    }

    const fileCount = changed.length || parsed.files_changed.length;
    const totalTests = parsed.tests.length + verify.length;
    const actualHours = computeActualHours(startedMs);
    const completePayload = {
      implementation_summary: safeSummary,
      public_note: safePublicNote(redactSecrets(parsed.public_note)),
      actual_hours: actualHours,
      work_log_note: safeSummary.slice(0, 160),
      internal_note: `自动实施完成：改动 ${fileCount} 个文件，测试 ${totalTests} 项通过${
        repairRound ? `（自愈 ${repairRound} 轮）` : ''
      }${timeoutAccepted ? '（执行超时但契约完整且验证通过）' : ''}${sandbox.branch ? `，分支 ${sandbox.branch}` : ''}${
        prUrl ? `，MR/PR ${prUrl}` : ''
      }`,
      artifacts: {
        branch: sandbox.branch || undefined,
        pushed: gitOutcome.pushed || false,
        pr_url: prUrl || undefined,
        diff_stat: diffArtifacts.diff_stat || undefined,
        diff_patch: diffArtifacts.diff_patch || undefined,
        added_lines: diffArtifacts.added_lines || 0,
        deleted_lines: diffArtifacts.deleted_lines || 0,
        files_changed: changed.length ? changed : parsed.files_changed,
        tests: [
          ...parsed.tests.map((t) => ({ ...t, detail: redactSecrets(t.detail) })),
          ...verify.map(({ full_output: _f, ...rest }) => ({ ...rest, detail: redactSecrets(rest.detail) }))
        ],
        agent: agentMeta.agent,
        agent_version: agentMeta.agent_version,
        credits_used: Number(agentMeta.credits_used) || 0
      },
      agent_name: agentMeta.agent_label
        ? `${cfg.label || cfg.name}（${agentMeta.agent_label}）`
        : cfg.label || cfg.name
    };
    let completeRes = null;
    try {
      try {
        completeRes = await api.completeImplementation(demand.id, completePayload);
      } catch (completeErr) {
        // 平台对超长 artifacts（diff_patch 等）可能直接 500：降级为精简 payload 再回传一次，避免完成结果丢失
        const status = Number(completeErr && completeErr.status) || 0;
        const recoverable = status >= 500 || /Internal Server Error|Data too long|payload too large/i.test(String(completeErr.message || ''));
        if (!recoverable) throw completeErr;
        log(`#${demand.id} 实施结果回传失败（${completeErr.message}），剔除 diff_patch 等大字段后重试`);
        const slim = {
          ...completePayload,
          artifacts: {
            ...completePayload.artifacts,
            diff_patch: undefined,
            diff_stat: String(completePayload.artifacts.diff_stat || '').slice(0, 4000),
            files_changed: (completePayload.artifacts.files_changed || []).slice(0, 300),
            tests: (completePayload.artifacts.tests || []).map((t) => ({
              ...t,
              detail: String(t.detail || '').slice(0, 500)
            }))
          }
        };
        completeRes = await api.completeImplementation(demand.id, slim);
      }
    } catch (err) {
      try {
        await api.release(demand.id, `实施已完成但回传失败（${err.message}），已释放待重试`);
      } catch (_err2) {
        /* ignore */
      }
      entry.impl = {
        status: 'failed',
        reason: `complete_failed:${err.message}`,
        next_retry_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        attempts,
        run_id: runId,
        model: usedModel,
        agent: agentMeta.agent,
        agent_version: agentMeta.agent_version,
        credits_used: Number(agentMeta.credits_used) || 0,
        usage_source: agentMeta.usage_source,
        input_tokens: totalInputTokens,
        output_tokens: totalOutputTokens,
        log: result.logFile,
        at: at()
      };
      await safeReportRun(api, {
        run_id: runId,
        project_uuid: projectUuid,
        demand_id: demand.id,
        node_id: nodeId,
        stage: 'implementation',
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
        finished_at: at()
      });
      log(`#${demand.id} 实施结果回传失败：${err.message}`);
      return { ok: false, reason: 'complete_failed', run_id: runId, error: err.message };
    }

    // 实施轮次标签（一轮实施 / 二轮实施…）由平台在 complete_implementation 中统一写入；
    // 兼容尚未升级的平台：回传结果里没有轮次标签时由 Agent 兜底补一次
    const completedDemand = completeRes && completeRes.demand;
    const completedTags = normalizeDemandTags(completedDemand || {});
    const hasNumberedRoundTag = completedTags.some(
      (tag) => tag !== '已实施' && implementationRoundOfTag(tag) !== null
    );
    if (completedDemand && !hasNumberedRoundTag) {
      try {
        await api.addDemandTags(demand.id, [nextImplementationRoundTag(demand)]);
      } catch (tagErr) {
        log(`#${demand.id} 追加实施轮次标签失败：${tagErr.message}`);
      }
    }

    const finishedIso = at();
    entry.acked = true;
    entry.ack_note = '自动实施已完成，等待测试验证';
    entry.impl = {
      status: 'completed',
      attempts,
      repairs: repairRound,
      run_id: runId,
      model: usedModel,
      agent: agentMeta.agent,
      agent_version: agentMeta.agent_version,
      credits_used: Number(agentMeta.credits_used) || 0,
      quota_exhausted: Boolean(agentMeta.quota_exhausted),
      usage_source: agentMeta.usage_source,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      branch: sandbox.branch || '',
      pushed: gitOutcome.pushed || false,
      finished_at: finishedIso,
      log: result.logFile,
      hours: actualHours,
      files: fileCount,
      tests: totalTests
    };

    await safeReportRun(api, {
      run_id: runId,
      project_uuid: projectUuid,
      demand_id: demand.id,
      node_id: nodeId,
      stage: 'implementation',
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
      `#${demand.id} 自动实施已完成（改动 ${fileCount} 个文件，${totalTests} 项校验通过${
        repairRound ? `，自愈 ${repairRound} 轮` : ''
      }，实际 ${actualHours}h，Token ${formatTokens(totalInputTokens + totalOutputTokens)}）`
    );
    return {
      ok: true,
      run_id: runId,
      branch: sandbox.branch || '',
      repairs: repairRound,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      log: result.logFile,
      files: fileCount,
      tests: totalTests,
      evolution: evolutionSummary
    };
  } finally {
    cleanupStagedAssets(workDir, demand.id);
    try {
      const rp = path.join(workDir, RESULT_FILE_REL);
      if (fs.existsSync(rp)) fs.unlinkSync(rp);
    } catch (_err) {
      /* ignore */
    }
    // 无论成功或失败均清理 worktree 目录（成功时 commit 已保存在 git 分支中）
    if (sandbox.enabled) {
      sandbox.cleanup();
    }
  }
}

module.exports = {
  implementDemand,
  computeActualHours,
  buildImplementationPrompt,
  buildVerifyRepairPrompt,
  parseImplementationOutput,
  safePublicNote,
  gitChangedFiles,
  runVerifyCommands,
  extractLastLines
};
