import test from 'node:test';
import assert from 'node:assert/strict';
import { createBlobReader } from '../native-blob.mjs';
import { nativeNarWorker } from '../worker-cache.mjs';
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

function fixture(system, blob = () => new Response(null, { status: 307, headers: { Location: location } })) {
  const registry = [], bindings = [];
  const reader = createBlobReader(async (url, options) => {
    registry.push({ url: String(url), headers: new Headers(options.headers), redirect: options.redirect });
    if (new URL(url).pathname === '/token') return Response.json({ token: 'registry-bearer' });
    assert.equal(new URL(url).hostname, 'ghcr.io', '重定向模式不得替客户端读取 CDN');
    return blob();
  });
  class Metadata {
    constructor(env) { this.env = env; }
    async fetch(request) {
      assert.equal(request.headers.get('Authorization'), null);
      assert.equal(new URL(request.url).pathname, `/${hash}.narinfo`);
      if (this.env.NIXCACHE_SYSTEM !== system) return new Response(null, { status: 404 });
      return new Response(`URL: nar/${hash}.nar.zst\nFileHash: ${digest}\n`);
    }
  }
  const Platform = authenticatedWorker(nativeNarWorker(Metadata, reader));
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
  return { worker: new (authenticatedWorker(Gateway, { requireRegistryToken: false }))(), registry, bindings };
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
    assert.equal(context.registry.length, 2);
    const blob = context.registry[1];
    assert.equal(blob.headers.get('Range'), 'bytes=123-');
    assert.equal(blob.headers.get('If-Range'), 'immutable');
    assert.equal(blob.headers.get('Authorization'), 'Bearer registry-bearer');
    assert.ok(context.registry.every(call => call.redirect === 'manual'));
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
  assert.equal(context.registry.length, 0);
});

test('注册表令牌可以复用，但每次续传都重新取得临时地址', async () => {
  let urls = 0, authentications = 0;
  const reader = createBlobReader(async (url, options) => {
    if (new URL(url).pathname === '/token') { authentications++; return Response.json({ token: 'bearer' }); }
    assert.equal(new URL(url).hostname, 'ghcr.io');
    assert.equal(new Headers(options.headers).get('Range'), 'bytes=123-');
    return new Response(null, { status: 307, headers: { Location: location + '&request=' + ++urls } });
  });
  const request = new Request('https://cache.example' + path, { headers: { Range: 'bytes=123-' } });
  const first = await reader(environment, digest, request);
  const second = await reader(environment, digest, request);
  assert.equal(first.status, 307);
  assert.equal(second.status, 307);
  assert.notEqual(first.headers.get('Location'), second.headers.get('Location'));
  assert.equal(authentications, 1);
  assert.equal(urls, 2);
});

test('不合规重定向和没有临时地址的正文响应关闭读取，且不泄露上游信息', async () => {
  for (const target of [
    'http://pkg-containers.githubusercontent.com/blob?sig=secret',
    'https://pkg-containers.githubusercontent.com.evil.example/blob?sig=secret',
    'https://user:password@pkg-containers.githubusercontent.com/blob?sig=secret',
    'https://pkg-containers.githubusercontent.com:444/blob?sig=secret',
    'https://evil.example/blob?sig=secret',
    null,
  ]) {
    let pulled = 0, canceled = 0;
    const context = fixture('aarch64-darwin', () => new Response(new ReadableStream({
      pull() { pulled++; }, cancel() { canceled++; },
    }, { highWaterMark: 0 }), {
      status: target ? 307 : 200, headers: target ? { Location: target } : {},
    }));
    const response = await context.worker.fetch(new Request('https://cache.example' + path, { headers: { Authorization: credential } }));
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('Location'), null);
    assert.doesNotMatch(await response.text(), /password|sig=|registry-secret|evil/);
    assert.equal(pulled, 0);
    assert.equal(canceled, 1);
  }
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
