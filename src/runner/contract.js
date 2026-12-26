// 结构化输出契约校验（Zod）与分析阶段轻量格式修正 Prompt 构造
'use strict';

const fs = require('fs');
const { z } = require('zod');

const MAX_TEST_DETAIL = 300;
const REPAIR_TAIL_CHARS = 1500;
const RESULT_FILE_REL = '.wepivot/result.json';

const ProposedChangeSchema = z.object({
  file: z.string().trim().min(1, 'file（文件路径）不能为空'),
  action: z.enum(['create', 'modify', 'delete']),
  summary: z.string().trim().min(5, 'summary（改造说明）至少 5 个字符'),
  risk: z.enum(['low', 'medium', 'high']).optional(),
  symbols: z.array(z.string().trim().min(1)).max(12).optional(),
  line_hints: z.string().trim().max(120).optional()
});

function normalizeWholeHours(raw, max = 500) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return raw;
  return Math.min(max, Math.max(1, Math.ceil(n)));
}

const AnalysisSchema = z.object({
  estimated_hours: z.number().int('estimated_hours 必须为整数小时').min(1, 'estimated_hours 最少为 1 小时').max(500, 'estimated_hours 不能超过 500'),
  proposed_changes: z.array(ProposedChangeSchema).min(1, 'proposed_changes 至少包含 1 项'),
  note: z.string().optional(),
  needs_split: z.boolean().optional(),
  open_questions: z.array(z.string().trim().min(2).max(300)).max(6).optional()
});

const TestResultSchema = z.object({
  name: z.string().trim().min(1, '测试名称不能为空'),
  passed: z.literal(true),
  command: z.string().optional(),
  detail: z.string().optional()
});

const LessonItemSchema = z.object({
  text: z.string().trim().min(5),
  scope: z.enum(['project', 'global']).optional(),
  category: z.string().trim().optional(),
  tags: z.array(z.string().trim()).optional()
});

const ImplementationSchema = z.object({
  tests: z.array(TestResultSchema).min(1, 'tests 至少包含 1 条通过的验证记录'),
  public_note: z.string().trim().min(1, 'public_note 不能为空'),
  implementation_summary: z.string().trim().optional(),
  actual_hours: z.number().int('actual_hours 必须为整数小时').min(1, 'actual_hours 最少为 1 小时').max(16, '单人单条 actual_hours 不能超过 16 小时').optional(),
  files_changed: z.array(z.string()).optional(),
  lessons_learned: z.array(LessonItemSchema).optional()
});

/** 容错解析 JSON：兼容尾随逗号、外层双引号转义或字面 \\n / \" 转义块 */
function tryParseJsonRelaxed(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, value: null, error: 'JSON 内容为空' };

  const parsePlainObj = (src) => {
    const val = JSON.parse(src);
    if (typeof val === 'string') {
      const inner = val.trim();
      if (inner.startsWith('{') && inner.endsWith('}')) {
        return JSON.parse(inner);
      }
    }
    return val;
  };

  try {
    const val = parsePlainObj(text);
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return { ok: true, value: val, error: '' };
    }
    return { ok: false, value: null, error: 'JSON 根节点必须是对象' };
  } catch (firstErr) {
    const candidates = [];
    const noTrailingComma = text.replace(/,\s*([}\]])/g, '$1');
    if (noTrailingComma !== text) candidates.push(noTrailingComma);

    if (/\\[nrt"]/.test(noTrailingComma)) {
      const unescaped = noTrailingComma
        .replace(/\\"/g, '"')
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/,\s*([}\]])/g, '$1');
      candidates.push(unescaped);
    }

    for (const candidate of candidates) {
      try {
        const val = parsePlainObj(candidate);
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          return { ok: true, value: val, error: '' };
        }
      } catch (_err) {
        /* try next */
      }
    }
    return { ok: false, value: null, error: `JSON 语法解析失败：${firstErr.message}` };
  }
}

/** 兜底：从正文里找最后一个可解析的裸 JSON 对象（Agent 偶尔漏写 ```json 围栏） */
function findBareJsonObject(text) {
  const raw = String(text || '');
  const end = raw.lastIndexOf('}');
  if (end < 0) return null;
  let start = raw.lastIndexOf('{', end);
  while (start >= 0) {
    const candidate = raw.slice(start, end + 1).trim();
    const res = tryParseJsonRelaxed(candidate);
    if (res.ok && res.value) {
      return { raw: candidate, parsed: res.value, start, end: end + 1 };
    }
    if (start === 0) break;
    start = raw.lastIndexOf('{', start - 1);
  }
  return null;
}

function extractLastJsonBlock(text) {
  const raw = String(text || '');
  const blocks = [...raw.matchAll(/```json\s*([\s\S]*?)```/gi)];
  let markdown = raw;
  if (blocks.length) {
    markdown = raw.replace(blocks[blocks.length - 1][0], '');
  }
  markdown = markdown
    .replace(/^\s*```(?:markdown|md)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  if (!blocks.length) {
    const bare = findBareJsonObject(raw);
    if (!bare) {
      return {
        hasJson: false,
        rawJson: '',
        parsed: null,
        parseError: '未找到 ```json 代码块',
        markdown
      };
    }
    return {
      hasJson: true,
      rawJson: bare.raw,
      parsed: bare.parsed,
      parseError: '',
      markdown: raw.slice(0, bare.start).replace(/```\s*$/i, '').trim()
    };
  }

  const rawJson = String(blocks[blocks.length - 1][1] || '').trim();
  const res = tryParseJsonRelaxed(rawJson);
  if (!res.ok) {
    return {
      hasJson: true,
      rawJson,
      parsed: null,
      parseError: res.error || 'JSON 语法解析失败',
      markdown
    };
  }
  return {
    hasJson: true,
    rawJson,
    parsed: res.value,
    parseError: '',
    markdown
  };
}

function formatZodIssues(issues) {
  if (!Array.isArray(issues) || !issues.length) return '';
  return issues
    .map((iss) => {
      const loc = Array.isArray(iss.path) && iss.path.length ? iss.path.join('.') : '(root)';
      return `- [${loc}] ${iss.message}`;
    })
    .join('\n');
}

/** 从约定文件（如 .wepivot/result.json）读取结构化 JSON 结果，避免长对话末尾手写转义出错 */
function readResultFileJson(resultFilePath) {
  if (!resultFilePath || !fs.existsSync(resultFilePath)) return null;
  try {
    const raw = fs.readFileSync(resultFilePath, 'utf8').trim();
    if (!raw) return null;
    const res = tryParseJsonRelaxed(raw);
    if (res.ok && res.value && typeof res.value === 'object') {
      return { rawJson: raw, parsed: res.value };
    }
  } catch (_err) {
    /* ignore */
  }
  return null;
}

/** 校验分析阶段输出：兼容旧字段 target → file，支持 .wepivot/result.json 文件通道与扩展字段 */
function validateAnalysisOutput(text, { resultFilePath = '' } = {}) {
  const extracted = extractLastJsonBlock(text);
  const fileJson = readResultFileJson(resultFilePath);
  const effectiveParsed = (fileJson && fileJson.parsed) || (extracted.hasJson ? extracted.parsed : null);
  const effectiveHasJson = Boolean(fileJson) || extracted.hasJson;

  if (!effectiveHasJson || !effectiveParsed) {
    const issues = [{ path: ['json'], message: extracted.parseError || '缺少合法 JSON 代码块' }];
    return {
      ok: false,
      hasJson: effectiveHasJson,
      markdown: extracted.markdown,
      issues,
      errorSummary: formatZodIssues(issues),
      data: null
    };
  }

  const src = effectiveParsed;
  const rawQuestions = Array.isArray(src.open_questions) ? src.open_questions : [];
  const normQuestions = rawQuestions
    .map((q) => {
      if (typeof q === 'string') return q.trim();
      if (q && typeof q === 'object' && typeof q.question === 'string') return q.question.trim();
      return '';
    })
    .filter((s) => s.length >= 2)
    .slice(0, 6);

  const normalized = {
    estimated_hours: normalizeWholeHours(src.estimated_hours, 500),
    proposed_changes: Array.isArray(src.proposed_changes)
      ? src.proposed_changes.map((item) => {
          if (!item || typeof item !== 'object') return item;
          const syms = Array.isArray(item.symbols)
            ? item.symbols.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12)
            : undefined;
          const lineHints =
            typeof item.line_hints === 'string' && item.line_hints.trim()
              ? item.line_hints.trim().slice(0, 120)
              : undefined;
          return {
            file: item.file !== undefined ? item.file : item.target,
            action: item.action,
            summary: item.summary,
            risk: item.risk,
            ...(syms && syms.length ? { symbols: syms } : {}),
            ...(lineHints ? { line_hints: lineHints } : {})
          };
        })
      : src.proposed_changes,
    note: src.note !== undefined ? String(src.note) : undefined,
    needs_split: typeof src.needs_split === 'boolean' ? src.needs_split : undefined,
    open_questions: normQuestions.length ? normQuestions : undefined
  };

  const res = AnalysisSchema.safeParse(normalized);
  if (!res.success) {
    return {
      ok: false,
      hasJson: true,
      markdown: extracted.markdown,
      issues: res.error.issues,
      errorSummary: formatZodIssues(res.error.issues),
      data: null
    };
  }

  const changes = res.data.proposed_changes.map((item) => ({
    file: item.file,
    target: item.file,
    action: item.action,
    summary: item.summary,
    risk: item.risk || 'low',
    ...(item.symbols && item.symbols.length ? { symbols: item.symbols } : {}),
    ...(item.line_hints ? { line_hints: item.line_hints } : {})
  }));

  return {
    ok: true,
    hasJson: true,
    markdown: extracted.markdown,
    issues: [],
    errorSummary: '',
    data: {
      estimated_hours: res.data.estimated_hours,
      proposed_changes: changes,
      note: res.data.note || '',
      needs_split: Boolean(res.data.needs_split),
      open_questions: res.data.open_questions || []
    }
  };
}

/** 校验实施阶段输出：兼容 status: "pass" 与 passed: true，支持 .wepivot/result.json 文件通道 */
function validateImplementationOutput(text, { fallbackPassedTests = [], resultFilePath = '' } = {}) {
  const extracted = extractLastJsonBlock(text);
  const fileJson = readResultFileJson(resultFilePath);
  const effectiveParsed = (fileJson && fileJson.parsed) || (extracted.hasJson ? extracted.parsed : null);
  const effectiveHasJson = Boolean(fileJson) || extracted.hasJson;

  if (!effectiveHasJson || !effectiveParsed) {
    const issues = [{ path: ['json'], message: extracted.parseError || '缺少合法 JSON 代码块' }];
    return {
      ok: false,
      hasJson: effectiveHasJson,
      markdown: extracted.markdown,
      issues,
      errorSummary: formatZodIssues(issues),
      data: null
    };
  }

  const src = effectiveParsed;
  const rawTests = Array.isArray(src.tests) ? src.tests : [];
  const candidateTests = [];
  const skippedTests = [];
  for (const item of rawTests) {
    if (!item || typeof item !== 'object') {
      candidateTests.push(item);
      continue;
    }
    const statusStr = String(item.status || '').trim().toLowerCase();
    const detailStr = item.detail !== undefined ? String(item.detail).slice(0, MAX_TEST_DETAIL) : '';
    const explicitlyPassed = item.passed === true || statusStr === 'pass' || statusStr === 'passed';
    const explicitlyFailed = statusStr === 'fail' || statusStr === 'failed' || statusStr === 'error';
    const isSkippedOrManual =
      !explicitlyPassed &&
      !explicitlyFailed &&
      (['skip', 'skipped', 'manual', 'pending', 'not_run', 'na', 'n/a'].includes(statusStr) ||
        (item.passed === false && /未执行|手动|手工|跳过|浏览器|生产环境|环境限制|需人工/.test(detailStr)));

    const entry = {
      name: String(item.name || item.command || '').trim(),
      passed: explicitlyPassed,
      command: item.command !== undefined ? String(item.command) : '',
      detail: detailStr
    };
    if (isSkippedOrManual) {
      skippedTests.push(entry);
    } else {
      candidateTests.push(entry);
    }
  }

  // 若运行器自带 verify_commands 已全部通过，且 Agent 未提供自动化通过项（或仅写了跳过/手动项），允许合并进通过契约
  const fallbackList = Array.isArray(fallbackPassedTests)
    ? fallbackPassedTests
        .filter((t) => t && (t.passed === true || t.status === 'pass'))
        .map((t) => ({
          name: String(t.name || t.command || 'verify').trim(),
          passed: true,
          command: String(t.command || ''),
          detail: String(t.detail || '').slice(0, MAX_TEST_DETAIL)
        }))
    : [];
  const effectiveTests =
    candidateTests.length > 0 ? candidateTests : fallbackList;

  const actualHoursNum = normalizeWholeHours(src.actual_hours, 16);

  // 容错归一化可选的 lessons_learned（自学习经验提炼），绝不因格式轻微偏差阻断主契约
  const rawLessons = Array.isArray(src.lessons_learned) ? src.lessons_learned : [];
  const normalizedLessons = [];
  for (const item of rawLessons.slice(0, 8)) {
    if (typeof item === 'string' && item.trim().length >= 5) {
      normalizedLessons.push({ text: item.trim() });
    } else if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim().length >= 5) {
      const scopeRaw = String(item.scope || '').trim().toLowerCase();
      normalizedLessons.push({
        text: item.text.trim(),
        scope: scopeRaw === 'global' || scopeRaw === 'project' ? scopeRaw : undefined,
        category: typeof item.category === 'string' && item.category.trim() ? item.category.trim() : undefined,
        tags: Array.isArray(item.tags) ? item.tags.map((t) => String(t || '').trim()).filter(Boolean) : undefined
      });
    }
  }

  const normalized = {
    tests: effectiveTests,
    public_note: src.public_note !== undefined ? String(src.public_note) : '',
    implementation_summary:
      src.implementation_summary !== undefined ? String(src.implementation_summary).trim() : '',
    actual_hours: typeof actualHoursNum === 'number' && Number.isInteger(actualHoursNum) && actualHoursNum >= 1 ? actualHoursNum : undefined,
    files_changed: Array.isArray(src.files_changed) ? src.files_changed.map(String) : [],
    lessons_learned: normalizedLessons.length ? normalizedLessons : undefined
  };

  const res = ImplementationSchema.safeParse(normalized);
  if (!res.success) {
    return {
      ok: false,
      hasJson: true,
      markdown: extracted.markdown,
      issues: res.error.issues,
      errorSummary: formatZodIssues(res.error.issues),
      data: null
    };
  }

  return {
    ok: true,
    hasJson: true,
    markdown: extracted.markdown,
    issues: [],
    errorSummary: '',
    data: {
      implementation_summary: res.data.implementation_summary || '',
      public_note: res.data.public_note,
      actual_hours: res.data.actual_hours,
      files_changed: res.data.files_changed || [],
      lessons_learned: res.data.lessons_learned || [],
      skipped_tests: skippedTests,
      tests: res.data.tests.map((item) => ({
        name: item.name,
        command: item.command || '',
        status: 'pass',
        passed: true,
        detail: String(item.detail || '').slice(0, MAX_TEST_DETAIL)
      }))
    }
  };
}

/** 构造分析阶段轻量格式修正 Prompt（仅传入报错详情 + 原输出末尾 1500 字，最多修复 1 轮） */
function buildAnalysisFormatRepairPrompt(rawOutput, issues) {
  const tail = String(rawOutput || '').slice(-REPAIR_TAIL_CHARS);
  const issuesText = formatZodIssues(issues) || '- JSON 缺失或字段不符合契约';
  return `你刚才已经完成了需求分析 Markdown 正文，但末尾用于机器解析的 JSON 代码块缺失或校验未通过。
请**不要重新分析代码**，不要重写 Markdown 正文，只需根据下方 Zod 校验报错与你刚才输出的末尾片段，直接修正并**只输出一个合法的 \`\`\`json 代码块**。

## 校验报错详情（zodError.issues）
${issuesText}

## 原输出末尾片段（供提取工时与改造清单）
\`\`\`text
${tail}
\`\`\`

## 必须严格满足的 JSON 结构
\`\`\`json
{
  "estimated_hours": 3,
  "proposed_changes": [
    { "file": "相对路径/模块", "action": "create|modify|delete", "summary": "不少于5字的改造说明", "risk": "low" }
  ],
  "note": "一句话方案要点"
}
\`\`\`
要求：
1. \`estimated_hours\` 必须为不少于 1 且不超过 500 的**正整数**（禁止小数小时）。
2. \`proposed_changes\` 至少 1 项，每项 \`file\` 非空、\`action\` 必须是 \`create\` / \`modify\` / \`delete\` 之一、\`summary\` 不少于 5 字。
3. 仅输出一个 \`\`\`json ... \`\`\` 代码块，不要附加解释文字。
`;
}

/** 构造实施阶段轻量格式修正 Prompt（代码已改且验证通过时，仅补全/修正 JSON，避免整轮作废） */
function buildImplementationFormatRepairPrompt(
  rawOutput,
  issues,
  { changedFiles = [], verifyResults = [] } = {}
) {
  const tail = String(rawOutput || '').slice(-2000);
  const issuesText = formatZodIssues(issues) || '- JSON 缺失或字段不符合契约';
  const filesList = Array.isArray(changedFiles) && changedFiles.length
    ? changedFiles.slice(0, 20).map((f) => `- ${f}`).join('\n')
    : '（以实际工作区改动为准）';
  const verifyList = Array.isArray(verifyResults) && verifyResults.length
    ? verifyResults.slice(0, 10).map((v) => `- ${v.command} [${v.status}]`).join('\n')
    : '（以已执行的测试为准）';
  return `你刚才已经完成了当前工作目录的代码改造与验证，但末尾用于机器解析的 JSON 代码块缺失或校验未通过。
请**不要修改任何代码文件**，不要重写长篇 Markdown 正文，只需根据下方报错信息、实际改动文件与验证记录，直接修正并**只输出一个合法的 \`\`\`json 代码块**。

## 校验报错详情
${issuesText}

## 工作区实际改动文件
${filesList}

## 本地验证结果
${verifyList}

## 原输出末尾片段
\`\`\`text
${tail}
\`\`\`

## 必须严格满足的 JSON 结构
\`\`\`json
{
  "implementation_summary": "简述改了什么与验证结论（不少于50字）",
  "public_note": "面向客户的简短进度说明（禁止出现文件路径、表名或敏感信息）",
  "actual_hours": 1,
  "files_changed": ["相对路径"],
  "tests": [
    { "name": "检查项名称", "command": "实际执行的命令", "passed": true, "status": "pass", "detail": "关键输出" }
  ]
}
\`\`\`
要求：
1. \`tests\` 中**只能列出真实通过的检查项**（至少 1 项且 \`passed\` 必须为 \`true\`）；未在当前环境执行的浏览器手工检查不要放进 \`tests\`。
2. \`implementation_summary\` 不少于 30 字，\`public_note\` 非空且不含 \`/\` 或代码文件名后缀。
3. \`actual_hours\` 必须为不少于 1 的**正整数**（禁止小数），单人单条上限 16 小时。
4. 仅输出一个 \`\`\`json ... \`\`\` 代码块，不要附加多余文字。
`;
}

module.exports = {
  RESULT_FILE_REL,
  normalizeWholeHours,
  AnalysisSchema,
  ImplementationSchema,
  tryParseJsonRelaxed,
  readResultFileJson,
  extractLastJsonBlock,
  formatZodIssues,
  validateAnalysisOutput,
  validateImplementationOutput,
  buildAnalysisFormatRepairPrompt,
  buildImplementationFormatRepairPrompt
};
