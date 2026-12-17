import test from 'node:test';
import assert from 'node:assert/strict';
import { readCache } from '../worker-read.mjs';

test('缓存错误禁止回退，只有明确缺失时向固定官方上游发送范围请求', async () => {
  const request = new Request('https://cache.example/nar/test.nar.xz', {
    headers: { Range: 'bytes=123-', 'If-Range': 'etag', Authorization: 'Basic fixture' },
  });
  const status = code => async () => new Response(null, { status: code });
  for (const code of [401, 403, 429, 500, 502]) {
    const response = await readCache(request, status(code), () => assert.fail('故障时不应回退'));
    assert.equal(response.status, 502);
  }
  const response = await readCache(request, status(404), async external => {
    assert.equal(external.url, 'https://cache.nixos.org/nar/test.nar.xz');
    assert.equal(external.headers.get('Authorization'), null);
    assert.equal(external.headers.get('Range'), 'bytes=123-');
    assert.equal(external.headers.get('If-Range'), 'etag');
    return new Response('official');
  });
  assert.equal(await response.text(), 'official');
  assert.equal((await readCache(new Request('https://cache.example/admin'), status(404), assert.fail)).status, 404);
});

const missing = async () => new Response(null, { status: 404 });
const archive = 'https://cache.example/nar/test.nar.xz';

test('官方缓存返回的单段范围必须匹配起始、终止、总量和长度', async () => {
  for (const [range, span, length, status] of [
    ['bytes=1-4', 'bytes 1-4/10', '4', 206],
    ['bytes=6-', 'bytes 6-9/10', '4', 206],
    ['bytes=-4', 'bytes 6-9/10', '4', 206],
    ['bytes=6-99', 'bytes 6-9/10', '4', 206],
    ['bytes=1-4', 'bytes 6-9/10', '4', 502],
    ['bytes=1-4', 'bytes 1-4/10', '3', 502],
    ['bytes=1-4', 'bytes 1-4/4', '4', 502],
    ['bytes=1-4', 'bytes 1-4/10', '', 502],
    ['bytes=1-4,6-9', 'bytes 1-4/10', '4', 502],
    ['', 'bytes 1-4/10', '4', 502],
  ]) {
    const request = new Request(archive, { headers: { Range: range } });
    const external = new Response('data', { status: 206, headers: { 'Content-Range': span, 'Content-Length': length } });
    const response = await readCache(request, missing, async () => external);
    assert.equal(response.status, status, JSON.stringify({ range, span, length }));
    if (status === 206) assert.equal(response.body, external.body);
    else assert.ok(external.bodyUsed, '拒绝错误响应时应取消上游数据流');
  }
});

test('官方回退不跟随跨域跳转，权限错误不重试，范围错误保留原始状态', async () => {
  for (const status of [301, 307, 401, 403, 404, 416]) {
    const requests = [];
    const response = await readCache(new Request(archive), missing, async request => {
      requests.push(request);
      return new Response(null, { status, headers: { Location: 'https://outside.invalid/' } });
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].redirect, 'manual');
    assert.equal(response.status, [404, 416].includes(status) ? status : 502);
  }
  for (const path of ['/nar/private', '/nar/invalid%2Fname.nar.xz']) {
    assert.equal((await readCache(new Request('https://cache.example' + path), missing, assert.fail)).status, 404);
  }
});

test('官方回退共用两次重试预算且开始流式读取后不重放', async () => {
  let attempts = 0;
  const response = await readCache(new Request(archive), missing, async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('模拟连接中断');
    if (attempts === 2) return new Response('retry', { status: 503 });
    return new Response(new ReadableStream({
      pull(controller) { controller.error(new Error('传输中断')); },
    }));
  });
  assert.equal(response.status, 200);
  await assert.rejects(response.text(), /传输中断/);
  assert.equal(attempts, 3);
  attempts = 0;
  const exhausted = await readCache(new Request(archive), missing, async () => {
    attempts++;
    return new Response(null, { status: 504 });
  });
  assert.equal(exhausted.status, 502);
  assert.equal(attempts, 3);
});
