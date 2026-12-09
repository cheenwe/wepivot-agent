// 配置迁移器：将旧版单体 config.json（含 profiles 或根级 domain/token）
// 自动拆分为三层结构：全局 config.json + 独立 profiles/<name>.json (0600)
// 并保留 config.json.bak 备份，全部采用临时文件 + rename 原子写入
'use strict';

const fs = require('fs');
const path = require('path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function atomicWriteJson(filePath, data, mode = 0o600) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch (_err) {
    /* ignore chmod failure on non-POSIX */
  }
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return null;
  }
}

function safeProfileFilename(name) {
  const clean = String(name || 'default').trim().replace(/[^\w.-]+/g, '_');
  return clean || 'default';
}

/**
 * 检测旧版 config.json 是否包含 profiles 或单连接根级 domain/token，
 * 若检测到则自动迁移为 ~/.wepivot/profiles/<name>.json，并备份为 config.json.bak。
 */
function migrateLegacyConfig({ homeDir, configPath, profilesDir, normalizeProfile }) {
  if (!fs.existsSync(configPath)) return { migrated: false, count: 0 };

  const raw = readJsonSafe(configPath);
  if (!raw || typeof raw !== 'object') return { migrated: false, count: 0 };

  const hasEmbeddedProfiles = raw.profiles && typeof raw.profiles === 'object' && Object.keys(raw.profiles).length > 0;
  const hasLegacyRoot = Boolean(raw.domain || raw.token);
  if (!hasEmbeddedProfiles && !hasLegacyRoot) {
    return { migrated: false, count: 0 };
  }

  ensureDir(homeDir);
  ensureDir(profilesDir);

  // 备份原文件为 config.json.bak（若已有 .bak 则追加时间戳避免覆盖历史备份）
  const primaryBak = `${configPath}.bak`;
  const backupPath = fs.existsSync(primaryBak)
    ? `${configPath}.bak.${Date.now()}`
    : primaryBak;
  fs.copyFileSync(configPath, backupPath);
  try {
    fs.chmodSync(backupPath, 0o600);
  } catch (_err) {
    /* ignore */
  }

  const extracted = {};
  if (hasEmbeddedProfiles) {
    for (const [name, item] of Object.entries(raw.profiles)) {
      if (!item || typeof item !== 'object') continue;
      extracted[name] = normalizeProfile(name, item);
    }
  } else if (hasLegacyRoot) {
    const name = raw.profile_name || 'default';
    extracted[name] = normalizeProfile(name, raw);
  }

  let count = 0;
  for (const [name, profileData] of Object.entries(extracted)) {
    const target = path.join(profilesDir, `${safeProfileFilename(name)}.json`);
    if (!fs.existsSync(target)) {
      atomicWriteJson(target, profileData, 0o600);
      count += 1;
    }
  }

  // 重写精简后的全局 config.json（不含 profiles / token）
  const slimGlobal = {
    default_profile: raw.default_profile || Object.keys(extracted)[0] || '',
    max_concurrent_agents: Number(raw.max_concurrent_agents) > 0 ? Number(raw.max_concurrent_agents) : 3,
    editor: raw.editor || '',
    poll: raw.poll,
    sync_interval_ms: raw.sync_interval_ms,
    stages: raw.stages,
    inbox_root: raw.inbox_root
  };
  for (const key of Object.keys(slimGlobal)) {
    if (slimGlobal[key] === undefined) delete slimGlobal[key];
  }
  atomicWriteJson(configPath, slimGlobal, 0o600);

  return { migrated: true, count, backupPath };
}

module.exports = {
  ensureDir,
  atomicWriteJson,
  readJsonSafe,
  safeProfileFilename,
  migrateLegacyConfig
};
