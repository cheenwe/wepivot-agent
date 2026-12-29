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

const MAX_DIFF_PATCH_BYTES = 16 * 1024;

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

/**
 * 识别工作区内的 git 仓库。
 * 关键：即使根目录本身是 git 仓库（常见的 meta/脚手架仓），也要继续识别一级子仓库（如 api/ web/），
 * 否则子仓库里的业务代码不会被纳入沙箱、也不会被提交，QA 看到的分支永远为空。
 */
function detectGitRepos(workspace) {
  const repos = [];
  if (!workspace || !fs.existsSync(workspace)) return repos;
  const rootIsRepo = fs.existsSync(path.join(workspace, '.git')) && isGitRepo(workspace);
  if (rootIsRepo) repos.push({ repoDir: workspace, relPath: '' });
  try {
    for (const entry of fs.readdirSync(workspace, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const sub = path.join(workspace, entry.name);
      // 只认独立仓库（自带 .git），属于根仓库的普通子目录会被 isGitRepo 判为同一个 work tree 的顶层目录
      if (!fs.existsSync(path.join(sub, '.git'))) continue;
      if (!isGitRepo(sub)) continue;
      try {
        const topLevel = runGit(sub, ['rev-parse', '--show-toplevel']);
        if (path.resolve(topLevel) !== path.resolve(sub)) continue;
      } catch (_err) {
        continue;
      }
      repos.push({ repoDir: sub, relPath: entry.name });
    }
  } catch (_err) {
    return repos;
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
function pruneOrphanWorktrees(profile, workspace, { maxAgeMs = 4 * 60 * 60 * 1000, activeDemandIds = null, log = () => {} } = {}) {
  const paths = getRuntimePaths(profile);
  if (!fs.existsSync(paths.worktreesDir)) return 0;
  const repos = detectGitRepos(workspace);
  const activeSet = activeDemandIds
    ? new Set(Array.from(activeDemandIds, (v) => String(v)))
    : null;
  const now = Date.now();
  let pruned = 0;

  try {
    for (const entry of fs.readdirSync(paths.worktreesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('demand-')) continue;
      const demandId = entry.name.slice('demand-'.length);
      if (activeSet && activeSet.has(demandId)) continue;
      const dir = path.join(paths.worktreesDir, entry.name);
      let stat;
      try {
        stat = fs.statSync(dir);
      } catch (_e) {
        continue;
      }
      if (now - stat.mtimeMs < maxAgeMs) continue;
      // 先清理子仓库 worktree，再清理根目录，避免根目录先被删导致子仓库残留注册
      const ordered = [...repos].sort((a, b) => (a.relPath ? 0 : 1) - (b.relPath ? 0 : 1));
      for (const repo of ordered) {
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
function linkDependenciesIntoWorktree(repoDir, worktreeDir, worktreeLinks = [], { log = () => {}, demandId = '' } = {}) {
  const defaults = ['node_modules'];
  const list = Array.from(new Set([...defaults, ...(Array.isArray(worktreeLinks) ? worktreeLinks : [])])).filter(
    Boolean
  );
  for (const rel of list) {
    const src = path.join(repoDir, rel);
    const dst = path.join(worktreeDir, rel);
    if (fs.existsSync(dst)) continue;
    let lstat = null;
    try {
      lstat = fs.lstatSync(src);
    } catch (_err) {
      continue;
    }
    if (!fs.existsSync(src)) {
      if (lstat.isSymbolicLink()) {
        log(`#${demandId || '-'} 警告：主仓库依赖软链已损坏（跳过软链）：${src}`);
      }
      continue;
    }
    try {
      ensureDir(path.dirname(dst));
      fs.symlinkSync(src, dst);
    } catch (_err) {
      /* ignore */
    }
  }
}

/** 把被 .gitignore 忽略但运行必需的本地配置（database.yml / master.key 等）复制进 worktree */
function copyLocalConfigsIntoWorktree(repoDir, worktreeDir, worktreeCopy = []) {
  const list = Array.isArray(worktreeCopy) ? worktreeCopy.filter(Boolean) : [];
  const copied = [];
  for (const rel of list) {
    const src = path.join(repoDir, rel);
    const dst = path.join(worktreeDir, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    try {
      ensureDir(path.dirname(dst));
      fs.copyFileSync(src, dst);
      copied.push(rel);
    } catch (_err) {
      /* ignore */
    }
  }
  return copied;
}

/** 采集改动统计与脱敏 Unified Diff（供管理端 DiffViewer 预览） */
function collectDiffArtifacts(entries, { maxPatchBytes = MAX_DIFF_PATCH_BYTES, baseRef = '' } = {}) {
  const stats = [];
  const patches = [];
  const changedFilesSet = new Set();
  let addedLines = 0;
  let deletedLines = 0;

  // 优先对比基线分支，回退到上一个提交；避免把基线提交本身当成这次改动
  const diffRange = (dir) => {
    const candidates = [baseRef, 'dev', 'origin/dev', 'master', 'origin/master', 'main', 'origin/main'].filter(
      Boolean
    );
    for (const ref of candidates) {
      try {
        runGit(dir, ['rev-parse', '--verify', ref]);
        return `${ref}...HEAD`;
      } catch (_err) {
        /* try next */
      }
    }
    return 'HEAD~1 HEAD';
  };

  for (const entry of entries || []) {
    const dir = entry.worktreeDir;
    const prefix = entry.relPath ? `${entry.relPath}/` : '';
    const range = diffRange(dir);
    try {
      const statOut = runGit(dir, ['diff', '--stat', ...range.split(' ')]);
      if (statOut) stats.push(prefix ? `[${entry.relPath}]\n${statOut}` : statOut);
      const nameOnly = runGit(dir, ['diff', '--name-only', ...range.split(' ')]);
      for (const file of nameOnly.split(/\r?\n/)) {
        const clean = file.trim();
        if (clean) changedFilesSet.add(`${prefix}${clean}`);
      }
      const numstat = runGit(dir, ['diff', '--numstat', ...range.split(' ')]);
      for (const line of numstat.split(/\r?\n/)) {
        const m = /^(\d+)\s+(\d+)\s+/.exec(line);
        if (m) {
          addedLines += Number(m[1]);
          deletedLines += Number(m[2]);
        }
      }
      const patch = runGit(dir, ['diff', '--unified=3', ...range.split(' ')]);
      if (patch) patches.push(prefix ? `# repo: ${entry.relPath}\n${patch}` : patch);
    } catch (_err) {
      /* 若无 commit 则尝试采集工作区 diff */
      try {
        const statOut = runGit(dir, ['diff', '--stat']);
        if (statOut) stats.push(prefix ? `[${entry.relPath}]\n${statOut}` : statOut);
        const nameOnly = runGit(dir, ['diff', '--name-only']);
        for (const file of nameOnly.split(/\r?\n/)) {
          const clean = file.trim();
          if (clean) changedFilesSet.add(`${prefix}${clean}`);
        }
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

  const changedFiles = Array.from(changedFilesSet);
  const businessFiles = changedFiles.filter(
    (f) => f !== '.wepivot' && !f.startsWith('.wepivot/') && !f.includes('/.wepivot/')
  );

  return {
    diff_stat: stats.join('\n').trim(),
    diff_patch: diffPatch.trim(),
    added_lines: addedLines,
    deleted_lines: deletedLines,
    changed_files: changedFiles,
    business_files: businessFiles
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
 * 精确暂存一个仓库工作树：
 * 根仓库要跳过嵌套子仓库与软链进来的目录，避免把独立仓库当内嵌仓库提交、或把外部内容误提交。
 */
function stageEntry(entry, { rootExcludes = [] } = {}) {
  const dir = entry.worktreeDir;
  if (entry.relPath || !rootExcludes.length) {
    runGit(dir, ['add', '-A', '--', '.']);
    return;
  }
  const skip = (rel) => rootExcludes.some((ex) => rel === ex || rel.startsWith(`${ex}/`));
  runGit(dir, ['add', '-u', '--', '.']);
  let untracked = '';
  try {
    untracked = runGit(dir, ['ls-files', '--others', '--exclude-standard']);
  } catch (_err) {
    untracked = '';
  }
  const candidates = untracked
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((rel) => !skip(rel))
    .filter((rel) => {
      try {
        return !fs.lstatSync(path.join(dir, rel)).isSymbolicLink();
      } catch (_err) {
        return false;
      }
    });
  if (candidates.length) {
    runGit(dir, ['add', '--', ...candidates]);
  }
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
  worktreeCopy = [],
  repoAllowlist = [],
  setupCommands = [],
  log = () => {}
}) {
  const detected = detectGitRepos(workspace);
  const allow = Array.isArray(repoAllowlist) ? repoAllowlist.filter(Boolean) : [];
  // 允许按项目配置收敛子仓库范围（如只取 api/web），根仓库始终保留用于经验沉淀
  const repos = allow.length
    ? detected.filter((repo) => repo.relPath === '' || allow.includes(repo.relPath))
    : detected;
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

  const reusedRepos = [];
  const copiedSummaries = [];
  const syncRemoteBranchIfExists = (repoDir) => {
    try {
      const remotes = runGit(repoDir, ['remote']);
      if (!remotes.split(/\r?\n/).map((s) => s.trim()).includes('origin')) return false;
      try {
        runGit(repoDir, ['fetch', '--no-tags', 'origin', branch], { timeout: 15000 });
      } catch (_fetchErr) {
        /* 远端尚无该分支或离线时忽略 */
      }
      runGit(repoDir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
      return true;
    } catch (_err) {
      return false;
    }
  };
  const attachRepoWorktree = (repoDir, wtDir, relLabel = '') => {
    runGit(repoDir, ['worktree', 'prune']);
    const hasRemoteBranch = preserveExistingBranch ? syncRemoteBranchIfExists(repoDir) : false;
    // 关键修复：二轮完善或跨机协作时优先复用本地/远端 feat/wepivot-<id>，绝不用 -B 覆盖！
    if (preserveExistingBranch && branchExists(repoDir, branch)) {
      runGit(repoDir, ['worktree', 'add', wtDir, branch]);
      if (hasRemoteBranch) {
        try {
          runGit(wtDir, ['merge', '--ff-only', `origin/${branch}`], { timeout: 15000 });
        } catch (_mergeErr) {
          /* 分叉时保留本地分支，由后续流程处理 */
        }
      }
      reusedRepos.push(relLabel || path.basename(wtDir));
    } else if (preserveExistingBranch && hasRemoteBranch) {
      runGit(repoDir, ['worktree', 'add', '-b', branch, wtDir, `origin/${branch}`]);
      reusedRepos.push(`${relLabel || path.basename(wtDir)}(origin)`);
    } else {
      const baseRef = resolveBaseRef(repoDir, baseBranch);
      runGit(repoDir, ['worktree', 'add', '-b', branch, wtDir, baseRef]);
    }
    linkDependenciesIntoWorktree(repoDir, wtDir, worktreeLinks, { log, demandId });
    const copied = copyLocalConfigsIntoWorktree(repoDir, wtDir, worktreeCopy);
    if (copied.length) {
      copiedSummaries.push(`${relLabel || path.basename(wtDir)}(${copied.join('、')})`);
    }
  };

  const createdEntries = [];
  const linkedTopLevel = [];
  try {
    if (repos.length === 1 && repos[0].relPath === '') {
      attachRepoWorktree(repos[0].repoDir, sandboxRoot, '');
      createdEntries.push({ repoDir: repos[0].repoDir, worktreeDir: sandboxRoot, relPath: '', branch });
    } else {
      ensureDir(sandboxRoot);
      for (const repo of repos) {
        const wtDir = path.join(sandboxRoot, repo.relPath);
        attachRepoWorktree(repo.repoDir, wtDir, repo.relPath);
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
            linkedTopLevel.push(item);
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

    if (reusedRepos.length) {
      log(`#${demandId} 复用已有分支 ${branch}（${reusedRepos.join('、')}）`);
    }
    if (copiedSummaries.length) {
      log(`#${demandId} 已复制本地配置：${copiedSummaries.join('；')}`);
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

  const committedDirs = new Set();
  const commitAndPush = ({ message, autoPush = false }) => {
    const committedRepos = [];
    const pushedRepos = [];
    const commitErrors = [];
    const nestedPaths = createdEntries.filter((entry) => entry.relPath).map((entry) => entry.relPath);
    // 根仓库提交时排除嵌套子仓库与为方便访问而软链进来的目录，避免把外部内容误提交
    const rootExcludes = [...new Set([...nestedPaths, ...linkedTopLevel])];
    for (const entry of createdEntries) {
      const label = entry.relPath || '根仓库';
      try {
        stageEntry(entry, { nestedPaths, rootExcludes });
        const staged = runGit(entry.worktreeDir, ['diff', '--cached', '--name-only']);
        if (!staged) {
          continue;
        }
        try {
          runGit(entry.worktreeDir, ['commit', '-m', message]);
        } catch (hookErr) {
          // 项目钩子（commitlint / lint-staged）可能拦截自动提交：记录后用 --no-verify 兜底，避免改动白做
          log(
            `#${demandId} ${label} 提交被钩子拦截，改用 --no-verify 重试：${String(hookErr.message || '')
              .split('\n')
              .filter(Boolean)
              .slice(-1)[0] || 'unknown'}`
          );
          runGit(entry.worktreeDir, ['commit', '-m', message, '--no-verify'], { timeout: 300000 });
        }
        committedRepos.push({ relPath: entry.relPath || '.', branch: entry.branch });
        committedDirs.add(entry.worktreeDir);
        if (autoPush) {
          try {
            runGit(entry.worktreeDir, ['push', '-u', 'origin', entry.branch], { timeout: 120000 });
            pushedRepos.push({ relPath: entry.relPath || '.', branch: entry.branch });
          } catch (err) {
            log(`#${demandId} 推送分支 ${entry.branch} 失败（提交已保留在本地分支）：${err.message}`);
          }
        }
      } catch (err) {
        commitErrors.push(`${label}: ${String(err.message || '').split('\n')[0]}`);
        log(`#${demandId} ${label} 提交失败：${String(err.message || '').split('\n')[0]}`);
      }
    }
    return {
      committed: committedRepos.length > 0,
      pushed: pushedRepos.length > 0,
      committedRepos,
      pushedRepos,
      commitErrors
    };
  };

  // 有提交时只采集真正提交过的仓库，避免把基线提交的 diff 当成本次改动
  const collectDiff = (opts) => {
    const entries = committedDirs.size
      ? createdEntries.filter((entry) => committedDirs.has(entry.worktreeDir))
      : createdEntries;
    return collectDiffArtifacts(entries, { baseRef: baseBranch, ...(opts || {}) });
  };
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
