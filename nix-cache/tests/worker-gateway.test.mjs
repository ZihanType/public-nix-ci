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
