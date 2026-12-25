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

  // 6. syncRemoteConfig clears retry cooldowns on role change and sends token-free ackRuntimeConfig
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  const { createProfileWorker } = require('../src/daemon');
  const { FairConcurrencyGate } = require('../src/daemon/scheduler');
  const { loadState, saveState } = require('../src/state');
  const testProfile = `hot-ack-test-${Date.now()}`;
  const origGetRc = WepivotApi.prototype.getRuntimeConfig;
  const origAckRc = WepivotApi.prototype.ackRuntimeConfig;
  const origHome = process.env.WEPIVOT_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-hot-ack-'));
  let ackPayload = null;
  try {
    process.env.WEPIVOT_HOME = tmpHome;
    WepivotApi.prototype.getRuntimeConfig = async () => ({
      version: 'v-hot-99',
      effective_role_routing: {
        analyst: { enabled: true, cli: 'agy', model: 'gemini-2.5-pro', fallback_clis: ['claude'] }
      },
      project_ai_policy: { deterministic_release: true }
    });
    WepivotApi.prototype.ackRuntimeConfig = async (payload) => {
      ackPayload = payload;
      return { ok: true, updated: true };
    };
    const workerCfg = JSON.parse(JSON.stringify(localCfg));
    workerCfg.name = testProfile;
    workerCfg.domain = 'http://127.0.0.1:1';
    workerCfg.token = 'tok_hot_secret_never_ack';
    workerCfg.project_uuid = 'proj_hot_1';
    workerCfg.inbox_dir = path.join(tmpHome, 'inbox');
    const gate = new FairConcurrencyGate({ globalMax: 1, perProfileMax: 1 });
    const worker = createProfileWorker(workerCfg, gate);
    worker.state.queue = {
      '555': {
        auto: { status: 'failed', next_retry_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() },
        impl: { status: 'failed', next_retry_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() }
      }
    };
    saveState(testProfile, worker.state);

    const syncRes = await worker.syncRemoteConfig('sse');
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(syncRes.ok, true);
    assert(syncRes.changedRoles.includes('analyst'));
    assert.strictEqual(worker.state.queue['555'].auto.next_retry_at, null, 'auto retry backoff should be cleared on role change');
    assert.strictEqual(worker.state.queue['555'].impl.next_retry_at, null, 'impl retry backoff should be cleared on role change');
    assert(ackPayload, 'ackRuntimeConfig should have been called');
    assert.strictEqual(ackPayload.config_version, 'v-hot-99');
    assert.strictEqual(ackPayload.effective_roles.analyst.cli, 'agy');
    assert(!JSON.stringify(ackPayload).includes('tok_hot_secret_never_ack'), 'ack must never leak local token');
    assert(!JSON.stringify(ackPayload).includes('local_secret_'), 'ack must never leak role token');
  } finally {
    WepivotApi.prototype.getRuntimeConfig = origGetRc;
    WepivotApi.prototype.ackRuntimeConfig = origAckRc;
    if (origHome === undefined) delete process.env.WEPIVOT_HOME;
    else process.env.WEPIVOT_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  console.log('verify_hot_routing_p0_p2: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
