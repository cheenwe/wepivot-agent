'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { buildPrompt, parseAgentOutput } = require('../src/auto');
const {
  buildImplementationPrompt,
  buildVerifyRepairPrompt,
  parseImplementationOutput,
  safePublicNote
} = require('../src/runner/implementer');
const { buildRolePrompt } = require('../src/runner/stage_runner');
const {
  isVisionCapableCli,
  stageAssetsInWorkspace,
  cleanupStagedAssets
} = require('../src/runner/vision');
const { HEADLESS_ENGINEERING_RULES } = require('../src/runner/prompt_builder');
const { RESULT_FILE_REL } = require('../src/runner/contract');

function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-model-imp-'));
  try {
    // 1. Slim headless prompts + Prefix-Cache ordering (static prefix before dynamic demand, NO HTTP/MCP dump, NO duplicate card dump)
    const fakeCard = path.join(tmpDir, 'card.md');
    fs.writeFileSync(fakeCard, 'CARD_UNIQUE_MARKER_SHOULD_NOT_DUPLICATE\nGET /api/open/agent/ping\n');

    const demand = {
      id: 42,
      code: 'FB-42',
      title: '支持上传与下载审批单',
      content: 'DYNAMIC_DEMAND_BODY_XYZ',
      ai_proposed_changes: [
        {
          target: 'api/app/controllers/orders_controller.rb',
          action: 'modify',
          summary: '增加上传与导出参数校验',
          risk: 'low',
          symbols: ['OrdersController#upload', 'export_csv'],
          line_hints: 'L40-L85'
        }
      ],
      open_questions: [
        { id: 'q1', question: '是否允许非管理员下载他人附件？', answer: '仅允许本人与项目管理员' }
      ],
      ai_analysis_markdown: '## 方案\n按最小改动原则实施。'
    };

    const cfg = {
      name: 'generic-proj',
      workspace: tmpDir,
      auto_analysis: { workspace: tmpDir, command: 'agy --mode plan' },
      auto_implementation: { workspace: tmpDir, command: 'cursor-agent -p' },
      project_checklist: ['所有导出接口必须记录操作审计日志']
    };

    const aPrompt = buildPrompt(cfg, demand, fakeCard, [], null, '');
    assert(!aPrompt.includes('GET /api/open/agent/ping'), 'analysis prompt must not dump HTTP endpoint catalog');
    assert(!aPrompt.includes('CARD_UNIQUE_MARKER_SHOULD_NOT_DUPLICATE'), 'analysis prompt must not duplicate card body');
    assert(aPrompt.includes(HEADLESS_ENGINEERING_RULES.split('\n')[0]), 'analysis prompt should include concise headless rules');
    assert(aPrompt.indexOf('## 输出格式') < aPrompt.indexOf('DYNAMIC_DEMAND_BODY_XYZ'), 'static schema must precede dynamic demand for prefix caching');
    assert(aPrompt.includes('所有导出接口必须记录操作审计日志'), 'project_checklist from config should be injected');
    assert(!aPrompt.includes('模具名'), 'generic analysis prompt must not hardcode ERP word 模具名');
    assert(!aPrompt.includes('外发/厂内'), 'generic analysis prompt must not hardcode ERP word 外发/厂内');

    const iPrompt = buildImplementationPrompt(cfg, demand, fakeCard, [], '');
    assert(!iPrompt.includes('CARD_UNIQUE_MARKER_SHOULD_NOT_DUPLICATE'), 'impl prompt must not duplicate card body');
    assert(iPrompt.indexOf('## 输出格式') < iPrompt.indexOf('DYNAMIC_DEMAND_BODY_XYZ'), 'impl static schema must precede dynamic demand');
    assert(iPrompt.includes('OrdersController#upload'), 'impl prompt must pass symbols from analysis');
    assert(iPrompt.includes('L40-L85'), 'impl prompt must pass line_hints from analysis');
    assert(iPrompt.includes('仅允许本人与项目管理员'), 'impl prompt must pass answered open_questions');
    assert(!iPrompt.includes('repairing'), 'generic impl prompt must not hardcode ERP status repairing');
    assert(!iPrompt.includes('模具名'), 'generic impl prompt must not hardcode ERP word 模具名');

    // 2. buildVerifyRepairPrompt includes requirement context, approved changes & diffStat
    const repairPrompt = buildVerifyRepairPrompt(
      demand,
      [{ command: 'npm run build', detail: 'TS2322: Type mismatch in OrderModal.vue' }],
      1,
      2,
      {
        changedFiles: ['web/src/views/OrderModal.vue'],
        diffStat: ' web/src/views/OrderModal.vue | 12 +++++++-----'
      }
    );
    assert(repairPrompt.includes('DYNAMIC_DEMAND_BODY_XYZ'), 'repair prompt must retain requirement goal');
    assert(repairPrompt.includes('OrdersController#upload'), 'repair prompt must retain approved changes');
    assert(repairPrompt.includes('OrderModal.vue | 12'), 'repair prompt must include git diff --stat');
    assert(repairPrompt.includes('严禁通过回滚、删除或弱化'), 'repair prompt must ban reverting business logic');

    // 3. Vision capability detection + staging assets inside workspace with .git/info/exclude + cleanup
    assert.strictEqual(isVisionCapableCli('/usr/local/bin/dsh --profile headless'), false);
    assert.strictEqual(isVisionCapableCli('agy --mode plan'), true);
    assert.strictEqual(isVisionCapableCli('cursor-agent -p'), true);
    assert.strictEqual(isVisionCapableCli('claude -p'), true);

    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    const srcImg = path.join(tmpDir, 'raw-shot.png');
    fs.writeFileSync(srcImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const staged = stageAssetsInWorkspace(
      [{ kind: '截图', name: 'shot.png', file: srcImg, isImage: true }],
      tmpDir,
      42
    );
    assert.strictEqual(staged[0].workspaceRelPath, '.wepivot/tmp-assets/42/shot.png');
    assert(fs.existsSync(staged[0].workspaceFile), 'staged asset should exist inside workspace');
    const excludeFile = path.join(tmpDir, '.git', 'info', 'exclude');
    assert(fs.readFileSync(excludeFile, 'utf8').includes('.wepivot/tmp-assets/'), '.git/info/exclude must ignore staged assets');
    cleanupStagedAssets(tmpDir, 42);
    assert(!fs.existsSync(staged[0].workspaceFile), 'staged assets must be cleaned up');

    // 4. QA stage_runner prompt: prefix caching, anti-truncation warning, symbols/line_hints, no hardcoded ERP words
    const qaPrompt = buildRolePrompt({
      stage: 'qa_verify',
      role: 'qa',
      demand,
      cfg,
      injectedKnowledge: [],
      diffArtifacts: {
        diff_stat: '10 files changed',
        diff_patch: 'diff --git a/x b/x\n... [Diff 已截断，超过 16KB 上限]',
        changed_files: ['a.rb', 'b.vue']
      }
    });
    assert(qaPrompt.indexOf('## 你的唯一职责（QA 功能校验）') < qaPrompt.indexOf('DYNAMIC_DEMAND_BODY_XYZ'), 'QA static rules must precede dynamic demand');
    assert(qaPrompt.includes('Diff 截断防误判提醒'), 'QA prompt must warn on truncated diff');
    assert(qaPrompt.includes('git diff'), 'QA prompt must instruct local git diff inspection');
    assert(qaPrompt.includes('OrdersController#upload'), 'QA prompt must include symbol hints');
    assert(qaPrompt.includes('所有导出接口必须记录操作审计日志'), 'QA prompt must inject project_checklist');
    assert(!qaPrompt.includes('repairing'), 'QA prompt must not hardcode repairing');

    // 5. AnalysisSchema preserves needs_split, open_questions, symbols, line_hints
    const analysisOut = `### 背景\n${'详细分析内容 '.repeat(30)}\n\`\`\`json\n${JSON.stringify({
      estimated_hours: 18,
      needs_split: true,
      open_questions: ['超期订单是否自动关闭？', { question: '是否通知发起人？' }],
      proposed_changes: [
        {
          file: 'api/app/models/order.rb',
          action: 'modify',
          summary: '增加订单状态校验与回调',
          risk: 'medium',
          symbols: ['Order#close!'],
          line_hints: 'L12-L55'
        }
      ],
      note: '建议拆分处理'
    })}\n\`\`\``;
    const parsedA = parseAgentOutput(analysisOut);
    assert.strictEqual(parsedA.ok, true);
    assert.strictEqual(parsedA.needs_split, true);
    assert.deepStrictEqual(parsedA.open_questions, ['超期订单是否自动关闭？', '是否通知发起人？']);
    assert.deepStrictEqual(parsedA.proposed_changes[0].symbols, ['Order#close!']);
    assert.strictEqual(parsedA.proposed_changes[0].line_hints, 'L12-L55');

    // 6. safePublicNote allows Chinese slashes while blocking real paths & secrets
    assert.strictEqual(
      safePublicNote('已优化上传/下载与新建/编辑弹窗体验'),
      '已优化上传/下载与新建/编辑弹窗体验',
      'Chinese slashes must be allowed in public_note'
    );
    assert.notStrictEqual(
      safePublicNote('已修改 api/app/models/order.rb'),
      '已修改 api/app/models/order.rb',
      'file path must still be blocked'
    );
    assert.notStrictEqual(
      safePublicNote('请检查 secret_token 配置'),
      '请检查 secret_token 配置',
      'secrets must still be blocked'
    );

    // 7. File-based .wepivot/result.json channel parses cleanly even without fenced JSON in stdout
    const resultFile = path.join(tmpDir, RESULT_FILE_REL);
    fs.mkdirSync(path.dirname(resultFile), { recursive: true });
    fs.writeFileSync(
      resultFile,
      JSON.stringify({
        implementation_summary: '已通过独立 JSON 结果文件完整回传实施内容与验证结果，满足全部需求。',
        public_note: '已完成列表/详情同步优化并通过自测',
        actual_hours: 1.5,
        files_changed: ['web/src/views/Order.vue'],
        tests: [{ name: '单测', command: 'npm test', passed: true, detail: 'passed' }]
      })
    );
    const implParsed = parseImplementationOutput('### 实施内容\n已完成修改。\n', {
      resultFilePath: resultFile
    });
    assert.strictEqual(implParsed.ok, true);
    assert.strictEqual(implParsed.public_note, '已完成列表/详情同步优化并通过自测');
    assert.strictEqual(implParsed.actual_hours, 2);

    // 8. computeActualHours: 最少 1 小时、向上取整为正整数、上限 16 小时
    const { computeActualHours } = require('../src/runner/implementer');
    assert.strictEqual(computeActualHours(1000, 1000 + 30 * 1000), 1);
    assert.strictEqual(computeActualHours(1000, 1000 + 61 * 60 * 1000), 2);
    assert.strictEqual(computeActualHours(1000, 1000 + 25 * 3600 * 1000), 16);

    console.log('verify_model_improvements: ALL 8 IMPROVEMENTS PASSED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
