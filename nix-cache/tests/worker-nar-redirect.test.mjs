import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticatedWorker } from '../worker-auth.mjs';
import { routeCache } from '../gateway-router.mjs';

const hash = 'a'.repeat(32);
const digest = 'sha256:' + 'b'.repeat(64);
const path = `/nar/${hash}.nar.zst`;
const credential = 'Basic ' + btoa('fixture:client-password');
const location = 'https://pkg-containers.githubusercontent.com/ghcr1/blobs/' + digest + '?sig=temporary-fixture';
const environment = {
  NIXCACHE_REGISTRY: 'ghcr.io', NIXCACHE_REPO: 'fixture/cache',
  GITHUB_TOKEN: 'registry-secret', NIXCACHE_CLIENT_AUTH: credential,
  NIXCACHE_NAR_DELIVERY: 'redirect',
};

function fixture(system) {
  const bindings = [];
  class PlatformCore {
    constructor(env) { this.env = env; }
    async fetch(request) {
      assert.equal(request.headers.get('Authorization'), null);
      assert.equal(new URL(request.url).pathname, path);
      if (this.env.NIXCACHE_SYSTEM !== system) return new Response(null, { status: 404 });
      return new Response(null, { status:307, headers:{Location:location} });
    }
  }
  const Platform = authenticatedWorker(PlatformCore);
  const services = ['aarch64-darwin', 'x86_64-linux'].map(platform => ({
    fetch(request) {
      bindings.push(request);
      return new Platform({ ...environment, NIXCACHE_SYSTEM: platform }).fetch(request);
    },
  }));
  class Gateway {
    constructor() { this.env = { NIXCACHE_CLIENT_AUTH: credential, DARWIN_CACHE: services[0], LINUX_CACHE: services[1] }; }
    fetch(request) { return routeCache(request, this.env, () => assert.fail('私有 NAR 不应回退到官方')); }
  }
  return { worker: new (authenticatedWorker(Gateway, { requireRegistryToken: false }))(), bindings };
}

for (const system of ['aarch64-darwin', 'x86_64-linux']) {
  for (const method of ['GET', 'HEAD']) test(`${system} 经认证总入口返回临时直链，${method} 与续传不读取 NAR 正文`, async () => {
    const context = fixture(system);
    const response = await context.worker.fetch(new Request('https://cache.example' + path, {
      method, headers: { Authorization: credential, Range: 'bytes=123-', 'If-Range': 'immutable' },
    }));
    assert.equal(response.status, 307);
    assert.equal(response.headers.get('Location'), location);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.headers.get('Vary'), 'Authorization');
    assert.equal(await response.text(), '');
    assert.ok(context.bindings.every(request => request.redirect === 'manual'));
    const blob = context.bindings[0];
    assert.equal(blob.headers.get('Range'), 'bytes=123-');
    assert.equal(blob.headers.get('If-Range'), 'immutable');
    assert.doesNotMatch(JSON.stringify([...response.headers]), /registry-secret|registry-bearer|client-password/);
  });
}

test('未认证 NAR 请求不查询平台或签发临时地址', async () => {
  const context = fixture('x86_64-linux');
  for (const auth of ['', 'Basic incorrect']) {
    const response = await context.worker.fetch(new Request('https://cache.example' + path, { headers: { Authorization: auth } }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('Location'), null);
  }
  assert.equal(context.bindings.length, 0);
});

test('总入口只为 NAR 接受合法 307，不接受元数据跳转或任意目标', async () => {
  for (const [pathname, status, target] of [
    [`/${hash}.narinfo`, 307, location], ['/nix-cache-info', 307, location],
    [path, 302, location], [path, 307, 'https://evil.example/blob'], [path, 307, null],
  ]) {
    const env = { NIXCACHE_CLIENT_AUTH: credential,
      DARWIN_CACHE: { fetch: async () => new Response(null, { status, headers: target ? { Location: target } : {} }) },
      LINUX_CACHE: { fetch: async () => new Response(null, { status: 404 }) },
    };
    assert.equal((await routeCache(new Request('https://cache.example' + pathname), env)).status, 502);
  }
});
