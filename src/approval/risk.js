// 业务审批确定性风险分级规则（纯函数、可单测）
// 原则：规则可批准，LLM 只能否决；宁可多转人工，不可误批。
'use strict';

const MODULE_PREFIX = ['api/', 'web/', 'imERPScan/', 'deploy/', 'largescreen/'];

// 任一命中即强制转人工（level=high）
const HIGH_KEYWORD_RULES = [
  {
    reason: '涉及数据库结构/迁移/数据修复',
    re: /db\/migrate|migration|alter\s+table|批量修复|回填|生产数据/i
  },
  {
    reason: '涉及权限/鉴权/角色/菜单',
    re: /(?:权限|鉴权|角色|菜单|登录认证)|(?<![a-z0-9])(?:abilities|ability|auth|roles?|menus?|tokens?|secrets?)(?![a-z0-9])/i
  },
  {
    reason: '涉及资金/库存核销',
    re: /开票|回款|结算|核销|成本|合同价/i
  }
];

function splitLines(text) {
  return String(text || '').split(/\r?\n/);
}

function collectSectionLines(lines, startIdx) {
  const out = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (/^#{1,6}\s/.test(line)) break;
    if (!line) continue;
    if (/^(无|暂无|没有|未发现|none|n\/a)[。.，,\s]*$/i.test(line)) continue;
    out.push(line);
  }
  return out;
}

function isNegativeAcceptance(text) {
  const s = String(text || '')
    .replace(/^([-*+]|\d+[.)、])\s+/, '')
    .trim();
  return /^(无|暂无|没有|无需|不需要|不涉及|未定义|待定|tbd)/i.test(s);
}

/** 分析文档是否存在非空的「待确认 / 问题」清单 */
function hasOpenQuestions(markdown) {
  const text = String(markdown || '');
  if (!text.trim()) return false;
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const heading = line.match(/^#{1,6}\s*(.*)$/);
    if (
      heading &&
      /(待确认|待澄清|待明确|待补充|问题清单|存在的问题|遗留问题|开放问题|问题与|风险与问题|^问题$)/.test(heading[1].trim())
    ) {
      const items = collectSectionLines(lines, i);
      if (items.length > 0) return true;
    }
    // 行内「待确认：xxx」且内容非空、非“无”
    const inline = line.match(/^(?:[-*+]\s+|\d+[.)、]\s+)?待确认\s*[：:]\s*(.+)$/);
    if (inline) {
      const rest = inline[1].trim();
      if (rest && !/^(无|暂无|没有|已确认|不涉及|无需)/i.test(rest)) return true;
    }
    // 列表项明确写待确认且未写“无”
    if (/^([-*+]|\d+[.)、])\s+/.test(line) && /(待确认|待澄清|待明确|待补充)/.test(line)) {
      const tail = line.replace(/^([-*+]|\d+[.)、])\s+/, '').replace(/.*?(待确认|待澄清|待明确|待补充)\s*[：:]?/, '').trim();
      if (tail && !/^(无|暂无|没有|已确认|已明确|不涉及|无需)/i.test(tail)) return true;
    }
  }
  return false;
}

/** 分析文档是否包含至少 1 条可验证的验收标准 */
function hasAcceptanceCriteria(markdown) {
  const text = String(markdown || '');
  if (!text.trim()) return false;
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const heading = line.match(/^#{1,6}\s*(.*)$/);
    if (heading && /(验收标准|验收条件|验收项|验收清单|验收要点|acceptance criteria)/i.test(heading[1])) {
      const inline = heading[1].match(/(?:验收标准|验收条件|验收项|验收)[：:]\s*(.+)$/);
      if (inline) {
        const rest = inline[1].trim();
        if (rest && !isNegativeAcceptance(rest)) return true;
      }
      const items = collectSectionLines(lines, i).filter(
        (item) => !isNegativeAcceptance(item) && (/^([-*+]|\d+[.)、])\s+/.test(item) || item.length >= 4)
      );
      if (items.length > 0) return true;
    }
    const plain = line.match(/^\*{0,2}验收标准\*{0,2}\s*[：:]\s*(.+)$/);
    if (plain) {
      const rest = plain[1].trim();
      if (rest && !isNegativeAcceptance(rest)) return true;
    }
  }
  return lines.some((raw) => {
    const line = raw.trim();
    if (!/^([-*+]|\d+[.)、])\s+/.test(line)) return false;
    if (/(无需|不需要|不涉及|没有|暂无|待定|tbd).{0,6}(验收|验证)/i.test(line)) return false;
    return /(验收|预期结果|应当显示|应显示|应返回|可验证|回归验证|不再复现|不报错)/.test(line);
  });
}

/** 需求是否曾经被人工驳回后重新分析（此时不再自动批准，避免循环） */
function wasRejectedBefore(demand) {
  if (!demand) return false;
  if (demand.ai_rejected_at || demand.rejected_at) return true;
  if (Number(demand.ai_reject_count) > 0 || Number(demand.rejection_count) > 0) return true;
  if (Number(demand.ai_analysis_round) > 1 || Number(demand.ai_revision_count) > 1) return true;
  if (String(demand.ai_stage || '') === 'rejected') return true;
  if (['ai_previous_stage', 'previous_ai_stage'].some((k) => String(demand[k] || '') === 'rejected')) {
    return true;
  }

  const events = Array.isArray(demand.events) ? demand.events : [];
  for (const ev of events) {
    if (!ev) continue;
    const type = String(ev.event_type || ev.type || '').toLowerCase();
    if (type.includes('reject')) return true;
    const statuses = [ev.from_status, ev.to_status, ev.status, ev.ai_stage]
      .filter(Boolean)
      .map((s) => String(s).trim().toLowerCase());
    if (statuses.some((s) => s === 'rejected' || s === '已退回' || s === '已退回重分析')) return true;
    const text = [ev.from_status, ev.to_status, ev.public_note, ev.internal_note, ev.title, ev.summary]
      .filter(Boolean)
      .join(' ');
    if (/human_reject|驳回重新分析|人工驳回|已驳回|退回重新分析|退回重析|驳回重析|人工退回/.test(text)) return true;
  }

  const corrections = Array.isArray(demand.corrections) ? demand.corrections : [];
  for (const c of corrections) {
    if (!c) continue;
    const text = [c.stage, c.source, c.summary, c.reason, c.message].filter(Boolean).join(' ');
    if (/reject|驳回|退回/.test(text)) return true;
  }
  return false;
}

function normalizeTarget(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/**
 * 对需求做确定性风险分级
 * @returns {{level:'low'|'high'|'unknown', autoApprove:boolean, reasons:string[], signals:object}}
 */
function classifyRisk(demand) {
  const d = demand || {};
  const changes = Array.isArray(d.ai_proposed_changes) ? d.ai_proposed_changes : [];
  const hoursRaw =
    d.ai_estimated_hours !== undefined && d.ai_estimated_hours !== null && d.ai_estimated_hours !== ''
      ? d.ai_estimated_hours
      : d.planned_hours;
  const hours = Number(hoursRaw) || 0;
  const markdown = String(d.ai_analysis_markdown || '');
  const text = `${markdown}\n${JSON.stringify(changes)}`;

  const files = changes.map((c) => normalizeTarget(c && c.target));
  const moduleSet = new Set();
  for (const file of files) {
    const prefix = MODULE_PREFIX.find((p) => file.startsWith(p));
    if (prefix) moduleSet.add(prefix);
  }
  const newFiles = changes.filter((c) => c && String(c.action || '').toLowerCase() === 'create').length;
  const highRiskChanges = changes.filter((c) => c && String(c.risk || '').toLowerCase() === 'high').length;
  const mediumRiskChanges = changes.filter((c) => c && String(c.risk || '').toLowerCase() === 'medium').length;
  const emptyChanges = changes.length === 0;
  const allHighRisk = !emptyChanges && changes.every((c) => c && String(c.risk || '').toLowerCase() === 'high');
  const highKeywordHits = HIGH_KEYWORD_RULES.filter((r) => r.re.test(text)).map((r) => r.reason);
  const openQuestions = hasOpenQuestions(markdown);
  const acceptanceCriteria = hasAcceptanceCriteria(markdown);

  const signals = {
    highKeyword: highKeywordHits.length > 0,
    highKeywordHits,
    modules: moduleSet.size,
    moduleList: Array.from(moduleSet),
    files: changes.length,
    newFiles,
    hours,
    emptyChanges,
    highRiskChanges,
    mediumRiskChanges,
    allHighRisk,
    openQuestions,
    hasAcceptanceCriteria: acceptanceCriteria
  };

  const reasons = [];
  let high = false;

  if (signals.highKeyword) {
    high = true;
    reasons.push(`命中高风险关键词：${highKeywordHits.join('、')}`);
  }
  if (signals.modules >= 2) {
    high = true;
    reasons.push(`跨 ${signals.modules} 个模块（${signals.moduleList.join('、')}）`);
  }
  if (signals.files > 5) {
    high = true;
    reasons.push(`改动文件 ${signals.files} 个（超过 5 个）`);
  }
  if (signals.newFiles >= 2) {
    high = true;
    reasons.push(`新增文件 ${signals.newFiles} 个（达到 2 个及以上）`);
  }
  if (hours > 8) {
    high = true;
    reasons.push(`预估工时 ${hours}h（超过 8h）`);
  }
  if (signals.emptyChanges) {
    high = true;
    reasons.push('改造清单为空');
  }
  if (signals.allHighRisk) {
    high = true;
    reasons.push('改造清单全部为高风险');
  } else if (signals.highRiskChanges > 0) {
    high = true;
    reasons.push(`改造清单含 ${signals.highRiskChanges} 项高风险改动`);
  }
  if (signals.openQuestions) {
    high = true;
    reasons.push('分析文档存在待确认/问题清单');
  }
  if (!acceptanceCriteria) {
    high = true;
    reasons.push('分析文档缺少明确验收标准');
  }

  const lowConditions =
    !high &&
    !signals.emptyChanges &&
    signals.modules <= 1 &&
    signals.files > 0 &&
    signals.files <= 3 &&
    signals.newFiles === 0 &&
    hours > 0 &&
    hours <= 4 &&
    signals.highRiskChanges === 0 &&
    signals.mediumRiskChanges === 0 &&
    acceptanceCriteria &&
    !signals.openQuestions;

  if (!high && lowConditions) {
    reasons.push(
      `单模块、改动文件 ${signals.files} 个且无新增、预估 ${hours}h、均为低风险，含明确验收标准`
    );
  } else if (!high) {
    if (signals.emptyChanges) reasons.push('改造清单为空');
    if (signals.files > 3) reasons.push(`改动文件 ${signals.files} 个（超过 3 个）`);
    if (signals.newFiles > 0) reasons.push(`存在新增文件 ${signals.newFiles} 个`);
    if (hours <= 0) reasons.push('缺少预估工时');
    else if (hours > 4) reasons.push(`预估工时 ${hours}h（超过 4h）`);
    if (signals.mediumRiskChanges > 0) reasons.push(`改造清单含 ${signals.mediumRiskChanges} 项中风险改动`);
    if (!reasons.length) reasons.push('未完全满足低风险白名单条件，保守转人工');
  }

  const level = high ? 'high' : lowConditions ? 'low' : 'unknown';
  return {
    level,
    autoApprove: level === 'low',
    reasons,
    signals
  };
}

module.exports = {
  MODULE_PREFIX,
  HIGH_KEYWORD_RULES,
  classifyRisk,
  hasOpenQuestions,
  hasAcceptanceCriteria,
  wasRejectedBefore
};
