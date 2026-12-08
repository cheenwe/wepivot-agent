// MCP 服务（stdio / JSON-RPC 2.0）：把 WePivot 平台能力暴露给 Trae / Cursor / WorkBuddy 等编辑器
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { WepivotApi } = require('./api');
const { loadState, saveState, readPid, isRunning } = require('./state');
const { ensureRules } = require('./rules');
const { ensureDir } = require('./config');

const PROTOCOL_VERSION = '2024-11-05';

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
    name: 'wepivot_claim_analysis',
    description: '原子认领需求分析（409 表示已被其他 Agent 抢占，必须立即跳过）',
    inputSchema: {
      type: 'object',
      properties: { id: { type: ['integer', 'string'] } },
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
      properties: { id: { type: ['integer', 'string'] } },
      required: ['id']
    }
  },
  {
    name: 'wepivot_work_logs',
    description: '登记研发工时（实际/计划），汇总到成员工时',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        hours: { type: 'number' },
        log_type: { type: 'string', enum: ['actual', 'planned'] },
        tags: { type: 'array', items: { type: 'string' } },
        progress: { type: 'string' }
      },
      required: ['id', 'hours']
    }
  },
  {
    name: 'wepivot_complete_implementation',
    description: '回传实施结果（默认推进至 verifying）。public_note 会展示给客户，禁止代码路径/表结构/密钥',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['integer', 'string'] },
        implementation_summary: { type: 'string' },
        public_note: { type: 'string' },
        actual_hours: { type: 'number' },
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

    wepivot_claim_analysis: async (args) => api.claimAnalysis(args.id),

    wepivot_submit_analysis: async (args) => {
      const payload = {
        analysis_markdown: args.analysis_markdown,
        note: args.note || '已完成分析并提出修改方案，等待批准',
        proposed_changes: asArray(args.proposed_changes)
      };
      if (args.estimated_hours !== undefined) payload.estimated_hours = args.estimated_hours;
      if (args.create_document !== undefined) payload.create_document = args.create_document;
      if (args.document_folder_name) payload.document_folder_name = args.document_folder_name;
      return api.submitAnalysis(args.id, payload);
    },

    wepivot_estimate: async (args) =>
      api.estimate(args.id, { estimated_hours: args.estimated_hours, note: args.note }),

    wepivot_claim_implementation: async (args) => api.claimImplementation(args.id),

    wepivot_work_logs: async (args) =>
      api.workLogs(args.id, {
        hours: args.hours,
        log_type: args.log_type || 'actual',
        tags: asArray(args.tags),
        progress: args.progress || ''
      }),

    wepivot_complete_implementation: async (args) => {
      const payload = {
        implementation_summary: args.implementation_summary,
        public_note: args.public_note
      };
      if (args.actual_hours !== undefined) payload.actual_hours = args.actual_hours;
      if (args.artifacts) payload.artifacts = args.artifacts;
      return api.completeImplementation(args.id, payload);
    },

    wepivot_release: async (args) => api.release(args.id, args.note || ''),

    wepivot_poll_events: async (args) =>
      api.events(args.after_id || 'latest', args.wait_seconds || 20),

    wepivot_queue: async (args) => {
      const state = loadState(cfg.name);
      const items = Object.values(state.queue || {});
      return {
        profile: cfg.name,
        cursor: state.cursor,
        last_sync_at: state.last_sync_at,
        items: items.filter((item) => args.include_acked || !item.acked)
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
      if (args.action === 'list') return api.listDocuments({ demand_id: args.demand_id });
      if (args.action === 'patch') {
        return api.patchDocument(args.document_id, {
          note: args.note,
          title: args.title,
          content: args.content
        });
      }
      return api.createDocument({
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
    }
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
    '## 强制开场（每次连接后）',
    '1. 平台规则已随本消息下发（见下方全文）；如需刷新，调用 wepivot_get_rules { refresh: true }。',
    '2. 调用 wepivot_queue 查看已分发任务卡片，按卡片「本阶段动作清单」执行。',
    '3. 先认领（wepivot_claim_analysis / wepivot_claim_implementation）再动手；返回 409 立即跳过。',
    '4. 只有 ai_stage=approved 才能改代码；awaiting_approval / rejected / pending_analysis 阶段禁止改代码。',
    '5. 实施须真实跑语法检查、单测与前端构建，登记工时后再 complete_implementation；public_note 禁止出现代码路径。',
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

function startMcp(cfg) {
  const api = new WepivotApi(cfg);
  const handlers = createHandlers(cfg, api);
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
        reply({ tools: TOOLS });
        return;
      }
      if (method === 'tools/call') {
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
      if (status === '（HTTP 409）') {
        reply({
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { ok: false, conflict: true, msg: err.message },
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

module.exports = { startMcp, TOOLS };
