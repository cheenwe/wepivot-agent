// 端到端验证 P1-P3 工程加固与高级能力（wepivot-agent 侧）：
// 1. 出站脱敏层（Redactor）与敏感路径/明文密钥确定性策略门禁（Policy Engine）
// 2. Worktree 二轮完善保留一轮未合并分支提交 + 依赖软链 + 脱敏 Diff 采集 + 孤儿清理
// 3. 模型自动降级链（fallback_models 在 429/失败时自动切模型成功）
// 4. 实时日志流上报（pushRunLogs）+ 租约续期（renewLease）+ 精准进程组取消（cancelRunProcess）
// 5. 项目经验库（lessons.md 捕获与注入）+ Golden Eval 离线回归评测（wepivot eval）
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-p1p3-home-'));
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-p1p3-repo-'));
  process.env.WEPIVOT_HOME = tmpHome;

  // === 1. 出站脱敏层 ===
  const { redactSecrets, detectSecrets } = require('../src/security/redactor');
  const rawLeak = 'Authorization: Bearer supersecrettoken12345 wpat_abcdef1234567890 sk-ant-api03-1234567890abcdef mysql2://root:MyPass123@127.0.0.1/db';
  const redacted = redactSecrets(rawLeak);
  assert.strictEqual(redacted.includes('supersecrettoken12345'), false, 'Bearer token 应脱敏');
  assert.strictEqual(redacted.includes('wpat_abcdef1234567890'), false, 'WePivot token 应脱敏');
  assert.strictEqual(redacted.includes('sk-ant-api03'), false, 'Anthropic key 应脱敏');
  assert.strictEqual(redacted.includes('MyPass123'), false, 'DB 密码应脱敏');
  assert.ok(detectSecrets(rawLeak).length >= 3, '应检测到多种明文密钥');
  console.log('✓ P0/P1 安全脱敏网关（Redactor）通过');

  // === 2. Worktree 二轮保留提交 + 依赖软链 + Policy Gate + 脱敏 Diff ===
  execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });
  fs.writeFileSync(path.join(tmpRepo, 'app.js'), 'console.log("v0");\n');
  fs.mkdirSync(path.join(tmpRepo, 'node_modules', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'node_modules', 'demo', 'index.js'), 'module.exports = 42;\n');
  fs.writeFileSync(path.join(tmpRepo, '.gitignore'), 'node_modules/\n');
  execFileSync('git', ['add', 'app.js', '.gitignore'], { cwd: tmpRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

  const { createWorktreeSandbox, pruneOrphanWorktrees } = require('../src/runner/worktree');
  const { evaluatePolicyGate } = require('../src/runner/policy_gate');

  // 第 1 轮实施：创建 feat/wepivot-501 并提交，但暂不合并到 main
  const sb1 = createWorktreeSandbox({ profile: 'p1p3', demandId: 501, workspace: tmpRepo, baseBranch: 'main' });
  assert.strictEqual(fs.existsSync(path.join(sb1.sandboxDir, 'node_modules', 'demo', 'index.js')), true, '应自动软链 node_modules');
  fs.writeFileSync(path.join(sb1.sandboxDir, 'round1.txt'), 'round-1 feature\n');

  // 测试 Policy Gate：写入受保护 .env 与明文 key 必须被确定性阻断
  fs.writeFileSync(path.join(sb1.sandboxDir, '.env.production'), 'API_KEY=sk-ant-1234567890abcdef123456\n');
  const blockedPolicy = evaluatePolicyGate({ entries: sb1.entries });
  assert.strictEqual(blockedPolicy.ok, false, '修改 .env 与写入密钥必须触发 POLICY_VIOLATION');
  assert.ok(blockedPolicy.violations.some((v) => v.includes('.env')), '应报告受保护路径违规');
  assert.ok(blockedPolicy.violations.some((v) => v.includes('明文密钥')), '应报告密钥扫描违规');
  fs.unlinkSync(path.join(sb1.sandboxDir, '.env.production'));

  const okPolicy = evaluatePolicyGate({ entries: sb1.entries });
  assert.strictEqual(okPolicy.ok, true, '移除违规文件后策略门禁应通过');
  const c1 = sb1.commitAndPush({ message: 'feat(#501): round 1', autoPush: false });
  assert.strictEqual(c1.committed, true);
  const diff1 = sb1.collectDiff();
  assert.ok(diff1.diff_stat.includes('round1.txt'), '应采集到 diff_stat');
  assert.ok(diff1.diff_patch.includes('+round-1 feature'), '应采集到 unified diff_patch');
  sb1.cleanup();

  // 第 2 轮完善：再次为 #501 建 worktree，必须保留第 1 轮提交（round1.txt 依然存在！）
  const sb2 = createWorktreeSandbox({ profile: 'p1p3', demandId: 501, workspace: tmpRepo, baseBranch: 'main' });
  assert.strictEqual(fs.existsSync(path.join(sb2.sandboxDir, 'round1.txt')), true, '二轮完善绝不能重置抹掉一轮未合并提交');
  fs.writeFileSync(path.join(sb2.sandboxDir, 'round2.txt'), 'round-2 fix\n');
  sb2.commitAndPush({ message: 'fix(#501): round 2', autoPush: false });
  sb2.cleanup();

  // 测试孤儿 worktree 清理
  const { getRuntimePaths } = require('../src/daemon/scheduler');
  const orphanDir = path.join(getRuntimePaths('p1p3').worktreesDir, 'demand-9999');
  fs.mkdirSync(orphanDir, { recursive: true });
  const pruned = pruneOrphanWorktrees('p1p3', tmpRepo, { maxAgeMs: 0 });
  assert.strictEqual(pruned, 1, '应清理过期孤儿 worktree');
  console.log('✓ P1/P2 Worktree 二轮保留提交 + 依赖软链 + Policy Gate + Diff 采集 + 孤儿清理通过');

  // === 3. 模型自动降级链 + 实时日志上报 + 租约续期 + 经验库注入 ===
  const loader = require('../src/config/loader');
  const logsReceived = [];
  let leaseRenewed = 0;
  let submitted = null;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c.toString('utf8')));
    req.on('end', () => {
      const json = body ? JSON.parse(body) : {};
      res.setHeader('Content-Type', 'application/json');
      if (req.url.includes('/logs')) {
        logsReceived.push(json);
      } else if (req.url.includes('/renew_lease')) {
        leaseRenewed += 1;
      } else if (req.url.includes('/submit_analysis')) {
        submitted = json;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // Mock CLI：传 --model primary-429 时报 429 rate limit 退出 1；降级到 fallback-ok 时流式打印日志并输出合法分析
  const fallbackCli = path.join(tmpHome, 'fallback-cli.js');
  fs.writeFileSync(
    fallbackCli,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : '';
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  if (model === 'primary-429') {
    console.error('HTTP 429 rate limit exceeded for primary-429');
    process.exit(1);
  }
  console.log('Reading codebase with secret wpat_1234567890abcdef1234 ...');
  const hasLessons = stdin.includes('<project_lessons>');
  const md = '### 背景与问题定位\\n' + ('基于项目经验与源码完成了完整分析（lessons=' + hasLessons + '）。').repeat(8);
  console.log(md + '\\n\\n\`\`\`json\\n{"estimated_hours": 1.5, "proposed_changes": [{"file": "app.js", "action": "modify", "summary": "更新启动输出逻辑并补充验证"}], "note": "降级模型成功完成"}\\n\`\`\`');
});
`,
    { mode: 0o755 }
  );

  loader.addProfile({
    name: 'p1p3',
    domain: `http://127.0.0.1:${port}`,
    token: 'wpat_p1p3_token_test',
    project_uuid: 'p1p3uuid',
    workspace: tmpRepo,
    setDefault: true
  });
  const raw = loader.loadRaw();
  raw.profiles.p1p3.auto_analysis = {
    enabled: true,
    command: `${process.execPath} ${fallbackCli} --model primary-429`,
    workspace: tmpRepo,
    model: 'primary-429',
    fallback_models: ['fallback-ok'],
    timeout_minutes: 5
  };
  loader.saveRaw(raw);

  const { recordProjectLesson, loadProjectLessons } = require('../src/runner/lessons');
  recordProjectLesson('p1p3', { category: 'manual', text: '禁止直接修改数据库迁移文件，须先经过评审' });
  assert.ok(loadProjectLessons('p1p3', tmpRepo).length >= 1);

  const cfg = loader.loadConfig({ profile: 'p1p3' });
  const { WepivotApi } = require('../src/api');
  const { analyzeDemand } = require('../src/auto');
  const api = new WepivotApi(cfg);
  const state = { cursor: 0, queue: {} };
  const cardFile = path.join(tmpHome, 'card-502.md');
  fs.writeFileSync(cardFile, '# 需求 502\n测试自动降级链与实时日志脱敏\n');

  const res = await analyzeDemand(
    api,
    cfg,
    state,
    { id: 502, code: 'FEAT-0502', project_uuid: 'p1p3uuid', title: '降级与日志流测试', content: '测试 429 自动降级' },
    { cardFile }
  );
  assert.strictEqual(res.ok, true, `预期自动降级到 fallback-ok 成功，实际：${JSON.stringify(res)}`);
  assert.ok(submitted && submitted.analysis_markdown.includes('lessons=true'), 'Prompt 应注入 <project_lessons>');
  assert.ok(logsReceived.length >= 1, '应通过 pushRunLogs 上报实时脱敏日志');
  const allLogText = logsReceived.flatMap((x) => x.lines || []).join('\n');
  assert.strictEqual(allLogText.includes('wpat_1234567890abcdef1234'), false, '实时日志流中的 Token 必须已脱敏');
  console.log('✓ P1 模型自动降级链 + 实时脱敏日志流 + 项目经验注入通过');

  // === 4. cancelRunProcess 精准终止运行中进程 ===
  const { executeAgentCli, cancelRunProcess } = require('../src/runner/executor');
  const sleepCli = path.join(tmpHome, 'sleep-cli.js');
  fs.writeFileSync(sleepCli, '#!/usr/bin/env node\nsetInterval(() => console.log("working..."), 200);\n', { mode: 0o755 });
  const cancelRunId = 'run_cancel_test_01';
  const runningPromise = executeAgentCli(cfg, {
    command: `${process.execPath} ${sleepCli}`,
    promptText: 'long running task',
    demandId: 503,
    workspace: tmpRepo,
    runId: cancelRunId,
    onHeartbeat: () => {
      leaseRenewed += 1;
    },
    heartbeatIntervalMs: 120
  });
  await new Promise((r) => setTimeout(r, 320));
  const cancelledFlag = cancelRunProcess(cancelRunId);
  assert.strictEqual(cancelledFlag, true, 'cancelRunProcess 应找到并终止指定 run_id 进程');
  const cancelRes = await runningPromise;
  assert.strictEqual(cancelRes.cancelled, true, '执行结果应标记 cancelled=true');
  assert.ok(leaseRenewed >= 1, '长任务期间应触发租约续期心跳');
  console.log('✓ P1 一键 Cancel Run 进程组精准终止 + 长任务租约续期心跳通过');

  // === 5. P3 Golden Eval 离线评测引擎 ===
  const evalFile = path.join(tmpHome, 'golden-cases.json');
  fs.writeFileSync(
    evalFile,
    JSON.stringify({
      cases: [
        {
          id: 1,
          title: '优化 app.js 启动日志',
          content: '完善 app.js 启动信息',
          expected_files: ['app.js'],
          mock_output: {
            'model-a':
              '### 背景与问题定位\n' +
              '分析 app.js 启动逻辑，明确改造点与测试范围。'.repeat(10) +
              '\n```json\n{"estimated_hours": 2, "proposed_changes": [{"file": "app.js", "action": "modify", "summary": "补充启动日志与结构化输出"}]}\n```',
            'model-b': '太短且缺少合法 JSON'
          }
        }
      ]
    })
  );
  const evalOut = execFileSync(
    process.execPath,
    [path.resolve(__dirname, '../bin/wepivot.js'), 'eval', '--dataset', evalFile, '--models', 'model-a,model-b', '--json'],
    { env: { ...process.env, WEPIVOT_HOME: tmpHome }, encoding: 'utf8' }
  );
  const evalJson = JSON.parse(evalOut);
  assert.strictEqual(evalJson.models.length, 2);
  assert.strictEqual(evalJson.models[0].first_pass_rate, 100);
  assert.strictEqual(evalJson.models[0].avg_file_recall_pct, 100);
  assert.strictEqual(evalJson.models[1].first_pass_rate, 0);
  console.log('✓ P3 Golden Eval 离线多模型回归评测（wepivot eval）通过');

  server.close();
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpRepo, { recursive: true, force: true });
  console.log('\nALL P1-P3 VERIFICATION CHECKPOINTS PASSED!');
}

main().catch((err) => {
  console.error('P1-P3 VERIFICATION FAILED:', err);
  process.exit(1);
});
