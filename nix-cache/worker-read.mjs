import { isNarRedirect } from './worker-nar-redirect.mjs';

const unavailable = () => new Response('Cache service unavailable\n', { status: 502 });

// 官方回退不经过 Rust 核心，按相同的单段范围规则检查起止字节和长度。
function validPartial(request, response) {
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') ?? '');
  const span = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '');
  const length = response.headers.get('Content-Length') ?? '';
  if (!range || (!range[1] && !range[2]) || !span || !/^\d+$/.test(length)) return false;
  const [start, end, total] = span.slice(1).map(BigInt);
  if (start > end || end >= total || BigInt(length) !== end - start + 1n) return false;
  if (!range[1]) {
    const count = BigInt(range[2]);
    return start === (count >= total ? 0n : total - count) && end === total - 1n;
  }
  const last = range[2] ? BigInt(range[2]) : total - 1n;
  return start === BigInt(range[1]) && end === (last >= total ? total - 1n : last);
}

async function readOfficial(path, request, upstreamFetch) {
  const headers = new Headers();
  for (const key of ['Range', 'If-Range']) {
    if (request.headers.has(key)) headers.set(key, request.headers.get(key));
  }
  // 与核心一致，临时错误仅在提交正文前退避两次，重试间隔为 250ms、500ms。
  const delays = [250, 500];
  for (let attempt = 0; ; attempt++) {
    const external = new Request('https://cache.nixos.org' + path, { headers, redirect: 'manual' });
    let response;
    try {
      response = await upstreamFetch(external);
    } catch {
      // Fetch 连接中断与临时 HTTP 故障共享同一个尝试上限。
    }
    if (response) {
      const { status } = response;
      if (status === 200 || status === 404 || status === 416 ||
          (status === 206 && validPartial(request, response))) return response;
      await response.body?.cancel();
      if (![502, 503, 504, 522, 524].includes(status)) return unavailable();
    }
    if (attempt === delays.length) return unavailable();
    await new Promise(resolve => setTimeout(resolve, delays[attempt]));
  }
}

export async function readCache(request, read, upstreamFetch = fetch) {
  const path = new URL(request.url).pathname;
  const isNar = /^\/nar\/[A-Za-z0-9._+-]+\.nar(?:\.[A-Za-z0-9]+)?$/.test(path);
  const response = await read(request);
  if (response.ok || (isNar && (response.status === 416 ||
      (response.status === 307 && isNarRedirect(response.headers.get('Location')))))) return response;
  await response.body?.cancel();
  if (response.status !== 404) return unavailable();
  const isNarinfo = /^\/[0123456789abcdfghijklmnpqrsvwxyz]{32}\.narinfo$/.test(path);
  if (isNarinfo || isNar) return readOfficial(path, request, upstreamFetch);
  return new Response('Not found\n', { status: 404 });
}
