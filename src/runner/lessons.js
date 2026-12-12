// 自学习与跨项目经验进化引擎（Project & Cross-Project Lessons / Repo Memory）：
// 1. 项目级沉淀：写入 ~/.wepivot/runtime/<profile>/lessons.{json,md} 并同步至项目仓库 <workspace>/.wepivot/lessons.md
// 2. 跨项目反哺：将通用工程经验脱敏泛化后晋升至 ~/.wepivot/lessons/global.{json,md}，按技术栈指纹 + 需求关键词 + 多项目复现权重精准注入其他项目
// 3. 持续进化：自动去重、强化复用频次（occurrences / source_projects）与低价值淘汰，避免 Prompt 膨胀
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { HOME_DIR, ensureDir, atomicWriteJson, readJson } = require('../config/loader');
const { getRuntimePaths } = require('../daemon/scheduler');
const { redactSecrets, detectSecrets } = require('../security/redactor');

const MAX_LESSONS_IN_PROMPT = 10;
const MAX_CROSS_LESSONS_IN_PROMPT = 6;
const MAX_STORED_LESSONS = 50;
const MAX_GLOBAL_LESSONS = 120;

const TECH_TAG_RULES = [
  { tag: 'rails', re: /\b(?:rails|activerecord|active_record|puma|rspec|minitest|rubocop|migration|sidekiq|rake)\b/i },
  { tag: 'ruby', re: /\b(?:ruby|gemfile|bundler)\b/i },
  { tag: 'vue', re: /\b(?:vue|pinia|vue-router|vue-tsc|sfc|v-model|setup\s+lang)\b/i },
  { tag: 'vite', re: /\b(?:vite|vitest|rollup)\b/i },
  { tag: 'react', re: /\b(?:react|next\.?js|jsx|tsx|redux|zustand)\b/i },
  { tag: 'typescript', re: /\b(?:typescript|tsc|ts\b|interface|typecheck)\b/i },
  { tag: 'node', re: /\b(?:node\.?js|npm|pnpm|yarn|express|fastify|spawn|child_process)\b/i },
  { tag: 'python', re: /\b(?:python|pytest|django|fastapi|flask|poetry|pip)\b/i },
  { tag: 'go', re: /\b(?:golang|go\s+test|go\.mod|goroutine)\b/i },
  { tag: 'mysql', re: /\b(?:mysql|mariadb|innodb)\b/i },
  { tag: 'postgres', re: /\b(?:postgres|postgresql|psql|pg_)\b/i },
  { tag: 'sql', re: /\b(?:sql|index|n\+1|deadlock|transaction|锁|索引|迁移)\b/i },
  { tag: 'css', re: /\b(?:css|scss|bootstrap|tailwind|flex|grid|width|overflow|modal|z-index|样式|布局|按钮|搜索框)\b/i },
  { tag: 'git', re: /\b(?:git|worktree|branch|rebase|merge|commit|diff|pr)\b/i },
  { tag: 'sse', re: /\b(?:sse|eventsource|text\/event-stream|keepalive|websocket|长连接|流式)\b/i },
  { tag: 'wechat', re: /\b(?:wechat|wx_|jssdk|oauth|micromessenger|微信|公众号|服务号)\b/i },
  { tag: 'security', re: /\b(?:secret|token|cors|csrf|xss|sql\s*injection|redact|脱敏|密钥|权限|越权|沙箱)\b/i },
  { tag: 'testing', re: /\b(?:test|spec|lint|verify|ci|build|单测|回归|构建|门禁)\b/i },
  { tag: 'docker', re: /\b(?:docker|dockerfile|compose|nginx|systemd|launchd|部署|rsync)\b/i }
];

const workspaceTagCache = new Map();

function runtimeLessonsPath(profile) {
  const paths = getRuntimePaths(profile);
  ensureDir(paths.dir);
  return path.join(paths.dir, 'lessons.md');
}

function runtimeLessonsJsonPath(profile) {
  const paths = getRuntimePaths(profile);
  ensureDir(paths.dir);
  return path.join(paths.dir, 'lessons.json');
}

function repoLessonsPath(workspace) {
  if (!workspace) return '';
  return path.join(workspace, '.wepivot', 'lessons.md');
}

function globalLessonsDir() {
  const base = process.env.WEPIVOT_HOME || HOME_DIR || path.join(os.homedir(), '.wepivot');
  const dir = path.join(base, 'lessons');
  ensureDir(dir);
  return dir;
}

function globalLessonsJsonPath() {
  return path.join(globalLessonsDir(), 'global.json');
}

function globalLessonsMdPath() {
  return path.join(globalLessonsDir(), 'global.md');
}

function parseBulletLines(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '))
      .map((l) => l.slice(2).trim())
      .filter(Boolean);
  } catch (_err) {
    return [];
  }
}

function normalizeForMatch(text) {
  return String(text || '')
    .replace(/^\[[^\]]+\]\s*/g, '')
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5]+/g, ' ')
    .trim();
}

function tokenize(text) {
  const norm = normalizeForMatch(text);
  if (!norm) return new Set();
  const tokens = new Set();
  for (const part of norm.split(/\s+/)) {
    if (!part) continue;
    if (/^[a-z0-9_]+$/.test(part)) {
      if (part.length >= 2) tokens.add(part);
    } else {
      // 中文按 2-gram 切分，提升去重与相关性匹配精度
      if (part.length <= 2) {
        tokens.add(part);
      } else {
        for (let i = 0; i < part.length - 1; i += 1) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

function jaccardSimilarity(a, b) {
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function isNearDuplicate(textA, textB) {
  const na = normalizeForMatch(textA);
  const nb = normalizeForMatch(textB);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  return jaccardSimilarity(na, nb) >= 0.72;
}

/** 轻量检测项目技术栈标签（支持单仓与 api/web 子仓结构） */
function detectWorkspaceTags(workspace) {
  if (!workspace || !fs.existsSync(workspace)) return [];
  const abs = path.resolve(workspace);
  if (workspaceTagCache.has(abs)) return workspaceTagCache.get(abs);

  const tags = new Set();
  const dirsToCheck = [abs];
  try {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (['api', 'web', 'backend', 'frontend', 'server', 'client', 'app'].includes(entry.name)) {
        dirsToCheck.push(path.join(abs, entry.name));
      }
    }
  } catch (_err) {
    /* ignore */
  }

  for (const dir of dirsToCheck) {
    if (fs.existsSync(path.join(dir, 'Gemfile'))) {
      tags.add('ruby');
      try {
        const gem = fs.readFileSync(path.join(dir, 'Gemfile'), 'utf8');
        if (/\brails\b/i.test(gem)) tags.add('rails');
        if (/\bmysql2\b/i.test(gem)) {
          tags.add('mysql');
          tags.add('sql');
        }
        if (/\bpg\b/i.test(gem)) {
          tags.add('postgres');
          tags.add('sql');
        }
      } catch (_err) {
        /* ignore */
      }
    }
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      tags.add('node');
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        const deps = Object.keys({
          ...(pkg.dependencies || {}),
          ...(pkg.devDependencies || {})
        }).join(' ');
        if (/\bvue\b/i.test(deps)) tags.add('vue');
        if (/\bvite\b/i.test(deps)) tags.add('vite');
        if (/\breact\b|\bnext\b/i.test(deps)) tags.add('react');
        if (/\btypescript\b/i.test(deps)) tags.add('typescript');
        if (/\bbootstrap\b|\btailwind\b|\btabler\b/i.test(deps)) tags.add('css');
      } catch (_err) {
        /* ignore */
      }
    }
    if (fs.existsSync(path.join(dir, 'pyproject.toml')) || fs.existsSync(path.join(dir, 'requirements.txt'))) {
      tags.add('python');
    }
    if (fs.existsSync(path.join(dir, 'go.mod'))) {
      tags.add('go');
    }
    if (fs.existsSync(path.join(dir, 'Dockerfile')) || fs.existsSync(path.join(dir, 'docker-compose.yml'))) {
      tags.add('docker');
    }
    if (fs.existsSync(path.join(dir, '.git'))) {
      tags.add('git');
    }
  }

  const list = Array.from(tags);
  workspaceTagCache.set(abs, list);
  return list;
}

function inferTagsFromText(text, explicitTags = [], fallbackTags = []) {
  const tags = new Set();
  for (const t of Array.isArray(explicitTags) ? explicitTags : []) {
    const clean = String(t || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (clean) tags.add(clean);
  }
  const body = String(text || '');
  for (const rule of TECH_TAG_RULES) {
    if (rule.re.test(body)) tags.add(rule.tag);
  }
  if (!tags.size) {
    for (const ft of Array.isArray(fallbackTags) ? fallbackTags.slice(0, 3) : []) {
      if (ft) tags.add(String(ft).toLowerCase());
    }
  }
  if (!tags.size) tags.add('general');
  return Array.from(tags).slice(0, 6);
}

/** 跨项目脱敏与泛化清理：剥离密钥、本机绝对路径，确保绝不泄漏单项目机密 */
function sanitizeForCrossProject(text) {
  let clean = redactSecrets(String(text || '').replace(/\s+/g, ' ').trim());
  clean = clean
    .replace(/\/Users\/[^/\s]+/g, '~')
    .replace(/\/home\/[^/\s]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, '~')
    .replace(/\[REDACTED\]/g, '[已脱敏]')
    .trim();
  if (clean.length < 10) return '';
  if (detectSecrets(clean).length > 0) return '';
  return clean.slice(0, 260);
}

/** 判断一条经验是否具备跨项目通用反哺价值 */
function shouldPromoteToGlobal({ text = '', category = '', scope = '', tags = [] } = {}) {
  if (scope === 'global') return true;
  if (scope === 'project') return false;
  if (['verify_repair', 'policy_violation'].includes(category)) return true;
  const inferred = inferTagsFromText(text, tags);
  // 含有明确技术栈 / 工程共性标签时自动晋升至跨项目经验池
  return inferred.some((t) => t !== 'general');
}

function loadStructuredProjectStore(profile) {
  if (!profile) return { lessons: [] };
  const store = readJson(runtimeLessonsJsonPath(profile), null);
  if (store && Array.isArray(store.lessons)) return store;
  // 兼容从旧版 lessons.md 自动迁移为结构化存储
  const mdLines = parseBulletLines(runtimeLessonsPath(profile));
  const now = new Date().toISOString();
  return {
    lessons: mdLines.map((line, idx) => {
      const m = /^\[([^\s#\]]+)(?:\s+#(\d+))?\]\s*(.*)$/.exec(line);
      const category = m ? m[1] : 'lesson';
      const demandId = m && m[2] ? Number(m[2]) : null;
      const body = m ? m[3] : line;
      return {
        id: `lsn_mig_${idx + 1}`,
        text: body,
        category,
        scope: 'project',
        tags: inferTagsFromText(body),
        demand_id: demandId,
        occurrences: 1,
        verified_count: 1,
        created_at: now,
        updated_at: now
      };
    })
  };
}

function renderLessonsMarkdown(title, subtitle, entries) {
  const lines = [
    `# ${title}`,
    '',
    `> ${subtitle}`,
    ''
  ];
  for (const item of entries) {
    const tagStr = item.tags && item.tags.length ? ` (${item.tags.join(', ')})` : '';
    const meta = `[${item.category || 'lesson'}${item.demand_id ? ` #${item.demand_id}` : ''}${
      item.occurrences > 1 ? ` ×${item.occurrences}` : ''
    }]`;
    lines.push(`- ${meta} ${item.text}${tagStr}`);
  }
  lines.push('');
  return lines.join('\n');
}

function saveStructuredProjectStore(profile, store) {
  const list = (store.lessons || []).slice(-MAX_STORED_LESSONS);
  atomicWriteJson(runtimeLessonsJsonPath(profile), {
    updated_at: new Date().toISOString(),
    lessons: list
  });
  const md = renderLessonsMarkdown(
    'WePivot Project Lessons',
    '本项目自动沉淀的工程经验与避坑记录，分析与实施前自动注入参考',
    list
  );
  fs.writeFileSync(runtimeLessonsPath(profile), md, 'utf8');
  return list;
}

/** 将经验同步沉淀到目标项目仓库 <workspace>/.wepivot/lessons.md（自动与已有手工条目合并去重） */
function persistLessonToRepo(workspace, entry) {
  if (!workspace || !fs.existsSync(workspace)) return false;
  const repoFile = repoLessonsPath(workspace);
  const existingLines = parseBulletLines(repoFile);
  if (existingLines.some((line) => isNearDuplicate(line, entry.text))) {
    return false;
  }
  const tagStr = entry.tags && entry.tags.length ? ` (${entry.tags.join(', ')})` : '';
  const prefix = `[${entry.category || 'lesson'}${entry.demand_id ? ` #${entry.demand_id}` : ''}]`;
  const nextLines = [...existingLines, `${prefix} ${entry.text}${tagStr}`].slice(-MAX_STORED_LESSONS);
  ensureDir(path.dirname(repoFile));
  const content = [
    '# WePivot Project Lessons（项目经验沉淀）',
    '',
    '> 由 WePivot Agent 在需求评审、实施自愈与验证过程中自动沉淀；可手工补充，所有团队成员与 AI Agent 共享。',
    '',
    ...nextLines.map((l) => `- ${l}`),
    ''
  ].join('\n');
  fs.writeFileSync(repoFile, content, 'utf8');
  return true;
}

/** 将某连接的全部本地运行时经验同步落盘到项目仓库 .wepivot/lessons.md */
function syncRepoLessons(profile, workspace) {
  if (!profile || !workspace || !fs.existsSync(workspace)) return 0;
  const store = loadStructuredProjectStore(profile);
  let added = 0;
  for (const item of store.lessons || []) {
    if (persistLessonToRepo(workspace, item)) added += 1;
  }
  return added;
}

function loadGlobalLessonsStore() {
  const store = readJson(globalLessonsJsonPath(), null);
  if (store && Array.isArray(store.lessons)) return store;
  return { updated_at: new Date().toISOString(), lessons: [] };
}

function saveGlobalLessonsStore(store) {
  // 按进化权重（多项目复现 + 次数 + 最新时间）保留 Top MAX_GLOBAL_LESSONS，避免膨胀
  const ranked = [...(store.lessons || [])].sort((a, b) => {
    const scoreA = (a.occurrences || 1) * 2 + ((a.source_projects || []).length >= 2 ? 4 : 0);
    const scoreB = (b.occurrences || 1) * 2 + ((b.source_projects || []).length >= 2 ? 4 : 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });
  const kept = ranked.slice(0, MAX_GLOBAL_LESSONS);
  const payload = {
    updated_at: new Date().toISOString(),
    lessons: kept
  };
  atomicWriteJson(globalLessonsJsonPath(), payload);

  const mdLines = [
    '# WePivot Cross-Project Global Lessons（跨项目通用经验库）',
    '',
    '> 自动从各项目实施、自愈与评审中提炼脱敏后的通用工程经验，按技术栈与需求相关性自动反哺到你的其他项目。',
    ''
  ];
  for (const item of kept) {
    const src = (item.source_projects || []).join(' / ') || item.source_profile || 'global';
    const tags = (item.tags || []).join(', ');
    mdLines.push(
      `- [${item.category || 'lesson'}${item.occurrences > 1 ? ` ×${item.occurrences}` : ''} · ${src}] ${item.text}${
        tags ? ` (${tags})` : ''
      }`
    );
  }
  mdLines.push('');
  fs.writeFileSync(globalLessonsMdPath(), mdLines.join('\n'), 'utf8');
  return kept;
}

/** 将单条通用经验脱敏后晋升/强化到跨项目全局经验库 */
function promoteLessonToGlobal({
  text = '',
  category = 'implementation',
  tags = [],
  sourceProfile = '',
  sourceProject = '',
  workspaceTags = []
} = {}) {
  const sanitized = sanitizeForCrossProject(text);
  if (!sanitized) return { promoted: false, reason: 'sanitized_empty_or_secret' };

  const effectiveTags = inferTagsFromText(sanitized, tags, workspaceTags);
  const store = loadGlobalLessonsStore();
  const now = new Date().toISOString();
  const projName = String(sourceProject || sourceProfile || '').trim();

  const existing = store.lessons.find((item) => isNearDuplicate(item.text, sanitized));
  if (existing) {
    existing.occurrences = (Number(existing.occurrences) || 1) + 1;
    existing.verified_count = (Number(existing.verified_count) || 1) + 1;
    existing.tags = Array.from(new Set([...(existing.tags || []), ...effectiveTags])).slice(0, 8);
    if (projName) {
      const set = new Set(existing.source_projects || []);
      set.add(projName);
      existing.source_projects = Array.from(set);
    }
    if (sourceProfile) {
      const pset = new Set(existing.source_profiles || []);
      pset.add(sourceProfile);
      existing.source_profiles = Array.from(pset);
    }
    existing.updated_at = now;
    saveGlobalLessonsStore(store);
    return { promoted: true, reinforced: true, entry: existing };
  }

  const entry = {
    id: `glsn_${crypto.randomBytes(4).toString('hex')}`,
    text: sanitized,
    category,
    tags: effectiveTags,
    source_profile: sourceProfile || '',
    source_profiles: sourceProfile ? [sourceProfile] : [],
    source_projects: projName ? [projName] : [],
    occurrences: 1,
    verified_count: 1,
    created_at: now,
    updated_at: now
  };
  store.lessons.push(entry);
  saveGlobalLessonsStore(store);
  return { promoted: true, reinforced: false, entry };
}

/** 读取并去重合并项目仓库与本地运行时经验（最新优先） */
function loadProjectLessons(profile, workspace, { limit = MAX_LESSONS_IN_PROMPT } = {}) {
  const repoItems = parseBulletLines(repoLessonsPath(workspace));
  const localItems = profile ? parseBulletLines(runtimeLessonsPath(profile)) : [];
  const merged = [];
  const seen = new Set();
  for (const item of [...localItems.reverse(), ...repoItems.reverse()]) {
    const key = normalizeForMatch(item).slice(0, 120);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
    if (merged.length >= limit) break;
  }
  return merged;
}

/** 按技术栈 + 需求关键词 + 多项目复现权重，从跨项目全局库召回高相关反哺经验 */
function loadCrossProjectLessons(
  profile,
  workspace,
  demand = null,
  { limit = MAX_CROSS_LESSONS_IN_PROMPT, existingProjectLessons = [] } = {}
) {
  const store = loadGlobalLessonsStore();
  if (!store.lessons.length) return [];

  const wsTags = new Set(detectWorkspaceTags(workspace));
  const demandText = demand
    ? [
        demand.title || '',
        demand.content || '',
        demand.ai_approval_note || '',
        ...(Array.isArray(demand.ai_proposed_changes)
          ? demand.ai_proposed_changes.map((c) => `${c.file || c.target || ''} ${c.summary || ''}`)
          : [])
      ].join(' ')
    : '';
  const demandTokens = tokenize(demandText);

  const scored = [];
  for (const item of store.lessons) {
    // 已在本项目经验里的条目不重复注入
    if (existingProjectLessons.some((line) => isNearDuplicate(line, item.text))) continue;

    const profiles = Array.isArray(item.source_profiles) ? item.source_profiles : item.source_profile ? [item.source_profile] : [];
    const fromOtherProject = !profile || profiles.some((p) => p !== profile);
    const multiProject = (item.source_projects || []).length >= 2 || profiles.length >= 2;

    // 只反哺来自其他项目或多项目共同验证过的经验
    if (profile && !fromOtherProject && !multiProject) continue;

    const itemTags = Array.isArray(item.tags) ? item.tags : ['general'];
    let tagScore = 0;
    let specificTagMatched = false;
    let hasSpecificTag = false;
    for (const t of itemTags) {
      if (t === 'general') {
        tagScore += 1.5;
      } else {
        hasSpecificTag = true;
        if (wsTags.has(t)) {
          tagScore += 4;
          specificTagMatched = true;
        }
      }
    }

    let kwScore = 0;
    if (demandTokens.size > 0) {
      const lessonTokens = tokenize(item.text);
      let hits = 0;
      for (const tok of lessonTokens) {
        if (demandTokens.has(tok)) hits += 1;
      }
      kwScore = Math.min(hits, 6) * 2.5;
    }

    // 若目标项目已识别出明确技术栈，而该跨项目经验属于完全不相关的其他技术栈且无关键词命中，则过滤掉避免噪音
    if (wsTags.size > 0 && hasSpecificTag && !specificTagMatched && !itemTags.includes('general') && kwScore === 0) {
      continue;
    }

    const evolutionScore = Math.min(Number(item.occurrences) || 1, 6) * 0.8 + (multiProject ? 2.5 : 0);
    const totalScore = tagScore + kwScore + evolutionScore;
    if (totalScore < 1.5) continue;

    scored.push({ item, score: totalScore });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ item }) => {
    const src = (item.source_projects || []).filter(Boolean).slice(0, 2).join('/') || '历史项目';
    const tags = (item.tags || []).slice(0, 3).join(',');
    const mult = (item.occurrences || 1) > 1 ? ` ×${item.occurrences}` : '';
    return `[来自 ${src}${mult}${tags ? ` · ${tags}` : ''}] ${item.text}`;
  });
}

/**
 * 追加/强化一条脱敏经验记录：
 * - 写入 ~/.wepivot/runtime/<profile>/lessons.{json,md}
 * - 若传入 workspace 且 persistToRepo !== false，自动同步沉淀至 <workspace>/.wepivot/lessons.md
 * - 若符合通用泛化条件或 scope='global'，自动脱敏晋升至跨项目全局经验库反哺其他项目
 */
function recordProjectLesson(
  profile,
  {
    category = 'lesson',
    demandId = null,
    text = '',
    scope = '',
    tags = [],
    workspace = '',
    projectLabel = '',
    persistToRepo = true,
    promoteToGlobal = true
  } = {}
) {
  if (!profile) return false;
  const clean = redactSecrets(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 260);
  if (clean.length < 8) return false;

  const wsTags = workspace ? detectWorkspaceTags(workspace) : [];
  const effectiveTags = inferTagsFromText(clean, tags, wsTags);
  const store = loadStructuredProjectStore(profile);
  const now = new Date().toISOString();

  let changed = false;
  let targetEntry = store.lessons.find((item) => isNearDuplicate(item.text, clean));
  if (targetEntry) {
    targetEntry.occurrences = (Number(targetEntry.occurrences) || 1) + 1;
    targetEntry.verified_count = (Number(targetEntry.verified_count) || 1) + 1;
    targetEntry.tags = Array.from(new Set([...(targetEntry.tags || []), ...effectiveTags])).slice(0, 6);
    targetEntry.updated_at = now;
    if (scope === 'global') targetEntry.scope = 'global';
    saveStructuredProjectStore(profile, store);
  } else {
    targetEntry = {
      id: `lsn_${crypto.randomBytes(4).toString('hex')}`,
      text: clean,
      category,
      scope: scope === 'global' ? 'global' : 'project',
      tags: effectiveTags,
      demand_id: demandId || null,
      occurrences: 1,
      verified_count: 1,
      created_at: now,
      updated_at: now
    };
    store.lessons.push(targetEntry);
    saveStructuredProjectStore(profile, store);
    changed = true;
  }

  if (workspace && persistToRepo !== false) {
    try {
      persistLessonToRepo(workspace, targetEntry);
    } catch (_err) {
      /* 仓库写入失败不影响主流程 */
    }
  }

  if (promoteToGlobal !== false && shouldPromoteToGlobal({ text: clean, category, scope, tags: effectiveTags })) {
    try {
      promoteLessonToGlobal({
        text: clean,
        category,
        tags: effectiveTags,
        sourceProfile: profile,
        sourceProject: projectLabel || profile,
        workspaceTags: wsTags
      });
    } catch (_err) {
      /* 全局经验晋升失败不影响主流程 */
    }
  }

  return changed;
}

/**
 * 实施完成后自动触发自学习与跨项目进化：
 * 1. 吸收 Agent 提炼的结构化 lessons_learned（写入项目仓库 .wepivot/lessons.md + 本地库 + 跨项目全局库）
 * 2. 若经历了验证自愈修复（repairRound > 0），自动沉淀“报错原因 → 自愈成功”的确定性经验
 */
function captureImplementationEvolution({
  cfg,
  demand,
  workDir = '',
  baseWorkspace = '',
  lessonsLearned = [],
  repairedCommands = [],
  persistToRepo = true
} = {}) {
  const profile = cfg && cfg.name;
  if (!profile) return { projectSaved: 0, repoSynced: 0, globalPromoted: 0 };

  const projectLabel = (cfg && (cfg.label || cfg.name)) || profile;
  const wsTags = detectWorkspaceTags(workDir || baseWorkspace);
  let projectSaved = 0;
  let repoSynced = 0;
  let globalPromoted = 0;

  const queue = [];
  for (const item of Array.isArray(lessonsLearned) ? lessonsLearned : []) {
    if (!item) continue;
    if (typeof item === 'string') {
      queue.push({ text: item, scope: '', category: 'implementation', tags: [] });
    } else if (typeof item === 'object' && item.text) {
      queue.push({
        text: String(item.text),
        scope: item.scope === 'global' || item.scope === 'project' ? item.scope : '',
        category: String(item.category || 'implementation'),
        tags: Array.isArray(item.tags) ? item.tags : []
      });
    }
  }

  // 若发生验证失败后自愈成功，自动补一条确定性验证修复经验，保证自愈过程必然产生进化沉淀
  for (const rep of Array.isArray(repairedCommands) ? repairedCommands : []) {
    if (!rep || !rep.command) continue;
    const errHint = String(rep.errorLine || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const text = `验证命令 \`${rep.command}\` 曾触发失败${errHint ? `（${errHint}）` : ''}，经自愈修复通过；后续改动同类模块前需先核对该检查项`;
    queue.push({ text, scope: '', category: 'verify_repair', tags: ['testing'] });
  }

  for (const rawItem of queue.slice(0, 6)) {
    const clean = redactSecrets(String(rawItem.text || '').replace(/\s+/g, ' ').trim()).slice(0, 260);
    if (clean.length < 10) continue;
    const tags = inferTagsFromText(clean, rawItem.tags, wsTags);
    const saved = recordProjectLesson(profile, {
      category: rawItem.category || 'implementation',
      demandId: demand && demand.id,
      text: clean,
      scope: rawItem.scope,
      tags,
      workspace: workDir || baseWorkspace,
      projectLabel,
      persistToRepo,
      promoteToGlobal: false // 下面单独统计 globalPromoted
    });
    if (saved) projectSaved += 1;

    // 若 worktree 目录与主工作目录不同，同步回写一份到主工作区 .wepivot/lessons.md，避免分支未合并前丢经验
    if (persistToRepo && baseWorkspace && workDir && path.resolve(baseWorkspace) !== path.resolve(workDir)) {
      try {
        if (persistLessonToRepo(baseWorkspace, { text: clean, category: rawItem.category, demand_id: demand && demand.id, tags })) {
          repoSynced += 1;
        }
      } catch (_err) {
        /* ignore */
      }
    } else if (persistToRepo && (workDir || baseWorkspace)) {
      repoSynced += 1;
    }

    if (shouldPromoteToGlobal({ text: clean, category: rawItem.category, scope: rawItem.scope, tags })) {
      const res = promoteLessonToGlobal({
        text: clean,
        category: rawItem.category || 'implementation',
        tags,
        sourceProfile: profile,
        sourceProject: projectLabel,
        workspaceTags: wsTags
      });
      if (res.promoted) globalPromoted += 1;
    }
  }

  return { projectSaved, repoSynced, globalPromoted };
}

function formatProjectLessons(lessons) {
  if (!Array.isArray(lessons) || !lessons.length) return '';
  return [
    '<project_lessons>',
    '以下为本项目历史评审、实施与验证中沉淀的关键经验，分析与实施时务必遵循并避免重犯：',
    ...lessons.map((l) => `- ${l}`),
    '</project_lessons>'
  ].join('\n');
}

function formatCrossProjectLessons(lessons) {
  if (!Array.isArray(lessons) || !lessons.length) return '';
  return [
    '<cross_project_lessons>',
    '以下为你在其他同类技术栈项目中自动沉淀并验证过的跨项目通用经验，可参考复用、避免重复踩坑：',
    ...lessons.map((l) => `- ${l}`),
    '</cross_project_lessons>'
  ].join('\n');
}

/** 一次性构建完整的双层经验注入块（本项目沉淀 + 跨项目反哺） */
function buildLessonsContextBlock(profile, workspace, demand = null, { projectLimit = MAX_LESSONS_IN_PROMPT, crossLimit = MAX_CROSS_LESSONS_IN_PROMPT } = {}) {
  const projectLessons = loadProjectLessons(profile, workspace, { limit: projectLimit });
  const crossLessons = loadCrossProjectLessons(profile, workspace, demand, {
    limit: crossLimit,
    existingProjectLessons: projectLessons
  });
  return [formatProjectLessons(projectLessons), formatCrossProjectLessons(crossLessons)]
    .filter(Boolean)
    .join('\n\n');
}

module.exports = {
  runtimeLessonsPath,
  runtimeLessonsJsonPath,
  repoLessonsPath,
  globalLessonsDir,
  globalLessonsJsonPath,
  globalLessonsMdPath,
  detectWorkspaceTags,
  inferTagsFromText,
  sanitizeForCrossProject,
  shouldPromoteToGlobal,
  loadProjectLessons,
  loadCrossProjectLessons,
  loadStructuredProjectStore,
  loadGlobalLessonsStore,
  recordProjectLesson,
  persistLessonToRepo,
  syncRepoLessons,
  promoteLessonToGlobal,
  captureImplementationEvolution,
  formatProjectLessons,
  formatCrossProjectLessons,
  buildLessonsContextBlock
};
