// 验证 P0/P1/P2 本机 Agent 稳定性、知识运行时闭环与 GitLab/验证优化
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-test-hardening-'));
process.env.WEPIVOT_HOME = isolatedHome;
process.on('exit', () => {
  try {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  } catch (_err) {
    /* ignore */
  }
});

const {
  buildSafeSpawnSpec,
  classifyFailure,
  isRetryableFailure,
  maxRetriesFor,
  retryDelayMs,
  isRefusalOutput
} = require('../src/runner/executor');
const { validateImplementationOutput } = require('../src/runner/contract');
const { collectDiffArtifacts } = require('../src/runner/worktree');
const { execFileSync } = require('child_process');
const {
  stageKeyOf,
  fingerprintOf,
  formatCorrections,
  renderCard,
  isDemandClosedForAi
} = require('../src/tasks');
const { rotateDaemonLogIfNeeded } = require('../src/daemon');
const { sendAlert } = require('../src/alerts');
const {
  analyzeDemand,
  buildPrompt,
  renderAssets,
  fetchKnowledgeWorkingSet
} = require('../src/auto');
const {
  implementDemand,
  buildImplementationPrompt,
  buildVerifyRepairPrompt,
  runVerifyCommands
} = require('../src/runner/implementer');
const { DEFAULT_PROTECTED_PATHS, matchesAnyGlob } = require('../src/runner/policy_gate');

async function main() {
  // 1. P0.3: AUTH_ERROR 快速熔断（不进入可重试集合），且正常 Bug 分析提及「被拒绝/无法执行」不被误杀
  const authCat = classifyFailure({ code: 1, output: 'Error: 401 Unauthorized - invalid_api_key provided' });
  assert.strictEqual(authCat, 'AUTH_ERROR');
  assert.strictEqual(isRetryableFailure('AUTH_ERROR'), false);
  assert.strictEqual(retryDelayMs(1, 'AUTH_ERROR'), 0);

  const legitimateAnalysis = [
    '### 背景与问题定位',
    '客户反馈在排单页面点击占用库存按钮时，后端返回 403 请求被拒绝，导致前端按钮无法执行后续入库动作。',
    '### 现状与根因',
    '检查 `app/controllers/orders_controller.rb` 发现权限校验遗漏了试模单角色，导致普通排单员调用接口时被拒绝，库存占用逻辑无法执行完成。',
    '### 具体改造点',
    '1. 在权限白名单中放行试模单排单动作，补充集成测试覆盖权限通过与拒绝两种分支。',
    '```json',
    '{"estimated_hours": 2, "proposed_changes": [{"file": "app/controllers/orders_controller.rb", "action": "modify", "summary": "补齐试模单排单权限校验", "risk": "low"}], "note": "修复权限误拦截"}',
    '```'
  ].join('\n');
  assert.strictEqual(isRefusalOutput(legitimateAnalysis, { hasStructuredSections: true }), false);
  assert.strictEqual(isRefusalOutput('抱歉，我无法执行该操作，请确认后再试。'), true);

  // 2. P0.1: 失败退避策略
  // - 契约类失败改为有限次重试（最多 3 次），走瞬态退避 2m -> 5m -> 10m
  // - 其它非瞬态失败仍保持 5m -> 15m -> 30m 冷却，避免 1 分钟后立刻重复认领
  assert.strictEqual(isRetryableFailure('CONTRACT_INVALID'), true);
  assert.strictEqual(retryDelayMs(1, 'CONTRACT_INVALID'), 2 * 60 * 1000);
  assert.strictEqual(retryDelayMs(2, 'CONTRACT_INVALID'), 5 * 60 * 1000);
  assert.strictEqual(retryDelayMs(3, 'CONTRACT_INVALID'), 10 * 60 * 1000);
  assert.strictEqual(maxRetriesFor('CONTRACT_INVALID', 24), 3);
  assert.strictEqual(retryDelayMs(1, 'NO_CODE_CHANGE'), 5 * 60 * 1000);
  assert.strictEqual(retryDelayMs(2, 'NO_CODE_CHANGE'), 15 * 60 * 1000);
  assert.strictEqual(retryDelayMs(3, 'NO_CODE_CHANGE'), 30 * 60 * 1000);

  // 3. P0.2: claimAnalysis / claimImplementation 遇 429 直接熔断为 gave_up + BUDGET_EXCEEDED
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-hardening-'));
  const cardFile = path.join(tmpDir, '50.md');
  fs.writeFileSync(cardFile, '# [FEAT-0050] 测试需求\n', 'utf8');
  const cfg = {
    name: 'test-hardening',
    label: '测试项目',
    domain: 'http://localhost:3000',
    project_uuid: 'proj-1',
    workspace: tmpDir,
    auto_analysis: { enabled: true, command: 'echo ok', workspace: tmpDir },
    auto_implementation: { enabled: true, command: 'echo ok', workspace: tmpDir, use_worktree: false }
  };
  const err429 = Object.assign(new Error('Token budget exceeded for demand #50'), { status: 429 });
  const state1 = { queue: { '50': { card: cardFile } } };
  const resAnalysis429 = await analyzeDemand(
    { claimAnalysis: async () => { throw err429; } },
    cfg,
    state1,
    { id: 50, code: 'FEAT-0050', title: '测试', ai_stage: 'pending_analysis' },
    { cardFile }
  );
  assert.strictEqual(resAnalysis429.ok, false);
  assert.strictEqual(resAnalysis429.failure_category, 'BUDGET_EXCEEDED');
  assert.strictEqual(state1.queue['50'].auto.status, 'gave_up');

  const state2 = { queue: { '51': { card: cardFile } } };
  const resImpl429 = await implementDemand(
    { claimImplementation: async () => { throw err429; } },
    cfg,
    state2,
    {
      id: 51,
      code: 'FEAT-0051',
      title: '测试实施',
      ai_stage: 'approved',
      ai_analysis_markdown: 'x'.repeat(240),
      ai_proposed_changes: [{ target: 'a.js', action: 'modify', summary: '修改逻辑', risk: 'low' }]
    },
    { cardFile }
  );
  assert.strictEqual(resImpl429.ok, false);
  assert.strictEqual(resImpl429.failure_category, 'BUDGET_EXCEEDED');
  assert.strictEqual(state2.queue['51'].impl.status, 'gave_up');

  // 4. P0.5: 文本附件内联摘要渲染
  const renderedAssets = renderAssets([
    { kind: '附件', file: '/tmp/spec.csv', preview: 'col1,col2\n试模单,无需入库' },
    { kind: '截图', file: '/tmp/555.png', preview: '' }
  ]);
  assert(renderedAssets.includes('试模单,无需入库'));
  assert(renderedAssets.includes('/tmp/555.png'));

  // 5. P1.1 & P1.3: Knowledge Working Set 拉取 + 9 阶段 pipeline_stage + corrections + trace_id 渲染
  const kb = await fetchKnowledgeWorkingSet(
    {
      injectKnowledge: async (q) => {
        assert.strictEqual(q.demand_id, 60);
        assert.strictEqual(q.stage, 'implementation');
        return {
          assets: [
            { id: 101, asset_type: 'rule', title: '禁止修改共享视图', summary: '只修改目标模块控制器' },
            { id: 102, asset_type: 'adr', title: '试模单不触发入库单', summary: '排单后直接结束' }
          ]
        };
      }
    },
    { id: 60 },
    'implementation'
  );
  assert.deepStrictEqual(kb.refs, [101, 102]);
  assert(kb.text.includes('禁止修改共享视图'));

  const kb404 = await fetchKnowledgeWorkingSet(
    { injectKnowledge: async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); } },
    { id: 60 },
    'analysis'
  );
  assert.deepStrictEqual(kb404, { text: '', refs: [] });

  assert.strictEqual(stageKeyOf({ pipeline_stage: 'plan' }), 'analysis');
  assert.strictEqual(stageKeyOf({ pipeline_stage: 'coding' }), 'implementation');
  const dBase = {
    id: 60,
    code: 'FEAT-0060',
    title: '试模单',
    ai_stage: 'approved',
    pipeline_stage: 'coding',
    trace_id: 'tr_abc123',
    status: 'in_progress',
    updated_at: '2026-12-14T10:00:00Z',
    corrections: [{ stage: 'ci', round: 1, summary: 'RSpec 权限断言失败' }],
    found_not_touched: [{ file: 'app/models/order.rb', note: '存在旧注释待后续清理' }]
  };
  const fp1 = fingerprintOf(dBase);
  const fp2 = fingerprintOf({ ...dBase, corrections: [...dBase.corrections, { stage: 'review', summary: '补充边界校验' }] });
  assert.notStrictEqual(fp1, fp2);

  const cardMd = renderCard(dBase, 'implementation', cfg);
  assert(cardMd.includes('Trace ID：tr_abc123'));
  assert(cardMd.includes('pipeline_stage=coding'));
  assert(cardMd.includes('RSpec 权限断言失败'));
  assert(cardMd.includes('app/models/order.rb'));

  const analysisPrompt = buildPrompt(cfg, dBase, cardFile, [], null, kb.text);
  assert(analysisPrompt.includes('平台知识运行时注入（Working Set）'));
  assert(analysisPrompt.includes('禁止修改共享视图'));
  assert(analysisPrompt.includes('RSpec 权限断言失败'));

  const implPrompt = buildImplementationPrompt(cfg, dBase, cardFile, [], kb.text);
  assert(implPrompt.includes('平台知识运行时注入（Working Set）'));
  assert(implPrompt.includes('试模单不触发入库单'));
  assert(implPrompt.includes('RSpec 权限断言失败'));

  // 6. P2.2: runVerifyCommands 默认汇总所有失败命令 + buildVerifyRepairPrompt 聚合多条失败 + .gitlab-ci.yml 受保护
  const verifyRes = runVerifyCommands(['echo err1 >&2 && exit 1', 'echo ok2', 'echo err3 >&2 && exit 2'], tmpDir);
  assert.strictEqual(verifyRes.length, 3);
  assert.strictEqual(verifyRes[0].status, 'fail');
  assert.strictEqual(verifyRes[1].status, 'pass');
  assert.strictEqual(verifyRes[2].status, 'fail');

  const repairPrompt = buildVerifyRepairPrompt(dBase, verifyRes.filter((v) => v.status === 'fail'), 1, 2);
  assert(repairPrompt.includes('共 2 项失败'));
  assert(repairPrompt.includes('失败命令 1'));
  assert(repairPrompt.includes('失败命令 2'));

  assert.ok(matchesAnyGlob('.gitlab-ci.yml', DEFAULT_PROTECTED_PATHS));
  assert.ok(matchesAnyGlob('services/api/.gitlab-ci.yml', DEFAULT_PROTECTED_PATHS));

  // 7. agy chat 剥离 + --mode plan + CLI_CONFIG_ERROR 不可重试
  const agySpec = buildSafeSpawnSpec('agy chat -p "$(cat {prompt})" --output-format stream-json', {
    promptText: 'please review',
    readOnly: true
  });
  assert.strictEqual(path.basename(agySpec.bin), 'agy');
  assert(!agySpec.args.includes('chat'), 'legacy chat subcommand must be stripped');
  assert(agySpec.args.includes('--mode') && agySpec.args.includes('plan'), 'readOnly agy should add --mode plan');
  assert.strictEqual(
    classifyFailure({ code: 2, output: 'Error: unexpected argument "chat".' }),
    'CLI_CONFIG_ERROR'
  );
  assert.strictEqual(isRetryableFailure('CLI_CONFIG_ERROR'), false);
  assert.strictEqual(retryDelayMs(1, 'CLI_CONFIG_ERROR'), 0);

  // 8. contract.js 容错 JSON（尾随逗号 / 转义块 / 跳过手动检查项不误杀）+ 显式 fail 仍拦截
  const trailingCommaOut = `### 实施内容\n已完成功能\n\`\`\`json\n{\n  "implementation_summary": "完成全链路逻辑改造并通过类型检查和语法检查验证",\n  "public_note": "功能已开发完成，请测试验证",\n  "tests": [\n    { "name": "类型检查", "command": "vue-tsc", "passed": true, "status": "pass" },\n    { "name": "浏览器手工点检", "passed": false, "status": "manual", "detail": "无浏览器环境未执行" },\n  ],\n}\n\`\`\``;
  const okCheck = validateImplementationOutput(trailingCommaOut);
  assert.strictEqual(okCheck.ok, true, okCheck.errorSummary);
  assert.strictEqual(okCheck.data.tests.length, 1);
  assert.strictEqual(okCheck.data.skipped_tests.length, 1);

  const escapedJsonOut = `\`\`\`json\n"{\\n  \\"implementation_summary\\": \\"完成多字段修复并且通过本地自动检查\\",\\n  \\"public_note\\": \\"已完成修复\\",\\n  \\"tests\\": [{\\"name\\": \\"lint\\", \\"passed\\": true}]\\n}"\n\`\`\``;
  assert.strictEqual(validateImplementationOutput(escapedJsonOut).ok, true);

  const realFailOut = `\`\`\`json\n{"implementation_summary":"尝试修复但断言仍失败需要打回处理检查","public_note":"处理中","tests":[{"name":"unit","passed":false,"status":"fail","detail":"assertion failed"}]}\n\`\`\``;
  assert.strictEqual(validateImplementationOutput(realFailOut).ok, false);

  // 9. runVerifyCommands if_changed 前缀触发过滤 + collectDiffArtifacts business_files 排除 .wepivot
  const scopedVerify = runVerifyCommands(
    [
      { name: 'api-check', if_changed: 'api/', command: 'echo api-ran' },
      { name: 'web-check', if_changed: 'web/', command: 'echo web-ran' }
    ],
    tmpDir,
    { changedFiles: ['web/src/App.vue'] }
  );
  assert.strictEqual(scopedVerify.length, 1);
  assert.strictEqual(scopedVerify[0].name, 'web-check');

  const gitRepoDir = path.join(tmpDir, 'mini-repo');
  fs.mkdirSync(gitRepoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepoDir });
  fs.writeFileSync(path.join(gitRepoDir, 'README.md'), 'init\n');
  execFileSync('git', ['add', '-A'], { cwd: gitRepoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir });
  fs.mkdirSync(path.join(gitRepoDir, '.wepivot'), { recursive: true });
  fs.writeFileSync(path.join(gitRepoDir, '.wepivot', 'lessons.md'), '# lesson\n');
  execFileSync('git', ['add', '-A'], { cwd: gitRepoDir });
  execFileSync('git', ['commit', '-m', 'lessons only'], { cwd: gitRepoDir });
  const onlyLessonsDiff = collectDiffArtifacts([{ worktreeDir: gitRepoDir, relPath: '' }], { baseRef: 'HEAD~1' });
  assert.deepStrictEqual(onlyLessonsDiff.changed_files, ['.wepivot/lessons.md']);
  assert.deepStrictEqual(onlyLessonsDiff.business_files, []);

  // 10. isDemandClosedForAi 放行被 QA/Review 打回的「已实施」需求，拦住 done / handed_to_human
  assert.strictEqual(
    isDemandClosedForAi({ status: 'in_progress', tags: ['已实施'], pipeline_stage: '', ai_stage: 'approved' }),
    true
  );
  assert.strictEqual(
    isDemandClosedForAi({ status: 'in_progress', tags: ['已实施'], pipeline_stage: 'coding', qa_status: 'rejected', ai_stage: 'approved' }),
    false
  );
  assert.strictEqual(
    isDemandClosedForAi({ status: 'in_progress', tags: ['已实施'], pipeline_stage: 'coding', corrections: [{ source: 'qa' }], ai_stage: 'approved' }),
    false
  );
  assert.strictEqual(
    isDemandClosedForAi({ status: 'in_progress', tags: [], pipeline_stage: 'handed_to_human', ai_stage: 'approved' }),
    true
  );

  // 11. daemon.log 原地轮转与 alerts.js 遵守 WEPIVOT_HOME 隔离
  const fakeLog = path.join(tmpDir, 'daemon.log');
  fs.writeFileSync(fakeLog, Buffer.alloc(6 * 1024 * 1024, 'x'));
  assert.strictEqual(rotateDaemonLogIfNeeded(fakeLog), true);
  assert.strictEqual(fs.statSync(fakeLog).size, 0);
  assert.strictEqual(fs.statSync(`${fakeLog}.1`).size, 6 * 1024 * 1024);

  sendAlert({ name: 'isolation-check', notify: { desktop: false, min_interval_minutes: 0 } }, {
    level: 'info',
    title: 'isolated alert',
    message: 'should land inside WEPIVOT_HOME'
  });
  assert.strictEqual(fs.existsSync(path.join(isolatedHome, 'alerts-isolation-check.jsonl')), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('PASS verify_hardening_p0_p2 (all P0/P1/P2 assertions green)');
}

main().catch((err) => {
  console.error('FAIL verify_hardening_p0_p2:', err);
  process.exit(1);
});
