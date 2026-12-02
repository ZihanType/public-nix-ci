// 仅供远端回归测试：统计真实 Wasm 入口调用 KV 的次数，不改变返回的数据。
import Worker from './worker-entry.mjs';
let reads = 0;
export default class extends Worker {
  constructor(ctx, env) {
    if (!env.NIXCACHE_KV) { super(ctx, env); return; }
    const kv = new Proxy(env.NIXCACHE_KV, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        return (...args) => {
          if (name === 'get' || name === 'getWithMetadata') reads++;
          return value.apply(target, args);
        };
      },
    });
    super(ctx, { ...env, NIXCACHE_KV: kv });
  }
  async fetch(request) {
    const response = await super.fetch(request);
    const headers = new Headers(response.headers);
    headers.set('X-Test-KV-Reads', String(reads));
    return new Response(response.body, { status: response.status, headers });
  }
}
