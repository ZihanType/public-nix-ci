import assert from 'node:assert/strict';
import test from 'node:test';
import { authenticatedWorker } from '../worker-auth.mjs';

const credential = 'Basic ' + Buffer.from('nixcache:test-password').toString('base64');
function fixture(env = { NIXCACHE_CLIENT_AUTH: credential, GITHUB_TOKEN: 'registry-secret' }) {
  const calls = [];
  class Upstream {
    constructor() { this.env = env; }
    async fetch(request) {
      calls.push(request);
      return new Response('private NAR bytes', { headers: { 'Cache-Control': 'public, max-age=3600' } });
    }
  }
  return { worker: new (authenticatedWorker(Upstream))(), calls };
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

test('HEAD 不读取上游 NAR 正文并主动释放原生流', async () => {
  let cancelled = false;
  class Upstream {
    env = { NIXCACHE_CLIENT_AUTH: credential, GITHUB_TOKEN: 'registry-secret' };
    async fetch() {
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
        headers: { 'content-length': '1000' },
      });
    }
  }
  const worker = new (authenticatedWorker(Upstream))();
  const response = await worker.fetch(new Request('https://cache.example/nar/test.nar.xz', {
    method: 'HEAD', headers: { Authorization: credential },
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), '1000');
  assert.equal(response.body, null);
  assert.equal(cancelled, true);
});
test('匿名网关计量只记录固定字段，写入故障不影响私有读取',async()=>{
  const points=[];
  class Upstream {
    constructor() {
      this.env = {NIXCACHE_CLIENT_AUTH:credential,GITHUB_TOKEN:'registry-secret',
        CACHE_STATS:{writeDataPoint:p=>points.push(p)}};
    }
    async fetch() { return new Response('ok',{headers:{'X-NixCache-Source':'private'}}); }
  }
  const worker=new (authenticatedWorker(Upstream))();
  const request=()=>new Request('https://example.org/private-path.narinfo?private-value',
    {headers:{Authorization:credential},method:'HEAD'});
  const result=await worker.fetch(request());
  assert.equal(result.headers.has('X-NixCache-Source'),false);
  assert.deepEqual(points[0].blobs,['metadata','HEAD','private','ok']);
  assert.equal(points[0].doubles[1],200);
  assert.doesNotMatch(JSON.stringify(points),/private-path|private-value|registry-secret|Basic/);
  worker.env.CACHE_STATS.writeDataPoint=()=>{ throw new Error('offline'); };
  assert.equal((await worker.fetch(request())).status,200);
});
