#!/usr/bin/env bash
# 仅向公开日志输出预先定义的阶段，失败日志以认证密文传递。
set -euo pipefail
umask 077
stage=$1
shift
nixcache artifact check-key
log=$(mktemp "$RUNNER_TEMP/build-log.XXXXXX")
trap 'rm -f "$log"' EXIT
status=0
env -u NIXCACHE_ARTIFACT_KEY -u GITHUB_STEP_SUMMARY "$@" >"$log" 2>&1 || status=$?
if (( status )); then
  printf '::error::%s 阶段失败，请查看加密诊断。\n' "$stage"
  nixcache artifact seal diagnostic "$log" "$RUNNER_TEMP/build-diagnostic.enc"
fi
exit "$status"
