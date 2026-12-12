// 命令行子命令：wepivot eval（离线 Golden Eval 回归评测）与 wepivot lessons（项目经验库查看/录入）
'use strict';

const { runEvalSuite } = require('../eval/harness');
const {
  loadProjectLessons,
  loadCrossProjectLessons,
  loadGlobalLessonsStore,
  recordProjectLesson,
  syncRepoLessons,
  detectWorkspaceTags,
  runtimeLessonsPath,
  repoLessonsPath,
  globalLessonsMdPath
} = require('../runner/lessons');
const { formatTokens, formatDurationMs } = require('../finops/tracker');

async function cmdEval(flags, loadCfg) {
  const cfg = loadCfg(flags);
  const datasetPath = flags.dataset || flags.file;
  if (!datasetPath) {
    throw new Error('缺少评测集路径（--dataset <eval-cases.json>）');
  }
  const models = flags.models
    ? String(flags.models)
        .split(',')
        .map((m) => m.trim())
        .filter(Boolean)
    : flags.model
      ? [String(flags.model).trim()]
      : [];
  const stage = flags.stage === 'implementation' ? 'implementation' : 'analysis';

  const report = await runEvalSuite(cfg, {
    datasetPath: String(datasetPath),
    models,
    stage,
    log: flags.json ? () => {} : (m) => console.log(m)
  });

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\nWePivot Golden Eval 记分卡（stage=${report.stage}，用例=${report.total_cases}）`);
  console.log(
    `${'模型'.padEnd(24)} ${'通过率'.padEnd(9)} ${'契约合法'.padEnd(9)} ${'文件召回'.padEnd(9)} ${'均次 Token'.padEnd(11)} 均耗`
  );
  for (const m of report.models) {
    console.log(
      `${String(m.model).padEnd(24)} ${`${m.first_pass_rate}%`.padEnd(9)} ${`${m.contract_valid_rate}%`.padEnd(9)} ${`${
        m.avg_file_recall_pct !== null ? `${m.avg_file_recall_pct}%` : '-'
      }`.padEnd(9)} ${formatTokens(m.avg_tokens_per_task).padEnd(11)} ${formatDurationMs(m.avg_duration_ms)}`
    );
  }
}

function cmdLessons(positional, flags, loadCfg) {
  const cfg = loadCfg(flags);
  const action = flags.global ? 'global' : positional[1] || 'list';

  if (action === 'global') {
    const store = loadGlobalLessonsStore();
    const list = store.lessons || [];
    if (flags.json) {
      console.log(JSON.stringify({ file: globalLessonsMdPath(), count: list.length, lessons: list }, null, 2));
      return;
    }
    if (!list.length) {
      console.log(`跨项目全局经验库暂无记录（${globalLessonsMdPath()}）`);
      return;
    }
    console.log(`跨项目全局经验库（共 ${list.length} 条 · ${globalLessonsMdPath()}）：`);
    for (const item of list) {
      const src = (item.source_projects || []).join('/') || item.source_profile || 'global';
      const tags = (item.tags || []).join(', ');
      console.log(
        `  - [${item.category}${item.occurrences > 1 ? ` ×${item.occurrences}` : ''} · ${src}] ${item.text}${
          tags ? ` (${tags})` : ''
        }`
      );
    }
    return;
  }

  if (action === 'sync') {
    if (!cfg.workspace) throw new Error('当前连接未配置 workspace，无法同步到项目仓库 .wepivot/lessons.md');
    const added = syncRepoLessons(cfg.name, cfg.workspace);
    console.log(`已同步 ${added} 条项目经验至 ${repoLessonsPath(cfg.workspace)}`);
    return;
  }

  if (action === 'add') {
    const text = flags.text || positional.slice(2).join(' ');
    if (!text) throw new Error('缺少经验内容（--text "..."）');
    const tags = flags.tags
      ? String(flags.tags)
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : [];
    const added = recordProjectLesson(cfg.name, {
      category: flags.category || 'manual',
      demandId: flags.id || null,
      text,
      scope: flags.global || flags.scope === 'global' ? 'global' : flags.scope === 'project' ? 'project' : '',
      tags,
      workspace: cfg.workspace || '',
      projectLabel: cfg.label || cfg.name,
      persistToRepo: true,
      promoteToGlobal: true
    });
    console.log(
      added
        ? `已沉淀经验至 ${runtimeLessonsPath(cfg.name)}${
            cfg.workspace ? ` 及 ${repoLessonsPath(cfg.workspace)}` : ''
          }`
        : '该经验已存在（已强化权重），未重复写入'
    );
    return;
  }

  const limit = Number(flags.limit) || 20;
  const projectList = loadProjectLessons(cfg.name, cfg.workspace, { limit });
  const crossList = loadCrossProjectLessons(cfg.name, cfg.workspace, null, {
    limit: 10,
    existingProjectLessons: projectList
  });
  const wsTags = detectWorkspaceTags(cfg.workspace);

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          profile: cfg.name,
          workspace_tags: wsTags,
          runtime_file: runtimeLessonsPath(cfg.name),
          repo_file: repoLessonsPath(cfg.workspace),
          global_file: globalLessonsMdPath(),
          project_lessons: projectList,
          cross_project_lessons: crossList
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    `连接「${cfg.name}」项目经验（共 ${projectList.length} 条${wsTags.length ? ` · 识别技术栈: ${wsTags.join(', ')}` : ''}）：`
  );
  if (!projectList.length) {
    console.log(`  （暂无项目经验，文件位置：${repoLessonsPath(cfg.workspace) || runtimeLessonsPath(cfg.name)}）`);
  } else {
    for (const item of projectList) console.log(`  - ${item}`);
  }
  if (crossList.length) {
    console.log(`\n可反哺本项目的跨项目经验（共 ${crossList.length} 条 · ${globalLessonsMdPath()}）：`);
    for (const item of crossList) console.log(`  - ${item}`);
  }
}

module.exports = { cmdEval, cmdLessons };
