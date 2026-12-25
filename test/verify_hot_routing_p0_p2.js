'use strict';

const assert = require('assert');
const { resolveCliPresetCommand, buildExecutionChain } = require('../src/runner/model_router');
const { snapshotLocalConfig, applyRemoteRuntimeConfig } = require('../src/config/loader');
const { runRoleStage } = require('../src/runner/stage_runner');
const { WepivotApi } = require('../src/api');

async function main() {
  // 1. CLI preset resolution (reuses local dsh --patch path when available)
  const localCfg = {
    auto_analysis: { command: '/usr/local/bin/dsh --patch /opt/custom/patch.js --mode readonly', model: 'deepseek-chat' },
    auto_implementation: { command: '/usr/local/bin/dsh --patch /opt/custom/patch.js', model: 'deepseek-coder' },
    pipeline_roles: {
      analyst: { enabled: true, command: '/usr/local/bin/dsh --patch /opt/custom/patch.js', model: 'deepseek-chat', token: 'local_secret_analyst' },
      coder: { enabled: true, command: '/usr/local/bin/dsh --patch /opt/custom/patch.js', model: 'deepseek-coder', token: 'local_secret_coder' },
      releaser: { enabled: true, deterministic: true, auto_confirm: true, command: '' }
    }
  };

  const dshCmd = resolveCliPresetCommand('dsh', { readOnly: true, localCfg });
  assert(dshCmd.includes('/opt/custom/patch.js'), 'dsh preset should preserve local patch path');
  assert.strictEqual(resolveCliPresetCommand('agy', { readOnly: true, localCfg }), 'agy --mode plan --output-format stream-json');
  assert.strictEqual(resolveCliPresetCommand('evil-cmd', { readOnly: false, localCfg }), '');

  // 2. applyRemoteRuntimeConfig + token safety + restore local snapshot
  const cfg = JSON.parse(JSON.stringify(localCfg));
  snapshotLocalConfig(cfg);

  const r1 = applyRemoteRuntimeConfig(cfg, {
    version: 'v1',
    effective_role_routing: {
      analyst: { enabled: true, cli: 'agy', model: 'gemini-2.5-pro', fallback_clis: ['cursor-agent', 'claude'] },
      coder: { enabled: true, cli: 'cursor-agent', model: 'sonnet-4', fallback_clis: ['claude'], token: 'REMOTE_MUST_BE_IGNORED' }
    },
    project_ai_policy: {
      deterministic_release: true,
      skip_post_release_distill: true
    }
  });
  assert.strictEqual(r1.changed, true);
  assert(r1.changedRoles.includes('analyst'));
  assert(r1.changedRoles.includes('coder'));
  assert.strictEqual(cfg.pipeline_roles.analyst.cli, 'agy');
  assert.strictEqual(cfg.pipeline_roles.analyst.model, 'gemini-2.5-pro');
  assert.strictEqual(cfg.auto_analysis.model, 'gemini-2.5-pro');
  assert.strictEqual(cfg.pipeline_roles.coder.token, 'local_secret_coder', 'remote must never overwrite local token');
  assert.deepStrictEqual(cfg.pipeline_roles.analyst.fallback_clis, ['cursor-agent', 'claude']);
  assert.strictEqual(cfg.remote_ai_policy.skip_post_release_distill, true);

  // 3. buildExecutionChain builds cross-CLI fallback chain
  const chain = buildExecutionChain({
    cfg,
    stage: 'analysis',
    role: 'analyst',
    command: cfg.pipeline_roles.analyst.command,
    readOnly: true
  });
  assert(chain.length >= 3, `expected >= 3 steps with cross-CLI fallbacks, got ${chain.length}`);
  assert.strictEqual(chain[0].model, 'gemini-2.5-pro');
  assert(chain.some((s) => s.cli === 'cursor-agent'), 'chain should include cursor-agent fallback');
  assert(chain.some((s) => s.cli === 'claude'), 'chain should include claude fallback');

  // 4. Clearing remote cli/model restores local snapshot cleanly
  const r2 = applyRemoteRuntimeConfig(cfg, {
    version: 'v2',
    effective_role_routing: {
      analyst: { enabled: true, cli: '', model: '', fallback_clis: [] }
    },
    project_ai_policy: {}
  });
  assert.strictEqual(r2.changed, true);
  assert.strictEqual(cfg.pipeline_roles.analyst.command, localCfg.pipeline_roles.analyst.command);
  assert.strictEqual(cfg.pipeline_roles.analyst.model, 'deepseek-chat');
  assert.strictEqual(cfg.pipeline_roles.analyst.token, 'local_secret_analyst');

  // 5. Deterministic merge_deploy executes with 0 LLM tokens and no CLI command
  let releasedPayload = null;
  let reportedRun = null;
  const origClaim = WepivotApi.prototype.claimStage;
  const origRelease = WepivotApi.prototype.submitRelease;
  const origReport = WepivotApi.prototype.reportRun;
  try {
    WepivotApi.prototype.claimStage = async () => ({
      demand: {
        id: 999,
        code: 'FB-999',
        project_uuid: 'proj_det_1',
        pipeline_mode: 'full',
        qa_status: 'passed',
        review_report: { verdict: 'approved' },
        gitlab: { pipeline_status: 'success' },
        corrections: []
      }
    });
    WepivotApi.prototype.submitRelease = async (_id, body) => {
      releasedPayload = body;
      return { ok: true, demand: { id: 999, pipeline_stage: 'done' } };
    };
    WepivotApi.prototype.reportRun = async (body) => {
      reportedRun = body;
      return { ok: true };
    };

    const detCfg = {
      name: 'det-test',
      domain: 'http://127.0.0.1:1',
      token: 'tok_det',
      project_uuid: 'proj_det_1',
      pipeline_roles: {
        releaser: { enabled: true, deterministic: true, auto_confirm: true, command: '' }
      },
      remote_ai_policy: {
        deterministic_release: true,
        skip_post_release_distill: true
      }
    };
    const out = await runRoleStage(detCfg, 999, { stage: 'merge_deploy', role: 'releaser', log: () => {} });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(releasedPayload.decision, 'confirmed');
    assert.strictEqual(releasedPayload.skip_distill, true);
    assert.strictEqual(reportedRun.agent, 'deterministic');
    assert.strictEqual(reportedRun.model, 'rule-gate');
    assert.strictEqual(reportedRun.input_tokens, 0);
    assert.strictEqual(reportedRun.output_tokens, 0);
  } finally {
    WepivotApi.prototype.claimStage = origClaim;
    WepivotApi.prototype.submitRelease = origRelease;
    WepivotApi.prototype.reportRun = origReport;
  }

  console.log('verify_hot_routing_p0_p2: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
