// 自动实施：认领 → 调用本地 Agent CLI（可写）→ 改动与测试门禁 → 回传平台
// 目标：已批准需求无需人工搬卡片，自动按批准清单改代码并回传结果
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadCachedRules } = require('./rules');
const { runAgent, promptPath, downloadDemandAssets, renderAssets } = require('./auto');

const PUBLIC_FALLBACK = '本地开发与自测已完成，进入测试验证环节。';
const MAX_TEST_DETAIL = 300;

function buildImplementationPrompt(cfg, demand, cardFile, assets = []) {
  const rules = loadCachedRules(cfg.name);
  const rulesText = (rules && rules.instructions) || '（平台规则未缓存，按任务卡片要求执行）';
  const changes = Array.isArray(demand.ai_proposed_changes) && demand.ai_proposed_changes.length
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

  return `你是 WePivot 项目的实施 Agent，需要直接在当前工作目录中完成代码改造并自测，禁止只输出方案。

## 硬性约束
- 必须在当前工作目录真实修改代码文件；只输出方案或示例代码视为未完成。
- 严格按下方「已批准的改造清单」逐条落实，确因技术原因无法执行时在实施说明里写明原因，不得静默跳过。
- 禁止向用户提问、禁止请求确认、禁止输出"请确认/需要您/无法执行/本回合禁止"之类的话。
- 允许并必须使用本地工具：读文件、搜索代码、打开下面的本地截图与附件、执行构建/测试命令。
- 禁止调用平台开放接口与 wepivot_* MCP 工具（认领、工时、回传全部由外部运行器负责）。
- 禁止 git commit / git push / 切换分支 / 打 tag / 发版，禁止改动 CI 与部署密钥。
- 禁止修改数据库结构，除非批准清单明确要求迁移；不得写占位实现、mock 通过或注释掉校验。
- 必须真实执行语法检查、单元测试或构建，并把真实命令与输出写进 tests；禁止虚构通过。

## 平台规则（最高优先级）
${rulesText}

## 截图与附件（已下载到本地，核对展示口径时逐张打开）
${renderAssets(assets)}

## 需求
- 编号：${demand.code || `#${demand.id}`}
- 标题：${demand.title || ''}
- 正文：${demand.content || '（无正文，见卡片/附件）'}
${demand.ai_approval_note ? `- 人工审批意见：${demand.ai_approval_note}` : ''}

## 已批准的改造清单
${changes}

## 批准版分析（作为实施依据）
${demand.ai_analysis_markdown || '（平台未回传分析正文）'}

## 任务卡片
${card}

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
    { "name": "语法检查", "command": "实际执行的命令", "status": "pass", "detail": "关键输出" }
  ]
}
\`\`\`
`;
}

function writeImplementationPrompt(cfg, demand, cardFile, assets = []) {
  const file = promptPath(cfg, demand.id, 'impl-');
  fs.writeFileSync(file, buildImplementationPrompt(cfg, demand, cardFile, assets), 'utf8');
  return file;
}

/** 从 Agent 输出里解析实施说明与 JSON 结果 */
function parseImplementationOutput(text) {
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
  let markdown = raw;
  if (blocks.length) markdown = raw.replace(blocks[blocks.length - 1][0], '');
  markdown = markdown.replace(/^\s*```(?:markdown|md)?\s*/i, '').replace(/```\s*$/i, '').trim();

  const tests = Array.isArray(meta.tests)
    ? meta.tests
        .filter((item) => item && (item.command || item.name))
        .map((item) => ({
          name: String(item.name || item.command),
          command: String(item.command || ''),
          status: String(item.status || '').toLowerCase() === 'pass' ? 'pass' : 'fail',
          detail: String(item.detail || '').slice(0, MAX_TEST_DETAIL)
        }))
    : [];

  return {
    markdown,
    hasJson: blocks.length > 0,
    implementation_summary: String(meta.implementation_summary || '').trim(),
    public_note: String(meta.public_note || '').trim(),
    actual_hours: Number(meta.actual_hours) || undefined,
    files_changed: Array.isArray(meta.files_changed) ? meta.files_changed.map(String) : [],
    tests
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

/** 工作目录内 git 改动文件（非 git 仓库返回 null，跳过该门禁；兼容 api/ web/ 多仓库） */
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

/** 执行连接里配置的验证命令（如后端语法检查、前端构建） */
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
      results.push({ name: String(command), command: String(command), status: 'pass', detail: String(out || '').slice(0, MAX_TEST_DETAIL) });
    } catch (err) {
      const detail = `${err.stdout || ''}${err.stderr || ''}`.trim() || err.message;
      results.push({ name: String(command), command: String(command), status: 'fail', detail: String(detail).slice(0, MAX_TEST_DETAIL) });
      break;
    }
  }
  return results;
}

/**
 * 对一条已批准需求执行自动实施：认领 → Agent 改代码 → 门禁 → 回传
 */
async function implementDemand(api, cfg, state, demand, { cardFile, log = () => {}, force = false } = {}) {
  const impl = cfg.auto_implementation || {};
  if (!force && !impl.enabled) return { ok: false, reason: 'disabled' };
  if (!impl.command) return { ok: false, reason: 'no_command' };

  const key = String(demand.id);
  const entry = state.queue[key] || (state.queue[key] = {});
  const attempts = ((entry.impl && entry.impl.attempts) || 0) + 1;
  const workspace = impl.workspace || process.cwd();
  const at = () => new Date().toISOString();

  if (!['approved', 'implementing'].includes(String(demand.ai_stage))) {
    entry.impl = { status: 'skipped', reason: `not_approved:${demand.ai_stage}`, at: at() };
    return { ok: false, reason: 'not_approved' };
  }
  // 别人正在实施且锁未过期时不抢
  if (String(demand.ai_stage) === 'implementing' && !demand.ai_lock_expired) {
    entry.impl = { status: 'skipped', reason: 'locked', at: at() };
    return { ok: false, reason: 'locked' };
  }

  // 分析产物门禁：防止把空方案/无效分析直接实施
  const analysisLen = String(demand.ai_analysis_markdown || '').trim().length;
  const changeCount = Array.isArray(demand.ai_proposed_changes) ? demand.ai_proposed_changes.length : 0;
  if (analysisLen < 200 || changeCount === 0) {
    entry.impl = { status: 'gave_up', reason: 'invalid_analysis', attempts, at: at() };
    log(
      `#${demand.id} 分析产物无效（${analysisLen} 字，${changeCount} 个改造点），拒绝自动实施，请在平台退回重新分析`
    );
    return { ok: false, reason: 'invalid_analysis' };
  }

  entry.impl = { status: 'claiming', attempts, started_at: at() };
  try {
    await api.claimImplementation(demand.id);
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

  const card = cardFile || entry.card;
  const assets = await downloadDemandAssets(api, cfg, demand, log);
  const promptFile = writeImplementationPrompt(cfg, demand, card, assets);
  entry.impl = { status: 'running', attempts, started_at: at(), prompt: promptFile };
  log(`#${demand.id} 开始自动实施（${impl.command}，工作目录 ${workspace}）`);

  const before = gitChangedFiles(workspace);
  const result = await runAgent(cfg, promptFile, demand.id, { auto: impl, log_prefix: 'implement' });
  const after = gitChangedFiles(workspace);
  const changed = newFiles(before, after);
  const parsed = parseImplementationOutput(result.output);

  const problems = [];
  if (result.code !== 0) problems.push(`Agent exit=${result.code}`);
  if (!parsed.hasJson) problems.push('缺少 JSON 结果块');
  if (parsed.implementation_summary.length < 30) problems.push('实施说明过短');
  if (!parsed.tests.length) problems.push('未记录任何测试结果');
  if (parsed.tests.some((item) => item.status !== 'pass')) problems.push('存在失败的测试');
  if (before && changed.length === 0) {
    // 兼容重跑：改动已落在工作区（上次已实施）时，只要回传的文件确实处于改动状态即可
    const existing = after || [];
    const claimedAll =
      parsed.files_changed.length > 0 &&
      parsed.files_changed.every((file) =>
        existing.some((item) => item === file || item.endsWith(`/${file}`) || file.endsWith(item))
      );
    if (!claimedAll) problems.push('工作目录未检测到代码改动');
  }

  const verify = runVerifyCommands(impl.verify_commands, workspace);
  const verifyFailed = verify.filter((item) => item.status !== 'pass');
  if (verifyFailed.length) problems.push(`验证命令失败：${verifyFailed[0].command}`);

  if (problems.length) {
    try {
      await api.release(demand.id, `自动实施未通过校验：${problems.join('；')}`);
    } catch (_err) {
      /* ignore */
    }
    const maxAttempts = Math.max(Number(impl.max_attempts) || 2, 1);
    entry.impl = {
      status: attempts >= maxAttempts ? 'gave_up' : 'failed',
      reason: problems.join('；'),
      attempts,
      log: result.logFile,
      at: at()
    };
    log(`#${demand.id} 自动实施未通过校验（${problems.join('；')}），已释放，日志：${result.logFile}`);
    return { ok: false, reason: 'not_compliant', problems, log: result.logFile };
  }

  const fileCount = changed.length || parsed.files_changed.length;
  try {
    await api.completeImplementation(demand.id, {
      implementation_summary: parsed.implementation_summary,
      public_note: safePublicNote(parsed.public_note),
      actual_hours: parsed.actual_hours,
      work_log_note: parsed.implementation_summary.slice(0, 160),
      internal_note: `自动实施完成：改动 ${fileCount} 个文件，测试 ${parsed.tests.length} 项通过`,
      agent_name: cfg.label || cfg.name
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
      log: result.logFile,
      at: at()
    };
    log(`#${demand.id} 实施结果回传失败：${err.message}`);
    return { ok: false, reason: 'complete_failed', error: err.message };
  }

  entry.acked = true;
  entry.ack_note = '自动实施已完成，等待测试验证';
  entry.impl = {
    status: 'completed',
    attempts,
    finished_at: at(),
    log: result.logFile,
    hours: parsed.actual_hours || null,
    files: fileCount,
    tests: parsed.tests.length
  };
  log(
    `#${demand.id} 自动实施已完成（改动 ${fileCount} 个文件，${parsed.tests.length} 项测试通过，实际 ${
      parsed.actual_hours || '-'
    }h）`
  );
  return { ok: true, log: result.logFile, files: fileCount, tests: parsed.tests.length };
}

module.exports = {
  implementDemand,
  buildImplementationPrompt,
  parseImplementationOutput,
  safePublicNote,
  gitChangedFiles
};
