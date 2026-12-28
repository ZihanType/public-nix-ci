#!/usr/bin/env bash
# 只从受信的私有仓库取一次提交，凭据不写入 Git 配置和日志。
set -euo pipefail
umask 077
exec >/dev/null 2>&1
if [[ -f "$RUNNER_TEMP/input-id" || "$GITHUB_EVENT_NAME" == repository_dispatch ]]; then
  if [[ -f "$RUNNER_TEMP/input-id" ]]; then
    target=$(cut -d- -f1 "$RUNNER_TEMP/input-id")
  else
    target=$(jq -er '.client_payload.commit_sha' "$GITHUB_EVENT_PATH")
  fi
  [[ "$target" =~ ^[0-9a-f]{40}$ ]] || exit 1
else
  target=refs/heads/main
fi
header=$(printf 'x-access-token:%s' "${PRIVATE_REPO_ACCESS_TOKEN:?}" | base64 | tr -d '\n')
unset PRIVATE_REPO_ACCESS_TOKEN
repository=https://github.com/ZihanType/nix-configs.git
remote_git() {
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $header" GIT_TERMINAL_PROMPT=0 \
    git "$@"
}
# 首次检出可核对私有仓库分支。只信远端真实分支尖端，派发载荷不能自报归属。
# 后续平台的 SHA 来自同次运行的认证密文，分支移动不改变已经冻结的输入。
if [[ ! -f "$RUNNER_TEMP/input-id" && -n ${NIXCACHE_SOURCE_REFS:-} ]]; then
  refs=$(jq -cse '
    select(length == 1) | .[0] |
    select(type == "array" and all(.[]; type == "string" and startswith("refs/heads/")))
  ' <<< "$NIXCACHE_SOURCE_REFS")
  if [[ "$refs" != '[]' ]]; then
    remote_git ls-remote --heads "$repository" | jq -Rse --argjson refs "$refs" --arg target "$target" '
      split("\n") | any(.[]; split("\t") as [$sha, $branch] |
        ($refs | index($branch)) != null and ($sha == $target or $branch == $target))
    '
  fi
fi
git init -q .
remote_git fetch -q --no-tags --depth=1 "$repository" "$target"
unset header
git checkout -q --detach FETCH_HEAD
[[ "$target" == refs/heads/main || "$(git rev-parse HEAD)" == "$target" ]]
