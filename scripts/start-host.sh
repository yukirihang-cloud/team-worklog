#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$(uname -m)" in
  x86_64) runtime=runtime/x64/node ;;
  aarch64|arm64) runtime=runtime/arm64/node ;;
  *) echo '此包支持 Linux x86_64 和 aarch64。' >&2; exit 1 ;;
esac
umask 077
case "${1:-}" in
  --check) exec "$runtime" check-host.cjs ;;
  --manage-leader) exec "$runtime" manage-leader.cjs ;;
esac
export WORKLOG_HOST="${WORKLOG_HOST:-127.0.0.1}"
exec "$runtime" dist-server/index.cjs
