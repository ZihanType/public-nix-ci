import test from 'node:test';
import assert from 'node:assert/strict';
import { routeCache } from '../gateway-router.mjs';

const request = () => new Request('https://nixcache.example/' + 'a'.repeat(32) + '.narinfo');
function env(statuses) {
  const calls = [];
  const bindings = statuses.map((status, index) => ({ async fetch(internal) {
    calls.push(internal);
    if (status instanceof Error) throw status;
    return new Response('platform-' + index, { status });
  } }));
  return { env: { DARWIN_CACHE: bindings[0], LINUX_CACHE: bindings[1], NIXCACHE_CLIENT_AUTH: 'Basic internal' }, calls };
}

test('一个地址能找到任一平台的产物，且内部请求携带认证', async () => {
  for (const statuses of [[200, 404], [404, 200]]) {
    const fixture = env(statuses);
    const response = await routeCache(request(), fixture.env, () => assert.fail('私有产物不应回退'));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'platform-' + statuses.indexOf(200));
    assert.ok(fixture.calls.every(call => call.headers.get('Authorization') === 'Basic internal'));
  }
});

test('两平台均缺失才查询官方缓存，且不发送私有口令', async () => {
  const fixture = env([404, 404]);
  const response = await routeCache(request(), fixture.env, async external => {
    assert.equal(new URL(external.url).origin, 'https://cache.nixos.org');
    assert.equal(external.headers.get('Authorization'), null);
    return new Response('official');
  });
  assert.equal(await response.text(), 'official');
});

test('内部故障不能误报缺失，未知路径不能用于任意代理', async () => {
  for (const statuses of [[502, 404], [new Error('temporary'), 404]]) {
    const fixture = env(statuses);
    assert.equal((await routeCache(request(), fixture.env, () => assert.fail('故障时不应回退'))).status, 502);
  }
  const fixture = env([404, 404]);
  assert.equal((await routeCache(new Request('https://cache.example/admin'), fixture.env, () => assert.fail('未知路径'))).status, 404);
});
