#!/usr/bin/env bash
# 安装编辑器扩展（开发模式：符号链接，适用于 Trae / Cursor / WorkBuddy 等 VS Code 系）
set -euo pipefail

EXT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/extension"
NAME="cheenwe.wepivot-agent-0.6.0"
TARGETS=(
  "$HOME/.trae-cn/extensions"
  "$HOME/.cursor/extensions"
  "$HOME/.workbuddy/extensions"
)

for dir in "${TARGETS[@]}"; do
  mkdir -p "$dir"
  rm -rf "$dir/$NAME"
  ln -s "$EXT_DIR" "$dir/$NAME"
  echo "已安装 → $dir/$NAME"
done

echo
echo "重启编辑器后在扩展列表确认「wepivot-agent」已启用；"
echo "命令面板执行「WePivot: 配置当前窗口连接」绑定项目与 Token。"
