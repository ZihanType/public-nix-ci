#!/usr/bin/env bash
# CI 的缓存读取只经过回环地址，GHCR 凭据由环境传给原生代理。
set -euo pipefail

: "${RUNNER_TEMP:?需要 Runner 临时目录}"
: "${NIXCACHE_SYSTEM:?需要目标平台}"
case "$NIXCACHE_SYSTEM" in aarch64-darwin|x86_64-linux) ;; *) echo '不支持的缓存平台。' >&2; exit 1 ;; esac
export NIXCACHE_PROXY_URL=http://127.0.0.1:37515
state="$RUNNER_TEMP/nixcache-proxy-$NIXCACHE_SYSTEM.pid"
log="$RUNNER_TEMP/nixcache-proxy-$NIXCACHE_SYSTEM.log"

stop_proxy() {
  if [[ -f "$state" ]]; then
    pid=$(cat "$state")
    if [[ "$pid" =~ ^[0-9]+$ ]]; then
      kill "$pid" 2>/dev/null || true
      # run 模式是当前 shell 的子进程；跨 step 的 start/stop 无需 wait。
      wait "$pid" 2>/dev/null || true
    fi
    rm -f "$state"
  fi
}

start_proxy() {
  : "${GITHUB_TOKEN:?需要 GHCR 读取凭据}"
  : "${NIXCACHE_REPO:?需要 GHCR 命名空间}"
  case "${NIXCACHE_PROXY_UPSTREAM-}" in ''|https://cache.nixos.org) ;; *) echo '代理只允许回退到官方缓存。' >&2; exit 1 ;; esac
  if [[ -f "$state" ]] || curl --silent --fail --max-time 1 "$NIXCACHE_PROXY_URL/nix-cache-info" > /dev/null 2>&1; then
    echo '已有缓存代理或回环端口被占用，拒绝复用未知进程。' >&2
    exit 1
  fi
  umask 077
  nixcache-proxy --repo "$NIXCACHE_REPO" --system "$NIXCACHE_SYSTEM" \
    --listen 127.0.0.1 --port 37515 --index-dir "$RUNNER_TEMP/nixcache-index-$NIXCACHE_SYSTEM" \
    --upstream "${NIXCACHE_PROXY_UPSTREAM-}" \
    > "$log" 2>&1 &
  pid=$!
  printf '%s\n' "$pid" > "$state"
  # 原生代理通常立即就绪；最多检查 30 秒，不查询线上 Worker。
  for _ in {1..30}; do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    if curl --silent --fail --max-time 1 "$NIXCACHE_PROXY_URL/nix-cache-info" | tr -d '\r' | grep -qx 'StoreDir: /nix/store'; then
      return
    fi
    sleep 1
  done
  stop_proxy
  echo "GHCR 读取代理未能就绪，日志位于 $log。" >&2
  return 1
}

case "${1-}" in
  start) start_proxy ;;
  stop) stop_proxy ;;
  run)
    shift
    [[ $# -gt 0 ]] || { echo '缺少代理会话内执行的命令。' >&2; exit 1; }
    start_proxy
    trap stop_proxy EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    "$@"
    ;;
  *) echo '用法：proxy-session.sh start|stop|run <命令及参数>' >&2; exit 1 ;;
esac
