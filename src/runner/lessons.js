// 项目经验沉淀库（Project Lessons / Repo Memory）：
// 1. 读取仓库共享经验 <workspace>/.wepivot/lessons.md 与本地运行时经验 ~/.wepivot/runtime/<profile>/lessons.md
// 2. 在人工驳回（ai_approval_note）、验证门禁失败（VERIFY_FAILED）或策略违规（POLICY_VIOLATION）后自动沉淀简明教训
// 3. 在分析与实施 Prompt 中注入 Top N 经验条目（<project_lessons>），让 Agent 越用越准，避免重复踩坑
'use strict';

const fs = require('fs');
const path = require('path');
const { ensureDir } = require('../config/loader');
const { getRuntimePaths } = require('../daemon/scheduler');
const { redactSecrets } = require('../security/redactor');

const MAX_LESSONS_IN_PROMPT = 10;
const MAX_STORED_LESSONS = 40;

function runtimeLessonsPath(profile) {
  const paths = getRuntimePaths(profile);
  ensureDir(paths.dir);
  return path.join(paths.dir, 'lessons.md');
}

function repoLessonsPath(workspace) {
  if (!workspace) return '';
  return path.join(workspace, '.wepivot', 'lessons.md');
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

/** 读取并去重合并项目仓库与本地运行时经验（最新优先） */
function loadProjectLessons(profile, workspace, { limit = MAX_LESSONS_IN_PROMPT } = {}) {
  const repoItems = parseBulletLines(repoLessonsPath(workspace));
  const localItems = profile ? parseBulletLines(runtimeLessonsPath(profile)) : [];
  const merged = [];
  const seen = new Set();
  // 本地最新沉淀优先 + 仓库共享规则
  for (const item of [...localItems.reverse(), ...repoItems]) {
    const key = item.toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
    if (merged.length >= limit) break;
  }
  return merged;
}

/** 追加一条去重后的脱敏经验记录到 ~/.wepivot/runtime/<profile>/lessons.md */
function recordProjectLesson(profile, { category = 'lesson', demandId = null, text = '' } = {}) {
  if (!profile) return false;
  const clean = redactSecrets(String(text || '').replace(/\s+/g, ' ').trim()).slice(0, 260);
  if (clean.length < 8) return false;

  const file = runtimeLessonsPath(profile);
  const existing = parseBulletLines(file);
  const tag = `[${category}${demandId ? ` #${demandId}` : ''}]`;
  const entry = `${tag} ${clean}`;
  const normNew = clean.toLowerCase();
  if (existing.some((line) => line.toLowerCase().includes(normNew))) {
    return false;
  }

  const next = [...existing, entry].slice(-MAX_STORED_LESSONS);
  const content = [
    '# WePivot Project Lessons（自动沉淀，供后续分析与实施参考）',
    '',
    ...next.map((line) => `- ${line}`),
    ''
  ].join('\n');
  fs.writeFileSync(file, content, 'utf8');
  return true;
}

function formatProjectLessons(lessons) {
  if (!Array.isArray(lessons) || !lessons.length) return '';
  return [
    '<project_lessons>',
    '以下为本项目历史评审与验证中沉淀的关键教训，分析与实施时务必避免重犯：',
    ...lessons.map((l) => `- ${l}`),
    '</project_lessons>'
  ].join('\n');
}

module.exports = {
  runtimeLessonsPath,
  repoLessonsPath,
  loadProjectLessons,
  recordProjectLesson,
  formatProjectLessons
};
