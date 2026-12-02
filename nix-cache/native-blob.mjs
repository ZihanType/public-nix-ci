// NAR 字节直接经过平台原生流，避免逐块穿过 Wasm 耗尽 Worker CPU。
export function createBlobReader(fetcher = fetch, wait = delay => new Promise(resolve => setTimeout(resolve, delay))) {
  let cached;
  async function read(url, init) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher(url, init);
      // 对已确认的临时回源错误最多重试两次；开始转发 NAR 后不再重放。
      if (![502, 503, 504, 522, 524].includes(response.status) || attempt === 2 || init.signal?.aborted) return response;
      await response.body?.cancel();
      // 250/500ms 退避与元数据读取策略一致，等待不占用 Worker CPU。
      await wait(250 * (attempt + 1));
    }
  }
  return async (env, digest, request) => {
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid blob digest');
    if (env.NIXCACHE_REGISTRY !== 'ghcr.io' || !/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(env.NIXCACHE_REPO)) throw new Error('Invalid registry configuration');
    const repo = env.NIXCACHE_REPO + '/nix-cache';
    const username = env.REGISTRY_USERNAME ?? 'ZihanType';
    const key = env.GITHUB_TOKEN + ':' + repo;
    if (!cached || cached.key !== key || cached.expiresAt <= Date.now()) {
      const auth = await read('https://ghcr.io/token?' + new URLSearchParams({ service: 'ghcr.io', scope: `repository:${repo}:pull` }), {
        headers: { Authorization: 'Basic ' + btoa(username + ':' + env.GITHUB_TOKEN) }, redirect: 'manual',
      });
      if (!auth.ok) throw new Error('Registry authentication failed');
      const data = await auth.json();
      if (!data.token) throw new Error('Registry token unavailable');
      // 只缓存字符串，不跨请求保存 Promise、Response 或其他 I/O 对象。
      cached = { key, token: data.token, expiresAt: Date.now() + Math.max(30, (Number(data.expires_in) || 300) - 60) * 1000 };
    }
    let url = new URL(`https://ghcr.io/v2/${repo}/blobs/${digest}`);
    const headers = new Headers({ Authorization: 'Bearer ' + cached.token });
    for (const name of ['Range', 'If-Range']) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await read(url, { headers, redirect: 'manual', signal: request.signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('Location');
        await response.body?.cancel();
        if (!location) throw new Error('Registry redirect unavailable');
        const next = new URL(location, url);
        if (next.protocol !== 'https:' || next.username || next.password) throw new Error('Unsafe registry redirect');
        if (next.origin !== url.origin) headers.delete('Authorization');
        url = next;
        continue;
      }
      if (!response.ok) {
        if (response.status === 401) cached = undefined;
        await response.body?.cancel();
        throw new Error('Registry blob unavailable');
      }
      const output = new Headers(response.headers);
      output.set('Content-Type', 'application/x-nix-nar');
      output.set('X-NixCache-Stream', 'native');
      output.delete('Set-Cookie');
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: output, encodeBody: 'manual' });
    }
    throw new Error('Too many registry redirects');
  };
}
