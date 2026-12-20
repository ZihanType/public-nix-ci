import { isNarRedirect } from './worker-nar-redirect.mjs';

const unavailable = () => new Response('Cache service unavailable\n', { status: 502 });

// 认证入口只约束出口。缺失判断、官方回源和 Range 校验由核心完成。
export async function readCache(request, read) {
  const path = new URL(request.url).pathname;
  const isNar = /^\/nar\/[A-Za-z0-9._+-]+\.nar(?:\.[A-Za-z0-9]+)?$/.test(path);
  const response = await read(request);
  if (response.status === 200) return response;
  if (isNar && (response.status === 206 || response.status === 416)) return response;
  if (isNar && response.status === 307 && isNarRedirect(response.headers.get('Location'))) return response;
  await response.body?.cancel();
  if (response.status !== 404) return unavailable();
  return new Response('Not found\n', { status: 404 });
}
