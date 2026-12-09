// 智能上下文预检索（Repo Map / 关联文件推荐）：
// 1. 从需求标题与描述提取英文标识符（驼峰/蛇形/路径/接口）及中文核心名词
// 2. 调用 rg -l --max-count 3 -i 检索命中频次 Top 10 文件（自动遵循 .gitignore）
// 3. 结合 git log -n 20 共现与高频变更文件补充 Top 5，去重取 Top 15 并附最近一次提交摘要
// 4. 全程强制 3 秒硬超时保护，超时或失败优雅降级，绝不阻塞主分析流程
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_TIMEOUT_MS = 3000;
const TOP_RG_LIMIT = 10;
const TOP_GIT_LIMIT = 5;
const TOP_TOTAL_LIMIT = 15;
const MAX_KEYWORDS = 8;

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'will', 'when',
  'into', 'your', 'just', 'then', 'than', 'also', 'only', 'some', 'more', 'need',
  'http', 'https', 'true', 'false', 'null', 'undefined', 'todo', 'fixme', 'feat',
  'bug', 'task', 'feature', 'issue', 'error', 'info', 'warn', 'data', 'list', 'item',
  'text', 'json', 'html', 'file', 'path', 'code', 'test', 'page', 'view', 'name'
]);

const ZH_STOPWORDS = new Set([
  '需要', '希望', '问题', '可以', '一下', '目前', '无法', '这个', '那个', '我们',
  '已经', '应该', '支持', '进行', '处理', '相关', '功能', '页面', '显示', '点击',
  '增加', '修改', '调整', '完善', '优化', '修复', '实现', '时候', '之后', '之前',
  '以及', '或者', '如果', '但是', '因为', '所以', '默认', '自动', '直接', '继续',
  '一个', '一些', '所有', '其他', '另外', '同时', '确保', '确认', '查看', '检查'
]);

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 异步执行只读子进程，受全局 deadlineMs 硬超时保护 */
function execReadonly(cmd, args, cwd, deadlineMs) {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 40) return Promise.resolve({ ok: false, stdout: '', timedOut: true });

  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch (_err) {
      resolve({ ok: false, stdout: '', timedOut: false });
      return;
    }

    const done = (ok, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout, timedOut });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (_err) {
        /* ignore */
      }
      done(false, true);
    }, remaining);

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (stdout.length < 512 * 1024) stdout += chunk.toString('utf8');
      });
    }

    child.on('error', () => done(false, false));
    child.on('close', (code) => done(code === 0 || code === 1, false));
  });
}

/** 发现工作区下的 git 仓库（兼容单仓与如 tb-new/api + tb-new/web 的多子仓） */
function discoverGitRepos(workspace) {
  const repos = [];
  if (!workspace || !fs.existsSync(workspace)) return repos;
  if (fs.existsSync(path.join(workspace, '.git'))) {
    repos.push({ dir: workspace, prefix: '' });
  }
  try {
    for (const entry of fs.readdirSync(workspace, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const sub = path.join(workspace, entry.name);
      if (fs.existsSync(path.join(sub, '.git'))) {
        repos.push({ dir: sub, prefix: `${entry.name}/` });
      }
    }
  } catch (_err) {
    /* ignore */
  }
  return repos;
}

/** 从需求标题/正文/审批意见中提取英文标识符、路径片段与中文核心名词 */
function extractKeywords(demand) {
  const source = [
    demand && demand.title,
    demand && demand.content,
    demand && demand.ai_approval_note
  ]
    .filter(Boolean)
    .join('\n');

  if (!source.trim()) return [];

  const scored = new Map();
  const add = (kw, weight) => {
    const clean = String(kw || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    const prev = scored.get(key);
    if (!prev || weight > prev.weight) {
      scored.set(key, { text: clean, weight });
    }
  };

  // 1. 路径片段与接口路由（高权重）
  const pathMatches = source.match(/(?:\/[a-zA-Z0-9._-]+){2,}|[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+/g) || [];
  for (const raw of pathMatches) {
    const segs = raw.split('/').filter((s) => s.length >= 3 && !/^[0-9a-f]{16,}$/i.test(s));
    for (const seg of segs) {
      const stripped = seg.replace(/\.(vue|rb|js|ts|tsx|jsx|json|yml|md)$/i, '');
      if (stripped.length >= 3 && !EN_STOPWORDS.has(stripped.toLowerCase())) {
        add(stripped, 5);
      }
    }
  }

  // 2. 驼峰 / 蛇形 / 短横线英文标识符（中高权重）
  const idMatches = source.match(/\b[a-zA-Z][a-zA-Z0-9_-]{2,40}\b/g) || [];
  for (const tok of idMatches) {
    const lower = tok.toLowerCase();
    if (EN_STOPWORDS.has(lower)) continue;
    if (/^[0-9a-f]{8,}$/i.test(tok)) continue;
    const isCompound = /[A-Z][a-z]|[a-z][A-Z]|_|-/.test(tok);
    if (isCompound) add(tok, 4);
    else if (tok.length >= 4) add(tok, 2);
  }

  // 3. 中文核心名词短语（2~4 字高频词，过滤停用词）
  const zhChunks = source.match(/[\u4e00-\u9fa5]{2,8}/g) || [];
  const zhCounts = new Map();
  for (const chunk of zhChunks) {
    if (chunk.length <= 4) {
      if (!ZH_STOPWORDS.has(chunk)) {
        zhCounts.set(chunk, (zhCounts.get(chunk) || 0) + 1);
      }
    } else {
      // 切取 2~3 字窗口候选词
      for (let i = 0; i <= chunk.length - 2; i += 2) {
        const sub = chunk.slice(i, i + 2);
        if (sub.length === 2 && !ZH_STOPWORDS.has(sub)) {
          zhCounts.set(sub, (zhCounts.get(sub) || 0) + 1);
        }
      }
    }
  }
  const topZh = [...zhCounts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 6);
  for (const [term, count] of topZh) {
    add(term, count > 1 ? 3 : 1.5);
  }

  return [...scored.values()]
    .sort((a, b) => b.weight - a.weight || b.text.length - a.text.length)
    .slice(0, MAX_KEYWORDS)
    .map((item) => item.text);
}

/** 调用 rg -l --max-count 3 -i 统计各关键词命中频次，取 Top 10 文件 */
async function searchFilesWithRg(workspace, keywords, deadlineMs) {
  if (!keywords.length || Date.now() >= deadlineMs - 80) return [];
  const fileHits = new Map();

  const tasks = keywords.map(async (kw) => {
    const pattern = escapeRegex(kw);
    const res = await execReadonly(
      'rg',
      ['-l', '--max-count', '3', '-i', '--glob', '!*.lock', '--glob', '!package-lock.json', '--', pattern],
      workspace,
      deadlineMs
    );
    if (!res.ok || !res.stdout) return;
    const files = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^\.\//, ''))
      .filter(Boolean);
    // 单个宽泛词命中过多文件时降低单次权重，避免噪音淹没精准命中
    const weight = files.length > 80 ? 0.5 : files.length > 30 ? 1 : 2;
    for (const rel of files) {
      if (!fileHits.has(rel)) fileHits.set(rel, { file: rel, score: 0, matched: [] });
      const entry = fileHits.get(rel);
      entry.score += weight;
      entry.matched.push(kw);
    }
  });

  await Promise.all(tasks);

  return [...fileHits.values()]
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
    .slice(0, TOP_RG_LIMIT);
}

/** 统计 git log -n 20 最近高频变更文件及与 rg 命中文件同 Commit 共现文件，补充 Top 5 */
async function collectGitCooccurrence(workspace, matchedFiles, deadlineMs) {
  const repos = discoverGitRepos(workspace);
  if (!repos.length || Date.now() >= deadlineMs - 80) return [];

  const matchedSet = new Set(matchedFiles);
  const scores = new Map();

  await Promise.all(
    repos.map(async (repo) => {
      const res = await execReadonly(
        'git',
        ['log', '-n', '20', '--name-only', '--pretty=format:---WEPIVOT_COMMIT---'],
        repo.dir,
        deadlineMs
      );
      if (!res.ok || !res.stdout) return;
      const commits = res.stdout
        .split('---WEPIVOT_COMMIT---')
        .map((block) =>
          block
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .map((f) => `${repo.prefix}${f}`)
        )
        .filter((files) => files.length > 0);

      for (const files of commits) {
        const hasCooccur = files.some((f) => matchedSet.has(f));
        for (const f of files) {
          if (matchedSet.has(f)) continue;
          if (!fs.existsSync(path.join(workspace, f))) continue;
          const prev = scores.get(f) || { file: f, score: 0, cooccur: 0, recent: 0 };
          prev.recent += 1;
          prev.score += 1;
          if (hasCooccur) {
            prev.cooccur += 1;
            prev.score += 3;
          }
          scores.set(f, prev);
        }
      }
    })
  );

  return [...scores.values()]
    .sort((a, b) => b.score - a.score || b.cooccur - a.cooccur || a.file.localeCompare(b.file))
    .slice(0, TOP_GIT_LIMIT);
}

/** 获取单个文件最近一次提交摘要：git log -n 1 --oneline <file> */
async function getLatestCommitSummary(workspace, repos, relFile, deadlineMs) {
  if (!repos.length || Date.now() >= deadlineMs - 50) return '';
  let targetRepo = repos.find((r) => r.prefix && relFile.startsWith(r.prefix));
  let innerPath = relFile;
  if (targetRepo) {
    innerPath = relFile.slice(targetRepo.prefix.length);
  } else {
    targetRepo = repos.find((r) => !r.prefix);
  }
  if (!targetRepo || !innerPath) return '';

  const res = await execReadonly(
    'git',
    ['log', '-n', '1', '--oneline', '--', innerPath],
    targetRepo.dir,
    deadlineMs
  );
  return res.ok ? res.stdout.trim().split(/\r?\n/)[0] || '' : '';
}

/**
 * 智能上下文预检索主入口：强制 3 秒超时（超时即跳过，不阻塞主流程）
 * @returns {Promise<{ files: Array<{file: string, source: string, lastCommit: string}>, keywords: string[], timedOut: boolean, durationMs: number }>}
 */
async function findSuggestedContext(workspace, demand, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const startedAt = Date.now();
  const limitMs = Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 200);
  const deadlineMs = startedAt + limitMs;

  if (!workspace || !fs.existsSync(workspace)) {
    return { files: [], keywords: [], timedOut: false, durationMs: Date.now() - startedAt };
  }

  const runWork = async () => {
    const keywords = extractKeywords(demand);
    const rgTop = await searchFilesWithRg(workspace, keywords, deadlineMs);
    const rgFiles = rgTop.map((item) => item.file);
    const gitTop = await collectGitCooccurrence(workspace, rgFiles, deadlineMs);

    const merged = [];
    const seen = new Set();
    for (const item of rgTop) {
      if (seen.has(item.file)) continue;
      seen.add(item.file);
      merged.push({
        file: item.file,
        source: `关键词命中(${item.matched.slice(0, 3).join(',')})`
      });
    }
    for (const item of gitTop) {
      if (seen.has(item.file) || merged.length >= TOP_TOTAL_LIMIT) continue;
      seen.add(item.file);
      merged.push({
        file: item.file,
        source: item.cooccur > 0 ? `近期共现(${item.cooccur}次)` : `近期高频(${item.recent}次)`
      });
    }

    const topFiles = merged.slice(0, TOP_TOTAL_LIMIT);
    const repos = discoverGitRepos(workspace);
    const enriched = await Promise.all(
      topFiles.map(async (item) => ({
        ...item,
        lastCommit: await getLatestCommitSummary(workspace, repos, item.file, deadlineMs)
      }))
    );

    return {
      files: enriched,
      keywords,
      timedOut: Date.now() >= deadlineMs,
      durationMs: Date.now() - startedAt
    };
  };

  let timeoutTimer = null;
  const hardTimeout = new Promise((resolve) => {
    timeoutTimer = setTimeout(() => {
      resolve({
        files: [],
        keywords: [],
        timedOut: true,
        durationMs: Date.now() - startedAt
      });
    }, limitMs + 80);
  });

  try {
    const out = await Promise.race([runWork(), hardTimeout]);
    clearTimeout(timeoutTimer);
    return out;
  } catch (_err) {
    clearTimeout(timeoutTimer);
    return { files: [], keywords: [], timedOut: false, durationMs: Date.now() - startedAt };
  }
}

/** 格式化为注入分析 Prompt 的 <suggested_context> 区块 */
function formatSuggestedContext(ctx) {
  if (!ctx || !Array.isArray(ctx.files) || !ctx.files.length) return '';
  const lines = ctx.files.map((item) => {
    const parts = [`- \`${item.file}\``];
    if (item.source) parts.push(`[${item.source}]`);
    if (item.lastCommit) parts.push(`— ${item.lastCommit}`);
    return parts.join(' ');
  });
  return [
    '<suggested_context>',
    '以下为基于需求关键词与近期 Git 历史自动召回的候选关联文件（仅供参考，分析时请优先核对这些文件并按需继续检索）：',
    ...lines,
    '</suggested_context>'
  ].join('\n');
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  extractKeywords,
  searchFilesWithRg,
  collectGitCooccurrence,
  findSuggestedContext,
  formatSuggestedContext
};
