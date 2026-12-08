// 自动分析：认领 → 调用本地 Agent CLI（只读）→ 解析结果 → 提交平台
// 目标：需求进入分析队列后无需人工介入，daemon 自动完成分析并送审
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { ensureDir } = require('./config');
const { loadCachedRules } = require('./rules');

// 运行中的 Agent 子进程：守护进程退出时要一并终止，避免留下孤儿进程继续改代码
const activeChildren = new Set();

// sh -c 会再派生真正的 CLI，必须按进程组终止
function terminate(child) {
  try {
    process.kill(-child.pid, 'SIGTERM');
    return;
  } catch (_err) {
    /* 非独立进程组时回退 */
  }
  try {
    child.kill('SIGTERM');
  } catch (_err) {
    /* ignore */
  }
}

function killAgentProcesses() {
  let count = 0;
  for (const child of activeChildren) {
    terminate(child);
    count += 1;
  }
  activeChildren.clear();
  return count;
}

function promptPath(cfg, demandId, prefix = '') {
  const dir = path.join(cfg.home_dir || '.', 'auto');
  ensureDir(dir);
  return path.join(dir, `${prefix}${cfg.name}-${demandId}.md`);
}

function logPath(cfg, demandId, prefix = 'auto') {
  const dir = path.join(cfg.home_dir || '.', 'logs');
  ensureDir(dir);
  return path.join(dir, `${prefix}-${cfg.name}-${demandId}.log`);
}

function assetsDir(cfg, demandId) {
  const dir = path.join(cfg.home_dir || '.', 'attachments', cfg.name, String(demandId));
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

/**
 * 预下载需求的截图与附件到本地，让 Agent 能真正打开核对（Agent 自己拉不到平台附件）
 */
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
      files.push({ kind: att.is_image ? '附件图片' : '附件', name, file });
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
      files.push({ kind: '截图', name: path.basename(file), file });
    } catch (err) {
      log(`#${demand.id} 截图 ${i + 1} 下载失败：${err.message}`);
    }
  }

  return files;
}

function renderAssets(assets) {
  if (!assets || !assets.length) return '（本需求没有截图或附件）';
  return assets.map((item) => `- ${item.kind}：${item.file}`).join('\n');
}

function buildPrompt(cfg, demand, cardFile, assets = []) {
  const rules = loadCachedRules(cfg.name);
  const rulesText = (rules && rules.instructions) || '（平台规则未缓存，按任务卡片要求执行）';
  return `你是 WePivot 项目的需求分析 Agent，以只读模式独立完成分析并直接输出结果。

## 硬性约束
- 必须独立完成分析，禁止向用户提问、禁止请求确认、禁止输出"请确认/需要您/无法执行/被拒绝/本回合禁止"之类的话。
- 允许并必须使用只读工具：读文件、搜索代码（grep/glob）、打开下面列出的本地截图与附件、执行只读命令（git log/diff/read 类）。
- 禁止写操作：不得修改/创建/删除任何项目文件，不得 git commit/push/切分支，不得发版。
- 禁止调用平台开放接口与 wepivot_* MCP 工具（认领、提交、文档、工时全部由外部运行器负责）；任务卡片里出现的 \`wepivot_*\` 指令由运行器代为执行，你不需要也无法调用。
- 分析必须基于真实代码和真实截图，不得臆造文件路径或不存在的接口；信息不足时按最合理方案推进，并在风险部分写明假设。

## 平台规则（最高优先级）
${rulesText}

## 截图与附件（已下载到本地，必须逐张打开核对）
${renderAssets(assets)}

## 任务卡片
${fs.readFileSync(cardFile, 'utf8')}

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
    { "target": "相对路径/模块", "action": "modify", "summary": "改造说明", "risk": "low" }
  ],
  "note": "一句话说明方案要点（proposed_changes 至少 1 条，确无代码改动时填文档或配置项）"
}
\`\`\`
`;
}

function writePrompt(cfg, demand, cardFile, assets = []) {
  const file = promptPath(cfg, demand.id);
  fs.writeFileSync(file, buildPrompt(cfg, demand, cardFile, assets), 'utf8');
  return file;
}

/** 从 Agent 输出里解析 Markdown 报告与 JSON 参数 */
function parseAgentOutput(text) {
  const raw = String(text || '');
  const blocks = [...raw.matchAll(/```json\s*([\s\S]*?)```/gi)];
  let meta = {};
  if (blocks.length) {
    const last = blocks[blocks.length - 1];
    try {
      meta = JSON.parse(last[1]);
    } catch (_err) {
      meta = {};
    }
  }
  let markdown = raw;
  if (blocks.length) markdown = raw.replace(blocks[blocks.length - 1][0], '');
  markdown = markdown
    .replace(/^\s*```(?:markdown|md)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const changes = Array.isArray(meta.proposed_changes)
    ? meta.proposed_changes
        .filter((item) => item && item.target)
        .map((item) => ({
          target: String(item.target),
          action: item.action || 'modify',
          summary: item.summary || '',
          risk: item.risk || 'low'
        }))
    : [];

  return {
    markdown,
    hasJson: blocks.length > 0,
    estimated_hours: Number(meta.estimated_hours) || undefined,
    proposed_changes: changes,
    note: meta.note || ''
  };
}

function runAgent(cfg, promptFile, demandId, opts = {}) {
  const auto = opts.auto || cfg.auto_analysis || {};
  const command = String(auto.command || '').replace(/\{prompt\}/g, promptFile);
  const logFile = logPath(cfg, demandId, opts.log_prefix || 'auto');
  const fd = fs.openSync(logFile, 'w');

  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], {
      cwd: auto.workspace || process.cwd(),
      detached: true,
      stdio: ['ignore', fd, fd],
      env: {
        ...process.env,
        // launchd / 守护进程的 PATH 往往缺少用户级 CLI 目录
        PATH: [
          process.env.PATH || '',
          '/usr/local/bin',
          '/opt/homebrew/bin',
          path.join(os.homedir(), '.local/bin'),
          path.join(os.homedir(), '.npm-global/bin')
        ]
          .filter(Boolean)
          .join(':'),
        WEPIVOT_PROFILE: cfg.name,
        WEPIVOT_DEMAND_ID: String(demandId),
        WEPIVOT_PROMPT_FILE: promptFile,
        WEPIVOT_LOG_FILE: logFile,
        WEPIVOT_DOMAIN: cfg.domain
      }
    });

    activeChildren.add(child);

    const timeoutMs = Math.max(Number(auto.timeout_minutes) || 20, 1) * 60 * 1000;
    const timer = setTimeout(() => {
      terminate(child);
    }, timeoutMs);

    child.on('close', (code) => {
      activeChildren.delete(child);
      clearTimeout(timer);
      fs.closeSync(fd);
      let output = '';
      try {
        output = fs.readFileSync(logFile, 'utf8');
      } catch (_err) {
        output = '';
      }
      resolve({ code, output, logFile });
    });
    child.on('error', (err) => {
      activeChildren.delete(child);
      clearTimeout(timer);
      try {
        fs.closeSync(fd);
      } catch (_err) {
        /* ignore */
      }
      resolve({ code: -1, output: `启动失败：${err.message}`, logFile });
    });
  });
}

/**
 * 对一条需求执行自动分析：认领 → Agent 分析 → 提交 → 预估工时
 */
async function analyzeDemand(api, cfg, state, demand, { cardFile, log = () => {} } = {}) {
  const auto = cfg.auto_analysis || {};
  if (!auto.enabled) return { ok: false, reason: 'disabled' };
  if (!auto.command) return { ok: false, reason: 'no_command' };

  const entry = state.queue[String(demand.id)] || {};
  state.queue[String(demand.id)] = entry;
  entry.auto = { status: 'claiming', started_at: new Date().toISOString() };

  try {
    await api.claimAnalysis(demand.id);
  } catch (err) {
    if (err.status === 409) {
      entry.auto = { status: 'skipped', reason: 'claimed_by_other', at: new Date().toISOString() };
      log(`#${demand.id} 已被其他 Agent 认领，跳过`);
      return { ok: false, reason: 'conflict' };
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

  const assets = await downloadDemandAssets(api, cfg, demand, log);
  if (assets.length) log(`#${demand.id} 已下载 ${assets.length} 个截图/附件供 Agent 核对`);

  const promptFile = writePrompt(cfg, demand, card, assets);
  entry.auto = { status: 'running', started_at: new Date().toISOString(), prompt: promptFile };
  log(`#${demand.id} 开始自动分析（${auto.command}）`);

  const result = await runAgent(cfg, promptFile, demand.id);
  const parsed = parseAgentOutput(result.output);
  const attempts = (entry.auto && entry.auto.attempts ? entry.auto.attempts : 0) + 1;

  const badText = /请确认|需要您|无法执行|无法完成|被拒绝|暂无法|无法调用/.test(
    parsed.markdown.slice(0, 500)
  );
  const compliant =
    result.code === 0 &&
    parsed.hasJson &&
    parsed.markdown.length >= 200 &&
    parsed.proposed_changes.length >= 1 &&
    !badText;

  if (!compliant) {
    try {
      await api.release(demand.id, '自动分析未产出有效结果，已释放');
    } catch (_err) {
      /* ignore */
    }
    entry.auto = {
      status: attempts >= 2 ? 'gave_up' : 'failed',
      reason: `non_compliant_exit_${result.code}`,
      attempts,
      log: result.logFile,
      at: new Date().toISOString()
    };
    log(
      `#${demand.id} 自动分析输出不合规（exit=${result.code}，JSON=${parsed.hasJson}，字数=${
        parsed.markdown.length
      }），已释放认领，日志：${result.logFile}`
    );
    return { ok: false, reason: 'output_not_compliant', log: result.logFile };
  }

  try {
    await api.submitAnalysis(demand.id, {
      analysis_markdown: parsed.markdown,
      estimated_hours: parsed.estimated_hours,
      proposed_changes: parsed.proposed_changes,
      note: parsed.note || '自动分析完成，等待批准',
      create_document: false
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
    entry.acked = true;
    entry.ack_note = '自动分析已提交，等待批准';
    entry.auto = {
      status: 'submitted',
      attempts,
      finished_at: new Date().toISOString(),
      log: result.logFile,
      hours: parsed.estimated_hours || null,
      changes: parsed.proposed_changes.length
    };
    log(
      `#${demand.id} 自动分析已提交（${parsed.proposed_changes.length} 个改造点，预估 ${
        parsed.estimated_hours || '-'
      }h）`
    );
    return { ok: true, log: result.logFile };
  } catch (err) {
    entry.auto = {
      status: 'failed',
      reason: `submit_failed:${err.message}`,
      log: result.logFile,
      at: new Date().toISOString()
    };
    log(`#${demand.id} 提交失败：${err.message}`);
    return { ok: false, reason: 'submit_failed', error: err.message };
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
  renderAssets
};
