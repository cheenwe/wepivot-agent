# WePivot 任务代理（编辑器规则）

本项目的需求任务来自 **WePivot 项目与需求协作平台**，由本地 `wepivot` 守护进程持续长轮询，
任务卡片会落到 `~/workspace/ai/wepivot-agent/inbox/<阶段>/<id>-<标题>.md`，队列见 `wepivot queue`。

## 开工顺序

0. **连接后第一步（强制）**：调用 `wepivot_get_rules` 拉取平台下发的规则全文
   （`/api/open/agent/instructions.md` + `/spec`），本地缓存 `~/.wepivot/rules/<连接名>/instructions.md`。
   平台规则优先级最高，与本文件冲突时以平台规则为准；分析或实施前若距上次拉取超过 6 小时，先 `refresh: true` 再动手。
1. 再调用 MCP 工具 `wepivot_queue`（或看 inbox 目录），拿到待处理任务及其卡片。
2. `wepivot_get_demand { id }` 读取完整上下文：需求描述、截图、附件、退回意见、已有分析。
3. 附件用 `wepivot_download_attachment { id, attachment_id }` 下载后再解析，不要凭空猜测。
4. 按卡片里的「本阶段动作清单」执行；完成后把结论写回卡片「处理记录」，再 `wepivot_ack { id }`。

## 硬性红线

1. **先认领再动手**：`wepivot_claim_analysis` / `wepivot_claim_implementation`；返回 409 说明被其它 Agent 抢占，立即跳过换下一条。
2. **不越人工审批**：只有 `ai_stage = approved` 才允许改代码；`awaiting_approval`、`rejected`、`pending_analysis` 阶段禁止改业务代码。
3. **异常必须释放**：中断、超范围、需重新送审前先 `wepivot_release { id, note }`。
4. **严守批准范围**：实施超出 `ai_proposed_changes` 的高风险改造，先 `wepivot_release` 说明原因并重新送审。
5. **真实测试**：`wepivot_complete_implementation` 前必须真实执行语法检查、单测与前端构建，禁止虚构通过。
6. **客户视图保护**：`public_note` 会展示给客户，禁止出现源码路径、表结构、密钥、内部排查备注。
7. **文档版本化与双向关联**：`wepivot_submit_analysis` 默认自动在「需求分析文档」目录创建/升级当前任务的分析文档（V1/V2/V3）并建立任务↔文档双向卡片关联，无需再用 `wepivot_documents` 重复建分析文档；人工可能在批准前直接编辑该文档，实施前务必以 `wepivot_get_demand` 返回的最新 `ai_analysis_markdown` / `ai_document` 为准。其它补充/验收文档先 `wepivot_documents { action: "list" }` 查重，再 `upsert` 或 `patch` 升级版本，禁止反复新建同名文档。
8. **AI 自动批准仅限低风险白名单**：只有单模块、改动 ≤3 文件且无新增、预估 ≤4h、无 DB/权限/资金关键词、含明确验收标准且改造均为低风险的需求才可由 approver 自动批准；中高风险（DB/迁移、权限/鉴权、资金/核销、跨模块、改动 >5 文件或新增 ≥2、工时 >8h、待确认问题、退回重析）必须转人工；规则可批准，LLM 只能否决。

## 阶段对应工具

| 阶段 | 动作 |
| --- | --- |
| 待分析 / 打回 | `claim_analysis` → 读上下文 → `submit_analysis`（自动归档到「需求分析文档」并关联任务） → `estimate` |
| 已批准 | `claim_implementation` → `get_demand` 核对最新批准文档与清单 → 按清单开发 → 跑测试 → `work_logs` → `complete_implementation` |

## 工时

- 分析完成后用 `wepivot_estimate` 回填预估工时。
- 实施完成后用 `wepivot_work_logs { hours, log_type: "actual", tags, progress }` 登记实际工时。

## 发版

发版属于人工决策：只在用户明确要求「发版」时执行，且先确认测试结果、变更清单与迁移脚本。

发版完成后，由发版脚本向本机记录文件追加一行（`project` 填连接名）：

```bash
echo '{"demand_id":37,"tags":["已发版"],"version":"v1.0.4","project":"gaoqiang"}' >> ~/.wepivot/releases.jsonl
```

守护进程每 30 秒轮询该文件，调用任务标签接口给对应任务补「已发版」标签；平台接口未上线时记录排队并自动重试，不会重复刷日志。
