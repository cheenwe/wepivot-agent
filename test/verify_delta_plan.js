// 端到端验证 DELTA_PLAN Tasks 1 / 2 / 3（wepivot-agent 增量能力）
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-delta-home-'));
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-delta-repo-'));
  process.env.WEPIVOT_HOME = tmpHome;

  // 准备一个带 Git 历史与多文件的测试仓库
  execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });

  fs.mkdirSync(path.join(tmpRepo, 'src', 'billing'), { recursive: true });
  fs.mkdirSync(path.join(tmpRepo, 'src', 'ui'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'billing', 'invoice_service.js'),
    'function calculateInvoiceTotal(order) { return order.amount; }\nmodule.exports = { calculateInvoiceTotal };\n'
  );
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'billing', 'tax_helper.js'),
    'function computeTax(v) { return v * 0.13; }\nmodule.exports = { computeTax };\n'
  );
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'ui', 'InvoiceModal.vue'),
    '<template><div>发票金额计算</div></template>\n'
  );
  execFileSync('git', ['add', '.'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-m', 'feat(billing): add invoice service and tax helper'], { cwd: tmpRepo });

  // 制造一次共现提交（invoice_service.js 与 tax_helper.js 共同变更）
  fs.appendFileSync(path.join(tmpRepo, 'src', 'billing', 'invoice_service.js'), '// v2\n');
  fs.appendFileSync(path.join(tmpRepo, 'src', 'billing', 'tax_helper.js'), '// v2\n');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-m', 'fix(billing): sync invoice and tax logic'], { cwd: tmpRepo });

  // === Task 1: 智能上下文预检索 ===
  const { findSuggestedContext, formatSuggestedContext } = require('../src/runner/context_finder');
  const ctx = await findSuggestedContext(
    tmpRepo,
    {
      id: 701,
      title: '优化 calculateInvoiceTotal 发票金额计算逻辑',
      content: '修复 InvoiceModal 页面中发票金额计算未扣除折扣的问题'
    },
    { timeoutMs: 3000 }
  );
  assert.ok(ctx.files.length >= 2, '应召回至少 2 个相关文件');
  assert.ok(
    ctx.files.some((f) => f.file.includes('invoice_service.js')),
    '应通过 rg 召回 invoice_service.js'
  );
  assert.ok(
    ctx.files.some((f) => f.file.includes('tax_helper.js')),
    '应通过 git log 共现召回 tax_helper.js'
  );
  assert.ok(ctx.files.every((f) => f.lastCommit.length > 0), '每个召回文件应附带最近一次 git commit 摘要');
  const block = formatSuggestedContext(ctx);
  assert.ok(block.includes('<suggested_context>') && block.includes('</suggested_context>'));
  assert.ok(ctx.durationMs < 3000, '检索耗时应在 3 秒内');
  console.log(`✓ Task 1: 智能上下文预检索（rg + git 共现 + 3s 超时）通过，召回 ${ctx.files.length} 个文件 (${ctx.durationMs}ms)`);

  // === Task 2: Zod 结构化契约校验 + 1 轮轻量格式修正微循环 ===
  const { validateAnalysisOutput, validateImplementationOutput } = require('../src/runner/contract');

  // 缺少 estimated_hours + action 拼写错误 -> 应判失败
  const invalidOut = validateAnalysisOutput(`### 分析\n内容\n\`\`\`json\n{"proposed_changes":[{"file":"a.js","action":"update","summary":"修改逻辑测试"}]}\n\`\`\``);
  assert.strictEqual(invalidOut.ok, false);
  assert.ok(invalidOut.issues.length >= 2, '应报告 estimated_hours 缺失与 action 枚举非法');

  // 合法实施契约（passed: true）
  const validImpl = validateImplementationOutput(
    `### 实施\n\`\`\`json\n{"public_note":"功能已完成","tests":[{"name":"单测","passed":true}]}\n\`\`\``
  );
  assert.strictEqual(validImpl.ok, true);
  // 失败测试（passed: false）-> 严格失败
  const failImpl = validateImplementationOutput(
    `### 实施\n\`\`\`json\n{"public_note":"功能已完成","tests":[{"name":"单测","passed":false}]}\n\`\`\``
  );
  assert.strictEqual(failImpl.ok, false);

  // 搭建本地 Mock 平台服务，验证端到端：预检索写入 auto/<id>.md + 1 轮格式修正 + Token 上报 + 预算熔断
  const receivedRuns = [];
  let submittedAnalysis = null;
  let claimCalls = 0;
  let releaseCalls = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
    });
    req.on('end', () => {
      const jsonBody = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url.endsWith('/claim_analysis')) {
        claimCalls += 1;
        res.end(JSON.stringify({ ok: true }));
      } else if (req.url.endsWith('/submit_analysis')) {
        submittedAnalysis = jsonBody;
        res.end(JSON.stringify({ ok: true }));
      } else if (req.url.endsWith('/estimate')) {
        res.end(JSON.stringify({ ok: true }));
      } else if (req.url.endsWith('/release')) {
        releaseCalls += 1;
        res.end(JSON.stringify({ ok: true }));
      } else if (req.url.endsWith('/runs')) {
        receivedRuns.push(jsonBody);
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // 创建一个 Mock Agent CLI：首次分析输出合格 Markdown 但 JSON 缺 estimated_hours 且 action 拼错；格式修正轮输出合法 JSON + Token 用量
  const mockCliPath = path.join(tmpHome, 'mock-agent.js');
  const mockCliCounter = path.join(tmpHome, 'mock-calls.txt');
  fs.writeFileSync(
    mockCliPath,
    `#!/usr/bin/env node
const fs = require('fs');
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  const count = fs.existsSync(${JSON.stringify(mockCliCounter)})
    ? Number(fs.readFileSync(${JSON.stringify(mockCliCounter)}, 'utf8')) + 1
    : 1;
  fs.writeFileSync(${JSON.stringify(mockCliCounter)}, String(count));
  if (stdin.includes('zodError.issues')) {
    console.log('{"input_tokens": 320, "output_tokens": 110}');
    console.log('\`\`\`json\\n{"estimated_hours": 2.5, "proposed_changes": [{"file": "src/billing/invoice_service.js", "action": "modify", "summary": "在金额计算中扣除订单折扣并补充单元测试", "risk": "low"}], "note": "修复折扣计算"}\\n\`\`\`');
  } else {
    const longMd = '### 背景与问题定位\\n' + '详细定位了发票金额计算 calculateInvoiceTotal 未扣除折扣导致展示偏差，同时核对了 InvoiceModal 与 tax_helper 相关逻辑。'.repeat(6);
    console.log('{"input_tokens": 900, "output_tokens": 450}');
    console.log(longMd + '\\n\\n\`\`\`json\\n{"proposed_changes": [{"file": "src/billing/invoice_service.js", "action": "update", "summary": "bad"}]}\\n\`\`\`');
  }
});
`,
    { mode: 0o755 }
  );

  const loader = require('../src/config/loader');
  loader.addProfile({
    name: 'delta',
    domain: `http://127.0.0.1:${port}`,
    token: 'wpat_delta_test',
    project_uuid: 'delta1111',
    workspace: tmpRepo,
    setDefault: true
  });
  const raw = loader.loadRaw();
  raw.daily_max_tokens = 0;
  raw.profiles.delta.auto_analysis = {
    enabled: true,
    command: `${process.execPath} ${mockCliPath}`,
    workspace: tmpRepo,
    model: 'claude-sonnet-4-5',
    timeout_minutes: 5
  };
  loader.saveRaw(raw);

  const cfg = loader.loadConfig({ profile: 'delta' });
  const { WepivotApi } = require('../src/api');
  const { analyzeDemand } = require('../src/auto');
  const { getRuntimePaths } = require('../src/daemon/scheduler');
  const api = new WepivotApi(cfg);
  const state = { cursor: 0, queue: {} };
  const cardFile = path.join(tmpHome, 'card-701.md');
  fs.writeFileSync(cardFile, '# 需求 701\n优化 calculateInvoiceTotal 发票金额计算\n');

  const logs = [];
  const res = await analyzeDemand(
    api,
    cfg,
    state,
    {
      id: 701,
      code: 'FEAT-0701',
      project_uuid: 'delta1111',
      title: '优化 calculateInvoiceTotal 发票金额计算',
      content: '请修复 InvoiceModal 与 invoice_service 的折扣逻辑'
    },
    { cardFile, log: (m) => logs.push(m) }
  );

  assert.strictEqual(res.ok, true, `预期经 1 轮格式修正后提交成功，实际：${JSON.stringify(res)}`);
  assert.strictEqual(res.format_repaired, true, '应标记经 1 轮轻量格式修正');
  assert.strictEqual(claimCalls, 1, '只应认领 1 次，不重复释放重跑');
  assert.strictEqual(releaseCalls, 0, '不应释放认领');
  assert.strictEqual(submittedAnalysis.estimated_hours, 2.5);
  assert.strictEqual(submittedAnalysis.proposed_changes[0].target, 'src/billing/invoice_service.js');
  assert.strictEqual(res.input_tokens, 1220, '应累加主调用(900)+修正轮(320)=1220 input_tokens');
  assert.strictEqual(res.output_tokens, 560, '应累加主调用(450)+修正轮(110)=560 output_tokens');

  // 检查 auto/<id>.md 已落盘并包含 <suggested_context>
  const autoMd = path.join(getRuntimePaths('delta').autoDir, '701.md');
  assert.strictEqual(fs.existsSync(autoMd), true, '应生成 ~/.wepivot/runtime/<profile>/auto/701.md');
  const autoMdContent = fs.readFileSync(autoMd, 'utf8');
  assert.ok(autoMdContent.includes('<suggested_context>'), 'auto/701.md 应包含 <suggested_context>');
  assert.ok(autoMdContent.includes('invoice_service.js'), 'auto/701.md 应包含召回的本地文件');

  // 检查 POST /runs 上报了 input_tokens & output_tokens
  const finalRun = receivedRuns.find((r) => r.status === 'succeeded');
  assert.ok(finalRun, '应上报 succeeded run');
  assert.strictEqual(finalRun.input_tokens, 1220);
  assert.strictEqual(finalRun.output_tokens, 560);
  console.log('✓ Task 2: Zod 契约校验 + 1 轮格式修正微循环 + Token 上报通过');

  // === Task 3: FinOps Token 统计、估算回退与预算熔断 ===
  const tracker = require('../src/finops/tracker');
  const est = tracker.extractTokenUsage('plain output without usage metrics', 'prompt text');
  assert.strictEqual(est.estimated, true, '无显式 Token 输出时应按 chars/3.5 估算并标记 estimated: true');
  assert.strictEqual(est.input_tokens, Math.ceil('prompt text'.length / 3.5));

  const todayUsage = tracker.getTodayUsage('delta');
  assert.strictEqual(todayUsage.total_tokens, 1780, 'usage.json 今日总 Token 应为 1780');
  assert.strictEqual(todayUsage.runs, 2, 'usage.json 今日应记录 2 次 CLI 调用（主分析+修正轮）');
  assert.ok(fs.existsSync(getRuntimePaths('delta').usageFile), '应生成 usage.json');

  // 将 daily_max_tokens 设为 100，验证下一条新需求被熔断跳过（不调用 claim_analysis）
  const rawBudget = loader.loadRaw();
  rawBudget.daily_max_tokens = 100;
  loader.saveRaw(rawBudget);
  const cfgBudget = loader.loadConfig({ profile: 'delta' });
  const budgetCheck = tracker.checkBudget('delta', cfgBudget);
  assert.strictEqual(budgetCheck.allowed, false);
  assert.strictEqual(budgetCheck.code, 'BUDGET_EXCEEDED');

  const blocked = await analyzeDemand(
    api,
    cfgBudget,
    state,
    { id: 702, code: 'FEAT-0702', project_uuid: 'delta1111', title: '超预算测试需求' },
    { cardFile, log: (m) => logs.push(m) }
  );
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.failure_category, 'BUDGET_EXCEEDED');
  assert.strictEqual(claimCalls, 1, '触发预算熔断后绝不应调用 claim_analysis');

  // 验证 CLI `wepivot status` 与 `wepivot status --all` 输出预算熔断状态与 Token 统计
  const statusAllOut = execFileSync(process.execPath, [path.resolve(__dirname, '../bin/wepivot.js'), 'status', '--all'], {
    env: { ...process.env, WEPIVOT_HOME: tmpHome },
    encoding: 'utf8'
  });
  assert.ok(statusAllOut.includes('今日 Token'), 'status --all 应含 今日 Token 列');
  assert.ok(statusAllOut.includes('今日耗时'), 'status --all 应含 今日耗时 列');
  assert.ok(statusAllOut.includes('已触发每日预算熔断'), 'status --all 应显示 已触发每日预算熔断');

  const statusSingleOut = execFileSync(process.execPath, [path.resolve(__dirname, '../bin/wepivot.js'), 'status'], {
    env: { ...process.env, WEPIVOT_HOME: tmpHome },
    encoding: 'utf8'
  });
  assert.ok(statusSingleOut.includes('已触发每日预算熔断'), 'status 单连接应显示 已触发每日预算熔断');
  console.log('✓ Task 3: FinOps Token 记账、每日预算熔断与 status 表格展示通过');

  server.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpRepo, { recursive: true, force: true });
  console.log('\nALL DELTA_PLAN CHECKPOINTS PASSED!');
}

main().catch((err) => {
  console.error('DELTA_PLAN VERIFICATION FAILED:', err);
  process.exit(1);
});
