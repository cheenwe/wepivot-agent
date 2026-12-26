// 三层配置加载器：
//   Layer 1: 全局配置 ~/.wepivot/config.json（default_profile, max_concurrent_agents, editor）
//   Layer 2: 独立 Profile ~/.wepivot/profiles/<name>.json（0600，原子写入，每项目一文件）
//   Layer 3: 项目仓库契约 <workspace>/.wepivot.json（可入 Git，无 Token，自动合并）
// 解析优先级：--profile > 环境变量 WEPIVOT_PROFILE > 窗口绑定文件 > default_profile > 第一个 profile
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  ensureDir,
  atomicWriteJson,
  readJsonSafe,
  safeProfileFilename,
  migrateLegacyConfig
} = require('./migrator');

const HOME_DIR = process.env.WEPIVOT_HOME || path.join(os.homedir(), '.wepivot');
const CONFIG_PATH = path.join(HOME_DIR, 'config.json');
const PROFILES_DIR = path.join(HOME_DIR, 'profiles');
const RUNTIME_DIR = path.join(HOME_DIR, 'runtime');
const INBOX_ROOT = path.join(os.homedir(), 'workspace', 'ai', 'wepivot-agent', 'inbox');

const AUTO_DEFAULTS = {
  enabled: false,
  command: '',
  workspace: '',
  model: '',
  fast_model: '',
  reasoning_model: '',
  fallback_models: [],
  timeout_minutes: 20,
  timeout_multiplier: 2,
  idle_timeout_minutes: 10
};

// 自动实施：默认关闭，需人工开启；启用 worktree 隔离后允许同项目多需求并行实施
const AUTO_IMPL_DEFAULTS = {
  enabled: false,
  command: '',
  workspace: '',
  model: '',
  fast_model: '',
  reasoning_model: '',
  fallback_models: [],
  base_branch: '',
  use_worktree: true,
  auto_push: false,
  auto_pr: false,
  worktree_links: [],
  worktree_copy: [],
  worktree_repos: [],
  setup_commands: [],
  timeout_minutes: 60,
  timeout_multiplier: 2,
  idle_timeout_minutes: 15,
  max_attempts: 2,
  max_verify_repairs: 2,
  verify_commands: []
};

const PIPELINE_ROLE_DEFAULTS = {
  enabled: false,
  agent: '',
  model: '',
  token: '',
  command: '',
  timeout_minutes: 15,
  auto_confirm: false
};

const DEFAULT_PIPELINE_ROLES = {
  analyst: { ...PIPELINE_ROLE_DEFAULTS, agent: 'cursor', timeout_minutes: 20 },
  coder: { ...PIPELINE_ROLE_DEFAULTS, agent: 'deepseek', timeout_minutes: 60 },
  qa: { ...PIPELINE_ROLE_DEFAULTS, agent: 'cursor', timeout_minutes: 15 },
  reviewer: { ...PIPELINE_ROLE_DEFAULTS, agent: 'gemini', timeout_minutes: 15 },
  releaser: { ...PIPELINE_ROLE_DEFAULTS, agent: 'trae', timeout_minutes: 10, auto_confirm: false },
  // 业务预审官：默认关闭；dry_run 默认开启（只做预审结论与建议标签，不自动批准）
  approver: { ...PIPELINE_ROLE_DEFAULTS, agent: 'cursor', timeout_minutes: 10, dry_run: true }
};

const SHARED_DEFAULTS = {
  default_profile: '',
  max_concurrent_agents: 3,
  max_concurrent_per_project: 2,
  daily_max_tokens: 0,
  daily_budget_usd: 0,
  editor: '',
  poll: { wait_seconds: 20, idle_backoff_ms: 1000, max_backoff_ms: 60000 },
  sync_interval_ms: 5 * 60 * 1000,
  stages: {
    analysis: 'pending_analysis,rejected',
    implementation: 'approved'
  },
  inbox_root: INBOX_ROOT
};

let migrationCheckedForHome = '';

function expandHome(input) {
  if (!input || typeof input !== 'string') return input;
  return input.startsWith('~') ? path.join(os.homedir(), input.slice(1)) : input;
}

function deepMerge(base, override) {
  const out = { ...(base || {}) };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = deepMerge(base && base[key] ? base[key] : {}, value);
    } else if (value !== undefined && value !== null && value !== '') {
      out[key] = value;
    }
  }
  return out;
}

function readJson(file) {
  return readJsonSafe(file);
}

function profilePath(name) {
  return path.join(PROFILES_DIR, `${safeProfileFilename(name)}.json`);
}

function profileRuntimeDir(name) {
  return path.join(RUNTIME_DIR, safeProfileFilename(name));
}

function newProfile(name, seed = {}) {
  const workspace = seed.workspace ||
    (seed.auto_implementation && seed.auto_implementation.workspace) ||
    (seed.auto_analysis && seed.auto_analysis.workspace) ||
    '';
  const defaultInbox = path.join(profileRuntimeDir(name), 'inbox');
  return {
    name,
    label: seed.label || name,
    domain: seed.domain || '',
    token: seed.token || '',
    keychain_account: seed.keychain_account || '',
    project_uuid: seed.project_uuid || '',
    workspace: workspace ? expandHome(workspace) : '',
    base_branch: seed.base_branch || '',
    max_tokens_per_task: Number(seed.max_tokens_per_task) > 0 ? Number(seed.max_tokens_per_task) : 0,
    max_concurrent_per_project:
      Number(seed.max_concurrent_per_project) > 0 ? Number(seed.max_concurrent_per_project) : 0,
    inbox_dir: seed.inbox_dir ? expandHome(seed.inbox_dir) : defaultInbox,
    dispatch: deepMerge({ command: '', open_editor: '' }, seed.dispatch || {}),
    auto_analysis: deepMerge(AUTO_DEFAULTS, seed.auto_analysis || {}),
    auto_implementation: deepMerge(AUTO_IMPL_DEFAULTS, seed.auto_implementation || {}),
    pipeline_roles: deepMerge(DEFAULT_PIPELINE_ROLES, seed.pipeline_roles || {}),
    notify: deepMerge({ desktop: true, min_interval_minutes: 360 }, seed.notify || {})
  };
}

function resolveRoleConfig(cfg, role) {
  const key = String(role || '').trim().toLowerCase();
  const base = (cfg && cfg.pipeline_roles && cfg.pipeline_roles[key]) || {};
  const merged = deepMerge(DEFAULT_PIPELINE_ROLES[key] || PIPELINE_ROLE_DEFAULTS, base);
  if (key === 'approver') {
    // approver 必须使用平台「仅人工审批」专用 Token：profile 配置优先，环境变量兜底，绝不复用主 Token
    if (!merged.token) merged.token = String(process.env.WEPIVOT_APPROVER_TOKEN || '').trim();
    if (!merged.command) {
      const analyst = (cfg && cfg.pipeline_roles && cfg.pipeline_roles.analyst) || {};
      if (analyst.command) {
        merged.command = analyst.command;
        if (!merged.agent && analyst.agent) merged.agent = analyst.agent;
      } else if (cfg && cfg.auto_analysis && cfg.auto_analysis.command) {
        merged.command = cfg.auto_analysis.command;
      }
    }
  } else {
    if (!merged.token && cfg && cfg.token) merged.token = cfg.token;
    if (!merged.command) {
      if (key === 'analyst' && cfg && cfg.auto_analysis && cfg.auto_analysis.command) {
        merged.command = cfg.auto_analysis.command;
        if (cfg.auto_analysis.enabled) merged.enabled = true;
      } else if (key === 'coder' && cfg && cfg.auto_implementation && cfg.auto_implementation.command) {
        merged.command = cfg.auto_implementation.command;
        if (cfg.auto_implementation.enabled) merged.enabled = true;
      }
    }
  }
  return merged;
}

function ensureMigrated() {
  if (migrationCheckedForHome === HOME_DIR) return { migrated: false, count: 0 };
  migrationCheckedForHome = HOME_DIR;
  return migrateLegacyConfig({
    homeDir: HOME_DIR,
    configPath: CONFIG_PATH,
    profilesDir: PROFILES_DIR,
    normalizeProfile: newProfile
  });
}

function readKeychainToken(account) {
  if (!account || process.platform !== 'darwin') return '';
  try {
    return execFileSync(
      'security',
      ['find-generic-password', '-s', 'wepivot-agent', '-a', String(account), '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }
    ).trim();
  } catch (_err) {
    return '';
  }
}

/** 读取全局配置 ~/.wepivot/config.json */
function loadGlobalConfig() {
  ensureMigrated();
  const raw = readJson(CONFIG_PATH) || {};
  const merged = deepMerge(SHARED_DEFAULTS, {
    default_profile: raw.default_profile,
    max_concurrent_agents: Number(raw.max_concurrent_agents) > 0 ? Number(raw.max_concurrent_agents) : 3,
    max_concurrent_per_project:
      Number(raw.max_concurrent_per_project) > 0 ? Number(raw.max_concurrent_per_project) : 2,
    daily_max_tokens: Number(raw.daily_max_tokens) > 0 ? Number(raw.daily_max_tokens) : 0,
    daily_budget_usd: Number(raw.daily_budget_usd) > 0 ? Number(raw.daily_budget_usd) : 0,
    editor: raw.editor,
    poll: raw.poll,
    sync_interval_ms: raw.sync_interval_ms,
    stages: raw.stages,
    inbox_root: raw.inbox_root,
    pipeline_roles: raw.pipeline_roles && typeof raw.pipeline_roles === 'object' ? raw.pipeline_roles : {}
  });
  return merged;
}

function saveGlobalConfig(globalCfg) {
  const clean = {
    default_profile: globalCfg.default_profile || '',
    max_concurrent_agents: Number(globalCfg.max_concurrent_agents) > 0 ? Number(globalCfg.max_concurrent_agents) : 3,
    max_concurrent_per_project:
      Number(globalCfg.max_concurrent_per_project) > 0 ? Number(globalCfg.max_concurrent_per_project) : 2,
    daily_max_tokens: Number(globalCfg.daily_max_tokens) > 0 ? Number(globalCfg.daily_max_tokens) : 0,
    daily_budget_usd: Number(globalCfg.daily_budget_usd) > 0 ? Number(globalCfg.daily_budget_usd) : 0,
    editor: globalCfg.editor || '',
    poll: globalCfg.poll || SHARED_DEFAULTS.poll,
    sync_interval_ms: globalCfg.sync_interval_ms || SHARED_DEFAULTS.sync_interval_ms,
    stages: globalCfg.stages || SHARED_DEFAULTS.stages,
    inbox_root: globalCfg.inbox_root || SHARED_DEFAULTS.inbox_root
  };
  if (globalCfg.pipeline_roles && typeof globalCfg.pipeline_roles === 'object' && Object.keys(globalCfg.pipeline_roles).length) {
    clean.pipeline_roles = globalCfg.pipeline_roles;
  }
  atomicWriteJson(CONFIG_PATH, clean, 0o600);
  return clean;
}

/** 读取所有独立 Profile 文件 (~/.wepivot/profiles/*.json) */
function loadAllProfilesMap() {
  ensureMigrated();
  const map = {};
  if (!fs.existsSync(PROFILES_DIR)) return map;
  for (const entry of fs.readdirSync(PROFILES_DIR)) {
    if (!entry.endsWith('.json')) continue;
    const file = path.join(PROFILES_DIR, entry);
    const data = readJson(file);
    if (!data || typeof data !== 'object') continue;
    const name = data.name || entry.replace(/\.json$/i, '');
    map[name] = newProfile(name, data);
  }
  return map;
}

function saveProfileFile(name, profileData) {
  ensureMigrated();
  const normalized = newProfile(name, profileData);
  atomicWriteJson(profilePath(name), normalized, 0o600);
  return normalized;
}

function deleteProfileFile(name) {
  const file = profilePath(name);
  try {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch (_err) {
    /* ignore */
  }
}

/**
 * 兼容旧接口 loadRaw()/saveRaw()：返回 { ...global, profiles: { ... } }
 * 写入时自动拆分写入全局 config.json 与各个独立的 profiles/<name>.json（原子操作）
 */
function loadRaw() {
  const globalCfg = loadGlobalConfig();
  const profiles = loadAllProfilesMap();
  return { ...globalCfg, profiles };
}

function saveRaw(raw) {
  ensureMigrated();
  saveGlobalConfig(raw);
  const existing = new Set(Object.keys(loadAllProfilesMap()));
  const incoming = raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {};
  for (const [name, data] of Object.entries(incoming)) {
    saveProfileFile(name, data);
    existing.delete(name);
  }
  for (const removed of existing) {
    deleteProfileFile(removed);
  }
  return loadRaw();
}

/** 读取 Layer 3 项目仓库契约：<workspace>/.wepivot.json（可入 Git，无 Token） */
function loadRepoContract(workspaceDir) {
  if (!workspaceDir) return null;
  const dir = expandHome(workspaceDir);
  const file = path.join(dir, '.wepivot.json');
  const json = readJson(file);
  if (!json || typeof json !== 'object') return null;
  // 安全过滤：仓库契约禁止注入 token / keychain_account
  const { token: _t, keychain_account: _k, ...safe } = json;
  return { ...safe, _contract_path: file };
}

function mergeRepoContract(cfg, contract) {
  if (!contract) return cfg;
  const out = { ...cfg };
  if (!out.project_uuid && contract.project_uuid) {
    out.project_uuid = String(contract.project_uuid);
  }
  if (!out.base_branch && contract.base_branch) {
    out.base_branch = String(contract.base_branch);
  }
  if (contract.analysis && typeof contract.analysis === 'object') {
    out.auto_analysis = {
      ...out.auto_analysis,
      timeout_minutes:
        contract.analysis.timeout_minutes !== undefined &&
        (!out.auto_analysis.timeout_minutes || out.auto_analysis.timeout_minutes === AUTO_DEFAULTS.timeout_minutes)
          ? Number(contract.analysis.timeout_minutes)
          : out.auto_analysis.timeout_minutes
    };
  }
  if (contract.implementation && typeof contract.implementation === 'object') {
    const repoVerify = Array.isArray(contract.implementation.verify_commands)
      ? contract.implementation.verify_commands.filter(Boolean)
      : [];
    const localVerify = Array.isArray(out.auto_implementation.verify_commands)
      ? out.auto_implementation.verify_commands.filter(Boolean)
      : [];
    out.auto_implementation = {
      ...out.auto_implementation,
      base_branch: out.auto_implementation.base_branch || out.base_branch || contract.base_branch || '',
      use_worktree:
        contract.implementation.use_worktree !== undefined
          ? Boolean(contract.implementation.use_worktree)
          : out.auto_implementation.use_worktree,
      verify_commands: localVerify.length ? localVerify : repoVerify,
      timeout_minutes:
        contract.implementation.timeout_minutes !== undefined &&
        (!out.auto_implementation.timeout_minutes ||
          out.auto_implementation.timeout_minutes === AUTO_IMPL_DEFAULTS.timeout_minutes)
          ? Number(contract.implementation.timeout_minutes)
          : out.auto_implementation.timeout_minutes,
      max_attempts:
        contract.implementation.max_attempts !== undefined &&
        out.auto_implementation.max_attempts === AUTO_IMPL_DEFAULTS.max_attempts
          ? Number(contract.implementation.max_attempts)
          : out.auto_implementation.max_attempts,
      timeout_multiplier:
        contract.implementation.timeout_multiplier !== undefined
          ? Number(contract.implementation.timeout_multiplier)
          : out.auto_implementation.timeout_multiplier,
      idle_timeout_minutes:
        contract.implementation.idle_timeout_minutes !== undefined
          ? Number(contract.implementation.idle_timeout_minutes)
          : out.auto_implementation.idle_timeout_minutes,
      auto_push:
        out.auto_implementation.auto_push || Boolean(contract.implementation.auto_push),
      auto_pr:
        out.auto_implementation.auto_pr || Boolean(contract.implementation.auto_pr),
      worktree_links:
        (out.auto_implementation.worktree_links && out.auto_implementation.worktree_links.length)
          ? out.auto_implementation.worktree_links
          : Array.isArray(contract.implementation.worktree_links)
            ? contract.implementation.worktree_links.filter(Boolean)
            : [],
      worktree_copy:
        (out.auto_implementation.worktree_copy && out.auto_implementation.worktree_copy.length)
          ? out.auto_implementation.worktree_copy
          : Array.isArray(contract.implementation.worktree_copy)
            ? contract.implementation.worktree_copy.filter(Boolean)
            : [],
      worktree_repos:
        (out.auto_implementation.worktree_repos && out.auto_implementation.worktree_repos.length)
          ? out.auto_implementation.worktree_repos
          : Array.isArray(contract.implementation.worktree_repos)
            ? contract.implementation.worktree_repos.filter(Boolean)
            : [],
      setup_commands:
        (out.auto_implementation.setup_commands && out.auto_implementation.setup_commands.length)
          ? out.auto_implementation.setup_commands
          : Array.isArray(contract.implementation.setup_commands)
            ? contract.implementation.setup_commands.filter(Boolean)
            : []
    };
  }
  if (contract.policy && typeof contract.policy === 'object') {
    out.policy = deepMerge(out.policy || {}, contract.policy);
  }
  const checklist = Array.isArray(contract.project_checklist)
    ? contract.project_checklist
    : Array.isArray(contract.checklist)
      ? contract.checklist
      : null;
  if (checklist) {
    out.project_checklist = checklist.map((item) => String(item || '').trim()).filter(Boolean);
  }
  const finalLocalVerify = Array.isArray(cfg.auto_implementation && cfg.auto_implementation.verify_commands)
    ? cfg.auto_implementation.verify_commands.filter(Boolean)
    : [];
  const finalRepoVerify =
    contract.implementation && Array.isArray(contract.implementation.verify_commands)
      ? contract.implementation.verify_commands.filter(Boolean)
      : [];
  out.verify_commands_source = finalLocalVerify.length
    ? 'profile'
    : finalRepoVerify.length
      ? '.wepivot.json'
      : 'none';
  out.repo_contract = contract._contract_path;
  return out;
}

/** 读取窗口绑定：.wepivot.json / wepivot.config.json / .wepivot/workspace.json / .vscode/settings.json */
function readWorkspaceProfile(workspaceDir) {
  const dir = workspaceDir || process.cwd();
  const files = [
    path.join(dir, '.wepivot.json'),
    path.join(dir, 'wepivot.config.json'),
    path.join(dir, '.wepivot', 'workspace.json'),
    path.join(dir, '.vscode', 'settings.json')
  ];
  for (const file of files) {
    const json = readJson(file);
    if (!json) continue;
    const value =
      json.profile ||
      json.wepivot?.profile ||
      json['wepivot.profile'] ||
      (json.connections && json.active);
    if (value && typeof value === 'string') return value;
  }
  return '';
}

function resolveWorkspaceProfileStrict(raw, workspaceDir) {
  const dir = workspaceDir ? path.resolve(expandHome(workspaceDir)) : path.resolve(process.cwd());
  const profiles = (raw && raw.profiles) || {};
  const explicit = readWorkspaceProfile(dir);
  if (explicit && profiles[explicit]) return explicit;
  const contract = loadRepoContract(dir);
  if (contract && contract.project_uuid) {
    for (const [name, item] of Object.entries(profiles)) {
      if (item.project_uuid && item.project_uuid === contract.project_uuid) return name;
    }
  }
  // 匹配工作区目录本身或其子目录（严禁兜底到 default_profile）
  let best = '';
  let bestLen = 0;
  for (const [name, item] of Object.entries(profiles)) {
    const ws = item.workspace || (item.auto_implementation && item.auto_implementation.workspace) || (item.auto_analysis && item.auto_analysis.workspace) || '';
    if (!ws) continue;
    const resolved = path.resolve(expandHome(ws));
    if (dir === resolved || dir.startsWith(`${resolved}${path.sep}`)) {
      if (resolved.length > bestLen) {
        best = name;
        bestLen = resolved.length;
      }
    }
  }
  return best;
}

function resolveProfileName(raw, { profile, workspace } = {}) {
  const explicit = profile || process.env.WEPIVOT_PROFILE || readWorkspaceProfile(workspace);
  if (explicit && raw.profiles[explicit]) return explicit;
  // 若工作区 .wepivot.json 指定了 project_uuid，按 project_uuid 自动匹配对应 Profile
  const contract = loadRepoContract(workspace || process.cwd());
  if (contract && contract.project_uuid) {
    for (const [name, item] of Object.entries(raw.profiles)) {
      if (item.project_uuid && item.project_uuid === contract.project_uuid) return name;
    }
  }
  if (raw.default_profile && raw.profiles[raw.default_profile]) return raw.default_profile;
  const keys = Object.keys(raw.profiles);
  return keys[0] || '';
}

/**
 * 合并全局共享 pipeline_roles（config.json）与单项目覆盖配置：
 * - 单项目显式配置了 token / command 时优先使用项目值
 * - 单项目未配置 token 且未配置 command（且未显式 override_disabled=true）时自动继承全局共享角色池，
 *   避免多项目重复填写 5 个岗位密钥与 CLI 命令
 */
function mergePipelineRoles(globalRoles = {}, profileRoles = {}) {
  const out = {};
  const keys = Array.from(
    new Set([
      ...Object.keys(DEFAULT_PIPELINE_ROLES),
      ...Object.keys(globalRoles || {}),
      ...Object.keys(profileRoles || {})
    ])
  );
  for (const key of keys) {
    const def = DEFAULT_PIPELINE_ROLES[key] || PIPELINE_ROLE_DEFAULTS;
    const g = (globalRoles && globalRoles[key]) || {};
    const p = (profileRoles && profileRoles[key]) || {};
    const merged = deepMerge(deepMerge(def, g), p);
    const hasOwnOverride = Boolean(p.token || p.command);
    if (!hasOwnOverride && p.override_disabled !== true && g.enabled === true) {
      merged.enabled = true;
      if (g.auto_confirm === true) merged.auto_confirm = true;
    }
    if (!hasOwnOverride && g.dry_run !== undefined) {
      // profile 经 newProfile 归一化后会带上角色默认 dry_run，需区分“默认值”与“项目显式覆盖”
      const dryRunExplicit =
        p.override_dry_run === true ||
        (p.dry_run !== undefined && g.dry_run !== undefined && p.dry_run !== def.dry_run);
      if (!dryRunExplicit) merged.dry_run = g.dry_run;
    }
    out[key] = merged;
  }
  return out;
}

/** 解析出单个连接的完整三层合并配置 */
function loadConfig({ profile, workspace } = {}) {
  const raw = loadRaw();
  const name = resolveProfileName(raw, { profile, workspace });
  const found = raw.profiles[name];
  if (!found) {
    const err = new Error(
      `未找到连接配置${name ? `「${name}」` : ''}。可用配置：${Object.keys(raw.profiles).join(', ') || '（空）'}。\n请执行：wepivot profile add --name <连接名> --domain <平台域名> --token <Token> --project-uuid <项目uuid>`
    );
    err.code = 'NO_PROFILE';
    throw err;
  }

  let cfg = deepMerge(
    {
      max_concurrent_agents: raw.max_concurrent_agents,
      daily_max_tokens: raw.daily_max_tokens,
      daily_budget_usd: raw.daily_budget_usd,
      editor: raw.editor,
      poll: raw.poll,
      sync_interval_ms: raw.sync_interval_ms,
      stages: raw.stages,
      inbox_root: raw.inbox_root,
      auto_analysis: AUTO_DEFAULTS,
      auto_implementation: AUTO_IMPL_DEFAULTS,
      pipeline_roles: DEFAULT_PIPELINE_ROLES,
      notify: { desktop: true, min_interval_minutes: 360 }
    },
    found
  );
  cfg.pipeline_roles = mergePipelineRoles(raw.pipeline_roles || {}, found.pipeline_roles || {});

  // 若未明文配置 token 但配置了 keychain_account，从 macOS Keychain 读取
  if (!cfg.token && cfg.keychain_account) {
    cfg.token = readKeychainToken(cfg.keychain_account);
  }

  const effectiveWorkspace = expandHome(
    cfg.workspace ||
      cfg.auto_implementation.workspace ||
      cfg.auto_analysis.workspace ||
      workspace ||
      ''
  );
  if (effectiveWorkspace) {
    cfg.workspace = effectiveWorkspace;
    if (!cfg.auto_analysis.workspace) cfg.auto_analysis.workspace = effectiveWorkspace;
    if (!cfg.auto_implementation.workspace) cfg.auto_implementation.workspace = effectiveWorkspace;
  }

  const contract = loadRepoContract(effectiveWorkspace);
  cfg = mergeRepoContract(cfg, contract);

  cfg.name = name;
  cfg.label = cfg.label || name;
  cfg.runtime_dir = profileRuntimeDir(name);
  cfg.inbox_dir = expandHome(cfg.inbox_dir || path.join(cfg.runtime_dir, 'inbox'));
  cfg.logs_dir = path.join(cfg.runtime_dir, 'logs');
  cfg.worktrees_dir = path.join(cfg.runtime_dir, 'worktrees');
  cfg.home_dir = HOME_DIR;
  cfg.config_path = CONFIG_PATH;
  cfg.profile_path = profilePath(name);
  cfg.available_profiles = Object.keys(raw.profiles);
  cfg.default_profile = raw.default_profile;
  return cfg;
}

function addProfile({
  name,
  domain,
  token,
  keychain_account,
  project_uuid,
  workspace,
  base_branch,
  label,
  inbox_dir,
  setDefault = false,
  dispatch
}) {
  if (!name) throw new Error('缺少配置名（--name）');
  const raw = loadRaw();
  const prev = raw.profiles[name] || {};
  const next = deepMerge(newProfile(name, prev), {
    name,
    label: label || prev.label || name,
    domain: domain || prev.domain,
    token: token || prev.token,
    keychain_account: keychain_account || prev.keychain_account,
    project_uuid: project_uuid || prev.project_uuid,
    workspace: workspace ? expandHome(workspace) : prev.workspace,
    base_branch: base_branch || prev.base_branch,
    inbox_dir: inbox_dir ? expandHome(inbox_dir) : prev.inbox_dir,
    dispatch: deepMerge(prev.dispatch || { command: '', open_editor: '' }, dispatch || {})
  });
  saveProfileFile(name, next);
  if (setDefault || !raw.default_profile) {
    saveGlobalConfig({ ...raw, default_profile: name });
  }
  return next;
}

function setDefaultProfile(name) {
  const raw = loadRaw();
  if (!raw.profiles[name]) throw new Error(`配置「${name}」不存在`);
  saveGlobalConfig({ ...raw, default_profile: name });
}

function removeProfile(name) {
  const raw = loadRaw();
  deleteProfileFile(name);
  delete raw.profiles[name];
  if (raw.default_profile === name) {
    saveGlobalConfig({ ...raw, default_profile: Object.keys(raw.profiles)[0] || '' });
  }
}

function bindWorkspace(workspaceDir, profileName) {
  const dir = workspaceDir || process.cwd();
  const file = path.join(dir, 'wepivot.config.json');
  const current = readJson(file) || {};
  current.profile = profileName;
  atomicWriteJson(file, current, 0o644);
  return file;
}

function listProfiles() {
  const raw = loadRaw();
  return Object.entries(raw.profiles).map(([name, item]) => ({
    name,
    label: item.label,
    domain: item.domain,
    project_uuid: item.project_uuid,
    workspace: expandHome(item.workspace || item.auto_implementation?.workspace || item.auto_analysis?.workspace || ''),
    inbox_dir: expandHome(item.inbox_dir || path.join(profileRuntimeDir(name), 'inbox')),
    profile_path: profilePath(name),
    is_default: raw.default_profile === name
  }));
}

function requireConfig(cfg) {
  if (!cfg.domain || !cfg.token) {
    const err = new Error(
      `连接「${cfg.name}」缺少域名或 Token。请执行：wepivot profile add --name ${cfg.name} --domain <平台域名> --token <Token>`
    );
    err.code = 'NO_CONFIG';
    throw err;
  }
  return cfg;
}

/** 备份进程启动/本地文件刷新时的原始本地配置，便于后台切回「遵循本机配置」时无损还原 */
function snapshotLocalConfig(cfg) {
  if (!cfg) return null;
  const clone = (obj) => JSON.parse(JSON.stringify(obj || {}));
  cfg._local_snapshot = {
    auto_analysis: clone(cfg.auto_analysis),
    auto_implementation: clone(cfg.auto_implementation),
    pipeline_roles: clone(cfg.pipeline_roles)
  };
  return cfg._local_snapshot;
}

/**
 * 将平台下发的 GET /api/open/agent/runtime_config 原地热应用到内存中的 cfg 对象：
 * - cli / model 为空时自动还原本地快照，不破坏用户本机默认配置
 * - 绝不触碰任何 Token 字段（Token 始终仅存本机 0600 配置文件）
 * @returns {{ changed: boolean, version: string, changedRoles: string[] }}
 */
function applyRemoteRuntimeConfig(cfg, remoteData) {
  if (!cfg || !remoteData || typeof remoteData !== 'object') {
    return { changed: false, version: '', changedRoles: [] };
  }
  const { normalizeCliKey, resolveCliPresetCommand } = require('../runner/model_router');
  if (!cfg._local_snapshot) snapshotLocalConfig(cfg);
  const snap = cfg._local_snapshot;
  const routing =
    remoteData.effective_role_routing && typeof remoteData.effective_role_routing === 'object'
      ? remoteData.effective_role_routing
      : {};
  const remotePolicy =
    remoteData.project_ai_policy && typeof remoteData.project_ai_policy === 'object'
      ? remoteData.project_ai_policy
      : {};

  const prevVersion = cfg._remote_config_version || '';
  const nextVersion = String(remoteData.version || '');
  const changedRoles = [];

  cfg.pipeline_roles = cfg.pipeline_roles || {};
  const roleKeys = ['analyst', 'coder', 'qa', 'reviewer', 'releaser', 'approver'];
  for (const roleKey of roleKeys) {
    const localRole = JSON.parse(JSON.stringify((snap.pipeline_roles && snap.pipeline_roles[roleKey]) || {}));
    const remoteRole = routing[roleKey] || {};
    const prevRole = cfg.pipeline_roles[roleKey] || {};
    const readOnly = ['analyst', 'reviewer', 'approver'].includes(roleKey);
    const nextRole = { ...localRole };

    if (remoteRole.enabled !== undefined && remoteRole.enabled !== null) {
      nextRole.enabled = Boolean(remoteRole.enabled);
    }
    const cliKey = normalizeCliKey(remoteRole.cli || '');
    if (cliKey) {
      const cmd = resolveCliPresetCommand(cliKey, { readOnly, localCfg: snap });
      if (cmd) {
        nextRole.cli = cliKey;
        nextRole.agent = cliKey === 'dsh' ? 'deepseek' : cliKey === 'cursor-agent' ? 'cursor' : cliKey === 'agy' ? 'antigravity' : cliKey;
        nextRole.command = cmd;
      }
    }
    if (typeof remoteRole.model === 'string' && remoteRole.model.trim()) {
      nextRole.model = remoteRole.model.trim();
    }
    if (Array.isArray(remoteRole.fallback_clis)) {
      nextRole.fallback_clis = remoteRole.fallback_clis.map(normalizeCliKey).filter(Boolean);
    }
    if (Array.isArray(remoteRole.fallback_models)) {
      nextRole.fallback_models = remoteRole.fallback_models.map((m) => String(m || '').trim()).filter(Boolean);
    }
    if (typeof remoteRole.deterministic === 'boolean') {
      nextRole.deterministic = remoteRole.deterministic;
    }
    if (typeof remoteRole.auto_confirm === 'boolean') {
      nextRole.auto_confirm = remoteRole.auto_confirm;
    }
    if (typeof remoteRole.dry_run === 'boolean') {
      nextRole.dry_run = remoteRole.dry_run;
    }
    if (Number(remoteRole.timeout_minutes) > 0) {
      nextRole.timeout_minutes = Number(remoteRole.timeout_minutes);
    }

    // 保留本机专属 Token（绝不让远端覆盖）
    if (prevRole.token || localRole.token) {
      nextRole.token = prevRole.token || localRole.token;
    }

    const roleChanged =
      prevRole.command !== nextRole.command ||
      prevRole.model !== nextRole.model ||
      prevRole.enabled !== nextRole.enabled ||
      JSON.stringify(prevRole.fallback_clis || []) !== JSON.stringify(nextRole.fallback_clis || []) ||
      JSON.stringify(prevRole.fallback_models || []) !== JSON.stringify(nextRole.fallback_models || []) ||
      prevRole.deterministic !== nextRole.deterministic ||
      prevRole.auto_confirm !== nextRole.auto_confirm ||
      prevRole.dry_run !== nextRole.dry_run;
    if (roleChanged) changedRoles.push(roleKey);
    cfg.pipeline_roles[roleKey] = nextRole;
  }

  // 同步 analyst -> auto_analysis，coder -> auto_implementation（留空则自动回到本机快照）
  const analystRemote = routing.analyst || {};
  const localAuto = JSON.parse(JSON.stringify(snap.auto_analysis || {}));
  const analystRole = cfg.pipeline_roles.analyst || {};
  cfg.auto_analysis = {
    ...localAuto,
    ...(analystRemote.enabled !== undefined ? { enabled: Boolean(analystRemote.enabled) } : {}),
    ...(normalizeCliKey(analystRemote.cli || '') && analystRole.command ? { command: analystRole.command } : {}),
    ...(typeof analystRemote.model === 'string' && analystRemote.model.trim() ? { model: analystRemote.model.trim() } : {}),
    ...(Array.isArray(analystRemote.fallback_clis) ? { fallback_clis: analystRole.fallback_clis || [] } : {}),
    ...(Array.isArray(analystRemote.fallback_models) ? { fallback_models: analystRole.fallback_models || [] } : {})
  };

  const coderRemote = routing.coder || {};
  const localImpl = JSON.parse(JSON.stringify(snap.auto_implementation || {}));
  const coderRole = cfg.pipeline_roles.coder || {};
  cfg.auto_implementation = {
    ...localImpl,
    ...(coderRemote.enabled !== undefined ? { enabled: Boolean(coderRemote.enabled) } : {}),
    ...(normalizeCliKey(coderRemote.cli || '') && coderRole.command ? { command: coderRole.command } : {}),
    ...(typeof coderRemote.model === 'string' && coderRemote.model.trim() ? { model: coderRemote.model.trim() } : {}),
    ...(Array.isArray(coderRemote.fallback_clis) ? { fallback_clis: coderRole.fallback_clis || [] } : {}),
    ...(Array.isArray(coderRemote.fallback_models) ? { fallback_models: coderRole.fallback_models || [] } : {})
  };

  const prevPolicyStr = JSON.stringify(cfg.remote_ai_policy || {});
  cfg.remote_ai_policy = { ...remotePolicy };
  const policyChanged = prevPolicyStr !== JSON.stringify(cfg.remote_ai_policy);

  cfg._remote_config_version = nextVersion;
  return {
    changed: changedRoles.length > 0 || policyChanged || (Boolean(nextVersion) && nextVersion !== prevVersion),
    version: nextVersion,
    changedRoles
  };
}

module.exports = {
  SHARED_DEFAULTS,
  AUTO_DEFAULTS,
  AUTO_IMPL_DEFAULTS,
  PIPELINE_ROLE_DEFAULTS,
  DEFAULT_PIPELINE_ROLES,
  mergePipelineRoles,
  resolveRoleConfig,
  snapshotLocalConfig,
  applyRemoteRuntimeConfig,
  CONFIG_PATH,
  PROFILES_DIR,
  RUNTIME_DIR,
  HOME_DIR,
  INBOX_ROOT,
  expandHome,
  ensureDir,
  atomicWriteJson,
  deepMerge,
  profilePath,
  profileRuntimeDir,
  loadGlobalConfig,
  saveGlobalConfig,
  loadRepoContract,
  loadConfig,
  loadRaw,
  saveRaw,
  saveProfileFile,
  addProfile,
  setDefaultProfile,
  removeProfile,
  bindWorkspace,
  readWorkspaceProfile,
  resolveWorkspaceProfileStrict,
  listProfiles,
  requireConfig,
  readJson,
  ensureMigrated
};
