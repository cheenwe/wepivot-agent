// 附件沙箱内暂存与非视觉模型图片预解析（Vision Bridge）：
// 1. 将下载到 ~/.wepivot/runtime/ 下的截图与附件暂存进 <workspace>/.wepivot/tmp-assets/<demandId>/ 并写入 .git/info/exclude，
//    确保沙箱隔离 CLI 也能直接读取且绝不误提交进 Git
// 2. 若当前 CLI 为纯文本模型（如 DeepSeek dsh），自动尝试调用本机可用视觉 CLI（agy / cursor-agent / claude）
//    将截图转写为结构化文字描述；无可用视觉 CLI 时明确标注纯文本降级提示，避免模型盲猜
'use strict';

const fs = require('fs');
const path = require('path');
const { executeAgentCli } = require('./executor');
const { detectInstalledClis, resolveCliPresetCommand } = require('./model_router');
const { ensureGitExclude } = require('./prompt_builder');

const TEXT_ONLY_PATTERN = /(?:^|\/|\s)(?:dsh|deepseek)(?:[\s-]|$)/i;
const VISION_FALLBACK_ORDER = ['agy', 'cursor-agent', 'claude'];
const TMP_ASSETS_REL_ROOT = '.wepivot/tmp-assets';

function isVisionCapableCli(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return false;
  if (TEXT_ONLY_PATTERN.test(cmd)) return false;
  return /\b(?:agy|antigravity|cursor-agent|cursor|claude|codex|gemini)\b/i.test(cmd);
}

function stageAssetsInWorkspace(assets, workspaceDir, demandId) {
  if (!Array.isArray(assets) || !assets.length || !workspaceDir || !fs.existsSync(workspaceDir)) {
    return Array.isArray(assets) ? assets : [];
  }
  const relDir = path.join(TMP_ASSETS_REL_ROOT, String(demandId || 'common'));
  const targetDir = path.join(workspaceDir, relDir);
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    ensureGitExclude(workspaceDir, [`${TMP_ASSETS_REL_ROOT}/`, '.wepivot/result.json']);
  } catch (_err) {
    return assets;
  }

  return assets.map((item) => {
    if (!item || !item.file || !fs.existsSync(item.file)) return item;
    const baseName = path.basename(item.name || item.file);
    const dst = path.join(targetDir, baseName);
    try {
      fs.copyFileSync(item.file, dst);
      return {
        ...item,
        workspaceFile: dst,
        workspaceRelPath: path.posix.join(TMP_ASSETS_REL_ROOT, String(demandId || 'common'), baseName)
      };
    } catch (_err) {
      return item;
    }
  });
}

function cleanupStagedAssets(workspaceDir, demandId) {
  if (!workspaceDir) return false;
  const targetDir = path.join(workspaceDir, TMP_ASSETS_REL_ROOT, String(demandId || 'common'));
  try {
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    const parent = path.join(workspaceDir, TMP_ASSETS_REL_ROOT);
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
      fs.rmSync(parent, { recursive: true, force: true });
    }
    return true;
  } catch (_err) {
    return false;
  }
}

function resolveVisionCommand(cfg) {
  if (cfg && cfg.vision_command && String(cfg.vision_command).trim()) {
    return String(cfg.vision_command).trim();
  }
  const installed = detectInstalledClis();
  for (const key of VISION_FALLBACK_ORDER) {
    if (installed.includes(key)) {
      const cmd = resolveCliPresetCommand(key, { readOnly: true, localCfg: cfg });
      if (cmd) return cmd;
    }
  }
  return '';
}

async function describeImagesWithVisionCli(cfg, images, { workspaceDir, demandId, log = () => {} } = {}) {
  const visionCmd = resolveVisionCommand(cfg);
  if (!visionCmd) return false;

  const listLines = images.map(
    (img, idx) => `${idx + 1}. ${img.workspaceRelPath || img.file}`
  );
  const promptText = [
    '你是 UI/需求截图解析助手。请逐张打开以下本地图片，并用简洁、客观的中文描述每张图的关键信息（页面名称、表单字段、按钮、报错文字、红框标注或布局问题）。',
    '严禁修改任何文件，不要输出客套话。按编号输出：',
    ...listLines
  ].join('\n');

  try {
    const res = await executeAgentCli(cfg, {
      command: visionCmd,
      promptText,
      demandId,
      workspace: workspaceDir || process.cwd(),
      timeoutMinutes: 1,
      logPrefix: 'vision-caption'
    });
    const out = String((res && res.output) || '').trim();
    if (res && res.code === 0 && !res.timedOut && out.length >= 15) {
      // 尽量按编号拆回每张图，拆不出则挂在第一张并标为汇总
      const summary = out.slice(0, 3000);
      if (images.length === 1) {
        images[0].visionDescription = summary;
      } else {
        images[0].visionDescription = `[全部 ${images.length} 张截图视觉解析汇总]\n${summary}`;
        for (let i = 1; i < images.length; i += 1) {
          images[i].visionDescription = '（已包含在上方视觉解析汇总中）';
        }
      }
      log(`#${demandId} 已通过视觉 CLI 预解析 ${images.length} 张截图`);
      return true;
    }
  } catch (err) {
    log(`#${demandId} 视觉预解析跳过：${err.message}`);
  }
  return false;
}

async function prepareAssetsForCli(cfg, assets, { command = '', workspaceDir = '', demandId = '', log = () => {} } = {}) {
  if (!Array.isArray(assets) || !assets.length) return [];
  const staged = stageAssetsInWorkspace(assets, workspaceDir, demandId);
  const images = staged.filter((a) => a && a.isImage);
  if (!images.length || isVisionCapableCli(command)) {
    return staged;
  }

  let captioned = false;
  if (process.env.WEPIVOT_SKIP_VISION !== '1') {
    captioned = await describeImagesWithVisionCli(cfg, images, { workspaceDir, demandId, log });
  }
  if (!captioned) {
    for (const img of images) {
      if (!img.visionDescription) {
        img.visionDescription = '（当前 CLI 为纯文本模型，无法直接读取图片，请结合需求文字与代码谨慎分析并在风险中注明）';
      }
    }
  }
  return staged;
}

module.exports = {
  TMP_ASSETS_REL_ROOT,
  isVisionCapableCli,
  stageAssetsInWorkspace,
  cleanupStagedAssets,
  prepareAssetsForCli
};
