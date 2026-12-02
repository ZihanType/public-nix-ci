#!/usr/bin/env bash
# 上传成功与否以回执为准；上游工具可能在部分上传失败时仍返回 0。
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?}" "${NIXCACHE_SYSTEM:?}" "${NIXCACHE_OUTPUT_RECEIPT:?}" "${NIX_SIGNING_KEY:?}"
export NIXCACHE_SIGNING_KEY_FILE
NIXCACHE_SIGNING_KEY_FILE=$(mktemp "$RUNNER_TEMP/nixcache-signing-key.XXXXXX")
trap 'rm -f "$NIXCACHE_SIGNING_KEY_FILE"' EXIT
printf '%s\n' "$NIX_SIGNING_KEY" > "$NIXCACHE_SIGNING_KEY_FILE"
unset NIX_SIGNING_KEY

# 通过现有显式路径参数保留 store 内符号链接产物的身份，避免 out-link 解析丢失别名。
if [[ -n "${NIXCACHE_UPLOAD_JOURNAL_DIR:-}" ]]; then
  mkdir -p "$NIXCACHE_UPLOAD_JOURNAL_DIR"
fi

capture_paths=()
if [[ -n "${NIXCACHE_CAPTURE_PATHS_FILE:-}" ]]; then
  while IFS= read -r path; do
    case "$path" in
      /nix/store/*) capture_paths+=("$path") ;;
      *) echo '::error::捕获清单包含无效 store 路径。' >&2; exit 1 ;;
    esac
  done < "$NIXCACHE_CAPTURE_PATHS_FILE"
  if [[ "${#capture_paths[@]}" == 0 ]]; then
    echo '::error::捕获清单为空，停止上传。' >&2
    exit 1
  fi
fi

# 初次执行加两次恢复机会；退避 2、4 秒，避免无限重放上传。
for attempt in 1 2 3; do
  log="$RUNNER_TEMP/nixcache-capture-$NIXCACHE_SYSTEM-$attempt.log"
  # 新调用必须产生自己的回执，不能把上一次成功文件误当作本次成功。
  rm -f "$NIXCACHE_OUTPUT_RECEIPT"
  if [[ -n "${NIXCACHE_UPLOAD_JOURNAL_DIR:-}" ]]; then
    export NIXCACHE_UPLOAD_JOURNAL="$NIXCACHE_UPLOAD_JOURNAL_DIR/capture-$attempt.jsonl"
  fi
  status=0
  nixcache-builder session capture ${capture_paths[@]+"${capture_paths[@]}"} 2>&1 | tee "$log" || status=$?
  if [[ "$status" == 0 && -s "$NIXCACHE_OUTPUT_RECEIPT" ]] && jq -e '
    (.stats.built_paths | type) == "number"
    and (.stats.uploaded_blobs | type) == "number"
    and (.new_entries | type) == "object"
    and .stats.built_paths == .stats.uploaded_blobs
    and (.new_entries | length) == .stats.uploaded_blobs
  ' "$NIXCACHE_OUTPUT_RECEIPT" >/dev/null 2>&1; then
    echo 'GHCR 上传回执完整，继续执行内容与签名校验。'
    exit 0
  fi

  # 权限、签名及其他确定性错误不重试；完整回执仍须通过工作流后续的验签。
  if [[ "$attempt" == 3 ]] \
    || grep -Eiq 'Unauthorized|Forbidden|invalid signature|failed to sign|permission denied|(HTTP|status)[^0-9]*(401|403)' "$log" \
    || ! grep -Eiq 'Network connection failed|error sending request|connection reset|timed out|timeout|(HTTP|status)[^0-9]*(502|503|504|522|524)|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|522 Connection Timed Out|524 A Timeout Occurred' "$log"; then
    echo "::error::GHCR 上传未完成（第 $attempt/3 次），停止发布；回执保留用于诊断。" >&2
    exit 1
  fi
  delay=$((attempt * 2))
  echo "::warning::GHCR 上传遇到临时网络故障，$delay 秒后重试（第 $attempt/3 次）。" >&2
  sleep "$delay"
done
