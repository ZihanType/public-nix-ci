#!/usr/bin/env bash
# 一次性切换程序只在固定提交的临时副本内借用内部接口，不进入正式 CLI 或发行包。
set -euo pipefail
umask 077
[[ $# == 1 || ( $# == 2 && $2 == --test-ghcr ) ]]
export CARGO_INCREMENTAL=0
here="$(cd "$(dirname "$0")" && pwd -P)"
source_tree="$1"
# 与工作流的候选 CLI 同一提交。清单版本改变后必须重新审查并补验。
revision=863b2a54be718463b17ce33ffba81374d0950936
destination="${RUNNER_TEMP:?}/cutover"
mkdir -p "$destination"
[[ "${NIXCACHE_TOOL_SHA:?}" == "$revision" ]]
[[ "$(git -C "$source_tree" rev-parse "$revision^{commit}")" == "$revision" ]]
work="$(mktemp -d "$destination/import.XXXXXXXX")"
git -C "$source_tree" archive "$NIXCACHE_TOOL_SHA" | tar -xf - -C "$work"
cd "$work"
src=crates/nixcache/src
mkdir -p "$src/bin" "$src/rebuild/cutover"
printf '\npub mod cutover;\n' >> "$src/rebuild.rs"
cp "$here/main.rs" "$src/bin/nixcache-cutover.rs"
cp "$here/cutover.rs" "$src/rebuild/"
cp "$here/cutover/"*.rs "$src/rebuild/cutover/"
# 仅在临时副本开放固定标记的生成函数，避免重新实现其序列化，或沿用日常缺失兼容。
manifest=crates/nixcache-ghcr/src/client/manifest.rs
sed 's/^    fn marker(kind:/    pub fn marker(kind:/' "$manifest" > "$manifest.tmp"
mv "$manifest.tmp" "$manifest"
options=()
case "${2:-}" in
  '') export CARGO_PROFILE_DEV_DEBUG=0 ;;
  --test-ghcr) options+=(--offline --features test-ghcr) ;;
  *) exit 2 ;;
esac
cargo build --locked -p nixcache --bin nixcache-cutover "${options[@]}" \
  --message-format=json-render-diagnostics > artifacts.jsonl
binary="$(python3 -c '
import json, sys
path, = (m["executable"] for m in map(json.loads, sys.stdin)
         if m.get("executable") and m["target"]["name"] == "nixcache-cutover")
print(path)
' < artifacts.jsonl)"
[[ ! -e "$destination/nixcache-cutover" ]]
install -m 700 "$binary" "$destination/nixcache-cutover"
