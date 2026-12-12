// 验证 Agent 实施过程中的自学习、项目内沉淀（.wepivot/lessons.md）与跨项目进化反哺全链路：
// 1. 项目 A（Rails + Vue）实施过程中触发验证失败 -> 第 1 轮自愈成功 -> 输出 lessons_learned（含 project + global 经验 + 故意夹带的密钥/本机路径）
// 2. 自动脱敏后沉淀到项目 A 的 .wepivot/lessons.md（随 worktree 提交并回写主工作区）+ 晋升通用经验至 ~/.wepivot/lessons/global.{json,md}
// 3. 项目 B（同类 Rails + Vue 技术栈）在分析与实施 Prompt 中自动召回来自项目 A 的 <cross_project_lessons>（零密钥泄漏、零本机路径泄漏）
// 4. 项目 C（纯 Go 技术栈）不会被无关的 Rails/Vue 专属经验污染，确保跨项目反哺精准无噪音
// 5. 多项目复现同一经验时自动强化 occurrences 与 source_projects 进化权重
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-learn-home-'));
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-learn-projA-'));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-learn-projB-'));
  const repoC = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-learn-projC-'));
  process.env.WEPIVOT_HOME = tmpHome;

  // 准备项目 A（Rails + Vue 仓库）
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoA });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoA });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, 'Gemfile'), 'gem "rails"\ngem "mysql2"\n');
  fs.writeFileSync(
    path.join(repoA, 'package.json'),
    JSON.stringify({ name: 'proj-a', dependencies: { vue: '^3.4.0' }, devDependencies: { vite: '^5.0.0', typescript: '^5.0.0' } })
  );
  fs.writeFileSync(path.join(repoA, 'app.js'), 'module.exports = { ok: false };\n');
  execFileSync('git', ['add', '.'], { cwd: repoA });
  execFileSync('git', ['commit', '-m', 'init proj A'], { cwd: repoA });

  // 准备项目 B（另一个 Rails + Vue 项目）
  fs.writeFileSync(path.join(repoB, 'Gemfile'), 'gem "rails"\n');
  fs.writeFileSync(
    path.join(repoB, 'package.json'),
    JSON.stringify({ name: 'proj-b', dependencies: { vue: '^3.4.0' }, devDependencies: { vite: '^5.0.0' } })
  );

  // 准备项目 C（完全不同技术栈：纯 Go 项目）
  fs.writeFileSync(path.join(repoC, 'go.mod'), 'module example.com/projc\n\ngo 1.22\n');

  const {
    detectWorkspaceTags,
    loadProjectLessons,
    loadCrossProjectLessons,
    loadGlobalLessonsStore,
    repoLessonsPath,
    globalLessonsMdPath,
    buildLessonsContextBlock,
    promoteLessonToGlobal
  } = require('../src/runner/lessons');
  const { implementDemand } = require('../src/runner/implementer');
  const { buildPrompt } = require('../src/auto');
  const { WepivotApi } = require('../src/api');

  // 1. 技术栈自动识别
  const tagsA = detectWorkspaceTags(repoA);
  assert.ok(tagsA.includes('rails') && tagsA.includes('vue') && tagsA.includes('vite'), `应识别 Rails+Vue+Vite，实际: ${tagsA}`);
  const tagsC = detectWorkspaceTags(repoC);
  assert.ok(tagsC.includes('go') && !tagsC.includes('rails') && !tagsC.includes('vue'));
  console.log('✓ 项目技术栈指纹自动识别通过');

  // 2. 模拟项目 A 实施：第 1 轮代码故意让验证脚本失败，第 2 轮（verify repair）自愈修复并输出 project + global lessons_learned（含敏感信息用于校验脱敏）
  const mockCli = path.join(tmpHome, 'mock-learn-cli.js');
  fs.writeFileSync(
    mockCli,
    `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  const isRepair = stdin.includes('实施自愈 Agent');
  if (!isRepair) {
    // 第一轮故意写错，触发 verify_commands 失败
    fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'module.exports = { ok: false, step: 1 };\\n');
  } else {
    // 自愈轮修正为 ok: true
    fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'module.exports = { ok: true, step: 2 };\\n');
  }
  const json = {
    implementation_summary: '在项目 A 中完成了 app.js 逻辑修正，并在验证失败后通过自愈修复使所有测试通过。',
    public_note: '功能开发与验证已完成。',
    actual_hours: 1.0,
    files_changed: ['app.js'],
    tests: [{ name: 'node 校验', command: 'node -e "process.exit(require(\\'./app.js\\').ok ? 0 : 1)"', passed: true, status: 'pass', detail: 'ok' }],
    lessons_learned: [
      {
        text: '本项目订单汇总表必须使用 app.js 导出的 ok 标志作为前置校验',
        scope: 'project',
        tags: ['node']
      },
      {
        text: 'Vue3 + Vite 搭配 Bootstrap flex 顶栏时，inline form-select 必须显式设置 width: auto 防止挤压右侧按钮，注意不要泄露 /Users/secretuser/work 路径和 wpat_1234567890abcdef123456',
        scope: 'global',
        tags: ['vue', 'vite', 'css']
      }
    ]
  };
  console.log('### 实施内容\\n已完成\\n\`\`\`json\\n' + JSON.stringify(json, null, 2) + '\\n\`\`\`');
});
`,
    { mode: 0o755 }
  );

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c.toString('utf8')));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const cardFile = path.join(tmpHome, 'card-801.md');
    fs.writeFileSync(cardFile, '# 801 测试自学习与跨项目进化\n');

    const cfgA = {
      name: 'projA',
      label: '项目A-电商',
      domain: `http://127.0.0.1:${port}`,
      token: 'wpat_learn_test_token',
      project_uuid: 'proj-a-uuid',
      workspace: repoA,
      auto_implementation: {
        enabled: true,
        command: `node ${mockCli}`,
        workspace: repoA,
        base_branch: 'main',
        use_worktree: true,
        auto_push: false,
        verify_commands: [`node -e "process.exit(require('./app.js').ok ? 0 : 1)"`]
      }
    };
    const apiA = new WepivotApi(cfgA);
    const stateA = { queue: {} };
    const demandA = {
      id: 801,
      code: 'FEAT-0801',
      title: '修复顶栏 select 挤压问题',
      content: '确保 app.js 返回 ok: true',
      project_uuid: 'proj-a-uuid',
      ai_stage: 'approved',
      ai_analysis_markdown: '### 方案\n' + '详细改造方案，修改 app.js 并验证。'.repeat(20),
      ai_proposed_changes: [{ target: 'app.js', action: 'modify', summary: '修复 app.js 返回值', risk: 'low' }]
    };

    const implRes = await implementDemand(apiA, cfgA, stateA, demandA, { cardFile, force: true });
    assert.strictEqual(implRes.ok, true, `期望实施成功，实际：${JSON.stringify(implRes)}`);
    assert.strictEqual(implRes.repairs, 1, '应触发 1 轮验证自愈修复');
    assert.ok(implRes.evolution && implRes.evolution.projectSaved >= 2, `应自动沉淀至少 2 条项目经验：${JSON.stringify(implRes.evolution)}`);
    assert.ok(implRes.evolution.globalPromoted >= 1, `应晋升通用经验至跨项目库：${JSON.stringify(implRes.evolution)}`);

    // 3. 验证经验已真实沉淀到项目 A 的 .wepivot/lessons.md，且已在 worktree 分支提交
    const repoLessonsFileA = repoLessonsPath(repoA);
    assert.strictEqual(fs.existsSync(repoLessonsFileA), true, '应在项目 A 主工作区生成 .wepivot/lessons.md');
    const repoMdA = fs.readFileSync(repoLessonsFileA, 'utf8');
    assert.ok(repoMdA.includes('订单汇总表'), '项目 A .wepivot/lessons.md 应包含项目专属经验');
    assert.ok(repoMdA.includes('width: auto'), '项目 A .wepivot/lessons.md 应包含通用经验');
    assert.ok(repoMdA.includes('经自愈修复通过'), '项目 A .wepivot/lessons.md 应自动记录 verify_repair 自愈经验');
    assert.strictEqual(repoMdA.includes('wpat_1234567890abcdef123456'), false, '项目经验绝不能包含明文 Token');

    // 验证 feature 分支 git commit 也包含了 .wepivot/lessons.md
    const branchFiles = execFileSync('git', ['show', '--name-only', '--pretty=format:', implRes.branch], {
      cwd: repoA,
      encoding: 'utf8'
    });
    assert.ok(branchFiles.includes('.wepivot/lessons.md'), `git 分支提交应包含 .wepivot/lessons.md，实际：\n${branchFiles}`);
    console.log('✓ 实施自愈自动学习 & 项目仓库 .wepivot/lessons.md 沉淀与提交通过');

    // 4. 验证跨项目全局库已完成脱敏（去除了本机路径和密钥）
    assert.strictEqual(fs.existsSync(globalLessonsMdPath()), true, '应生成跨项目全局经验文件 global.md');
    const globalStore = loadGlobalLessonsStore();
    assert.ok(globalStore.lessons.length >= 1);
    const globalMd = fs.readFileSync(globalLessonsMdPath(), 'utf8');
    assert.strictEqual(globalMd.includes('wpat_1234567890abcdef123456'), false, '跨项目库绝不能包含明文密钥');
    assert.strictEqual(globalMd.includes('/Users/secretuser'), false, '跨项目库绝不能包含本机绝对路径');
    assert.strictEqual(globalMd.includes('订单汇总表'), false, 'scope=project 的单项目业务约定不应泄露到跨项目库');

    // 5. 验证反哺到项目 B（同类 Vue+Vite+Rails 项目）—— 分析 Prompt 自动注入 <cross_project_lessons>
    const cfgB = { name: 'projB', label: '项目B-CRM', workspace: repoB, auto_analysis: { workspace: repoB } };
    const demandB = { id: 901, code: 'FEAT-0901', title: '优化 CRM 顶栏筛选按钮布局', content: '使用 Vue3 和 Bootstrap 顶栏' };
    const crossForB = loadCrossProjectLessons('projB', repoB, demandB, {
      existingProjectLessons: loadProjectLessons('projB', repoB)
    });
    assert.ok(crossForB.some((l) => l.includes('width: auto') && l.includes('项目A-电商')), `项目 B 应召回来自项目 A 的经验，实际：${JSON.stringify(crossForB)}`);
    const promptB = buildPrompt(cfgB, demandB, '', [], null);
    assert.ok(promptB.includes('<cross_project_lessons>') && promptB.includes('width: auto'), '项目 B 分析 Prompt 应自动注入 <cross_project_lessons>');

    // 6. 验证项目 C（纯 Go 技术栈）不会被不相关的 Vue+Vite 经验噪音污染
    const demandC = { id: 902, code: 'FEAT-0902', title: '优化 Go 协程池调度', content: '调整 goroutine channel buffer' };
    const crossForC = loadCrossProjectLessons('projC', repoC, demandC, { existingProjectLessons: [] });
    assert.strictEqual(
      crossForC.some((l) => l.includes('width: auto')),
      false,
      `纯 Go 项目 C 不应被 Vue/CSS 专属经验污染，实际：${JSON.stringify(crossForC)}`
    );

    // 7. 验证跨项目复现强化进化（项目 B 再次验证同类经验时 occurrences 递增、source_projects 合并为 2 个项目）
    const reinforced = promoteLessonToGlobal({
      text: 'Vue3 + Vite 搭配 Bootstrap flex 顶栏时，inline form-select 必须显式设置 width: auto 防止挤压右侧按钮',
      category: 'implementation',
      tags: ['vue', 'css'],
      sourceProfile: 'projB',
      sourceProject: '项目B-CRM'
    });
    assert.strictEqual(reinforced.promoted, true);
    assert.strictEqual(reinforced.reinforced, true);
    assert.ok(reinforced.entry.occurrences >= 2);
    assert.ok(reinforced.entry.source_projects.includes('项目A-电商') && reinforced.entry.source_projects.includes('项目B-CRM'));
    const ctxBlock = buildLessonsContextBlock('projB', repoB, demandB);
    assert.ok(ctxBlock.includes('×2'), '强化后的跨项目经验应标注 ×2 进化权重');
    console.log('✓ 跨项目脱敏晋升、按技术栈精准反哺（B命中 / C零噪音）与多项目复现强化进化通过');
  } finally {
    server.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
    fs.rmSync(repoC, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('✗ verify_learning 失败:', err);
  process.exit(1);
});
