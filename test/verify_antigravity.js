// 验证 Antigravity CLI（agy）原生直连分析与实施全链路：
// 1. agent_identity 识别 agy / antigravity / 旧版 sh -c 'agy ...' 及 agy usage 剩余配额解析
// 2. buildSafeSpawnSpec 无 Shell 直连 spawn('agy', [... '-p', prompt])、模型覆盖、超大 Prompt 自动降级与 --add-dir
// 3. parseAgyStructuredOutput 与 formatLiveLogLine 兼容 json 与 stream-json 输出及精确 Token 提取
// 4. implementDemand 端到端模拟 Antigravity 实施：认领上报 agent=antigravity、worktree 真改代码、解包 stream-json 并回传完成
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-agy-home-'));
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-agy-repo-'));
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-agy-bin-'));
  process.env.WEPIVOT_HOME = tmpHome;

  const { detectAgent, parseQuotaUsage } = require('../src/runner/agent_identity');
  const {
    buildSafeSpawnSpec,
    parseAgyStructuredOutput,
    formatLiveLogLine
  } = require('../src/runner/executor');

  // === 1. 身份识别与额度解析 ===
  const a1 = detectAgent('agy --mode accept-edits --dangerously-skip-permissions --output-format stream-json');
  assert.strictEqual(a1.key, 'antigravity');
  assert.strictEqual(a1.label, 'Antigravity');
  assert.strictEqual(a1.bin, 'agy');

  const a2 = detectAgent("sh -c 'agy --mode accept-edits --dangerously-skip-permissions -p \"$(cat)\"'");
  assert.strictEqual(a2.key, 'antigravity');
  assert.strictEqual(a2.bin, 'agy');

  const a3 = detectAgent('/Users/dev/.local/bin/agy --mode plan');
  assert.strictEqual(a3.key, 'antigravity');

  const q = parseQuotaUsage('Gemini Models\tWeekly Limit Remaining\t30%\t2026-12-14T14:53:07Z');
  assert.strictEqual(q.quota_used, 70);
  assert.strictEqual(q.quota_total, 100);
  assert.strictEqual(q.quota_unit, 'percent');
  assert.strictEqual(q.usage_source, 'cli-output');
  console.log('✓ Antigravity 身份识别与配额解析通过');

  // === 2. 无 Shell 直连 buildSafeSpawnSpec ===
  const spec1 = buildSafeSpawnSpec(
    'agy --mode accept-edits --dangerously-skip-permissions --output-format stream-json',
    {
      promptText: '实现 $(whoami) `id` 需求',
      overrideModel: 'gemini-4-neon-high',
      extraDirs: [tmpHome]
    }
  );
  assert.strictEqual(spec1.bin, 'agy');
  assert.strictEqual(spec1.isAgy, true);
  assert.strictEqual(spec1.useStdin, false);
  assert.strictEqual(spec1.model, 'gemini-4-neon-high');
  assert.ok(spec1.args.includes('--model') && spec1.args.includes('gemini-4-neon-high'));
  assert.ok(spec1.args.includes('--add-dir') && spec1.args.includes(path.resolve(tmpHome)));
  const pIdx = spec1.args.indexOf('-p');
  assert.ok(pIdx >= 0 && spec1.args[pIdx + 1] === '实现 $(whoami) `id` 需求');

  // 兼容旧版 sh -c 写法自动解包为直连 agy
  const specLegacy = buildSafeSpawnSpec(
    `sh -c 'agy --mode accept-edits --dangerously-skip-permissions -p "$(cat)"'`,
    { promptText: 'hello agy', overrideModel: 'claude-sonnet-5-5-high' }
  );
  assert.strictEqual(specLegacy.bin, 'agy');
  assert.strictEqual(specLegacy.isAgy, true);
  assert.strictEqual(specLegacy.useStdin, false);
  assert.ok(specLegacy.args.includes('--model') && specLegacy.args.includes('claude-sonnet-5-5-high'));
  assert.strictEqual(specLegacy.args[specLegacy.args.indexOf('-p') + 1], 'hello agy');

  // 超大 Prompt（>180KB）自动降级为 --add-dir + 提示词文件路径指引
  const bigFile = path.join(tmpHome, 'big-prompt.md');
  const bigPrompt = 'A'.repeat(190 * 1024);
  fs.writeFileSync(bigFile, bigPrompt, 'utf8');
  const specBig = buildSafeSpawnSpec('antigravity --mode plan', { promptFile: bigFile, promptText: bigPrompt });
  assert.strictEqual(specBig.bin, 'agy');
  assert.ok(specBig.args.includes('--add-dir'));
  assert.ok(specBig.args[specBig.args.indexOf('-p') + 1].includes(bigFile));
  console.log('✓ Antigravity buildSafeSpawnSpec（直连 / 兼容旧配置 / 超大提示词降级）通过');

  // === 3. JSON 与 stream-json 输出解包与实时日志格式化 ===
  const jsonOut = JSON.stringify({
    conversation_id: 'conv-json-1',
    status: 'SUCCESS',
    response: '### 实施内容\n已修复\n```json\n{"public_note":"ok"}\n```',
    usage: { input_tokens: 1200, output_tokens: 340, total_tokens: 1540 }
  });
  const pJson = parseAgyStructuredOutput(jsonOut);
  assert.strictEqual(pJson.matched, true);
  assert.ok(pJson.responseText.includes('### 实施内容'));
  assert.strictEqual(pJson.usage.input_tokens, 1200);
  assert.strictEqual(pJson.usage.output_tokens, 340);
  assert.strictEqual(pJson.usage.estimated, false);

  const streamLines = [
    JSON.stringify({ event: 'init', conversation_id: 'conv-s-1', init: { permission_mode: 'accept-edits' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '### 实施内容\n' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '完成', duration_seconds: 2.3, usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000 } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'conv-s-1', status: 'SUCCESS', response: '### 实施内容\n完成', duration_seconds: 2.4, usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000 } } })
  ].join('\n');
  const pStream = parseAgyStructuredOutput(streamLines);
  assert.strictEqual(pStream.matched, true);
  assert.strictEqual(pStream.responseText, '### 实施内容\n完成');
  assert.strictEqual(pStream.usage.total_tokens, 1000);
  assert.ok(formatLiveLogLine(streamLines.split('\n')[0], true).includes('[agy] 会话初始化完成'));
  assert.ok(formatLiveLogLine(streamLines.split('\n')[3], true).includes('[agy] 执行结束：SUCCESS'));
  console.log('✓ Antigravity json / stream-json 解包与实时日志格式化通过');

  // === 4. 端到端 mock agy 实施（implementDemand） ===
  execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
  fs.writeFileSync(path.join(tmpRepo, 'feature.txt'), 'before\n');
  execFileSync('git', ['add', 'feature.txt'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

  // 在 tmpBin 中创建伪装 agy 可执行文件：验证接收 --mode accept-edits、--dangerously-skip-permissions、-p <prompt>，真实改代码并输出 stream-json
  const fakeAgy = path.join(tmpBin, 'agy');
  fs.writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.5.29');
  process.exit(0);
}
const pIdx = args.indexOf('-p');
if (pIdx < 0 || !args[pIdx + 1]) {
  console.error('missing -p prompt');
  process.exit(2);
}
fs.writeFileSync(path.join(process.cwd(), 'feature.txt'), 'after-antigravity\\n', 'utf8');
const md = [
  '### 实施内容',
  '通过 Antigravity CLI 在独立 worktree 中完成了 feature.txt 的代码更新并完成验证。',
  '### 改动文件',
  '- feature.txt',
  '### 测试与验证',
  '- 检查通过',
  '### 风险与后续',
  '- 无',
  '\`\`\`json',
  JSON.stringify({
    implementation_summary: '通过 Antigravity CLI 在独立 worktree 中完成了 feature.txt 的代码更新与本地验证，所有断言均已通过。',
    public_note: '功能开发与自测已完成，可进入验证。',
    actual_hours: 0.5,
    files_changed: ['feature.txt'],
    tests: [{ name: '基础校验', command: 'node -e "process.exit(0)"', passed: true, status: 'pass', detail: 'ok' }]
  }),
  '\`\`\`'
].join('\\n');
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-e2e-1', init: { permission_mode: 'accept-edits' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-e2e-1', status: 'SUCCESS', response: md, duration_seconds: 1.2, usage: { input_tokens: 4500, output_tokens: 650, total_tokens: 5150 } } }));
`,
    { mode: 0o755 }
  );

  const prevPath = process.env.PATH || '';
  process.env.PATH = `${tmpBin}:${prevPath}`;

  const reportedRuns = [];
  let claimedPayload = null;
  let completedPayload = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c.toString('utf8')));
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url.includes('/claim_implementation')) claimedPayload = json;
      if (req.url.includes('/complete_implementation')) completedPayload = json;
      if (req.url.endsWith('/runs')) reportedRuns.push(json);
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const { WepivotApi } = require('../src/api');
    const { implementDemand } = require('../src/runner/implementer');
    const cardFile = path.join(tmpHome, 'card-701.md');
    fs.writeFileSync(cardFile, '# 701 测试 Antigravity 实施\n');

    const cfg = {
      name: 'agy-e2e',
      domain: `http://127.0.0.1:${port}`,
      token: 'wpat_test_agy_token',
      project_uuid: 'proj-agy-01',
      workspace: tmpRepo,
      auto_implementation: {
        enabled: true,
        command: 'agy --mode accept-edits --dangerously-skip-permissions --output-format stream-json',
        workspace: tmpRepo,
        model: 'gemini-4-neon-high',
        base_branch: 'main',
        use_worktree: true,
        auto_push: false,
        verify_commands: ['node -e "process.exit(0)"']
      }
    };
    const api = new WepivotApi(cfg);
    const state = { queue: {} };
    const demand = {
      id: 701,
      code: 'FEAT-0701',
      title: '验证 Antigravity 直接实施',
      content: '更新 feature.txt',
      project_uuid: 'proj-agy-01',
      ai_stage: 'approved',
      ai_analysis_markdown: '### 方案\n' + '详细分析方案内容，说明修改 feature.txt 并执行验证。'.repeat(15),
      ai_proposed_changes: [{ target: 'feature.txt', action: 'modify', summary: '更新 feature.txt 内容', risk: 'low' }]
    };

    const res = await implementDemand(api, cfg, state, demand, { cardFile, force: true });
    assert.strictEqual(res.ok, true, `期望实施成功，实际：${JSON.stringify(res)}`);
    assert.strictEqual(claimedPayload && claimedPayload.agent, 'antigravity');
    assert.ok(completedPayload, '应调用 complete_implementation');
    assert.ok(reportedRuns.some((r) => r.status === 'succeeded' && r.agent === 'antigravity' && r.input_tokens === 4500 && r.output_tokens === 650));
    console.log('✓ Antigravity 端到端自动实施（认领 → worktree 改代码 → stream-json 解包 → Token/执行器上报）通过');
  } finally {
    process.env.PATH = prevPath;
    server.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('✗ verify_antigravity 失败:', err);
  process.exit(1);
});
