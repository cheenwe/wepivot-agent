// 配置：多连接（profiles）+ 按窗口绑定
// 解析优先级：--profile > 环境变量 WEPIVOT_PROFILE > 窗口绑定文件 > default_profile > 第一个 profile
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME_DIR = process.env.WEPIVOT_HOME || path.join(os.homedir(), '.wepivot');
const CONFIG_PATH = path.join(HOME_DIR, 'config.json');
const INBOX_ROOT = path.join(os.homedir(), 'workspace', 'ai', 'wepivot-agent', 'inbox');

const AUTO_DEFAULTS = {
  enabled: false,
  command: '',
  workspace: '',
  timeout_minutes: 20
};

// 自动实施：默认关闭，需人工开启；开启后会真实修改 workspace 内的代码
const AUTO_IMPL_DEFAULTS = {
  enabled: false,
  command: '',
  workspace: '',
  timeout_minutes: 60,
  max_attempts: 2,
  verify_commands: []
};

const SHARED_DEFAULTS = {
  default_profile: '',
  poll: { wait_seconds: 20, idle_backoff_ms: 1000, max_backoff_ms: 60000 },
  sync_interval_ms: 5 * 60 * 1000,
  stages: {
    analysis: 'pending_analysis,rejected',
    implementation: 'approved'
  },
  inbox_root: INBOX_ROOT
};

function expandHome(input) {
  if (!input) return input;
  return input.startsWith('~') ? path.join(os.homedir(), input.slice(1)) : input;
}

function deepMerge(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = deepMerge(base[key] || {}, value);
    } else if (value !== undefined && value !== null && value !== '') {
      out[key] = value;
    }
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_err) {
    return null;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function newProfile(name, seed = {}) {
  return {
    label: seed.label || name,
    domain: seed.domain || '',
    token: seed.token || '',
    project_uuid: seed.project_uuid || '',
    inbox_dir: seed.inbox_dir || path.join(INBOX_ROOT, name),
    dispatch: deepMerge({ command: '', open_editor: '' }, seed.dispatch || {}),
    auto_analysis: deepMerge(AUTO_DEFAULTS, seed.auto_analysis || {}),
    auto_implementation: deepMerge(AUTO_IMPL_DEFAULTS, seed.auto_implementation || {}),
    // 主动提醒：macOS 系统通知 + 编辑器内通知，同类提醒默认 10 分钟内只发一次
    notify: deepMerge({ desktop: true, min_interval_minutes: 10 }, seed.notify || {})
  };
}

// 兼容旧版单连接配置：domain/token 在根节点 → 迁移为 default profile
function normalizeRaw(raw) {
  const base = deepMerge(SHARED_DEFAULTS, {});
  if (!raw || typeof raw !== 'object') return { ...base, profiles: {} };
  if (raw.profiles && typeof raw.profiles === 'object') {
    return deepMerge(base, raw);
  }
  if (raw.domain || raw.token) {
    const legacy = { ...raw };
    const profile = newProfile(raw.profile_name || 'default', legacy);
    const rootShared = {
      poll: raw.poll,
      sync_interval_ms: raw.sync_interval_ms,
      stages: raw.stages,
      inbox_root: raw.inbox_root || INBOX_ROOT,
      default_profile: raw.profile_name || 'default'
    };
    return deepMerge(base, {
      ...rootShared,
      profiles: { [raw.profile_name || 'default']: profile }
    });
  }
  return deepMerge(base, raw);
}

function loadRaw() {
  return normalizeRaw(readJson(CONFIG_PATH));
}

/** 读取窗口绑定：项目内 wepivot.config.json / .wepivot/workspace.json / .vscode/settings.json */
function readWorkspaceProfile(workspaceDir) {
  const dir = workspaceDir || process.cwd();
  const files = [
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

function resolveProfileName(raw, { profile, workspace } = {}) {
  const explicit = profile || process.env.WEPIVOT_PROFILE || readWorkspaceProfile(workspace);
  if (explicit && raw.profiles[explicit]) return explicit;
  if (raw.default_profile && raw.profiles[raw.default_profile]) return raw.default_profile;
  const keys = Object.keys(raw.profiles);
  return keys[0] || '';
}

/**
 * 解析出「单个连接」的完整配置（对外统一用 cfg.name / cfg.domain / cfg.token ...）
 */
function loadConfig({ profile, workspace } = {}) {
  const raw = loadRaw();
  const name = resolveProfileName(raw, { profile, workspace });
  const found = raw.profiles[name];
  if (!found) {
    const err = new Error(
      `未找到连接配置${name ? `「${name}」` : ''}。可用配置：${Object.keys(raw.profiles).join(', ') || '（空）'}。
请执行：wepivot profile add --name <连接名> --domain <平台域名> --token <Token> --project-uuid <项目uuid>`
    );
    err.code = 'NO_PROFILE';
    throw err;
  }
  const cfg = deepMerge(
    {
      poll: raw.poll,
      sync_interval_ms: raw.sync_interval_ms,
      stages: raw.stages,
      inbox_root: raw.inbox_root,
      auto_analysis: AUTO_DEFAULTS,
      auto_implementation: AUTO_IMPL_DEFAULTS,
      notify: { desktop: true, min_interval_minutes: 10 }
    },
    found
  );
  cfg.name = name;
  cfg.label = cfg.label || name;
  cfg.inbox_dir = expandHome(cfg.inbox_dir);
  cfg.home_dir = HOME_DIR;
  cfg.config_path = CONFIG_PATH;
  cfg.available_profiles = Object.keys(raw.profiles);
  cfg.default_profile = raw.default_profile;
  return cfg;
}

function saveRaw(raw) {
  ensureDir(HOME_DIR);
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  return raw;
}

function addProfile({ name, domain, token, project_uuid, label, inbox_dir, setDefault = false, dispatch }) {
  if (!name) throw new Error('缺少配置名（--name）');
  const raw = loadRaw();
  const prev = raw.profiles[name] || {};
  raw.profiles[name] = deepMerge(newProfile(name, prev), {
    label: label || prev.label || name,
    domain: domain || prev.domain,
    token: token || prev.token,
    project_uuid: project_uuid || prev.project_uuid,
    inbox_dir: inbox_dir ? expandHome(inbox_dir) : prev.inbox_dir,
    dispatch: deepMerge(prev.dispatch || { command: '', open_editor: '' }, dispatch || {})
  });
  if (setDefault || !raw.default_profile) raw.default_profile = name;
  saveRaw(raw);
  return raw.profiles[name];
}

function setDefaultProfile(name) {
  const raw = loadRaw();
  if (!raw.profiles[name]) throw new Error(`配置「${name}」不存在`);
  raw.default_profile = name;
  saveRaw(raw);
}

function removeProfile(name) {
  const raw = loadRaw();
  delete raw.profiles[name];
  if (raw.default_profile === name) raw.default_profile = Object.keys(raw.profiles)[0] || '';
  saveRaw(raw);
}

/** 把窗口绑定到某个连接（写项目级 wepivot.config.json） */
function bindWorkspace(workspaceDir, profileName) {
  const dir = workspaceDir || process.cwd();
  const file = path.join(dir, 'wepivot.config.json');
  const current = readJson(file) || {};
  current.profile = profileName;
  fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  return file;
}

function listProfiles() {
  const raw = loadRaw();
  return Object.entries(raw.profiles).map(([name, item]) => ({
    name,
    label: item.label,
    domain: item.domain,
    project_uuid: item.project_uuid,
    inbox_dir: expandHome(item.inbox_dir),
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

module.exports = {
  SHARED_DEFAULTS,
  CONFIG_PATH,
  HOME_DIR,
  INBOX_ROOT,
  expandHome,
  ensureDir,
  loadConfig,
  loadRaw,
  saveRaw,
  addProfile,
  setDefaultProfile,
  removeProfile,
  bindWorkspace,
  readWorkspaceProfile,
  listProfiles,
  requireConfig,
  readJson
};
