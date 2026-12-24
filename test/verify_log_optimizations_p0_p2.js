// 验证 2026-12-24 日志分析驱动的 P0-P2 全部优化项
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wepivot-test-p0p2-opt-'));
process.env.WEPIVOT_HOME = isolatedHome;
process.on('exit', () => {
  try {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  } catch (_err) {
    /* ignore */
  }
});

const {
  classifyFailure,
  isRetryableFailure,
  retryDelayMs,
  extractErrorSnippet,
  parseCursorStreamOutput,
  setQuotaPause,
  getQuotaPause,
  clearQuotaPause,
  commandProviderKey
} = require('../src/runner/executor');
const { normalizeUsageTelemetry } = require('../src/finops/tracker');
const { shouldFallbackToNextModel } = require('../src/runner/model_router');
const { parseQuotaUsage } = require('../src/runner/agent_identity');
const { isPlaceholderSecretValue, scanAddedSecrets } = require('../src/runner/policy_gate');
const { sendAlert, readAlerts, DEFAULT_MIN_INTERVAL_MINUTES } = require('../src/alerts');
const { SseClient } = require('../src/api/sse_client');
const { buildPrompt } = require('../src/auto');

async function main() {
  // P0 #1: DeepSeek ACCOUNT_QUOTA: Insufficient Balance -> QUOTA_EXCEEDED（非重试 + Provider 级暂停 + 可降级模型）
  const dshQuotaOutput = '[llm-deepseek-account] calling deepseek-chat\ndsh: ACCOUNT_QUOTA: Insufficient Balance';
  assert.strictEqual(classifyFailure({ code: 1, output: dshQuotaOutput }), 'QUOTA_EXCEEDED');
  assert.strictEqual(isRetryableFailure('QUOTA_EXCEEDED'), false);
  assert.strictEqual(retryDelayMs(1, 'QUOTA_EXCEEDED'), 0);
  assert.strictEqual(parseQuotaUsage(dshQuotaOutput).quota_exhausted, true);
  assert.strictEqual(
    shouldFallbackToNextModel({ code: 1, failureCategory: 'QUOTA_EXCEEDED', output: dshQuotaOutput }),
    true
  );

  const dshCmd = '/usr/local/bin/dsh --profile headless --patch /Users/test/.dsh/headless-account.patch.yml';
  assert.strictEqual(commandProviderKey(dshCmd), 'dsh:headless-account.patch.yml');
  clearQuotaPause();
  const pause1 = setQuotaPause(dshCmd, dshQuotaOutput, 60 * 1000);
  assert.strictEqual(pause1.shouldAlert, true);
  assert.ok(getQuotaPause(dshCmd));
  const pause2 = setQuotaPause(dshCmd, dshQuotaOutput, 60 * 1000);
  assert.strictEqual(pause2.shouldAlert, false, '重复触发不应重复告警');
  clearQuotaPause();
  assert.strictEqual(getQuotaPause(dshCmd), null);

  // P1 #4: extractErrorSnippet 过滤 diff 行并优先保留真实错误
  const noisyDiffAndErr = [
    'diff --git a/web/src/Foo.vue b/web/src/Foo.vue',
    'index 1234567..89abcdef 100644',
    '--- a/web/src/Foo.vue',
    '+++ b/web/src/Foo.vue',
    '@@ -1,4 +1,5 @@',
    '+mitted\' && hasAuth(\'receiptInvoice\')">',
    'dsh: ACCOUNT_QUOTA: Insufficient Balance',
    '+another diff line with code'
  ].join('\n');
  const snippet = extractErrorSnippet(noisyDiffAndErr, 10, 512);
  assert(snippet.includes('ACCOUNT_QUOTA: Insufficient Balance'), '必须保留真实错误行');
  assert(!snippet.includes("hasAuth('receiptInvoice')"), '必须过滤 diff 代码行');

  // P1 #5: SseClient jittered exponential backoff
  const sse = new SseClient({ domain: 'https://pm.im-erp.com', token: 'tok', nodeId: 'n1' });
  const samples = Array.from({ length: 20 }, () => sse.nextJitteredDelay(10000));
  assert(samples.every((v) => v >= 7500 && v <= 12500), 'jittered delay 必须在 [0.75x, 1.25x]');
  assert.strictEqual(sse.maxBackoffMs, 60000);

  // P1 #6: 超大需求拆分提示 + kv_secret 占位符放行 / 真实密钥仍阻断
  const prompt = buildPrompt(
    { name: 'test-split', label: '测试', workspace: os.tmpdir(), auto_analysis: {} },
    { id: 99, code: 'FEAT-0099', title: '大需求', content: '重构全部模块' },
    '',
    []
  );
  assert(prompt.includes('needs_split'), '分析 Prompt 应包含规模拆分护栏');

  assert.strictEqual(isPlaceholderSecretValue('your-api-key-here'), true);
  assert.strictEqual(isPlaceholderSecretValue('process.env.API_SECRET'), true);
  assert.strictEqual(isPlaceholderSecretValue('changeme123'), true);
  assert.strictEqual(isPlaceholderSecretValue('a9f3c2d1e4b5f6a7c8d9'), false);
  assert.deepStrictEqual(scanAddedSecrets('+const api_key = "your-api-key-here"'), []);
  assert.deepStrictEqual(scanAddedSecrets('+const api_key = "a9f3c2d1e4b5f6a7c8d9"'), ['kv_secret']);
  assert(scanAddedSecrets('+const token = "wpat_1234567890abcdef123456"').includes('wepivot_token'));

  // P2 #7: cursor stream cache_read_tokens 拆分 + 物理字符上限遥测异常归一化
  const cursorLine = JSON.stringify({
    type: 'result',
    result: 'ok done',
    usage: { inputTokens: 12000, outputTokens: 2040060, cacheReadTokens: 1900000 }
  });
  const parsedCursor = parseCursorStreamOutput(cursorLine);
  assert.strictEqual(parsedCursor.matched, true);
  assert.strictEqual(parsedCursor.usage.cache_read_tokens, 1900000);
  assert.strictEqual(parsedCursor.usage.output_tokens, 2040060);

  const normalized = normalizeUsageTelemetry(parsedCursor.usage, { rawOutputChars: 15000, responseChars: 7000 });
  assert.strictEqual(normalized.telemetry_anomaly, true);
  assert.strictEqual(normalized.raw_output_tokens, 2040060);
  assert(normalized.output_tokens < 10000, '异常飙升的 output_tokens 应按物理日志长度归一化');

  const normalUsage = normalizeUsageTelemetry(
    { input_tokens: 8000, output_tokens: 15000 },
    { rawOutputChars: 60000, responseChars: 40000 }
  );
  assert.strictEqual(normalUsage.telemetry_anomaly, undefined);
  assert.strictEqual(normalUsage.output_tokens, 15000);

  // P2 #8: 告警默认 6 小时跨进程去重
  assert.strictEqual(DEFAULT_MIN_INTERVAL_MINUTES, 360);
  const alertCfg = { name: 'dedupe-check', domain: 'https://pm.im-erp.com', notify: { desktop: false } };
  const a1 = sendAlert(alertCfg, { level: 'warning', title: 'dup', message: 'm1', key: 'dup:key:1' });
  const a2 = sendAlert(alertCfg, { level: 'warning', title: 'dup', message: 'm2', key: 'dup:key:1' });
  assert.ok(a1);
  assert.strictEqual(a2, null, '6 小时冷却窗内同类告警应被抑制');
  assert.strictEqual(readAlerts('dedupe-check').length, 1);

  console.log('PASS verify_log_optimizations_p0_p2 (all 8 optimization items verified)');
}

main().catch((err) => {
  console.error('FAIL verify_log_optimizations_p0_p2:', err);
  process.exit(1);
});
