<p align="center">
  <img src="assets/icon-512.png" width="96" alt="wepivot-agent" />
</p>

# wepivot-agent

把 WePivot 项目与需求协作平台接进你常用的 AI 编辑器：**配好域名 + Token 后，后台常驻长轮询**，
新需求 / 打回 / 已批准任务会自动生成任务卡片并分发；编辑器里的 Agent 通过 MCP 工具直接认领、提交、回传。

仓库：<https://github.com/cheenwe/wepivot-agent>

## 需求拆解（对应你的原始诉求）

| 诉求 | 实现 |
| --- | --- |
| 后台持续接收平台请求，不再靠人工盯着 | `wepivot daemon` 常驻，游标长轮询 `/events?wait_seconds=20`，断线指数退避重连 |
| 及时处理任务 | 事件到达即拉详情、写任务卡片；另有 5 分钟全量扫描兜底，防止事件漏收 |
| 接收与分发任务 | 卡片落到 `inbox/<连接名>/<阶段>/`，支持 shell 钩子与自动打开编辑器；`wepivot queue` 统一查看 |
| 只配域名 + Token 即可用 | 复制平台凭证文本 → 一键导入（剪贴板自动解析），配置存 `~/.wepivot/config.json`（600） |
| 支持 Trae / Cursor / WorkBuddy 等 | 标准 MCP（stdio）服务 + 编辑器扩展，按窗口绑定不同项目 / Token |
| 进入分析队列后自动分析 | 可开启 `auto_analysis`：daemon 自动认领 → 调用本地 Agent CLI（只读）→ 解析报告 → 提交送审 |
| 批准后自动实施 | 可开启 `auto_implementation`（默认关）：daemon 自动认领 → 按批准清单改代码 → 跑测试门禁 → 回传平台 |
| 项目放在 ~/workspace/ai | 本项目即 `~/workspace/ai/wepivot-agent` |

## 架构

```
WePivot 平台
   │  /api/open/agent/events（游标长轮询，最长挂起 20s）
   ▼
wepivot daemon（launchd 常驻，可同时监控多个连接）
   ├─ 启动即拉取平台规则 /instructions.md + /spec（每 6 小时刷新）
   ├─ 增量事件 → 去重 → 拉需求详情 → 渲染任务卡片
   ├─ 每 5 分钟全量扫描 pending_analysis,rejected / approved 兜底
   └─ 分发：inbox/<连接名>/ 卡片 + queue/*.json + 可选 shell 钩子 / 自动打开编辑器

编辑器（Trae / Cursor / WorkBuddy）
   ├─ MCP initialize 注入平台规则全文（wepivot_get_rules 可刷新）
   └─ MCP: queue / get_demand / claim_* / submit_* / complete_* / documents ...
```

## 一键配置（推荐）

前提：Node.js ≥ 18；已拿到平台的「服务地址 / Token / project_uuid」文本（整段复制即可）。

```bash
cd ~/workspace/ai/wepivot-agent

# 一条命令完成：解析剪贴板 → 保存连接 → 装编辑器扩展 → 装后台常驻 → 首次同步
./scripts/setup.sh

# 已经有连接、只想装扩展与常驻
./scripts/setup.sh --skip-clipboard
```

也可以在编辑器里完成：装好扩展后，命令面板执行 **`WePivot: 从剪贴板导入连接`**，
会自动完成「解析 → 保存连接 → 绑定当前窗口 → 写本窗口 MCP 配置 → 启动监控」。

首次配置后：

1. 重启 Trae / Cursor / WorkBuddy；
2. 状态栏出现 `WePivot <连接名> · <待处理数>`；
3. 让 Agent 先调用 `wepivot_get_rules`（规则已随 MCP 连接注入），再 `wepivot_queue` 领任务。

> Token 只保存在本机 `~/.wepivot/config.json`（600）与编辑器 SecretStorage，不会写入仓库。

## 手动配置（分步，排查用）

```bash
cd ~/workspace/ai/wepivot-agent

# 1. 新增一个连接（可加多个：不同项目 / 不同 Token）
node bin/wepivot.js profile add \
  --name <连接名> --label <项目名> \
  --domain https://<平台域名> \
  --token wpat_xxxxxxxxxxxxxxxx \
  --project-uuid <项目uuid> \
  --default

# 2. 把某个项目窗口绑定到这个连接（写项目内 wepivot.config.json）
node bin/wepivot.js profile bind <连接名> --project ~/workspace/project/<项目目录>

# 3. 立即全量扫描一次，生成当前待办卡片
node bin/wepivot.js sync --profile <连接名>

# 4. 安装后台常驻（macOS launchd：自动监控全部连接、崩溃自动拉起）
node bin/wepivot.js service install

# 5. 查看状态 / 队列
node bin/wepivot.js status --all
node bin/wepivot.js queue --profile <连接名>
```

## 多连接与按窗口绑定

- 所有连接存在 `~/.wepivot/config.json` 的 `profiles` 下，Token 仅本机 600 权限保存。
- 解析顺序：`--profile` > 环境变量 `WEPIVOT_PROFILE` > 窗口绑定文件 > 默认连接 > 第一个连接。
- 窗口绑定文件（按优先级）：`<项目>/wepivot.config.json`、`<项目>/.wepivot/workspace.json`、`<项目>/.vscode/settings.json` 的 `wepivot.profile`。
- 每个连接的状态、队列、收件箱互相隔离：`~/.wepivot/state-<name>.json`、`inbox/<name>/`。
- 多项目并行时：每个项目一个连接 + 项目内 `wepivot.config.json` 绑定，编辑器 MCP 配置里显式写 `--profile <连接名>`，
  不要让多个项目共用全局默认连接（否则会串项目）；每个连接可用 `wepivot daemon --profile <连接名>` 各跑一个守护进程。
- 常用命令：

```bash
wepivot profile list                 # 查看所有连接（* 为默认）
wepivot profile use other            # 切默认连接
wepivot profile show <连接名>        # 查看单个连接（Token 脱敏）
wepivot profile remove other
wepivot daemon --profile <连接名>    # 只跑某个连接
wepivot daemon --stop                # 停止全部连接
```

## 人工审批（编辑器内一键批准）

平台新增了 `POST /api/open/agent/demands/:id/human_approve`，并新增 Token 角色「仅人工审批（approver）」：

- 普通 AI Token（`all` / `analyzer` / `executor`）调用一律 **403**，AI 无法自行批准；
- 审批密钥只保存在编辑器安全存储（macOS Keychain），不写入任何项目文件，Agent 读不到；
- 必须由人在详情面板点「批准（人工确认）」并在弹窗中再次确认后才会调用。

配置步骤：

1. 平台 → 系统管理 → AI Agent Token → 新建角色为「仅人工审批」的 Token（绑定项目/研发负责人）；
2. 编辑器命令面板执行 `WePivot: 设置人工审批密钥`，粘贴该 Token；
3. 打开待批准需求 → 点「批准（人工确认）」→ 确认 → 状态变为「已批准·待实施」。

## AI 业务审批（低风险自动批准，高风险转人工）

分析完成进入 `awaiting_approval` 后，可选的 `approver` 角色 Agent 会做业务预审：

- **规则可批准，LLM 只能否决**：先按确定性规则分级；只有规则判定 low 才调用 approver LLM 复核，LLM `veto=true` 或 `risk_level != low` 一律转人工，不能把规则高风险升为低风险。
- **低风险白名单**：单模块、改动文件 ≤3、无新增文件、预估工时 0–4h、无 DB/迁移/权限/鉴权/菜单/资金/核销/成本等高风险关键词、分析文档含明确验收标准、改造清单均为 low 风险。
- **强制转人工（高风险）**：命中 DB 迁移/批量修复/回填、权限/角色/菜单/Token、开票/回款/结算/核销/成本/合同价；跨 ≥2 个模块；改动 >5 文件或新增 ≥2 文件；预估 >8h；分析存在待确认/问题清单；改造清单为空或全部高风险；曾被人驳回后重新分析。
- **其余情况**：一律 `unknown` 转人工；自动审批按 `ai_analyzed_at` 幂等，同一需求只审批一次。
- **审计**：自动批准打标签 `AI审批·低风险`，`approval_note` 写明风险等级/信号/文件数/工时/验收标准来源；转人工打 `转人工·高风险`（建议驳回时追加 `建议驳回`），并 @审批人 + 写 `alerts-<profile>.jsonl`（含平台链接）；状态记录在 `state.queue[id].approval`。
- **失败兜底**：无 approver 专用 Token、平台 403/409/422、LLM 输出非法 JSON（重试 1 次后）、评审超时 >5min 均转人工不误批；连续 3 次 403 自动关闭 `approver.enabled` 并告警。`dry_run=true` 时只打建议标签与告警，不调用 `human_approve`。
- **配置与灰度**：

  ```bash
  # 平台生成「仅人工审批（approver）」角色专用 Token（禁止复用主 Token）
  # 默认 dry_run=true，先灰度观察预审结论
  wepivot role set approver --token wpat_xxx --enable --dry-run on

  # 灰度确认无误后开启自动批准
  wepivot role set approver --dry-run off

  # 关闭 / 回滚（立即恢复全部转人工，无需改代码）
  wepivot role set approver --disable
  ```

  Token 存放于 `profile.pipeline_roles.approver.token`，也可用环境变量 `WEPIVOT_APPROVER_TOKEN` 兜底。默认阈值见 `src/approval/risk.js`；如需收紧只自动批准单文件文案，可调整 `classifyRisk` 阈值后再灰度。

## 自动分析（可选）

开启后，需求一旦进入分析队列，daemon 会自动完成「认领 → 只读分析 → 提交送审 → 回填预估工时」，
不再需要人工点开处理。

```bash
# 查看可用 Agent CLI 与推荐命令
wepivot auto --detect

# 一键切换执行器（自动写入只读/可写两套推荐命令）：agy / cursor-agent / claude / codex
wepivot auto --on --cli agy
wepivot auto --implementation on --cli agy

# 开启（示例：Cursor CLI 只读 plan 模式）
wepivot auto --on \
  --command 'cursor-agent -p --mode plan --trust "$(cat {prompt})"' \
  --workspace ~/workspace/project/<项目目录> \
  --timeout 15

# 单条试跑 / 关闭 / 查看状态
wepivot auto --id 21
wepivot auto --off
wepivot auto --status --json
```

工作机制：

- **只读**：默认用 Agent CLI 的 plan / 只读模式，分析过程不改代码、不提交 git；
- **认领先行**：运行器直接调 `claim_analysis`，409 自动跳过；失败或输出不合规会 `release` 释放锁；
- **输出契约**：要求 Agent 先给 Markdown 报告，再给一个 JSON 块（`estimated_hours` + `proposed_changes`）；
  缺 JSON、正文过短、出现「请确认/无法执行」等推诿话术都会判定不合规，不提交；
- **失败重试**：同一条需求最多自动重试 2 次，仍失败则标记 `gave_up`，避免反复消耗额度；
- **串行执行**：同一连接同一时间只跑一个分析，避免并发抢占与互相覆盖；
- **日志**：`~/.wepivot/logs/auto-<连接名>-<需求ID>.log`，提示词在 `~/.wepivot/auto/<连接名>-<需求ID>.md`。
- **agy 适配**：`agy` 的 `-p` 只把紧随其后的参数当 prompt（不支持直接从 stdin 读），因此推荐命令用 sh 包装：
  `sh -c 'agy --mode plan -p "$(cat)"'`，实施用 `sh -c 'agy --mode accept-edits --dangerously-skip-permissions -p "$(cat)"'`；
  `wepivot auto --on --cli agy` 会自动写入，无需手写引号。

> 存量连接开启自动分析后需重启后台监控（`wepivot daemon --stop && wepivot daemon`，或
> `wepivot service install` 重载）才生效；编辑器扩展里的「切换自动分析」会自动重启监控。

## 自动实施（可选，默认关闭）

需求被人工批准（`approved`）后，daemon 可以自动执行「认领 → 按批准清单改代码 → 跑测试 → 回传平台」。
**默认关闭**，且必须显式指定项目目录，因为它会真实修改代码。

```bash
# 配置实施（enabled 仍为关，仅写入命令与目录）
wepivot auto \
  --impl-command 'cursor-agent -p --force --trust "$(cat {prompt})"' \
  --impl-workspace ~/workspace/project/<项目目录> \
  --impl-timeout 60 \
  --impl-verify 'cd api && bin/rails zeitwerk:check;;cd web && pnpm lint'

# 开启 / 关闭自动实施
wepivot auto --implementation on
wepivot auto --implementation off

# 对单条已批准需求立即实施（不需要开启自动实施）
wepivot implement --id 23
```

实施门禁（任一不通过就 `release` 释放认领，不写回结果）：

1. **只实施已批准需求**：`ai_stage` 必须是 `approved`（或锁已过期的 `implementing`）；
2. **拒绝空方案**：分析正文 < 200 字或改造点为 0 时直接 `gave_up`，请人工退回重分析；
3. **必须有真实改动**：对比运行前后 `git status`，零改动判定失败（兼容 `api/`、`web/` 多仓库）；
4. **必须自报测试**：Agent 输出的 JSON 里 `tests` 不能为空，且不允许有失败项；
5. **可加硬门禁**：`--impl-verify` 配置的命令逐条执行，任一非 0 退出即失败；
6. **客户视图去敏**：`public_note` 命中路径 / 表结构 / 密钥特征时自动替换为默认文案；
7. **串行执行**：同一连接的实施串行跑，避免多个 Agent 同时改同一个工作目录；
8. **失败重试**：默认最多 2 次，超过标记 `gave_up` 不再自动重试。

日志：`~/.wepivot/logs/implement-<连接名>-<需求ID>.log`，提示词在 `~/.wepivot/auto/impl-<连接名>-<需求ID>.md`。
编辑器扩展的需求详情页在「已批准·待实施」状态会显示「开始实施（AI）」按钮，点击后确认才执行。

## 主动提醒（异常与长时间静默）

不用盯着平台：关键节点和异常会主动推给你。

- **编辑器内通知**：扩展每 20 秒增量读取 `~/.wepivot/alerts-<连接名>.jsonl`，弹信息/警告/错误提示，点「查看详情」直接打开需求详情页；侧边栏标题栏的铃铛按钮可回看最近 20 条。
- **macOS 系统通知**：同时通过 `osascript` 弹系统通知（可在配置里 `notify.desktop=false` 关掉）。
- **状态栏心跳**：状态栏显示 `WePivot <连接> · 待处理数`；daemon 声称在跑但心跳超过 5 分钟时变黄色警告，并显示「心跳 N 分钟前」，一眼看出是不是卡住/断网。

会触发提醒的场景：

| 场景 | 级别 |
| --- | --- |
| 需求分析完成，待批准 | 信息 |
| 分析多次不合规已放弃（需人工处理） | 警告 |
| 实施完成，待测试验证 | 信息 |
| 实施失败（会重试） | 警告 |
| 实施多次失败已放弃 | 错误 |
| 轮询连续失败 ≥3 次 | 警告 |
| Token 401/403 | 错误 |
| 任务被指定给其他 Agent，本 Agent 认领被拒（409 `preferred_agent`） | 警告 |
| 90 分钟无任何平台事件（仍在正常轮询） | 信息 |

同类提醒默认 10 分钟内只发一次（`notify.min_interval_minutes`）；「被指定其他 Agent 无法认领」告警按
`任务号 + 被指定 Agent` 跨进程 6 小时去重，避免守护进程轮询时反复弹窗。命令行查看：

```bash
wepivot alerts            # 最近 20 条提醒
wepivot alerts --json     # 机器可读
```

## 平台规则同步（连接后第一步）

Agent 连上后必须先拉取平台规则，后续分析与实施都以它为准（本地规则文件冲突时以平台规则优先）：

- 平台接口：`GET /api/open/agent/instructions.md`（规则全文）与 `GET /api/open/agent/spec`（Open Spec JSON）
- 本地缓存：`~/.wepivot/rules/<连接名>/instructions.md` / `spec.json` / `meta.json`
- 触发时机：
  1. MCP `initialize`：自动拉取并把规则全文注入会话 `instructions`，Agent 一开始就拿到规则；
  2. daemon 启动：拉取一次，之后每 6 小时自动刷新；
  3. 任务卡片头部：提示执行前先调用 `wepivot_get_rules`；
  4. 手动：`wepivot rules`（查看）/ `wepivot rules --refresh`（强制刷新）。

```bash
wepivot rules                 # 查看当前连接的平台规则（缓存 6 小时）
wepivot rules --refresh       # 强制重新拉取
```

MCP 提供 `wepivot_get_rules { refresh?, include_spec? }`，返回规则全文、spec 版本、抓取时间与本地路径。

## 一键导入（推荐）

在平台把「服务地址 / Token / project_uuid / 项目名称」整段复制，然后：

```bash
wepivot profile import                    # 读取系统剪贴板，自动解析并导入
wepivot profile import --text "..."       # 直接给一段文本
wepivot profile import --file conn.txt    # 从文件读取
```

解析规则：

- 键名支持中英文：`服务地址 / 接口地址 / domain`、`请求头鉴权 / Authorization / token`、
  `project_uuid / 项目uuid`、`项目名称 / label / 连接名 / name`；
- Token 支持 `wpat_...` 裸 Token 与 `Authorization: Bearer ...`；
- `project_uuid` 支持 32 位无横线或带横线 UUID，自动归一化；
- 连接名未给时会按项目名推导（无法推导则用 `proj-<uuid前缀>`）；
- 缺项会提示补全，不会写半截配置。

编辑器里等价命令：`WePivot: 从剪贴板导入连接`（解析结果确认后自动绑定当前窗口并写 MCP）。

## 编辑器扩展（推荐）

`extension/` 是一个标准 VS Code 系扩展（Trae / Cursor / WorkBuddy 通用），安装后：

- **左侧活动栏**新增 `wepivot-agent` 图标，图标上带**待处理数量徽标**，视图标题旁显示「自动分析已开」：
  - 「任务」视图：按连接 / 阶段（需求分析、批准后实施）分组展示任务，未处理高亮，45 秒自动刷新；
  - 「连接」视图：列出全部连接与运行状态，点击即可把当前窗口绑定到该连接；
- **点击任务打开详情面板**（Webview）：需求描述、截图、附件、AI 分析、拟改造清单、人工审批意见、
  实施结果、评论与动态时间线；面板内可刷新、打开任务卡片、下载附件、打开截图原图；
- 详情面板按阶段给出动作：待分析/已退回 → 「开始分析」（认领 + 只读分析 + 自动提交送审）；
  待批准 → 「批准（人工确认）」：弹窗确认后用**人工审批密钥**调用平台 `human_approve`，一步完成批准；
- 视图标题栏与任务行内提供：刷新、立即同步、切换自动分析、打开卡片、标记已处理；
- 状态栏显示「当前窗口连接 + 待处理数」，点击查看任务队列；
- 命令面板提供：`配置当前窗口连接`、`从剪贴板导入连接`、`切换连接`、`启动/停止后台监控`、`立即同步任务`、`查看任务队列`、`打开需求详情`、`刷新任务`、`查看监控日志`；
- 绑定连接时自动把该窗口的 MCP 配置写到 `.trae/mcp.json` / `.cursor/mcp.json` / `.vscode/mcp.json`（带 `--profile` 与 `--project`，保证不同窗口用不同 Token）；
- Token 同时存入编辑器 SecretStorage，配置文件仍是本机 600。

安装（开发模式，符号链接）：

```bash
./scripts/install-extension.sh    # 写入 ~/.trae-cn / ~/.cursor / ~/.workbuddy 的 extensions
```

重启编辑器 → 扩展列表确认「wepivot-agent」→ 命令面板执行「WePivot: 配置当前窗口连接」。
如需打包 VSIX 分发：`npx @vscode/vsce package`（在 `extension/` 目录执行）。

## 编辑器接入（手动 / 其他编辑器）

一条命令写完 MCP 配置 + 规则文件（规则会告诉编辑器里的 Agent 认领/审批/测试/回传规范）：

```bash
# Trae（写入用户级 ~/.trae-cn/mcp.json；加 --project 则写项目级 .trae/mcp.json）
wepivot install --editor trae --user --project ~/workspace/project/<项目目录>

# Cursor（用户级 ~/.cursor/mcp.json；项目级 .cursor/mcp.json + .cursor/rules/wepivot.mdc）
wepivot install --editor cursor --user --project ~/workspace/project/<项目目录>

# WorkBuddy（用户级 ~/.workbuddy/mcp.json + 项目 AGENTS.md）
wepivot install --editor workbuddy --user --project ~/workspace/project/<项目目录>

# Qoder（用户级 ~/.qoder/mcp.json + 项目 .qoder/mcp.json + AGENTS.md）
wepivot install --editor qoder --user --project ~/workspace/project/<项目目录>

# 其它支持 MCP 的编辑器：打印通用 JSON，粘贴到它的 MCP 设置里
wepivot install --editor generic
```

> Trae 与 WorkBuddy 没有可回传结果的无头 CLI，属于「MCP 直连」模式：在编辑器里由 Agent 直接调用
> `wepivot_claim_analysis` / `wepivot_submit_analysis` / `wepivot_claim_implementation` 等工具完成任务。
> 需要守护进程无人值守自动执行时，仍使用 `cursor-agent` / `claude` / `codex` 作为自动分析、自动实施命令。
> 可用 `wepivot auto --detect` 同时查看本机可用的无头 CLI 与可直连的编辑器。
> 若在编辑器内置终端里执行 `wepivot install`，会自动规避 Electron Helper 路径，写入真实的 node 路径。

写入的 MCP 配置形如：

```json
{
  "mcpServers": {
    "wepivot": {
      "command": "/usr/local/bin/node",
      "args": ["<核心目录>/bin/wepivot.js", "mcp", "--profile", "<连接名>", "--project", "<项目目录>"],
      "env": { "WEPIVOT_HOME": "<用户目录>/.wepivot" }
    }
  }
}
```

重启编辑器后，在 MCP 面板应能看到 `wepivot`；让 Agent 先调用 `wepivot_status` 验证。

> 如果编辑器只支持 SSE/HTTP 形式，可继续用 CLI：`wepivot sync` + `wepivot queue`，
> 卡片在 `inbox/` 下，Agent 读取卡片后照规则执行即可。

## 自动分发（可选）

```bash
# 每张卡片生成后执行自定义命令（可通知企微、调用 CLI Agent、打开编辑器）
wepivot profile add --name <连接名> --domain ... --token ... \
  --dispatch-command 'echo "$WEPIVOT_DEMAND_CODE $WEPIVOT_TASK_FILE" >> ~/.wepivot/dispatch.log' \
  --open-editor trae
```

可用环境变量：`WEPIVOT_DEMAND_ID`、`WEPIVOT_DEMAND_CODE`、`WEPIVOT_STAGE`、`WEPIVOT_TASK_FILE`、
`WEPIVOT_PAYLOAD_FILE`、`WEPIVOT_DOMAIN`。钩子输出写到 `~/.wepivot/logs/dispatch-<id>.log`。

## 命令一览

| 命令 | 作用 |
| --- | --- |
| `wepivot profile add / list / use / remove / bind` | 多连接管理；`bind` 把项目窗口绑定到某个连接 |
| `wepivot profile import [--text/--file]` | 从剪贴板 / 文本 / 文件一键解析并导入连接 |
| `wepivot init` | `profile add` 的简写（兼容旧用法） |
| `wepivot config` | 查看当前连接配置（Token 脱敏） |
| `wepivot ping` | 平台连通性自检 |
| `wepivot rules [--refresh]` | 查看/强制刷新平台下发的 Agent 规则 |
| `wepivot status [--all] [--json]` | daemon、游标、队列、心跳；`--all` 看全部连接 |
| `wepivot sync [--force]` | 立即全量扫描并分发（`--force` 忽略指纹重复） |
| `wepivot daemon [--profile x]` | 前台常驻（不传则跑全部连接） |
| `wepivot daemon --stop` | 停止常驻 |
| `wepivot queue [--all] [--json]` | 本地队列 |
| `wepivot ack --id 21 [--note ...]` | 本地标记已处理 |
| `wepivot dispatch --id 21` | 手动分发单个需求 |
| `wepivot auto [--on/--off] [--implementation on\|off]` | 自动分析 / 自动实施开关与命令配置 |
| `wepivot auto --id 21` | 单条需求立即自动分析 |
| `wepivot implement --id 23` | 单条已批准需求立即实施 |
| `wepivot alerts` | 查看最近的主动提醒 |
| `wepivot approve --id 21` | 人工确认批准（需 `WEPIVOT_APPROVER_TOKEN`） |
| `wepivot role list\|set\|test [role]` | 配置多岗位角色（含 `approver` 业务预审：Token / 启停 / `--dry-run on\|off`） |
| `wepivot download --id 21 --attachment-id 5` | 下载附件 |
| `wepivot create --title "..." [--description "..."]` | 新建需求（需平台开放 `POST /demands`，未上线时提示手动建单） |
| `wepivot mcp [--profile x] [--project dir]` | MCP stdio 服务（编辑器调用） |
| `wepivot install --editor ... [--profile x]` | 写编辑器 MCP 配置 + 规则 |
| `wepivot service install\|uninstall\|status` | 后台常驻管理（macOS launchd） |

## MCP 工具

`wepivot_get_rules`、`wepivot_ping`、`wepivot_status`、`wepivot_list_demands`、`wepivot_get_demand`、
`wepivot_create_demand`、`wepivot_claim_analysis`、`wepivot_submit_analysis`、`wepivot_estimate`、
`wepivot_claim_implementation`、`wepivot_work_logs`、`wepivot_complete_implementation`、
`wepivot_release`、`wepivot_poll_events`、`wepivot_queue`、`wepivot_ack`、
`wepivot_documents`、`wepivot_download_attachment`。

409 冲突会以 `{ ok:false, conflict:true }` 返回，Agent 应立即跳过该需求。

## 新建需求接口

平台端 `POST /api/open/agent/demands`（spec 1.1.0 起）已实现，客户端按下面的契约调用：

```json
{
  "title": "订单 Logo 支持 PDF 预览",
  "description": "支持 Markdown 描述",
  "priority": "high",
  "demand_type": "feature"
}
```

- 鉴权：`wpat_` Token，角色需为 `analyzer` 或 `all`；按连接所属项目落库（可用 `project_uuid` 指定项目）
- `title` 必填；`demand_type` 默认 `feature`，`feature/bug` 会自动进入 `pending_analysis`，`task/other` 不自动纳管
- `priority` 可选 `low/normal/high/urgent`
- 成功返回 `{ demand: {...} }`（HTTP 201），可直接得到 `id` 与 `ai_stage`

平台部署该端点后，`wepivot create` 与 MCP 工具 `wepivot_create_demand` 即可直接建单，daemon 会按事件自动进入分析流程；部署前调用会返回 404 并提示手动建单。

## 配置项（`~/.wepivot/config.json`）

多连接结构（Token 仅本机保存，文件权限 600）：

```json
{
  "default_profile": "<连接名>",
  "profiles": {
    "<连接名>": {
      "label": "<项目名>",
      "domain": "https://<平台域名>",
      "token": "wpat_xxx",
      "project_uuid": "<项目uuid>",
      "inbox_dir": "~/workspace/ai/wepivot-agent/inbox/<连接名>",
      "dispatch": { "command": "", "open_editor": "" },
      "auto_analysis": { "enabled": false, "command": "", "workspace": "", "timeout_minutes": 20 },
      "auto_implementation": {
        "enabled": false,
        "command": "",
        "workspace": "",
        "timeout_minutes": 60,
        "max_attempts": 2,
        "verify_commands": []
      }
    }
  },
  "poll": { "wait_seconds": 20, "idle_backoff_ms": 1000, "max_backoff_ms": 60000 },
  "sync_interval_ms": 300000,
  "stages": { "analysis": "pending_analysis,rejected", "implementation": "approved" }
}
```

项目级窗口绑定只需要极简文件 `wepivot.config.json`：

```json
{ "profile": "<连接名>" }
```

其它可选覆盖：环境变量 `WEPIVOT_HOME`（配置根目录）、`WEPIVOT_PROFILE`（当前连接）、
`--profile` / `--project` 命令行参数。

## 目录结构

```
wepivot-agent/
├── bin/wepivot.js          # 入口
├── src/
│   ├── cli.js              # 命令解析（profile / daemon / mcp / install ...）
│   ├── config.js           # 多连接配置（600）+ 窗口绑定解析
│   ├── api.js              # 平台接口封装
│   ├── parse.js            # 剪贴板 / 文本参数解析（一键导入）
│   ├── rules.js            # 平台规则拉取与缓存
│   ├── state.js            # 按连接隔离的游标 / 队列 / 单实例锁
│   ├── tasks.js            # 任务卡片渲染与分发
│   ├── sync.js             # 全量扫描
│   ├── daemon.js           # 长轮询守护（可同时跑多个连接）
│   └── mcp.js              # MCP stdio 服务
├── extension/              # 编辑器扩展（侧边栏任务树 + 详情 Webview）
│   ├── media/wepivot.svg   # 活动栏图标
│   └── icon.png            # 扩展图标
├── scripts/
│   ├── setup.sh            # 一键配置
│   └── install-extension.sh
├── templates/agent-rules.md
└── inbox/<连接名>/         # 运行时生成：analysis/ implementation/ attachments/ queue/
```

## 常见问题

- **409 冲突**：说明别的 Agent 已认领，跳过即可，不要重试抢占。
- **401/403**：Token 失效或权限不足，重新执行 `wepivot profile import` 换 Token（或编辑器「从剪贴板导入连接」）。
- **daemon 没反应**：`wepivot status` 看 pid 与心跳；日志在 `~/.wepivot/logs/daemon.log`。
- **重复分发**：daemon 用「阶段 + 状态 + 更新时间 + 附件数」指纹去重，内容没变不会重复打扰。
- **不想自动打开编辑器**：配置里把 `dispatch.open_editor` 置空即可。
- **规则更新了怎么办**：`wepivot rules --refresh`，或让 Agent 调用 `wepivot_get_rules { refresh: true }`。
- **Windows**：用「任务计划程序」或 `nssm` 托管 `node <项目目录>\bin\wepivot.js daemon`。
