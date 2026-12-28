#!/usr/bin/env bash
# 只将演练程序加到固定源码的干净副本。正式 CLI 保持原始源码，不启用回环功能。
set -euo pipefail
umask 077
[[ $# == 3 || ( $# == 4 && $4 == --test-ghcr ) ]]
bin=$1 source_dir=$2 dest=$3
here=$(cd "$(dirname "$0")" && pwd -P)
case "$bin" in
  seed-v13) revision=894c7102a7aec74d24dea30ba15de422b06aa1c9 ;; # v13.0.4
  rehearse) revision=863b2a54be718463b17ce33ffba81374d0950936 ;;
  *) exit 1 ;;
esac
[[ $(git -C "$source_dir" rev-parse "$revision^{commit}") == "$revision" ]]
mkdir -p "$dest"
dest=$(cd "$dest" && pwd -P)
src=$(mktemp -d "$dest/src.XXXXXXXX")
git -C "$source_dir" archive "$revision" | tar -x -C "$src"
cd "$src"
build=(cargo build --locked -p nixcache --message-format=json-render-diagnostics)
export CARGO_INCREMENTAL=0
if [[ $# == 4 ]]; then
  build+=(--features test-ghcr --offline)
else
  # 一次性 Runner 不保留调试信息。
  export CARGO_PROFILE_DEV_DEBUG=0
fi
compile() {
  local name=$1
  "${build[@]}" --bin "$name" > "$name.jsonl"
  local executable
  executable=$(jq -sr --arg name "$name" '
    [.[] | select(.target.name==$name and .executable!=null).executable] |
    if length==1 then .[0] else error("未找到唯一编译产物") end' "$name.jsonl")
  [[ ! -e "$dest/$name" ]]
  install -m 700 "$executable" "$dest/$name"
}
if [[ $bin == rehearse ]]; then compile nixcache; fi
mkdir -p crates/nixcache/src/bin/drill
cp "$here/shared.rs" crates/nixcache/src/bin/drill/
cp "$here/$bin.rs" crates/nixcache/src/bin/
compile "$bin"
