// 仅 Worker 工作流安装 cf。系统构建的纯 Node 回归无需安装网关依赖。
import assert from 'node:assert/strict';
import test from 'node:test';

for (const mode of [undefined, 'proxy', 'redirect', 'invalid']) {
  test(`读取网关在打包时确定下载模式 ${mode ?? '默认'}`, async t => {
    const original = process.env.NIXCACHE_NAR_DELIVERY;
    const setMode = value => {
      if (value === undefined) delete process.env.NIXCACHE_NAR_DELIVERY;
      else process.env.NIXCACHE_NAR_DELIVERY = value;
    };
    t.after(() => setMode(original));
    setMode(mode);
    const config = import('../cloudflare.config.ts?delivery=' + mode);
    if (mode === 'invalid') {
      await assert.rejects(config, /必须为 proxy 或 redirect/);
      return;
    }
    const { worker } = (await config).default;
    assert.equal(worker.name, 'nixcache');
    assert.equal(worker.entrypoint, './worker-entry.mjs');
    assert.equal(worker.workersDev, true);
    assert.equal(worker.previewUrls, false);
    assert.deepEqual(worker.env, {
      NIXCACHE_REPO: { type: 'text', value: 'zihantype/public-nix-ci-private' },
      REGISTRY_USERNAME: { type: 'text', value: 'ZihanType' },
      NIXCACHE_NAR_DELIVERY: { type: 'text', value: mode ?? 'proxy' },
      NIXCACHE_UPSTREAM_CACHES: { type: 'text', value: 'https://cache.nixos.org' },
      CACHE_STATS: { type: 'analytics-engine-dataset', name: 'nixcache_gateway' },
      GITHUB_TOKEN: { type: 'secret' },
      NIXCACHE_CLIENT_AUTH: { type: 'secret' },
    });
  });
}
