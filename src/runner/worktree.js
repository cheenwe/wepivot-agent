// 基于 git worktree 的并行代码隔离沙箱：
// 在 ~/.wepivot/runtime/<profile>/worktrees/demand-<id> 下创建独立工作树与分支 feat/wepivot-<id>，
// 彻底解除“同项目必须串行实施”限制，且绝不污染开发者当前 IDE 主工作区（即使有未提交修改）。
// 同时兼容单仓项目与多子仓项目（如 api/ + web/）。
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ensureDir } = require('../config/loader');
const { getRuntimePaths } = require('../daemon/scheduler');

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: opts.timeout || 60000,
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

/**
 * 创建隔离的 git worktree 沙箱。
 * 返回 { enabled, sandboxDir, branch, entries, commitAndPush, cleanup }
 */
function createWorktreeSandbox({ profile, demandId, workspace, baseBranch = '', log = () => {} }) {
  const repos = detectGitRepos(workspace);
  if (!repos.length) {
    return {
      enabled: false,
      sandboxDir: workspace,
      branch: '',
      entries: [],
      commitAndPush: () => ({ committed: false, pushed: false, branches: [] }),
      cleanup: () => {}
    };
  }

  const paths = getRuntimePaths(profile);
  ensureDir(paths.worktreesDir);
  const sandboxRoot = path.join(paths.worktreesDir, `demand-${demandId}`);
  const branch = `feat/wepivot-${demandId}`;

  // 若上次异常残留同目录，先清理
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

  const createdEntries = [];
  try {
    if (repos.length === 1 && repos[0].relPath === '') {
      const repoDir = repos[0].repoDir;
      const baseRef = resolveBaseRef(repoDir, baseBranch);
      runGit(repoDir, ['worktree', 'prune']);
      runGit(repoDir, ['worktree', 'add', '-B', branch, sandboxRoot, baseRef]);
      createdEntries.push({ repoDir, worktreeDir: sandboxRoot, relPath: '', branch });
    } else {
      ensureDir(sandboxRoot);
      for (const repo of repos) {
        const wtDir = path.join(sandboxRoot, repo.relPath);
        const baseRef = resolveBaseRef(repo.repoDir, baseBranch);
        runGit(repo.repoDir, ['worktree', 'prune']);
        runGit(repo.repoDir, ['worktree', 'add', '-B', branch, wtDir, baseRef]);
        createdEntries.push({ repoDir: repo.repoDir, worktreeDir: wtDir, relPath: repo.relPath, branch });
      }
      // 将父目录中非 git 的辅助文件/目录（如 .wepivot.json / docs）只读软链进容器，方便 Agent 读取
      try {
        for (const item of fs.readdirSync(workspace)) {
          if (item === '.git' || item === 'node_modules') continue;
          const dest = path.join(sandboxRoot, item);
          if (fs.existsSync(dest)) continue;
          const src = path.join(workspace, item);
          try {
            fs.symlinkSync(src, dest);
          } catch (_err) {
            /* ignore symlink failure */
          }
        }
      } catch (_err) {
        /* ignore */
      }
    }
    log(`#${demandId} 已创建隔离 git worktree：${sandboxRoot}（分支 ${branch}）`);
  } catch (err) {
    // 回滚已建的 worktree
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
    cleanup
  };
}

module.exports = {
  detectGitRepos,
  createWorktreeSandbox,
  removeWorktreeQuiet
};
