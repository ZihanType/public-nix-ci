#!/usr/bin/env bash
# 全量闭包读取限定为 Runner 内代理，不能把线上 Worker 当作批量下载源。
set -euo pipefail
[[ "${NIXCACHE_PROXY_URL-}" == http://127.0.0.1:37515 ]] || { echo '完整验证必须使用回环代理。' >&2; exit 1; }
: "${NIXCACHE_CLOSURE_FILE:?需要原始闭包元数据}"
: "${NIXCACHE_VERIFIED_STORE:?需要全新的验证缓存}"
: "${NIXCACHE_PUBLIC_KEY:?需要可信缓存公钥}"
[[ "$NIXCACHE_VERIFIED_STORE" == file://* ]] || { echo '验证结果必须写入文件缓存。' >&2; exit 1; }
roots=()
while IFS= read -r root; do
  [[ "$root" == /nix/store/* ]] || exit 1
  roots+=("$root")
done < <(jq -r '.roots[]' "$NIXCACHE_CLOSURE_FILE")
[[ ${#roots[@]} -gt 0 ]] || { echo '该平台没有根产物。' >&2; exit 1; }
nix copy --from "$NIXCACHE_PROXY_URL" --to "$NIXCACHE_VERIFIED_STORE" \
  --option narinfo-cache-negative-ttl 0 \
  --extra-trusted-public-keys "$NIXCACHE_PUBLIC_KEY" "${roots[@]}"
nix store verify --store "$NIXCACHE_VERIFIED_STORE" --recursive --sigs-needed 1 \
  --extra-trusted-public-keys "$NIXCACHE_PUBLIC_KEY" "${roots[@]}"
node "$(dirname "$0")/verify-closure.mjs"
