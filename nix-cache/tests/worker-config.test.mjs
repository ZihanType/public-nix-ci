// 子域名检查只接触 Cloudflare 的账户子域名接口，不创建额外资源。
import assert from 'node:assert/strict';
import test from 'node:test';

for (const existing of [true, false]) {
  test(existing ? '复用已有的读取网关子域名' : '首次部署创建指定子域名', async t => {
    const account = 'a'.repeat(32);
    const subdomain = 'fixture-cache';
    const original = process.env;
    process.env = {
      ...original,
      CLOUDFLARE_ACCOUNT_ID: account,
      CLOUDFLARE_API_TOKEN: 'configuration-test-token',
      NIXCACHE_WORKERS_SUBDOMAIN: subdomain,
    };
    t.after(() => { process.env = original; });
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, 'https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/subdomain');
      calls.push(options.method);
      if (options.method === 'GET' && !existing) return new Response('{}', { status: 404 });
      if (options.method === 'PUT') assert.deepEqual(JSON.parse(options.body), { subdomain });
      return Response.json({ success: true, result: { subdomain } });
    });
    await import('../ensure-subdomain.mjs?existing=' + existing);
    assert.deepEqual(calls, existing ? ['GET'] : ['GET', 'PUT']);
  });
}
