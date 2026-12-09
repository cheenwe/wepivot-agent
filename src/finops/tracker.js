// FinOps Token 消耗统计与每日预算熔断器：
// 1. 从 Agent CLI 输出正则提取 input_tokens / output_tokens（缺失时按 chars / 3.5 估算并标记 estimated: true）
// 2. 按日聚合写入 ~/.wepivot/runtime/<profile>/usage.json（含今日总 Token、耗时、成功/失败、各模型分布与估算费用）
// 3. Daemon 认领前调用 checkBudget(profile) 检查全局 daily_max_tokens / daily_budget_usd，超限自动熔断（次日 0 点恢复）
'use strict';

const fs = require('fs');
const path = require('path');
const { loadGlobalConfig, loadConfig, listProfiles, atomicWriteJson, readJson } = require('../config/loader');
const { getRuntimePaths, ensureRuntimeDirs } = require('../daemon/scheduler');

const MAX_RETAINED_DAYS = 30;
const CHARS_PER_TOKEN = 3.5;

// 估算单价（美元 / 100 万 Tokens），用于 daily_budget_usd 预算熔断
const MODEL_PRICING_PER_M = [
  { match: /opus/i, input: 15, output: 75 },
  { match: /sonnet/i, input: 3, output: 15 },
  { match: /haiku/i, input: 0.8, output: 4 },
  { match: /codex|gpt-5/i, input: 2, output: 10 },
  { match: /gpt-4o-mini/i, input: 0.15, output: 0.6 },
  { match: /gpt-4/i, input: 2.5, output: 10 },
  { match: /gemini.*flash/i, input: 0.3, output: 2.5 },
  { match: /gemini/i, input: 1.25, output: 10 }
];
const DEFAULT_PRICING_PER_M = { input: 3, output: 15 };

function todayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function usageFilePath(profile) {
  return getRuntimePaths(profile).usageFile;
}

function parseFormattedInt(raw) {
  const cleaned = String(raw || '').replace(/,/g, '').trim();
  const num = Number.parseInt(cleaned, 10);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

/**
 * 从 CLI 标准输出 / 结构化日志提取 Token 用量；
 * 若底层 CLI 未显式输出 Token，则按 Math.ceil(chars / 3.5) 估算并标记 estimated: true
 */
function extractTokenUsage(output, promptText = '') {
  const text = String(output || '');
  let inputTokens = null;
  let outputTokens = null;

  // 1. 尝试 JSON / key=value 形式（如 Claude / Codex / API JSON 日志，取最后一次汇总值）
  const inputPatterns = [
    /"(?:input_tokens|prompt_tokens)"\s*:\s*(\d[\d,]*)/gi,
    /\b(?:input_tokens|prompt_tokens)\s*[:=]\s*(\d[\d,]*)/gi,
    /\binput\s+tokens?\s*[:=]\s*(\d[\d,]*)/gi,
    /\bprompt\s+tokens?\s*[:=]\s*(\d[\d,]*)/gi
  ];
  for (const re of inputPatterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const val = parseFormattedInt(m[1]);
      if (val !== null) inputTokens = val;
    }
    if (inputTokens !== null) break;
  }

  const outputPatterns = [
    /"(?:output_tokens|completion_tokens)"\s*:\s*(\d[\d,]*)/gi,
    /\b(?:output_tokens|completion_tokens)\s*[:=]\s*(\d[\d,]*)/gi,
    /\boutput\s+tokens?\s*[:=]\s*(\d[\d,]*)/gi,
    /\bcompletion\s+tokens?\s*[:=]\s*(\d[\d,]*)/gi
  ];
  for (const re of outputPatterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const val = parseFormattedInt(m[1]);
      if (val !== null) outputTokens = val;
    }
    if (outputTokens !== null) break;
  }

  // 2. 兼容仅输出总 Token 数（例如 codex exec 末尾的 "tokens used\n12,345" 或 "total_tokens": 12345）
  if (inputTokens === null && outputTokens === null) {
    let totalOnly = null;
    const totalPatterns = [
      /"total_tokens"\s*:\s*(\d[\d,]*)/gi,
      /\btotal_tokens\s*[:=]\s*(\d[\d,]*)/gi,
      /tokens\s+used\s*[:\r\n]+\s*(\d[\d,]*)/gi
    ];
    for (const re of totalPatterns) {
      let m;
      while ((m = re.exec(text)) !== null) {
        const val = parseFormattedInt(m[1]);
        if (val !== null) totalOnly = val;
      }
      if (totalOnly !== null) break;
    }
    if (totalOnly !== null && totalOnly > 0) {
      // 按 Prompt 与输出字符占比拆分总 Token
      const inChars = Math.max(String(promptText || '').length, 1);
      const outChars = Math.max(text.length, 1);
      const ratio = inChars / (inChars + outChars);
      inputTokens = Math.max(1, Math.round(totalOnly * ratio));
      outputTokens = Math.max(0, totalOnly - inputTokens);
      return {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
        estimated: false
      };
    }
  }

  // 3. 若缺失任一侧，按 chars / 3.5 估算并标记 estimated: true
  const estimated = inputTokens === null || outputTokens === null;
  if (inputTokens === null) {
    inputTokens = Math.ceil(String(promptText || '').length / CHARS_PER_TOKEN);
  }
  if (outputTokens === null) {
    outputTokens = Math.ceil(text.length / CHARS_PER_TOKEN);
  }

  return {
    input_tokens: Math.max(0, inputTokens),
    output_tokens: Math.max(0, outputTokens),
    total_tokens: Math.max(0, inputTokens) + Math.max(0, outputTokens),
    estimated
  };
}

function estimateCostUsd(model, inputTokens, outputTokens) {
  const m = String(model || '');
  const pricing = MODEL_PRICING_PER_M.find((p) => p.match.test(m)) || DEFAULT_PRICING_PER_M;
  const cost =
    ((Number(inputTokens) || 0) / 1_000_000) * pricing.input +
    ((Number(outputTokens) || 0) / 1_000_000) * pricing.output;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

function emptyDayBucket(dateStr) {
  return {
    date: dateStr,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    estimated_cost_usd: 0,
    duration_ms: 0,
    runs: 0,
    succeeded: 0,
    failed: 0,
    estimated_runs: 0,
    models: {}
  };
}

function loadUsageStore(profile) {
  const file = usageFilePath(profile);
  const data = readJson(file);
  if (!data || typeof data !== 'object' || !data.days || typeof data.days !== 'object') {
    return { days: {}, updated_at: null };
  }
  return data;
}

function saveUsageStore(profile, store) {
  ensureRuntimeDirs(profile);
  // 仅保留最近 MAX_RETAINED_DAYS 天记录
  const keys = Object.keys(store.days || {}).sort();
  while (keys.length > MAX_RETAINED_DAYS) {
    const oldest = keys.shift();
    delete store.days[oldest];
  }
  store.updated_at = new Date().toISOString();
  atomicWriteJson(usageFilePath(profile), store, 0o600);
  return store;
}

/**
 * 记录一次 CLI 执行的 Token 消耗与耗时到 ~/.wepivot/runtime/<profile>/usage.json
 */
function recordUsage(
  profile,
  {
    model = 'default',
    input_tokens = 0,
    output_tokens = 0,
    estimated = false,
    duration_ms = 0,
    succeeded = true,
    stage = '',
    demand_id = null,
    date = null
  } = {}
) {
  if (!profile) return null;
  const day = date || todayKey();
  const inTok = Math.max(0, Math.round(Number(input_tokens) || 0));
  const outTok = Math.max(0, Math.round(Number(output_tokens) || 0));
  const totTok = inTok + outTok;
  const durMs = Math.max(0, Math.round(Number(duration_ms) || 0));
  const modelKey = String(model || 'default').trim() || 'default';
  const costUsd = estimateCostUsd(modelKey, inTok, outTok);

  const store = loadUsageStore(profile);
  const bucket = store.days[day] || emptyDayBucket(day);
  bucket.input_tokens += inTok;
  bucket.output_tokens += outTok;
  bucket.total_tokens += totTok;
  bucket.estimated_cost_usd = Math.round((bucket.estimated_cost_usd + costUsd) * 1_000_000) / 1_000_000;
  bucket.duration_ms += durMs;
  bucket.runs += 1;
  if (succeeded) bucket.succeeded += 1;
  else bucket.failed += 1;
  if (estimated) bucket.estimated_runs += 1;

  bucket.models = bucket.models || {};
  const m = bucket.models[modelKey] || {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    estimated_cost_usd: 0,
    duration_ms: 0,
    runs: 0,
    succeeded: 0,
    failed: 0
  };
  m.input_tokens += inTok;
  m.output_tokens += outTok;
  m.total_tokens += totTok;
  m.estimated_cost_usd = Math.round((m.estimated_cost_usd + costUsd) * 1_000_000) / 1_000_000;
  m.duration_ms += durMs;
  m.runs += 1;
  if (succeeded) m.succeeded += 1;
  else m.failed += 1;
  bucket.models[modelKey] = m;

  store.days[day] = bucket;
  saveUsageStore(profile, store);

  return {
    date: day,
    profile,
    stage,
    demand_id,
    model: modelKey,
    input_tokens: inTok,
    output_tokens: outTok,
    total_tokens: totTok,
    estimated,
    estimated_cost_usd: costUsd,
    duration_ms: durMs,
    today: bucket
  };
}

function getTodayUsage(profile, date = todayKey()) {
  const store = loadUsageStore(profile);
  const bucket = store.days && store.days[date] ? store.days[date] : emptyDayBucket(date);
  const avgDurationMs = bucket.runs > 0 ? Math.round(bucket.duration_ms / bucket.runs) : 0;
  return {
    ...bucket,
    avg_duration_ms: avgDurationMs
  };
}

function getGlobalTodayUsage(date = todayKey()) {
  const agg = emptyDayBucket(date);
  let profiles = [];
  try {
    profiles = listProfiles().map((p) => p.name);
  } catch (_err) {
    profiles = [];
  }
  for (const name of profiles) {
    const b = getTodayUsage(name, date);
    agg.input_tokens += b.input_tokens;
    agg.output_tokens += b.output_tokens;
    agg.total_tokens += b.total_tokens;
    agg.estimated_cost_usd = Math.round((agg.estimated_cost_usd + b.estimated_cost_usd) * 1_000_000) / 1_000_000;
    agg.duration_ms += b.duration_ms;
    agg.runs += b.runs;
    agg.succeeded += b.succeeded;
    agg.failed += b.failed;
    agg.estimated_runs += b.estimated_runs;
  }
  agg.avg_duration_ms = agg.runs > 0 ? Math.round(agg.duration_ms / agg.runs) : 0;
  return agg;
}

/**
 * 预算熔断检查（Daemon 认领前调用）：
 * - 检查全局 daily_max_tokens / daily_budget_usd（默认 0 表示不限制）
 * - 自动按本地自然日重置（次日 0 点自动恢复）
 */
function checkBudget(profile, cfg = null) {
  const date = todayKey();
  const globalCfg = loadGlobalConfig();
  let profileCfg = cfg;
  if (!profileCfg && profile) {
    try {
      profileCfg = loadConfig({ profile });
    } catch (_err) {
      profileCfg = {};
    }
  }
  profileCfg = profileCfg || {};

  const dailyMaxTokens = Math.max(
    0,
    Number(
      profileCfg.daily_max_tokens !== undefined && profileCfg.daily_max_tokens !== null
        ? profileCfg.daily_max_tokens
        : globalCfg.daily_max_tokens
    ) || 0
  );
  const dailyBudgetUsd = Math.max(
    0,
    Number(
      profileCfg.daily_budget_usd !== undefined && profileCfg.daily_budget_usd !== null
        ? profileCfg.daily_budget_usd
        : globalCfg.daily_budget_usd
    ) || 0
  );
  const maxTokensPerTask = Math.max(0, Number(profileCfg.max_tokens_per_task) || 0);

  const profileToday = profile ? getTodayUsage(profile, date) : emptyDayBucket(date);
  const globalToday = getGlobalTodayUsage(date);
  // 若 profile 尚未写入 profiles 列表（如单测场景），取 profileToday 与 globalToday 的较大值
  const effectiveTokens = Math.max(profileToday.total_tokens, globalToday.total_tokens);
  const effectiveCostUsd = Math.max(profileToday.estimated_cost_usd, globalToday.estimated_cost_usd);

  let exceeded = false;
  let reason = '';
  if (dailyMaxTokens > 0 && effectiveTokens >= dailyMaxTokens) {
    exceeded = true;
    reason = `已触发每日预算熔断（今日 Token ${effectiveTokens} / 上限 ${dailyMaxTokens}，次日 0 点自动恢复）`;
  } else if (dailyBudgetUsd > 0 && effectiveCostUsd >= dailyBudgetUsd) {
    exceeded = true;
    reason = `已触发每日预算熔断（今日预估费用 $${effectiveCostUsd.toFixed(4)} / 上限 $${dailyBudgetUsd}，次日 0 点自动恢复）`;
  }

  return {
    allowed: !exceeded,
    exceeded,
    code: exceeded ? 'BUDGET_EXCEEDED' : 'OK',
    status_label: exceeded ? '已触发每日预算熔断' : dailyMaxTokens > 0 || dailyBudgetUsd > 0 ? '正常' : '未限额',
    reason,
    date,
    today: profileToday,
    global_today: globalToday,
    limits: {
      daily_max_tokens: dailyMaxTokens,
      daily_budget_usd: dailyBudgetUsd,
      max_tokens_per_task: maxTokensPerTask
    }
  };
}

function formatTokens(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function formatDurationMs(ms) {
  const val = Math.max(0, Math.round(Number(ms) || 0));
  if (!val) return '0s';
  const sec = Math.round(val / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m${rem ? `${rem}s` : ''}`;
  const hr = Math.floor(min / 60);
  return `${hr}h${min % 60}m`;
}

module.exports = {
  todayKey,
  usageFilePath,
  extractTokenUsage,
  estimateCostUsd,
  recordUsage,
  getTodayUsage,
  getGlobalTodayUsage,
  checkBudget,
  formatTokens,
  formatDurationMs
};
