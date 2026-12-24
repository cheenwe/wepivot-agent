// 主动提醒：关键节点写入提醒队列（编辑器读取后弹通知），并在 macOS 上发系统通知
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { ensureDir } = require('./config');

// 同类提醒的去重时间与被抑制次数统计，避免刷屏
const DEDUPE = new Map();
const SUPPRESSED = new Map();
const DEFAULT_MIN_INTERVAL_MINUTES = 360;

function alertsFile(profile) {
  const homeDir = process.env.WEPIVOT_HOME || path.join(os.homedir(), '.wepivot');
  return path.join(homeDir, `alerts-${profile}.jsonl`);
}

function platformDemandUrl(cfg, demandId) {
  const base = String((cfg && cfg.domain) || '').replace(/\/+$/, '');
  const projectUuid = String((cfg && cfg.project_uuid) || '').trim();
  if (!base || !projectUuid || demandId === undefined || demandId === null || demandId === '') return '';
  return `${base}/app/projects/${projectUuid}/board?feedback=${demandId}`;
}

// launchd 启动的守护进程 PATH 很精简，这里直接按常见安装位置解析 terminal-notifier
function resolveTerminalNotifier() {
  const candidates = [
    '/opt/homebrew/bin/terminal-notifier',
    '/usr/local/bin/terminal-notifier',
    '/opt/local/bin/terminal-notifier'
  ];
  return candidates.find((bin) => {
    try {
      return fs.existsSync(bin);
    } catch (_err) {
      return false;
    }
  }) || '';
}

// macOS：优先 terminal-notifier（支持点击直接打开平台需求），未安装则退回 osascript 系统通知
function desktopNotify(title, message, url) {
  if (process.platform !== 'darwin') return;
  const fallback = () => {
    const esc = (text) => String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    execFile(
      'osascript',
      ['-e', `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`],
      () => {
        /* 系统通知失败不影响主流程 */
      }
    );
  };

  const notifier = resolveTerminalNotifier();
  if (url && notifier) {
    const args = ['-title', String(title), '-message', String(message), '-sound', 'Glass', '-open', url];
    execFile(notifier, args, (err) => {
      if (err) fallback();
    });
    return;
  }
  fallback();
}

/**
 * 发一条提醒。level: info | warning | error
 * key + notify.min_interval_minutes（默认 360 分钟 / 6 小时）控制同类提醒频率，并持久化跨进程去重
 */
function sendAlert(cfg, alert) {
  const profile = cfg && cfg.name ? cfg.name : 'default';
  const level = alert.level || 'info';
  const title = alert.title || 'WePivot';
  const message = alert.message || '';
  const key = alert.key || `${level}:${title}:${alert.demand_id || ''}`;
  const notify = (cfg && cfg.notify) || {};
  const minMinutes = Math.max(
    Number(
      alert.cooldown_minutes !== undefined
        ? alert.cooldown_minutes
        : notify.min_interval_minutes !== undefined
          ? notify.min_interval_minutes
          : DEFAULT_MIN_INTERVAL_MINUTES
    ),
    0
  );
  const minMs = minMinutes * 60 * 1000;
  const now = Date.now();
  const dedupeKey = `${profile}::${key}`;
  const last = DEDUPE.get(dedupeKey) || 0;
  const suppressedInMem = (minMs && now - last < minMs) || (minMs && Boolean(recentAlert(profile, key, minMinutes)));
  if (suppressedInMem) {
    SUPPRESSED.set(dedupeKey, (SUPPRESSED.get(dedupeKey) || 0) + 1);
    return null;
  }
  const suppressedCount = SUPPRESSED.get(dedupeKey) || 0;
  SUPPRESSED.delete(dedupeKey);
  DEDUPE.set(dedupeKey, now);

  const record = {
    at: new Date(now).toISOString(),
    profile,
    level,
    title,
    message,
    demand_id: alert.demand_id || null,
    url: platformDemandUrl(cfg, alert.demand_id),
    key,
    ...(suppressedCount > 0 ? { suppressed_count: suppressedCount } : {})
  };

  try {
    ensureDir(path.dirname(alertsFile(record.profile)));
    fs.appendFileSync(alertsFile(record.profile), `${JSON.stringify(record)}\n`);
  } catch (_err) {
    /* 写提醒失败不影响调度 */
  }

  if (notify.desktop !== false) desktopNotify(title, message, record.url);
  return record;
}

function readAlerts(profile, { limit = 20 } = {}) {
  try {
    const raw = fs.readFileSync(alertsFile(profile), 'utf8').trim();
    if (!raw) return [];
    return raw
      .split('\n')
      .slice(-limit)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch (_err) {
          return null;
        }
      })
      .filter(Boolean)
      .reverse();
  } catch (_err) {
    return [];
  }
}

/**
 * 同类提醒在时间窗内是否已发过（跨进程生效：读 jsonl 历史）
 */
function recentAlert(profile, key, minutes = 360) {
  if (!key) return null;
  const windowMs = Math.max(Number(minutes) || 0, 0) * 60 * 1000;
  if (!windowMs) return null;
  const since = Date.now() - windowMs;
  const rows = readAlerts(profile, { limit: 200 });
  return rows.find((item) => item.key === key && Date.parse(item.at) >= since) || null;
}

module.exports = { sendAlert, readAlerts, recentAlert, alertsFile, DEFAULT_MIN_INTERVAL_MINUTES };
