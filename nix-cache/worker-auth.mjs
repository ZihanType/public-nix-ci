import { readCache } from './worker-read.mjs';

// 私有 GHCR 必须配合客户端认证，避免读取代理重新公开缓存。
async function sameCredential(actual, expected) {
  const encode = new TextEncoder();
  const digests = await Promise.all([actual, expected].map(value =>
    crypto.subtle.digest('SHA-256', encode.encode(value))));
  const [left, right] = digests.map(value => new Uint8Array(value));
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}

function privateResponse(body, status, extra = {}) {
  return new Response(body, { status, headers: {
    'Cache-Control': 'private, no-store', Vary: 'Authorization', ...extra,
  } });
}

export function authenticatedWorker(Upstream) {
  return class extends Upstream {
    async fetch(request) {
      const start = performance.now();
      const result = await this.authorize(request);
      const source = result.headers.get('X-NixCache-Source');
      result.headers.delete('X-NixCache-Source');
      // ADR-0017。数据点只有受限类别，不把请求内容、URL、凭据或路径传给统计服务。
      const path = new URL(request.url).pathname;
      const category = path.endsWith('.narinfo') ? 'metadata' : path.startsWith('/nar/') ? 'archive' : 'other';
      const method = ['GET','HEAD'].includes(request.method) ? request.method : 'other';
      const status = result.status;
      const outcome = status === 307 ? 'redirect' : status === 404 ? 'miss' : status >= 400 ? 'error' : 'ok';
      try {
        this.env.CACHE_STATS?.writeDataPoint({
          blobs: [category, method, ['private','official'].includes(source) ? source : 'unknown', outcome],
          doubles: [performance.now() - start, status],
        });
      } catch { console.warn('网关统计写入失败'); }
      return result;
    }
    async authorize(request) {
      const expected = this.env.NIXCACHE_CLIENT_AUTH;
      if (typeof expected !== 'string' || !expected.startsWith('Basic ') || !this.env.GITHUB_TOKEN) {
        return privateResponse('Cache credentials unavailable\n', 503);
      }
      const supplied = request.headers.get('Authorization') ?? '';
      if (supplied.length > 1024 || !(await sameCredential(supplied, expected))) {
        return privateResponse('Authentication required\n', 401, {
          'WWW-Authenticate': 'Basic realm="Nix cache", charset="UTF-8"',
        });
      }
      if (!['GET', 'HEAD'].includes(request.method)) {
        return privateResponse('Read only\n', 405, { Allow: 'GET, HEAD' });
      }
      // 客户端口令只在这一层使用，不传入注册表代理。
      const sanitized = new Request(request, { method: 'GET', redirect: 'manual' });
      sanitized.headers.delete('Authorization');
      try {
        const response = await readCache(sanitized, input => super.fetch(input));
        const headers = new Headers(response.headers);
        headers.set('Cache-Control', 'private, no-store');
        headers.set('Vary', 'Authorization');
        if (request.method === 'HEAD') await response.body?.cancel();
        return new Response(request.method === 'HEAD' ? null : response.body, {
          status: response.status, statusText: response.statusText, headers,
        });
      } catch {
        // 注册表错误可能含内部信息，客户端只接收通用错误。
        return privateResponse('Cache upstream unavailable\n', 502);
      }
    }
  };
}
