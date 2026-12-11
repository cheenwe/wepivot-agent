// 命令行子命令：wepivot eval（离线 Golden Eval 回归评测）与 wepivot lessons（项目经验库查看/录入）
'use strict';

const { runEvalSuite } = require('../eval/harness');
const { loadProjectLessons, recordProjectLesson, runtimeLessonsPath } = require('../runner/lessons');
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
  const action = positional[1] || 'list';
  if (action === 'add') {
    const text = flags.text || positional.slice(2).join(' ');
    if (!text) throw new Error('缺少经验内容（--text "..."）');
    const added = recordProjectLesson(cfg.name, {
      category: flags.category || 'manual',
      demandId: flags.id || null,
      text
    });
    console.log(added ? `已沉淀经验至 ${runtimeLessonsPath(cfg.name)}` : '该经验已存在或内容过短，未重复写入');
    return;
  }

  const list = loadProjectLessons(cfg.name, cfg.workspace, { limit: Number(flags.limit) || 20 });
  if (flags.json) {
    console.log(JSON.stringify({ profile: cfg.name, file: runtimeLessonsPath(cfg.name), lessons: list }, null, 2));
    return;
  }
  if (!list.length) {
    console.log(`连接「${cfg.name}」暂无项目经验记录（${runtimeLessonsPath(cfg.name)}）`);
    return;
  }
  console.log(`连接「${cfg.name}」项目经验（共 ${list.length} 条）：`);
  for (const item of list) console.log(`  - ${item}`);
}

module.exports = { cmdEval, cmdLessons };
