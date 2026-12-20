// 端到端验证多 Agent 5 节点协同流水线：
// 1. config/loader.js resolveRoleConfig（5 角色独立 Token / CLI / Model / 回退逻辑）
// 2. tasks.js stageKeyOf（spec_review / qa_verify / review / merge_deploy 修复验证）
// 3. api.js submitQa / submitRelease & mcp.js qa_verify / qa / release 协议验证
// 4. stage_runner.js parseStructuredJson & buildRolePrompt 结构化提取与 Prompt 组装
// 5. 全链路 5 角色协议闭环：RBAC 403、反自审 409、QA 打回 -> corrections -> Coder 修复 -> QA 通过 -> Review 通过 -> 三绿门禁 422/200 -> 发版确认 -> Distill、Fast-Track 跳过 QA、超限熔断 handed_to_human
'use strict';

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-test-multi-'));
process.env.WEPIVOT_HOME = isolatedHome;
process.on('exit', () => {
  try {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  } catch (_err) {
    /* ignore */
  }
});

const { WepivotApi } = require('../src/api');
const { stageKeyOf } = require('../src/tasks');
const { resolveRoleConfig, mergePipelineRoles, DEFAULT_PIPELINE_ROLES } = require('../src/config/loader');
const { parseStructuredJson, buildRolePrompt } = require('../src/runner/stage_runner');
const { createHandlers, TOOLS } = require('../src/mcp');
const { createProfileWorker } = require('../src/daemon');
const { getGlobalSemaphore } = require('../src/daemon/scheduler');

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-multi-agent-'));
  const origFetch = global.fetch;

  // ---------------------------------------------------------------------------
  // 1. 验证 config/loader.js 5 角色独立配置与 Token 路由
  // ---------------------------------------------------------------------------
  const profileCfg = {
    name: `test-multi-${process.pid}`,
    label: '多Agent协同节点',
    domain: 'http://localhost:3000',
    token: 'wpat_root_fallback',
    project_uuid: 'proj-multi-001',
    workspace: tmpDir,
    inbox_dir: path.join(tmpDir, 'inbox'),
    auto_analysis: { enabled: false },
    auto_implementation: { enabled: false },
    pipeline_roles: {
      analyst: { enabled: true, token: 'wpat_analyst', agent: 'cursor', model: 'claude-3.7-sonnet' },
      coder: { enabled: true, token: 'wpat_coder', agent: 'claude', model: 'deepseek-r1' },
      qa: { enabled: true, token: 'wpat_qa', agent: 'cursor', model: 'claude-3.7-sonnet' },
      reviewer: { enabled: true, token: 'wpat_reviewer', agent: 'gemini', model: 'gemini-2.5-pro' },
      releaser: { enabled: true, token: 'wpat_releaser', agent: 'trae', model: 'default' }
    },
    poll: { wait_seconds: 1, idle_backoff_ms: 100, max_backoff_ms: 500 }
  };

  for (const role of ['analyst', 'coder', 'qa', 'reviewer', 'releaser']) {
    assert.ok(DEFAULT_PIPELINE_ROLES[role], `缺少默认角色定义: ${role}`);
    const rc = resolveRoleConfig(profileCfg, role);
    assert.strictEqual(rc.enabled, true, `角色 ${role} 应启用`);
    assert.strictEqual(rc.token, `wpat_${role}`, `角色 ${role} 应使用独立 Token`);
  }
  const fallbackRc = resolveRoleConfig({ token: 'wpat_only_root', pipeline_roles: { qa: { enabled: true } } }, 'qa');
  assert.strictEqual(fallbackRc.token, 'wpat_only_root', '未配角色 Token 时应回退到项目根 Token');

  // ---------------------------------------------------------------------------
  // 2. 验证 tasks.js stageKeyOf 阶段映射
  // ---------------------------------------------------------------------------
  assert.strictEqual(stageKeyOf({ pipeline_stage: 'spec_review' }), 'analysis');
  assert.strictEqual(stageKeyOf({ pipeline_stage: 'qa_verify' }), 'implementation');
  assert.strictEqual(stageKeyOf({ pipeline_stage: 'review' }), 'implementation');
  assert.strictEqual(stageKeyOf({ pipeline_stage: 'merge_deploy' }), 'implementation');
  assert.strictEqual(stageKeyOf({ pipeline_stage: 'coding' }), 'implementation');
  assert.strictEqual(stageKeyOf({ ai_stage: 'pending_analysis' }), 'analysis');

  // ---------------------------------------------------------------------------
  // 3. 验证 stage_runner.js 结构化 JSON 提取 & Prompt 组装
  // ---------------------------------------------------------------------------
  assert.deepStrictEqual(
    parseStructuredJson('```json\n{"passed": false, "summary": "缺少单测", "issues": ["未覆盖边界条件"]}\n```'),
    { passed: false, summary: '缺少单测', issues: ['未覆盖边界条件'] }
  );
  assert.deepStrictEqual(
    parseStructuredJson('执行完成，结果如下：{"decision":"confirmed","release_note":"v1.2.0 ready"} 完毕'),
    { decision: 'confirmed', release_note: 'v1.2.0 ready' }
  );

  const qaPrompt = buildRolePrompt({
    stage: 'qa_verify',
    role: 'qa',
    demand: {
      id: 101,
      code: 'FEAT-0101',
      title: '支持导出报表',
      content: '支持按日期导出 CSV',
      ai_analysis_markdown: '增加导出按钮与后端流式响应',
      ai_implementation_summary: '已完成 CSV 导出',
      corrections: [{ stage: 'qa_verify', summary: '第一轮缺少空数据判断' }]
    },
    diffArtifacts: { diff_stat: '2 files changed, 45 insertions(+)' }
  });
  assert.ok(qaPrompt.includes('FEAT-0101') && qaPrompt.includes('decision') && qaPrompt.includes('2 files changed'));

  const releasePrompt = buildRolePrompt({
    stage: 'merge_deploy',
    role: 'releaser',
    demand: {
      id: 101,
      code: 'FEAT-0101',
      title: '支持导出报表',
      qa_status: 'passed',
      review_report: { verdict: 'approved', summary: 'LGTM' }
    }
  });
  assert.ok(releasePrompt.includes('decision') && releasePrompt.includes('release_note'));

  // ---------------------------------------------------------------------------
  // 4. 模拟后端状态机验证 5 角色全链路协同协议（含 RBAC 403 / 反自审 409 / 三绿门禁 422 / 熔断 / Fast-Track）
  // ---------------------------------------------------------------------------
  const TOKEN_ROLE = {
    wpat_analyst: { id: 1, role: 'analyst' },
    wpat_coder: { id: 2, role: 'coder' },
    wpat_qa: { id: 3, role: 'qa' },
    wpat_reviewer: { id: 4, role: 'reviewer' },
    wpat_releaser: { id: 5, role: 'releaser' }
  };

  const demands = {
    101: {
      id: 101,
      code: 'FEAT-0101',
      title: '完整 5 节点协同测试需求',
      pipeline_stage: 'coding',
      pipeline_mode: 'full',
      last_coder_token_id: null,
      qa_status: 'pending',
      qa_rounds: 0,
      review_round: 0,
      review_report: {},
      corrections: [],
      max_total_fix_rounds: 3
    },
    102: {
      id: 102,
      code: 'FIX-0102',
      title: '快速通道小改动',
      pipeline_stage: 'coding',
      pipeline_mode: 'fast',
      last_coder_token_id: null,
      qa_status: 'pending',
      qa_rounds: 0,
      review_round: 0,
      review_report: {},
      corrections: [],
      max_total_fix_rounds: 3
    },
    103: {
      id: 103,
      code: 'FEAT-0103',
      title: '超限熔断测试需求',
      pipeline_stage: 'qa_verify',
      pipeline_mode: 'full',
      last_coder_token_id: 2,
      qa_status: 'pending',
      qa_rounds: 2,
      review_round: 0,
      review_report: {},
      corrections: [{ round: 1 }, { round: 2 }],
      max_total_fix_rounds: 3
    }
  };

  const recorded = [];
  global.fetch = async (urlObj, init = {}) => {
    const parsedUrl = new URL(String(urlObj));
    const fullPath = `${parsedUrl.pathname}${parsedUrl.search}`;
    const authHeader = init.headers?.Authorization || init.headers?.authorization || '';
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    const actor = TOKEN_ROLE[bearer] || { id: 99, role: 'full_access' };
    const body = init.body ? JSON.parse(init.body) : null;
    recorded.push({ method: init.method || 'GET', url: fullPath, role: actor.role, body });

    const makeRes = (status, data) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify(data),
      arrayBuffer: async () => Buffer.from(JSON.stringify(data))
    });

    const m = fullPath.match(/^\/api\/open\/agent\/demands\/(\d+)(?:\/([a-z_]+))?/);
    if (m) {
      const id = Number(m[1]);
      const action = m[2] || '';
      const d = demands[id];
      if (!d) return makeRes(404, { error: 'Not Found' });

      if (!action && (init.method || 'GET') === 'GET') {
        return makeRes(200, { demand: d });
      }
      if (action === 'claim_stage') {
        if ((body.stage === 'qa_verify' || body.stage === 'review') && d.last_coder_token_id === actor.id) {
          return makeRes(409, { error: '禁止自审：编码者不能认领 QA 或 Review 阶段' });
        }
        return makeRes(200, { ok: true, demand: d });
      }
      if (action === 'submit_coding') {
        if (!['coder', 'full_access'].includes(actor.role)) {
          return makeRes(403, { error: '仅 Coder 角色可提交编码产物' });
        }
        d.last_coder_token_id = actor.id;
        if (d.pipeline_mode === 'fast') {
          d.qa_status = 'skipped';
          d.pipeline_stage = 'review';
        } else {
          d.pipeline_stage = 'qa_verify';
        }
        return makeRes(200, { ok: true, pipeline_stage: d.pipeline_stage, demand: d });
      }
      if (action === 'submit_qa') {
        if (!['qa', 'full_access'].includes(actor.role)) {
          return makeRes(403, { error: '仅 QA 角色可提交功能校验结果' });
        }
        if (d.last_coder_token_id === actor.id) {
          return makeRes(409, { error: '禁止自审：编码者不能提交 QA 校验' });
        }
        if (body.passed) {
          d.qa_status = 'passed';
          d.pipeline_stage = 'review';
        } else {
          d.qa_status = 'rejected';
          d.qa_rounds += 1;
          d.corrections.push({ from_role: 'qa', to_role: 'coder', summary: body.summary, issues: body.issues || [] });
          if (d.qa_rounds + d.review_round >= d.max_total_fix_rounds) {
            d.pipeline_stage = 'handed_to_human';
          } else {
            d.pipeline_stage = 'coding';
          }
        }
        return makeRes(200, { ok: true, pipeline_stage: d.pipeline_stage, qa_status: d.qa_status, demand: d });
      }
      if (action === 'submit_review') {
        if (!['reviewer', 'full_access'].includes(actor.role)) {
          return makeRes(403, { error: '仅 Reviewer 角色可提交独立复核' });
        }
        if (d.last_coder_token_id === actor.id) {
          return makeRes(409, { error: '禁止自审：编码者不能复核自己的代码' });
        }
        const blocked = (body.blocking_issues || []).length > 0 || body.verdict === 'changes_requested';
        d.review_report = { verdict: blocked ? 'changes_requested' : 'approved', summary: body.summary || '' };
        if (blocked) {
          d.review_round += 1;
          d.pipeline_stage = d.qa_rounds + d.review_round >= d.max_total_fix_rounds ? 'handed_to_human' : 'coding';
        } else {
          d.pipeline_stage = 'merge_deploy';
        }
        return makeRes(200, { ok: true, pipeline_stage: d.pipeline_stage, demand: d });
      }
      if (action === 'submit_release') {
        if (!['releaser', 'full_access'].includes(actor.role)) {
          return makeRes(403, { error: '仅 Releaser 角色可确认发版' });
        }
        const qaGreen = d.qa_status === 'passed' || d.qa_status === 'skipped';
        const reviewGreen = d.review_report?.verdict === 'approved';
        if (body.decision === 'confirmed' && (!qaGreen || !reviewGreen)) {
          return makeRes(422, { error: '三绿门禁未通过：必须先通过 QA 与独立复核' });
        }
        d.pipeline_stage = body.decision === 'confirmed' ? 'distill' : 'handed_to_human';
        return makeRes(200, { ok: true, pipeline_stage: d.pipeline_stage, demand: d });
      }
    }

    return makeRes(200, { ok: true, demands: Object.values(demands) });
  };

  try {
    const apiFor = (role) => new WepivotApi({ ...profileCfg, token: `wpat_${role}` });
    const coderApi = apiFor('coder');
    const qaApi = apiFor('qa');
    const reviewerApi = apiFor('reviewer');
    const releaserApi = apiFor('releaser');

    // (a) Coder 提交编码 -> 进入 qa_verify
    const c1 = await coderApi.submitCoding(101, { changed_files: ['app/exports.rb'] });
    assert.strictEqual(c1.pipeline_stage, 'qa_verify');

    // (b) 越权检查：Coder 不能调用 submitQa（403）
    await assert.rejects(() => coderApi.submitQa(101, { passed: true }), (err) => err.status === 403);

    // (c) 反自审检查：Coder 不能认领 qa_verify 或 review（409）
    await assert.rejects(() => coderApi.claimStage(101, { stage: 'qa_verify' }), (err) => err.status === 409);
    await assert.rejects(() => coderApi.claimStage(101, { stage: 'review' }), (err) => err.status === 409);

    // (d) 三绿门禁检查：未通过 QA/Review 时 Releaser 确认发版返回 422
    await assert.rejects(() => releaserApi.submitRelease(101, { decision: 'confirmed' }), (err) => err.status === 422);

    // (e) QA 首次校验不通过 -> 打回 coding 并写入 corrections
    const qaReject = await qaApi.submitQa(101, {
      passed: false,
      summary: '空数据导出时未返回表头',
      issues: ['app/exports.rb 未处理空集合']
    });
    assert.strictEqual(qaReject.pipeline_stage, 'coding');
    assert.strictEqual(demands[101].corrections.length, 1);

    // (f) Coder 修复后二次提交 -> QA 通过 -> Reviewer 独立复核通过 -> Releaser 确认发版 -> distill
    await coderApi.submitCoding(101, { changed_files: ['app/exports.rb', 'spec/exports_spec.rb'] });
    const qaPass = await qaApi.submitQa(101, { passed: true, summary: '边界条件与单测全部通过' });
    assert.strictEqual(qaPass.pipeline_stage, 'review');

    const revPass = await reviewerApi.submitReview(101, { verdict: 'approved', blocking_issues: [], summary: '架构与安全无问题' });
    assert.strictEqual(revPass.pipeline_stage, 'merge_deploy');

    const relPass = await releaserApi.submitRelease(101, { decision: 'confirmed', release_note: '准予发布 v1.0' });
    assert.strictEqual(relPass.pipeline_stage, 'distill');

    // (g) Fast-Track 跳过 QA：直接从 coding -> review
    const fastRes = await coderApi.submitCoding(102, { changed_files: ['README.md'] });
    assert.strictEqual(fastRes.pipeline_stage, 'review');
    assert.strictEqual(demands[102].qa_status, 'skipped');

    // (h) 熔断验证：第 3 轮打回触发 handed_to_human
    const cbRes = await qaApi.submitQa(103, { passed: false, summary: '第 3 轮仍存在回归问题' });
    assert.strictEqual(cbRes.pipeline_stage, 'handed_to_human');

    // (i) MCP 工具验证：wepivot_claim_stage 支持 qa_verify，wepivot_submit_stage 支持 qa / release
    const submitTool = TOOLS.find((t) => t.name === 'wepivot_submit_stage');
    const claimTool = TOOLS.find((t) => t.name === 'wepivot_claim_stage');
    assert.ok(claimTool.inputSchema.properties.stage.description.includes('qa_verify'));
    assert.ok(submitTool.inputSchema.properties.stage.enum.includes('qa'));
    assert.ok(submitTool.inputSchema.properties.stage.enum.includes('release'));

    const qaHandlers = createHandlers(profileCfg, qaApi);
    await qaHandlers.wepivot_submit_stage({ id: 101, stage: 'qa', payload: { passed: true, summary: 'MCP QA ok' } });
    const relHandlers = createHandlers(profileCfg, releaserApi);
    await relHandlers.wepivot_submit_stage({ id: 101, stage: 'release', payload: { decision: 'confirmed', release_note: 'MCP release' } });

    // (j) Daemon SSE 多角色事件路由不抛错（当角色禁用自动 CLI 时优雅跳过并记录）
    const daemonCfg = {
      ...profileCfg,
      pipeline_roles: {
        analyst: { enabled: false },
        coder: { enabled: false },
        qa: { enabled: false },
        reviewer: { enabled: false },
        releaser: { enabled: false }
      }
    };
    const worker = createProfileWorker(daemonCfg, getGlobalSemaphore(2));
    for (const ev of ['demand.qa_verify', 'demand.qa_rejected', 'demand.review', 'demand.review_rejected', 'demand.merge_deploy']) {
      await worker.handleTaskDispatch({ event: ev, demand_id: 101 });
    }

    // (k) 验证全局共享 pipeline_roles 自动继承与单项目覆盖
    const mergedRoles = mergePipelineRoles(
      {
        qa: { enabled: true, token: 'wpat_global_qa', command: 'cursor-agent -p', agent: 'cursor' },
        reviewer: { enabled: true, token: 'wpat_global_rev', command: 'cursor-agent -p', agent: 'cursor' },
        releaser: { enabled: true, token: 'wpat_global_rel', command: 'cursor-agent -p', auto_confirm: true }
      },
      {
        qa: { enabled: false, token: '', command: '' },
        reviewer: { enabled: false, override_disabled: true },
        releaser: { enabled: true, token: 'wpat_proj_rel', command: 'custom-rel' }
      }
    );
    assert.strictEqual(mergedRoles.qa.enabled, true, '空项目配置应自动继承全局 qa');
    assert.strictEqual(mergedRoles.qa.token, 'wpat_global_qa');
    assert.strictEqual(mergedRoles.reviewer.enabled, false, '显式 override_disabled 应尊重项目禁用');
    assert.strictEqual(mergedRoles.releaser.token, 'wpat_proj_rel', '项目独立 token 应覆盖全局');

    console.log(
      `PASS verify_multi_agent_pipeline (${recorded.length} role-scoped HTTP calls verified: RBAC 403, anti-self-review 409, triple-green gate 422/200, QA reject->fix loop, fast-track, circuit breaker, MCP & Daemon SSE all green)`
    );
  } finally {
    global.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
