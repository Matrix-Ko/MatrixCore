#!/usr/bin/env bash
# MatrixCore 启动脚本：环境变量由 ~/.config/matrixcore/env 提供（KEY=value 每行一个，权限 600）。
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE="${MATRIXCORE_ENV_FILE:-$HOME/.config/matrixcore/env}"
if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi
exec node packages/kernel/src/main.ts "$@"
