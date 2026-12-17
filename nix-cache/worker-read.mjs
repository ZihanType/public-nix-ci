import { isNarRedirect } from './worker-nar-redirect.mjs';

export async function readCache(request, read, upstreamFetch = fetch) {
  const path = new URL(request.url).pathname;
  const isNar = /^\/nar\/[A-Za-z0-9._+-]+$/.test(path);
  const response = await read(request);
  if (response.ok || (isNar && (response.status === 416 ||
      (response.status === 307 && isNarRedirect(response.headers.get('Location')))))) return response;
  await response.body?.cancel();
  if (response.status !== 404) return new Response('Cache service unavailable\n', { status: 502 });
  const isNarinfo = /^\/[0123456789abcdfghijklmnpqrsvwxyz]{32}\.narinfo$/.test(path);
  if (isNarinfo || isNar) {
    const headers = new Headers();
    for (const key of ['Range', 'If-Range']) if (request.headers.has(key)) headers.set(key, request.headers.get(key));
    // 不传递客户端认证信息；上游地址固定，不接收用户提供的代理目标。
    return upstreamFetch(new Request('https://cache.nixos.org' + path, { headers }));
  }
  return new Response('Not found\n', { status: 404 });
}
