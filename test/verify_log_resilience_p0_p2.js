'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { classifyFailure, stripTraePromptEcho, clearQuotaPause } = require('../src/runner/executor');
const { shouldFallbackToNextModel } = require('../src/runner/model_router');
const { describeImagesWithVisionCli } = require('../src/runner/vision');
const { pruneOrphanWorktrees } = require('../src/runner/worktree');
const { getRuntimePaths } = require('../src/daemon/scheduler');

async function main() {
  // 1. Trae 权益拦截 & agy OAuth 超时均识别为 AUTH_ERROR
  const traeErr = `Reading prompt from stdin...
TRAE CLI v0.226.0
--------
user
你是需求分析 Agent，示例：
\`\`\`json
{"estimated_hours": 3}
\`\`\`
--------
2026-12-29T04:50:21.952952Z ERROR Trae chat error: 会员可使用 CLI 功能，请升级权益 (<redacted-url>) code=1005
ERROR: 会员可使用 CLI 功能，请升级权益 (https://www.trae.cn/pricing?utm_source=traecli&utm_content=login_blocked)`;

  const stripped = stripTraePromptEcho(traeErr);
  assert.ok(!stripped.includes('estimated_hours'), 'stripTraePromptEcho 应剔除回显 Prompt 中的示例 JSON');
  assert.ok(stripped.includes('code=1005'), 'stripTraePromptEcho 应保留真实错误信息');
  assert.strictEqual(classifyFailure({ code: 1, output: stripped }), 'AUTH_ERROR');

  const agyAuthErr = 'Authentication required. Please visit the URL to log in:\nError: authentication timed out.\nerror: authentication failed or timed out';
  assert.strictEqual(classifyFailure({ code: 1, output: agyAuthErr }), 'AUTH_ERROR');

  // 2. Trae 正常输出保留 assistant 正文
  const traeOk = `TRAE CLI v0.226.0
--------
user
prompt text with fake json {"a":1}
--------
assistant
### 分析结论
这是真实分析结果`;
  assert.strictEqual(stripTraePromptEcho(traeOk), '### 分析结论\n这是真实分析结果');

  // 3. AUTH_ERROR 允许触发跨 CLI 降级
  assert.strictEqual(shouldFallbackToNextModel({ code: 1, failureCategory: 'AUTH_ERROR', output: stripped }), true);

  // 4. 视觉解析 sha256 持久化缓存：第一次调用 CLI，第二次直接命中缓存跳过
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-vision-test-'));
  const profile = `vision-cache-test-${Date.now()}`;
  const runtimeDir = path.dirname(getRuntimePaths(profile).attachmentsDir);
  try {
    const imgPath = path.join(tmpDir, 'shot.png');
    fs.writeFileSync(imgPath, Buffer.from('fake-png-bytes-' + Date.now()));
    const cfg = { name: profile };
    let visionCalls = 0;
    const mockRunner = async (cmd) => {
      visionCalls += 1;
      if (cmd === 'mock-agy-unauth') {
        return { code: 1, timedOut: false, output: agyAuthErr };
      }
      return { code: 0, timedOut: false, output: '这是一个登录页面截图，包含用户名和密码输入框以及红色报错提示。' };
    };

    const imgs1 = [{ file: imgPath, workspaceFile: imgPath, workspaceRelPath: 'shot.png', isImage: true }];
    const ok1 = await describeImagesWithVisionCli(cfg, imgs1, {
      workspaceDir: tmpDir,
      demandId: 999,
      runVisionCli: mockRunner,
      availableCommands: ['mock-agy-unauth', 'mock-claude-ok']
    });
    assert.strictEqual(ok1, true);
    assert.strictEqual(visionCalls, 2, '主视觉 CLI 鉴权失败后应自动降级到第二个视觉 CLI');
    assert.ok(imgs1[0].visionDescription.includes('登录页面截图'));

    const imgs2 = [{ file: imgPath, workspaceFile: imgPath, workspaceRelPath: 'shot.png', isImage: true }];
    const ok2 = await describeImagesWithVisionCli(cfg, imgs2, {
      workspaceDir: tmpDir,
      demandId: 999,
      runVisionCli: mockRunner,
      availableCommands: ['mock-claude-ok']
    });
    assert.strictEqual(ok2, true);
    assert.strictEqual(visionCalls, 2, '相同 sha256 截图二次解析应命中缓存，不再调用视觉 CLI');
    assert.ok(imgs2[0].visionDescription.includes('登录页面截图'));
    clearQuotaPause('mock-agy-unauth');

    // 5. pruneOrphanWorktrees 跳过 activeDemandIds 并清理非活跃超龄孤儿目录
    const wtRoot = getRuntimePaths(profile).worktreesDir;
    const activeDir = path.join(wtRoot, 'demand-101');
    const orphanDir = path.join(wtRoot, 'demand-102');
    fs.mkdirSync(activeDir, { recursive: true });
    fs.mkdirSync(orphanDir, { recursive: true });
    const oldTime = (Date.now() - 5 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(activeDir, oldTime, oldTime);
    fs.utimesSync(orphanDir, oldTime, oldTime);

    const pruned = pruneOrphanWorktrees(profile, tmpDir, {
      maxAgeMs: 2 * 60 * 60 * 1000,
      activeDemandIds: ['101']
    });
    assert.strictEqual(pruned, 1, '应仅清理非活跃的孤儿 worktree');
    assert.strictEqual(fs.existsSync(activeDir), true, '活跃 demand-101 不应被误删');
    assert.strictEqual(fs.existsSync(orphanDir), false, '非活跃 demand-102 应被清理');

    console.log('verify_log_resilience_p0_p2: ALL CHECKS PASSED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(runtimeDir)) fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
