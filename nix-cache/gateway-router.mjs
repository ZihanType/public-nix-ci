import { isNarRedirect } from './worker-nar-redirect.mjs';

// 一个公开地址查询两个隔离的平台索引，官方依赖只回退到固定的官方缓存。
export async function routeCache(request, env, upstreamFetch = fetch) {
  const bindings = [env.DARWIN_CACHE, env.LINUX_CACHE];
  if (bindings.some(binding => !binding?.fetch)) return new Response('Cache services unavailable\n', { status: 503 });
  const internal = new Request(request, { redirect: 'manual' });
  internal.headers.set('Authorization', env.NIXCACHE_CLIENT_AUTH);
  const results = await Promise.allSettled(bindings.map(binding => binding.fetch(new Request(internal))));
  const responses = results.map(result => result.status === 'fulfilled' ? result.value : new Response(null, { status: 502 }));
  const path = new URL(request.url).pathname;
  if (path === '/_status') {
    const platforms = await Promise.all(responses.map(async (response, index) => ({
      system: index === 0 ? 'aarch64-darwin' : 'x86_64-linux',
      status: response.status,
      ...(response.ok ? { cache: await response.json() } : {}),
    })));
    return Response.json({ platforms });
  }
  const isNar = /^\/nar\/[A-Za-z0-9._+-]+$/.test(path);
  const selected = responses.find(response => response.ok
    || (isNar && response.status === 307 && isNarRedirect(response.headers.get('Location'))));
  await Promise.allSettled(responses.filter(response => response !== selected).map(response => response.body?.cancel()));
  if (selected) return selected;
  // 任何内部错误都保留为错误，不能误报成缓存不存在。
  if (responses.some(response => response.status !== 404)) return new Response('Cache service unavailable\n', { status: 502 });
  const isNarinfo = /^\/[0123456789abcdfghijklmnpqrsvwxyz]{32}\.narinfo$/.test(path);
  if (isNarinfo || isNar) {
    const headers = new Headers();
    for (const key of ['Range', 'If-Range']) if (request.headers.has(key)) headers.set(key, request.headers.get(key));
    // 不传递客户端认证信息；上游地址固定，不接收用户提供的代理目标。
    return upstreamFetch(new Request('https://cache.nixos.org' + path, { headers }));
  }
  return new Response('Not found\n', { status: 404 });
}
