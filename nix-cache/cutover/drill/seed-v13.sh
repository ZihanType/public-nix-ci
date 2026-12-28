#!/usr/bin/env bash
# 只在演练的迁移作业生成虚构的 v13 备份和旧清单。工作流仅传递认证密文。
set -euo pipefail
umask 077
work=$RUNNER_TEMP/cutover
[[ $# == 1 && $1 == "$work/backup.json" && ! -e "$1" && ! -e "$work/ownership.json" ]]
[[ $GITHUB_REPOSITORY == ZihanType/public-nix-ci && $GITHUB_REF == refs/heads/platform/11-verify ]]
[[ -n $GH_TOKEN && -n $NIX_SIGNING_KEY && -n $NIXCACHE_PUBLIC_KEY ]]
here=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$work"
tmp=$(mktemp -d "$work/seed.XXXXXXXX")
tmp=$(cd "$tmp" && pwd -P)
env -u GH_TOKEN -u GITHUB_TOKEN -u NIX_SIGNING_KEY -u NIXCACHE_ARTIFACT_KEY \
  bash "$here/build.sh" seed-v13 "$RUNNER_TEMP/nixcache-v13" "$tmp"
mkdir "$tmp/writer"
# v13 调用 nix store sign。令牌和临时私钥仅从已有环境继承，不放进命令行。
unset GITHUB_TOKEN NIXCACHE_ARTIFACT_KEY NIXCACHE_METADATA_CACHE_DIR NIXCACHE_UPLOAD_JOURNAL
export HOME="$tmp" TMPDIR="$tmp" NIX_USER_CONF_FILES=/dev/null NIXCACHE_OPERATIONS="$tmp/requests"
export NIX_REMOTE="local?root=$tmp/writer"
export NIX_CONFIG=$'experimental-features = nix-command flakes\nsubstituters =\nmin-free = 0'
cd "$tmp"
if ! "$tmp/seed-v13" "$1" 2>&1 | env -u GH_TOKEN -u NIX_SIGNING_KEY python3 "$here/diagnose.py" --progress; then
  unset NIX_SIGNING_KEY GH_TOKEN
  python3 "$here/diagnose.py" >&2
  mv diagnostic.json "$work/seed-diagnostic.json"
  exit 1
fi
echo '已种入 5 条已验签的旧路径，包含共享正文和两条旧隔离记录。'
