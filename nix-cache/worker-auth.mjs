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

function debugServiceFailure(error, env) {
  let message = String(error);
  for (const name of ['GITHUB_TOKEN', 'NIXCACHE_CLIENT_AUTH']) {
    if (env[name]) message = message.replaceAll(env[name], '<REDACTED>');
  }
  message = message.replace(/gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<REDACTED>');
  message = message.replace(/(https?:\/\/[^?\s]+)\?[^\s)]+/g, '$1?<REDACTED>');
  // 临时诊断仅记录已脱敏的内部错误，不记录请求头或凭据。
  console.error('[DEBUG-502-a4f2]', message.slice(0, 1800));
}

export function authenticatedWorker(Upstream, { requireRegistryToken = true } = {}) {
  return class extends Upstream {
    async fetch(request) {
      const expected = this.env.NIXCACHE_CLIENT_AUTH;
      if (typeof expected !== 'string' || !expected.startsWith('Basic ') || (requireRegistryToken && !this.env.GITHUB_TOKEN)) {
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
      const sanitized = new Request(request, { method: 'GET' });
      sanitized.headers.delete('Authorization');
      try {
        const response = await super.fetch(sanitized);
        if (response.status >= 500) debugServiceFailure(await response.clone().text(), this.env);
        const headers = new Headers(response.headers);
        headers.set('Cache-Control', 'private, no-store');
        headers.set('Vary', 'Authorization');
        return new Response(request.method === 'HEAD' ? null : response.body, {
          status: response.status, statusText: response.statusText, headers,
        });
      } catch (error) {
        debugServiceFailure(error?.stack ?? error, this.env);
        // 注册表错误可能含内部信息，客户端只接收通用错误。
        return privateResponse('Cache upstream unavailable\n', 502);
      }
    }
  };
}
