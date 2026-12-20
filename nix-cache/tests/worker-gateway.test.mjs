import test from 'node:test';
import assert from 'node:assert/strict';
import { readCache } from '../worker-read.mjs';

const nar = new Request('https://cache.example/nar/sample.nar.xz');
const info = new Request('https://cache.example/' + '0'.repeat(32) + '.narinfo');

test('核心返回的缺失和内部故障不触发第二次回源，不透传原始错误', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('重复回源'));
  for (const request of [nar, info]) {
    for (const status of [401, 403, 404, 429, 502, 503]) {
      const reply = await readCache(request, async () => new Response('private-path', { status }));
      assert.equal(reply.status, status === 404 ? 404 : 502);
      assert.doesNotMatch(await reply.text(), /private-path/);
    }
  }
});

test('只有 NAR 能透传核心校验后的范围响应和指定 CDN 的临时直链', async () => {
  const cdn = 'https://pkg-containers.githubusercontent.com/file?sig=test';
  for (const status of [206, 307, 416]) {
    const source = new Response(null, {status, headers:{Location:cdn}});
    assert.equal(await readCache(nar, () => source), source);
    assert.equal((await readCache(info, () => source)).status, 502);
  }
  for (const location of ['https://cache.nixos.org/other','https://evil.invalid/file?sig=test']) {
    assert.equal((await readCache(nar, () => Response.redirect(location,307))).status,502);
  }
});
