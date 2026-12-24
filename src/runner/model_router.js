// 智能模型路由与自动降级重试链（Model Routing & Fallback Chain）：
// 1. 轻量任务（如 JSON 格式修正）优先使用 fast_model 降低成本与时延
// 2. 复杂多文件需求在配置了 reasoning_model 时自动升级推理模型
// 3. 遇到 MODEL_API_ERROR / CLI_TIMEOUT / 429 限流时自动沿 fallback_models 链路无感切换模型重试
'use strict';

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

/** 判断本次失败是否适合自动切换到下一个降级模型重试 */
function shouldFallbackToNextModel({ timedOut = false, code = 0, failureCategory = '', output = '' } = {}) {
  if (timedOut) return true;
  if (['MODEL_API_ERROR', 'CLI_TIMEOUT', 'QUOTA_EXCEEDED'].includes(failureCategory)) return true;
  if (code !== 0 && /(429|rate limit|quota|insufficient\s+balance|overloaded|502|503|504|timeout|ECONNRESET)/i.test(String(output || ''))) {
    return true;
  }
  return false;
}

module.exports = {
  normalizeModelList,
  assessComplexity,
  buildModelChain,
  shouldFallbackToNextModel
};
