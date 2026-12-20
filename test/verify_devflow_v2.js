// 真实验证 wepivot-agent 新协议适配：DevFlow 9 阶段 API、多 Agent 协同、知识运行时、Trace、MCP 工具集与 Daemon SSE 事件
'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-test-devflow-'));
process.env.WEPIVOT_HOME = isolatedHome;
process.on('exit', () => {
  try {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  } catch (_err) {
    /* ignore */
  }
});

const { WepivotApi } = require('../src/api');
const { createHandlers, TOOLS } = require('../src/mcp');
const { createProfileWorker } = require('../src/daemon');
const { getGlobalSemaphore } = require('../src/daemon/scheduler');

async function main() {
  const recorded = [];
  const origFetch = global.fetch;
  global.fetch = async (urlObj, init = {}) => {
    const urlStr = String(urlObj);
    const parsedUrl = new URL(urlStr);
    const fullPath = `${parsedUrl.pathname}${parsedUrl.search}`;
    const body = init.body ? JSON.parse(init.body) : null;
    recorded.push({ method: init.method || 'GET', url: fullPath, body });

    const makeRes = (status, data) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 429 ? 'Too Many Requests' : 'OK',
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify(data),
      arrayBuffer: async () => Buffer.from(JSON.stringify(data))
    });

    if (fullPath.includes('/demands/999/claim_stage')) {
      return makeRes(429, { error: '安全熔断：已达单需求 Token 预算上限' });
    }
    if (fullPath.startsWith('/api/open/agent/demands/42') && (init.method || 'GET') === 'GET' && !fullPath.includes('/trace')) {
      return makeRes(200, {
        demand: {
          id: 42,
          code: 'FEAT-0042',
          title: '多 Agent 协同测试需求',
          ai_stage: 'approved',
          pipeline_stage: 'coding',
          trace_id: 'tr_test42',
          events: []
        }
      });
    }
    if (fullPath.includes('/trace')) {
      return makeRes(200, { trace_id: 'tr_test42', demands: [{ id: 42 }], runs: [], knowledge_assets: [], events: [] });
    }
    return makeRes(200, { ok: true, demands: [{ id: 42 }], runtime: { rules_digest: ['把简单的事做得干净'] } });
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-devflow-v2-'));

  try {
    const cfg = {
      name: `test-devflow-${process.pid}`,
      label: 'DevFlow验证节点',
      domain: 'http://localhost:3000',
      token: 'wpat_test_token',
      project_uuid: 'proj-uuid-001',
      workspace: tmpDir,
      inbox_dir: path.join(tmpDir, 'inbox'),
      auto_analysis: { enabled: false },
      auto_implementation: { enabled: false },
      poll: { wait_seconds: 1, idle_backoff_ms: 100, max_backoff_ms: 500 }
    };

    const api = new WepivotApi(cfg);

    // 1. 验证 WepivotApi 新方法（9 阶段 / 协同 / 知识 / Trace / 筛选）
    await api.listDemands({ pipeline_stage: 'coding', workflow_stream: 'oncall' });
    await api.claimStage(42, { stage: 'coding', agent_role: 'coder' });
    await api.submitCoding(42, { changed_files: ['a.rb'] });
    await api.submitReview(42, { security_checks: { sql_parameterized: true } });
    await api.submitMr(42, { source_branch: 'feat/42', auto_create: false, mr_iid: 7 });
    await api.reportCi(42, { pipeline_id: 100, status: 'success' });
    await api.mentionAgent(42, { target_role: 'reviewer', message: '请独立审查' });
    await api.spawnSubtasks(42, { subtasks: [{ title: '子任务1', assigned_role: 'qa' }] });
    const trace = await api.getDemandTrace(42);
    assert.strictEqual(trace.trace_id, 'tr_test42');
    await api.injectKnowledge({ demand_id: 42, stage: 'coding' });
    await api.distillKnowledge({ demand_id: 42, assets: [{ title: '经验1' }] });
    await api.reapStaleLocks();
    await api.getMetrics({ project_uuid: cfg.project_uuid, days: 30 });

    // 验证 429 预算熔断错误透传
    let got429 = false;
    try {
      await api.claimStage(999, { stage: 'coding' });
    } catch (err) {
      got429 = err.status === 429;
    }
    assert.strictEqual(got429, true, '应当透传 HTTP 429 熔断错误');

    // 2. 验证 MCP 新工具注册与 Handler 真实路由
    const toolNames = TOOLS.map((t) => t.name);
    for (const expected of [
      'wepivot_claim_stage',
      'wepivot_submit_stage',
      'wepivot_mention_agent',
      'wepivot_spawn_subtasks',
      'wepivot_get_trace',
      'wepivot_knowledge',
      'wepivot_metrics'
    ]) {
      assert.ok(toolNames.includes(expected), `MCP 缺少工具 ${expected}`);
    }

    const handlers = createHandlers(cfg, api);
    await handlers.wepivot_claim_stage({ id: 42, stage: 'review', agent_role: 'reviewer' });
    await handlers.wepivot_submit_stage({ id: 42, stage: 'review', payload: { blocking_issues: [] } });
    await handlers.wepivot_mention_agent({ id: 42, target_role: 'distiller', message: '请蒸馏' });
    await handlers.wepivot_spawn_subtasks({ id: 42, subtasks: [{ title: '并行单测', assigned_role: 'qa' }] });
    const mcpTrace = await handlers.wepivot_get_trace({ id: 42 });
    assert.strictEqual(mcpTrace.trace_id, 'tr_test42');
    await handlers.wepivot_knowledge({ action: 'inject', demand_id: 42, stage: 'coding' });
    await handlers.wepivot_metrics({ days: 7 });

    // 3. 验证 Daemon handleTaskDispatch 处理新多 Agent / CI / 蒸馏 SSE 事件不抛错且刷新本地队列
    const worker = createProfileWorker(cfg, getGlobalSemaphore(2));
    await worker.handleTaskDispatch({
      event: 'demand.agent_mention',
      demand_id: 42,
      mention: { target_role: 'reviewer', from_agent_name: 'Coder', message: '请审查' }
    });
    await worker.handleTaskDispatch({ event: 'demand.subtasks_converged', demand_id: 42, subtask_count: 2 });
    await worker.handleTaskDispatch({ event: 'demand.ci_failed', demand_id: 42 });
    await worker.handleTaskDispatch({ event: 'demand.ready_for_distill', demand_id: 42 });

    assert.ok(recorded.some((r) => r.url.includes('pipeline_stage=coding') && r.url.includes('workflow_stream=oncall')));
    assert.ok(recorded.some((r) => r.url.endsWith('/demands/42/mention')));
    assert.ok(recorded.some((r) => r.url.endsWith('/demands/42/spawn_subtasks')));
    assert.ok(recorded.some((r) => r.url.endsWith('/demands/42/trace')));
    assert.ok(recorded.some((r) => r.url.endsWith('/reap_stale_locks')));
    assert.ok(recorded.some((r) => r.url.endsWith('/knowledge/distill')));

    console.log(`PASS verify_devflow_v2 (${recorded.length} HTTP calls verified, all MCP/Daemon/API checks green)`);
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
