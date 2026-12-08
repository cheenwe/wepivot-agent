// 平台规则同步：连接后的第一步——拉取 /instructions.md 与 /spec 并本地缓存
// 后续分析、实施都以该规则为准（MCP initialize 会直接注入，任务卡片也会提示）
'use strict';

const fs = require('fs');
const path = require('path');
const { HOME_DIR, ensureDir } = require('./config');

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;

function rulesDir(profile) {
  return path.join(HOME_DIR, 'rules', String(profile || 'default').replace(/[^\w.-]+/g, '_'));
}

function paths(profile) {
  const dir = rulesDir(profile);
  return {
    dir,
    instructions: path.join(dir, 'instructions.md'),
    spec: path.join(dir, 'spec.json'),
    meta: path.join(dir, 'meta.json')
  };
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_err) {
    return null;
  }
}

/** 拉取并覆盖缓存，返回 { meta, instructions, spec } */
async function refreshRules(cfg, api) {
  const p = paths(cfg.name);
  ensureDir(p.dir);
  const [instructions, spec] = await Promise.all([api.getInstructions(), api.getSpec()]);
  if (!instructions || typeof instructions !== 'string') {
    throw new Error('平台未返回规则文本（instructions.md）');
  }

  fs.writeFileSync(p.instructions, instructions, 'utf8');
  fs.writeFileSync(p.spec, `${JSON.stringify(spec || {}, null, 2)}\n`, 'utf8');
  const meta = {
    profile: cfg.name,
    domain: cfg.domain,
    fetched_at: new Date().toISOString(),
    instructions_length: instructions.length,
    spec_version: (spec && spec.version) || ''
  };
  fs.writeFileSync(p.meta, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  return { meta, instructions, spec };
}

/** 读取本地缓存（不存在则返回 null） */
function loadCachedRules(profile) {
  const p = paths(profile);
  let instructions = '';
  try {
    instructions = fs.readFileSync(p.instructions, 'utf8');
  } catch (_err) {
    instructions = '';
  }
  const meta = readJsonSafe(p.meta);
  const spec = readJsonSafe(p.spec);
  if (!instructions && !meta) return null;
  return { meta: meta || {}, instructions, spec: spec || null, dir: p.dir };
}

function isStale(meta, ttlMs = DEFAULT_TTL_MS) {
  if (!meta || !meta.fetched_at) return true;
  return Date.now() - new Date(meta.fetched_at).getTime() > ttlMs;
}

/** 确保规则存在且不过期：有缓存且新鲜直接返回；否则拉取 */
async function ensureRules(cfg, api, { force = false, ttlMs = DEFAULT_TTL_MS } = {}) {
  const cached = loadCachedRules(cfg.name);
  if (!force && cached && !isStale(cached.meta, ttlMs)) {
    return { ...cached, refreshed: false };
  }
  try {
    const fresh = await refreshRules(cfg, api);
    return { ...fresh, dir: paths(cfg.name).dir, refreshed: true };
  } catch (err) {
    if (cached) return { ...cached, refreshed: false, error: err.message };
    throw err;
  }
}

module.exports = { paths, rulesDir, refreshRules, loadCachedRules, ensureRules, isStale };
