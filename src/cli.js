// 命令行入口：多连接（profile）管理 + 监控 / 分发 / MCP / 编辑器接入
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const {
  CONFIG_PATH,
  PROFILES_DIR,
  HOME_DIR,
  loadConfig,
  loadRaw,
  saveRaw,
  loadGlobalConfig,
  saveGlobalConfig,
  ensureMigrated,
  addProfile,
  setDefaultProfile,
  removeProfile,
  bindWorkspace,
  listProfiles,
  ensureDir,
  requireConfig
} = require('./config');
const { WepivotApi } = require('./api');
const { loadState, saveState, readPid, isRunning, stopProfile } = require('./state');
const { syncOnce } = require('./sync');
const { dispatchDemand, AI_STAGE_LABELS } = require('./tasks');
const { runDaemons } = require('./daemon');
const { analyzeDemand } = require('./auto');
const { implementDemand } = require('./implement');
const { readAlerts, alertsFile } = require('./alerts');
const { checkBudget, formatTokens, formatDurationMs } = require('./finops/tracker');

const BIN = path.resolve(__dirname, '..', 'bin', 'wepivot.js');
const TEMPLATE_RULES = path.resolve(__dirname, '..', 'templates', 'agent-rules.md');

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function help() {
  console.log(`WePivot 任务代理（wepivot）

多连接（每个编辑器窗口可绑定不同项目 / Token）：
  wepivot profile add --name <连接名> --domain https://<域名> --token <wpat_xxx> --project-uuid <项目uuid> [--label 项目名] [--inbox-dir <dir>] [--default]
  wepivot profile import [--text "..."] [--file <path>] [--name <连接名>]
                                             从剪贴板（默认）/ 文本 / 文件自动解析并导入连接
  wepivot profile list [--json]
  wepivot profile use <name>                设为默认连接
  wepivot profile remove <name>
  wepivot profile bind <name> [--project <dir>]   把某个项目窗口绑定到该连接
  wepivot profile show [name]

运行：
  wepivot auto [--on|--off] [--command "<cmd>"] [--workspace <dir>] [--detect]
  wepivot auto --id <id>                      对单条需求执行一次自动分析
  wepivot auto --implementation on|off [--impl-command "<cmd>"] [--impl-workspace <dir>]
  wepivot auto --on --cli <agy|cursor-agent|claude|codex>   切换自动执行所用的 Agent CLI
               [--impl-timeout <分钟>] [--impl-max-attempts <次数>] [--impl-verify "<cmd1>;;<cmd2>"]
                                             自动实施（真实改代码，默认关闭）
  wepivot implement --id <id>                 对单条已批准需求立即执行一次实施
  wepivot approve --id <id> [--note "批准意见"] 人工确认批准（需 WEPIVOT_APPROVER_TOKEN）
  wepivot reject --id <id> [--note "修改意见"]  人工提出修改意见并驳回重析（需 WEPIVOT_APPROVER_TOKEN）
  wepivot rules [--refresh] [--json] [--profile <name>]
                                             拉取/查看平台下发的 Agent 规则（连接后第一步）
  wepivot status [--profile <name>] [--json]
  wepivot ping [--profile <name>]
  wepivot sync [--profile <name>] [--force]
  wepivot daemon [--profile <name>]          常驻长轮询（不传则跑全部连接）
  wepivot daemon --stop [--profile <name>]   停止常驻
  wepivot queue [--profile <name>] [--all] [--json]
  wepivot ack --id <id> [--profile <name>] [--note x]
  wepivot dispatch --id <id> [--profile <name>] [--force]
  wepivot download --id <id> --attachment-id <aid> [--profile <name>]
  wepivot demand --id <id> [--profile <name>]   输出需求完整 JSON（详情面板用）
  wepivot create --title "标题" [--description "描述"] [--priority high|medium|low]
                                             新建需求（需平台开放 POST /demands）

编辑器 / 服务：
  wepivot mcp [--profile <name>]             MCP stdio 服务（编辑器调用）
  wepivot install --editor <trae|cursor|workbuddy|qoder|qoder-cn|generic> [--profile <name>] [--project <dir>] [--user]
  wepivot service install|uninstall|status

未传 --profile 时按以下顺序解析：环境变量 WEPIVOT_PROFILE → 当前目录窗口绑定
（wepivot.config.json / .wepivot/workspace.json / .vscode/settings.json）→ 默认连接。
`);
}

function maskToken(token) {
  if (!token) return '';
  if (token.length <= 12) return `${token.slice(0, 3)}***`;
  return `${token.slice(0, 8)}***${token.slice(-4)}`;
}

function loadCfg(flags) {
  return loadConfig({
    profile: flags.profile ? String(flags.profile) : undefined,
    workspace: flags.project ? path.resolve(String(flags.project)) : process.cwd()
  });
}

async function cmdProfile(positional, flags) {
  const action = positional[1] || 'list';

  if (action === 'list') {
    const items = listProfiles();
    if (flags.json) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    if (!items.length) {
      console.log(`还没有连接配置。执行：wepivot profile add --name <连接名> --domain <平台域名> --token <Token> --project-uuid <项目uuid>`);
      return;
    }
    for (const item of items) {
      const mark = item.is_default ? '*' : ' ';
      console.log(`${mark} ${item.name.padEnd(14)} ${item.domain}  ${item.project_uuid || '-'}  ${item.label}`);
    }
    console.log('（* 为默认连接）');
    return;
  }

  if (action === 'show') {
    const cfg = loadCfg({ ...flags, profile: positional[2] || flags.profile });
    console.log(JSON.stringify({ ...cfg, token: maskToken(cfg.token), has_token: Boolean(cfg.token) }, null, 2));
    return;
  }

  if (action === 'add') {
    if (!flags.name) throw new Error('缺少 --name');
    const saved = addProfile({
      name: String(flags.name),
      domain: flags.domain ? String(flags.domain).replace(/\/+$/, '') : undefined,
      token: flags.token ? String(flags.token) : undefined,
      keychain_account: flags['keychain-account'] ? String(flags['keychain-account']) : undefined,
      project_uuid: flags['project-uuid'] ? String(flags['project-uuid']) : undefined,
      workspace: flags.workspace ? path.resolve(String(flags.workspace)) : undefined,
      base_branch: flags['base-branch'] ? String(flags['base-branch']) : undefined,
      label: flags.label ? String(flags.label) : undefined,
      inbox_dir: flags['inbox-dir'] ? String(flags['inbox-dir']) : undefined,
      dispatch: {
        command: flags['dispatch-command'] ? String(flags['dispatch-command']) : '',
        open_editor: flags['open-editor'] ? String(flags['open-editor']) : ''
      },
      setDefault: Boolean(flags.default) || Boolean(flags['set-default'])
    });
    console.log(`已保存连接「${flags.name}」→ ${PROFILES_DIR}/${flags.name}.json（0600）`);
    console.log(`  域名：${saved.domain}`);
    console.log(`  Token：${maskToken(saved.token)}`);
    console.log(`  项目：${saved.project_uuid || '（未指定）'}`);
    if (flags['skip-ping']) return;
    try {
      const cfg = loadConfig({ profile: String(flags.name) });
      const ping = await new WepivotApi(cfg).ping();
      console.log('自检：ping 成功');
      const projects = (ping && ping.projects) || [];
      if (projects.length) {
        console.log(`  可见项目：${projects.map((p) => `${p.name}(${p.uuid})`).join('，')}`);
      }
    } catch (err) {
      console.log(`自检失败：${err.message}`);
    }
    return;
  }

  if (action === 'import') {
    const { parseConnectionText, readClipboard } = require('./parse');
    let text = '';
    if (flags.text) text = String(flags.text);
    else if (flags.file) text = fs.readFileSync(path.resolve(String(flags.file)), 'utf8');
    else text = readClipboard();

    const parsed = parseConnectionText(text, { name: flags.name, label: flags.label });
    if (parsed.missing.length) {
      throw new Error(
        `未能解析出：${parsed.missing.join('、')}。请确认粘贴内容包含服务地址、Token 与 project_uuid`
      );
    }
    const saved = addProfile({
      name: parsed.name,
      domain: parsed.domain,
      token: parsed.token,
      project_uuid: parsed.project_uuid,
      label: parsed.label,
      setDefault: true
    });
    console.log(`已导入连接「${parsed.name}」（${parsed.label}）`);
    console.log(`  域名：${saved.domain}`);
    console.log(`  Token：${maskToken(saved.token)}`);
    console.log(`  项目：${saved.project_uuid}`);
    if (flags['skip-ping']) return;
    try {
      const cfg = loadConfig({ profile: parsed.name });
      const ping = await new WepivotApi(cfg).ping();
      console.log('自检：ping 成功');
      const projects = (ping && ping.projects) || [];
      if (projects.length) {
        console.log(`  可见项目：${projects.map((p) => `${p.name}(${p.uuid})`).join('，')}`);
      }
    } catch (err) {
      console.log(`自检失败：${err.message}`);
    }
    return;
  }

  if (action === 'use') {
    if (!positional[2]) throw new Error('缺少连接名');
    setDefaultProfile(positional[2]);
    console.log(`默认连接已切换为「${positional[2]}」`);
    return;
  }

  if (action === 'remove') {
    if (!positional[2]) throw new Error('缺少连接名');
    removeProfile(positional[2]);
    console.log(`已删除连接「${positional[2]}」`);
    return;
  }

  if (action === 'bind') {
    const name = positional[2] || flags.profile;
    if (!name) throw new Error('缺少连接名');
    const raw = loadRaw();
    if (!raw.profiles[name]) throw new Error(`连接「${name}」不存在`);
    const dir = path.resolve(String(flags.project || process.cwd()));
    const file = bindWorkspace(dir, name);
    console.log(`窗口已绑定：${dir} → ${name}（${file}）`);
    return;
  }

  throw new Error(`未知 profile 子命令：${action}`);
}

async function cmdInit(flags) {
  if (!flags.name) flags.name = flags.profile || 'default';
  return cmdProfile(['profile', 'add'], flags);
}

async function cmdConfig(flags) {
  if (
    flags['max-concurrent'] ||
    flags.editor ||
    flags['daily-max-tokens'] !== undefined ||
    flags['daily-budget-usd'] !== undefined
  ) {
    const g = loadGlobalConfig();
    if (flags['max-concurrent']) g.max_concurrent_agents = Math.max(Number(flags['max-concurrent']) || 3, 1);
    if (flags.editor) g.editor = String(flags.editor);
    if (flags['daily-max-tokens'] !== undefined) g.daily_max_tokens = Math.max(Number(flags['daily-max-tokens']) || 0, 0);
    if (flags['daily-budget-usd'] !== undefined) g.daily_budget_usd = Math.max(Number(flags['daily-budget-usd']) || 0, 0);
    const saved = saveGlobalConfig(g);
    console.log(JSON.stringify({ config_path: CONFIG_PATH, ...saved }, null, 2));
    return;
  }
  if (flags['max-tokens-per-task'] !== undefined) {
    const raw = loadRaw();
    const cfg = loadCfg(flags);
    raw.profiles[cfg.name].max_tokens_per_task = Math.max(Number(flags['max-tokens-per-task']) || 0, 0);
    saveRaw(raw);
    console.log(JSON.stringify({ profile: cfg.name, max_tokens_per_task: raw.profiles[cfg.name].max_tokens_per_task }, null, 2));
    return;
  }
  ensureMigrated();
  const cfg = loadCfg(flags);
  console.log(
    JSON.stringify({ ...cfg, token: maskToken(cfg.token), has_token: Boolean(cfg.token) }, null, 2)
  );
}

async function cmdPing(flags) {
  const cfg = requireConfig(loadCfg(flags));
  console.log(JSON.stringify(await new WepivotApi(cfg).ping(), null, 2));
}

async function cmdRules(flags) {
  const cfg = requireConfig(loadCfg(flags));
  const { ensureRules } = require('./rules');
  const rules = await ensureRules(cfg, new WepivotApi(cfg), { force: Boolean(flags.refresh) });
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          profile: cfg.name,
          fetched_at: rules.meta.fetched_at || '',
          spec_version: rules.meta.spec_version || '',
          refreshed: rules.refreshed,
          local_file: path.join(rules.dir, 'instructions.md'),
          instructions: rules.instructions || '',
          error: rules.error || ''
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    `连接：${cfg.name}｜spec：${rules.meta.spec_version || '-'}｜拉取时间：${rules.meta.fetched_at || '-'}${
      rules.refreshed ? '（本次已刷新）' : '（使用缓存）'
    }`
  );
  console.log(`本地文件：${path.join(rules.dir, 'instructions.md')}`);
  if (rules.error) console.log(`注意：${rules.error}`);
  console.log('---');
  console.log(rules.instructions || '（平台未返回规则文本）');
}

function detectAgents() {
  const { execFileSync } = require('child_process');
  const found = [];
  for (const bin of ['cursor-agent', 'claude', 'codex', 'agy']) {
    try {
      execFileSync('sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' });
      found.push(bin);
    } catch (_err) {
      /* not found */
    }
  }
  return found;
}

// 可直连 MCP 的编辑器（Trae / WorkBuddy 没有无头 CLI，靠编辑器内的 Agent 调用 wepivot_* 工具）
function detectEditors() {
  const found = [];
  const checks = [
    { key: 'trae', cli: '/usr/local/bin/trae', apps: ['Trae CN', 'Trae'] },
    { key: 'qoder', cli: '', apps: ['Qoder', 'Qoder IDE'] },
    { key: 'qoder-cn', cli: '', apps: ['Qoder CN'] },
    { key: 'workbuddy', cli: '', apps: ['WorkBuddy', 'WorkBuddy AI'] }
  ];
  for (const item of checks) {
    let hit = false;
    if (item.cli) {
      try {
        hit = fs.existsSync(item.cli);
      } catch (_err) {
        /* ignore */
      }
    }
    if (!hit && process.platform === 'darwin') {
      hit = item.apps.some((app) => fs.existsSync(`/Applications/${app}.app`));
    }
    if (hit) found.push(item.key);
  }
  return found;
}

// 安全 stdin 管道模式推荐命令（已废除不安全的 $(cat {prompt}) Shell 拼接）
function recommendedCommand(bin) {
  if (bin === 'cursor-agent') {
    return 'cursor-agent -p --mode plan --trust';
  }
  if (bin === 'claude') return 'claude -p';
  if (bin === 'codex') return 'codex exec -';
  // agy 的 -p 只接受紧跟其后的参数作为 prompt，需用 sh 从 stdin 读取后再传入
  if (bin === 'agy') return `sh -c 'agy --mode plan -p "$(cat)"'`;
  return '';
}

// 实施需要写权限：去掉 plan 模式，保留非交互，Prompt 由 stdin 管道传入
function recommendedImplementCommand(bin) {
  if (bin === 'cursor-agent') return 'cursor-agent -p --trust';
  if (bin === 'claude') return 'claude -p --permission-mode acceptEdits';
  if (bin === 'codex') return 'codex exec --full-auto -';
  if (bin === 'agy')
    return `sh -c 'agy --mode accept-edits --dangerously-skip-permissions -p "$(cat)"'`;
  return '';
}

async function cmdImplement(flags) {
  const cfg = requireConfig(loadCfg(flags));
  if (!flags.id) throw new Error('缺少 --id');
  const impl = cfg.auto_implementation || {};
  if (!impl.command) {
    throw new Error(
      "未配置实施命令，先执行：wepivot auto --implementation on --impl-command '<命令>' --impl-workspace <项目目录>"
    );
  }
  if (!impl.workspace) {
    throw new Error('未配置实施工作目录，先执行：wepivot auto --impl-workspace <项目目录>');
  }
  const api = new WepivotApi(cfg);
  const state = loadState(cfg.name);
  const demand = await api.getDemand(flags.id);
  if (!demand) throw new Error(`需求 #${flags.id} 不存在`);
  const out = await dispatchDemand(api, cfg, state, flags.id, {});
  const cardFile = out.skipped ? (state.queue[String(flags.id)] || {}).card : out.file;
  const result = await implementDemand(api, cfg, state, demand, {
    cardFile,
    force: true,
    log: (msg) => console.log(msg)
  });
  saveState(cfg.name, state);
  console.log(JSON.stringify(result, null, 2));
}

async function cmdHumanDecision(action, flags) {
  const cfg = requireConfig(loadCfg(flags));
  const token = String(process.env.WEPIVOT_APPROVER_TOKEN || '').trim();
  if (!token) {
    throw new Error('缺少人工审批密钥：请设置 WEPIVOT_APPROVER_TOKEN（approver 角色 Token）');
  }
  if (!flags.id) throw new Error('缺少 --id');
  const api = new WepivotApi({ ...cfg, token });
  const payload = {
    approval_note: flags.note ? String(flags.note) : undefined
  };
  const data =
    action === 'reject'
      ? await api.humanReject(flags.id, payload)
      : await api.humanApprove(flags.id, payload);
  const demand = data && data.demand;
  console.log(
    JSON.stringify(
      { ok: true, demand: demand ? { id: demand.id, code: demand.code, ai_stage: demand.ai_stage } : null },
      null,
      2
    )
  );
}

// 人工把任务交给指定执行器（如 trae）推进
async function cmdHandoff(flags) {
  const cfg = requireConfig(loadCfg(flags));
  if (!flags.id) throw new Error('缺少 --id');
  const agent = String(flags.agent || 'trae').trim().toLowerCase();
  const api = new WepivotApi(cfg);
  const data = await api.handoff(flags.id, {
    agent,
    note: flags.note ? String(flags.note) : undefined,
    agent_name: process.env.WEPIVOT_AGENT_NAME || 'Trae（编辑器）'
  });
  const demand = data && data.demand;
  console.log(
    JSON.stringify(
      {
        ok: true,
        demand: demand
          ? {
              id: demand.id,
              code: demand.code,
              ai_stage: demand.ai_stage,
              ai_preferred_agent: demand.ai_preferred_agent
            }
          : null
      },
      null,
      2
    )
  );
}

async function cmdAuto(flags) {  const cfg = requireConfig(loadCfg(flags));

  if (flags.detect) {
    const found = detectAgents();
    if (found.length) {
      console.log('检测到无头 Agent CLI：');
      for (const bin of found) {
        console.log(`  ${bin} → wepivot auto --on --command '${recommendedCommand(bin)}'`);
      }
    } else {
      console.log('未检测到可无头执行的 Agent CLI（cursor-agent / claude / codex / agy）');
    }
    const editors = detectEditors();
    if (editors.length) {
      console.log('\n检测到可直连 MCP 的编辑器（在其中直接调用 wepivot_* 工具）：');
      for (const editor of editors) {
        console.log(
          `  ${editor} → wepivot install --editor ${editor} --project ${process.cwd()} --profile ${cfg.name}`
        );
      }
    }
    return;
  }

  const raw = loadRaw();
  const profile = raw.profiles[cfg.name];
  const auto = { ...(profile.auto_analysis || {}) };
  const impl = { ...(profile.auto_implementation || {}) };

  const implTouched =
    flags.implementation ||
    flags['impl-command'] ||
    flags['impl-workspace'] ||
    flags['impl-model'] ||
    flags['impl-timeout'] ||
    flags['impl-verify'] ||
    flags['impl-max-attempts'] ||
    flags['base-branch'] ||
    flags['auto-push'] ||
    flags.worktree;

  if (flags['max-concurrent']) {
    raw.max_concurrent_agents = Math.max(Number(flags['max-concurrent']) || 3, 1);
  }

  if (flags.on || flags.off || flags.command || flags.workspace || flags.model || flags.timeout || flags['max-concurrent'] || flags.cli || implTouched) {
    if (flags.on) auto.enabled = true;
    if (flags.off) auto.enabled = false;
    if (flags.command) auto.command = String(flags.command);
    if (flags.model) auto.model = String(flags.model);
    if (flags.workspace) {
      auto.workspace = path.resolve(String(flags.workspace));
      profile.workspace = auto.workspace;
    }
    if (flags.timeout) auto.timeout_minutes = Number(flags.timeout);
    if (flags.cli) {
      const bin = String(flags.cli);
      const analysisCmd = recommendedCommand(bin);
      if (!analysisCmd) throw new Error(`不支持的 --cli：${bin}（可选 agy / cursor-agent / claude / codex）`);
      auto.command = analysisCmd;
      if (impl.enabled || implTouched) {
        const implCmd = recommendedImplementCommand(bin);
        if (implCmd) impl.command = implCmd;
      }
    }
    if (auto.enabled && !auto.command) {
      const fallback = detectAgents()[0];
      if (fallback) auto.command = recommendedCommand(fallback);
    }

    const implFlag = typeof flags.implementation === 'string' ? flags.implementation : '';
    if (implFlag === 'on') impl.enabled = true;
    if (implFlag === 'off') impl.enabled = false;
    if (flags['impl-command']) impl.command = String(flags['impl-command']);
    if (flags['impl-model']) impl.model = String(flags['impl-model']);
    if (flags['impl-workspace']) {
      impl.workspace = path.resolve(String(flags['impl-workspace']));
      if (!profile.workspace) profile.workspace = impl.workspace;
    }
    if (flags['base-branch']) {
      impl.base_branch = String(flags['base-branch']);
      profile.base_branch = impl.base_branch;
    }
    if (flags['auto-push'] === 'on' || flags['auto-push'] === true) impl.auto_push = true;
    if (flags['auto-push'] === 'off') impl.auto_push = false;
    if (flags.worktree === 'on' || flags.worktree === true) impl.use_worktree = true;
    if (flags.worktree === 'off') impl.use_worktree = false;
    if (flags['impl-timeout']) impl.timeout_minutes = Number(flags['impl-timeout']);
    if (flags['impl-max-attempts']) impl.max_attempts = Number(flags['impl-max-attempts']);
    if (flags['impl-verify']) {
      impl.verify_commands = String(flags['impl-verify'])
        .split(';;')
        .map((item) => item.trim())
        .filter(Boolean);
    }
    if (impl.enabled && !impl.command) {
      const fallback = detectAgents()[0];
      if (fallback) impl.command = recommendedImplementCommand(fallback);
    }

    profile.auto_analysis = auto;
    profile.auto_implementation = impl;
    saveRaw(raw);
    console.log(`[${cfg.name}] 全局最大并行 Agent 数：${raw.max_concurrent_agents || 3}`);
    console.log(`[${cfg.name}] 自动分析：${auto.enabled ? '已开启' : '已关闭'}`);
    if (auto.command) console.log(`  命令：${auto.command}`);
    if (auto.model) console.log(`  模型：${auto.model}`);
    if (auto.workspace) console.log(`  工作目录：${auto.workspace}`);
    console.log(`  超时：${auto.timeout_minutes || 20} 分钟`);
    console.log(`[${cfg.name}] 自动实施：${impl.enabled ? '已开启' : '已关闭'}（git worktree 沙箱：${impl.use_worktree !== false ? '开启' : '关闭'}，自动推送：${impl.auto_push ? '开启' : '关闭'}）`);
    if (impl.command) console.log(`  命令：${impl.command}`);
    if (impl.model) console.log(`  模型：${impl.model}`);
    console.log(`  工作目录：${impl.workspace || '（未配置，自动实施不会启动）'}`);
    if (impl.base_branch) console.log(`  基线分支：${impl.base_branch}`);
    console.log(`  超时：${impl.timeout_minutes || 60} 分钟｜重试上限：${impl.max_attempts || 2} 次`);
    if (impl.verify_commands && impl.verify_commands.length) {
      console.log(`  验证命令：${impl.verify_commands.join(' ;; ')}`);
    }
    return;
  }

  if (flags.id) {
    const api = new WepivotApi(cfg);
    const state = loadState(cfg.name);
    const demand = await api.getDemand(flags.id);
    if (!demand) throw new Error(`需求 #${flags.id} 不存在`);
    const out = await dispatchDemand(api, cfg, state, flags.id, {});
    const cardFile = out.skipped
      ? (state.queue[String(flags.id)] || {}).card
      : out.file;
    const result = await analyzeDemand(api, cfg, state, demand, {
      cardFile,
      log: (msg) => console.log(msg)
    });
    saveState(cfg.name, state);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const status = {
    profile: cfg.name,
    enabled: Boolean(auto.enabled),
    command: auto.command || '',
    workspace: auto.workspace || '',
    timeout_minutes: auto.timeout_minutes || 20,
    implementation: {
      enabled: Boolean(impl.enabled),
      command: impl.command || '',
      workspace: impl.workspace || '',
      timeout_minutes: impl.timeout_minutes || 60,
      max_attempts: impl.max_attempts || 2,
      verify_commands: impl.verify_commands || []
    },
    detected: detectAgents()
  };
  if (flags.json) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  console.log(`[${status.profile}] 自动分析：${status.enabled ? '已开启' : '未开启'}`);
  console.log(`  命令：${status.command || '（未配置）'}`);
  console.log(`  工作目录：${status.workspace || '（未配置，使用当前目录）'}`);
  console.log(
    `[${status.profile}] 自动实施：${status.implementation.enabled ? '已开启' : '未开启'}${
      status.implementation.enabled && !status.implementation.workspace ? '（缺少工作目录，不会启动）' : ''
    }`
  );
  console.log(`  命令：${status.implementation.command || '（未配置）'}`);
  console.log(`  工作目录：${status.implementation.workspace || '（未配置）'}`);
  if (status.detected.length) console.log(`  可用 CLI：${status.detected.join(', ')}`);
}

function cmdAlerts(flags) {
  const cfg = loadCfg(flags);
  const list = readAlerts(cfg.name, { limit: Number(flags.limit) || 20 });
  if (flags.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (!list.length) {
    console.log(`暂无提醒（${alertsFile(cfg.name)}）`);
    return;
  }
  for (const item of list) {
    const tag = item.level === 'error' ? '✖' : item.level === 'warning' ? '!' : '·';
    const at = String(item.at || '').slice(5, 16).replace('T', ' ');
    console.log(`${tag} ${at}  ${item.title}${item.demand_id ? ` (#${item.demand_id})` : ''}`);
    if (item.message) console.log(`      ${item.message}`);
  }
}

function buildFinopsSnapshot(profileName) {
  const budget = checkBudget(profileName);
  const today = budget.today || {};
  return {
    date: budget.date,
    input_tokens: today.input_tokens || 0,
    output_tokens: today.output_tokens || 0,
    total_tokens: today.total_tokens || 0,
    estimated_cost_usd: today.estimated_cost_usd || 0,
    credits_used: today.credits_used || 0,
    quota_exhausted_runs: today.quota_exhausted_runs || 0,
    agents: today.agents || {},
    duration_ms: today.duration_ms || 0,
    avg_duration_ms: today.avg_duration_ms || 0,
    runs: today.runs || 0,
    succeeded: today.succeeded || 0,
    failed: today.failed || 0,
    models: today.models || {},
    budget_exceeded: budget.exceeded,
    budget_code: budget.code,
    budget_status: budget.status_label,
    budget_reason: budget.reason || '',
    limits: budget.limits
  };
}

function cmdStatus(flags) {
  if (flags.all || flags.json) {
    const profiles = listProfiles();
    const raw = loadRaw();
    const payload = profiles.map((item) => {
      const state = loadState(item.name);
      const pid = readPid(item.name);
      const finops = buildFinopsSnapshot(item.name);
      return {
        profile: item.name,
        label: item.label,
        domain: item.domain,
        project_uuid: item.project_uuid,
        is_default: item.is_default,
        daemon_running: isRunning(pid),
        pid: pid || null,
        cursor: state.cursor,
        last_event_at: state.last_event_at,
        last_sync_at: state.last_sync_at,
        heartbeat_at: state.heartbeat_at,
        queue_pending: Object.values(state.queue || {}).filter((q) => !q.acked).length,
        queue_total: Object.keys(state.queue || {}).length,
        stats: state.stats,
        finops,
        auto_analysis: (raw.profiles[item.name] || {}).auto_analysis || {},
        inbox_dir: item.inbox_dir
      };
    });
    if (flags.json) {
      console.log(JSON.stringify(flags.all ? payload : payload.find((p) => p.profile === loadCfg(flags).name), null, 2));
    } else {
      console.log(
        `${'状态'.padEnd(3)} ${'连接'.padEnd(14)} ${'游标'.padEnd(6)} ${'待处理'.padEnd(6)} ${'今日 Token'.padEnd(11)} ${'今日耗时'.padEnd(9)} ${'预算状态'.padEnd(16)} 心跳`
      );
      for (const item of payload) {
        const f = item.finops || {};
        console.log(
          `${item.daemon_running ? '●' : '○'}   ${item.profile.padEnd(14)} ${String(item.cursor).padEnd(6)} ${String(
            item.queue_pending
          ).padEnd(6)} ${formatTokens(f.total_tokens || 0).padEnd(11)} ${formatDurationMs(
            f.duration_ms || 0
          ).padEnd(9)} ${String(f.budget_status || '未限额').padEnd(16)} ${item.heartbeat_at || '-'}`
        );
      }
    }
    return;
  }

  const cfg = loadCfg(flags);
  const state = loadState(cfg.name);
  const pid = readPid(cfg.name);
  const items = Object.values(state.queue || {});
  const finops = buildFinopsSnapshot(cfg.name);
  console.log('WePivot 本地状态');
  console.log(`  连接：${cfg.name}（${cfg.label}）`);
  console.log(`  域名：${cfg.domain || '（未配置）'}`);
  console.log(`  项目：${cfg.project_uuid || '-'}`);
  console.log(`  daemon：${isRunning(pid) ? `运行中（pid=${pid}）` : '未运行'}`);
  console.log(`  游标：${state.cursor}`);
  console.log(`  最近事件：${state.last_event_at || '-'}`);
  console.log(`  最近扫描：${state.last_sync_at || '-'}`);
  console.log(`  心跳：${state.heartbeat_at || '-'}`);
  console.log(`  队列：${items.filter((item) => !item.acked).length} 待处理 / ${items.length} 总计`);
  console.log(
    `  今日 Token：${formatTokens(finops.total_tokens)}（输入 ${formatTokens(finops.input_tokens)} / 输出 ${formatTokens(
      finops.output_tokens
    )}，共 ${finops.runs} 次）`
  );
  console.log(
    `  今日耗时：${formatDurationMs(finops.duration_ms)}（平均单次 ${formatDurationMs(finops.avg_duration_ms)}）`
  );
  const agentEntries = Object.values(finops.agents || {});
  if (agentEntries.length) {
    console.log(
      `  执行器：${agentEntries
        .map(
          (a) =>
            `${a.label || a.agent} ${a.runs} 次${a.credits_used ? ` / ${a.credits_used} 积分` : ''}${
              a.quota_exhausted_runs ? ` / 额度耗尽 ${a.quota_exhausted_runs} 次` : ''
            }`
        )
        .join('；')}`
    );
  }
  console.log(
    `  预算状态：${finops.budget_status}${finops.budget_reason ? ` — ${finops.budget_reason}` : ''}`
  );
  console.log(`  自动分析：${cfg.auto_analysis && cfg.auto_analysis.enabled ? '已开启' : '未开启'}`);
  console.log(
    `  自动实施：${cfg.auto_implementation && cfg.auto_implementation.enabled ? '已开启' : '未开启'}${
      cfg.auto_implementation && cfg.auto_implementation.workspace
        ? `（${cfg.auto_implementation.workspace}）`
        : ''
    }`
  );
  console.log(`  收件箱：${cfg.inbox_dir}`);
  if (state.stats) console.log(`  统计：${JSON.stringify(state.stats)}`);
}

async function cmdSync(flags) {
  const cfg = requireConfig(loadCfg(flags));
  const api = new WepivotApi(cfg);
  const state = loadState(cfg.name);
  const out = await syncOnce(api, cfg, state, {
    force: Boolean(flags.force),
    log: (msg) => console.log(msg)
  });
  saveState(cfg.name, state);
  console.log(
    `[${cfg.name}] 分发 ${out.dispatched}，跳过 ${out.skipped}，失败 ${out.failed}；收件箱 ${cfg.inbox_dir}`
  );
}

async function cmdDaemon(flags) {
  if (flags.stop) {
    const names = flags.profile ? [String(flags.profile)] : listProfiles().map((p) => p.name);
    for (const name of names) {
      const out = stopProfile(name);
      console.log(`[${name}] ${out.ok ? `已停止 pid=${out.pid}` : '未运行或停止失败'}`);
    }
    return;
  }

  const profiles = flags.profile
    ? [loadConfig({ profile: String(flags.profile), workspace: process.cwd() })]
    : listProfiles().map((p) => loadConfig({ profile: p.name }));
  if (!profiles.length) throw new Error('还没有连接配置，先执行 wepivot profile add');
  const cfgs = profiles.map((cfg) => requireConfig(cfg));
  await runDaemons(cfgs);
}

function cmdQueue(flags) {
  const cfg = loadCfg(flags);
  const state = loadState(cfg.name);
  const items = Object.values(state.queue || {})
    .filter((item) => flags.all || !item.acked)
    .sort((a, b) => String(a.dispatched_at).localeCompare(String(b.dispatched_at)))
    .map((item) => ({
      ...item,
      ai_stage_label:
        item.ai_stage_label || AI_STAGE_LABELS[item.ai_stage] || item.ai_stage || ''
    }));

  if (flags.json) {
    console.log(JSON.stringify({ profile: cfg.name, items }, null, 2));
    return;
  }
  if (!items.length) {
    console.log(`[${cfg.name}] 队列为空`);
    return;
  }
  for (const item of items) {
    console.log(
      `${item.acked ? '✓' : '•'} #${item.id} ${item.code || ''} [${item.ai_stage_label || item.stage}] ${item.title || ''} → ${item.card}`
    );
  }
}

function cmdAck(flags) {
  if (!flags.id) throw new Error('缺少 --id');
  const cfg = loadCfg(flags);
  const state = loadState(cfg.name);
  const key = String(flags.id);
  if (!state.queue[key]) throw new Error(`[${cfg.name}] 队列中没有 #${flags.id}`);
  state.queue[key].acked = true;
  state.queue[key].ack_note = flags.note || '';
  state.queue[key].acked_at = new Date().toISOString();
  saveState(cfg.name, state);
  console.log(`[${cfg.name}] 已标记 #${flags.id} 为已处理`);
}

async function cmdDemand(flags) {
  const cfg = requireConfig(loadCfg(flags));
  if (!flags.id) throw new Error('缺少 --id');
  const api = new WepivotApi(cfg);
  const demand = await api.getDemand(flags.id);
  console.log(JSON.stringify({ profile: cfg.name, demand }, null, 2));
}

async function cmdCreate(flags) {
  const cfg = requireConfig(loadCfg(flags));
  if (!flags.title) throw new Error('缺少 --title');
  const api = new WepivotApi(cfg);
  const payload = { title: String(flags.title), description: String(flags.description || '') };
  if (flags.priority) payload.priority = String(flags.priority);
  if (flags.type) payload.demand_type = String(flags.type);
  try {
    const demand = await api.createDemand(payload);
    console.log(JSON.stringify({ profile: cfg.name, demand }, null, 2));
  } catch (err) {
    if (err.status === 404 || err.status === 405) {
      throw new Error(
        `平台暂未提供新建需求接口（HTTP ${err.status}），请先在平台手动建单；接口上线后此命令自动可用`
      );
    }
    throw err;
  }
}

async function cmdDownload(flags) {  const cfg = requireConfig(loadCfg(flags));
  if (!flags.id || !flags['attachment-id']) throw new Error('缺少 --id 或 --attachment-id');
  const api = new WepivotApi(cfg);
  const demand = await api.getDemand(flags.id);
  const att = ((demand && demand.attachments) || []).find(
    (item) => String(item.id) === String(flags['attachment-id'])
  );
  const name = (att && (att.file_name || att.filename || att.name)) || `attachment-${flags['attachment-id']}`;
  const dir = flags.out || path.join(cfg.inbox_dir, 'attachments', String(flags.id));
  ensureDir(dir);
  const file = path.join(dir, path.basename(name));
  const { buffer } = await api.downloadAttachment(flags.id, flags['attachment-id']);
  fs.writeFileSync(file, buffer);
  console.log(`已下载：${file}（${buffer.length} 字节）`);
}

function cmdMcp(flags) {
  const cfg = requireConfig(loadCfg(flags));
  const { startMcp } = require('./mcp');
  startMcp(cfg);
}

// ---- 编辑器接入 ----
const EDITOR_PATHS = {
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

// 编辑器内执行 install 时 process.execPath 可能是 Electron Helper，不能当作 node 使用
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
  if (!paths) throw new Error(`未知编辑器：${editor}（支持 trae / cursor / workbuddy / qoder / qoder-cn / generic）`);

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

// ---- 后台常驻（macOS launchd）----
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

async function cmdDispatch(flags) {
  const cfg = requireConfig(loadCfg(flags));
  if (!flags.id) throw new Error('缺少 --id');
  const api = new WepivotApi(cfg);
  const state = loadState(cfg.name);
  const out = await dispatchDemand(api, cfg, state, flags.id, { force: Boolean(flags.force) });
  saveState(cfg.name, state);
  console.log(JSON.stringify(out, null, 2));
}

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const command = positional[0] || 'help';
  try {
    switch (command) {
      case 'profile':
        await cmdProfile(positional, flags);
        break;
      case 'init':
        await cmdInit(flags);
        break;
      case 'config':
        await cmdConfig(flags);
        break;
      case 'ping':
        await cmdPing(flags);
        break;
      case 'rules':
        await cmdRules(flags);
        break;
      case 'auto':
        await cmdAuto(flags);
        break;
      case 'implement':
        await cmdImplement(flags);
        break;
      case 'alerts':
        cmdAlerts(flags);
        break;
      case 'approve':
        await cmdHumanDecision('approve', flags);
        break;
      case 'reject':
        await cmdHumanDecision('reject', flags);
        break;
      case 'handoff':
        await cmdHandoff(flags);
        break;
      case 'status':
        cmdStatus(flags);
        break;
      case 'sync':
        await cmdSync(flags);
        break;
      case 'daemon':
        await cmdDaemon(flags);
        break;
      case 'queue':
        cmdQueue(flags);
        break;
      case 'ack':
        cmdAck(flags);
        break;
      case 'download':
        await cmdDownload(flags);
        break;
      case 'demand':
        await cmdDemand(flags);
        break;
      case 'create':
        await cmdCreate(flags);
        break;
      case 'mcp':
        cmdMcp(flags);
        break;
      case 'install':
        cmdInstall(flags);
        break;
      case 'service':
        cmdService({ ...flags, action: positional[1] || flags.action || 'status' });
        break;
      case 'dispatch':
        await cmdDispatch(flags);
        break;
      default:
        help();
    }
  } catch (err) {
    console.error(`错误：${err.message}`);
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs };
