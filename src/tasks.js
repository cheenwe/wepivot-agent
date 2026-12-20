// 任务卡片渲染与分发：落盘 inbox/ 供编辑器 Agent 读取，可选调用外部命令/打开编辑器
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { ensureDir } = require('./config');

const STAGE_LABELS = {
  analysis: '需求分析',
  implementation: '批准后实施'
};

// 与平台看板一致的 AI 阶段文案：平台未返回 ai_stage_label 时本地兜底，避免两处说法不一致
const AI_STAGE_LABELS = {
  pending_analysis: '待分析',
  analyzing: '分析中',
  awaiting_approval: '待批准',
  approved: '已批准·待实施',
  implementing: '实施中',
  rejected: '已退回',
  completed: '已实施'
};

// AI 业务预审状态文案
const APPROVAL_STATUS_LABELS = {
  pending: 'AI 审批中',
  approved: '已自动批准',
  escalated: '待人工审批',
  failed: 'AI 审批失败'
};

function approvalLabelOf(approval) {
  if (!approval || !approval.status) return '';
  return APPROVAL_STATUS_LABELS[approval.status] || approval.status;
}

// 「待处理」只统计仍需要推进/人工确认的 AI 阶段；已完成、未启用、进行中（分析中/实施中）及已结束的不计入
const PENDING_AI_STAGES = new Set(['pending_analysis', 'awaiting_approval', 'approved', 'rejected']);
const TERMINAL_WORKFLOW_STATUSES = new Set(['done', 'closed', 'completed', 'cancelled', 'canceled']);
const TERMINAL_STATUS_LABELS = new Set(['已完成', '已关闭', '已取消']);
// 人工/AI 打过「已实施」标签的需求一律不再交给 AI，避免重复分析或实施
const AI_SKIP_TAGS = new Set(['已实施']);

function normalizeDemandTags(demand) {
  const raw = Array.isArray(demand && demand.tags) ? demand.tags : [];
  return raw
    .map((tag) => {
      if (typeof tag === 'string') return tag.trim();
      if (tag && typeof tag === 'object') return String(tag.name || tag.label || tag.title || '').trim();
      return '';
    })
    .filter(Boolean);
}

const AI_REWORK_PIPELINE_STAGES = new Set(['coding', 'qa_verify', 'review', 'merge_deploy', 'ci', 'distill']);

/** 工作流已完成 / 已加「已实施」标签：AI 跳过（处于活跃流水线或 QA/Review 打回待修时放行） */
function isDemandClosedForAi(demand) {
  if (!demand) return false;

  const statusKey = String(demand.status || '').toLowerCase();
  if (TERMINAL_WORKFLOW_STATUSES.has(statusKey)) return true;

  const statusLabel = String(demand.status_label || '').trim();
  if (TERMINAL_STATUS_LABELS.has(statusLabel)) return true;

  const pipelineStage = String(demand.pipeline_stage || '').toLowerCase();
  if (pipelineStage === 'done' || pipelineStage === 'handed_to_human') return true;

  const hasActiveRework =
    AI_REWORK_PIPELINE_STAGES.has(pipelineStage) ||
    String(demand.qa_status || '').toLowerCase() === 'rejected' ||
    String(demand.review_status || '').toLowerCase() === 'rejected' ||
    (Array.isArray(demand.corrections) && demand.corrections.length > 0);

  if (normalizeDemandTags(demand).some((tag) => AI_SKIP_TAGS.has(tag)) && !hasActiveRework) {
    return true;
  }

  return false;
}


function isQueueItemPending(item) {
  if (!item) return false;
  const status = String(item.status || '').toLowerCase();
  if (TERMINAL_WORKFLOW_STATUSES.has(status)) return false;
  const pipelineStage = String(item.pipeline_stage || '').toLowerCase();
  if (pipelineStage === 'done') return false;
  const stage = String(item.ai_stage || '').toLowerCase();
  return PENDING_AI_STAGES.has(stage);
}

const PIPELINE_STAGE_LABELS = {
  intake: '需求接入',
  spec_review: '需求评审',
  spec: '需求规格化',
  feasibility: '可行性评估',
  repo_match: '仓库定位',
  plan: '方案规划',
  coding: '编码实施',
  qa_verify: '功能校验',
  review: '代码评审',
  merge_deploy: '合并部署',
  ci: 'CI 验证',
  distill: '知识蒸馏',
  done: '已完成',
  handed_to_human: '已转人工'
};

const EDITOR_APPS = {
  antigravity: 'Antigravity',
  agy: 'Antigravity',
  trae: 'Trae',
  'trae-cn': 'Trae CN',
  cursor: 'Cursor',
  code: 'Visual Studio Code',
  vscode: 'Visual Studio Code',
  workbuddy: 'WorkBuddy',
  'workbuddy-ai': 'WorkBuddy AI'
};

const STAGE_ACTIONS = {
  analysis: [
    '1. `wepivot_claim_analysis` 原子认领（409 表示被其他 Agent 抢占，立即跳过）',
    '2. `wepivot_get_demand` 读取完整上下文：需求描述、截图、附件、退回意见、已有分析文档',
    '3. 附件用 `wepivot_download_attachment` 下载到本地后再解析',
    '4. 产出分析与拟改造清单，`wepivot_submit_analysis` 送审（进入 awaiting_approval，并默认自动归档/升级到项目「需求分析文档」目录且双向关联当前任务）',
    '5. 仅在需要补充其它架构/验收文档时才调用 `wepivot_documents`，并先 `action=list` 查重再 `upsert`/`patch` 递增版本，禁止重复建同名文档',
    '6. `wepivot_estimate` 回填预估工时',
    '7. 未批准前严禁改代码；中断必须先 `wepivot_release`'
  ],
  implementation: [
    '1. `wepivot_claim_implementation` 原子认领（409 立即跳过）',
    '2. 先 `wepivot_get_demand` 核对最新 `ai_approval_note` / `ai_analysis_markdown`（若人工在文档库修改过，以最新文档内容为准）与 `ai_proposed_changes`，严格按批准清单实施',
    '3. 真实执行语法检查、单测、前端构建，禁止虚构通过',
    '4. 超出批准范围的高风险改造：先 `wepivot_release` 并说明原因重新送审',
    '5. `wepivot_work_logs` 登记实际工时',
    '6. `wepivot_complete_implementation` 回传结果（进入 verifying）；public_note 禁止代码路径/表结构/密钥',
    '7. 完成后把结论回写到本卡片下方「处理记录」并 `wepivot_ack`'
  ]
};

function slugify(text, max = 40) {
  const ascii = String(text || '')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (ascii || 'demand').slice(0, max);
}

function stageKeyOf(demand) {
  const stage = String((demand && demand.ai_stage) || '');
  if (['pending_analysis', 'rejected'].includes(stage)) return 'analysis';
  if (stage === 'approved') return 'implementation';
  const pipeline = String((demand && demand.pipeline_stage) || '');
  if (['intake', 'spec_review', 'spec', 'feasibility', 'repo_match', 'plan'].includes(pipeline)) return 'analysis';
  if (['coding', 'qa_verify', 'review', 'merge_deploy', 'ci'].includes(pipeline)) return 'implementation';
  return '';
}

function fingerprintOf(demand) {
  return JSON.stringify([
    demand.ai_stage,
    demand.pipeline_stage || '',
    demand.trace_id || '',
    demand.status,
    demand.updated_at,
    (demand.ai_approval_note || '').length,
    (demand.attachments || []).length,
    (demand.image_urls || []).length,
    (demand.ai_analysis_markdown || '').length,
    (demand.ai_implementation_summary || '').length,
    (demand.events || []).length,
    (demand.corrections || []).length,
    (demand.found_not_touched || []).length
  ]);
}

function formatCorrections(demand, limit = 8) {
  const parts = [];
  const corrections = Array.isArray(demand && demand.corrections) ? demand.corrections : [];
  if (corrections.length) {
    const rows = corrections.slice(-limit).map((c, idx) => {
      if (typeof c === 'string') return `${idx + 1}. ${c}`;
      const tag = [c.stage || c.source || 'feedback', c.round ? `第${c.round}轮` : ''].filter(Boolean).join(' / ');
      const msg = c.summary || c.reason || c.message || c.details || JSON.stringify(c);
      const time = c.created_at ? ` (${String(c.created_at).replace('T', ' ').slice(0, 16)})` : '';
      return `${idx + 1}. [${tag}]${time} ${String(msg).trim()}`;
    });
    parts.push(rows.join('\n'));
  }
  const fnt = Array.isArray(demand && demand.found_not_touched) ? demand.found_not_touched : [];
  if (fnt.length) {
    const fntRows = fnt.slice(0, 10).map((item) => {
      if (typeof item === 'string') return `- ${item}`;
      return `- \`${item.file || item.path || '-'}\`：${item.note || item.reason || item.summary || ''}`;
    });
    parts.push('### 发现但未改动（Found-Not-Touched）\n' + fntRows.join('\n'));
  }
  return parts.join('\n\n');
}

function formatPriorChanges(demand) {
  const parts = [];
  const summary = String((demand && demand.ai_implementation_summary) || '').trim();
  const artifacts = demand && demand.ai_artifacts && typeof demand.ai_artifacts === 'object' ? demand.ai_artifacts : null;

  if (summary) {
    parts.push('### 前序实施结果与变更说明', summary);
  }
  if (artifacts) {
    const metaLines = [];
    if (artifacts.branch) metaLines.push(`- 前序分支：\`${artifacts.branch}\``);
    const files = Array.isArray(artifacts.all_files_changed) && artifacts.all_files_changed.length
      ? artifacts.all_files_changed
      : Array.isArray(artifacts.files_changed)
        ? artifacts.files_changed
        : [];
    if (files.length) {
      metaLines.push('- 前序已修改文件：');
      files.forEach((f) => metaLines.push(`  - \`${f}\``));
    }
    if (Array.isArray(artifacts.tests) && artifacts.tests.length) {
      metaLines.push('- 前序验证记录：');
      artifacts.tests.slice(0, 8).forEach((t) => {
        metaLines.push(`  - [${t.status || 'pass'}] \`${t.command || t.name || '-'}\`${t.detail ? `：${String(t.detail).slice(0, 120)}` : ''}`);
      });
    } else if (artifacts.test_result) {
      metaLines.push(`- 前序测试结果：${artifacts.test_result}`);
    }
    if (metaLines.length) {
      parts.push('### 前序改动文件与产物', metaLines.join('\n'));
    }
  }
  return parts.join('\n\n');
}

function formatRecentComments(demand, limit = 15) {
  const events = Array.isArray(demand && demand.events) ? demand.events : [];
  const rows = events
    .filter((ev) => {
      if (!ev || ev.event_type === 'worklog') return false;
      const pub = String(ev.public_note || '').trim();
      const intl = String(ev.internal_note || '').trim();
      return Boolean(pub || intl);
    })
    .slice(-limit);

  if (!rows.length) return '';
  return rows
    .map((ev) => {
      const time = ev.created_at ? String(ev.created_at).replace('T', ' ').slice(0, 16) : '';
      const role = ev.actor_type === 'Customer' ? '客户/手机端' : ev.actor_name || '团队';
      const pub = String(ev.public_note || '').trim();
      const intl = String(ev.internal_note || '').trim();
      const body = pub && intl && pub !== intl ? `${pub}（内部：${intl}）` : pub || intl;
      return `- [${time}] **${role}**：${body}`;
    })
    .join('\n');
}

function renderCard(demand, stageKey, cfg) {
  const lines = [];
  const stageLabel = STAGE_LABELS[stageKey] || stageKey;
  lines.push(`# [${demand.code || `#${demand.id}`}] ${demand.title || '未命名需求'}`);
  lines.push('');
  lines.push(`- 需求ID：${demand.id}`);
  lines.push(`- 连接：${cfg.name}${cfg.label && cfg.label !== cfg.name ? `（${cfg.label}）` : ''}`);
  const pipelineInfo = demand.pipeline_stage
    ? `，pipeline_stage=${demand.pipeline_stage}（${PIPELINE_STAGE_LABELS[demand.pipeline_stage] || demand.pipeline_stage}）`
    : '';
  lines.push(`- 当前阶段：${stageLabel}（ai_stage=${demand.ai_stage || '-'}${pipelineInfo}，status=${demand.status || '-'}）`);
  if (demand.trace_id) lines.push(`- Trace ID：${demand.trace_id}`);
  lines.push(`- 项目：${cfg.project_uuid || '-'}`);
  lines.push(`- 预估工时：${demand.ai_estimated_hours ?? demand.estimated_hours ?? '-'}`);
  lines.push(`- 更新时间：${demand.updated_at || '-'}`);
  lines.push(`- 平台地址：${cfg.domain}/`);
  lines.push(
    `- 执行前必读：先调用 \`wepivot_get_rules\` 拉取平台最新规则（本地缓存 ~/.wepivot/rules/${cfg.name}/instructions.md），后续实施严格按该规则`
  );

  if (demand.content) {
    lines.push('', '## 需求描述', '', String(demand.content).trim());
  }
  if (demand.ai_approval_note) {
    lines.push('', '## 人工审批/退回与补充意见', '', String(demand.ai_approval_note).trim());
  }
  const correctionsText = formatCorrections(demand);
  if (correctionsText) {
    lines.push('', '## CI / Review 纠偏记录（本轮优先修复）', '', correctionsText);
  }
  const priorChanges = formatPriorChanges(demand);
  if (priorChanges) {
    lines.push('', '## 前序修改与实施记录（二次完善必读）', '', priorChanges);
  }
  const recentComments = formatRecentComments(demand);
  if (recentComments) {
    lines.push('', '## 最近回复与补充说明（含手机端补充）', '', recentComments);
  }
  if (demand.ai_analysis_markdown) {
    lines.push('', '## 已有分析（提交/批准版本）', '', String(demand.ai_analysis_markdown).trim());
  }
  if (Array.isArray(demand.ai_proposed_changes) && demand.ai_proposed_changes.length) {
    lines.push('', '## 已批准的改造清单');
    for (const item of demand.ai_proposed_changes) {
      lines.push(
        `- \`${item.target || '-'}\`（${item.action || 'modify'}，风险 ${item.risk || '-'}）：${item.summary || ''}`
      );
    }
  }

  const images = Array.isArray(demand.image_urls) ? demand.image_urls : [];
  if (images.length) {
    lines.push('', '## 截图');
    images.forEach((url, idx) => lines.push(`- 截图${idx + 1}: ${url}`));
  }

  const attachments = Array.isArray(demand.attachments) ? demand.attachments : [];
  if (attachments.length) {
    lines.push('', '## 附件（需下载解析）');
    for (const att of attachments) {
      lines.push(
        `- ${att.file_name || att.name || '附件'}（attachment_id=${att.id}）→ \`wepivot_download_attachment { id: ${demand.id}, attachment_id: ${att.id} }\``
      );
    }
  }

  lines.push('', '## 本阶段动作清单', '', ...(STAGE_ACTIONS[stageKey] || []));
  lines.push('', '## 处理记录', '', '- （由本地 Agent 追加：结论 / 改动文件 / 测试命令与结果 / 工时）');
  lines.push('');
  return lines.join('\n');
}

function queueDir(cfg) {
  return path.join(cfg.inbox_dir, 'queue');
}

function cardPath(cfg, demand, stageKey) {
  const dir = path.join(cfg.inbox_dir, stageKey);
  ensureDir(dir);
  return path.join(dir, `${demand.id}-${slugify(demand.code || demand.title)}.md`);
}

function runCommand(cfg, env) {
  const cmd = cfg.dispatch && cfg.dispatch.command;
  if (!cmd) return '';
  const logDir = path.join(cfg.home_dir || '.', 'logs');
  ensureDir(logDir);
  const logFile = path.join(logDir, `dispatch-${env.WEPIVOT_DEMAND_ID}.log`);
  const fd = fs.openSync(logFile, 'a');
  const child = spawn('sh', ['-c', cmd], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, ...env }
  });
  child.unref();
  return logFile;
}

function openEditor(cfg, file) {
  const raw = (cfg.dispatch && cfg.dispatch.open_editor) || '';
  if (!raw) return '';
  const app = EDITOR_APPS[raw.toLowerCase()] || raw;
  if (process.platform === 'darwin') {
    const child = spawn('open', ['-a', app, file], { detached: true, stdio: 'ignore' });
    child.unref();
    return app;
  }
  const bin = raw === 'vscode' ? 'code' : raw;
  const child = spawn(bin, [file], { detached: true, stdio: 'ignore' });
  child.unref();
  return app;
}

/**
 * 分发单个需求：拉完整详情 → 写卡片 + 队列 JSON → 可选钩子/打开编辑器
 */
async function dispatchDemand(api, cfg, state, demandId, { force = false, source = 'sync' } = {}) {
  const demand = await api.getDemand(demandId);
  if (!demand || !demand.id) return { skipped: true, reason: 'not_found' };
  if (isDemandClosedForAi(demand)) return { skipped: true, reason: 'ai_skip:done_or_implemented' };

  const stageKey = stageKeyOf(demand);
  if (!stageKey) return { skipped: true, reason: `stage_not_dispatched:${demand.ai_stage}` };

  const fingerprint = fingerprintOf(demand);
  const existing = state.queue[String(demand.id)];
  if (!force && existing && existing.fingerprint === fingerprint) {
    return { skipped: true, reason: 'unchanged' };
  }

  ensureDir(cfg.inbox_dir);
  const file = cardPath(cfg, demand, stageKey);
  fs.writeFileSync(file, renderCard(demand, stageKey, cfg), 'utf8');

  ensureDir(queueDir(cfg));
  const payloadFile = path.join(queueDir(cfg), `${demand.id}.json`);
  fs.writeFileSync(
    payloadFile,
    `${JSON.stringify({ dispatched_at: new Date().toISOString(), stage: stageKey, demand }, null, 2)}\n`,
    'utf8'
  );

  const stageChanged = !existing || existing.ai_stage !== demand.ai_stage;
  state.queue[String(demand.id)] = {
    id: demand.id,
    code: demand.code || '',
    title: demand.title || '',
    stage: stageKey,
    ai_stage: demand.ai_stage,
    ai_stage_label: demand.ai_stage_label || AI_STAGE_LABELS[demand.ai_stage] || demand.ai_stage || '',
    pipeline_stage: demand.pipeline_stage || '',
    pipeline_mode: demand.pipeline_mode || 'full',
    status: demand.status,
    status_label: demand.status_label || '',
    fingerprint,
    card: file,
    payload: payloadFile,
    dispatched_at: new Date().toISOString(),
    updated_at: demand.updated_at,
    acked: false,
    source,
    // 保留自动分析与自动实施的进度，避免重复分发把状态清空；
    // AI 阶段变化（如被退回 rejected）时清空分析状态以便重跑，实施状态保留（含重试次数）
    auto: stageChanged ? undefined : existing && existing.auto,
    impl: existing && existing.impl
  };
  state.stats = state.stats || {};
  state.stats.dispatched = (state.stats.dispatched || 0) + 1;

  const env = {
    WEPIVOT_DEMAND_ID: String(demand.id),
    WEPIVOT_DEMAND_CODE: String(demand.code || ''),
    WEPIVOT_STAGE: stageKey,
    WEPIVOT_TASK_FILE: file,
    WEPIVOT_PAYLOAD_FILE: payloadFile,
    WEPIVOT_DOMAIN: cfg.domain
  };
  const logFile = runCommand(cfg, env);
  const editor = openEditor(cfg, file);

  return { skipped: false, file, payloadFile, stage: stageKey, logFile, editor };
}

module.exports = {
  STAGE_LABELS,
  AI_STAGE_LABELS,
  APPROVAL_STATUS_LABELS,
  approvalLabelOf,
  isQueueItemPending,
  isDemandClosedForAi,
  normalizeDemandTags,
  PIPELINE_STAGE_LABELS,
  STAGE_ACTIONS,
  stageKeyOf,
  fingerprintOf,
  formatPriorChanges,
  formatRecentComments,
  formatCorrections,
  renderCard,
  dispatchDemand,
  queueDir
};
