import test from 'node:test';
import assert from 'node:assert/strict';
import { createBlobReader } from '../native-blob.mjs';
import { nativeNarWorker } from '../worker-cache.mjs';

const digest = 'sha256:' + 'a'.repeat(64);
const env = { NIXCACHE_REGISTRY: 'ghcr.io', NIXCACHE_REPO: 'zihantype/public-nix-ci-private', GITHUB_TOKEN: 'registry-secret' };

test('临时 522/503 后能取得 NAR，重试前取消失败响应且不重放已开始的流', async () => {
  let reads = 0, canceled = 0;
  const waits = [];
  const reader = createBlobReader(async url => {
    if (String(url).includes('/token?')) return Response.json({ token: 'bearer' });
    reads++;
    if (reads < 3) return new Response(new ReadableStream({ cancel() { canceled++; } }), { status: reads === 1 ? 522 : 503 });
    return new Response('nar-content');
  }, async delay => { waits.push(delay); });
  const result = await reader(env, digest, new Request('https://cache.example/nar/test'));
  assert.equal(await result.text(), 'nar-content');
  assert.equal(reads, 3);
  assert.equal(canceled, 2);
  assert.deepEqual(waits, [250, 500]);
});

test('持续上游故障最多读取三次，权限错误立即失败', async () => {
  for (const status of [503, 403]) {
    let reads = 0;
    const waits = [];
    const reader = createBlobReader(async url => {
      if (String(url).includes('/token?')) return Response.json({ token: 'bearer' });
      reads++;
      return new Response('unavailable', { status });
    }, async delay => { waits.push(delay); });
    await assert.rejects(reader(env, digest, new Request('https://cache.example/nar/test')), /Registry blob unavailable/);
    assert.equal(reads, status === 503 ? 3 : 1);
    assert.equal(waits.length, status === 503 ? 2 : 0);
  }
});

test('原生流在返回响应前不读取 NAR 字节，跨域重定向不传递令牌', async () => {
  const calls = [];
  let pulls = 0;
  const body = new ReadableStream({ pull(controller) { pulls++; controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); } }, { highWaterMark: 0 });
  const reader = createBlobReader(async (url, options) => {
    calls.push({ url: String(url), authorization: new Headers(options.headers).get('Authorization') });
    if (String(url).includes('/token?')) return Response.json({ token: 'bearer-value', expires_in: 300 });
    if (new URL(url).hostname === 'ghcr.io') return new Response(null, { status: 307, headers: { Location: 'https://pkg-containers.githubusercontent.com/blob' } });
    return new Response(body);
  });
  const response = await reader(env, digest, new Request('https://cache.example/nar/test'));
  assert.equal(pulls, 0);
  assert.match(calls[1].authorization, /^Bearer /);
  assert.equal(calls[2].authorization, null);
  assert.equal(response.headers.get('X-NixCache-Stream'), 'native');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
});

test('缓存令牌只复用数据，更新凭据后重新认证；范围请求能传到对象存储', async () => {
  let authentications = 0;
  const reader = createBlobReader(async (url, options) => {
    if (String(url).includes('/token?')) { authentications++; return Response.json({ token: 'bearer-value' }); }
    assert.equal(new Headers(options.headers).get('Range'), 'bytes=3-');
    return new Response('bytes', { status: 206 });
  });
  const request = new Request('https://cache.example/nar/test', { headers: { Range: 'bytes=3-' } });
  assert.equal((await reader(env, digest, request)).status, 206);
  await reader(env, digest, request);
  assert.equal(authentications, 1);
  await reader({ ...env, GITHUB_TOKEN: 'rotated' }, digest, request);
  assert.equal(authentications, 2);
});

test('不安全的注册表重定向被拒绝', async () => {
  const reader = createBlobReader(async url => String(url).includes('/token?')
    ? Response.json({ token: 'bearer' })
    : new Response(null, { status: 302, headers: { Location: 'http://unsafe.example/blob' } }));
  await assert.rejects(reader(env, digest, new Request('https://cache.example')), /Unsafe registry redirect/);
});

test('NAR 请求仅让 Rust 查询元数据，大文件交给原生流处理', async () => {
  const hash = 'a'.repeat(32);
  const calls = [];
  class Upstream {
    constructor() { this.env = env; }
    async fetch(request) {
      calls.push(new URL(request.url).pathname);
      return new Response(`StorePath: /nix/store/${hash}-package\nURL: nar/${hash}.nar.zst\nFileHash: ${digest}\n`);
    }
  }
  const Worker = nativeNarWorker(Upstream, async (_env, actualDigest) => { assert.equal(actualDigest, digest); return new Response('native'); });
  const worker = new Worker();
  assert.equal(await (await worker.fetch(new Request(`https://cache.example/nar/${hash}.nar.zst`))).text(), 'native');
  assert.deepEqual(calls, [`/${hash}.narinfo`]);
  assert.equal((await worker.fetch(new Request('https://cache.example/nar/' + 'a'.repeat(52) + '.nar.xz'))).status, 404);
  assert.equal(calls.length, 1);
});
