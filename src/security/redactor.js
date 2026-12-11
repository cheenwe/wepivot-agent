// 出站敏感信息脱敏器（Redaction Layer）：
// 在 error_snippet、实时日志、diff_patch、implementation_summary、public_note 上传平台前统一脱敏，
// 防止 API Key、WePivot Token、GitHub PAT、数据库连接串或私钥意外落库或展示给用户。
'use strict';

const SECRET_PATTERNS = [
  { name: 'wepivot_token', re: /\bwpat_[A-Za-z0-9_-]{12,}\b/g, mask: 'wpat_[REDACTED]' },
  { name: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, mask: 'sk-ant-[REDACTED]' },
  { name: 'openai_key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, mask: 'sk-[REDACTED]' },
  { name: 'github_pat', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, mask: 'gh_[REDACTED]' },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g, mask: 'AKIA[REDACTED]' },
  { name: 'bearer_header', re: /(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, mask: '$1[REDACTED]' },
  { name: 'db_url_creds', re: /((?:mysql2?|postgres(?:ql)?|redis|mongodb(?:\+srv)?):\/\/[^:\s/]+:)([^@\s/]+)(@)/gi, mask: '$1[REDACTED]$3' },
  { name: 'private_key_block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, mask: '[REDACTED_PRIVATE_KEY]' },
  { name: 'kv_secret', re: /(\b(?:api[_-]?key|api[_-]?token|secret[_-]?key|access[_-]?token|password|passwd|mysql_password|jwt_secret)\s*[:=]\s*['"]?)([^\s'",;}{]{8,})(['"]?)/gi, mask: '$1[REDACTED]$3' }
];

function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.re, rule.mask);
  }
  return out;
}

/** 扫描文本（如待提交 diff）是否包含疑似明文密钥，返回命中的规则名列表 */
function detectSecrets(text) {
  const src = String(text || '');
  if (!src) return [];
  const hits = [];
  for (const rule of SECRET_PATTERNS) {
    rule.re.lastIndex = 0;
    if (rule.re.test(src)) {
      hits.push(rule.name);
    }
    rule.re.lastIndex = 0;
  }
  return hits;
}

module.exports = {
  SECRET_PATTERNS,
  redactSecrets,
  detectSecrets
};
