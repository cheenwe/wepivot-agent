// 附件沙箱内暂存与非视觉模型图片预解析（Vision Bridge）：
// 1. 将下载到 ~/.wepivot/runtime/ 下的截图与附件暂存进 <workspace>/.wepivot/tmp-assets/<demandId>/ 并写入 .git/info/exclude，
//    确保沙箱隔离 CLI 也能直接读取且绝不误提交进 Git
// 2. 若当前 CLI 为纯文本模型（如 DeepSeek dsh），自动尝试调用本机可用视觉 CLI（agy / cursor-agent / claude）
//    将截图转写为结构化文字描述；无可用视觉 CLI 时明确标注纯文本降级提示，避免模型盲猜
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { executeAgentCli, classifyFailure, setQuotaPause, getQuotaPause, extractErrorSnippet } = require('./executor');
const { detectInstalledClis, resolveCliPresetCommand } = require('./model_router');
const { ensureGitExclude } = require('./prompt_builder');
const { getRuntimePaths } = require('../daemon/scheduler');

const TEXT_ONLY_PATTERN = /(?:^|\/|\s)(?:dsh|deepseek)(?:[\s-]|$)/i;
const VISION_FALLBACK_ORDER = ['agy', 'cursor-agent', 'claude'];
const TMP_ASSETS_REL_ROOT = '.wepivot/tmp-assets';
const VISION_CACHE_MAX_ENTRIES = 200;

function hashFileSha256(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch (_err) {
    return '';
  }
}

function visionCachePath(cfg) {
  const profile = (cfg && cfg.name) || 'default';
  const dir = getRuntimePaths(profile).attachmentsDir;
  return path.join(dir, '.vision-cache.json');
}

function loadVisionCache(cfg) {
  try {
    const fp = visionCachePath(cfg);
    if (!fs.existsSync(fp)) return {};
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_err) {
    return {};
  }
}

function saveVisionCache(cfg, cache) {
  try {
    const fp = visionCachePath(cfg);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const entries = Object.entries(cache || {}).sort((a, b) => Number(b[1]?.ts || 0) - Number(a[1]?.ts || 0));
    const trimmed = Object.fromEntries(entries.slice(0, VISION_CACHE_MAX_ENTRIES));
    fs.writeFileSync(fp, JSON.stringify(trimmed, null, 2), 'utf8');
  } catch (_err) {
    /* 缓存写入失败不影响主流程 */
  }
}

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

function resolveVisionCommands(cfg) {
  const cmds = [];
  const seen = new Set();
  const push = (c) => {
    const val = String(c || '').trim();
    if (!val || seen.has(val)) return;
    if (getQuotaPause(val)) return;
    seen.add(val);
    cmds.push(val);
  };
  if (cfg && cfg.vision_command && String(cfg.vision_command).trim()) {
    push(cfg.vision_command);
  }
  const installed = detectInstalledClis();
  for (const key of VISION_FALLBACK_ORDER) {
    if (installed.includes(key)) {
      push(resolveCliPresetCommand(key, { readOnly: true, localCfg: cfg }));
    }
  }
  return cmds;
}

function resolveVisionCommand(cfg) {
  return resolveVisionCommands(cfg)[0] || '';
}

async function describeImagesWithVisionCli(
  cfg,
  images,
  { workspaceDir, demandId, log = () => {}, runVisionCli = null, availableCommands = null } = {}
) {
  // 1. 按图片 sha256 读取持久化缓存，避免重试时重复烧视觉 Token
  const cache = loadVisionCache(cfg);
  const hashes = images.map((img) => hashFileSha256(img.workspaceFile || img.file));
  const missIndices = [];
  for (let i = 0; i < images.length; i += 1) {
    const h = hashes[i];
    const hit = h && cache[h] && typeof cache[h].text === 'string' && cache[h].text.trim();
    if (hit) {
      images[i].visionDescription = hit;
    } else {
      missIndices.push(i);
    }
  }
  if (missIndices.length === 0) {
    log(`#${demandId} 命中视觉解析缓存（${images.length} 张截图，跳过重复调用）`);
    return true;
  }

  const visionCmds = Array.isArray(availableCommands) ? availableCommands : resolveVisionCommands(cfg);
  if (!visionCmds.length) return missIndices.length < images.length;

  const missingImages = missIndices.map((idx) => images[idx]);
  const listLines = missingImages.map(
    (img, idx) => `${idx + 1}. ${img.workspaceRelPath || img.file}`
  );
  const promptText = [
    '你是 UI/需求截图解析助手。请逐张打开以下本地图片，并用简洁、客观的中文描述每张图的关键信息（页面名称、表单字段、按钮、报错文字、红框标注或布局问题）。',
    '严禁修改任何文件，不要输出客套话。按编号输出：',
    ...listLines
  ].join('\n');

  const runner =
    typeof runVisionCli === 'function'
      ? runVisionCli
      : (cmd) =>
          executeAgentCli(cfg, {
            command: cmd,
            promptText,
            demandId,
            workspace: workspaceDir || process.cwd(),
            timeoutMinutes: 1,
            logPrefix: 'vision-caption'
          });

  for (const visionCmd of visionCmds) {
    try {
      const res = await runner(visionCmd, promptText, missingImages);
      const out = String((res && res.output) || '').trim();
      if (res && res.code === 0 && !res.timedOut && out.length >= 15) {
        const summary = out.slice(0, 3000);
        const now = Date.now();
        if (missingImages.length === 1) {
          const idx = missIndices[0];
          images[idx].visionDescription = summary;
          if (hashes[idx]) cache[hashes[idx]] = { text: summary, ts: now };
        } else {
          const firstIdx = missIndices[0];
          const groupText = `[全部 ${missingImages.length} 张截图视觉解析汇总]\n${summary}`;
          images[firstIdx].visionDescription = groupText;
          if (hashes[firstIdx]) cache[hashes[firstIdx]] = { text: groupText, ts: now };
          for (let k = 1; k < missIndices.length; k += 1) {
            const idx = missIndices[k];
            const refText = '（已包含在上方视觉解析汇总中）';
            images[idx].visionDescription = refText;
            if (hashes[idx]) cache[hashes[idx]] = { text: groupText, ts: now };
          }
        }
        saveVisionCache(cfg, cache);
        log(`#${demandId} 已通过视觉 CLI 预解析 ${missingImages.length} 张截图并写入缓存`);
        return true;
      }
      const cat = classifyFailure({
        timedOut: Boolean(res && res.timedOut),
        code: (res && res.code) || 1,
        output: out
      });
      if (cat === 'AUTH_ERROR' || cat === 'QUOTA_EXCEEDED') {
        setQuotaPause(visionCmd, extractErrorSnippet(out, 6, 300));
        log(`#${demandId} 视觉 CLI 不可用（${cat}），已暂停并尝试下一个备选视觉 CLI`);
        continue;
      }
    } catch (err) {
      log(`#${demandId} 视觉预解析跳过：${err.message}`);
    }
  }
  return missIndices.length < images.length;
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
  hashFileSha256,
  resolveVisionCommands,
  describeImagesWithVisionCli,
  isVisionCapableCli,
  stageAssetsInWorkspace,
  cleanupStagedAssets,
  prepareAssetsForCli
};
