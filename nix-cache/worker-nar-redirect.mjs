// 仅允许 GHCR 当前使用的 blob CDN；不要放宽为可由调用方控制的任意目标。
export function isNarRedirect(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'pkg-containers.githubusercontent.com'
      && !url.port && !url.username && !url.password && !url.hash && Boolean(url.search);
  } catch {
    return false;
  }
}
