// 无头执行器专用 Prompt 构造与临时文件排除工具
// - 与 MCP instructions.md 解耦：无头 CLI 不注入任何 HTTP/MCP 协议说明，杜绝指令冲突
// - 静态指令前置、动态内容置底，提升 Claude / DeepSeek / Gemini Prefix Caching 命中率
// - 通用核心不含特定业务词，项目级核查清单通过 .wepivot.json 的 project_checklist 按需注入
'use strict';

const fs = require('fs');
const path = require('path');

const HEADLESS_ENGINEERING_RULES = [
  '1. 【简单优先】先写最简单、显而易见正确的实现，拒绝为臆想需求过度设计；严守批准范围，不随意顺手重构无关文件。',
  '2. 【真实证据】分析与改造必须基于真实源码与截图，严禁臆造文件路径、字段名或接口；禁止写占位实现或伪造测试通过。',
  '3. 【安全红线】登录态 UID 取自服务端会话、强制鉴权中间件、SQL 参数化、严禁硬编码密钥、严格校验输入边界与资源归属。',
  '4. 【客户边界】`public_note` 会直接展示给客户，严禁包含源码路径、SQL/表结构、密钥或内部排查备注。',
  '5. 【职责边界】认领、租约续期、工时登记、文档归档与分支提交均由外部运行器托管，禁止调用平台 HTTP 接口或 `wepivot_*` MCP 工具。'
].join('\n');

function formatProjectChecklist(cfg) {
  const list = Array.isArray(cfg && cfg.project_checklist)
    ? cfg.project_checklist.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (!list.length) return '';
  return [
    '## 项目专属核查清单（来自 `.wepivot.json`）',
    ...list.map((item, idx) => `${idx + 1}. ${item}`)
  ].join('\n');
}

function formatProposedChanges(changes) {
  if (!Array.isArray(changes) || !changes.length) {
    return '（平台未回传结构化改造清单，以 AI 分析正文为准）';
  }
  return changes
    .map((item, idx) => {
      const target = item.target || item.file || '-';
      const action = item.action || 'modify';
      const risk = item.risk || '-';
      const extras = [];
      if (Array.isArray(item.symbols) && item.symbols.length) {
        extras.push(`符号: ${item.symbols.join(', ')}`);
      }
      if (item.line_hints) {
        extras.push(`行号: ${item.line_hints}`);
      }
      const extraText = extras.length ? ` [${extras.join(' | ')}]` : '';
      return `${idx + 1}. [${action}] \`${target}\`（风险 ${risk}）${extraText} —— ${item.summary || ''}`;
    })
    .join('\n');
}

function formatAnsweredQuestions(demand) {
  const list = Array.isArray(demand && demand.open_questions) ? demand.open_questions : [];
  if (!list.length) return '';
  const lines = list
    .map((q, idx) => {
      if (typeof q === 'string') return `${idx + 1}. Q: ${q.trim()}`;
      if (!q || typeof q !== 'object') return '';
      const qText = String(q.question || q.text || '').trim();
      const aText = String(q.answer || '').trim();
      if (!qText) return '';
      return aText
        ? `${idx + 1}. Q: ${qText}\n   A（人工已确认）: ${aText}`
        : `${idx + 1}. Q: ${qText}（待确认）`;
    })
    .filter(Boolean);
  return lines.join('\n');
}

function findGitInfoExcludePaths(workspaceDir) {
  const results = [];
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return results;
  const candidates = [workspaceDir];
  try {
    for (const entry of fs.readdirSync(workspaceDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      candidates.push(path.join(workspaceDir, entry.name));
    }
  } catch (_err) {
    /* ignore */
  }
  for (const dir of candidates) {
    const dotGit = path.join(dir, '.git');
    if (!fs.existsSync(dotGit)) continue;
    try {
      const stat = fs.statSync(dotGit);
      let gitDir = dotGit;
      if (stat.isFile()) {
        // worktree 的 .git 是指向主仓 .git/worktrees/<name> 的文件
        const raw = fs.readFileSync(dotGit, 'utf8').trim();
        const m = raw.match(/^gitdir:\s*(.+)$/i);
        if (!m) continue;
        gitDir = path.resolve(dir, m[1].trim());
        // 若存在 commondir，exclude 应写入公共 git dir
        const commonFile = path.join(gitDir, 'commondir');
        if (fs.existsSync(commonFile)) {
          const commonRel = fs.readFileSync(commonFile, 'utf8').trim();
          gitDir = path.resolve(gitDir, commonRel);
        }
      }
      const infoDir = path.join(gitDir, 'info');
      results.push(path.join(infoDir, 'exclude'));
    } catch (_err) {
      /* ignore */
    }
  }
  return Array.from(new Set(results));
}

function ensureGitExclude(workspaceDir, patterns = ['.wepivot/tmp-assets/', '.wepivot/result.json']) {
  const excludeFiles = findGitInfoExcludePaths(workspaceDir);
  const cleanPatterns = Array.isArray(patterns) ? patterns.map((p) => String(p || '').trim()).filter(Boolean) : [];
  if (!excludeFiles.length || !cleanPatterns.length) return 0;

  let updated = 0;
  for (const file of excludeFiles) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
      const missing = cleanPatterns.filter((p) => !lines.has(p));
      if (!missing.length) continue;
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(file, `${existing}${prefix}${missing.join('\n')}\n`, 'utf8');
      updated += 1;
    } catch (_err) {
      /* ignore */
    }
  }
  return updated;
}

module.exports = {
  HEADLESS_ENGINEERING_RULES,
  formatProjectChecklist,
  formatProposedChanges,
  formatAnsweredQuestions,
  ensureGitExclude
};
