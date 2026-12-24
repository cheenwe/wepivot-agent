// Agent 执行器身份识别与额度用量解析：
// 1. 从实际执行的 CLI 命令识别执行器（cursor / trae / workbuddy / qoder / claude / codex / gemini ...）
// 2. 解析 CLI 输出里的积分、额度（credits / quota / usage limit）并标记数据来源
// 3. 供 run 上报（/api/open/agent/runs）与管理端 AI 研发监控台展示
'use strict';

const path = require('path');
const { execFileSync } = require('child_process');

// 识别优先级：越靠前越具体，避免 "cursor" 误判为 "c" 等宽泛规则
const AGENT_CATALOG = [
  { key: 'antigravity', label: 'Antigravity', patterns: [/^agy$/i, /^antigravity$/i, /\bagy\b/i, /antigravity/i] },
  { key: 'cursor', label: 'Cursor', patterns: [/^cursor-agent$/i, /^cursor$/i, /cursor-agent/i] },
  { key: 'trae', label: 'Trae', patterns: [/^trae/i, /trae[-_]?cli/i, /trae[-_]?agent/i] },
  { key: 'deepseek', label: 'DeepSeek Harness', patterns: [/^dsh$/i, /deepseek[-_ ]?harness/i] },
  { key: 'workbuddy', label: 'WorkBuddy', patterns: [/^workbuddy/i, /work[-_]?buddy/i] },
  { key: 'qoder', label: 'Qoder', patterns: [/^qoder/i, /qoder[-_]?cn/i] },
  { key: 'claude', label: 'Claude Code', patterns: [/^claude$/i, /claude[-_]?code/i] },
  { key: 'codex', label: 'Codex CLI', patterns: [/^codex$/i, /codex[-_]?cli/i] },
  { key: 'gemini', label: 'Gemini CLI', patterns: [/^gemini$/i] },
  { key: 'aider', label: 'Aider', patterns: [/^aider$/i] },
  { key: 'windsurf', label: 'Windsurf', patterns: [/^windsurf/i, /^codeium/i] },
  { key: 'copilot', label: 'Copilot CLI', patterns: [/^copilot$/i, /github[-_]?copilot/i] }
];

const UNKNOWN_AGENT = { key: 'unknown', label: '未知执行器', bin: '' };

const versionCache = new Map();

function firstToken(commandStr) {
  const str = String(commandStr || '').trim();
  if (!str) return '';
  if (str.startsWith('"') || str.startsWith("'")) {
    const quote = str[0];
    const end = str.indexOf(quote, 1);
    return end > 0 ? str.slice(1, end) : str.slice(1);
  }
  return str.split(/\s+/)[0];
}

function matchAgentByText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  for (const item of AGENT_CATALOG) {
    if (item.patterns.some((re) => re.test(raw))) {
      return { key: item.key, label: item.label };
    }
  }
  return null;
}

/**
 * 识别一条 Agent CLI 命令对应的执行器
 * 优先级：显式 env（WEPIVOT_AGENT）> 可执行文件名 > 整条命令文本
 */
function detectAgent(command) {
  const envAgent = matchAgentByText(process.env.WEPIVOT_AGENT || '');
  const bin = firstToken(command);
  const baseBin = bin ? path.basename(bin) : '';
  const matched = (baseBin && matchAgentByText(baseBin)) || matchAgentByText(String(command || '')) || envAgent;
  if (!matched) return { ...UNKNOWN_AGENT, bin: baseBin };
  // 兼容旧版 sh -c 'agy ...' 包装命令：还原真实可执行名 agy 以便读取版本
  let resolvedBin = baseBin;
  if (matched.key === 'antigravity' && (!resolvedBin || /^(?:sh|bash|zsh)$/i.test(resolvedBin))) {
    resolvedBin = 'agy';
  }
  return { key: matched.key, label: matched.label, bin: resolvedBin };
}

/** 读取 CLI 版本号（失败或超时均不影响主流程，结果按 bin 缓存） */
function resolveAgentVersion(bin, { timeoutMs = 2000 } = {}) {
  const name = String(bin || '').trim();
  if (!name) return '';
  if (versionCache.has(name)) return versionCache.get(name);
  const os = require('os');
  const env = {
    ...process.env,
    PATH: [
      process.env.PATH || '',
      '/usr/local/bin',
      '/opt/homebrew/bin',
      path.join(os.homedir(), '.local/bin'),
      path.join(os.homedir(), '.npm-global/bin')
    ]
      .filter(Boolean)
      .join(':')
  };
  let version = '';
  try {
    const out = execFileSync(name, ['--version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
      env
    });
    const match = String(out || '').match(/\d+\.\d+(?:\.\d+)?(?:[-.\w]+)?/);
    version = match ? match[0] : '';
  } catch (_err) {
    version = '';
  }
  versionCache.set(name, version);
  return version;
}

function toNumber(raw) {
  const cleaned = String(raw || '').replace(/,/g, '').trim();
  if (!cleaned) return null;
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) && num >= 0 ? Math.round(num * 100) / 100 : null;
}

// 额度耗尽的特征输出：不同 CLI 的措辞差异很大，统一收敛成一个标记
const QUOTA_EXHAUSTED_PATTERNS = [
  /account_quota/i,
  /insufficient\s+balance/i,
  /weekly usage limit/i,
  /usage limit reached/i,
  /reached your (?:weekly |daily |monthly )?usage limit/i,
  /you've hit your usage limit/i,
  /quota (?:exceeded|exhausted|reached)/i,
  /insufficient_quota/i,
  /credit balance is too low/i,
  /out of credits/i,
  /usage limit will reset/i
];

/**
 * 从 CLI 输出解析积分 / 额度用量
 * 返回 credits_used / quota_used / quota_total / quota_unit / quota_exhausted / usage_source
 * usage_source: cli-output（读到真实数值） | unknown（仅识别到耗尽标记或完全未提供）
 */
function parseQuotaUsage(output) {
  const text = String(output || '');
  const result = {
    credits_used: null,
    quota_used: null,
    quota_total: null,
    quota_unit: '',
    quota_exhausted: false,
    usage_source: 'unknown'
  };
  if (!text) return result;

  result.quota_exhausted = QUOTA_EXHAUSTED_PATTERNS.some((re) => re.test(text));

  // 1. quota 已用 / 总额（如 "quota: 120/500"）
  const pair = text.match(
    /\b(?:quota|usage|credits?)\b[^\d\n]{0,24}(\d[\d,.]*)\s*\/\s*(\d[\d,.]*)\s*(credits?|points?|requests?|tokens?|%)?/i
  );
  if (pair) {
    const used = toNumber(pair[1]);
    const total = toNumber(pair[2]);
    if (used !== null && total !== null && total > 0) {
      result.quota_used = used;
      result.quota_total = total;
      const unit = String(pair[3] || '').toLowerCase();
      result.quota_unit =
        unit === '%' ? 'percent' : unit.startsWith('credit') ? 'credits' : unit || (/credit/i.test(pair[0]) ? 'credits' : 'requests');
      result.usage_source = 'cli-output';
    }
  }

  // 2. 剩余额度百分比（如 agy usage 的 "Weekly Limit Remaining\t30%"）
  if (result.quota_total === null) {
    const remPct = text.match(/(?:weekly|five\s+hour|daily)?\s*limit\s+remaining[^\d\n]{0,16}(\d{1,3}(?:[.,]\d+)?)\s*%/i);
    if (remPct) {
      const remainingVal = toNumber(remPct[1]);
      if (remainingVal !== null && remainingVal <= 100) {
        result.quota_used = Math.round((100 - remainingVal) * 100) / 100;
        result.quota_total = 100;
        result.quota_unit = 'percent';
        result.usage_source = 'cli-output';
      }
    }
  }

  // 2.1 剩余额度数值（如 "remaining credits: 42"，排除百分比避免误判）
  const remaining = text.match(/\bremaining\b[^\d\n]{0,20}(\d[\d,.]*)\s*(credits?|points?|requests?)?(?!\s*%)/i);
  if (result.quota_total === null && remaining) {
    const left = toNumber(remaining[1]);
    if (left !== null) {
      result.quota_used = 0;
      result.quota_total = left;
      result.quota_unit = String(remaining[2] || 'credits').toLowerCase();
      result.usage_source = 'cli-output';
    }
  }

  // 3. 积分消耗（如 "credits used: 12" / "12 credits consumed"）
  const usedPatterns = [
    /(?:credits?|points?)[\s_-]*(?:used|consumed|spent)\s*[:=]?\s*(\d[\d,.]*)/i,
    /(?:used|consumed|spent)[\s_-]*(?:credits?|points?)\s*[:=]?\s*(\d[\d,.]*)/i,
    /(\d[\d,.]*)\s*(?:credits?|points?)\s*(?:used|consumed|spent)/i
  ];
  for (const re of usedPatterns) {
    const m = text.match(re);
    if (m) {
      const used = toNumber(m[1]);
      if (used !== null) {
        result.credits_used = used;
        if (!result.quota_unit) result.quota_unit = 'credits';
        result.usage_source = 'cli-output';
        break;
      }
    }
  }

  // 4. 百分比进度（如 "weekly usage: 82% used"）
  if (result.quota_total === null) {
    const pctPatterns = [
      /(\d{1,3}(?:[.,]\d+)?)\s*%\s*(?:of\s*)?[^\n]{0,24}(?:usage|quota|limit)/i,
      /(?:usage|quota|limit)\b[^\n]{0,24}?(\d{1,3}(?:[.,]\d+)?)\s*%/i
    ];
    const pct = pctPatterns.map((re) => text.match(re)).find(Boolean);
    if (pct) {
      const value = toNumber(pct[1]);
      if (value !== null && value <= 100) {
        result.quota_used = value;
        result.quota_total = 100;
        result.quota_unit = 'percent';
        result.usage_source = 'cli-output';
      }
    }
  }

  return result;
}

/** 执行前即可拿到的执行器信息（用于 running 上报） */
function describeAgent(command) {
  const agent = detectAgent(command);
  return {
    agent: agent.key,
    agent_label: agent.label,
    agent_version: resolveAgentVersion(agent.bin),
    agent_bin: agent.bin,
    credits_used: null,
    quota_used: null,
    quota_total: null,
    quota_unit: '',
    quota_exhausted: false,
    usage_source: 'unknown'
  };
}

/** 执行结束后合并输出解析结果，得到完整执行器 + 额度信息 */
function describeAgentWithUsage(command, output) {
  return {
    ...describeAgent(command),
    ...parseQuotaUsage(output)
  };
}

/** 合并多轮执行（主流程 + 格式修正/自愈重跑）的执行器信息：积分累加，额度取最新 */
function mergeAgentMeta(base, next) {
  if (!next) return base || {};
  const merged = { ...(base || {}), ...next };
  merged.credits_used = Math.round(((Number((base || {}).credits_used) || 0) + (Number(next.credits_used) || 0)) * 100) / 100;
  if (next.usage_source === 'unknown' && base && base.usage_source && base.usage_source !== 'unknown') {
    merged.usage_source = base.usage_source;
  }
  if ((next.quota_total === null || next.quota_total === undefined) && base && base.quota_total !== null && base.quota_total !== undefined) {
    merged.quota_used = base.quota_used;
    merged.quota_total = base.quota_total;
    merged.quota_unit = base.quota_unit;
  }
  merged.quota_exhausted = Boolean((base || {}).quota_exhausted || next.quota_exhausted);
  return merged;
}

/** 归一化成上报字段（缺省值保证平台侧不会收到 undefined） */
function toReportFields(meta = {}) {
  return {
    agent: meta.agent || 'unknown',
    agent_label: meta.agent_label || '',
    agent_version: meta.agent_version || '',
    credits_used: Number(meta.credits_used) || 0,
    quota_used: meta.quota_used === null || meta.quota_used === undefined ? null : Number(meta.quota_used),
    quota_total: meta.quota_total === null || meta.quota_total === undefined ? null : Number(meta.quota_total),
    quota_unit: meta.quota_unit || '',
    quota_exhausted: Boolean(meta.quota_exhausted),
    usage_source: meta.usage_source || 'unknown'
  };
}

module.exports = {
  AGENT_CATALOG,
  detectAgent,
  resolveAgentVersion,
  parseQuotaUsage,
  describeAgent,
  describeAgentWithUsage,
  mergeAgentMeta,
  toReportFields
};
