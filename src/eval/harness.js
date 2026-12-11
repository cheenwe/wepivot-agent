// Golden Eval 离线评测引擎（wepivot eval）：
// 支持基于历史需求/基准用例集对不同模型、Prompt 与契约门禁做量化回归评测，
// 输出一次通过率、契约合法率、格式自愈恢复率、平均耗时与单任务 Token 成本记分卡。
'use strict';

const fs = require('fs');
const path = require('path');
const { executeAgentCli } = require('../runner/executor');
const { validateAnalysisOutput, validateImplementationOutput } = require('../runner/contract');
const { findSuggestedContext, formatSuggestedContext } = require('../runner/context_finder');
const { buildPrompt } = require('../auto');
const { formatTokens, formatDurationMs } = require('../finops/tracker');

function loadEvalDataset(filePath) {
  const abs = path.resolve(filePath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const cases = Array.isArray(raw) ? raw : Array.isArray(raw.cases) ? raw.cases : [];
  if (!cases.length) throw new Error(`评测集为空：${abs}`);
  return cases;
}

function scoreSingleCase(item, output, { stage = 'analysis' } = {}) {
  const validation =
    stage === 'implementation' ? validateImplementationOutput(output) : validateAnalysisOutput(output);

  const expectedFiles = Array.isArray(item.expected_files) ? item.expected_files : [];
  let recallHit = null;
  if (expectedFiles.length && validation.ok && validation.data) {
    const predicted =
      stage === 'implementation'
        ? validation.data.files_changed || []
        : (validation.data.proposed_changes || []).map((c) => c.file || c.target);
    const hits = expectedFiles.filter((ef) =>
      predicted.some((pf) => String(pf).includes(ef) || String(ef).includes(pf))
    );
    recallHit = hits.length / expectedFiles.length;
  }

  return {
    contract_valid: validation.ok,
    issues_count: (validation.issues || []).length,
    error_summary: validation.errorSummary || '',
    file_recall: recallHit,
    markdown_len: (validation.markdown || '').length,
    passed: validation.ok && (stage === 'implementation' || (validation.markdown || '').length >= 200)
  };
}

/**
 * 运行离线 Golden Eval 评测（支持多模型对比，支持 dryRun/mock 输出回放）
 */
async function runEvalSuite(cfg, { datasetPath, models = [], stage = 'analysis', log = () => {} } = {}) {
  const cases = loadEvalDataset(datasetPath);
  const targetModels = models.length
    ? models
    : [(cfg.auto_analysis && cfg.auto_analysis.model) || 'default'];
  const workspace = cfg.workspace || process.cwd();
  const cmd =
    stage === 'implementation'
      ? cfg.auto_implementation && cfg.auto_implementation.command
      : cfg.auto_analysis && cfg.auto_analysis.command;

  const modelReports = [];

  for (const model of targetModels) {
    const results = [];
    for (const item of cases) {
      const demand = {
        id: item.id || 0,
        code: item.code || `EVAL-${item.id || 0}`,
        title: item.title || '',
        content: item.content || '',
        ai_approval_note: item.ai_approval_note || ''
      };

      const ctx = await findSuggestedContext(workspace, demand, { timeoutMs: 3000 });
      const started = Date.now();
      let cliOut;

      // 若测试用例自带 mock_output（用于无网络/无付费 API 的离线确定性回归），直接评测；否则执行真实 Agent CLI
      if (item.mock_output !== undefined) {
        const text =
          typeof item.mock_output === 'object' && item.mock_output !== null
            ? item.mock_output[model] || item.mock_output.default || ''
            : String(item.mock_output);
        cliOut = {
          code: 0,
          timedOut: false,
          output: text,
          durationMs: Date.now() - started + 5,
          usage: {
            input_tokens: Math.ceil(formatSuggestedContext(ctx).length / 3.5) + 120,
            output_tokens: Math.ceil(text.length / 3.5),
            total_tokens: Math.ceil((formatSuggestedContext(ctx).length + text.length) / 3.5) + 120
          }
        };
      } else {
        if (!cmd) throw new Error(`未配置 ${stage} 阶段的 Agent CLI 命令，无法运行真实模型评测`);
        const promptText = buildPrompt(cfg, demand, '', [], ctx);
        cliOut = await executeAgentCli(cfg, {
          command: cmd,
          promptText,
          demandId: `eval-${demand.id}`,
          workspace,
          timeoutMinutes: 5,
          logPrefix: `eval-${model.replace(/[^a-zA-Z0-9._-]+/g, '_')}`,
          overrideModel: model === 'default' ? '' : model,
          stage
        });
      }

      const scored = scoreSingleCase(item, cliOut.output, { stage });
      const totalTokens = (cliOut.usage && cliOut.usage.total_tokens) || 0;
      results.push({
        id: demand.id,
        title: demand.title,
        exit_code: cliOut.code,
        timed_out: cliOut.timedOut,
        duration_ms: cliOut.durationMs || 0,
        total_tokens: totalTokens,
        context_files_recalled: ctx.files.length,
        ...scored
      });
      log(
        `[eval:${model}] #${demand.id} ${scored.passed ? 'PASS' : 'FAIL'} · ${formatDurationMs(
          cliOut.durationMs
        )} · ${formatTokens(totalTokens)} tok`
      );
    }

    const total = results.length;
    const passedCount = results.filter((r) => r.passed).length;
    const validCount = results.filter((r) => r.contract_valid).length;
    const totalTok = results.reduce((s, r) => s + (r.total_tokens || 0), 0);
    const totalDur = results.reduce((s, r) => s + (r.duration_ms || 0), 0);
    const recalls = results.filter((r) => r.file_recall !== null).map((r) => r.file_recall);
    const avgRecall = recalls.length ? Math.round((recalls.reduce((a, b) => a + b, 0) / recalls.length) * 1000) / 10 : null;

    modelReports.push({
      model,
      total_cases: total,
      passed_cases: passedCount,
      first_pass_rate: total ? Math.round((passedCount / total) * 1000) / 10 : 0,
      contract_valid_rate: total ? Math.round((validCount / total) * 1000) / 10 : 0,
      avg_file_recall_pct: avgRecall,
      avg_tokens_per_task: total ? Math.round(totalTok / total) : 0,
      avg_duration_ms: total ? Math.round(totalDur / total) : 0,
      cases: results
    });
  }

  return {
    evaluated_at: new Date().toISOString(),
    stage,
    dataset: path.resolve(datasetPath),
    total_cases: cases.length,
    models: modelReports
  };
}

module.exports = {
  loadEvalDataset,
  scoreSingleCase,
  runEvalSuite
};
