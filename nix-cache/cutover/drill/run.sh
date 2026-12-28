#!/usr/bin/env bash
# 工作流不接受目标、输入文件、源码或演练材料参数。
set -euo pipefail
umask 077
[[ $# == 0 && $GITHUB_REF == refs/heads/platform/11-verify && $GITHUB_REPOSITORY == ZihanType/public-nix-ci ]]
[[ $GITHUB_ACTOR == ZihanType && $GITHUB_TRIGGERING_ACTOR == ZihanType && -n $GH_TOKEN ]]
[[ $GITHUB_RUN_ID =~ ^[1-9][0-9]*$ && $GITHUB_RUN_ATTEMPT == 1 ]]
[[ -z ${NIXCACHE_REPO+x} && -z ${NIXCACHE_ARTIFACT_KEY+x} && -z ${NIX_SIGNING_KEY+x} ]]
here=$(cd "$(dirname "$0")" && pwd -P)
cd "$RUNNER_TEMP/drill"
[[ $(bin/nixcache --version) == "nixcache 14.0.0" && $(bin/rehearse --version) == 14.0.0 ]]
# 和迁移包使用不同用途及独立的 128 位随机值，生成后由二进制和事后存证各复核一次。
nonce=$(openssl rand -hex 16)
export NIXCACHE_REPO="zihantype/nixcache-drill-rebuild-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$nonce"
export HOME="$PWD" TMPDIR="$PWD" NIX_USER_CONF_FILES=/dev/null
export NIX_CONFIG=$'experimental-features = nix-command flakes\nsubstituters =\nmin-free = 0'
mkdir writer
NIX_REMOTE="local?root=$PWD/keys" nix-store --generate-binary-cache-key drill-1 secret public
printf '%s\n' "$NIXCACHE_REPO" >target
NIXCACHE_PUBLIC_KEY=$(<public)
NIX_SIGNING_KEY=$(<secret)
unlink secret
export NIX_SIGNING_KEY NIXCACHE_PUBLIC_KEY NIX_REMOTE="local?root=$PWD/writer"
export NIXCACHE_OPERATIONS="$PWD/requests"
if ! bin/rehearse 2>&1 | env -u GH_TOKEN -u NIX_SIGNING_KEY python3 "$here/diagnose.py" --progress; then
  unset NIX_SIGNING_KEY GH_TOKEN
  python3 "$here/diagnose.py" >&2
  exit 1
fi
