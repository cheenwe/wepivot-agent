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
    assert(Array.isArray(ackPayload.installed_clis), 'ack should report installed_clis array');
    assert(Array.isArray(ackPayload.quota_pauses), 'ack should report quota_pauses array');
  } finally {
    WepivotApi.prototype.getRuntimeConfig = origGetRc;
    WepivotApi.prototype.ackRuntimeConfig = origAckRc;
    if (origHome === undefined) delete process.env.WEPIVOT_HOME;
    else process.env.WEPIVOT_HOME = origHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    try {
      const leakedRuntime = path.join(os.homedir(), '.wepivot', 'runtime', testProfile);
      if (fs.existsSync(leakedRuntime)) fs.rmSync(leakedRuntime, { recursive: true, force: true });
    } catch (_e) {
      /* ignore */
    }
  }

  // 7. Strict Cursor workspace isolation (never falls back to default_profile)
  const { resolveWorkspaceProfileStrict } = require('../src/config/loader');
  const rawMock = {
    default_profile: 'proj-a',
    profiles: {
      'proj-a': { project_uuid: 'uuid-a', workspace: '/tmp/ws-a' },
      'proj-b': { project_uuid: 'uuid-b', workspace: '/tmp/ws-b' }
    }
  };
  assert.strictEqual(resolveWorkspaceProfileStrict(rawMock, '/tmp/unrelated-project'), '', 'unmanaged dir must return empty');
  assert.strictEqual(resolveWorkspaceProfileStrict(rawMock, '/tmp/ws-a'), 'proj-a');
  assert.strictEqual(resolveWorkspaceProfileStrict(rawMock, '/tmp/ws-a/sub/dir'), 'proj-a');
  assert.strictEqual(resolveWorkspaceProfileStrict(rawMock, '/tmp/ws-b'), 'proj-b');

  // 8. MCP standby mode (both WEPIVOT_DISABLE_MCP=1 and unmanaged workspace) returns tools: [] without network calls
  const { execFileSync } = require('child_process');
  const binJs = path.join(__dirname, '..', 'bin', 'wepivot.js');
  const runMcpProbe = (envExtra, cwd) => {
    const input = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'cursor' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    ].join('\n') + '\n';
    const out = execFileSync(process.execPath, [binJs, 'mcp'], {
      cwd,
      input,
      encoding: 'utf8',
      env: { ...process.env, ...envExtra }
    });
    return out.trim().split('\n').map((l) => JSON.parse(l));
  };
  const mcpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-mcp-iso-'));
  const unrelatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-unrelated-'));
  try {
    const disabledResp = runMcpProbe({ WEPIVOT_HOME: mcpHome, WEPIVOT_DISABLE_MCP: '1' }, unrelatedDir);
    assert.strictEqual(disabledResp[1].result.tools.length, 0, 'headless disabled MCP must expose 0 tools');
    assert(disabledResp[0].result.instructions.includes('禁用嵌套'), 'should explain headless disable');

    const standbyResp = runMcpProbe({ WEPIVOT_HOME: mcpHome }, unrelatedDir);
    assert.strictEqual(standbyResp[1].result.tools.length, 0, 'unmanaged workspace MCP must expose 0 tools');
    assert(standbyResp[0].result.instructions.includes('静默隔离'), 'should explain standby isolation');
  } finally {
    fs.rmSync(mcpHome, { recursive: true, force: true });
    fs.rmSync(unrelatedDir, { recursive: true, force: true });
  }

  // 9. Cross-machine git worktree sync: Machine B fetches origin/feat/wepivot-777 pushed by Machine A
  const { createWorktreeSandbox } = require('../src/runner/worktree');
  const gitTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-xmachine-'));
  const origHomeGit = process.env.WEPIVOT_HOME;
  try {
    process.env.WEPIVOT_HOME = path.join(gitTmp, 'home');
    const bare = path.join(gitTmp, 'remote.git');
    const machineA = path.join(gitTmp, 'machine-a');
    const machineB = path.join(gitTmp, 'machine-b');
    execFileSync('git', ['init', '--bare', bare]);
    execFileSync('git', ['clone', bare, machineA]);
    execFileSync('git', ['config', 'user.email', 'a@test.local'], { cwd: machineA });
    execFileSync('git', ['config', 'user.name', 'MachineA'], { cwd: machineA });
    fs.writeFileSync(path.join(machineA, 'hello.txt'), 'v1\n');
    execFileSync('git', ['add', '.'], { cwd: machineA });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: machineA });
    execFileSync('git', ['push', '-u', 'origin', 'HEAD:main'], { cwd: machineA });

    execFileSync('git', ['clone', bare, machineB]);
    execFileSync('git', ['config', 'user.email', 'b@test.local'], { cwd: machineB });
    execFileSync('git', ['config', 'user.name', 'MachineB'], { cwd: machineB });

    // Machine A creates and pushes feat/wepivot-777
    execFileSync('git', ['checkout', '-b', 'feat/wepivot-777'], { cwd: machineA });
    fs.writeFileSync(path.join(machineA, 'from-a.txt'), 'coded on machine A\n');
    execFileSync('git', ['add', '.'], { cwd: machineA });
    execFileSync('git', ['commit', '-m', 'feat: from machine A'], { cwd: machineA });
    execFileSync('git', ['push', 'origin', 'feat/wepivot-777'], { cwd: machineA });

    // Machine B opens worktree sandbox for demand 777 without having the local branch yet
    const wt = createWorktreeSandbox({
      profile: 'machine-b-prof',
      demandId: 777,
      workspace: machineB,
      preserveExistingBranch: true,
      log: () => {}
    });
    assert.strictEqual(wt.enabled, true);
    assert(fs.existsSync(path.join(wt.sandboxDir, 'from-a.txt')), 'Machine B must fetch Machine A commit from origin');
    wt.cleanup();
  } finally {
    if (origHomeGit === undefined) delete process.env.WEPIVOT_HOME;
    else process.env.WEPIVOT_HOME = origHomeGit;
    fs.rmSync(gitTmp, { recursive: true, force: true });
  }

  // 10. buildExecutionChain skips unavailable CLI binary when an available fallback exists
  const nodeChain = buildExecutionChain({
    cfg: {
      pipeline_roles: {
        coder: {
          enabled: true,
          command: '/nonexistent/path/missing-cli-xyz --flag',
          fallback_clis: []
        }
      }
    },
    stage: 'implementation',
    role: 'coder',
    command: '/nonexistent/path/missing-cli-xyz --flag'
  });
  // When only 1 step exists, it keeps it
  assert.strictEqual(nodeChain.length, 1);

  const availCfg = {
    pipeline_roles: {
      coder: {
        enabled: true,
        command: '/nonexistent/path/missing-cli-xyz --flag',
        fallback_clis: ['agy']
      }
    }
  };
  const { isCliCommandAvailable } = require('../src/runner/model_router');
  assert.strictEqual(isCliCommandAvailable('/nonexistent/path/missing-cli-xyz'), false);
  assert.strictEqual(isCliCommandAvailable(process.execPath), true);
  if (isCliCommandAvailable('agy')) {
    const filteredChain = buildExecutionChain({
      cfg: availCfg,
      stage: 'implementation',
      role: 'coder',
      command: availCfg.pipeline_roles.coder.command
    });
    assert.strictEqual(filteredChain[0].cli, 'agy', 'unavailable primary CLI should be skipped in favor of installed agy');
  }

  console.log('verify_hot_routing_p0_p2: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
