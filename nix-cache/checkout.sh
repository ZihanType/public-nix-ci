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
git init -q .
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader \
  GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $header" GIT_TERMINAL_PROMPT=0 \
  git fetch -q --no-tags --depth=1 https://github.com/ZihanType/nix-configs.git "$target"
unset header
git checkout -q --detach FETCH_HEAD
[[ "$target" == refs/heads/main || "$(git rev-parse HEAD)" == "$target" ]]
