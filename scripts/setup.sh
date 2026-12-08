#!/usr/bin/env bash
# 一键配置：从剪贴板导入连接 → 安装编辑器扩展 → 安装后台常驻 → 首次同步
# 用法：
#   ./scripts/setup.sh                     # 读取系统剪贴板里的平台凭证文本
#   ./scripts/setup.sh --skip-clipboard    # 已有连接，只装扩展与常驻
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v node >/dev/null 2>&1; then
  echo "缺少 Node.js（需要 >= 18）"; exit 1
fi

SKIP_CLIPBOARD=0
for arg in "$@"; do
  case "$arg" in
    --skip-clipboard) SKIP_CLIPBOARD=1 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "未知参数：$arg"; exit 1 ;;
  esac
done

echo "==> 1/4 导入连接"
if [ "$SKIP_CLIPBOARD" = "1" ]; then
  echo "已跳过（--skip-clipboard）"
elif ! node bin/wepivot.js profile import; then
  echo "导入失败：请先把平台的「服务地址 / Token / project_uuid」整段复制到剪贴板，"
  echo "或手动执行：node bin/wepivot.js profile add --name <连接名> --domain <域名> --token <Token> --project-uuid <项目uuid>"
  exit 1
fi

echo "==> 2/4 安装编辑器扩展"
./scripts/install-extension.sh

echo "==> 3/4 安装后台常驻"
if ! node bin/wepivot.js service install; then
  echo "（非 macOS 请自行用 systemd / 任务计划程序托管：node bin/wepivot.js daemon）"
fi

echo "==> 4/4 首次同步并查看状态"
node bin/wepivot.js sync || true
node bin/wepivot.js status --all || true

echo
echo "完成。重启编辑器后：命令面板执行「WePivot: 配置当前窗口连接」绑定当前项目窗口。"
