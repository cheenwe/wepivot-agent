// 智能模型路由与自动降级重试链（Model Routing & Fallback Chain）：
// 1. 轻量任务（如 JSON 格式修正）优先使用 fast_model 降低成本与时延
// 2. 复杂多文件需求在配置了 reasoning_model 时自动升级推理模型
// 3. 遇到 MODEL_API_ERROR / CLI_TIMEOUT / 429 限流时自动沿 fallback_models 链路无感切换模型重试
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const cliAvailabilityCache = new Map();
const CLI_CACHE_TTL_MS = 5 * 60 * 1000;

function extractFirstToken(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return '';
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0];
    const end = s.indexOf(q, 1);
    return end > 0 ? s.slice(1, end) : s.slice(1);
  }
  return s.split(/\s+/)[0];
}

function isExecutableFile(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch (_err) {
    return false;
  }
}

function isCliCommandAvailable(command, { useCache = true } = {}) {
  const bin = extractFirstToken(command);
  if (!bin) return false;
  const now = Date.now();
  if (useCache) {
    const cached = cliAvailabilityCache.get(bin);
    if (cached && now - cached.at < CLI_CACHE_TTL_MS) return cached.ok;
  }
  let ok = false;
  if (path.isAbsolute(bin) || bin.includes('/')) {
    ok = isExecutableFile(bin);
  } else {
    const dirs = [
      ...(process.env.PATH || '').split(path.delimiter),
      '/usr/local/bin',
      '/opt/homebrew/bin',
      path.join(os.homedir(), '.local/bin'),
      path.join(os.homedir(), '.npm-global/bin')
    ].filter(Boolean);
    for (const dir of dirs) {
      if (isExecutableFile(path.join(dir, bin))) {
        ok = true;
        break;
      }
    }
  }
  if (useCache) cliAvailabilityCache.set(bin, { ok, at: now });
  return ok;
}

function detectInstalledClis({ useCache = true } = {}) {
  const installed = [];
  for (const [key, preset] of Object.entries(CLI_PRESETS)) {
    if (isCliCommandAvailable(preset.defaultBin, { useCache })) {
      installed.push(key);
    }
  }
  return installed;
}

const CLI_PRESETS = {
  dsh: {
    label: 'DeepSeek Harness',
    defaultBin: '/usr/local/bin/dsh',
    buildArgs: (readOnly) =>
      readOnly
        ? ['--profile', 'headless', '--patch', path.join(os.homedir(), '.dsh', 'headless-account.patch.yml'), '--permission-mode', 'read-only']
        : ['--profile', 'headless', '--patch', path.join(os.homedir(), '.dsh', 'headless-account.patch.yml'), '--permission-mode', 'workspace-write', '--approval-policy', 'never']
  },
  'cursor-agent': {
    label: 'Cursor CLI',
    defaultBin: 'cursor-agent',
    buildArgs: (readOnly) => (readOnly ? ['-p', '--mode', 'plan', '--trust'] : ['-p', '--trust'])
  },
  agy: {
    label: 'Antigravity CLI',
    defaultBin: 'agy',
    buildArgs: (readOnly) =>
      readOnly
        ? ['--mode', 'plan', '--output-format', 'stream-json']
        : ['--mode', 'accept-edits', '--dangerously-skip-permissions', '--output-format', 'stream-json']
  },
  claude: {
    label: 'Claude Code',
    defaultBin: 'claude',
    buildArgs: (readOnly) => (readOnly ? ['-p'] : ['-p', '--permission-mode', 'acceptEdits'])
  },
  codex: {
    label: 'Codex CLI',
    defaultBin: 'codex',
    buildArgs: (readOnly) => (readOnly ? ['exec', '-'] : ['exec', '--full-auto', '-'])
  }
};

function normalizeCliKey(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'antigravity' || s === 'agy') return 'agy';
  if (s === 'cursor' || s === 'cursor-agent') return 'cursor-agent';
  if (s === 'deepseek' || s === 'dsh') return 'dsh';
  if (s === 'claude' || s === 'claude-code') return 'claude';
  if (s === 'codex' || s === 'codex-cli') return 'codex';
  return CLI_PRESETS[s] ? s : '';
}

function resolveCliPresetCommand(cliKey, { readOnly = false, localCfg = null } = {}) {
  const key = normalizeCliKey(cliKey);
  if (!key || !CLI_PRESETS[key]) return '';

  // dsh 优先复用本机已配置的 patch 路径，避免覆盖用户的账号补丁文件
  if (key === 'dsh' && localCfg) {
    const candidates = [
      localCfg.auto_analysis && localCfg.auto_analysis.command,
      localCfg.auto_implementation && localCfg.auto_implementation.command,
      localCfg.pipeline_roles && localCfg.pipeline_roles.analyst && localCfg.pipeline_roles.analyst.command,
      localCfg.pipeline_roles && localCfg.pipeline_roles.coder && localCfg.pipeline_roles.coder.command
    ].filter(Boolean);
    const dshCmd = candidates.find((c) => /(?:^|\/|\s)dsh(?:\s|$)/.test(String(c)));
    if (dshCmd) {
      const stripped = String(dshCmd)
        .replace(/\s+--permission-mode\s+\S+/g, '')
        .replace(/\s+--approval-policy\s+\S+/g, '')
        .trim();
      return readOnly
        ? `${stripped} --permission-mode read-only`
        : `${stripped} --permission-mode workspace-write --approval-policy never`;
    }
  }

  const preset = CLI_PRESETS[key];
  return [preset.defaultBin, ...preset.buildArgs(readOnly)].join(' ');
}

function normalizeModelList(raw) {
  if (Array.isArray(raw)) return raw.map((m) => String(m || '').trim()).filter(Boolean);
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
  }
  return [];
}

/** 评估需求复杂度（simple | normal | complex） */
function assessComplexity(demand) {
  const changes = Array.isArray(demand && demand.ai_proposed_changes) ? demand.ai_proposed_changes.length : 0;
  const contentLen = String((demand && demand.content) || '').length;
  const hasHighRisk = Array.isArray(demand && demand.ai_proposed_changes)
    ? demand.ai_proposed_changes.some((c) => String((c && c.risk) || '').toLowerCase() === 'high')
    : false;

  if (hasHighRisk || changes >= 6 || contentLen >= 1800) return 'complex';
  if (changes > 0 && changes <= 2 && contentLen < 300) return 'simple';
  return 'normal';
}

/**
 * 构建本次执行的有序候选模型链（去重）：
 * 优先级：人工指定 overrideModel > 复杂度路由模型 > 阶段配置 model > fallback_models
 */
function buildModelChain({ cfg = {}, stage = 'analysis', demand = null, overrideModel = '', purpose = 'primary' } = {}) {
  const stageCfg = stage === 'implementation' ? cfg.auto_implementation || {} : cfg.auto_analysis || {};
  const chain = [];
  const push = (m) => {
    const clean = String(m || '').trim();
    if (clean && !chain.includes(clean)) chain.push(clean);
  };

  if (purpose === 'repair') {
    push(stageCfg.fast_model || cfg.fast_model);
    push(overrideModel);
    push(stageCfg.model);
  } else {
    if (overrideModel) {
      push(overrideModel);
    } else {
      const complexity = assessComplexity(demand);
      if (complexity === 'complex' && (stageCfg.reasoning_model || cfg.reasoning_model)) {
        push(stageCfg.reasoning_model || cfg.reasoning_model);
      } else if (complexity === 'simple' && (stageCfg.fast_model || cfg.fast_model)) {
        push(stageCfg.fast_model || cfg.fast_model);
      }
      push(stageCfg.model);
    }
  }

  const fallbacks = [
    ...normalizeModelList(stageCfg.fallback_models),
    ...normalizeModelList(cfg.fallback_models)
  ];
  for (const fb of fallbacks) push(fb);

  // 若均未配置，使用空字符串表示沿用 CLI 默认模型
  if (!chain.length) chain.push('');
  return chain;
}

/** 判断本次失败是否适合自动切换到下一个降级模型或备选 CLI 重试 */
function shouldFallbackToNextModel({ timedOut = false, code = 0, failureCategory = '', output = '' } = {}) {
  if (timedOut) return true;
  if (['MODEL_API_ERROR', 'CLI_TIMEOUT', 'QUOTA_EXCEEDED', 'AUTH_ERROR'].includes(failureCategory)) return true;
  if (
    code !== 0 &&
    /(429|rate limit|quota|insufficient\s+balance|overloaded|502|503|504|timeout|ECONNRESET|login_blocked|code=1005|会员可使用|authentication\s+required)/i.test(
      String(output || '')
    )
  ) {
    return true;
  }
  return false;
}

/**
 * 构建支持「同 CLI 换模型 + 跨 CLI 降级」的有序执行链：
 * - 先尝试主 command + modelChain（含 overrideModel、复杂度路由模型与同 CLI fallback_models）
 * - 再按顺序追加 fallback_clis（通过 CLI_PRESETS 白名单生成安全只读/写命令）
 */
function buildExecutionChain({
  cfg = {},
  stage = 'analysis',
  role = '',
  command = '',
  demand = null,
  overrideModel = '',
  purpose = 'primary',
  readOnly = false
} = {}) {
  const effectiveRole = role || (stage === 'implementation' ? 'coder' : 'analyst');
  const stageCfg = stage === 'implementation' ? cfg.auto_implementation || {} : cfg.auto_analysis || {};
  const roleCfg = (cfg.pipeline_roles && cfg.pipeline_roles[effectiveRole]) || {};
  const primaryCommand = String(command || roleCfg.command || stageCfg.command || '').trim();
  const isReadOnly = readOnly || ['analysis', 'review', 'distill', 'approval'].includes(stage);

  const modelChain = buildModelChain({ cfg, stage, demand, overrideModel, purpose });
  const chain = [];
  const seen = new Set();
  const push = (cmd, model = '', cli = '') => {
    const cleanCmd = String(cmd || '').trim();
    const cleanModel = String(model || '').trim();
    if (!cleanCmd) return;
    const key = `${cleanCmd}::${cleanModel}`;
    if (seen.has(key)) return;
    seen.add(key);
    chain.push({ command: cleanCmd, model: cleanModel, cli: cli || normalizeCliKey(cleanCmd.split(/\s+/)[0]) });
  };

  if (primaryCommand) {
    if (role && !['analysis', 'implementation'].includes(stage)) {
      push(primaryCommand, overrideModel || roleCfg.model || '', roleCfg.cli || '');
      for (const fbModel of normalizeModelList(roleCfg.fallback_models)) {
        push(primaryCommand, fbModel, roleCfg.cli || '');
      }
    } else {
      for (const m of modelChain) {
        push(primaryCommand, m, roleCfg.cli || '');
      }
    }
  }

  const fbClis = [
    ...normalizeModelList(roleCfg.fallback_clis),
    ...normalizeModelList(stageCfg.fallback_clis),
    ...normalizeModelList(cfg.fallback_clis)
  ];
  for (const rawCli of fbClis) {
    const cliKey = normalizeCliKey(rawCli);
    const fbCmd = resolveCliPresetCommand(cliKey, { readOnly: isReadOnly, localCfg: cfg });
    if (fbCmd && fbCmd !== primaryCommand) {
      push(fbCmd, '', cliKey);
    }
  }

  // 多机混装环境：优先过滤掉本机未安装的 CLI（若全部不可用如测试桩命令，则保留原链避免破坏测试）
  let finalChain = chain;
  if (chain.length > 1) {
    const available = chain.filter((step) => isCliCommandAvailable(step.command));
    if (available.length > 0) finalChain = available;
  }

  return finalChain;
}

module.exports = {
  CLI_PRESETS,
  normalizeCliKey,
  resolveCliPresetCommand,
  isCliCommandAvailable,
  detectInstalledClis,
  normalizeModelList,
  assessComplexity,
  buildModelChain,
  buildExecutionChain,
  shouldFallbackToNextModel
};
