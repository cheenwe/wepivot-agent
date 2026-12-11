// WePivot 任务代理 · 编辑器扩展（VS Code / Trae / Cursor / WorkBuddy 通用）
// 核心能力都在本地 wepivot-agent（无第三方依赖），本扩展负责：
//   1) 按「当前窗口」绑定连接（profile）与 Token
//   2) 自动写入本窗口 MCP 配置（.trae / .cursor / .vscode 三选一）
//   3) 启停该连接的后台监控、查看队列与日志
'use strict';

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const TOKEN_KEY_PREFIX = 'wepivot.token.';
let statusItem = null;
let timer = null;
let extContext = null;

/** 人工审批密钥在编辑器安全存储中的 key（按连接名区分） */
function approverKey(profile) {
  return `wepivot.approverToken.${profile}`;
}

/**
 * 读取人工审批密钥（approver 角色）：
 * 1) 设置项 wepivot.approverToken（可在设置界面直接改）
 * 2) 编辑器安全存储（「WePivot: 设置人工审批密钥」命令写入）
 */
async function getApproverToken(profile) {
  const fromSettings = String(
    vscode.workspace.getConfiguration('wepivot').get('approverToken') || ''
  ).trim();
  if (fromSettings) return fromSettings;
  if (!extContext || !extContext.secrets) return '';
  const stored = await extContext.secrets.get(approverKey(profile));
  return String(stored || '').trim();
}

function coreDir() {
  const cfg = vscode.workspace.getConfiguration('wepivot').get('coreDir');
  if (cfg && fs.existsSync(path.join(cfg, 'bin', 'wepivot.js'))) return cfg;
  const fallback = path.join(os.homedir(), 'workspace', 'ai', 'wepivot-agent');
  return fallback;
}

function binPath() {
  return path.join(coreDir(), 'bin', 'wepivot.js');
}

function workspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length ? folders[0].uri.fsPath : '';
}

function run(args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [binPath(), ...args],
      {
        cwd: cwd || workspaceRoot() || coreDir(),
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, ...(env || {}) }
      },
      (err, stdout, stderr) => resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' })
    );
  });
}

async function runJson(args, options) {
  const out = await run(args, options);
  try {
    return { ok: out.ok, data: JSON.parse(out.stdout), raw: out };
  } catch (_err) {
    return { ok: false, data: null, raw: out };
  }
}

// 平台看板地址：https://<域名>/app/projects/<project_uuid>/board?feedback=<id>
function platformBoardUrl(domain, projectUuid, demandId) {
  const base = String(domain || '').replace(/\/+$/, '');
  if (!base || !projectUuid) return '';
  return `${base}/app/projects/${projectUuid}/board?feedback=${demandId}`;
}

function resolveProfile() {
  const configured = vscode.workspace.getConfiguration('wepivot').get('profile');
  if (configured) return configured;
  const root = workspaceRoot();
  const candidates = [
    path.join(root, '.wepivot.json'),
    path.join(root, 'wepivot.config.json'),
    path.join(root, '.wepivot', 'workspace.json'),
    path.join(root, '.vscode', 'settings.json')
  ];
  for (const file of candidates) {
    try {
      const json = JSON.parse(fs.readFileSync(file, 'utf8'));
      const value =
        json.profile || (json.wepivot && json.wepivot.profile) || json['wepivot.profile'];
      if (value) return value;
    } catch (_err) {
      /* ignore */
    }
  }
  return '';
}

function editorKind() {
  const name = (vscode.env.appName || '').toLowerCase();
  if (name.includes('cursor')) return 'cursor';
  if (name.includes('trae')) return 'trae';
  return 'vscode';
}

function mcpConfigPath(kind) {
  const root = workspaceRoot();
  if (kind === 'cursor') return path.join(root, '.cursor', 'mcp.json');
  if (kind === 'trae') return path.join(root, '.trae', 'mcp.json');
  return path.join(root, '.vscode', 'mcp.json');
}

function rulesPath(kind) {
  const root = workspaceRoot();
  if (kind === 'cursor') return path.join(root, '.cursor', 'rules', 'wepivot.mdc');
  if (kind === 'trae') return path.join(root, '.trae', 'rules', 'wepivot.md');
  return path.join(root, 'AGENTS.md');
}

function writeMcpConfig(profile) {
  const root = workspaceRoot();
  if (!root) return '';
  const kind = editorKind();
  const file = mcpConfigPath(kind);
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_err) {
    current = {};
  }
  const args = [binPath(), 'mcp'];
  if (profile) args.push('--profile', profile);
  if (root) args.push('--project', root);
  current.mcpServers = current.mcpServers || {};
  current.mcpServers.wepivot = {
    command: process.execPath,
    args,
    env: { WEPIVOT_HOME: path.join(os.homedir(), '.wepivot') }
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, 'utf8');

  const rules = rulesPath(kind);
  const template = path.join(coreDir(), 'templates', 'agent-rules.md');
  try {
    fs.mkdirSync(path.dirname(rules), { recursive: true });
    const body = fs.readFileSync(template, 'utf8');
    if (path.basename(rules) === 'AGENTS.md' && fs.existsSync(rules)) {
      const old = fs.readFileSync(rules, 'utf8');
      if (!old.includes('WePivot 任务代理')) fs.writeFileSync(rules, `${old}\n${body}\n`, 'utf8');
    } else {
      fs.writeFileSync(rules, body, 'utf8');
    }
  } catch (_err) {
    /* 规则文件失败不影响主流程 */
  }
  return file;
}

async function bindProfileToWindow(profile) {
  await vscode.workspace
    .getConfiguration('wepivot')
    .update('profile', profile, vscode.ConfigurationTarget.Workspace);
  const writeMcp = vscode.workspace.getConfiguration('wepivot').get('writeMcpConfig');
  return writeMcp ? writeMcpConfig(profile) : '';
}

async function startMonitor(profile) {
  if (!profile) return;
  const out = await run(['daemon', '--profile', profile]);
  if (!out.ok) {
    vscode.window.showErrorMessage(`WePivot 监控启动失败：${out.stderr || out.stdout}`);
  }
}

async function stopMonitor(profile) {
  if (!profile) return;
  await run(['daemon', '--stop', '--profile', profile]);
}

async function fetchStatus(profile) {
  const args = ['status', '--json'];
  if (profile) args.push('--profile', profile);
  const res = await runJson(args);
  return res.data;
}

function formatTokensShort(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 1000000) return `${(num / 1000000).toFixed(2)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function formatDurationShort(ms) {
  const val = Math.max(0, Math.round(Number(ms) || 0));
  if (!val) return '0s';
  const sec = Math.round(val / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem ? `${rem}s` : ''}`;
}

async function updateBadge() {
  if (!tasksViewRef) return;
  const res = await runJson(['status', '--all', '--json']);
  const list = Array.isArray(res.data) ? res.data : [];
  const pending = list.reduce((sum, item) => sum + (item.queue_pending || 0), 0);
  const autoOn = list.filter((item) => item.auto_analysis && item.auto_analysis.enabled).length;
  const activeProfile = resolveProfile();
  const activeItem = list.find((item) => item.profile === activeProfile) || list[0];
  const finops = activeItem && activeItem.finops ? activeItem.finops : null;
  tasksViewRef.badge = pending
    ? { value: pending, tooltip: `${pending} 个待处理任务` }
    : undefined;
  const parts = [];
  if (finops) {
    parts.push(`今日 ${formatTokensShort(finops.total_tokens)} tok`);
    if (finops.avg_duration_ms > 0) parts.push(`均耗 ${formatDurationShort(finops.avg_duration_ms)}`);
    if (finops.budget_exceeded) parts.push('预算熔断');
  }
  if (autoOn) parts.push(`自动分析(${autoOn})`);
  tasksViewRef.description = parts.join(' · ');
}

async function refreshStatus() {
  if (!statusItem) return;
  const profile = resolveProfile();
  if (!profile) {
    statusItem.text = '$(radio-tower) WePivot: 未绑定连接';
    statusItem.tooltip = '点击配置当前窗口连接';
    statusItem.command = 'wepivot.setup';
    return;
  }
  const data = await fetchStatus(profile);
  if (!data) {
    statusItem.text = `$(warning) WePivot: ${profile}（状态不可用）`;
    return;
  }
  const running = data.daemon_running ? '$(pulse)' : '$(circle-slash)';
  const heartbeatAt = Date.parse(data.heartbeat_at || '') || 0;
  const heartbeatAgeMin = heartbeatAt ? Math.round((Date.now() - heartbeatAt) / 60000) : -1;
  // daemon 声称在跑、但心跳已经落后，说明卡住或断网了，要显性提示
  const stale = data.daemon_running && (heartbeatAgeMin < 0 || heartbeatAgeMin > 5);
  const finops = data.finops || {};
  const budgetExceeded = Boolean(finops.budget_exceeded);
  statusItem.text = `${stale || budgetExceeded ? '$(warning)' : running} WePivot ${profile} · ${data.queue_pending ?? 0}${
    budgetExceeded
      ? ' · BUDGET_EXCEEDED'
      : stale
        ? ` · 心跳 ${heartbeatAgeMin < 0 ? '无' : `${heartbeatAgeMin} 分钟前`}`
        : finops.total_tokens
          ? ` · ${formatTokensShort(finops.total_tokens)} tok`
          : ''
  }`;
  statusItem.tooltip = [
    `连接：${profile}${data.label ? `（${data.label}）` : ''}`,
    `项目：${data.project_uuid || '-'}`,
    `daemon：${data.daemon_running ? `运行中 pid=${data.pid}` : '未运行'}`,
    `游标：${data.cursor}  |  待处理：${data.queue_pending ?? 0}`,
    `今日 Token：${formatTokensShort(finops.total_tokens || 0)}（输入 ${formatTokensShort(
      finops.input_tokens || 0
    )} / 输出 ${formatTokensShort(finops.output_tokens || 0)}，共 ${finops.runs || 0} 次）`,
    `今日均耗：${formatDurationShort(finops.avg_duration_ms || 0)}  |  预算状态：${finops.budget_status || '未限额'}`,
    finops.credits_used ? `今日积分消耗：${finops.credits_used}` : '',
    Object.values(finops.agents || {}).length
      ? `执行器：${Object.values(finops.agents || {})
          .map((a) => `${a.label || a.agent} ${a.runs} 次`)
          .join('、')}`
      : '',
    budgetExceeded && finops.budget_reason ? `熔断原因：${finops.budget_reason}` : '',
    `心跳：${data.heartbeat_at || '-'}${stale ? '（已落后，请检查日志）' : ''}`,
    `自动分析：${data.auto_analysis && data.auto_analysis.enabled ? '已开启' : '未开启'}`,
    '点击查看任务队列'
  ]
    .filter(Boolean)
    .join('\n');
  statusItem.command = 'wepivot.showQueue';
  await updateBadge();
}

function alertsFileFor(profile) {
  return path.join(os.homedir(), '.wepivot', `alerts-${profile}.jsonl`);
}

function revealAlert(item) {
  const actions = item.demand_id ? ['查看详情'] : [];
  const text = `${item.title}${item.message ? `：${item.message}` : ''}`;
  let shown;
  if (item.level === 'error') shown = vscode.window.showErrorMessage(text, ...actions);
  else if (item.level === 'warning') shown = vscode.window.showWarningMessage(text, ...actions);
  else shown = vscode.window.showInformationMessage(text, ...actions);
  if (actions.length) {
    shown.then((choice) => {
      if (choice === '查看详情') {
        vscode.commands.executeCommand('wepivot.openDetail', {
          profile: item.profile,
          id: item.demand_id
        });
      }
    });
  }
}

// 守护进程把关键节点写进 alerts-<连接>.jsonl，这里增量读取并弹出编辑器通知
async function pollAlerts(context) {
  const profile = resolveProfile();
  if (!profile) return;
  const file = alertsFileFor(profile);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (_err) {
    return;
  }
  const key = `wepivot.alertsOffset.${profile}`;
  const stored = context.globalState.get(key);
  if (stored === undefined) {
    // 首次启用只记录位置，不回放历史提醒
    await context.globalState.update(key, raw.length);
    return;
  }
  const offset = Number(stored) || 0;
  if (raw.length <= offset) {
    if (raw.length < offset) await context.globalState.update(key, raw.length);
    return;
  }
  const chunk = raw.slice(offset);
  await context.globalState.update(key, raw.length);
  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      item.profile = item.profile || profile;
      revealAlert(item);
      tasksProviderRef && tasksProviderRef.refresh();
    } catch (_err) {
      /* 跳过损坏行 */
    }
  }
}

async function commandShowAlerts() {
  const profile = resolveProfile();
  if (!profile) return commandSetup();
  const res = await runJson(['alerts', '--json', '--profile', profile]);
  const items = Array.isArray(res.data) ? res.data : [];
  if (!items.length) {
    vscode.window.showInformationMessage(`[${profile}] 暂无提醒记录`);
    return;
  }
  const picks = items.map((item) => ({
    label: `${item.level === 'error' ? '$(error)' : item.level === 'warning' ? '$(warning)' : '$(info)'} ${item.title}`,
    description: String(item.at || '').replace('T', ' ').slice(0, 19),
    detail: item.message || '',
    item
  }));
  const picked = await vscode.window.showQuickPick(picks, { title: '最近提醒' });
  if (picked && picked.item && picked.item.demand_id) {
    vscode.commands.executeCommand('wepivot.openDetail', {
      profile,
      id: picked.item.demand_id
    });
  }
}

function workspaceFolderName() {  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length ? path.basename(folders[0].uri.fsPath) : '';
}

async function commandSetup() {
  const profileList = (await runJson(['profile', 'list', '--json'])).data || [];
  const picks = profileList.map((item) => ({
    label: item.name,
    description: `${item.domain} · ${item.project_uuid || '-'}`,
    detail: item.label,
    action: 'use'
  }));
  picks.push({ label: '$(add) 新建连接', description: '为当前窗口配置新的项目 / Token', action: 'new' });

  const picked = await vscode.window.showQuickPick(picks, {
    title: 'WePivot 连接',
    placeHolder: '选择已有连接，或新建'
  });
  if (!picked) return;

  let profile = picked.action === 'use' ? picked.label : '';
  if (picked.action === 'new') {
    profile = await vscode.window.showInputBox({
      title: '连接名称',
      prompt: '建议按项目命名（同一窗口可绑定不同连接）',
      value: workspaceFolderName() || 'wepivot',
      validateInput: (v) => (/^[\w.-]+$/.test(v) ? '' : '只允许字母、数字、下划线、点、中划线')
    });
    if (!profile) return;

    const domain = await vscode.window.showInputBox({
      title: 'WePivot 域名',
      placeHolder: 'https://<平台域名>',
      prompt: '也可先用「WePivot: 从剪贴板导入连接」整段粘贴自动解析',
      ignoreFocusOut: true
    });
    if (!domain) return;

    const token = await vscode.window.showInputBox({
      title: 'Agent Token',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'wpat_...'
    });
    if (!token) return;

    const projectUuid = await vscode.window.showInputBox({
      title: '项目 project_uuid',
      prompt: '留空则使用 Token 可见的全部项目',
      ignoreFocusOut: true
    });

    const args = ['profile', 'add', '--name', profile, '--domain', domain, '--token', token, '--default'];
    if (projectUuid) args.push('--project-uuid', projectUuid);
    const added = await run(args);
    if (!added.ok) {
      vscode.window.showErrorMessage(`保存连接失败：${added.stderr || added.stdout}`);
      return;
    }
    await extContext.secrets.store(`${TOKEN_KEY_PREFIX}${profile}`, token);
  }

  const mcpFile = await bindProfileToWindow(profile);
  const autoStart = vscode.workspace.getConfiguration('wepivot').get('autoStart');
  if (autoStart) await startMonitor(profile);
  await refreshStatus();

  const detail = mcpFile ? `\nMCP 配置：${mcpFile}` : '';
  vscode.window.showInformationMessage(`WePivot 已绑定连接「${profile}」${detail}，重启编辑器后 MCP 生效`);
}

// 一键导入：从剪贴板整段文本里解析域名 / Token / project_uuid / 连接名
async function commandImportClipboard() {
  let text = '';
  try {
    text = await vscode.env.clipboard.readText();
  } catch (err) {
    vscode.window.showErrorMessage(`读取剪贴板失败：${err.message}`);
    return;
  }
  if (!text || !text.trim()) {
    vscode.window.showWarningMessage('剪贴板为空：请先复制平台给的「服务地址 / Token / project_uuid」整段文本');
    return;
  }

  let parser = null;
  try {
    parser = require(path.join(coreDir(), 'src', 'parse.js')).parseConnectionText;
  } catch (err) {
    vscode.window.showErrorMessage(`找不到解析模块（检查 wepivot.coreDir）：${err.message}`);
    return;
  }

  let parsed = parser(text, {});
  if (parsed.missing.length) {
    const filled = await vscode.window.showInputBox({
      title: `未解析出：${parsed.missing.join('、')}`,
      prompt: '可把缺失项整段粘贴进来（例如 Token 或 project_uuid）',
      ignoreFocusOut: true
    });
    if (!filled) return;
    parsed = parser(`${text}\n${filled}`, {});
    if (parsed.missing.length) {
      vscode.window.showWarningMessage(`仍缺少：${parsed.missing.join('、')}`);
      return;
    }
  }

  const summary = [
    `连接名：${parsed.name}`,
    `域名：${parsed.domain}`,
    `项目：${parsed.project_uuid}`,
    `Token：${parsed.token.slice(0, 8)}***${parsed.token.slice(-4)}`
  ].join('\n');
  const confirm = await vscode.window.showInformationMessage(
    `解析结果\n${summary}`,
    { modal: true },
    '导入并绑定本窗口'
  );
  if (confirm !== '导入并绑定本窗口') return;

  const out = await run([
    'profile',
    'add',
    '--name',
    parsed.name,
    '--domain',
    parsed.domain,
    '--token',
    parsed.token,
    '--project-uuid',
    parsed.project_uuid,
    '--label',
    parsed.label,
    '--default'
  ]);
  if (!out.ok) {
    vscode.window.showErrorMessage(`导入失败：${out.stderr || out.stdout}`);
    return;
  }

  await extContext.secrets.store(`${TOKEN_KEY_PREFIX}${parsed.name}`, parsed.token);
  const mcpFile = await bindProfileToWindow(parsed.name);
  await startMonitor(parsed.name);
  await refreshStatus();
  vscode.window.showInformationMessage(
    `已导入并绑定连接「${parsed.name}」${mcpFile ? `，MCP：${mcpFile}` : ''}；重启编辑器后生效`
  );
}

async function commandSelectProfile() {
  const profileList = (await runJson(['profile', 'list', '--json'])).data || [];
  if (!profileList.length) {
    await commandSetup();
    return;
  }
  const picked = await vscode.window.showQuickPick(
    profileList.map((item) => ({
      label: item.name,
      description: item.is_default ? '默认' : '',
      detail: `${item.domain} · ${item.project_uuid || '-'}`
    })),
    { title: '切换当前窗口连接' }
  );
  if (!picked) return;
  const mcpFile = await bindProfileToWindow(picked.label);
  await startMonitor(picked.label);
  await refreshStatus();
  vscode.window.showInformationMessage(`当前窗口已切换到「${picked.label}」${mcpFile ? `，MCP：${mcpFile}` : ''}`);
}

async function commandShowQueue() {
  const profile = resolveProfile();
  if (!profile) {
    await commandSetup();
    return;
  }
  const res = await runJson(['queue', '--json', '--profile', profile]);
  const items = (res.data && res.data.items) || [];
  if (!items.length) {
    const action = await vscode.window.showInformationMessage(`[${profile}] 队列为空`, '立即同步');
    if (action === '立即同步') {
      await run(['sync', '--profile', profile]);
      await refreshStatus();
    }
    return;
  }
  const picked = await vscode.window.showQuickPick(
    items.map((item) => ({
      label: `${item.acked ? '✓' : '•'} #${item.id} ${item.code || ''}`,
      description: `[${item.stage}] ${item.title || ''}`,
      detail: item.card,
      item
    })),
    { title: `WePivot 任务（${profile}）`, placeHolder: '选择查看任务卡片' }
  );
  if (!picked) return;
  const doc = await vscode.workspace.openTextDocument(picked.item.card);
  await vscode.window.showTextDocument(doc, { preview: false });
  await refreshStatus();
}

async function commandSyncNow() {
  const profile = resolveProfile();
  if (!profile) return commandSetup();
  const out = await run(['sync', '--profile', profile]);
  vscode.window.showInformationMessage(
    out.ok ? `[${profile}] 同步完成：${(out.stdout || '').trim().split('\n').pop()}` : `同步失败：${out.stderr}`
  );
  if (tasksProviderRef) tasksProviderRef.refresh();
  await refreshStatus();
}

async function commandOpenLog() {
  const profile = resolveProfile();
  const candidates = [];
  const globalLog = path.join(os.homedir(), '.wepivot', 'logs', 'daemon.log');
  if (fs.existsSync(globalLog)) {
    candidates.push({ label: 'daemon.log（守护进程总日志）', description: globalLog, file: globalLog });
  }
  if (profile) {
    const safe = String(profile).replace(/[^\w.-]+/g, '_');
    const rtLogsDir = path.join(os.homedir(), '.wepivot', 'runtime', safe, 'logs');
    if (fs.existsSync(rtLogsDir)) {
      const files = fs
        .readdirSync(rtLogsDir)
        .filter((f) => f.endsWith('.log'))
        .map((f) => {
          const full = path.join(rtLogsDir, f);
          const stat = fs.statSync(full);
          return { name: f, full, mtime: stat.mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 15);
      for (const f of files) {
        candidates.push({ label: f.name, description: `runtime/${safe}/logs`, file: f.full });
      }
    }
  }
  if (!candidates.length) {
    vscode.window.showWarningMessage(`暂无日志：${globalLog}`);
    return;
  }
  let targetFile = candidates[0].file;
  if (candidates.length > 1) {
    const picked = await vscode.window.showQuickPick(candidates, { title: '选择要查看的日志' });
    if (!picked) return;
    targetFile = picked.file;
  }
  try {
    const doc = await vscode.workspace.openTextDocument(targetFile);
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (_err) {
    vscode.window.showWarningMessage(`打开日志失败：${targetFile}`);
  }
}

async function commandOpenMonitor() {
  const profile = resolveProfile();
  const status = await fetchStatus(profile);
  const domain = (status && status.domain) || '';
  if (!domain) {
    vscode.window.showWarningMessage('请先配置或绑定 WePivot 连接');
    return;
  }
  const url = `${String(domain).replace(/\/+$/, '')}/app/ai-monitor`;
  vscode.env.openExternal(vscode.Uri.parse(url));
}

// ===== 侧边栏：任务树 / 连接树 =====
// 分组与平台看板的 AI 阶段完全对齐，避免插件里一套说法、平台另一套
const AI_STAGE_GROUPS = [
  { stage: 'pending_analysis', label: '待分析', icon: 'circle-outline' },
  { stage: 'analyzing', label: '分析中', icon: 'sync~spin' },
  { stage: 'awaiting_approval', label: '待批准', icon: 'bell-dot' },
  { stage: 'approved', label: '已批准·待实施', icon: 'rocket' },
  { stage: 'implementing', label: '实施中', icon: 'sync~spin' },
  { stage: 'rejected', label: '已退回', icon: 'error' },
  { stage: 'completed', label: '已实施', icon: 'pass-filled' }
];
const STAGE_LABELS = { analysis: '需求分析', implementation: '批准后实施' };
let tasksProviderRef = null;
let tasksViewRef = null;

async function queueItems(profile) {
  const res = await runJson(['queue', '--json', '--all', '--profile', profile]);
  return (res.data && res.data.items) || [];
}

function stageNode(profile, stage, items, label, icon) {
  const node = new vscode.TreeItem(label);
  node.description = `${items.length}`;
  node.collapsibleState =
    items.length && !['completed', 'rejected'].includes(stage)
      ? vscode.TreeItemCollapsibleState.Expanded
      : items.length
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;
  node.iconPath = new vscode.ThemeIcon(icon || 'checklist');
  node.kind = 'stage';
  node.profile = profile;
  node.items = items;
  node.contextValue = 'wepivotStage';
  return node;
}

function taskNode(profile, item) {
  const node = new vscode.TreeItem(`#${item.id} ${item.code || ''}`.trim());
  const statusText = item.ai_stage_label || item.ai_stage || '-';
  node.description = `${statusText} · ${item.title || ''}`;
  node.tooltip = [
    item.title || '',
    `状态：${statusText}${item.status_label ? `（需求 ${item.status_label}）` : ''}`,
    `落盘目录：${STAGE_LABELS[item.stage] || item.stage}`,
    `卡片：${item.card || '-'}`
  ].join('\n');
  node.id = `${profile}:${item.id}`;
  node.contextValue = 'wepivotTask';
  node.iconPath = new vscode.ThemeIcon(
    item.ai_stage === 'completed'
      ? 'pass-filled'
      : item.ai_stage === 'implementing'
        ? 'sync~spin'
        : item.ai_stage === 'rejected'
          ? 'error'
          : item.acked
            ? 'check'
            : 'circle-filled'
  );
  node.demandId = item.id;
  node.profile = profile;
  node.card = item.card;
  node.command = {
    command: 'wepivot.openDetail',
    title: '打开需求详情',
    arguments: [{ profile, id: item.id, card: item.card }]
  };
  return node;
}

function profileNode(profile) {
  const node = new vscode.TreeItem(profile.profile, vscode.TreeItemCollapsibleState.Expanded);
  node.description = `${profile.daemon_running ? '监控中' : '未启动'} · 待处理 ${profile.queue_pending || 0}`;
  node.tooltip = `${profile.label || ''}\n${profile.domain || ''}\n${profile.project_uuid || ''}`;
  node.iconPath = new vscode.ThemeIcon(profile.daemon_running ? 'pulse' : 'circle-slash');
  node.kind = 'profile';
  node.profile = profile.profile;
  node.contextValue = 'wepivotProfile';
  return node;
}

function finopsSummaryNode(profileItem) {
  const f = (profileItem && profileItem.finops) || {};
  const exceeded = Boolean(f.budget_exceeded);
  const label = exceeded
    ? `预算熔断 · 今日 ${formatTokensShort(f.total_tokens || 0)} tok`
    : `今日 Token ${formatTokensShort(f.total_tokens || 0)} · 均耗 ${formatDurationShort(f.avg_duration_ms || 0)}`;
  const node = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  node.kind = 'finops';
  node.description = exceeded ? 'BUDGET_EXCEEDED' : `${f.runs || 0} 次运行 · ${f.budget_status || '未限额'}`;
  node.iconPath = new vscode.ThemeIcon(
    exceeded ? 'warning' : 'graph',
    exceeded ? new vscode.ThemeColor('editorWarning.foreground') : undefined
  );
  node.tooltip = [
    `连接：${profileItem.profile}`,
    `今日 Token：${f.total_tokens || 0}（输入 ${f.input_tokens || 0} / 输出 ${f.output_tokens || 0}）`,
    `今日总耗时：${formatDurationShort(f.duration_ms || 0)}｜平均单次：${formatDurationShort(f.avg_duration_ms || 0)}`,
    `运行统计：共 ${f.runs || 0} 次（成功 ${f.succeeded || 0} / 失败 ${f.failed || 0}）`,
    `预估费用：$${Number(f.estimated_cost_usd || 0).toFixed(4)}`,
    `预算状态：${f.budget_status || '未限额'}${f.budget_reason ? `\n${f.budget_reason}` : ''}`
  ].join('\n');
  node.command = { command: 'wepivot.openMonitor', title: '打开 AI 研发监控台' };
  return node;
}

class TaskTreeProvider {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
  }

  refresh() {
    this._emitter.fire();
  }

  async getChildren(node) {
    if (!node) {
      const res = await runJson(['status', '--all', '--json']);
      const profiles = Array.isArray(res.data) ? res.data : [];
      if (!profiles.length) return [];
      const activeProfile = resolveProfile();
      const target = profiles.find((p) => p.profile === activeProfile) || profiles[0];
      const summary = target ? [finopsSummaryNode(target)] : [];
      if (profiles.length === 1) {
        const stages = await this.stageChildren(profiles[0].profile);
        return [...summary, ...stages];
      }
      return [...summary, ...profiles.map(profileNode)];
    }
    if (node.kind === 'profile') return this.stageChildren(node.profile);
    if (node.kind === 'stage') return node.items.map((item) => taskNode(node.profile, item));
    return [];
  }

  async stageChildren(profile) {
    const items = await queueItems(profile);
    const used = new Set();
    const nodes = [];
    for (const group of AI_STAGE_GROUPS) {
      const matched = items.filter((item) => String(item.ai_stage || '') === group.stage);
      if (!matched.length) continue;
      used.add(group.stage);
      // 分组名优先用平台返回的状态文案，保证与平台任务列表完全一致
      const label = matched[0].ai_stage_label || group.label;
      nodes.push(stageNode(profile, group.stage, matched, label, group.icon));
    }
    const rest = items.filter((item) => !used.has(String(item.ai_stage || '')));
    if (rest.length) nodes.push(stageNode(profile, 'other', rest, '其他', 'question'));
    return nodes;
  }

  getTreeItem(node) {
    return node;
  }
}

class ConnectionsProvider {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
  }

  refresh() {
    this._emitter.fire();
  }

  async getChildren() {
    const res = await runJson(['status', '--all', '--json']);
    const profiles = Array.isArray(res.data) ? res.data : [];
    return profiles.map((item) => {
      const node = new vscode.TreeItem(item.profile, vscode.TreeItemCollapsibleState.None);
      node.description = `${item.daemon_running ? '监控中' : '未启动'} · 待处理 ${item.queue_pending || 0}${
        item.is_default ? ' · 默认' : ''
      }`;
      node.tooltip = `${item.label || ''}\n${item.domain || ''}\n${item.project_uuid || ''}`;
      node.iconPath = new vscode.ThemeIcon(item.daemon_running ? 'pulse' : 'circle-slash');
      node.contextValue = 'wepivotProfile';
      node.command = {
        command: 'wepivot.useProfile',
        title: '绑定当前窗口',
        arguments: [item.profile]
      };
      return node;
    });
  }

  getTreeItem(node) {
    return node;
  }
}

// ===== 需求详情 Webview =====
let detailPanel = null;
let detailState = null;

function esc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 轻量 Markdown 渲染：标题、列表（含嵌套）、表格、围栏代码块、引用、行内样式
// 不引入三方依赖，输出前统一做 HTML 转义，链接仅放行 http(s)/mailto
function mdToHtml(markdown) {
  const src = String(markdown || '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return '';

  const blocks = [];
  let text = src.replace(/```([\w+-]*)[ \t]*\n([\s\S]*?)```/g, (_m, lang, code) => {
    const html = `<pre><code${lang ? ` class="lang-${esc(lang)}"` : ''}>${esc(code.replace(/\n$/, ''))}</code></pre>`;
    return `\u0000B${blocks.push(html) - 1}\u0000`;
  });

  const inline = (value) =>
    esc(value)
      .replace(/`([^`]+)`/g, (_m, code) => `<code>${code}</code>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/\[([^\]]+)\]\(([^()\s]+(?:\([^()]*\))?)\)/g, (_m, label, href) =>
        /^(https?:|mailto:)/i.test(href) ? `<a href="${href}">${label}</a>` : `${label}（${href}）`
      );

  const lines = text.split('\n');
  const out = [];
  let paragraph = [];
  let quote = [];
  let listRoots = [];
  let listStack = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    out.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`);
    quote = [];
  };
  const renderList = (node) =>
    `<${node.tag}>${node.items
      .map((item) => `<li>${inline(item.text)}${item.children.map(renderList).join('')}</li>`)
      .join('')}</${node.tag}>`;
  const flushList = () => {
    if (!listRoots.length) return;
    out.push(listRoots.map(renderList).join(''));
    listRoots = [];
    listStack = [];
  };
  const flushAll = () => {
    flushParagraph();
    flushQuote();
    flushList();
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      flushAll();
      continue;
    }

    const token = trimmed.match(/^\u0000B(\d+)\u0000$/);
    if (token) {
      flushAll();
      out.push(blocks[Number(token[1])] || '');
      continue;
    }

    const next = (lines[i + 1] || '').trim();
    if (trimmed.includes('|') && /^\|?[\s:|-]*-[\s:|-]*\|?$/.test(next)) {
      flushAll();
      const cells = (row) =>
        row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const head = cells(trimmed);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|')) {
        rows.push(cells(lines[i]));
        i += 1;
      }
      i -= 1;
      out.push(
        `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      );
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushAll();
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushAll();
      out.push('<hr>');
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      flushParagraph();
      flushList();
      quote.push(trimmed.replace(/^>\s?/, ''));
      continue;
    }
    flushQuote();

    const item = raw.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      flushParagraph();
      const indent = Math.floor(item[1].replace(/\t/g, '  ').length / 2);
      const tag = /\d/.test(item[2]) ? 'ol' : 'ul';
      while (listStack.length && listStack[listStack.length - 1].indent > indent) listStack.pop();
      let parent = listStack.length ? listStack[listStack.length - 1] : null;
      if (parent && parent.indent === indent && parent.tag !== tag) {
        listStack.pop();
        parent = listStack.length ? listStack[listStack.length - 1] : null;
      }
      if (!parent || indent > parent.indent) {
        const node = { tag, indent, items: [] };
        if (parent) parent.items[parent.items.length - 1].children.push(node);
        else listRoots.push(node);
        listStack.push(node);
        node.items.push({ text: item[3], children: [] });
      } else {
        parent.items.push({ text: item[3], children: [] });
      }
      continue;
    }

    flushList();
    paragraph.push(trimmed);
  }
  flushAll();

  return out.join('\n').replace(/\u0000B(\d+)\u0000/g, (_m, index) => blocks[Number(index)] || '');
}

function fmtTime(value) {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`;
}

function renderDetail(profile, demand, card, ctx = {}) {
  const images = Array.isArray(demand.image_urls) ? demand.image_urls : [];
  const attachments = Array.isArray(demand.attachments) ? demand.attachments : [];
  const events = Array.isArray(demand.events) ? demand.events : [];
  const changes = Array.isArray(demand.ai_proposed_changes) ? demand.ai_proposed_changes : [];

  const section = (title, body) =>
    body ? `<section><h2>${esc(title)}</h2><div class="body">${body}</div></section>` : '';

  const changesHtml = changes.length
    ? `<ul class="changes">${changes
        .map(
          (item) =>
            `<li><code>${esc(item.target)}</code> <span class="tag">${esc(
              item.action || 'modify'
            )}</span> <span class="risk">${esc(item.risk || '-')}</span><div>${esc(
              item.summary || ''
            )}</div></li>`
        )
        .join('')}</ul>`
    : '';

  const imagesHtml = images.length
    ? `<div class="chips">${images
        .map(
          (url, idx) =>
            `<button class="link" data-action="openUrl" data-url="${esc(url)}">截图 ${idx + 1}</button>`
        )
        .join('')}</div>`
    : '';

  const attachmentsHtml = attachments.length
    ? `<ul class="attachments">${attachments
        .map(
          (att) =>
            `<li><span>${esc(att.file_name || att.name || '附件')}</span><button class="link" data-action="download" data-attachment="${
              att.id
            }">下载</button></li>`
        )
        .join('')}</ul>`
    : '';

  const eventsHtml = events.length
    ? `<ul class="timeline">${events
        .map((ev) => {
          const note = ev.public_note || ev.note || '';
          const inner = ev.internal_note ? `<div class="internal">内部：${esc(ev.internal_note)}</div>` : '';
          const status = ev.to_status ? `<span class="tag">${esc(ev.to_status)}</span>` : '';
          return `<li><div class="meta"><b>${esc(ev.actor_name || '系统')}</b> · ${esc(
            fmtTime(ev.created_at)
          )} ${status}</div><div>${esc(note)}</div>${inner}</li>`;
        })
        .join('')}</ul>`
    : '<p class="muted">暂无动态</p>';

  const kv = (label, value) =>
    `<div class="kv"><span>${esc(label)}</span><b>${esc(value === null || value === undefined || value === '' ? '-' : value)}</b></div>`;

  const isDone =
    demand.status_category === 'done' || ['done', 'closed'].includes(String(demand.status || ''));
  const aiDocHtml = demand.ai_document
    ? `<div class="rejected-banner" style="border-left-color: var(--vscode-textLink-foreground); background: rgba(59,130,246,0.08);">
        <b>需求分析文档：</b>${esc(demand.ai_document.title || '需求分析')}（V${esc(
        demand.ai_document.current_version_number || 1
      )} · ${esc(demand.ai_document.folder_name || '需求分析文档')}）
        ${
          demand.ai_document.url
            ? `<button class="secondary" style="margin-left:8px" data-action="openUrl" data-url="${esc(
                demand.ai_document.url
              )}">打开文档库</button>`
            : ''
        }
      </div>`
    : '';
  const priorFiles =
    demand.ai_artifacts && Array.isArray(demand.ai_artifacts.all_files_changed) && demand.ai_artifacts.all_files_changed.length
      ? demand.ai_artifacts.all_files_changed
      : demand.ai_artifacts && Array.isArray(demand.ai_artifacts.files_changed)
        ? demand.ai_artifacts.files_changed
        : [];
  const implArtifactsHtml = priorFiles.length
    ? `<div class="muted" style="margin-top:6px;">前序修改文件（${priorFiles.length}）：${priorFiles
        .map((f) => `<code>${esc(f)}</code>`)
        .join('、')}${demand.ai_artifacts && demand.ai_artifacts.branch ? ` · 分支 <code>${esc(demand.ai_artifacts.branch)}</code>` : ''}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 18px 22px 40px; }
  h1 { font-size: 18px; margin: 0 0 6px; }
  .sub { color: var(--vscode-descriptionForeground); font-size: 12px; margin-bottom: 14px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--vscode-descriptionForeground); margin: 22px 0 8px; }
  section { border-top: 1px solid var(--vscode-panel-border); padding-top: 2px; }
  .body { white-space: pre-wrap; line-height: 1.65; }
  .md { line-height: 1.7; font-size: 13px; }
  .md > :first-child { margin-top: 0; }
  .md p { margin: 8px 0; }
  .md h3 { font-size: 15px; margin: 16px 0 6px; }
  .md h4 { font-size: 14px; margin: 14px 0 6px; }
  .md h5, .md h6 { font-size: 13px; margin: 12px 0 4px; }
  .md ul, .md ol { margin: 6px 0; padding-left: 20px; }
  .md li { margin: 4px 0; }
  .md table { border-collapse: collapse; margin: 10px 0; font-size: 12px; display: block; overflow-x: auto; max-width: 100%; }
  .md th, .md td { border: 1px solid var(--vscode-panel-border); padding: 4px 8px; text-align: left; vertical-align: top; }
  .md th { background: var(--vscode-editorWidget-background, rgba(128, 128, 128, 0.12)); }
  .md pre { background: var(--vscode-textCodeBlock-background); padding: 10px 12px; border-radius: 4px; overflow-x: auto; }
  .md pre code { background: none; padding: 0; }
  .md blockquote { margin: 8px 0; padding: 2px 12px; border-left: 3px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
  .md hr { border: none; border-top: 1px solid var(--vscode-panel-border); margin: 14px 0; }
  .md a { color: var(--vscode-textLink-foreground); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 6px 18px; margin: 12px 0 4px; }
  .kv { display: flex; justify-content: space-between; gap: 10px; font-size: 12px; }
  .kv span { color: var(--vscode-descriptionForeground); }
  .tag { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border-radius: 8px; padding: 0 6px; font-size: 11px; }
  .risk { color: var(--vscode-descriptionForeground); font-size: 11px; }
  .muted { color: var(--vscode-descriptionForeground); }
  button.link { background: none; border: 1px solid var(--vscode-button-border, transparent); color: var(--vscode-textLink-foreground); cursor: pointer; padding: 1px 6px; border-radius: 4px; }
  button.link:hover { text-decoration: underline; }
  .toolbar { display: flex; gap: 8px; margin: 12px 0 4px; flex-wrap: wrap; }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 12px; border-radius: 4px; cursor: pointer; }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 4px 12px; border-radius: 4px; cursor: pointer; }
  button.danger { background: var(--vscode-inputValidation-errorBackground, #5a1d1d); color: var(--vscode-errorForeground, #f48771); border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100); padding: 4px 12px; border-radius: 4px; cursor: pointer; }
  .review-box textarea { width: 100%; box-sizing: border-box; font-family: var(--vscode-font-family); font-size: 12px; padding: 8px; border-radius: 4px; border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); background: var(--vscode-input-background); color: var(--vscode-input-foreground); resize: vertical; }
  .rejected-banner { margin: 10px 0; padding: 8px 12px; border-left: 3px solid var(--vscode-inputValidation-warningBorder, #cca700); background: var(--vscode-inputValidation-warningBackground, rgba(204, 167, 0, 0.1)); font-size: 12px; }
  ul { margin: 6px 0; padding-left: 18px; }
  li { margin: 6px 0; }
  .timeline { list-style: none; padding-left: 0; }
  .timeline li { border-left: 2px solid var(--vscode-panel-border); padding-left: 10px; }
  .meta { font-size: 12px; color: var(--vscode-descriptionForeground); }
  .internal { font-size: 12px; color: var(--vscode-errorForeground); margin-top: 4px; }
  .attachments { list-style: none; padding-left: 0; }
  .attachments li { display: flex; gap: 12px; align-items: center; justify-content: space-between; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .hint { color: var(--vscode-descriptionForeground); font-size: 12px; margin: 4px 0 0; }
  code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
</style></head>
<body>
  <h1>#${esc(demand.id)} ${esc(demand.title || '')}</h1>
  <div class="sub">${esc(demand.code || '')} · ${esc(demand.project_name || profile)} · 更新于 ${esc(
    fmtTime(demand.updated_at)
  )}</div>

  <div class="toolbar">
    <button class="primary" data-action="refresh">刷新</button>
    <button class="secondary" data-action="openCard">打开任务卡片</button>
    ${
      !isDone && ['pending_analysis', 'rejected'].includes(String(demand.ai_stage))
        ? '<button class="primary" data-action="analyze">开始分析</button><button class="secondary" data-action="handoffTrae">交给 Trae</button>'
        : ''
    }
    ${
      !isDone && String(demand.ai_stage) === 'awaiting_approval'
        ? '<button class="primary" data-action="approve">批准（人工确认）</button><button class="danger" data-action="reject">驳回重新分析</button>'
        : ''
    }
    ${
      !isDone && String(demand.ai_stage) === 'approved'
        ? '<button class="primary" data-action="implement">开始实施（AI）</button><button class="danger" data-action="reject">撤回并驳回重析</button>'
        : ''
    }
    ${ctx.boardUrl ? '<button class="secondary" data-action="openPlatform">在平台打开</button>' : ''}
  </div>
  ${
    !isDone && ['pending_analysis', 'rejected'].includes(String(demand.ai_stage))
      ? '<div class="hint">开始分析会先认领需求，再调用本地 Agent 只读分析并自动提交送审。</div>'
      : ''
  }
  ${
    !isDone && String(demand.ai_stage) === 'awaiting_approval'
      ? '<div class="hint">请在下方「人工评审」输入评审意见/修改建议，然后点击批准或驳回重析；审批密钥可用设置项 wepivot.approverToken，或用命令「WePivot: 设置人工审批密钥」存入安全存储。</div>'
      : ''
  }
  ${
    !isDone && String(demand.ai_stage) === 'rejected'
      ? `<div class="rejected-banner"><b>已驳回，等待 AI 重新分析</b>${
          demand.ai_approval_note ? `<div style="margin-top:4px;white-space:pre-wrap;">修改意见：${esc(demand.ai_approval_note)}</div>` : ''
        }</div>`
      : ''
  }
  ${
    !isDone && String(demand.ai_stage) === 'approved'
      ? '<div class="hint">开始实施会认领需求，并按已批准改造清单在独立 git worktree 中真实修改代码、跑语法检查与测试，通过后才回传平台。</div>'
      : ''
  }

  <div class="grid">
    ${kv('状态', demand.status_label || demand.status)}
    ${kv('AI 阶段', demand.ai_stage_label || demand.ai_stage)}
    ${kv('提交人', demand.submitter_name)}
    ${kv('负责人', demand.assigned_admin_name)}
    ${kv('预估工时', demand.ai_estimated_hours)}
    ${kv('计划 / 实际', `${demand.planned_hours || '-'} / ${demand.actual_hours || '-'}`)}
    ${kv('创建时间', fmtTime(demand.created_at))}
    ${kv('认领人', demand.ai_claimed_by)}
    ${kv('指定执行器', demand.ai_preferred_agent_label || demand.ai_preferred_agent)}
  </div>

  ${aiDocHtml}

  ${section(
    '需求描述',
    demand.content && demand.content.trim()
      ? `<div class="body">${esc(demand.content)}</div>`
      : '<p class="muted">平台未填写需求正文，可结合评论动态、截图与附件判断。</p>'
  )}
  ${section('截图', imagesHtml)}
  ${section('附件', attachmentsHtml)}
  ${section(
    'AI 分析',
    demand.ai_analysis_markdown && demand.ai_analysis_markdown.trim()
      ? `<div class="md">${mdToHtml(demand.ai_analysis_markdown)}</div>`
      : ''
  )}
  ${section('拟改造清单', changesHtml)}
  ${
    !isDone && ['awaiting_approval', 'approved'].includes(String(demand.ai_stage))
      ? `<section class="review-box"><h2>人工评审（提出意见 / 批准 / 驳回重析）</h2>
          <textarea id="reviewNote" rows="3" placeholder="输入评审意见、修改建议或驳回原因（批准或驳回均会传给 Agent）…">${esc(
            demand.ai_approval_note || ''
          )}</textarea>
          <div class="toolbar">
            ${
              String(demand.ai_stage) === 'awaiting_approval'
                ? '<button class="primary" data-action="approve">批准并交实施</button>'
                : ''
            }
            <button class="danger" data-action="reject">${
              String(demand.ai_stage) === 'approved' ? '撤回并驳回重析' : '提出意见并驳回重析'
            }</button>
          </div>
        </section>`
      : ''
  }
  ${section(
    '人工审批意见',
    demand.ai_approval_note
      ? `<div class="body">${esc(demand.ai_approval_note)}</div><div class="muted">${
          demand.ai_approved_by_name ? `审批人：${esc(demand.ai_approved_by_name)} · ${esc(fmtTime(demand.ai_approved_at))}` : ''
        }</div>`
      : ''
  )}
  ${section(
    '实施结果',
    demand.ai_implementation_summary
      ? `<div class="body">${esc(demand.ai_implementation_summary)}</div>${implArtifactsHtml}`
      : implArtifactsHtml
  )}
  ${
    !isDone && String(demand.ai_stage) === 'completed'
      ? `<section class="review-box"><h2>待验证补充完善（AI 将结合前序修改记录继续分析与实施）</h2>
          <textarea id="reviewNote" rows="3" placeholder="填写验证发现的问题或继续完善要求，提交后 AI 将结合前序已修改文件重新分析…"></textarea>
          <div class="toolbar">
            <button class="primary" data-action="reject">提交意见并让 AI 继续完善</button>
          </div>
        </section>`
      : ''
  }
  ${section('评论与动态', eventsHtml)}

  <script>
    const vscode = acquireVsCodeApi();
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'openUrl') vscode.postMessage({ type: 'openUrl', url: btn.dataset.url });
      else if (action === 'download') vscode.postMessage({ type: 'download', attachmentId: btn.dataset.attachment });
      else if (action === 'openCard') vscode.postMessage({ type: 'openCard' });
      else if (action === 'refresh') vscode.postMessage({ type: 'refresh' });
      else if (action === 'analyze') vscode.postMessage({ type: 'analyze' });
      else if (action === 'handoffTrae') vscode.postMessage({ type: 'handoffTrae' });
      else if (action === 'openPlatform') vscode.postMessage({ type: 'openPlatform' });
      else if (action === 'approve' || action === 'reject') {
        const noteEl = document.getElementById('reviewNote');
        vscode.postMessage({ type: action, note: noteEl ? noteEl.value : '' });
      }
      else if (action === 'implement') vscode.postMessage({ type: 'implement' });
    });
  </script>
</body></html>`;
}

async function showDetail(arg) {
  const profile = (arg && arg.profile) || resolveProfile();
  const id = arg && arg.id;
  if (!profile || !id) return;

  const res = await runJson(['demand', '--id', String(id), '--profile', profile]);
  const demand = res.data && res.data.demand;
  if (!demand) {
    vscode.window.showErrorMessage(`加载需求 #${id} 失败：${(res.raw && res.raw.stderr) || '无数据'}`);
    return;
  }

  const statusRes = await runJson(['status', '--json', '--profile', profile]);
  const statusData = statusRes.data || {};
  const boardUrl = platformBoardUrl(statusData.domain, statusData.project_uuid, demand.id);
  const queueRes = await runJson(['queue', '--json', '--all', '--profile', profile]);
  const item = ((queueRes.data && queueRes.data.items) || []).find(
    (q) => String(q.id) === String(id)
  );
  const card = (item && item.card) || (arg && arg.card) || '';
  detailState = { profile, id: demand.id, card, title: demand.title || '' };

  if (!detailPanel) {
    detailPanel = vscode.window.createWebviewPanel(
      'wepivotDetail',
      'WePivot 需求详情',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    detailPanel.onDidDispose(() => {
      detailPanel = null;
    });
    detailPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!detailState) return;
      if (msg.type === 'refresh') {
        await showDetail({ profile: detailState.profile, id: detailState.id });
        return;
      }
      if (msg.type === 'openCard') {
        if (!detailState.card) {
          vscode.window.showWarningMessage('该任务还没有本地卡片，先执行一次同步');
          return;
        }
        const doc = await vscode.workspace.openTextDocument(detailState.card);
        await vscode.window.showTextDocument(doc, { preview: false });
        return;
      }
      if (msg.type === 'approve' || msg.type === 'reject') {
        const isReject = msg.type === 'reject';
        const profile = detailState.profile;
        const demandId = detailState.id;
        const token = await getApproverToken(profile);
        if (!token) {
          const pick = await vscode.window.showWarningMessage(
            `未配置人工审批密钥（approver 角色），AI 密钥无权${isReject ? '驳回或' : ''}审批`,
            '去设置',
            '在平台处理'
          );
          if (pick === '去设置') await vscode.commands.executeCommand('wepivot.setApproverToken');
          if (pick === '在平台处理') {
            const res = await runJson(['status', '--json', '--profile', profile]);
            const data = res.data || {};
            const url = platformBoardUrl(data.domain, data.project_uuid, demandId);
            if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
          }
          return;
        }

        let note = String(msg.note || '').trim();
        if (isReject && !note) {
          const input = await vscode.window.showInputBox({
            title: `驳回 #${demandId} 重新分析`,
            prompt: '请填写需要 AI 调整或补充的修改意见（将自动回传给需求分析 Agent）',
            placeHolder: '例如：请补充权限校验逻辑、拆分子任务并重新评估工时',
            ignoreFocusOut: true
          });
          if (input === undefined) return;
          note = input.trim();
        }

        const confirmTitle = isReject
          ? `确认驳回 #${demandId}「${detailState.title || ''}」并要求 Agent 重新分析？${
              note ? `\n修改意见：${note}` : ''
            }`
          : `确认批准 #${demandId}「${detailState.title || ''}」并交 Agent 实施？${
              note ? `\n评审意见：${note}` : ''
            }`;
        const btnLabel = isReject ? '确认驳回重析' : '确认批准';
        const answer = await vscode.window.showWarningMessage(confirmTitle, { modal: true }, btnLabel);
        if (answer !== btnLabel) return;

        const args = [isReject ? 'reject' : 'approve', '--id', String(demandId), '--profile', profile];
        if (note) args.push('--note', note);
        const out = await run(args, { env: { WEPIVOT_APPROVER_TOKEN: token } });
        if (out.ok) {
          vscode.window.showInformationMessage(
            isReject
              ? `#${demandId} 已驳回，等待 Agent 按修改意见重新分析`
              : `#${demandId} 已批准，进入待实施队列`
          );
        } else {
          vscode.window.showErrorMessage(`${isReject ? '驳回' : '批准'}失败：${out.stderr || out.stdout}`);
        }
        if (tasksProviderRef) tasksProviderRef.refresh();
        await showDetail({ profile, id: demandId });
        return;
      }
      if (msg.type === 'implement') {
        const profile = detailState.profile;
        const demandId = detailState.id;
        const statusRes = await runJson(['auto', '--json', '--profile', profile]);
        const impl = (statusRes.data && statusRes.data.implementation) || {};
        if (!impl.command || !impl.workspace) {
          const pick = await vscode.window.showWarningMessage(
            '尚未配置实施命令或项目目录，无法自动实施',
            '查看配置命令',
            '在平台处理'
          );
          if (pick === '查看配置命令') {
            vscode.window.showInformationMessage(
              "wepivot auto --implementation on --impl-workspace <项目目录> --impl-command '<实施命令>'"
            );
          }
          return;
        }
        const answer = await vscode.window.showWarningMessage(
          `确认让本地 Agent 在 ${impl.workspace} 中真实修改代码以实施 #${demandId}「${
            detailState.title || ''
          }」？`,
          { modal: true },
          '确认实施'
        );
        if (answer !== '确认实施') return;
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `正在实施 #${demandId}（认领 → 改代码 → 测试 → 回传）`,
            cancellable: false
          },
          async () => {
            const out = await run(['implement', '--id', String(demandId), '--profile', profile]);
            let result = null;
            try {
              result = JSON.parse((out.stdout || '').slice((out.stdout || '').indexOf('{')));
            } catch (_err) {
              result = null;
            }
            if (result && result.ok) {
              vscode.window.showInformationMessage(`#${demandId} 实施已完成并回传平台，等待测试验证`);
            } else if (result && result.reason === 'conflict') {
              vscode.window.showWarningMessage('该需求已被其他 Agent 认领实施，已跳过');
            } else if (result && result.reason === 'invalid_analysis') {
              vscode.window.showErrorMessage(
                '批准的分析缺少有效改造点，无法自动实施；请先在平台退回并重新分析'
              );
            } else if (result && result.reason === 'not_approved') {
              vscode.window.showWarningMessage('该需求当前不是「已批准·待实施」状态');
            } else {
              const detail =
                (result && (result.reason || result.error || (result.problems || []).join('；'))) ||
                out.stderr ||
                out.stdout ||
                '未知原因';
              vscode.window.showErrorMessage(`实施未完成：${detail}`);
            }
          }
        );
        if (tasksProviderRef) tasksProviderRef.refresh();
        await showDetail({ profile, id: demandId });
        return;
      }
      if (msg.type === 'openPlatform') {
        const res = await runJson(['status', '--json', '--profile', detailState.profile]);
        const data = res.data || {};
        const url = platformBoardUrl(data.domain, data.project_uuid, detailState.id);
        if (!url) {
          vscode.window.showWarningMessage('连接未配置 project_uuid，无法拼出平台地址');
          return;
        }
        await vscode.env.openExternal(vscode.Uri.parse(url));
        return;
      }
      if (msg.type === 'handoffTrae') {
        const profile = detailState.profile;
        const demandId = detailState.id;
        const out = await run([
          'handoff',
          '--id',
          String(demandId),
          '--agent',
          'trae',
          '--profile',
          profile
        ]);
        if (!out.ok) {
          vscode.window.showErrorMessage(
            `交给 Trae 失败：${out.stderr || out.stdout || '未知原因'}`
          );
          return;
        }
        const prompt = `读取 wepivot_queue，认领并处理 #${demandId}「${
          detailState.title || ''
        }」；该任务已指定由 Trae 推进。`;
        await vscode.env.clipboard.writeText(prompt);
        vscode.window.showInformationMessage(
          `#${demandId} 已交给 Trae：任务归属已更新并释放锁，指令已复制，直接在对话中粘贴即可。`
        );
        if (tasksProviderRef) tasksProviderRef.refresh();
        await showDetail({ profile, id: demandId });
        return;
      }
      if (msg.type === 'analyze') {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `正在分析 #${detailState.id}（认领 → 只读分析 → 提交送审）`,
            cancellable: false
          },
          async () => {
            const out = await run([
              'auto',
              '--id',
              String(detailState.id),
              '--profile',
              detailState.profile
            ]);
            let result = null;
            try {
              result = JSON.parse((out.stdout || '').slice((out.stdout || '').indexOf('{')));
            } catch (_err) {
              result = null;
            }
            if (result && result.ok) {
              vscode.window.showInformationMessage(`#${detailState.id} 分析已提交，等待批准`);
            } else if (result && result.reason === 'conflict') {
              vscode.window.showWarningMessage('该需求已被其他 Agent 认领，已跳过');
            } else if (result && result.reason === 'disabled') {
              vscode.window.showWarningMessage('自动分析未开启，请先点击视图标题栏的「切换自动分析」');
            } else {
              vscode.window.showErrorMessage(
                `分析未完成：${(result && (result.reason || result.error)) || out.stderr || '未知原因'}`
              );
            }
          }
        );
        if (tasksProviderRef) tasksProviderRef.refresh();
        await showDetail({ profile: detailState.profile, id: detailState.id });
        return;
      }
      if (msg.type === 'openUrl') {
        await vscode.env.openExternal(vscode.Uri.parse(String(msg.url)));
        return;
      }
      if (msg.type === 'download') {
        const out = await run([
          'download',
          '--id',
          String(detailState.id),
          '--attachment-id',
          String(msg.attachmentId),
          '--profile',
          detailState.profile
        ]);
        if (out.ok) {
          const match = (out.stdout || '').match(/已下载：(.+?)（/);
          vscode.window.showInformationMessage(`附件已下载：${match ? match[1] : '完成'}`);
        } else {
          vscode.window.showErrorMessage(`下载失败：${out.stderr || out.stdout}`);
        }
      }
    });
  }

  detailPanel.title = `#${demand.id} ${demand.code || ''}`.trim();
  detailPanel.webview.html = renderDetail(profile, demand, card, { boardUrl });
}

function activate(context) {
  extContext = context;
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  statusItem.show();
  context.subscriptions.push(statusItem);

  const tasksProvider = new TaskTreeProvider();
  const connectionsProvider = new ConnectionsProvider();
  tasksProviderRef = tasksProvider;
  tasksViewRef = vscode.window.createTreeView('wepivot.tasks', {
    treeDataProvider: tasksProvider,
    showCollapseAll: false
  });
  context.subscriptions.push(
    tasksViewRef,
    vscode.window.registerTreeDataProvider('wepivot.connections', connectionsProvider)
  );

  const register = (name, handler) =>
    context.subscriptions.push(vscode.commands.registerCommand(name, handler));

  register('wepivot.setup', commandSetup);
  register('wepivot.importFromClipboard', commandImportClipboard);
  register('wepivot.setApproverToken', async () => {
    const profile = resolveProfile();
    if (!profile) return commandSetup();
    const cfg = vscode.workspace.getConfiguration('wepivot');
    if (String(cfg.get('approverToken') || '').trim()) {
      const pick = await vscode.window.showWarningMessage(
        '人工审批密钥已由设置项 wepivot.approverToken 提供，请直接在设置中修改',
        '打开设置'
      );
      if (pick === '打开设置') {
        await vscode.commands.executeCommand(
          'workbench.action.openSettings',
          'wepivot.approverToken'
        );
      }
      return;
    }
    const current = await getApproverToken(profile);
    const value = await vscode.window.showInputBox({
      title: `设置「${profile}」人工审批密钥`,
      prompt: '在平台「AI Agent Token」页面新建角色为「仅人工审批」的 Token 后粘贴到这里',
      placeHolder: 'wpat_...',
      password: true,
      ignoreFocusOut: true,
      value: current ? '' : undefined
    });
    if (!value || !value.trim()) return;
    await extContext.secrets.store(approverKey(profile), value.trim());
    const pick = await vscode.window.showInformationMessage(
      '审批密钥已保存到编辑器安全存储（不写入项目文件，AI 无法读取）',
      '改到设置里'
    );
    if (pick === '改到设置里') {
      await cfg.update('approverToken', value.trim(), vscode.ConfigurationTarget.Global);
      await extContext.secrets.delete(approverKey(profile));
      vscode.window.showInformationMessage(
        '审批密钥已写入设置项 wepivot.approverToken（明文保存，后续可在设置里直接改）'
      );
    }
  });
  register('wepivot.toggleAuto', async () => {
    const profile = resolveProfile();
    if (!profile) return commandSetup();
    const res = await runJson(['auto', '--status', '--json', '--profile', profile]);
    const enabled = Boolean(res.data && res.data.enabled);
    const out = await run(['auto', enabled ? '--off' : '--on', '--profile', profile]);
    if (!out.ok) {
      vscode.window.showErrorMessage(`切换失败：${out.stderr || out.stdout}`);
      return;
    }
    if (enabled) {
      await stopMonitor(profile);
    } else {
      await stopMonitor(profile);
      await startMonitor(profile);
    }
    await refreshStatus();
    vscode.window.showInformationMessage(
      enabled ? `[${profile}] 已关闭自动分析` : `[${profile}] 已开启自动分析，监控已重启生效`
    );
  });
  register('wepivot.refreshTasks', async () => {
    tasksProvider.refresh();
    connectionsProvider.refresh();
    await refreshStatus();
  });
  register('wepivot.openDetail', showDetail);
  register('wepivot.showAlerts', commandShowAlerts);

  // 每 20 秒增量读取一次提醒，出问题（实施失败、鉴权失效、轮询中断等）能主动弹出来
  const alertTimer = setInterval(() => {
    pollAlerts(context).catch(() => {});
  }, 20000);
  context.subscriptions.push({ dispose: () => clearInterval(alertTimer) });
  pollAlerts(context).catch(() => {});

  register('wepivot.openTaskCard', async (node) => {
    if (!node || !node.card) {
      vscode.window.showWarningMessage('该任务还没有本地卡片，先执行一次同步');
      return;
    }
    const doc = await vscode.workspace.openTextDocument(node.card);
    await vscode.window.showTextDocument(doc, { preview: false });
  });
  register('wepivot.ackTask', async (node) => {
    if (!node || !node.demandId) return;
    const out = await run(['ack', '--id', String(node.demandId), '--profile', node.profile]);
    if (!out.ok) vscode.window.showErrorMessage(`标记失败：${out.stderr || out.stdout}`);
    tasksProvider.refresh();
    await refreshStatus();
  });
  register('wepivot.useProfile', async (profileName) => {
    if (!profileName) return;
    const mcpFile = await bindProfileToWindow(profileName);
    await startMonitor(profileName);
    tasksProvider.refresh();
    connectionsProvider.refresh();
    await refreshStatus();
    vscode.window.showInformationMessage(
      `当前窗口已绑定「${profileName}」${mcpFile ? `，MCP：${mcpFile}` : ''}`
    );
  });
  register('wepivot.selectProfile', commandSelectProfile);
  register('wepivot.startMonitor', async () => {
    const profile = resolveProfile();
    if (!profile) return commandSetup();
    await startMonitor(profile);
    await refreshStatus();
    vscode.window.showInformationMessage(`[${profile}] 监控已启动`);
  });
  register('wepivot.stopMonitor', async () => {
    const profile = resolveProfile();
    if (!profile) return;
    await stopMonitor(profile);
    await refreshStatus();
    vscode.window.showInformationMessage(`[${profile}] 监控已停止`);
  });
  register('wepivot.syncNow', commandSyncNow);
  register('wepivot.showQueue', commandShowQueue);
  register('wepivot.openLog', commandOpenLog);
  register('wepivot.openMonitor', commandOpenMonitor);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration('wepivot.profile') || event.affectsConfiguration('wepivot.coreDir')) {
        await refreshStatus();
        const profile = resolveProfile();
        const autoStart = vscode.workspace.getConfiguration('wepivot').get('autoStart');
        if (profile && autoStart) await startMonitor(profile);
      }
    })
  );

  refreshStatus();
  timer = setInterval(refreshStatus, 15000);
  context.subscriptions.push({ dispose: () => timer && clearInterval(timer) });

  setTimeout(() => tasksProvider.refresh(), 600);
  // 定时刷新任务树与状态栏，保证插件显示与平台任务列表同步
  const treeTimer = setInterval(() => {
    if (tasksProviderRef) tasksProviderRef.refresh();
    refreshStatus().catch(() => {});
  }, 45000);
  context.subscriptions.push({ dispose: () => clearInterval(treeTimer) });

  const profile = resolveProfile();
  const autoStart = vscode.workspace.getConfiguration('wepivot').get('autoStart');
  if (profile && autoStart) startMonitor(profile);
}

function deactivate() {
  if (timer) clearInterval(timer);
}

module.exports = { activate, deactivate, renderDetail, TaskTreeProvider, ConnectionsProvider };
