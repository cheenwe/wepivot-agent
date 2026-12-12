// 结构化输出契约校验（Zod）与分析阶段轻量格式修正 Prompt 构造
'use strict';

const { z } = require('zod');

const MAX_TEST_DETAIL = 300;
const REPAIR_TAIL_CHARS = 1500;

const ProposedChangeSchema = z.object({
  file: z.string().trim().min(1, 'file（文件路径）不能为空'),
  action: z.enum(['create', 'modify', 'delete']),
  summary: z.string().trim().min(5, 'summary（改造说明）至少 5 个字符'),
  risk: z.enum(['low', 'medium', 'high']).optional()
});

const AnalysisSchema = z.object({
  estimated_hours: z.number().positive('estimated_hours 必须大于 0').max(500, 'estimated_hours 不能超过 500'),
  proposed_changes: z.array(ProposedChangeSchema).min(1, 'proposed_changes 至少包含 1 项'),
  note: z.string().optional()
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
  actual_hours: z.number().positive().max(500).optional(),
  files_changed: z.array(z.string()).optional(),
  lessons_learned: z.array(LessonItemSchema).optional()
});

/** 提取输出中最后一个 ```json 代码块，并剥离生成纯 Markdown 正文 */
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
    return {
      hasJson: false,
      rawJson: '',
      parsed: null,
      parseError: '未找到 ```json 代码块',
      markdown
    };
  }

  const rawJson = String(blocks[blocks.length - 1][1] || '').trim();
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        hasJson: true,
        rawJson,
        parsed: null,
        parseError: 'JSON 根节点必须是对象',
        markdown
      };
    }
    return {
      hasJson: true,
      rawJson,
      parsed,
      parseError: '',
      markdown
    };
  } catch (err) {
    return {
      hasJson: true,
      rawJson,
      parsed: null,
      parseError: `JSON 语法解析失败：${err.message}`,
      markdown
    };
  }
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

/** 校验分析阶段输出：兼容旧字段 target → file，返回严格校验结果 */
function validateAnalysisOutput(text) {
  const extracted = extractLastJsonBlock(text);
  if (!extracted.hasJson || !extracted.parsed) {
    const issues = [{ path: ['json'], message: extracted.parseError || '缺少合法 JSON 代码块' }];
    return {
      ok: false,
      hasJson: extracted.hasJson,
      markdown: extracted.markdown,
      issues,
      errorSummary: formatZodIssues(issues),
      data: null
    };
  }

  const src = extracted.parsed;
  const normalized = {
    estimated_hours:
      typeof src.estimated_hours === 'string' && src.estimated_hours.trim() !== '' && !Number.isNaN(Number(src.estimated_hours))
        ? Number(src.estimated_hours)
        : src.estimated_hours,
    proposed_changes: Array.isArray(src.proposed_changes)
      ? src.proposed_changes.map((item) => {
          if (!item || typeof item !== 'object') return item;
          return {
            file: item.file !== undefined ? item.file : item.target,
            action: item.action,
            summary: item.summary,
            risk: item.risk
          };
        })
      : src.proposed_changes,
    note: src.note !== undefined ? String(src.note) : undefined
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
    risk: item.risk || 'low'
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
      note: res.data.note || ''
    }
  };
}

/** 校验实施阶段输出：兼容 status: "pass" 与 passed: true */
function validateImplementationOutput(text, { fallbackPassedTests = [] } = {}) {
  const extracted = extractLastJsonBlock(text);
  if (!extracted.hasJson || !extracted.parsed) {
    const issues = [{ path: ['json'], message: extracted.parseError || '缺少合法 JSON 代码块' }];
    return {
      ok: false,
      hasJson: extracted.hasJson,
      markdown: extracted.markdown,
      issues,
      errorSummary: formatZodIssues(issues),
      data: null
    };
  }

  const src = extracted.parsed;
  const rawTests = Array.isArray(src.tests) ? src.tests : [];
  const normalizedTests = rawTests.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const passed =
      typeof item.passed === 'boolean'
        ? item.passed
        : String(item.status || '').toLowerCase() === 'pass'
          ? true
          : false;
    return {
      name: String(item.name || item.command || '').trim(),
      passed,
      command: item.command !== undefined ? String(item.command) : '',
      detail: item.detail !== undefined ? String(item.detail).slice(0, MAX_TEST_DETAIL) : ''
    };
  });

  // 若运行器自带 verify_commands 已全部通过，且 Agent 未重复列举 tests，允许合并进 tests 通过契约
  const effectiveTests =
    normalizedTests.length > 0
      ? normalizedTests
      : Array.isArray(fallbackPassedTests)
        ? fallbackPassedTests
            .filter((t) => t && (t.passed === true || t.status === 'pass'))
            .map((t) => ({
              name: String(t.name || t.command || 'verify').trim(),
              passed: true,
              command: String(t.command || ''),
              detail: String(t.detail || '').slice(0, MAX_TEST_DETAIL)
            }))
        : [];

  const actualHoursNum =
    src.actual_hours !== undefined && src.actual_hours !== null && String(src.actual_hours).trim() !== ''
      ? Number(src.actual_hours)
      : undefined;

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
    actual_hours: Number.isFinite(actualHoursNum) && actualHoursNum > 0 ? actualHoursNum : undefined,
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
1. \`estimated_hours\` 必须为大于 0 且不超过 500 的数字（number）。
2. \`proposed_changes\` 至少 1 项，每项 \`file\` 非空、\`action\` 必须是 \`create\` / \`modify\` / \`delete\` 之一、\`summary\` 不少于 5 字。
3. 仅输出一个 \`\`\`json ... \`\`\` 代码块，不要附加解释文字。
`;
}

module.exports = {
  AnalysisSchema,
  ImplementationSchema,
  extractLastJsonBlock,
  formatZodIssues,
  validateAnalysisOutput,
  validateImplementationOutput,
  buildAnalysisFormatRepairPrompt
};
