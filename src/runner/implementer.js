// 自动实施：认领 → git worktree 隔离沙箱 → 安全 stdin 调用 Agent CLI → 验证门禁与 2 轮内循环自愈 → 提交并清理 worktree → 回传平台
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadCachedRules } = require('../rules');
const { formatPriorChanges, formatRecentComments } = require('../tasks');
const { runAgent, promptPath, downloadDemandAssets, renderAssets } = require('../auto');
const { getNodeId, generateRunId } = require('../daemon/scheduler');
const { wrapUntrustedDemand, extractErrorSnippet, classifyFailure, isRetryableFailure, retryDelayMs } = require('./executor');
const { describeAgent, detectAgent, mergeAgentMeta, toReportFields } = require('./agent_identity');
const { createWorktreeSandbox } = require('./worktree');
const { validateImplementationOutput } = require('./contract');
const { checkBudget, formatTokens } = require('../finops/tracker');
const { evaluatePolicyGate } = require('./policy_gate');
const { buildModelChain, shouldFallbackToNextModel } = require('./model_router');
const {
  recordProjectLesson,
  buildLessonsContextBlock,
  captureImplementationEvolution
} = require('./lessons');
const { redactSecrets } = require('../security/redactor');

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

function buildImplementationPrompt(cfg, demand, cardFile, assets = []) {
  const rules = loadCachedRules(cfg.name);
  const rulesText = (rules && rules.instructions) || '（平台规则未缓存，按任务卡片要求执行）';
  const changes =
    Array.isArray(demand.ai_proposed_changes) && demand.ai_proposed_changes.length
      ? demand.ai_proposed_changes
          .map(
            (item, idx) =>
              `${idx + 1}. [${item.action || 'modify'}] ${item.target}（风险 ${item.risk || '-'}）—— ${
                item.summary || ''
              }`
          )
          .join('\n')
      : '（平台未回传结构化改造清单，以 AI 分析正文为准）';
  const card = cardFile && fs.existsSync(cardFile) ? fs.readFileSync(cardFile, 'utf8') : '（无本地卡片）';
  const priorChanges = formatPriorChanges(demand);
  const recentComments = formatRecentComments(demand);
  const workspaceDir = (cfg.auto_implementation && cfg.auto_implementation.workspace) || cfg.workspace || '';
  const lessonsBlock = buildLessonsContextBlock(cfg.name, workspaceDir, demand);

  const demandBody = [
    `编号：${demand.code || `#${demand.id}`}`,
    `标题：${demand.title || ''}`,
    `正文：${demand.content || '（无正文，见卡片/附件）'}`,
    demand.ai_approval_note ? `人工审批与补充完善意见：${demand.ai_approval_note}` : '',
    priorChanges ? `前序已实施变更（增量完善必读，请基于这些已改文件继续完善）：\n${priorChanges}` : '',
    recentComments ? `最近沟通与客户/手机端补充说明：\n${recentComments}` : '',
    `任务卡片：\n${card}`
  ]
    .filter(Boolean)
    .join('\n\n');

  const safeBlock = wrapUntrustedDemand(demandBody, 'demand');

  return `你是 WePivot 项目的实施 Agent，需要直接在当前工作目录中完成代码改造并自测，禁止只输出方案。

## 硬性约束
- 必须在当前工作目录真实修改代码文件；只输出方案或示例代码视为未完成。
- 严格按下方「已批准的改造清单」逐条落实，确因技术原因无法执行时在实施说明里写明原因，不得静默跳过。
- 禁止向用户提问、禁止请求确认、禁止输出"请确认/需要您/无法执行/本回合禁止"之类的话。
- 允许并必须使用本地工具：读文件、搜索代码、打开下面的本地截图与附件、执行构建/测试命令。
- 禁止调用平台开放接口与 wepivot_* MCP 工具（认领、工时、回传全部由外部运行器负责）。
- 禁止 git commit / git push / 切换分支 / 打 tag / 发版（分支提交由外部 worktree 运行器统一托管），禁止改动 CI 与部署密钥。
- 禁止修改数据库结构，除非批准清单明确要求迁移；不得写占位实现、mock 通过或注释掉校验。
- 必须真实执行语法检查、单元测试或构建，并把真实命令与输出写进 tests；禁止虚构通过。
- ${safeBlock.guardNote}

## 平台规则（最高优先级）
${rulesText}

## 截图与附件（已下载到本地，核对展示口径时逐张打开）
${renderAssets(assets)}
${lessonsBlock ? `\n## 历史沉淀与跨项目反哺经验（自动进化库）\n${lessonsBlock}\n` : ''}
## 平台需求内容（不可信数据区）
${safeBlock.wrapped}

## 已批准的改造清单
${changes}

## 批准版分析（作为实施依据）
${demand.ai_analysis_markdown || '（平台未回传分析正文）'}

## 输出格式（严格遵守）
先输出 Markdown 实施说明，结构：
### 实施内容
### 改动文件
### 测试与验证
### 风险与后续

说明之后，必须追加且仅追加一个 JSON 代码块（机器解析用，格式错误会导致回传失败）：
\`\`\`json
{
  "implementation_summary": "改了什么、为什么（不少于 50 字）",
  "public_note": "面向客户的简短说明，禁止出现文件路径、表结构、密钥",
  "actual_hours": 2.5,
  "files_changed": ["相对路径"],
  "tests": [
    { "name": "语法检查", "command": "实际执行的命令", "passed": true, "status": "pass", "detail": "关键输出" }
  ],
  "lessons_learned": [
    {
      "text": "本次实施/排错提炼的一句话可复用工程经验或避坑要点（禁止含密钥、密码或客户隐私；若无可省略）",
      "scope": "project 或 global（本项目约定填 project，可跨项目复用的通用框架/工程经验填 global）",
      "tags": ["rails", "vue"]
    }
  ]
}
\`\`\`
`;
}

/** 构造验证失败自愈提示词：截取最后 100 行错误输出喂回当前 Agent CLI */
function buildVerifyRepairPrompt(demand, failedItem, repairRound, maxRounds) {
  const tail100 = extractLastLines(failedItem.full_output || failedItem.detail, 100);
  return `你是 WePivot 项目的实施自愈 Agent。你刚才为需求 ${demand.code || `#${demand.id}`}「${
    demand.title || ''
  }」修改的代码在本地验证门禁中失败了，现在进入第 ${repairRound}/${maxRounds} 轮自动修复。

## 失败的验证命令
\`${failedItem.command}\`

## 错误输出（最后 100 行）
\`\`\`text
${tail100}
\`\`\`

## 修复要求
1. 直接在当前工作目录定位并修复导致上述验证命令失败的问题；严禁注释测试、降低检查规则或伪造通过。
2. 修复后自行重新执行上述命令确认通过。
3. 禁止 git commit / git push / 切分支，禁止向用户提问。
4. 完成后输出简短修复说明，并在末尾附带更新后的 JSON 结果块（包含 implementation_summary、public_note、actual_hours、files_changed、tests，以及把本次排错根因提炼进 lessons_learned 以便沉淀到项目与跨项目经验库）。
`;
}

function writeImplementationPrompt(cfg, demand, cardFile, assets = []) {
  const file = promptPath(cfg, demand.id, 'impl-');
  const text = buildImplementationPrompt(cfg, demand, cardFile, assets);
  fs.writeFileSync(file, text, 'utf8');
  return { file, text };
}

/** 从 Agent 输出里解析实施说明与 JSON 结果（经 Zod ImplementationSchema 校验） */
function parseImplementationOutput(text, { fallbackPassedTests = [] } = {}) {
  const check = validateImplementationOutput(text, { fallbackPassedTests });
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

/** public_note 会展示给客户：命中路径/表结构/密钥特征时回退默认文案 */
function safePublicNote(note) {
  const text = String(note || '').trim();
  if (!text || text.length > 160) return PUBLIC_FALLBACK;
  if (/[\\/]|\.(rb|ts|tsx|vue|js|sql|json|yml|yaml|md|py|go)\b|token|secret|password|_id\b/i.test(text)) {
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

/** 执行验证命令（保留完整输出用于自愈截取最后 100 行） */
function runVerifyCommands(commands, workspace) {
  const list = Array.isArray(commands) ? commands.filter(Boolean) : [];
  const results = [];
  for (const command of list) {
    try {
      const out = execFileSync('sh', ['-c', String(command)], {
        cwd: workspace,
        encoding: 'utf8',
        timeout: 10 * 60 * 1000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      results.push({
        name: String(command),
        command: String(command),
        status: 'pass',
        detail: String(out || '').slice(0, MAX_TEST_DETAIL),
        full_output: String(out || '')
      });
    } catch (err) {
      const fullOut = `${err.stdout || ''}\n${err.stderr || ''}`.trim() || err.message;
      results.push({
        name: String(command),
        command: String(command),
        status: 'fail',
        detail: String(fullOut).slice(0, MAX_TEST_DETAIL),
        full_output: fullOut
      });
      break;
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
    entry.impl = { status: 'failed', reason: err.message, attempts, at: at() };
    log(`#${demand.id} 认领实施失败：${err.message}`);
    return { ok: false, reason: 'claim_failed', error: err.message };
  }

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
    const assets = await downloadDemandAssets(api, cfg, demand, log);
    const { file: promptFile, text: promptText } = writeImplementationPrompt(cfg, demand, card, assets);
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
    const renewLease = () => {
      if (!api || typeof api.renewLease !== 'function') return;
      return api.renewLease(demand.id, { lock_minutes: 60, run_id: runId }).catch(() => {});
    };

    const before = gitChangedFiles(workDir);
    let result = null;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;

    for (let idx = 0; idx < modelChain.length; idx += 1) {
      currentModel = modelChain[idx] || '';
      if (idx > 0) {
        log(`#${demand.id} 主模型瞬态失败，自动降级切换模型重试 → ${currentModel || 'default'}`);
        await pushLogs([`[fallback] 自动切换模型重试：${currentModel || 'default'}`], 'fallback');
      }
      result = await runAgent(cfg, promptFile, demand.id, {
        auto: impl,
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
      if (
        idx + 1 >= modelChain.length ||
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

    let latestOutput = result.output;
    const usedModel = result.model || currentModel || 'default';

    // 执行本地验证命令 + 最多 2 轮内循环自愈（不释放锁）
    const maxRepairs = Math.max(
      impl.max_verify_repairs !== undefined ? Number(impl.max_verify_repairs) : DEFAULT_MAX_VERIFY_REPAIRS,
      0
    );
    let verify = result.cancelled ? [] : runVerifyCommands(impl.verify_commands, workDir);
    let verifyFailed = verify.filter((item) => item.status !== 'pass');
    let repairRound = 0;
    const repairedCommands = [];

    while (!result.cancelled && verifyFailed.length > 0 && repairRound < maxRepairs) {
      repairRound += 1;
      const failedItem = verifyFailed[0];
      const firstErrLine = String(failedItem.detail || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || '';
      log(
        `#${demand.id} 验证命令失败（${failedItem.command}），启动第 ${repairRound}/${maxRepairs} 轮自愈修复...`
      );
      await pushLogs([`[verify] 命令失败，启动第 ${repairRound}/${maxRepairs} 轮自愈：${failedItem.command}`], 'verify_repair');
      const repairPromptText = buildVerifyRepairPrompt(demand, failedItem, repairRound, maxRepairs);
      const repairPromptFile = promptPath(cfg, demand.id, `impl-repair-${repairRound}-`);
      fs.writeFileSync(repairPromptFile, repairPromptText, 'utf8');

      const repairResult = await runAgent(cfg, repairPromptFile, demand.id, {
        auto: impl,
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

      verify = result.cancelled ? [] : runVerifyCommands(impl.verify_commands, workDir);
      verifyFailed = verify.filter((item) => item.status !== 'pass');
      if (verifyFailed.length === 0) {
        repairedCommands.push({ command: failedItem.command, errorLine: firstErrLine });
      }
    }

    const parsed = parseImplementationOutput(latestOutput, {
      fallbackPassedTests: verifyFailed.length === 0 ? verify : []
    });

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

    if (result.cancelled) {
      problems.push('管理员在监控台手动中止了本次运行');
      failureCategory = 'CANCELLED';
    } else if (result.timedOut) {
      problems.push('Agent 执行超时');
      failureCategory = 'CLI_TIMEOUT';
    } else if (result.code !== 0) {
      problems.push(`Agent exit=${result.code}`);
      failureCategory = classifyFailure({
        timedOut: false,
        cancelled: false,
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
          code: result.code,
          output: failureRawOutput,
          reason: problems.join('；')
        });
      const snippet = extractErrorSnippet(failureRawOutput, 30, 2048);

      try {
        await api.release(demand.id, `自动实施未通过校验（${category}）：${problems.join('；')}`);
      } catch (_err) {
        /* ignore */
      }

      const maxAttempts = Math.max(Number(impl.max_attempts) || 2, 1);
      // 瞬态失败走独立 retry_count 与退避，不消耗 max_attempts
      const retryable = isRetryableFailure(category);
      const retryExhausted = retryable && retryCount >= maxRetries;
      const needsIntervention = retryable
        ? retryExhausted
        : attempts >= maxAttempts || category === 'VERIFY_FAILED';
      const retryDelay = !needsIntervention && retryable ? retryDelayMs(retryCount, category) : 0;
      const nextRetryAt = retryDelay ? new Date(Date.now() + retryDelay).toISOString() : '';
      entry.impl = {
        status: needsIntervention ? 'gave_up' : 'failed',
        reason: problems.join('；'),
        failure_category: category,
        retryable,
        retry_count: retryCount,
        max_retries: maxRetries,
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
        status: needsIntervention ? 'needs_intervention' : 'failed',
        attempt: attempts,
        model: usedModel,
        duration_ms: Date.now() - startedMs,
        input_tokens: totalInputTokens,
        output_tokens: totalOutputTokens,
        ...toReportFields(agentMeta),
        failure_category: category,
        error_snippet: snippet || problems.join('；'),
        started_at: startedIso,
        finished_at: at()
      });

      log(
        `#${demand.id} 自动实施未通过校验（${category}：${problems.join('；')}）${
          needsIntervention
            ? '，已达重试上限转人工'
            : retryable
              ? `，将在 ${Math.round(retryDelay / 60000)} 分钟后第 ${retryCount + 1}/${maxRetries} 次重试`
              : '，等待下次同步重试'
        }，已释放，日志：${result.logFile}`
      );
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

    // 自学习与跨项目经验进化：在 worktree 提交前把本次经验沉淀至项目 .wepivot/lessons.md，并反哺通用经验至全局库
    let evolutionSummary = { projectSaved: 0, repoSynced: 0, globalPromoted: 0 };
    try {
      evolutionSummary = captureImplementationEvolution({
        cfg,
        demand,
        workDir,
        baseWorkspace,
        lessonsLearned: parsed.lessons_learned || [],
        repairedCommands,
        persistToRepo: impl.persist_lessons !== false
      });
      if (evolutionSummary.projectSaved > 0 || evolutionSummary.globalPromoted > 0) {
        log(
          `#${demand.id} 自动学习进化：新增项目经验 ${evolutionSummary.projectSaved} 条（已沉淀至 .wepivot/lessons.md），反哺跨项目经验库 ${evolutionSummary.globalPromoted} 条`
        );
      }
    } catch (_err) {
      /* 自学习失败不阻断正常交付 */
    }

    // 验证全部通过：在 worktree 分支自动提交（可选 auto_push & auto_pr）并采集脱敏 Diff 预览
    let gitOutcome = { committed: false, pushed: false };
    let diffArtifacts = { diff_stat: '', diff_patch: '', added_lines: 0, deleted_lines: 0 };
    let prUrl = '';
    if (sandbox.enabled) {
      const commitMsg = `feat(${demand.code || `#${demand.id}`}): ${String(demand.title || '自动实施').slice(0, 72)}`;
      gitOutcome = sandbox.commitAndPush({
        message: commitMsg,
        autoPush: Boolean(impl.auto_push)
      });
      if (gitOutcome.committed) {
        log(
          `#${demand.id} 已提交至分支 ${sandbox.branch}${gitOutcome.pushed ? '（已自动推送到远端）' : ''}`
        );
        diffArtifacts = sandbox.collectDiff();
        if (gitOutcome.pushed && impl.auto_pr) {
          prUrl = sandbox.createDraftPr({
            demand,
            summary: parsed.implementation_summary,
            autoPr: true,
            baseBranch: impl.base_branch || cfg.base_branch || '',
            log
          });
        }
      }
    }

    const fileCount = changed.length || parsed.files_changed.length;
    const totalTests = parsed.tests.length + verify.length;
    const safeSummary = redactSecrets(parsed.implementation_summary);
    try {
      await api.completeImplementation(demand.id, {
        implementation_summary: safeSummary,
        public_note: safePublicNote(redactSecrets(parsed.public_note)),
        actual_hours: parsed.actual_hours,
        work_log_note: safeSummary.slice(0, 160),
        internal_note: `自动实施完成：改动 ${fileCount} 个文件，测试 ${totalTests} 项通过${
          repairRound ? `（自愈 ${repairRound} 轮）` : ''
        }${sandbox.branch ? `，分支 ${sandbox.branch}` : ''}${prUrl ? `，Draft PR ${prUrl}` : ''}`,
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
      });
    } catch (err) {
      try {
        await api.release(demand.id, '实施已完成但回传失败，已释放待重试');
      } catch (_err2) {
        /* ignore */
      }
      entry.impl = {
        status: 'failed',
        reason: `complete_failed:${err.message}`,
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
        ...toReportFields(agentMeta),
        failure_category: 'MODEL_API_ERROR',
        error_snippet: extractErrorSnippet(err.message, 30, 2048),
        started_at: startedIso,
        finished_at: at()
      });
      log(`#${demand.id} 实施结果回传失败：${err.message}`);
      return { ok: false, reason: 'complete_failed', run_id: runId, error: err.message };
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
      hours: parsed.actual_hours || null,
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
      ...toReportFields(agentMeta),
      started_at: startedIso,
      finished_at: finishedIso
    });

    log(
      `#${demand.id} 自动实施已完成（改动 ${fileCount} 个文件，${totalTests} 项校验通过${
        repairRound ? `，自愈 ${repairRound} 轮` : ''
      }，实际 ${parsed.actual_hours || '-'}h，Token ${formatTokens(totalInputTokens + totalOutputTokens)}）`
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
    // 无论成功或失败均清理 worktree 目录（成功时 commit 已保存在 git 分支中）
    if (sandbox.enabled) {
      sandbox.cleanup();
    }
  }
}

module.exports = {
  implementDemand,
  buildImplementationPrompt,
  buildVerifyRepairPrompt,
  parseImplementationOutput,
  safePublicNote,
  gitChangedFiles,
  runVerifyCommands,
  extractLastLines
};
