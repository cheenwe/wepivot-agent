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

function run(args, { cwd } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [binPath(), ...args],
      { cwd: cwd || workspaceRoot() || coreDir(), maxBuffer: 10 * 1024 * 1024 },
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

function resolveProfile() {
  const configured = vscode.workspace.getConfiguration('wepivot').get('profile');
  if (configured) return configured;
  const root = workspaceRoot();
  const candidates = [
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
  statusItem.text = `${running} WePivot ${profile} · ${data.queue_pending ?? 0}`;
  statusItem.tooltip = [
    `连接：${profile}${data.label ? `（${data.label}）` : ''}`,
    `项目：${data.project_uuid || '-'}`,
    `daemon：${data.daemon_running ? `运行中 pid=${data.pid}` : '未运行'}`,
    `游标：${data.cursor}  |  待处理：${data.queue_pending ?? 0}`,
    `心跳：${data.heartbeat_at || '-'}`,
    '点击查看任务队列'
  ].join('\n');
  statusItem.command = 'wepivot.showQueue';
}

function workspaceFolderName() {
  const folders = vscode.workspace.workspaceFolders;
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
  await refreshStatus();
}

async function commandOpenLog() {
  const file = path.join(os.homedir(), '.wepivot', 'logs', 'daemon.log');
  try {
    const doc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (_err) {
    vscode.window.showWarningMessage(`暂无日志：${file}`);
  }
}

function activate(context) {
  extContext = context;
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  statusItem.show();
  context.subscriptions.push(statusItem);

  const register = (name, handler) =>
    context.subscriptions.push(vscode.commands.registerCommand(name, handler));

  register('wepivot.setup', commandSetup);
  register('wepivot.importFromClipboard', commandImportClipboard);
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

  const profile = resolveProfile();
  const autoStart = vscode.workspace.getConfiguration('wepivot').get('autoStart');
  if (profile && autoStart) startMonitor(profile);
}

function deactivate() {
  if (timer) clearInterval(timer);
}

module.exports = { activate, deactivate };
