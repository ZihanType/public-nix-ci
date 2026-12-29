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
if [[ "$stage" == build ]]; then set -- "$@" --log-dir "$work"; fi
status=0
unset GITHUB_STEP_SUMMARY
if [[ "$stage" == inputs || "$stage" == restore ]]; then
  "$@" 8<<<"${LOCK_KEY-}" >"$log" 2>&1 || status=$?
else
  "$@" >"$log" 2>&1 || status=$?
fi

# 仅完整密文可移入上传目录。压缩、密封及文件操作的错误可能带有私有路径。
seal_log() {
  local name=$1 size
  # 密封时整个输入和密文同时驻留内存。单份压缩件最多 128 MiB，
  # 按三份缓冲估算把密封阶段的额外内存控制在约 384 MiB。
  local limit=$((128 * 1024 * 1024))
  gzip -1 -n -c "$work/$name" >"$work/$name.gz" || return 1
  size=$(wc -c <"$work/$name.gz") || return 1
  (( size > 0 && size <= limit )) || return 1
  artifact seal diagnostic "$work/$name.gz" "$work/$name.gz.enc" "${context[@]}" || return 1
  mv "$work/$name.gz.enc" "$output/$name.gz.enc"
}

if (( status )); then
  printf '::error::%s 阶段失败，请查看加密诊断。\n' "$stage"
  # 复用已落盘的事件流，避免失败时再复制整份编译输出。
  if [[ -f "$work/events.pending" ]]; then
    cat "$log" >>"$work/events.pending" && log="$work/events.pending"
  fi
  if ! artifact seal diagnostic "$log" "$work/diagnostic.enc" "${context[@]}" ||
     ! mv "$work/diagnostic.enc" "$RUNNER_TEMP/build-diagnostic.enc"; then
    echo '::warning::构建失败诊断缺失。'
  fi
elif [[ "$stage" == build ]]; then
  output="$RUNNER_TEMP/nixcache-build-log"
  if mkdir "$output" 2>/dev/null; then
    seal_log timing.json >/dev/null 2>&1 || echo '::warning::平台构建计时记录缺失。'
    seal_log events.log >/dev/null 2>&1 || echo '::warning::平台原始构建日志缺失或不完整。'
  else
    echo '::warning::无法保存平台构建日志。'
  fi
fi
exit "$status"
