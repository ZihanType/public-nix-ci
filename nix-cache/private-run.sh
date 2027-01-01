#!/usr/bin/env bash
# 仅向公开日志输出预先定义的阶段，原始事件和失败诊断分别加密交付。
set -euo pipefail
umask 077
stage=$1
context=(--repo "${2:?需要缓存目标}" --run-repository "${GITHUB_REPOSITORY:?}"
  --run-id "${GITHUB_RUN_ID:?}" --run-attempt "${GITHUB_RUN_ATTEMPT:?}")
if [[ -n "$3" ]]; then context+=(--system "$3"); fi
shift 3
# 密钥仅通过专用描述符交付，构建和压缩进程不继承它们。
export -n ARTIFACT_KEY LOCK_KEY
artifact() {
  nixcache artifact "$@" --artifact-key-file /dev/fd/7 7<<<"${ARTIFACT_KEY:?缺少附件密钥}"
}
artifact check-key
work=$(mktemp -d "$RUNNER_TEMP/build-log.XXXXXX")
trap 'rm -rf "$work"' EXIT
log="$work/command.log"
status=0
unset GITHUB_STEP_SUMMARY
if [[ "$stage" == inputs || "$stage" == restore ]]; then
  "$@" 8<<<"${LOCK_KEY-}" >"$log" 2>&1 || status=$?
else
  "$@" >"$log" 2>&1 || status=$?
fi

if (( status )); then
  printf '::error::%s 阶段失败，请查看加密诊断。\n' "$stage"
  if ! artifact seal diagnostic "$log" "$work/diagnostic.enc" "${context[@]}" ||
     ! mv "$work/diagnostic.enc" "$RUNNER_TEMP/build-diagnostic.enc"; then
    echo '::warning::构建失败诊断缺失。'
  fi
fi
exit "$status"
