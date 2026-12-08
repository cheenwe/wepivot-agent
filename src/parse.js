// 一键导入：从剪贴板 / 文本里自动解析 WePivot 连接参数（域名、Token、project_uuid、连接名）
'use strict';

const TOKEN_RE = /\b(wpat_[A-Za-z0-9]{16,})\b/;
const BEARER_RE = /Bearer\s+([A-Za-z0-9._-]{16,})/i;
const PROJECT_UUID_RE = /\b([0-9a-fA-F]{32})\b/;
const UUID_DASH_RE =
  /\b([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\b/;
const URL_RE = /https?:\/\/[^\s"'`<>，。；、）)】]+/i;

const DOMAIN_KEYS = ['domain', '服务地址', '接口地址', 'base url', 'baseurl', '地址', 'url'];
const TOKEN_KEYS = ['token', 'agent token', '请求头', 'authorization', '鉴权', '令牌'];
const UUID_KEYS = ['project_uuid', 'project uuid', 'projectuuid', '项目uuid', '项目 uuid', '项目id'];
const NAME_KEYS = ['name', '连接名', '配置名', 'profile'];
const LABEL_KEYS = ['label', '项目名称', '项目', '系统名称'];

function kvPairs(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^\s*[-*·]?\s*([\w\u4e00-\u9fa5 ]{2,24})\s*[:：=]\s*(.+?)\s*$/);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim().replace(/^["'`]|["'`]$/g, '');
    if (value) out[key] = value;
  }
  return out;
}

function pick(pairs, keys) {
  for (const key of keys) {
    if (pairs[key]) return pairs[key];
  }
  return '';
}

function cleanToken(value) {
  const text = String(value || '').trim();
  const bearer = text.match(BEARER_RE);
  if (bearer) return bearer[1].replace(/[",;，；)）]+$/, '').trim();
  return text
    .replace(/^(authorization|token|请求头)\s*[:：=]\s*/i, '')
    .replace(/[",;，；)）`]+$/, '')
    .trim();
}

function cleanDomain(value) {
  const text = String(value || '')
    .trim()
    .replace(/^[`"']+|[`"'，。；、)）】]+$/g, '');
  if (!text) return '';
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  return withScheme.replace(/\/+$/, '');
}

function normalizeUuid(value) {
  const text = String(value || '').replace(/[^0-9a-fA-F-]/g, '');
  const plain = text.replace(/-/g, '');
  return /^[0-9a-fA-F]{32}$/.test(plain) ? plain.toLowerCase() : '';
}

function slugifyName(input) {
  return String(input || '')
    .trim()
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 24);
}

/**
 * 解析一段粘贴文本，返回 { domain, token, project_uuid, name, label, missing }
 */
function parseConnectionText(text, overrides = {}) {
  const raw = String(text || '');
  const pairs = kvPairs(raw);

  const bearer = raw.match(BEARER_RE);
  const tokenMatch = raw.match(TOKEN_RE);
  const token = cleanToken(
    pick(pairs, TOKEN_KEYS) || (tokenMatch ? tokenMatch[1] : '') || (bearer ? bearer[1] : '')
  );

  const urlMatch = raw.match(URL_RE);
  const domain = cleanDomain(pick(pairs, DOMAIN_KEYS) || (urlMatch ? urlMatch[0] : ''));

  const pairUuid = pick(pairs, UUID_KEYS);
  const uuidMatch = pairUuid
    ? pairUuid.match(PROJECT_UUID_RE) || pairUuid.match(UUID_DASH_RE)
    : raw.match(PROJECT_UUID_RE) || raw.match(UUID_DASH_RE);
  const project_uuid = normalizeUuid(
    (uuidMatch && uuidMatch[1]) || pairUuid || ''
  );

  const label = String(overrides.label || pick(pairs, LABEL_KEYS) || '').trim();
  let name = slugifyName(overrides.name || pick(pairs, NAME_KEYS) || label);
  if (!name) name = project_uuid ? `proj-${project_uuid.slice(0, 12)}` : 'wepivot';

  const missing = [];
  if (!domain) missing.push('域名');
  if (!token) missing.push('Token');
  if (!project_uuid) missing.push('project_uuid');

  return { domain, token, project_uuid, name, label: label || name, missing, raw };
}

function readClipboard() {
  const { execFileSync } = require('child_process');
  try {
    if (process.platform === 'darwin') {
      return execFileSync('pbpaste', [], { encoding: 'utf8' });
    }
    if (process.platform === 'win32') {
      return execFileSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard'], {
        encoding: 'utf8'
      });
    }
    try {
      return execFileSync('wl-paste', [], { encoding: 'utf8' });
    } catch (_err) {
      return execFileSync('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8' });
    }
  } catch (err) {
    const e = new Error(`读取剪贴板失败：${err.message}`);
    e.code = 'NO_CLIPBOARD';
    throw e;
  }
}

module.exports = { parseConnectionText, readClipboard };
