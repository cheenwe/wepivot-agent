// AI 业务审批 Agent 验证：确定性风险分级 + LLM 复核（只能否决）+ 自动批准/转人工/兜底/幂等 + daemon 兜底调度
'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-approval-'));
process.env.WEPIVOT_HOME = tempHome;
delete process.env.WEPIVOT_APPROVER_TOKEN;

const { classifyRisk, hasAcceptanceCriteria, wasRejectedBefore } = require('../src/approval/risk');
const { runApprovalReview } = require('../src/approval/review');
const { getTodayApprovalStats, recordApprovalDecision } = require('../src/approval/stats');
const { buildRolePrompt, validateRoleContract } = require('../src/runner/stage_runner');
const { resolveRoleConfig, loadConfig } = require('../src/config/loader');
const { loadState, saveState } = require('../src/state');
const { loadRaw } = require('../src/config/loader');
const { createProfileWorker } = require('../src/daemon');
const { FairConcurrencyGate } = require('../src/daemon/scheduler');

function lowDemand(overrides = {}) {
  return {
    id: 201,
    code: 'FEAT-0201',
    title: '采购申请弹窗文案修改',
    content: '修改采购申请弹窗标题与提示文案',
    ai_stage: 'awaiting_approval',
    ai_analyzed_at: '2026-12-20T12:00:00.000Z',
    ai_estimated_hours: 2,
    ai_analysis_markdown: [
      '## 目标',
      '修改采购申请弹窗的标题与提示文案。',
      '',
      '## 验收标准',
      '- 打开采购申请弹窗显示新文案',
      '- 保存后列表文案一致'
    ].join('\n'),
    ai_proposed_changes: [
      {
        target: 'web/src/views/pur/requests/modules/pur-request-dialog.vue',
        action: 'modify',
        summary: '弹窗文案调整',
        risk: 'low'
      },
      {
        target: 'web/src/locales/langs/zh.json',
        action: 'modify',
        summary: '补充文案词条',
        risk: 'low'
      }
    ],
    tags: [],
    events: [],
    ...overrides
  };
}

function makeApproverCfg(overrides = {}) {
  const roles = {
    approver: {
      enabled: true,
      dry_run: false,
      token: 'wpat_approver',
      command: 'cursor-agent -p --mode plan --trust',
      agent: 'cursor',
      timeout_minutes: 5,
      ...(overrides.approver || {})
    }
  };
  return {
    name: 'approval-test',
    label: '审批测试连接',
    domain: 'http://localhost:3000',
    token: 'wpat_root',
    project_uuid: 'proj-approval',
    workspace: tempHome,
    inbox_dir: path.join(tempHome, 'inbox'),
    auto_analysis: { enabled: false },
    auto_implementation: { enabled: false },
    pipeline_roles: roles,
    notify: { desktop: false, min_interval_minutes: 0 },
    ...overrides.cfg
  };
}

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(data),
    arrayBuffer: async () => Buffer.from(JSON.stringify(data))
  };
}

function installMockFetch(handler) {
  const calls = [];
  global.fetch = async (urlObj, init = {}) => {
    const url = new URL(String(urlObj));
    const method = init.method || 'GET';
    const auth = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    const body = init.body ? JSON.parse(init.body) : null;
    const record = { method, path: `${url.pathname}${url.search}`, token, body };
    calls.push(record);
    return handler(record);
  };
  return calls;
}

function llmJson(parsed, overrides = {}) {
  return {
    code: 0,
    timedOut: false,
    cancelled: false,
    output: `复核完成。\n\n\`\`\`json\n${JSON.stringify(parsed)}\n\`\`\``,
    ...overrides
  };
}

function captureAlerts() {
  const alerts = [];
  const alert = (cfg, payload) => {
    alerts.push(payload);
    return payload;
  };
  return { alerts, alert };
}

async function testRiskRules() {
  const base = classifyRisk(lowDemand());
  assert.strictEqual(base.level, 'low');
  assert.strictEqual(base.autoApprove, true);
  assert.ok(base.reasons.length > 0);

  const dbDemand = lowDemand({
    ai_proposed_changes: [
      {
        target: 'api/db/migrate/20261220_add_material.rb',
        action: 'modify',
        summary: '新增字段迁移',
        risk: 'low'
      }
    ]
  });
  assert.strictEqual(classifyRisk(dbDemand).level, 'high');

  const sixFiles = lowDemand({
    ai_proposed_changes: Array.from({ length: 6 }, (_, idx) => ({
      target: `web/src/views/page-${idx}.vue`,
      action: 'modify',
      summary: '文案调整',
      risk: 'low'
    }))
  });
  assert.strictEqual(classifyRisk(sixFiles).level, 'high');

  const twoNewFiles = lowDemand({
    ai_proposed_changes: [
      { target: 'web/src/a.vue', action: 'create', summary: '新增页面', risk: 'low' },
      { target: 'web/src/b.vue', action: 'create', summary: '新增页面', risk: 'low' }
    ]
  });
  assert.strictEqual(classifyRisk(twoNewFiles).level, 'high');

  const nineHours = lowDemand({ ai_estimated_hours: 9 });
  assert.strictEqual(classifyRisk(nineHours).level, 'high');

  const emptyChanges = lowDemand({ ai_proposed_changes: [] });
  assert.strictEqual(classifyRisk(emptyChanges).level, 'high');

  const crossModules = lowDemand({
    ai_proposed_changes: [
      { target: 'api/app/controllers/x.rb', action: 'modify', summary: '接口调整', risk: 'low' },
      { target: 'web/src/views/x.vue', action: 'modify', summary: '页面调整', risk: 'low' }
    ]
  });
  assert.strictEqual(classifyRisk(crossModules).level, 'high');

  const fourHalfHours = lowDemand({ ai_estimated_hours: 4.5 });
  assert.strictEqual(classifyRisk(fourHalfHours).level, 'unknown');
  assert.strictEqual(classifyRisk(fourHalfHours).autoApprove, false);

  const openQuestions = lowDemand({
    ai_analysis_markdown: `${lowDemand().ai_analysis_markdown}\n\n## 待确认\n- 是否需要保留旧字段`
  });
  assert.strictEqual(classifyRisk(openQuestions).level, 'high');

  const noAcceptance = lowDemand({
    ai_analysis_markdown: '## 目标\n优化弹窗文案\n\n## 实施说明\n仅修改文案'
  });
  assert.strictEqual(classifyRisk(noAcceptance).level, 'high');
  assert.strictEqual(classifyRisk(noAcceptance).autoApprove, false);
  assert.strictEqual(hasAcceptanceCriteria('## 验收标准\n- 页面显示新文案'), true);
  assert.strictEqual(hasAcceptanceCriteria('## 目标\n仅改文案'), false);
  assert.strictEqual(hasAcceptanceCriteria('## 验收标准\n- 无需验收'), false);
  assert.strictEqual(hasAcceptanceCriteria('- 无需验收'), false);

  const permission = lowDemand({
    ai_proposed_changes: [
      { target: 'web/src/router.ts', action: 'modify', summary: '调整菜单权限校验', risk: 'low' }
    ]
  });
  assert.strictEqual(classifyRisk(permission).level, 'high');

  const underscoreRole = lowDemand({
    ai_proposed_changes: [
      { target: 'web/src/router.ts', action: 'modify', summary: '调整 user_role 映射', risk: 'low' }
    ]
  });
  assert.strictEqual(classifyRisk(underscoreRole).level, 'high');

  const highRisk = lowDemand({
    ai_proposed_changes: [
      { target: 'web/src/a.vue', action: 'modify', summary: '改动', risk: 'high' }
    ]
  });
  assert.strictEqual(classifyRisk(highRisk).level, 'high');

  assert.strictEqual(wasRejectedBefore(lowDemand()), false);
  assert.strictEqual(
    wasRejectedBefore(
      lowDemand({
        events: [{ event_type: null, from_status: 'awaiting_approval', to_status: 'rejected', internal_note: '人工驳回重新分析' }]
      })
    ),
    true
  );
  assert.strictEqual(
    wasRejectedBefore(
      lowDemand({
        events: [{ event_type: null, from_status: 'awaiting_approval', to_status: 'rejected', internal_note: '' }]
      })
    ),
    true
  );
  assert.strictEqual(
    wasRejectedBefore(
      lowDemand({
        events: [{ event_type: 'ai', internal_note: 'Agent 释放任务锁，退回「待分析」' }]
      })
    ),
    false
  );
}

async function testStageRunnerApprovalPrompt() {
  const demand = lowDemand();
  const rule = classifyRisk(demand);
  const prompt = buildRolePrompt({ stage: 'approval', role: 'approver', demand, rule });
  assert.ok(prompt.includes('业务预审复核'));
  assert.ok(prompt.includes('"veto"') && prompt.includes('"risk_level"'));
  assert.ok(prompt.includes('确定性规则分级结果'));
  assert.strictEqual(validateRoleContract('approval', { veto: false, risk_level: 'low' }), '');
  assert.ok(validateRoleContract('approval', { veto: false }));
  assert.ok(validateRoleContract('approval', null));

  const cfg = makeApproverCfg({ approver: { token: '' }, cfg: { workspace: tempHome } });
  process.env.WEPIVOT_APPROVER_TOKEN = 'wpat_env_approver';
  assert.strictEqual(resolveRoleConfig(cfg, 'approver').token, 'wpat_env_approver');
  delete process.env.WEPIVOT_APPROVER_TOKEN;
  assert.strictEqual(resolveRoleConfig(cfg, 'approver').token, '');
  const merged = resolveRoleConfig({
    token: 'wpat_root',
    pipeline_roles: { analyst: { command: 'cursor-agent -p' } }
  }, 'approver');
  assert.strictEqual(merged.command, 'cursor-agent -p');
  assert.strictEqual(merged.dry_run, true);
}

async function testLowApproveAndIdempotency() {
  const cfg = makeApproverCfg();
  const demand = lowDemand();
  let phase = 'awaiting_approval';
  const calls = installMockFetch(({ method, path: p, body }) => {
    if (method === 'GET' && p.endsWith('/demands/201')) {
      return jsonResponse(200, {
        demand: { ...demand, ai_approval_note: body ? undefined : demand.ai_approval_note, ai_stage: phase }
      });
    }
    if (method === 'POST' && p.endsWith('/human_approve')) {
      phase = 'approved';
      return jsonResponse(200, { ok: true, demand: { ...demand, ai_stage: 'approved' } });
    }
    if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
    if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
    return jsonResponse(404, { error: 'not found' });
  });

  const state = { profile: cfg.name, queue: {}, stats: {} };
  const { alerts, alert } = captureAlerts();
  let llmCalls = 0;
  const llmReview = async () => {
    llmCalls += 1;
    return llmJson({
      veto: false,
      risk_level: 'low',
      reasons: ['单模块前端文案，2 个文件，无 DB/权限/资金变更'],
      conditions: ['上线后回归该页面文案']
    });
  };

  const out = await runApprovalReview({ cfg, api: new (require('../src/api').WepivotApi)(cfg), demand, state, llmReview, alert });
  assert.strictEqual(out.status, 'approved');
  assert.strictEqual(llmCalls, 1);
  assert.strictEqual(alerts.length, 0);
  const approveCalls = calls.filter((c) => c.path.endsWith('/human_approve'));
  assert.strictEqual(approveCalls.length, 1);
  assert.strictEqual(approveCalls[0].token, 'wpat_approver');
  assert.ok(approveCalls[0].body.approval_note.includes('低风险'));
  assert.ok(approveCalls[0].body.approval_note.includes('风险等级=low'));
  assert.ok(approveCalls[0].body.approval_note.includes('改动文件=2个'));
  assert.ok(approveCalls[0].body.approval_note.includes('验收标准'));
  const tagCalls = calls.filter((c) => c.path.endsWith('/tags'));
  assert.deepStrictEqual(tagCalls[0].body.tags, ['AI审批·低风险']);
  assert.strictEqual(tagCalls[0].token, 'wpat_root');
  assert.strictEqual(state.queue['201'].approval.status, 'approved');
  assert.ok(state.queue['201'].approval.approved_at);
  assert.strictEqual(state.queue['201'].approval.key, demand.ai_analyzed_at);

  // 重复触发：幂等键命中，不再调用平台
  const before = calls.length;
  const again = await runApprovalReview({ cfg, api: new (require('../src/api').WepivotApi)(cfg), demand, state, llmReview, alert });
  assert.strictEqual(again.skipped, true);
  assert.strictEqual(again.reason, 'already_handled');
  assert.strictEqual(calls.length, before);
}

async function testHighEscalation() {
  const cfg = makeApproverCfg();
  const demand = lowDemand({
    id: 202,
    ai_analyzed_at: '2026-12-20T12:10:00.000Z',
    ai_proposed_changes: [
      { target: 'api/db/migrate/20261220_add_col.rb', action: 'modify', summary: '数据库迁移', risk: 'low' }
    ]
  });
  const calls = installMockFetch(({ method, path: p }) => {
    if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
    if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
    return jsonResponse(200, { ok: true });
  });
  const state = { profile: cfg.name, queue: {}, stats: {} };
  const { alerts, alert } = captureAlerts();
  let llmCalls = 0;
  const out = await runApprovalReview({
    cfg,
    api: new (require('../src/api').WepivotApi)(cfg),
    demand,
    state,
    llmReview: async () => {
      llmCalls += 1;
      return llmJson({ veto: false, risk_level: 'low', reasons: [], conditions: [] });
    },
    alert
  });
  assert.strictEqual(out.status, 'escalated');
  assert.strictEqual(out.level, 'high');
  assert.strictEqual(llmCalls, 0);
  assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 0);
  const mention = calls.filter((c) => c.path.endsWith('/mention'));
  assert.strictEqual(mention.length, 1);
  assert.strictEqual(mention[0].body.target_role, 'approver');
  assert.strictEqual(mention[0].body.mention_type, 'approval');
  const tags = calls.filter((c) => c.path.endsWith('/tags'));
  assert.ok(tags[0].body.tags.includes('转人工·高风险'));
  assert.strictEqual(state.queue['202'].approval.status, 'escalated');
  assert.strictEqual(alerts.length, 1);
  assert.ok(alerts[0].title.includes('高风险'));
}

async function testNoTokenAlertOnce() {
  const cfg = makeApproverCfg({ approver: { token: '' } });
  const demand = lowDemand({ id: 203, ai_analyzed_at: '2026-12-20T12:20:00.000Z' });
  const calls = installMockFetch(({ method, path: p }) => {
    if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
    if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
    return jsonResponse(200, { ok: true });
  });
  const state = { profile: cfg.name, queue: {}, stats: {} };
  const { alerts, alert } = captureAlerts();
  const api = new (require('../src/api').WepivotApi)(cfg);
  const out = await runApprovalReview({ cfg, api, demand, state, alert, llmReview: async () => llmJson({ veto: false, risk_level: 'low', reasons: [], conditions: [] }) });
  assert.strictEqual(out.status, 'escalated');
  assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 0);
  assert.strictEqual(alerts.length, 1);
  assert.ok(out.reasons.join('；').includes('Token'));

  const repeated = await runApprovalReview({ cfg, api, demand, state, alert });
  assert.strictEqual(repeated.skipped, true);
  assert.strictEqual(alerts.length, 1);
  assert.strictEqual(calls.filter((c) => c.path.endsWith('/tags')).length, 1);
}

async function testDryRun() {
  const cfg = makeApproverCfg({ approver: { dry_run: true } });
  const demand = lowDemand({ id: 204, ai_analyzed_at: '2026-12-20T12:30:00.000Z' });
  const calls = installMockFetch(({ method, path: p }) => {
    if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
    if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
    return jsonResponse(200, { ok: true });
  });
  const state = { profile: cfg.name, queue: {}, stats: {} };
  const { alerts, alert } = captureAlerts();
  const out = await runApprovalReview({
    cfg,
    api: new (require('../src/api').WepivotApi)(cfg),
    demand,
    state,
    alert,
    llmReview: async () => llmJson({ veto: false, risk_level: 'low', reasons: ['低风险文案'], conditions: [] })
  });
  assert.strictEqual(out.status, 'escalated');
  assert.strictEqual(out.dry_run, true);
  assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 0);
  assert.strictEqual(calls.filter((c) => c.path.endsWith('/mention')).length, 0);
  const tags = calls.filter((c) => c.path.endsWith('/tags'));
  assert.deepStrictEqual(tags[0].body.tags, ['AI审批建议·低风险']);
  assert.strictEqual(state.queue['204'].approval.dry_run, true);
  assert.strictEqual(alerts.length, 1);
  assert.ok(alerts[0].title.includes('dry_run'));
}

async function testLlmVetoAndInvalidJson() {
  // veto=true：即使规则 low 也转人工
  {
    const cfg = makeApproverCfg();
    const demand = lowDemand({ id: 205, ai_analyzed_at: '2026-12-20T12:40:00.000Z' });
    const calls = installMockFetch(({ method, path: p }) => {
      if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
      if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
      return jsonResponse(200, { ok: true });
    });
    const state = { profile: cfg.name, queue: {}, stats: {} };
    const { alerts, alert } = captureAlerts();
    const out = await runApprovalReview({
      cfg,
      api: new (require('../src/api').WepivotApi)(cfg),
      demand,
      state,
      alert,
      llmReview: async () =>
        llmJson({ veto: true, risk_level: 'high', reasons: ['涉及核心业务逻辑'], conditions: [] })
    });
    assert.strictEqual(out.status, 'escalated');
    assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 0);
    assert.strictEqual(calls.filter((c) => c.path.endsWith('/mention')).length, 1);
    assert.strictEqual(alerts.length, 1);
  }

  // 非法 JSON：重试 1 次后仍失败 → 转人工
  {
    const cfg = makeApproverCfg();
    const demand = lowDemand({ id: 206, ai_analyzed_at: '2026-12-20T12:50:00.000Z' });
    const calls = installMockFetch(({ method, path: p }) => {
      if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
      if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
      return jsonResponse(200, { ok: true });
    });
    const state = { profile: cfg.name, queue: {}, stats: {} };
    const { alerts, alert } = captureAlerts();
    let llmCalls = 0;
    const out = await runApprovalReview({
      cfg,
      api: new (require('../src/api').WepivotApi)(cfg),
      demand,
      state,
      alert,
      llmReview: async () => {
        llmCalls += 1;
        return { code: 0, timedOut: false, cancelled: false, output: '无法输出 JSON，请人工审批' };
      }
    });
    assert.strictEqual(llmCalls, 2);
    assert.strictEqual(out.status, 'escalated');
    assert.ok(out.reasons.join('；').includes('LLM 输出非法 JSON'));
    assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 0);
    assert.strictEqual(alerts.length, 1);
  }

  // 非法 JSON → 重试成功 → 自动批准
  {
    const cfg = makeApproverCfg();
    const demand = lowDemand({ id: 207, ai_analyzed_at: '2026-12-20T12:55:00.000Z' });
    let phase = 'awaiting_approval';
    const calls = installMockFetch(({ method, path: p }) => {
      if (method === 'GET' && p.endsWith('/demands/207')) {
        return jsonResponse(200, { demand: { ...demand, ai_stage: phase } });
      }
      if (method === 'POST' && p.endsWith('/human_approve')) {
        phase = 'approved';
        return jsonResponse(200, { ok: true, demand: { ...demand, ai_stage: 'approved' } });
      }
      return jsonResponse(200, { ok: true });
    });
    const state = { profile: cfg.name, queue: {}, stats: {} };
    const { alert } = captureAlerts();
    let llmCalls = 0;
    const out = await runApprovalReview({
      cfg,
      api: new (require('../src/api').WepivotApi)(cfg),
      demand,
      state,
      alert,
      llmReview: async () => {
        llmCalls += 1;
        if (llmCalls === 1) return { code: 0, output: '不是 JSON' };
        return llmJson({ veto: false, risk_level: 'low', reasons: ['低风险'], conditions: [] });
      }
    });
    assert.strictEqual(llmCalls, 2);
    assert.strictEqual(out.status, 'approved');
    assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 1);
  }
}

async function testRejectedBeforeEscalates() {
  const cfg = makeApproverCfg();
  const demand = lowDemand({
    id: 208,
    ai_analyzed_at: '2026-12-20T13:00:00.000Z',
    events: [
      {
        event_type: null,
        from_status: 'awaiting_approval',
        to_status: 'rejected',
        internal_note: '人工驳回重新分析'
      }
    ]
  });
  const calls = installMockFetch(({ method, path: p }) => {
    if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
    if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
    return jsonResponse(200, { ok: true });
  });
  const state = { profile: cfg.name, queue: {}, stats: {} };
  const { alert } = captureAlerts();
  const out = await runApprovalReview({
    cfg,
    api: new (require('../src/api').WepivotApi)(cfg),
    demand,
    state,
    alert,
    llmReview: async () => llmJson({ veto: false, risk_level: 'low', reasons: [], conditions: [] })
  });
  assert.strictEqual(out.status, 'escalated');
  assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 0);
}

async function test403DisablesApprover() {
  const profileName = 'auto-approval-403';
  const profilesDir = path.join(tempHome, 'profiles');
  fs.mkdirSync(profilesDir, { recursive: true });
  fs.writeFileSync(
    path.join(profilesDir, `${profileName}.json`),
    JSON.stringify({
      name: profileName,
      domain: 'http://localhost:3000',
      token: 'wpat_root_403',
      project_uuid: 'proj-403',
      pipeline_roles: {
        approver: {
          enabled: true,
          dry_run: false,
          token: 'wpat_bad_token',
          command: 'cursor-agent -p'
        }
      }
    }),
    'utf8'
  );
  const cfg = {
    name: profileName,
    label: profileName,
    domain: 'http://localhost:3000',
    token: 'wpat_root_403',
    project_uuid: 'proj-403',
    workspace: tempHome,
    inbox_dir: path.join(tempHome, 'inbox-403'),
    auto_analysis: { enabled: false },
    auto_implementation: { enabled: false },
    pipeline_roles: {
      approver: {
        enabled: true,
        dry_run: false,
        token: 'wpat_bad_token',
        command: 'cursor-agent -p'
      }
    },
    notify: { desktop: false, min_interval_minutes: 0 }
  };
  const calls = installMockFetch(({ method, path: p }) => {
    if (method === 'GET' && /\/demands\/21[1-3]$/.test(p)) {
      const id = Number(p.split('/').pop());
      return jsonResponse(200, {
        demand: lowDemand({ id, ai_analyzed_at: `2026-12-20T13:0${id - 210}:00.000Z` })
      });
    }
    if (method === 'POST' && p.endsWith('/human_approve')) {
      return jsonResponse(403, { error: '仅 approver 角色可人工审批' });
    }
    if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
    if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
    return jsonResponse(200, { ok: true });
  });
  const state = { profile: profileName, queue: {}, stats: {} };
  const { alerts, alert } = captureAlerts();
  const api = new (require('../src/api').WepivotApi)(cfg);
  for (let i = 1; i <= 3; i += 1) {
    const demand = lowDemand({
      id: 210 + i,
      ai_analyzed_at: `2026-12-20T13:0${i}:00.000Z`
    });
    const out = await runApprovalReview({
      cfg,
      api,
      demand,
      state,
      alert,
      llmReview: async () => llmJson({ veto: false, risk_level: 'low', reasons: [], conditions: [] })
    });
    assert.strictEqual(out.status, 'escalated');
  }
  assert.strictEqual(calls.filter((c) => c.path.endsWith('/human_approve')).length, 3);
  assert.ok(alerts.some((a) => a.title.includes('连续 3 次 403')));
  const raw = loadRaw();
  assert.strictEqual(raw.profiles[profileName].pipeline_roles.approver.enabled, false);
}

async function testDaemonFallbackSchedule() {
  const profileName = 'approval-fallback';
  const cfg = makeApproverCfg({
    cfg: {
      name: profileName,
      inbox_dir: path.join(tempHome, 'inbox-fallback')
    }
  });
  const demand = lowDemand({
    id: 301,
    ai_analyzed_at: '2026-12-20T14:00:00.000Z',
    ai_proposed_changes: [
      { target: 'api/db/migrate/20261220_x.rb', action: 'modify', summary: '迁移', risk: 'low' }
    ]
  });
  const calls = installMockFetch(({ method, path: p }) => {
    if (method === 'GET' && p.includes('/demands?') ) return jsonResponse(200, { demands: [] });
    if (method === 'GET' && p.endsWith('/demands/301')) return jsonResponse(200, { demand });
    if (method === 'POST' && p.endsWith('/tags')) return jsonResponse(200, { ok: true });
    if (method === 'POST' && p.endsWith('/mention')) return jsonResponse(200, { ok: true });
    return jsonResponse(200, { ok: true, demands: [] });
  });
  const initial = {
    profile: profileName,
    cursor: 0,
    queue: {
      301: {
        id: 301,
        code: 'H-0301',
        title: '高风险兜底调度',
        stage: 'analysis',
        ai_stage: 'awaiting_approval',
        ai_stage_label: '待批准',
        card: path.join(tempHome, 'inbox-fallback', 'card.md'),
        acked: false
      }
    },
    seen_event_ids: [],
    stats: { dispatched: 0, events: 0, errors: 0 }
  };
  saveState(profileName, initial);
  const worker = createProfileWorker(cfg, new FairConcurrencyGate({ globalMax: 2, perProfileMax: 2 }));
  await worker.runSync();
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const entry = worker.state.queue['301'];
    if (entry && entry.approval && entry.approval.status === 'escalated') break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const entry = worker.state.queue['301'];
  assert.ok(entry && entry.approval, '队列兜底应补调度 AI 审批');
  assert.strictEqual(entry.approval.status, 'escalated');
  assert.ok(calls.some((c) => c.path.endsWith('/mention')));
  assert.ok(calls.some((c) => c.path.endsWith('/tags')));

  // 验证每日审批统计（含自动批准比例与误判率）
  recordApprovalDecision('stats-test', { status: 'approved', dry_run: false });
  recordApprovalDecision('stats-test', { status: 'escalated', dry_run: false, suggested_reject: true });
  recordApprovalDecision('stats-test', { overturned: true });
  const snap = getTodayApprovalStats('stats-test');
  assert.strictEqual(snap.total, 2);
  assert.strictEqual(snap.auto_approved, 1);
  assert.strictEqual(snap.escalated, 1);
  assert.strictEqual(snap.suggested_reject, 1);
  assert.strictEqual(snap.overturned, 1);
  assert.strictEqual(snap.auto_approve_rate, 0.5);
  assert.strictEqual(snap.false_positive_rate, 1);
}

async function testGlobalRoleInheritanceAndDisable() {
  const profilesDir = path.join(tempHome, 'profiles');
  fs.mkdirSync(profilesDir, { recursive: true });
  fs.writeFileSync(
    path.join(tempHome, 'config.json'),
    JSON.stringify({
      default_profile: 'global-role-test',
      pipeline_roles: {
        approver: {
          enabled: true,
          dry_run: false,
          token: 'wpat_global_approver',
          command: 'cursor-agent -p --mode plan --trust'
        }
      }
    }),
    'utf8'
  );
  const writeProfile = (approver) => {
    fs.writeFileSync(
      path.join(profilesDir, 'global-role-test.json'),
      JSON.stringify({
        name: 'global-role-test',
        domain: 'http://localhost:3000',
        token: 'wpat_root_global',
        project_uuid: 'proj-global',
        workspace: tempHome,
        pipeline_roles: { approver }
      }),
      'utf8'
    );
  };

  // 项目未配置 approver（归一化后带默认 dry_run=true）：应继承全局 enabled/token/command/dry_run
  writeProfile({ enabled: false, token: '', command: '' });
  let cfg = loadConfig({ profile: 'global-role-test' });
  let rc = resolveRoleConfig(cfg, 'approver');
  assert.strictEqual(rc.enabled, true);
  assert.strictEqual(rc.token, 'wpat_global_approver');
  assert.strictEqual(rc.command, 'cursor-agent -p --mode plan --trust');
  assert.strictEqual(rc.dry_run, false, '全局 dry_run=false 应能继承到项目');

  // 项目显式禁用（role set --disable 会写 override_disabled）：不得被全局 enabled 覆盖
  writeProfile({ enabled: false, override_disabled: true, token: '', command: '' });
  cfg = loadConfig({ profile: 'global-role-test' });
  rc = resolveRoleConfig(cfg, 'approver');
  assert.strictEqual(rc.enabled, false, '项目显式禁用应生效');
  assert.strictEqual(rc.token, 'wpat_global_approver');

  // 项目显式覆盖 dry_run（role set --dry-run 会写 override_dry_run）：保留项目值
  writeProfile({ enabled: false, dry_run: true, override_dry_run: true, token: '', command: '' });
  cfg = loadConfig({ profile: 'global-role-test' });
  rc = resolveRoleConfig(cfg, 'approver');
  assert.strictEqual(rc.dry_run, true, '项目显式 dry_run=true 应生效');
}

async function testStatsFailedAndOverturn() {
  // 二次校验失败计入 failed
  {
    const cfg = makeApproverCfg({ cfg: { name: 'approval-stats-failed' } });
    const demand = lowDemand({ id: 221, ai_analyzed_at: '2026-12-20T15:00:00.000Z' });
    installMockFetch(({ method, path: p }) => {
      if (method === 'GET' && p.endsWith('/demands/221')) {
        return jsonResponse(200, { demand: { ...demand, ai_stage: 'approved' } });
      }
      return jsonResponse(200, { ok: true });
    });
    const state = { profile: cfg.name, queue: {}, stats: {} };
    const { alert } = captureAlerts();
    const out = await runApprovalReview({
      cfg,
      api: new (require('../src/api').WepivotApi)(cfg),
      demand,
      state,
      alert,
      llmReview: async () => llmJson({ veto: false, risk_level: 'low', reasons: [], conditions: [] })
    });
    assert.strictEqual(out.status, 'failed');
    const snap = getTodayApprovalStats(cfg.name);
    assert.strictEqual(snap.failed, 1);
    assert.strictEqual(snap.total, 1);
  }

  // 自动批准后收到 qa_rejected 事件：记录误判退回且同一需求只记一次
  {
    const profileName = 'approval-overturn';
    const cfg = makeApproverCfg({
      cfg: { name: profileName, inbox_dir: path.join(tempHome, 'inbox-overturn') }
    });
    recordApprovalDecision(profileName, { status: 'approved', dry_run: false });
    const initial = {
      profile: profileName,
      cursor: 0,
      queue: {
        401: {
          id: 401,
          code: 'D-0401',
          title: '自动批准后被退回',
          stage: 'implementation',
          ai_stage: 'approved',
          ai_stage_label: '已批准·待实施',
          card: path.join(tempHome, 'inbox-overturn', 'card.md'),
          acked: false,
          approval: {
            status: 'approved',
            level: 'low',
            dry_run: false,
            key: '2026-12-20T15:10:00.000Z'
          }
        }
      },
      seen_event_ids: [],
      stats: { dispatched: 0, events: 0, errors: 0 }
    };
    saveState(profileName, initial);
    installMockFetch(({ method, path: p }) => {
      if (method === 'GET' && p.endsWith('/demands/401')) {
        return jsonResponse(200, {
          demand: {
            id: 401,
            code: 'D-0401',
            title: '自动批准后被退回',
            ai_stage: 'approved',
            status: 'completed',
            status_label: '已完成',
            tags: ['已实施']
          }
        });
      }
      return jsonResponse(200, { ok: true, demands: [] });
    });
    const worker = createProfileWorker(cfg, new FairConcurrencyGate({ globalMax: 2, perProfileMax: 2 }));
    await worker.handleTaskDispatch({ demand_id: 401, event: 'demand.qa_rejected' });
    await worker.handleTaskDispatch({ demand_id: 401, event: 'demand.qa_rejected' });
    const entry = worker.state.queue['401'];
    assert.strictEqual(entry.approval.overturned, true);
    assert.strictEqual(entry.approval.overturned_event, 'demand.qa_rejected');
    const snap = getTodayApprovalStats(profileName);
    assert.strictEqual(snap.total, 1);
    assert.strictEqual(snap.auto_approved, 1);
    assert.strictEqual(snap.overturned, 1);
    assert.strictEqual(snap.false_positive_rate, 1);
  }
}

async function main() {
  const origFetch = global.fetch;
  try {
    await testRiskRules();
    await testStageRunnerApprovalPrompt();
    await testLowApproveAndIdempotency();
    await testHighEscalation();
    await testNoTokenAlertOnce();
    await testDryRun();
    await testLlmVetoAndInvalidJson();
    await testRejectedBeforeEscalates();
    await test403DisablesApprover();
    await testDaemonFallbackSchedule();
    await testGlobalRoleInheritanceAndDisable();
    await testStatsFailedAndOverturn();
    console.log(
      'PASS verify_auto_approval (risk rules, stage approval prompt, auto approve, escalate, dry_run, veto/invalid JSON retry, idempotency, no-token alert, 403 disable, daemon fallback)'
    );
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
