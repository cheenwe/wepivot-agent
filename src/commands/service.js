// 命令行子命令：wepivot install（多编辑器 MCP 与规则安装）与 wepivot service（macOS launchd 常驻服务）
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { HOME_DIR, listProfiles, ensureDir } = require('../config');
const { readPid, isRunning } = require('../state');

const BIN = path.resolve(__dirname, '..', '..', 'bin', 'wepivot.js');
const TEMPLATE_RULES = path.resolve(__dirname, '..', '..', 'templates', 'agent-rules.md');

const EDITOR_PATHS = {
  antigravity: {
    user: path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
    project: path.join('.antigravity', 'mcp.json'),
    rules: 'AGENTS.md'
  },
  cursor: {
    user: path.join(os.homedir(), '.cursor', 'mcp.json'),
    project: path.join('.cursor', 'mcp.json'),
    rules: path.join('.cursor', 'rules', 'wepivot.mdc')
  },
  trae: {
    user: path.join(os.homedir(), '.trae-cn', 'mcp.json'),
    project: path.join('.trae', 'mcp.json'),
    rules: path.join('.trae', 'rules', 'wepivot.md')
  },
  workbuddy: {
    user: path.join(os.homedir(), '.workbuddy', 'mcp.json'),
    project: path.join('.workbuddy', 'mcp.json'),
    rules: 'AGENTS.md'
  },
  qoder: {
    user: path.join(os.homedir(), '.qoder', 'mcp.json'),
    project: path.join('.qoder', 'mcp.json'),
    rules: 'AGENTS.md'
  },
  'qoder-cn': {
    user: path.join(os.homedir(), '.qoder-cn', 'mcp.json'),
    project: path.join('.qoder-cn', 'mcp.json'),
    rules: 'AGENTS.md'
  }
};

function resolveNodeBin() {
  const base = path.basename(process.execPath || '').toLowerCase();
  if (base === 'node' || base === 'node.exe') return process.execPath;
  const candidates = [
    process.env.WEPIVOT_NODE,
    '/usr/local/bin/node',
    '/opt/homebrew/bin/node',
    path.join(os.homedir(), '.local/bin/node')
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      if (fs.existsSync(bin)) return bin;
    } catch (_err) {
      /* ignore */
    }
  }
  return 'node';
}

function mcpSnippet(profileName) {
  const args = [BIN, 'mcp'];
  if (profileName) args.push('--profile', profileName);
  return {
    mcpServers: {
      wepivot: {
        command: resolveNodeBin(),
        args,
        env: { WEPIVOT_HOME: HOME_DIR }
      }
    }
  };
}

function mergeMcpConfig(file, profileName, dryRun) {
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_err) {
    current = {};
  }
  current.mcpServers = { ...(current.mcpServers || {}), ...mcpSnippet(profileName).mcpServers };
  if (!dryRun) {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  }
  return current;
}

function cmdInstall(flags) {
  const editor = String(flags.editor || 'generic').toLowerCase();
  const scope = flags.user ? 'user' : 'project';
  const projectDir = path.resolve(String(flags.project || process.cwd()));
  const dryRun = Boolean(flags['dry-run']);
  const profileName = flags.profile ? String(flags.profile) : '';

  if (editor === 'generic') {
    console.log('通用 MCP 配置（粘贴到支持 MCP 的编辑器设置里）：');
    console.log(JSON.stringify(mcpSnippet(profileName), null, 2));
    return;
  }

  const paths = EDITOR_PATHS[editor];
  if (!paths) throw new Error(`未知编辑器：${editor}（支持 antigravity / trae / cursor / workbuddy / qoder / qoder-cn / generic）`);

  const mcpFile = scope === 'user' ? paths.user : path.join(projectDir, paths.project);
  mergeMcpConfig(mcpFile, profileName, dryRun);
  if (editor === 'trae' && scope === 'user') {
    mergeMcpConfig(path.join(os.homedir(), '.trae', 'mcp.json'), profileName, dryRun);
  }

  const rulesTarget = path.join(projectDir, paths.rules);
  if (!dryRun) {
    ensureDir(path.dirname(rulesTarget));
    const body = fs.existsSync(TEMPLATE_RULES)
      ? fs.readFileSync(TEMPLATE_RULES, 'utf8')
      : '# WePivot 任务代理\n';
    if (paths.rules === 'AGENTS.md' && fs.existsSync(rulesTarget)) {
      const old = fs.readFileSync(rulesTarget, 'utf8');
      if (!old.includes('WePivot 任务代理')) fs.writeFileSync(rulesTarget, `${old}\n${body}\n`, 'utf8');
    } else {
      fs.writeFileSync(rulesTarget, body, 'utf8');
    }
  }

  console.log(`${dryRun ? '[dry-run] ' : ''}已配置 ${editor}（${scope}${profileName ? `，连接 ${profileName}` : ''}）`);
  console.log(`  MCP 配置：${mcpFile}`);
  console.log(`  规则文件：${rulesTarget}`);
}

const PLIST_LABEL = 'com.wepivot.agent';
const PLIST_PATH = path.join(os.homedir(), 'Library', 'LaunchAgents', `${PLIST_LABEL}.plist`);

function plistBody() {
  const logDir = path.join(HOME_DIR, 'logs');
  ensureDir(logDir);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${BIN}</string>
    <string>daemon</string>
  </array>
  <key>WorkingDirectory</key><string>${path.dirname(BIN)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>WEPIVOT_HOME</key><string>${HOME_DIR}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${path.join(logDir, 'daemon.log')}</string>
  <key>StandardErrorPath</key><string>${path.join(logDir, 'daemon.err.log')}</string>
</dict>
</plist>
`;
}

function cmdService(flags) {
  const action = flags.action || 'status';
  if (process.platform !== 'darwin') {
    console.log('非 macOS：请用 systemd / supervisor 托管以下命令（每个连接一个进程）：');
    console.log(`  ${process.execPath} ${BIN} daemon --profile <name>`);
    return;
  }

  if (action === 'install') {
    ensureDir(path.dirname(PLIST_PATH));
    fs.writeFileSync(PLIST_PATH, plistBody(), 'utf8');
    const uid = process.getuid ? process.getuid() : 501;
    try {
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, PLIST_PATH], { stdio: 'ignore' });
    } catch (_err) {
      try {
        execFileSync('launchctl', ['load', '-w', PLIST_PATH], { stdio: 'ignore' });
      } catch (_err2) {
        /* 已加载 */
      }
    }
    try {
      execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${PLIST_LABEL}`], { stdio: 'ignore' });
    } catch (_err) {
      /* ignore */
    }
    console.log(`已安装常驻服务：${PLIST_PATH}（自动监控全部连接）`);
    console.log(`日志：${path.join(HOME_DIR, 'logs', 'daemon.log')}`);
    return;
  }

  if (action === 'uninstall') {
    const uid = process.getuid ? process.getuid() : 501;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}/${PLIST_LABEL}`], { stdio: 'ignore' });
    } catch (_err) {
      try {
        execFileSync('launchctl', ['unload', '-w', PLIST_PATH], { stdio: 'ignore' });
      } catch (_err2) {
        /* ignore */
      }
    }
    try {
      fs.unlinkSync(PLIST_PATH);
    } catch (_err) {
      /* ignore */
    }
    console.log('已卸载常驻服务');
    return;
  }

  console.log(`plist：${PLIST_PATH}${fs.existsSync(PLIST_PATH) ? '（已安装）' : '（未安装）'}`);
  for (const item of listProfiles()) {
    const pid = readPid(item.name);
    console.log(`  ${item.name}：${isRunning(pid) ? `运行中 pid=${pid}` : '未运行'}`);
  }
}

module.exports = { cmdInstall, cmdService };
