import assert from 'node:assert/strict';
import test from 'node:test';
import { authenticatedWorker } from '../worker-auth.mjs';

const credential = 'Basic ' + Buffer.from('nixcache:test-password').toString('base64');
function fixture(env = { NIXCACHE_CLIENT_AUTH: credential, GITHUB_TOKEN: 'registry-secret' }, options) {
  const calls = [];
  class Upstream {
    constructor() { this.env = env; }
    async fetch(request) {
      calls.push(request);
      return new Response('private NAR bytes', { headers: { 'Cache-Control': 'public, max-age=3600' } });
    }
  }
  return { worker: new (authenticatedWorker(Upstream, options))(), calls };
}

test('所有读取入口拒绝匿名与错误口令，且不调用上游', async () => {
  const { worker, calls } = fixture();
  for (const path of ['/nix-cache-info', '/abc.narinfo', '/nar/abc.nar.xz', '/_status', '/public-key']) {
    for (const auth of ['', 'Basic incorrect', 'Bearer registry-secret']) {
      const response = await worker.fetch(new Request('https://cache.example' + path, { headers: { Authorization: auth } }));
      assert.equal(response.status, 401);
      assert.match(response.headers.get('WWW-Authenticate'), /^Basic /);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    }
  }
  assert.equal(calls.length, 0);
});

test('缺失任何服务端凭据时关闭服务', async () => {
  for (const env of [{}, { NIXCACHE_CLIENT_AUTH: credential }, { GITHUB_TOKEN: 'registry-secret' }]) {
    const { worker, calls } = fixture(env);
    assert.equal((await worker.fetch(new Request('https://cache.example/nix-cache-info'))).status, 503);
    assert.equal(calls.length, 0);
  }
});

test('认证后流式传递内容并禁止共享缓存，不向上游传递口令', async () => {
  const { worker, calls } = fixture();
  const response = await worker.fetch(new Request('https://cache.example/nar/test', { headers: { Authorization: credential } }));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'private NAR bytes');
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(response.headers.get('Vary'), 'Authorization');
  assert.equal(calls[0].headers.get('Authorization'), null);
});

test('HEAD 兼容 GET 路由，客户端不能调用刷新写操作', async () => {
  const { worker, calls } = fixture();
  const headers = { Authorization: credential };
  const head = await worker.fetch(new Request('https://cache.example/nix-cache-info', { method: 'HEAD', headers }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(calls[0].method, 'GET');
  const post = await worker.fetch(new Request('https://cache.example/_refresh', { method: 'POST', headers }));
  assert.equal(post.status, 405);
  assert.equal(calls.length, 1);
});


test('统一入口不持有注册表令牌，但仍强制客户端认证', async () => {
  const { worker, calls } = fixture({ NIXCACHE_CLIENT_AUTH: credential }, { requireRegistryToken: false });
  assert.equal((await worker.fetch(new Request('https://cache.example/nix-cache-info'))).status, 401);
  assert.equal(calls.length, 0);
  const response = await worker.fetch(new Request('https://cache.example/nix-cache-info', { headers: { Authorization: credential } }));
  assert.equal(response.status, 200);
});
