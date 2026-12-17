import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticatedWorker } from '../worker-auth.mjs';
import { readCache } from '../worker-read.mjs';

const hash = 'a'.repeat(32);
const digest = 'sha256:' + 'b'.repeat(64);
const path = `/nar/${hash}.nar.zst`;
const credential = 'Basic ' + btoa('fixture:client-password');
const location = 'https://pkg-containers.githubusercontent.com/ghcr1/blobs/' + digest + '?sig=temporary-fixture';
const environment = {
  NIXCACHE_REPO: 'fixture/cache',
  GITHUB_TOKEN: 'registry-secret', NIXCACHE_CLIENT_AUTH: credential,
  NIXCACHE_NAR_DELIVERY: 'redirect',
};

function fixture() {
  const bindings = [];
  class PlatformCore {
    constructor(env) { this.env = env; }
    async fetch(request) {
      assert.equal(request.headers.get('Authorization'), null);
      assert.equal(new URL(request.url).pathname, path);
      bindings.push(request);
      return new Response(null, { status:307, headers:{Location:location} });
    }
  }
  return { worker: new (authenticatedWorker(PlatformCore))(environment), bindings };
}

  for (const method of ['GET', 'HEAD']) test(`经认证总入口返回临时直链，${method} 与续传不读取 NAR 正文`, async () => {
    const context = fixture();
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

test('未认证 NAR 请求不查询平台或签发临时地址', async () => {
  const context = fixture();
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
    const read = async () => new Response(null, { status, headers: target ? { Location: target } : {} });
    assert.equal((await readCache(new Request('https://cache.example' + pathname), read)).status, 502);
  }
});
