// 单连接多路复用 SSE 客户端（零第三方依赖，基于 Node 内置 fetch + ReadableStream）
// - 汇总同一服务端点的多项目 project_uuid 订阅 GET /api/open/agent/stream?projects=a,b,c
// - 支持指数退避重连（1s -> 30s）
// - 服务端返回 404 / 405 / 501 或非 text/event-stream 时自动触发 onFallback 降级回长轮询
'use strict';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SseClient {
  constructor({
    domain,
    token,
    nodeId,
    projectUuids = [],
    autoAnalysis = false,
    autoImplementation = false,
    maxConcurrentAgents = 3,
    onEvent = () => {},
    onConnected = () => {},
    onKeepalive = () => {},
    onFallback = () => {},
    log = () => {}
  }) {
    this.base = String(domain || '').replace(/\/+$/, '');
    this.token = String(token || '');
    this.nodeId = String(nodeId || '');
    this.projectUuids = Array.from(new Set((projectUuids || []).filter(Boolean)));
    this.autoAnalysis = Boolean(autoAnalysis);
    this.autoImplementation = Boolean(autoImplementation);
    this.maxConcurrentAgents = Number(maxConcurrentAgents) || 3;
    this.onEvent = onEvent;
    this.onConnected = onConnected;
    this.onKeepalive = onKeepalive;
    this.onFallback = onFallback;
    this.log = log;

    this.stopped = false;
    this.controller = null;
    this.backoffMs = 1000;
    this.maxBackoffMs = 60000;
    this.disconnectCount = 0;
    this.lastDisconnectLogAt = 0;
    this.logThrottleMs = 5 * 60 * 1000;
  }

  nextJitteredDelay(baseMs = this.backoffMs) {
    const jitter = 0.75 + Math.random() * 0.5;
    return Math.max(500, Math.min(this.maxBackoffMs, Math.round(baseMs * jitter)));
  }

  buildUrl() {
    const url = new URL(`${this.base}/api/open/agent/stream`);
    if (this.projectUuids.length) {
      url.searchParams.set('projects', this.projectUuids.join(','));
    }
    return url.toString();
  }

  stop() {
    this.stopped = true;
    if (this.controller) {
      try {
        this.controller.abort();
      } catch (_err) {
        /* ignore */
      }
      this.controller = null;
    }
  }

  async start() {
    let consecutiveFailures = 0;

    while (!this.stopped) {
      this.controller = new AbortController();
      const url = this.buildUrl();
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'text/event-stream',
            'Cache-Control': 'no-cache',
            'X-Agent-Node': this.nodeId,
            'X-Agent-Auto-Analysis': String(this.autoAnalysis),
            'X-Agent-Auto-Implementation': String(this.autoImplementation),
            'X-Agent-Max-Concurrent': String(this.maxConcurrentAgents)
          },
          signal: this.controller.signal
        });

        if ([404, 405, 501].includes(res.status)) {
          this.log(`[sse] 服务端暂不支持 SSE（HTTP ${res.status}），自动降级为长轮询模式`);
          this.onFallback(`http_${res.status}`);
          return { fallback: true, reason: `http_${res.status}` };
        }

        if (res.status === 401 || res.status === 403) {
          this.log(`[sse] 鉴权失败（HTTP ${res.status}），稍后重试`);
          consecutiveFailures += 1;
          await sleep(Math.min(this.backoffMs * 2 ** Math.min(consecutiveFailures, 4), this.maxBackoffMs));
          continue;
        }

        const ctype = String(res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || !ctype.includes('text/event-stream') || !res.body) {
          consecutiveFailures += 1;
          if (consecutiveFailures >= 3) {
            this.log(`[sse] 连续 ${consecutiveFailures} 次未能建立 SSE 流（HTTP ${res.status}，${ctype || 'no-ctype'}），降级回长轮询`);
            this.onFallback(`unsupported_${res.status}`);
            return { fallback: true, reason: `unsupported_${res.status}` };
          }
          await sleep(this.backoffMs);
          this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
          continue;
        }

        // 成功建立 SSE 流，重置退避与断连聚合计数
        if (this.disconnectCount > 1) {
          this.log(`[sse] 连接已恢复（此前累计断开 ${this.disconnectCount} 次）`);
        }
        consecutiveFailures = 0;
        this.backoffMs = 1000;
        this.disconnectCount = 0;
        this.lastDisconnectLogAt = 0;
        this.onConnected({ url, projects: this.projectUuids, nodeId: this.nodeId });

        await this._consumeStream(res.body);
      } catch (err) {
        if (this.stopped || err.name === 'AbortError') break;
        consecutiveFailures += 1;
        this.disconnectCount += 1;
        const now = Date.now();
        const isTransient = /fetch failed|terminated|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(err.message || ''));
        if (!isTransient || this.disconnectCount === 1 || now - this.lastDisconnectLogAt >= this.logThrottleMs) {
          this.lastDisconnectLogAt = now;
          const summary = this.disconnectCount > 1 ? `（累计断开 ${this.disconnectCount} 次）` : '';
          this.log(`[sse] 连接断开：${err.message}${summary}，${Math.round(this.backoffMs / 1000)}s 后重连`);
        }
      } finally {
        this.controller = null;
      }

      if (this.stopped) break;
      await sleep(this.nextJitteredDelay(this.backoffMs));
      this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
    }

    return { fallback: false };
  }

  async _consumeStream(readable) {
    const reader = readable.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let eventName = 'message';
    let dataLines = [];

    const flushEvent = () => {
      if (!dataLines.length) {
        eventName = 'message';
        return;
      }
      const raw = dataLines.join('\n');
      let parsed = raw;
      try {
        parsed = JSON.parse(raw);
      } catch (_err) {
        /* keep raw string */
      }
      const ev = eventName || 'message';
      eventName = 'message';
      dataLines = [];
      try {
        this.onEvent(ev, parsed);
      } catch (err) {
        this.log(`[sse] 处理事件 ${ev} 异常：${err.message}`);
      }
    };

    try {
      while (!this.stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newlineIdx = buffer.indexOf('\n');
        while (newlineIdx !== -1) {
          let line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);

          if (line === '') {
            flushEvent();
          } else if (line.startsWith(':')) {
            // keepalive 注释帧：通知本地守护刷新轻量心跳时间
            try {
              this.onKeepalive();
            } catch (_err) {
              /* ignore */
            }
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim() || 'message';
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          } else if (line.startsWith('retry:')) {
            const ms = Number(line.slice(6).trim());
            if (ms >= 500 && ms <= 60000) this.backoffMs = ms;
          }

          newlineIdx = buffer.indexOf('\n');
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch (_err) {
        /* ignore */
      }
    }
  }
}

module.exports = { SseClient };
