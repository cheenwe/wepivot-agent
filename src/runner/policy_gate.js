// 确定性策略门禁（Policy Engine）：
// 把“禁止改动敏感路径 / 禁止提交密钥 / 控制单次变更规模”从软性 Prompt 提醒升级为确定性代码铁律。
// 在 worktree commit 之前强制执行，越界即阻断并输出清晰违规列表（failure_category = POLICY_VIOLATION）。
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { detectSecrets } = require('../security/redactor');

const DEFAULT_PROTECTED_PATHS = [
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  '**/master.key',
  '**/credentials.yml.enc',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '.github/workflows/**',
  '**/.github/workflows/**',
  '.gitlab-ci.yml',
  '**/.gitlab-ci.yml'
];

const DEFAULT_POLICY = {
  protected_paths: DEFAULT_PROTECTED_PATHS,
  max_changed_files: 40,
  max_diff_lines: 2500,
  block_secrets: true
};

/** 轻量 glob 匹配（支持 **、*、?） */
function globToRegex(pattern) {
  const clean = String(pattern || '').trim().replace(/^\/+/, '');
  const escaped = clean
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`, 'i');
}

function matchesAnyGlob(relPath, patterns) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  for (const pat of patterns || []) {
    if (!pat) continue;
    const re = globToRegex(pat);
    if (re.test(norm) || re.test(path.basename(norm))) return pat;
  }
  return null;
}

function resolvePolicy(cfg, demand = null) {
  const repoPolicy = (cfg && cfg.policy) || {};
  const implPolicy = (cfg && cfg.auto_implementation && cfg.auto_implementation.policy) || {};
  const merged = {
    protected_paths: Array.isArray(implPolicy.protected_paths)
      ? implPolicy.protected_paths
      : Array.isArray(repoPolicy.protected_paths)
        ? repoPolicy.protected_paths
        : DEFAULT_POLICY.protected_paths,
    max_changed_files:
      Number(implPolicy.max_changed_files || repoPolicy.max_changed_files) || DEFAULT_POLICY.max_changed_files,
    max_diff_lines:
      Number(implPolicy.max_diff_lines || repoPolicy.max_diff_lines) || DEFAULT_POLICY.max_diff_lines,
    block_secrets:
      implPolicy.block_secrets !== undefined
        ? Boolean(implPolicy.block_secrets)
        : repoPolicy.block_secrets !== undefined
          ? Boolean(repoPolicy.block_secrets)
          : DEFAULT_POLICY.block_secrets
  };

  // 若批准清单中显式批准了某个受保护路径（如数据库迁移），允许该具体路径放行
  const approvedTargets = new Set(
    ((demand && demand.ai_proposed_changes) || [])
      .map((item) => String((item && (item.file || item.target)) || '').replace(/^\.\//, ''))
      .filter(Boolean)
  );
  return { ...merged, approvedTargets };
}

function collectRepoDiffInfo(repoDir, relPrefix = '') {
  const files = [];
  let added = 0;
  let deleted = 0;
  let diffText = '';
  try {
    const statusOut = execFileSync('git', ['status', '--porcelain'], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 15000
    });
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const rawPath = line.slice(3).trim().split(' -> ').pop().replace(/^"|"$/g, '');
      if (rawPath) files.push(relPrefix ? `${relPrefix}/${rawPath}` : rawPath);
    }
  } catch (_err) {
    /* ignore */
  }

  try {
    const numstat = execFileSync('git', ['diff', '--numstat'], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 15000
    });
    for (const line of numstat.split(/\r?\n/)) {
      const m = /^(\d+)\s+(\d+)\s+/.exec(line);
      if (m) {
        added += Number(m[1]);
        deleted += Number(m[2]);
      }
    }
    diffText = execFileSync('git', ['diff', '--unified=1'], {
      cwd: repoDir,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 20000
    });
  } catch (_err) {
    /* ignore */
  }

  // 未跟踪新文件也纳入行数与密钥扫描
  try {
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 15000
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const rel of untracked) {
      const full = path.join(repoDir, rel);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.size > 512 * 1024) continue;
        const body = fs.readFileSync(full, 'utf8');
        const bodyLines = body.slice(0, 32768).split(/\r?\n/);
        added += bodyLines.length;
        diffText += `\n+++ b/${relPrefix ? `${relPrefix}/${rel}` : rel}\n${bodyLines.map((l) => `+${l}`).join('\n')}\n`;
      } catch (_e) {
        /* ignore */
      }
    }
  } catch (_err) {
    /* ignore */
  }

  return { files, added, deleted, diffText };
}

/**
 * 剔除测试文件段落后再做明文密钥扫描：
 * 测试用例里的 password: "Password1!" 等固定假数据不应阻断自动提交。
 */
function stripTestFileSections(diffText) {
  const out = [];
  let keep = true;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+++ b/')) {
      const rel = line.slice(6);
      keep = !(/(^|\/)(test|spec|tests|__tests__|fixtures|mocks)\//i.test(rel) || /\.(test|spec|mock|fixture)\.[a-z]+$/i.test(rel));
    }
    if (keep) out.push(line);
  }
  return out.join('\n');
}

const KV_SECRET_VALUE_RE =
  /\b(?:api[_-]?key|api[_-]?token|secret[_-]?key|access[_-]?token|password|passwd|mysql_password|jwt_secret)\s*[:=]\s*['"]?([^\s'",;}{]{8,})['"]?/gi;

const PLACEHOLDER_SECRET_RE =
  /^(?:your[-_]|example|changeme|placeholder|dummy|mock|fake|test[-_]|sample|redacted|none|null|undefined|todo|xxx+|\*+|•+|process\.env\.|import\.meta\.env\.|env\[|\$\{|\{\{|<.*>|demo[-_]|password1!?$)/i;

function isPlaceholderSecretValue(rawVal) {
  const val = String(rawVal || '').trim().replace(/^['"]|['"]$/g, '');
  if (!val) return true;
  if (PLACEHOLDER_SECRET_RE.test(val)) return true;
  if (/^(.)\1{5,}$/.test(val)) return true;
  if (/^[\w.]+\.(?:env|config|params|body|query|headers)\./i.test(val)) return true;
  return false;
}

/** 扫描新增行是否命中真实密钥：kv_secret 自动忽略占位符/环境变量引用，其余高危特征严格阻断 */
function scanAddedSecrets(addedOnly) {
  const rawHits = detectSecrets(addedOnly);
  if (!rawHits.includes('kv_secret')) return rawHits;

  const lines = String(addedOnly || '').split(/\r?\n/);
  let hasRealKvSecret = false;
  for (const line of lines) {
    KV_SECRET_VALUE_RE.lastIndex = 0;
    let m;
    while ((m = KV_SECRET_VALUE_RE.exec(line)) !== null) {
      if (!isPlaceholderSecretValue(m[1])) {
        hasRealKvSecret = true;
        break;
      }
    }
    KV_SECRET_VALUE_RE.lastIndex = 0;
    if (hasRealKvSecret) break;
  }
  return hasRealKvSecret ? rawHits : rawHits.filter((h) => h !== 'kv_secret');
}

/**
 * 对当前 worktree/工作目录的改动执行确定性策略门禁校验
 * @returns {{ ok: boolean, violations: string[], stats: { files: number, added: number, deleted: number } }}
 */
function evaluatePolicyGate({ entries = [], workspace = '', cfg = {}, demand = null } = {}) {
  const policy = resolvePolicy(cfg, demand);
  const targets = entries.length
    ? entries.map((e) => ({ dir: e.worktreeDir, prefix: e.relPath || '' }))
    : workspace
      ? [{ dir: workspace, prefix: '' }]
      : [];

  const allFiles = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  let combinedDiff = '';

  for (const t of targets) {
    if (!t.dir || !fs.existsSync(t.dir)) continue;
    const info = collectRepoDiffInfo(t.dir, t.prefix);
    allFiles.push(...info.files);
    totalAdded += info.added;
    totalDeleted += info.deleted;
    combinedDiff += `\n${info.diffText}`;
  }

  const violations = [];

  // 1. 受保护路径检查（忽略被明确批准的条目）
  for (const file of allFiles) {
    if (policy.approvedTargets.has(file)) continue;
    const matched = matchesAnyGlob(file, policy.protected_paths);
    if (matched) {
      violations.push(`命中受保护路径策略（${matched}）：${file}`);
    }
  }

  // 2. 文件数与总变更行数上限检查
  if (policy.max_changed_files > 0 && allFiles.length > policy.max_changed_files) {
    violations.push(`单次改动文件数（${allFiles.length}）超过策略上限（${policy.max_changed_files}）`);
  }
  const totalLines = totalAdded + totalDeleted;
  if (policy.max_diff_lines > 0 && totalLines > policy.max_diff_lines) {
    violations.push(`单次改动总行数（+${totalAdded}/-${totalDeleted} = ${totalLines}）超过策略上限（${policy.max_diff_lines}）`);
  }

  // 3. 新增代码明文密钥扫描（仅扫描新增行 + 未跟踪文件）
  if (policy.block_secrets && combinedDiff) {
    const addedOnly = stripTestFileSections(combinedDiff)
      .split(/\r?\n/)
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n');
    const secretHits = scanAddedSecrets(addedOnly);
    if (secretHits.length) {
      violations.push(`检测到疑似明文密钥或敏感凭证（${secretHits.join(', ')}），禁止自动提交`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    stats: {
      files: allFiles.length,
      added: totalAdded,
      deleted: totalDeleted
    }
  };
}

module.exports = {
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_POLICY,
  matchesAnyGlob,
  resolvePolicy,
  isPlaceholderSecretValue,
  scanAddedSecrets,
  evaluatePolicyGate
};
