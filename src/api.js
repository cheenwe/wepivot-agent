// WePivot 开放接口客户端：仅用 Node 内置 fetch，无第三方依赖
'use strict';

const BASE_PATH = '/api/open/agent';
const { sendAlert, recentAlert } = require('./alerts');

class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

class WepivotApi {
  constructor(cfg) {
    if (!cfg.domain || !cfg.token) throw new ApiError('缺少 domain / token', 0, null);
    this.cfg = cfg;
    this.base = cfg.domain.replace(/\/+$/, '');
    this.token = cfg.token;
  }

  async request(method, urlPath, { query, body, timeout = 30000, raw = false, text = false } = {}) {
    const url = new URL(`${this.base}${BASE_PATH}${urlPath}`);
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }

    const headers = { Authorization: `Bearer ${this.token}`, Accept: 'application/json' };
    const init = { method, headers, signal: AbortSignal.timeout(timeout) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await fetch(url, init);
    } catch (err) {
      const hint = err.name === 'TimeoutError' ? '（请求超时）' : '';
      throw new ApiError(`${method} ${url.pathname} 网络失败${hint}: ${err.message}`, 0, null);
    }

    if (raw && res.ok) {
      return { buffer: Buffer.from(await res.arrayBuffer()), headers: res.headers };
    }

    const bodyText = await res.text();
    if (text && res.ok) return bodyText;

    let data = null;
    try {
      data = bodyText ? JSON.parse(bodyText) : null;
    } catch (_err) {
      data = { raw: bodyText };
    }

    if (!res.ok) {
      const msg =
        (data && (data.msg || data.message || data.error)) || `HTTP ${res.status} ${res.statusText}`;
      throw new ApiError(String(msg), res.status, data);
    }
    return data;
  }

  // ---- 平台规则（连接后第一步拉取）----
  getInstructions() {
    return this.request('GET', '/instructions.md', { text: true, timeout: 60000 });
  }

  getSpec() {
    return this.request('GET', '/spec', { timeout: 60000 });
  }

  // ---- 热配置（免重启拉取后台岗位 CLI 路由与项目 AI 策略）----
  getRuntimeConfig(projectUuid = '', nodeId = '') {
    const query = {};
    if (projectUuid) query.project_uuid = projectUuid;
    if (nodeId) query.node_id = nodeId;
    return this.request('GET', '/runtime_config', {
      query,
      timeout: 15000
    });
  }

  ackRuntimeConfig(payload = {}) {
    return this.request('POST', '/runtime_config/ack', {
      body: payload,
      timeout: 10000
    });
  }

  // ---- 基础 ----
  ping() {
    return this.request('GET', '/ping');
  }

  events(afterId = 'latest', waitSeconds = 20) {
    return this.request('GET', '/events', {
      query: { after_id: afterId, wait_seconds: waitSeconds },
      timeout: (Number(waitSeconds) + 30) * 1000
    });
  }

  // 认领被“已指定其他 Agent”拦下时：写提醒队列 + macOS 桌面通知（跨进程 6 小时去重）
  async claim(urlPath, id, payload, stageLabel) {
    try {
      return await this.request('POST', urlPath, { body: payload });
    } catch (err) {
      const preferred = err && err.body && err.body.preferred_agent;
      if (err && err.status === 409 && preferred) {
        const profile = (this.cfg && this.cfg.name) || 'default';
        const key = `claim-blocked:${id}:${preferred}`;
        if (!recentAlert(profile, key, 360)) {
          sendAlert(this.cfg, {
            level: 'warning',
            title: 'WePivot 任务无法认领',
            message: `#${id} 已指定由「${preferred}」推进，本 Agent 无法认领（${stageLabel}）。请到平台把“指定 Agent”改为本项目 Agent，或清空指定。`,
            demand_id: id,
            key
          });
        }
      }
      throw err;
    }
  }

  // ---- 需求 ----
  async listDemands(stageOrQuery) {
    const query = typeof stageOrQuery === 'object' && stageOrQuery !== null
      ? stageOrQuery
      : { stage: stageOrQuery };
    const data = await this.request('GET', '/demands', { query });
    return normalizeList(data);
  }

  async getDemand(id) {
    const data = await this.request('GET', `/demands/${id}`);
    return data && (data.demand || data.data || data) ? data.demand || data.data || data : data;
  }

  claimAnalysis(id, payload = {}) {
    return this.claim('/demands/' + id + '/claim_analysis', id, payload, '分析');
  }

  submitAnalysis(id, payload) {
    return this.request('POST', `/demands/${id}/submit_analysis`, { body: payload, timeout: 120000 });
  }

  estimate(id, payload) {
    return this.request('POST', `/demands/${id}/estimate`, { body: payload });
  }

  claimImplementation(id, payload = {}) {
    return this.claim(`/demands/${id}/claim_implementation`, id, payload, '实施');
  }

  workLogs(id, payload) {
    return this.request('POST', `/demands/${id}/work_logs`, { body: payload });
  }

  completeImplementation(id, payload) {
    return this.request('POST', `/demands/${id}/complete_implementation`, { body: payload, timeout: 120000 });
  }

  release(id, note) {
    return this.request('POST', `/demands/${id}/release`, { body: { note } });
  }

  renewLease(id, payload = {}) {
    return this.request('POST', `/demands/${id}/renew_lease`, { body: payload, timeout: 15000 });
  }

  // 人工把任务交给指定执行器（如 trae）推进，Daemon 不再抢占
  handoff(id, payload = {}) {
    return this.request('POST', `/demands/${id}/handoff`, { body: payload });
  }

  // 任务标签：平台接口上线后生效（当前规范尚未包含该端点，404 时由调用方排队重试）
  addDemandTags(id, tags) {
    return this.request('POST', `/demands/${id}/tags`, { body: { tags, append: true } });
  }

  // 新建需求：平台接口上线后生效（当前规范未包含该端点，404 时由调用方提示手动建单）
  createDemand(payload) {
    return this.request('POST', '/demands', { body: payload });
  }

  // 人工审批：需用 approver 角色密钥实例化 WepivotApi，普通 Token 会被平台 403
  humanApprove(id, payload = {}) {
    return this.request('POST', `/demands/${id}/human_approve`, { body: payload });
  }

  // 人工评审驳回：需用 approver 角色密钥实例化 WepivotApi，普通 Token 会被平台 403
  humanReject(id, payload = {}) {
    return this.request('POST', `/demands/${id}/human_reject`, { body: payload });
  }

  // 独立写入审批备注（不改变 ai_stage，用于 AI 预审「建议驳回」缺口说明）
  addApprovalNote(id, payload = {}) {
    return this.request('POST', `/demands/${id}/approval_note`, { body: payload });
  }

  // ---- 状态跃迁与监控干预 ----
  reportRun(payload) {
    return this.request('POST', '/runs', { body: payload, timeout: 15000 });
  }

  pushRunLogs(runId, payload = {}) {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/logs`, { body: payload, timeout: 8000 });
  }

  retryRun(runId, payload = {}) {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/retry`, { body: payload });
  }

  cancelRun(runId, payload = {}) {
    return this.request('POST', `/runs/${encodeURIComponent(runId)}/cancel`, { body: payload });
  }

  interveneNote(id, payload = {}) {
    return this.request('POST', `/demands/${id}/intervene_note`, { body: payload });
  }

  // ---- 文档 ----
  async listDocuments(query) {
    const data = await this.request('GET', '/documents', { query });
    return normalizeList(data);
  }

  createDocument(payload) {
    return this.request('POST', '/documents', { body: payload, timeout: 120000 });
  }

  patchDocument(docId, payload) {
    return this.request('PATCH', `/documents/${docId}`, { body: payload, timeout: 120000 });
  }

  // ---- DevFlow 9 阶段流水线 / 多 Agent 协同 / GitLab CI / Trace ----
  claimStage(id, payload = {}) {
    return this.claim(`/demands/${id}/claim_stage`, id, payload, payload.stage || '流水线阶段');
  }

  submitSpec(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_spec`, { body: payload, timeout: 120000 });
  }

  submitFeasibility(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_feasibility`, { body: payload });
  }

  submitRepoMatch(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_repo_match`, { body: payload });
  }

  submitPlan(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_plan`, { body: payload, timeout: 120000 });
  }

  answerQuestions(id, payload = {}) {
    return this.request('POST', `/demands/${id}/answer_questions`, { body: payload });
  }

  submitCoding(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_coding`, { body: payload, timeout: 120000 });
  }

  submitQa(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_qa`, { body: payload, timeout: 120000 });
  }

  submitReview(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_review`, { body: payload, timeout: 120000 });
  }

  submitMr(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_mr`, { body: payload, timeout: 60000 });
  }

  submitRelease(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_release`, { body: payload, timeout: 60000 });
  }

  reportCi(id, payload = {}) {
    return this.request('POST', `/demands/${id}/report_ci`, { body: payload });
  }

  submitOncall(id, payload = {}) {
    return this.request('POST', `/demands/${id}/submit_oncall`, { body: payload, timeout: 60000 });
  }

  mentionAgent(id, payload = {}) {
    return this.request('POST', `/demands/${id}/mention`, { body: payload });
  }

  spawnSubtasks(id, payload = {}) {
    return this.request('POST', `/demands/${id}/spawn_subtasks`, { body: payload });
  }

  getDemandTrace(id) {
    return this.request('GET', `/demands/${id}/trace`);
  }

  reapStaleLocks(payload = {}) {
    return this.request('POST', '/reap_stale_locks', { body: payload });
  }

  getMetrics(query = {}) {
    return this.request('GET', '/metrics', { query });
  }

  // ---- 组织知识运行时（查询 / 强注入 / 蒸馏 / 反馈降权 / 复核晋级）----
  listKnowledge(query = {}) {
    return this.request('GET', '/knowledge', { query });
  }

  injectKnowledge(query = {}) {
    return this.request('GET', '/knowledge/inject', { query });
  }

  distillKnowledge(payload = {}) {
    return this.request('POST', '/knowledge/distill', { body: payload, timeout: 120000 });
  }

  feedbackKnowledge(id, payload = {}) {
    return this.request('POST', `/knowledge/${id}/feedback`, { body: payload });
  }

  reviewKnowledge(id, payload = {}) {
    return this.request('POST', `/knowledge/${id}/review`, { body: payload });
  }

  // ---- 附件 ----
  downloadAttachment(id, attachmentId) {
    return this.request('GET', `/demands/${id}/attachments/${attachmentId}/download`, {
      raw: true,
      timeout: 120000
    });
  }
}

function normalizeList(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of ['demands', 'documents', 'data', 'items', 'list', 'records']) {
    if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

module.exports = { WepivotApi, ApiError, normalizeList };
