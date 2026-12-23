import { bindings, defineConfig } from 'cf/config';

const delivery = process.env.NIXCACHE_NAR_DELIVERY ?? 'proxy';
if (delivery !== 'proxy' && delivery !== 'redirect') {
  throw new Error('NIXCACHE_NAR_DELIVERY 必须为 proxy 或 redirect。');
}

export default defineConfig({
  worker: {
    name: 'nixcache',
    entrypoint: './worker-entry.mjs',
    compatibilityDate: '2026-12-01',
    workersDev: true,
    previewUrls: false,
    env: {
      NIXCACHE_REPO: bindings.text('zihantype/public-nix-ci-private'),
      REGISTRY_USERNAME: bindings.text('ZihanType'),
      NIXCACHE_NAR_DELIVERY: bindings.text(delivery),
      // 仅在全局索引明确未命中时，由 Rust 核心处理官方回退。
      NIXCACHE_UPSTREAM_CACHES: bindings.text('https://cache.nixos.org'),
      CACHE_STATS: bindings.analyticsEngineDataset({ name: 'nixcache_gateway' }),
      GITHUB_TOKEN: bindings.secret(),
      NIXCACHE_CLIENT_AUTH: bindings.secret(),
    },
  },
});
