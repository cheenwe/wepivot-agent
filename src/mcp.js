// MCP 服务（stdio / JSON-RPC 2.0）：把 WePivot 平台能力暴露给 Trae / Cursor / WorkBuddy 等编辑器
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { WepivotApi } = require('./api');
const { loadState, saveState, readPid, isRunning } = require('./state');
const { ensureRules } = require('./rules');
const { ensureDir } = require('./config');
const { isQueueItemPending } = require('./tasks');
const { getNodeId, generateRunId } = require('./daemon/scheduler');
const { detectAgent, toReportFields } = require('./runner/agent_identity');

const PROTOCOL_VERSION = '2024-11-05';

// MCP 直连场景（Trae / Cursor / WorkBuddy / Qoder）没有本地子进程，
// 执行器身份来自 MCP initialize 的 clientInfo，用于 run 上报与监控台展示
const mcpClient = {
  agent: 'unknown',
  agent_label: '',
  agent_version: ''
};

const TOOLS = [
  {
    name: 'wepivot_ping',
    description: '自检：确认域名/Token 可用，返回可见项目与工作流状态',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'wepivot_get_rules',
    description:
      '【连接后第一步】拉取平台下发的 Agent 规则（instructions.md）与 Open Spec，并写入本地缓存；后续所有分析与实施必须遵循该规则',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: '强制重新拉取（默认用 6 小时内的缓存）' },
        include_spec: { type: 'boolean', description: '是否同时返回 Open Spec JSON' }
      }
    }
  },
  {
    name: 'wepivot_status',
    description: '本地状态：daemon 是否运行、事件游标、队列中的任务',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'wepivot_list_demands',
    description: '按阶段拉取需求列表，如 pending_analysis,rejected（待分析/打回）或 approved（已批准）',
    inputSchema: {
      type: 'object',
      properties: { stage: { type: 'string', description: '逗号分隔的阶段，默认全部' } }
    }
  },
  {
    name: 'wepivot_get_demand',
    description: '拉取单个需求完整上下文（描述、截图、附件、AI 分析与审批意见、评论）',
    inputSchema: {
      type: 'object',
      properties: { id: { type: ['integer', 'string'], description: '需求 ID' } },
      required: ['id']
    }
  },
  {
    name: 'wepivot_create_demand',
    description:
      '新建需求（需要平台开放 POST /demands；接口未上线时返回 404，请改为在平台手动建单）',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '需求标题（必填）' },
        description: { type: 'string', description: '需求描述（支持 Markdown）' },
        priority: { type: 'string', description: '优先级，如 high / medium / low（可选）' },
        demand_type: { type: 'string', description: '需求类型，如 feature / task / bug（可选）' }
      },
      required: ['title']
    }
  },
  {
    name: 'wepivot_claim_analysis',
    description: '原子认领需求分析（409 表示已被其他 Agent 抢占，必须立即跳过）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        model: { type: 'string', description: '本次分析使用的模型（可选，用于监控台统计）' }
      },
      required: ['id']
    }
  },
  {
    name: 'wepivot_submit_analysis',
    description: '提交需求分析与拟改造清单，状态流转为 awaiting_approval 等待人工批准',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        analysis_markdown: { type: 'string', description: 'Markdown 分析报告' },
        estimated_hours: { type: 'number' },
        proposed_changes: {
          type: 'array',
          description: '拟改造清单 [{target, action, summary, risk}]',
          items: { type: 'object' }
        },
        note: { type: 'string' },
        create_document: { type: 'boolean', description: '是否同步生成项目文档' },
        document_folder_name: { type: 'string' }
      },
      required: ['id', 'analysis_markdown']
    }
  },
  {
    name: 'wepivot_estimate',
    description: '回填/修订预估工时（记入项目研发成员名下）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        estimated_hours: { type: 'number' },
        note: { type: 'string' }
      },
      required: ['id', 'estimated_hours']
    }
  },
  {
    name: 'wepivot_claim_implementation',
    description: '原子认领实施（看板推进为进行中；409 立即跳过）。只有 ai_stage=approved 才允许',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        model: { type: 'string', description: '本次实施使用的模型（可选，用于监控台统计）' }
      },
      required: ['id']
    }
  },
  {
    name: 'wepivot_work_logs',
    description: '登记研发工时（实际/计划），汇总到成员工时。工时须为不少于 1 的正整数小时（禁止小数）；单人单条/单日上限 16 小时（超限平台自动换替代 Agent 分流）；与 complete_implementation.actual_hours 二选一禁止重复记账；多轮实施仅报本轮增量',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        hours: { type: 'integer', minimum: 1, description: '正整数小时（最少 1 小时，禁止小数；实际工时单人单条/单日上限 16）' },
        log_type: { type: 'string', enum: ['actual', 'planned'] },
        tags: { type: 'array', items: { type: 'string' } },
        progress: { type: 'string' }
      },
      required: ['id', 'hours']
    }
  },
  {
    name: 'wepivot_complete_implementation',
    description: '回传实施结果（默认推进至 verifying）。public_note 会展示给客户，禁止代码路径/表结构/密钥。若已通过 wepivot_work_logs 登记过本轮工时，切勿再传 actual_hours（两者二选一）；actual_hours 须为不少于 1 的正整数小时（上限 16）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        implementation_summary: { type: 'string' },
        public_note: { type: 'string' },
        actual_hours: { type: 'integer', minimum: 1, maximum: 16 },
        artifacts: { type: 'object' }
      },
      required: ['id', 'implementation_summary', 'public_note']
    }
  },
  {
    name: 'wepivot_release',
    description: '释放认领锁（异常中断或需重新送审前必须调用）',
    inputSchema: {
      type: 'object',
      properties: { id: { type: ['integer', 'string'] }, note: { type: 'string' } },
      required: ['id']
    }
  },
  {
    name: 'wepivot_poll_events',
    description: '增量拉取变更事件（最多挂起 20 秒），返回事件与 next_cursor',
    inputSchema: {
      type: 'object',
      properties: {
        after_id: { type: ['integer', 'string'], description: '游标，默认 latest' },
        wait_seconds: { type: 'number' }
      }
    }
  },
  {
    name: 'wepivot_queue',
    description: '本地任务队列（daemon 已分发的任务卡片与状态）',
    inputSchema: {
      type: 'object',
      properties: { include_acked: { type: 'boolean' } }
    }
  },
  {
    name: 'wepivot_ack',
    description: '标记本地任务已处理（仅更新本地队列，不回写平台）',
    inputSchema: {
      type: 'object',
      properties: { id: { type: ['integer', 'string'] }, note: { type: 'string' } },
      required: ['id']
    }
  },
  {
    name: 'wepivot_documents',
    description: '项目文档：list 查重 / upsert 新增或同目录同名覆盖更新 / patch 指定文档升级版本',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'upsert', 'patch'] },
        space: { type: 'string', enum: ['doc', 'wiki'], description: '文档空间：doc（需求/研发文档）或 wiki（团队Wiki）' },
        document_id: { type: ['integer', 'string'] },
        demand_id: { type: ['integer', 'string'] },
        folder_name: { type: 'string' },
        title: { type: 'string' },
        note: { type: 'string' },
        content: { type: 'string' }
      },
      required: ['action']
    }
  },
  {
    name: 'wepivot_report_usage',
    description: '登记本任务实际消耗的积分 / 额度（MCP 直连无法读取 CLI 输出时使用），用于监控台展示',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        credits_used: { type: 'number', description: '本次任务消耗的积分数' },
        quota_used: { type: 'number', description: '额度已用（可选）' },
        quota_total: { type: 'number', description: '额度总量（可选）' },
        quota_unit: { type: 'string', description: '额度单位：credits / requests / usd / percent' },
        note: { type: 'string' }
      },
      required: ['id']
    }
  },
  {
    name: 'wepivot_download_attachment',
    description: '下载需求附件到本地（默认 inbox/attachments/<demand_id>/）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        attachment_id: { type: ['integer', 'string'] },
        out_dir: { type: 'string' }
      },
      required: ['id', 'attachment_id']
    }
  },
  {
    name: 'wepivot_claim_stage',
    description: 'DevFlow 多角色流水线原子认领并自动拉取平台前置强注入知识（409=被占/防自审，429=预算或熔断）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        stage: { type: 'string', description: 'spec_review / feasibility / repo_match / plan / coding / qa_verify / review / merge_deploy / distill' },
        agent_role: { type: 'string' },
        lock_minutes: { type: 'number' }
      },
      required: ['id', 'stage']
    }
  },
  {
    name: 'wepivot_submit_stage',
    description: 'DevFlow 多角色阶段统一提交入口：spec / feasibility / repo_match / plan / answer_questions / coding / qa / review / mr / release / report_ci / oncall',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        stage: {
          type: 'string',
          enum: ['spec', 'feasibility', 'repo_match', 'plan', 'answer_questions', 'coding', 'qa', 'review', 'mr', 'release', 'report_ci', 'oncall']
        },
        payload: { type: 'object', description: '对应阶段的提交体参数' }
      },
      required: ['id', 'stage', 'payload']
    }
  },
  {
    name: 'wepivot_mention_agent',
    description: '同议题内 @ 唤醒指定角色 Agent 会诊、接力或请求独立代码审查（零转述共享现场）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        target_role: { type: 'string', description: '如 reviewer / backend_coder / qa_tester / distiller' },
        message: { type: 'string' },
        mention_type: { type: 'string', enum: ['consult', 'handoff', 'request_review', 'reply'] },
        target_agent_token_id: { type: 'integer' }
      },
      required: ['id', 'target_role', 'message']
    }
  },
  {
    name: 'wepivot_spawn_subtasks',
    description: '同议题拆出 1~10 条并行角色子任务（Fan-out），共享父需求上下文与 trace_id，全部完成后自动汇聚唤醒父需求',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        subtasks: { type: 'array', items: { type: 'object' } }
      },
      required: ['id', 'subtasks']
    }
  },
  {
    name: 'wepivot_get_trace',
    description: '查询需求端到端因果链路 Trace（关联子任务、AgentRun、知识资产与 AI 事件）',
    inputSchema: {
      type: 'object',
      properties: { id: { type: ['integer', 'string'] } },
      required: ['id']
    }
  },
  {
    name: 'wepivot_knowledge',
    description: '组织知识运行时：list 检索 / inject 阶段强注入 / distill 知识蒸馏沉淀文档 / feedback 过期降权反馈 / review 人工复核晋级',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'inject', 'distill', 'feedback', 'review'] },
        id: { type: ['integer', 'string'], description: '知识资产 ID（feedback/review 时必填）' },
        demand_id: { type: ['integer', 'string'] },
        stage: { type: 'string' },
        repo_name: { type: 'string' },
        payload: { type: 'object' }
      },
      required: ['action']
    }
  },
  {
    name: 'wepivot_metrics',
    description: '获取组织级交付效能、质量信号、知识飞轮与进化因果归因指标',
    inputSchema: {
      type: 'object',
      properties: {
        project_uuid: { type: 'string' },
        days: { type: 'integer' }
      }
    }
  }
];

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_err) {
      return [];
    }
  }
  return [];
}

function createHandlers(cfg, api) {
  // 执行器身份 + 积分额度上报（MCP 直连场景由编辑器侧会话驱动，无本地 CLI 输出可解析）
  const agentFields = (extra = {}) =>
    toReportFields({
      agent: mcpClient.agent,
      agent_label: mcpClient.agent_label,
      agent_version: mcpClient.agent_version,
      credits_used: extra.credits_used,
      quota_used: extra.quota_used === undefined ? null : extra.quota_used,
      quota_total: extra.quota_total === undefined ? null : extra.quota_total,
      quota_unit: extra.quota_unit || '',
      usage_source: extra.usage_source || (extra.credits_used ? 'mcp-report' : 'unknown')
    });

  const agentDisplayName = () =>
    mcpClient.agent_label ? `${cfg.label || cfg.name}（${mcpClient.agent_label}）` : cfg.label || cfg.name;

  const reportRun = async (payload) => {
    try {
      await api.reportRun({ project_uuid: cfg.project_uuid, node_id: getNodeId(), ...payload });
    } catch (_err) {
      /* 监控上报失败不阻塞工具调用 */
    }
  };

  const readMcpRun = (demandId) => {
    const state = loadState(cfg.name);
    const entry = state.queue[String(demandId)];
    return entry ? { run: entry.mcp_run || null, usage: entry.mcp_usage || null } : { run: null, usage: null };
  };

  const writeMcpEntry = (demandId, patch) => {
    const state = loadState(cfg.name);
    const key = String(demandId);
    const entry = state.queue[key] || (state.queue[key] = {});
    Object.assign(entry, patch);
    saveState(cfg.name, state);
    return entry;
  };

  const startRun = async (demandId, stage, model) => {
    const run = {
      run_id: generateRunId(),
      stage,
      model: model || 'default',
      attempt: 1,
      status: 'running',
      started_at: new Date().toISOString()
    };
    writeMcpEntry(demandId, { mcp_run: run });
    await reportRun({
      run_id: run.run_id,
      demand_id: demandId,
      stage,
      status: 'running',
      attempt: 1,
      model: run.model,
      ...agentFields(),
      started_at: run.started_at
    });
    return run;
  };

  const finishRun = async (demandId, status, extra = {}) => {
    const { run: existing, usage } = readMcpRun(demandId);
    const run = existing && existing.run_id
      ? existing
      : {
          run_id: generateRunId(),
          stage: extra.stage || 'analysis',
          model: extra.model || 'default',
          attempt: 1,
          status: 'running',
          started_at: new Date().toISOString()
        };
    const startedMs = Date.parse(run.started_at) || Date.now();
    const finishedIso = new Date().toISOString();
    const credits = extra.credits_used !== undefined ? extra.credits_used : usage && usage.credits_used;
    const payload = {
      run_id: run.run_id,
      demand_id: demandId,
      stage: run.stage,
      status,
      attempt: run.attempt || 1,
      model: extra.model || run.model,
      duration_ms: Math.max(0, Date.now() - startedMs),
      ...agentFields({
        credits_used: credits,
        quota_used: extra.quota_used !== undefined ? extra.quota_used : usage && usage.quota_used,
        quota_total: extra.quota_total !== undefined ? extra.quota_total : usage && usage.quota_total,
        quota_unit: extra.quota_unit || (usage && usage.quota_unit) || ''
      }),
      started_at: run.started_at,
      finished_at: finishedIso
    };
    if (extra.failure_category) payload.failure_category = extra.failure_category;
    if (extra.error_snippet) payload.error_snippet = extra.error_snippet;
    await reportRun(payload);
    writeMcpEntry(demandId, { mcp_run: { ...run, status, finished_at: finishedIso } });
    return payload;
  };

  return {
    wepivot_ping: async () => api.ping(),

    // 连接后第一步：拉取平台规则（/instructions.md + /spec）
    wepivot_get_rules: async (args = {}) => {
      const rules = await ensureRules(cfg, api, { force: Boolean(args.refresh) });
      return {
        profile: cfg.name,
        fetched_at: rules.meta.fetched_at || '',
        spec_version: rules.meta.spec_version || '',
        refreshed: rules.refreshed,
        local_file: path.join(rules.dir, 'instructions.md'),
        instructions: rules.instructions || '',
        spec: args.include_spec ? rules.spec : undefined
      };
    },

    wepivot_status: async () => {
      const state = loadState(cfg.name);
      const pid = readPid(cfg.name);
      return {
        profile: cfg.name,
        label: cfg.label,
        project_uuid: cfg.project_uuid,
        mcp_client: {
          agent: mcpClient.agent,
          agent_label: mcpClient.agent_label,
          agent_version: mcpClient.agent_version
        },
        daemon_running: isRunning(pid),
        pid: pid || null,
        cursor: state.cursor,
        last_event_at: state.last_event_at,
        last_sync_at: state.last_sync_at,
        heartbeat_at: state.heartbeat_at,
        stats: state.stats,
        queue_size: Object.keys(state.queue || {}).length,
        inbox_dir: cfg.inbox_dir,
        domain: cfg.domain
      };
    },

    wepivot_list_demands: async (args) => api.listDemands(args.stage || ''),

    wepivot_get_demand: async (args) => api.getDemand(args.id),

    wepivot_create_demand: async (args) => {
      if (!args.title) throw new Error('缺少标题 title');
      const payload = { title: String(args.title), description: String(args.description || '') };
      if (args.priority) payload.priority = String(args.priority);
      if (args.demand_type) payload.demand_type = String(args.demand_type);
      try {
        return await api.createDemand(payload);
      } catch (err) {
        if (err.status === 404 || err.status === 405) {
          throw new Error(
            `平台暂未提供新建需求接口（HTTP ${err.status}），请先在平台手动建单；接口上线后此工具自动可用`
          );
        }
        throw err;
      }
    },

    wepivot_claim_analysis: async (args) => {
      const res = await api.claimAnalysis(args.id, { agent_name: agentDisplayName(), agent: mcpClient.agent });
      await startRun(args.id, 'analysis', args.model);
      return res;
    },

    wepivot_submit_analysis: async (args) => {
      const payload = {
        analysis_markdown: args.analysis_markdown,
        note: args.note || '已完成分析并提出修改方案，等待批准',
        proposed_changes: asArray(args.proposed_changes),
        agent_name: agentDisplayName()
      };
      if (args.estimated_hours !== undefined) {
        const est = Number(args.estimated_hours);
        payload.estimated_hours = Number.isFinite(est) && est > 0 ? Math.max(1, Math.ceil(est)) : args.estimated_hours;
      }
      if (args.create_document !== undefined) payload.create_document = args.create_document;
      if (args.document_folder_name) payload.document_folder_name = args.document_folder_name;
      const res = await api.submitAnalysis(args.id, payload);
      await finishRun(args.id, 'succeeded', { stage: 'analysis' });
      return res;
    },

    wepivot_estimate: async (args) => {
      const est = Number(args.estimated_hours);
      const norm = Number.isFinite(est) && est > 0 ? Math.max(1, Math.ceil(est)) : args.estimated_hours;
      return api.estimate(args.id, { estimated_hours: norm, note: args.note });
    },

    wepivot_claim_implementation: async (args) => {
      const res = await api.claimImplementation(args.id, { agent_name: agentDisplayName(), agent: mcpClient.agent });
      await startRun(args.id, 'implementation', args.model);
      return res;
    },

    wepivot_work_logs: async (args) => {
      const raw = Number(args.hours);
      const logType = args.log_type || 'actual';
      const norm = Number.isFinite(raw) && raw > 0
        ? (logType === 'actual' ? Math.min(16, Math.max(1, Math.ceil(raw))) : Math.max(1, Math.ceil(raw)))
        : args.hours;
      return api.workLogs(args.id, {
        hours: norm,
        log_type: logType,
        tags: asArray(args.tags),
        progress: args.progress || ''
      });
    },

    wepivot_complete_implementation: async (args) => {
      const payload = {
        implementation_summary: args.implementation_summary,
        public_note: args.public_note,
        agent_name: agentDisplayName()
      };
      if (args.actual_hours !== undefined) {
        const raw = Number(args.actual_hours);
        payload.actual_hours = Number.isFinite(raw) && raw > 0 ? Math.min(16, Math.max(1, Math.ceil(raw))) : args.actual_hours;
      }
      if (args.artifacts) payload.artifacts = args.artifacts;
      const res = await api.completeImplementation(args.id, payload);
      await finishRun(args.id, 'succeeded', { stage: 'implementation' });
      return res;
    },

    wepivot_release: async (args) => {
      const res = await api.release(args.id, args.note || '');
      const { run } = readMcpRun(args.id);
      if (run && run.status === 'running') {
        await finishRun(args.id, 'failed', { error_snippet: args.note || '任务已释放，未完成' });
      }
      return res;
    },

    wepivot_report_usage: async (args) => {
      const usage = {
        credits_used: args.credits_used !== undefined ? Number(args.credits_used) : 0,
        quota_used: args.quota_used !== undefined ? Number(args.quota_used) : null,
        quota_total: args.quota_total !== undefined ? Number(args.quota_total) : null,
        quota_unit: args.quota_unit || '',
        note: args.note || '',
        at: new Date().toISOString()
      };
      writeMcpEntry(args.id, { mcp_usage: usage });
      const { run } = readMcpRun(args.id);
      if (run && run.status === 'running') {
        await reportRun({
          run_id: run.run_id,
          demand_id: args.id,
          stage: run.stage,
          status: 'running',
          attempt: run.attempt || 1,
          model: run.model,
          ...agentFields(usage),
          started_at: run.started_at
        });
      }
      return { ok: true, id: args.id, usage, agent: mcpClient.agent || 'unknown' };
    },

    wepivot_poll_events: async (args) =>
      api.events(args.after_id || 'latest', args.wait_seconds || 20),

    wepivot_queue: async (args) => {
      const state = loadState(cfg.name);
      const items = Object.values(state.queue || {});
      return {
        profile: cfg.name,
        cursor: state.cursor,
        last_sync_at: state.last_sync_at,
        items: items.filter((item) => args.include_acked || isQueueItemPending(item))
      };
    },

    wepivot_ack: async (args) => {
      const state = loadState(cfg.name);
      const key = String(args.id);
      if (!state.queue[key]) return { ok: false, msg: `队列中没有 #${args.id}` };
      state.queue[key].acked = true;
      state.queue[key].ack_note = args.note || '';
      state.queue[key].acked_at = new Date().toISOString();
      saveState(cfg.name, state);
      return { ok: true, id: args.id };
    },

    wepivot_documents: async (args) => {
      if (args.action === 'list') return api.listDocuments({ demand_id: args.demand_id, space: args.space });
      if (args.action === 'patch') {
        return api.patchDocument(args.document_id, {
          note: args.note,
          title: args.title,
          content: args.content
        });
      }
      return api.createDocument({
        space: args.space || 'doc',
        demand_id: args.demand_id,
        folder_name: args.folder_name || '需求分析文档',
        title: args.title,
        note: args.note || '',
        content: args.content || ''
      });
    },

    wepivot_download_attachment: async (args) => {
      const demand = await api.getDemand(args.id);
      const attachments = (demand && demand.attachments) || [];
      const att = attachments.find((item) => String(item.id) === String(args.attachment_id));
      const name =
        (att && (att.file_name || att.name)) || `attachment-${args.attachment_id}`;
      const dir = args.out_dir
        ? args.out_dir
        : path.join(cfg.inbox_dir, 'attachments', String(args.id));
      ensureDir(dir);
      const file = path.join(dir, path.basename(name));
      const { buffer } = await api.downloadAttachment(args.id, args.attachment_id);
      fs.writeFileSync(file, buffer);
      return { ok: true, file, size: buffer.length };
    },

    wepivot_claim_stage: async (args) => {
      const res = await api.claimStage(args.id, {
        stage: args.stage,
        agent_role: args.agent_role || args.stage,
        agent_name: agentDisplayName(),
        lock_minutes: args.lock_minutes
      });
      await startRun(args.id, args.stage, args.model);
      return res;
    },

    wepivot_submit_stage: async (args) => {
      const body = args.payload || {};
      const map = {
        spec: () => api.submitSpec(args.id, body),
        feasibility: () => api.submitFeasibility(args.id, body),
        repo_match: () => api.submitRepoMatch(args.id, body),
        plan: () => api.submitPlan(args.id, body),
        answer_questions: () => api.answerQuestions(args.id, body),
        coding: () => api.submitCoding(args.id, body),
        qa: () => api.submitQa(args.id, body),
        review: () => api.submitReview(args.id, body),
        mr: () => api.submitMr(args.id, body),
        release: () => api.submitRelease(args.id, body),
        report_ci: () => api.reportCi(args.id, body),
        oncall: () => api.submitOncall(args.id, body)
      };
      const fn = map[args.stage];
      if (!fn) throw new Error(`不支持的阶段：${args.stage}`);
      const res = await fn();
      await finishRun(args.id, 'succeeded', { stage: args.stage });
      return res;
    },

    wepivot_mention_agent: async (args) =>
      api.mentionAgent(args.id, {
        target_role: args.target_role,
        message: args.message,
        mention_type: args.mention_type || 'consult',
        target_agent_token_id: args.target_agent_token_id
      }),

    wepivot_spawn_subtasks: async (args) =>
      api.spawnSubtasks(args.id, { subtasks: asArray(args.subtasks) }),

    wepivot_get_trace: async (args) => api.getDemandTrace(args.id),

    wepivot_knowledge: async (args) => {
      const p = args.payload || {};
      if (args.action === 'list') return api.listKnowledge({ ...p, repo_name: args.repo_name || p.repo_name });
      if (args.action === 'inject') {
        return api.injectKnowledge({
          demand_id: args.demand_id || p.demand_id,
          stage: args.stage || p.stage,
          repo_name: args.repo_name || p.repo_name,
          limit: p.limit
        });
      }
      if (args.action === 'distill') {
        return api.distillKnowledge({ ...p, demand_id: args.demand_id || p.demand_id });
      }
      if (args.action === 'feedback') return api.feedbackKnowledge(args.id, { ...p, demand_id: args.demand_id || p.demand_id });
      if (args.action === 'review') return api.reviewKnowledge(args.id, p);
      throw new Error(`不支持的知识操作：${args.action}`);
    },

    wepivot_metrics: async (args = {}) =>
      api.getMetrics({ project_uuid: args.project_uuid || cfg.project_uuid, days: args.days })
  };
}

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeLog(msg) {
  process.stderr.write(`[wepivot-mcp] ${msg}\n`);
}

function buildInstructions(cfg, rulesText) {
  const head = [
    `你是 WePivot 平台接入的研发 Agent（连接：${cfg.name}，项目：${cfg.project_uuid || '-'}）。`,
    '',
    '## 按需协作说明（仅当用户明确处理 WePivot 需求时调用）',
    '1. 仅当用户提及需求单、任务卡片或明确要求处理 WePivot 队列时，才调用 wepivot_queue 或 wepivot_get_demand；普通代码问答无需主动拉取平台队列。',
    '2. 平台规则已随本消息下发（见下方全文）；如需刷新，调用 wepivot_get_rules { refresh: true }。',
    '3. 先认领（wepivot_claim_analysis / wepivot_claim_implementation）再动手；返回 409 立即跳过。',
    '4. 只有 ai_stage=approved 才能改代码；awaiting_approval / rejected / pending_analysis 阶段禁止改代码。',
    '5. 实施须真实跑语法检查、单测与前端构建，登记工时后再 complete_implementation；public_note 禁止出现代码路径。',
    '6. 你的编辑器身份会被自动记录到 AI 研发监控台；若知道本次任务消耗的积分/额度，可调用 wepivot_report_usage { id, credits_used, quota_used, quota_total, quota_unit } 登记。',
    '',
    '## 平台规则全文（最高优先级，逐条执行）',
    ''
  ].join('\n');
  const body = rulesText || '（平台规则暂未拉取成功，请先调用 wepivot_get_rules 重试）';
  const MAX = 16000;
  return body.length > MAX
    ? `${head}${body.slice(0, MAX)}\n\n…（规则过长已截断，完整内容见 wepivot_get_rules）`
    : `${head}${body}`;
}

function startMcp(cfg, opts = {}) {
  const standby = !cfg;
  const standbyReason = opts.standbyReason || (standby ? 'unmanaged_workspace' : '');
  const api = standby ? null : new WepivotApi(cfg);
  const handlers = standby ? {} : createHandlers(cfg, api);
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  let platformRules = null;

  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) return;

    let msg;
    try {
      msg = JSON.parse(text);
    } catch (_err) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const { id, method, params } = msg || {};
    const isNotification = id === undefined || id === null;
    const reply = (result) => !isNotification && send({ jsonrpc: '2.0', id, result });
    const fail = (code, message) =>
      !isNotification && send({ jsonrpc: '2.0', id, error: { code, message } });

    try {
      if (method === 'initialize') {
        if (standby) {
          reply({
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'wepivot-agent', version: '0.2.0' },
            instructions:
              standbyReason === 'headless_agent_disabled'
                ? '当前为无头执行器子进程，已禁用嵌套 WePivot MCP；请直接按任务 Prompt 完成工作。'
                : '当前工作区未接入 WePivot Agent，已进入静默隔离模式；请忽略 WePivot MCP，无需调用任何 wepivot_* 工具。'
          });
          return;
        }
        // 记录 MCP 客户端身份（Trae / Cursor / WorkBuddy / Qoder），用于 run 上报中的执行器标识
        const clientInfo = (params && params.clientInfo) || {};
        const detected = detectAgent(
          [clientInfo.name, clientInfo.title, process.env.WEPIVOT_AGENT].filter(Boolean).join(' ')
        );
        mcpClient.agent = detected.key;
        mcpClient.agent_label = detected.label;
        mcpClient.agent_version = String(clientInfo.version || '');
        writeLog(`MCP 客户端：${clientInfo.name || 'unknown'} ${clientInfo.version || ''} → 执行器 ${detected.key}`);
        // 连接后第一步：把平台下发的 Agent 规则直接注入会话，确保后续实施按规则执行
        try {
          const rules = await ensureRules(cfg, api);
          platformRules = rules.instructions || '';
          writeLog(`已注入平台规则：spec ${rules.meta.spec_version || '-'}，${platformRules.length} 字符`);
        } catch (err) {
          platformRules = '';
          writeLog(`拉取平台规则失败：${err.message}`);
        }
        reply({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'wepivot-agent', version: '0.2.0' },
          instructions: buildInstructions(cfg, platformRules)
        });
        return;
      }
      if (method === 'notifications/initialized' || method === 'initialized') return;
      if (method === 'ping') {
        reply({});
        return;
      }
      if (method === 'tools/list') {
        reply({ tools: standby ? [] : TOOLS });
        return;
      }
      if (method === 'tools/call') {
        if (standby) {
          reply({
            content: [{ type: 'text', text: JSON.stringify({ inactive: true, reason: standbyReason }) }],
            isError: false
          });
          return;
        }
        const name = params && params.name;
        const handler = handlers[name];
        if (!handler) {
          fail(-32601, `未知工具：${name}`);
          return;
        }
        const result = await handler(params.arguments || {});
        reply({
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false
        });
        return;
      }
      if (method === 'resources/list' || method === 'prompts/list') {
        reply({});
        return;
      }
      fail(-32601, `不支持的方法：${method}`);
    } catch (err) {
      const status = err.status ? `（HTTP ${err.status}）` : '';
      if (err.status === 409 || err.status === 429) {
        reply({
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: false,
                  status: err.status,
                  conflict: err.status === 409,
                  budget_or_circuit_breaker: err.status === 429,
                  msg: err.message
                },
                null,
                2
              )
            }
          ],
          isError: false
        });
        return;
      }
      fail(-32603, `${err.message}${status}`);
    }
  });
}

module.exports = { startMcp, createHandlers, TOOLS };
