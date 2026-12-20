// 多 Agent 岗位（analyst / coder / qa / reviewer / releaser / approver）CLI 管理命令
'use strict';

const {
  loadRaw,
  saveRaw,
  requireConfig,
  resolveRoleConfig,
  DEFAULT_PIPELINE_ROLES
} = require('../config');
const { WepivotApi } = require('../api');

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 12) return `${token.slice(0, 3)}***`;
  return `${token.slice(0, 8)}***${token.slice(-4)}`;
}

async function cmdRole(positional, flags, loadCfg) {
  const action = positional[1] || 'list';
  const cfg = loadCfg(flags);
  const validRoles = Object.keys(DEFAULT_PIPELINE_ROLES || { analyst: 1, coder: 1, qa: 1, reviewer: 1, releaser: 1, approver: 1 });

  if (action === 'list') {
    const rows = validRoles.map((role) => {
      const rc = resolveRoleConfig(cfg, role);
      const rawRole = (cfg.pipeline_roles && cfg.pipeline_roles[role]) || {};
      return {
        role,
        enabled: Boolean(rc.enabled),
        agent: rc.agent || '',
        model: rc.model || '',
        has_dedicated_token: Boolean(rawRole.token),
        token: maskToken(rc.token),
        command: rc.command || '',
        timeout_minutes: rc.timeout_minutes || 15,
        auto_confirm: Boolean(rc.auto_confirm),
        dry_run: Boolean(rc.dry_run)
      };
    });
    if (flags.json) {
      console.log(JSON.stringify({ profile: cfg.name, roles: rows }, null, 2));
      return;
    }
    console.log(`[${cfg.name}] 多 Agent 岗位配置（wepivot role set <role> ...）：`);
    for (const r of rows) {
      const stateStr = r.enabled ? 'ON ' : 'off';
      const tokStr =
        r.role === 'approver'
          ? r.token
            ? `${r.token}${r.has_dedicated_token ? ' (独立)' : ' (环境变量)'}`
            : '未配置 (需 approver 专用 Token)'
          : r.has_dedicated_token
            ? `${r.token} (独立)`
            : `${r.token || '-'} (回退根Token)`;
      console.log(
        `  ${r.role.padEnd(9)} [${stateStr}] agent=${(r.agent || '-').padEnd(9)} model=${(r.model || 'default').padEnd(18)} token=${tokStr}${r.command ? ` cmd="${r.command}"` : ''}${r.role === 'releaser' ? ` auto_confirm=${r.auto_confirm}` : ''}${r.role === 'approver' ? ` dry_run=${r.dry_run}` : ''}`
      );
    }
    return;
  }

  if (action === 'set') {
    const role = String(positional[2] || flags.role || '').trim().toLowerCase();
    if (!validRoles.includes(role)) {
      throw new Error(`无效角色「${role}」，可选：${validRoles.join(' / ')}`);
    }
    const raw = loadRaw();
    const profile = raw.profiles[cfg.name];
    profile.pipeline_roles = profile.pipeline_roles || {};
    const cur = { ...(profile.pipeline_roles[role] || {}) };
    if (flags.enable || flags.on) {
      cur.enabled = true;
      cur.override_disabled = false;
    }
    if (flags.disable || flags.off) {
      cur.enabled = false;
      // 标记项目级显式禁用，避免被全局共享角色池的 enabled=true 覆盖
      cur.override_disabled = true;
    }
    if (flags.agent) cur.agent = String(flags.agent).trim();
    if (flags.model !== undefined && flags.model !== true) cur.model = String(flags.model).trim();
    if (flags.token !== undefined && flags.token !== true) cur.token = String(flags.token).trim();
    if (flags.command !== undefined && flags.command !== true) cur.command = String(flags.command).trim();
    if (flags.timeout) cur.timeout_minutes = Math.max(Number(flags.timeout) || 15, 1);
    if (flags['auto-confirm'] === 'on' || flags['auto-confirm'] === true) cur.auto_confirm = true;
    if (flags['auto-confirm'] === 'off') cur.auto_confirm = false;
    const dryRunFlag = flags['dry-run'];
    if (dryRunFlag === 'on' || dryRunFlag === true || dryRunFlag === 'true') {
      cur.dry_run = true;
      cur.override_dry_run = true;
    }
    if (dryRunFlag === 'off' || dryRunFlag === 'false') {
      cur.dry_run = false;
      cur.override_dry_run = true;
    }
    profile.pipeline_roles[role] = cur;
    saveRaw(raw);
    const merged = resolveRoleConfig(loadCfg(flags), role);
    console.log(
      JSON.stringify(
        { ok: true, profile: cfg.name, role, config: { ...merged, token: maskToken(merged.token) } },
        null,
        2
      )
    );
    return;
  }

  if (action === 'test') {
    requireConfig(cfg);
    const results = [];
    for (const role of validRoles) {
      const rc = resolveRoleConfig(cfg, role);
      const token = rc.token || (role === 'approver' ? '' : cfg.token);
      try {
        const roleApi = new WepivotApi({ ...cfg, token });
        const ping = await roleApi.ping();
        const remoteRole = (ping && ping.agent && ping.agent.role) || (ping && ping.role) || 'unknown';
        results.push({
          role,
          ok: true,
          remote_role: remoteRole,
          token: maskToken(token),
          enabled: Boolean(rc.enabled)
        });
      } catch (err) {
        results.push({
          role,
          ok: false,
          error: role === 'approver' && !token ? '未配置 approver 专用 Token' : err.message,
          token: maskToken(token),
          enabled: Boolean(rc.enabled)
        });
      }
    }
    if (flags.json) {
      console.log(JSON.stringify({ profile: cfg.name, results }, null, 2));
      return;
    }
    for (const r of results) {
      console.log(
        `  ${r.ok ? '✓' : '✖'} ${r.role.padEnd(9)} token=${r.token} → ${r.ok ? `OK (平台角色: ${r.remote_role})` : `失败: ${r.error}`}`
      );
    }
    return;
  }

  throw new Error(`未知 role 子命令：${action}（支持 list / set / test）`);
}

function formatRolesSummary(cfg) {
  const roleKeys = Object.keys(DEFAULT_PIPELINE_ROLES || {});
  if (!roleKeys.length) return '';
  return roleKeys
    .map((r) => {
      const rc = resolveRoleConfig(cfg, r);
      const flag = rc.enabled && rc.command ? 'ON' : 'off';
      const tokTag =
        r === 'approver'
          ? rc.token
            ? rc.token !== cfg.token
              ? '独立Token'
              : '复用主Token(无效)'
            : '未配置Token'
          : rc.token && rc.token !== cfg.token
            ? '独立Token'
            : '共享Token';
      return `${r}:${flag}(${rc.agent || '-'},${tokTag})`;
    })
    .join(' | ');
}

module.exports = { cmdRole, formatRolesSummary };
