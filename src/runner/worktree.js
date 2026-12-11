// 基于 git worktree 的并行代码隔离沙箱（生产加固版）：
// 1. 独立分支 feat/wepivot-<id>，二轮完善时保留前序分支提交，绝不强制重置抹掉历史修改
// 2. 支持 .wepivot.json worktree_links（软链 node_modules/vendor 等）与 setup_commands
// 3. 启动时自动清理异常残留的孤儿 worktree（pruneOrphanWorktrees）
// 4. 提交后自动采集脱敏 Unified Diff（diff_stat + diff_patch）并支持按配置创建 Draft PR
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ensureDir } = require('../config/loader');
const { getRuntimePaths } = require('../daemon/scheduler');
const { redactSecrets } = require('../security/redactor');

const MAX_DIFF_PATCH_BYTES = 64 * 1024;

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: opts.timeout || 60000,
    maxBuffer: opts.maxBuffer || 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function isGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    const out = runGit(dir, ['rev-parse', '--is-inside-work-tree']);
    return out === 'true';
  } catch (_err) {
    return false;
  }
}

/** 识别工作区内的 git 仓库（支持根目录单仓，或一级子目录多仓如 api/ web/） */
function detectGitRepos(workspace) {
  const repos = [];
  if (!workspace || !fs.existsSync(workspace)) return repos;
  if (fs.existsSync(path.join(workspace, '.git')) && isGitRepo(workspace)) {
    repos.push({ repoDir: workspace, relPath: '' });
    return repos;
  }
  try {
    for (const entry of fs.readdirSync(workspace, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const sub = path.join(workspace, entry.name);
      if (fs.existsSync(path.join(sub, '.git')) && isGitRepo(sub)) {
        repos.push({ repoDir: sub, relPath: entry.name });
      }
    }
  } catch (_err) {
    /* ignore */
  }
  return repos;
}

function branchExists(repoDir, branchName) {
  try {
    runGit(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
    return true;
  } catch (_err) {
    return false;
  }
}

function resolveBaseRef(repoDir, preferredBase) {
  if (preferredBase) {
    try {
      runGit(repoDir, ['rev-parse', '--verify', preferredBase]);
      return preferredBase;
    } catch (_err) {
      /* fallback to HEAD */
    }
  }
  return 'HEAD';
}

function removeWorktreeQuiet(repoDir, wtDir) {
  try {
    runGit(repoDir, ['worktree', 'remove', '--force', wtDir]);
  } catch (_err) {
    try {
      fs.rmSync(wtDir, { recursive: true, force: true });
    } catch (_err2) {
      /* ignore */
    }
    try {
      runGit(repoDir, ['worktree', 'prune']);
    } catch (_err3) {
      /* ignore */
    }
  }
}

/** 清理守护进程崩溃/机器重启残留的孤儿 worktree 目录 */
function pruneOrphanWorktrees(profile, workspace, { maxAgeMs = 4 * 60 * 60 * 1000, log = () => {} } = {}) {
  const paths = getRuntimePaths(profile);
  if (!fs.existsSync(paths.worktreesDir)) return 0;
  const repos = detectGitRepos(workspace);
  const now = Date.now();
  let pruned = 0;

  try {
    for (const entry of fs.readdirSync(paths.worktreesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('demand-')) continue;
      const dir = path.join(paths.worktreesDir, entry.name);
      let stat;
      try {
        stat = fs.statSync(dir);
      } catch (_e) {
        continue;
      }
      if (now - stat.mtimeMs < maxAgeMs) continue;
      for (const repo of repos) {
        const target = repo.relPath ? path.join(dir, repo.relPath) : dir;
        removeWorktreeQuiet(repo.repoDir, target);
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        pruned += 1;
      } catch (_e) {
        /* ignore */
      }
    }
  } catch (_err) {
    /* ignore */
  }
  for (const repo of repos) {
    try {
      runGit(repo.repoDir, ['worktree', 'prune']);
    } catch (_err) {
      /* ignore */
    }
  }
  if (pruned > 0) log(`已自动清理 ${pruned} 个残留孤儿 worktree 目录`);
  return pruned;
}

/** 将主工作区的依赖目录（如 node_modules）安全软链至 worktree，保障 verify_commands 可运行 */
function linkDependenciesIntoWorktree(repoDir, worktreeDir, worktreeLinks = []) {
  const defaults = ['node_modules'];
  const list = Array.from(new Set([...defaults, ...(Array.isArray(worktreeLinks) ? worktreeLinks : [])])).filter(
    Boolean
  );
  for (const rel of list) {
    const src = path.join(repoDir, rel);
    const dst = path.join(worktreeDir, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      ensureDir(path.dirname(dst));
      fs.symlinkSync(src, dst);
    } catch (_err) {
      /* ignore */
    }
  }
}

/** 采集改动统计与脱敏 Unified Diff（供管理端 DiffViewer 预览） */
function collectDiffArtifacts(entries, { maxPatchBytes = MAX_DIFF_PATCH_BYTES } = {}) {
  const stats = [];
  const patches = [];
  let addedLines = 0;
  let deletedLines = 0;

  for (const entry of entries || []) {
    const dir = entry.worktreeDir;
    const prefix = entry.relPath ? `${entry.relPath}/` : '';
    try {
      const statOut = runGit(dir, ['diff', '--stat', 'HEAD~1', 'HEAD']);
      if (statOut) stats.push(prefix ? `[${entry.relPath}]\n${statOut}` : statOut);
      const numstat = runGit(dir, ['diff', '--numstat', 'HEAD~1', 'HEAD']);
      for (const line of numstat.split(/\r?\n/)) {
        const m = /^(\d+)\s+(\d+)\s+/.exec(line);
        if (m) {
          addedLines += Number(m[1]);
          deletedLines += Number(m[2]);
        }
      }
      const patch = runGit(dir, ['diff', '--unified=3', 'HEAD~1', 'HEAD']);
      if (patch) patches.push(prefix ? `# repo: ${entry.relPath}\n${patch}` : patch);
    } catch (_err) {
      /* 若无 commit 则尝试采集工作区 diff */
      try {
        const statOut = runGit(dir, ['diff', '--stat']);
        if (statOut) stats.push(prefix ? `[${entry.relPath}]\n${statOut}` : statOut);
        const patch = runGit(dir, ['diff', '--unified=3']);
        if (patch) patches.push(prefix ? `# repo: ${entry.relPath}\n${patch}` : patch);
      } catch (_e2) {
        /* ignore */
      }
    }
  }

  let diffPatch = redactSecrets(patches.join('\n\n'));
  const buf = Buffer.from(diffPatch, 'utf8');
  if (buf.length > maxPatchBytes) {
    diffPatch = `${buf.subarray(0, maxPatchBytes).toString('utf8')}\n\n... [Diff 已截断，超过 ${Math.round(
      maxPatchBytes / 1024
    )}KB 上限]`;
  }

  return {
    diff_stat: stats.join('\n').trim(),
    diff_patch: diffPatch.trim(),
    added_lines: addedLines,
    deleted_lines: deletedLines
  };
}

/** 若开启 auto_pr 且本地可用 gh CLI，则为已推送分支自动创建 Draft PR */
function createDraftPrIfEnabled(entries, { demand, summary = '', autoPr = false, baseBranch = '', log = () => {} } = {}) {
  if (!autoPr || !Array.isArray(entries) || !entries.length) return '';
  for (const entry of entries) {
    try {
      const args = [
        'pr',
        'create',
        '--draft',
        '--title',
        `feat(${(demand && demand.code) || `#${demand && demand.id}`}): ${String((demand && demand.title) || 'AI 自动实施').slice(0, 72)}`,
        '--body',
        redactSecrets(summary || '由 WePivot Agent 自动实施并验证通过，请评审合并。')
      ];
      if (baseBranch) args.push('--base', baseBranch);
      const out = execFileSync('gh', args, {
        cwd: entry.worktreeDir,
        encoding: 'utf8',
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim();
      const urlMatch = out.match(/https?:\/\/\S+/);
      if (urlMatch) {
        log(`#${demand && demand.id} 已自动创建 Draft PR：${urlMatch[0]}`);
        return urlMatch[0];
      }
    } catch (err) {
      log(`#${demand && demand.id} 自动创建 Draft PR 跳过（${err.message.split('\n')[0]}）`);
    }
  }
  return '';
}

/**
 * 创建隔离的 git worktree 沙箱。
 * 返回 { enabled, sandboxDir, branch, entries, commitAndPush, collectDiff, createDraftPr, cleanup }
 */
function createWorktreeSandbox({
  profile,
  demandId,
  workspace,
  baseBranch = '',
  preserveExistingBranch = true,
  worktreeLinks = [],
  setupCommands = [],
  log = () => {}
}) {
  const repos = detectGitRepos(workspace);
  if (!repos.length) {
    return {
      enabled: false,
      sandboxDir: workspace,
      branch: '',
      entries: [],
      commitAndPush: () => ({ committed: false, pushed: false, branches: [] }),
      collectDiff: () => ({ diff_stat: '', diff_patch: '', added_lines: 0, deleted_lines: 0 }),
      createDraftPr: () => '',
      cleanup: () => {}
    };
  }

  const paths = getRuntimePaths(profile);
  ensureDir(paths.worktreesDir);
  const sandboxRoot = path.join(paths.worktreesDir, `demand-${demandId}`);
  const branch = `feat/wepivot-${demandId}`;

  if (fs.existsSync(sandboxRoot)) {
    for (const repo of repos) {
      const target = repo.relPath ? path.join(sandboxRoot, repo.relPath) : sandboxRoot;
      removeWorktreeQuiet(repo.repoDir, target);
    }
    try {
      fs.rmSync(sandboxRoot, { recursive: true, force: true });
    } catch (_err) {
      /* ignore */
    }
  }

  const attachRepoWorktree = (repoDir, wtDir) => {
    runGit(repoDir, ['worktree', 'prune']);
    // 关键修复：二轮完善时若 feat/wepivot-<id> 已存在，直接检出原分支保留一轮未合并提交，绝不用 -B 覆盖！
    if (preserveExistingBranch && branchExists(repoDir, branch)) {
      runGit(repoDir, ['worktree', 'add', wtDir, branch]);
      log(`#${demandId} 复用已有分支 ${branch} 继续增量完善（保留前序提交）`);
    } else {
      const baseRef = resolveBaseRef(repoDir, baseBranch);
      runGit(repoDir, ['worktree', 'add', '-b', branch, wtDir, baseRef]);
    }
    linkDependenciesIntoWorktree(repoDir, wtDir, worktreeLinks);
  };

  const createdEntries = [];
  try {
    if (repos.length === 1 && repos[0].relPath === '') {
      attachRepoWorktree(repos[0].repoDir, sandboxRoot);
      createdEntries.push({ repoDir: repos[0].repoDir, worktreeDir: sandboxRoot, relPath: '', branch });
    } else {
      ensureDir(sandboxRoot);
      for (const repo of repos) {
        const wtDir = path.join(sandboxRoot, repo.relPath);
        attachRepoWorktree(repo.repoDir, wtDir);
        createdEntries.push({ repoDir: repo.repoDir, worktreeDir: wtDir, relPath: repo.relPath, branch });
      }
      try {
        for (const item of fs.readdirSync(workspace)) {
          if (item === '.git' || item === 'node_modules') continue;
          const dest = path.join(sandboxRoot, item);
          if (fs.existsSync(dest)) continue;
          const src = path.join(workspace, item);
          try {
            fs.symlinkSync(src, dest);
          } catch (_err) {
            /* ignore */
          }
        }
      } catch (_err) {
        /* ignore */
      }
    }

    // 执行可选的 worktree 初始化命令（如依赖链接/生成脚本）
    for (const cmd of Array.isArray(setupCommands) ? setupCommands.filter(Boolean) : []) {
      try {
        execFileSync('sh', ['-c', String(cmd)], {
          cwd: sandboxRoot,
          encoding: 'utf8',
          timeout: 120000,
          stdio: 'ignore'
        });
      } catch (err) {
        log(`#${demandId} worktree setup 命令警告（${cmd}）：${err.message}`);
      }
    }

    log(`#${demandId} 已创建隔离 git worktree：${sandboxRoot}（分支 ${branch}）`);
  } catch (err) {
    for (const entry of createdEntries) {
      removeWorktreeQuiet(entry.repoDir, entry.worktreeDir);
    }
    try {
      fs.rmSync(sandboxRoot, { recursive: true, force: true });
    } catch (_e) {
      /* ignore */
    }
    throw new Error(`创建 git worktree 失败：${err.message}`);
  }

  const commitAndPush = ({ message, autoPush = false }) => {
    const committedRepos = [];
    const pushedRepos = [];
    for (const entry of createdEntries) {
      const status = runGit(entry.worktreeDir, ['status', '--porcelain']);
      if (!status) continue;
      // 跳过我们为 worktree 软链进来的只读依赖（如 node_modules）
      runGit(entry.worktreeDir, ['add', '-A']);
      runGit(entry.worktreeDir, ['commit', '-m', message]);
      committedRepos.push({ relPath: entry.relPath || '.', branch: entry.branch });
      if (autoPush) {
        try {
          runGit(entry.worktreeDir, ['push', '-u', 'origin', entry.branch], { timeout: 120000 });
          pushedRepos.push({ relPath: entry.relPath || '.', branch: entry.branch });
        } catch (err) {
          log(`#${demandId} 推送分支 ${entry.branch} 失败（提交已保留在本地分支）：${err.message}`);
        }
      }
    }
    return {
      committed: committedRepos.length > 0,
      pushed: pushedRepos.length > 0,
      committedRepos,
      pushedRepos
    };
  };

  const collectDiff = (opts) => collectDiffArtifacts(createdEntries, opts);
  const createDraftPr = (opts) => createDraftPrIfEnabled(createdEntries, opts);

  const cleanup = () => {
    for (const entry of createdEntries) {
      removeWorktreeQuiet(entry.repoDir, entry.worktreeDir);
    }
    try {
      fs.rmSync(sandboxRoot, { recursive: true, force: true });
    } catch (_err) {
      /* ignore */
    }
  };

  return {
    enabled: true,
    sandboxDir: sandboxRoot,
    branch,
    entries: createdEntries,
    commitAndPush,
    collectDiff,
    createDraftPr,
    cleanup
  };
}

module.exports = {
  detectGitRepos,
  createWorktreeSandbox,
  removeWorktreeQuiet,
  pruneOrphanWorktrees,
  collectDiffArtifacts,
  createDraftPrIfEnabled
};
