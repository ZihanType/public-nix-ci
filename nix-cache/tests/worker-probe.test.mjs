import test from 'node:test';
import assert from 'node:assert/strict';
import { checkWorker, maxProbeBytes } from '../check-worker.mjs';

const hash = 'a'.repeat(32);
const credential = 'Basic Zml4dHVyZTp0ZXN0';
const base = 'https://nixcache.example.workers.dev';
const probe = { nar_size: 100, narinfo_meta: {
  store_path: `/nix/store/${hash}-nixcache-probe`, file_size: 110,
  nar_hash: 'sha256:fixture', references: [],
} };
function fixture(status = 200, location = `nar/${hash}.nar.zst`) {
  const calls = [];
  return { calls, fetcher: async (url, options) => {
    calls.push({ url, options });
    const authorized = options.headers.Authorization === credential;
    const text = `StorePath: ${probe.narinfo_meta.store_path}\nNarSize: 100\nNarHash: sha256:fixture\nURL: ${location}\n`;
    return new Response(authorized ? text : 'denied', {
      status: authorized ? status : 401,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } };
}

test('线上元数据探针固定六次请求，只有一次携带正确口令', async () => {
  const context = fixture();
  assert.equal(await checkWorker(probe, { base, credential, fetcher: context.fetcher }), probe.narinfo_meta.store_path);
  assert.equal(context.calls.length, 6);
  assert.equal(context.calls.filter(call => call.options.headers.Authorization === credential).length, 1);
  assert.ok(context.calls.every(call => call.options.redirect === 'manual'));
});

test('线上探针遇到 502 立即失败，不能通过循环放大请求', async () => {
  const context = fixture(502);
  await assert.rejects(checkWorker(probe, { base, credential, fetcher: context.fetcher }));
  assert.equal(context.calls.length, 5);
});

test('系统闭包、大文件和带引用的产物不能用作线上探针', async () => {
  for (const change of [
    { nar_size: maxProbeBytes + 1 },
    { narinfo_meta: { ...probe.narinfo_meta, file_size: maxProbeBytes + 1 } },
    { narinfo_meta: { ...probe.narinfo_meta, references: ['dependency'] } },
    { narinfo_meta: { ...probe.narinfo_meta, store_path: `/nix/store/${hash}-system` } },
  ]) {
    await assert.rejects(checkWorker({ ...probe, ...change }, { base, credential, fetcher: () => assert.fail('不得发起线上请求') }));
  }
});

test('线上 narinfo 不能把 NAR 访问引向另一个服务', async () => {
  const context = fixture(200, 'https://elsewhere.example/nar/file');
  await assert.rejects(checkWorker(probe, { base, credential, fetcher: context.fetcher }), /绕过 Worker/);
  assert.equal(context.calls.length, 5);
  assert.ok(context.calls.every(call => call.url.origin === base));
});

test('两个平台的直链上线验收增加一次认证 NAR 请求，不跟随或记录签名地址', async () => {
  const context = fixture();
  const fetcher = async (url, options) => {
    if (url.pathname.startsWith('/nar/') && options.headers.Authorization === credential) {
      context.calls.push({ url, options });
      return new Response(null, { status: 307, headers: {
        Location: 'https://pkg-containers.githubusercontent.com/blob?sig=fixture',
        'Cache-Control': 'private, no-store',
      } });
    }
    return context.fetcher(url, options);
  };
  assert.equal(await checkWorker(probe, { base, credential, delivery: 'redirect', fetcher }), probe.narinfo_meta.store_path);
  assert.equal(context.calls.length, 7);
  assert.ok(context.calls.every(call => call.url.origin === base && call.options.redirect === 'manual'));
});

test('直链验收拒绝代理正文响应与不安全的下载目标，不用成功元数据掩盖部署错误', async () => {
  for (const target of [null, 'https://evil.example/blob?sig=fixture']) {
    const context = fixture();
    await assert.rejects(checkWorker(probe, { base, credential, delivery: 'redirect', fetcher: (url, options) => {
      if (url.pathname.startsWith('/nar/') && options.headers.Authorization === credential) {
        return new Response(null, { status: target ? 307 : 200, headers: {
          ...(target ? { Location: target } : {}), 'Cache-Control': 'private, no-store',
        } });
      }
      return context.fetcher(url, options);
    } }));
  }
});
