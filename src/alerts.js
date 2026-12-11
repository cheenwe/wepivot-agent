// 主动提醒：关键节点写入提醒队列（编辑器读取后弹通知），并在 macOS 上发系统通知
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { ensureDir } = require('./config');

// 同类提醒的去重时间，避免刷屏
const DEDUPE = new Map();

function alertsFile(profile) {
  return path.join(os.homedir(), '.wepivot', `alerts-${profile}.jsonl`);
}

function desktopNotify(title, message) {
  if (process.platform !== 'darwin') return;
  const esc = (text) => String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  execFile(
    'osascript',
    ['-e', `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`],
    () => {
      /* 系统通知失败不影响主流程 */
    }
  );
}

/**
 * 发一条提醒。level: info | warning | error
 * key + notify.min_interval_minutes 控制同类提醒频率
 */
function sendAlert(cfg, alert) {
  const level = alert.level || 'info';
  const title = alert.title || 'WePivot';
  const message = alert.message || '';
  const key = alert.key || `${level}:${title}:${alert.demand_id || ''}`;
  const notify = (cfg && cfg.notify) || {};
  const minMs = Math.max(Number(notify.min_interval_minutes ?? 10), 0) * 60 * 1000;
  const last = DEDUPE.get(key) || 0;
  if (minMs && Date.now() - last < minMs) return null;
  DEDUPE.set(key, Date.now());

  const record = {
    at: new Date().toISOString(),
    profile: cfg && cfg.name ? cfg.name : 'default',
    level,
    title,
    message,
    demand_id: alert.demand_id || null,
    key
  };

  try {
    ensureDir(path.dirname(alertsFile(record.profile)));
    fs.appendFileSync(alertsFile(record.profile), `${JSON.stringify(record)}\n`);
  } catch (_err) {
    /* 写提醒失败不影响调度 */
  }

  if (notify.desktop !== false) desktopNotify(title, message);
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

module.exports = { sendAlert, readAlerts, recentAlert, alertsFile };
