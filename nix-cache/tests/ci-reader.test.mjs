import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createCiReader, createReaderServer } from '../ci-reader.mjs';

const hash = 'a'.repeat(32);
const env = { NIXCACHE_REGISTRY: 'ghcr.io', NIXCACHE_REPO: 'fixture/repo', GITHUB_TOKEN: 'fixture-secret' };

test('真实 HTTP 续传保持 206、Content-Range 和字节内容，并直接向 GHCR 转发 Range', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init.headers) });
    const target = new URL(url);
    if (target.hostname === '127.0.0.1') return new Response(`StorePath: /nix/store/${hash}-package\nURL: nar/${hash}.nar.zst\nFileHash: sha256:${'a'.repeat(64)}\n`);
    if (target.pathname === '/token') return Response.json({ token: 'bearer', expires_in: 300 });
    assert.equal(new Headers(init.headers).get('Range'), 'bytes=1-2');
    assert.equal(new Headers(init.headers).get('If-Range'), 'immutable');
    return new Response('bc', { status: 206, headers: { 'Content-Range': 'bytes 1-2/8', 'Content-Length': '2' } });
  };
  const server = createReaderServer(createCiReader(env, { fetcher }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/nar/${hash}.nar.zst`, { headers: { Range: 'bytes=1-2', 'If-Range': 'immutable' } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 1-2/8');
    assert.equal(await response.text(), 'bc');
    assert.ok(calls.some(call => call.url.startsWith('https://ghcr.io/v2/')));
    assert.ok(calls.every(call => !call.url.includes('workers.dev')));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('官方 NAR 的范围读取只发往固定官方缓存，不携带注册表令牌', async () => {
  const reader = createCiReader(env, { fetcher: async (url, init) => {
    assert.equal(new URL(url).origin, 'https://cache.nixos.org');
    assert.equal(new Headers(init.headers).get('Authorization'), null);
    assert.equal(new Headers(init.headers).get('Range'), 'bytes=4-');
    return new Response('part', { status: 206 });
  } });
  assert.equal((await reader(new Request('http://127.0.0.1:37515/nar/' + 'a'.repeat(52) + '.nar.xz', { headers: { Range: 'bytes=4-' } }))).status, 206);
});

test('构建后的会话注册仍转发给本地原生代理，正文完整且不携带客户端认证', async () => {
  const reader = createCiReader(env, { fetcher: async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:37516/_session/register');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('Authorization'), null);
    assert.equal(await new Response(init.body).text(), '{"entries":[]}');
    return Response.json({ registered: 0 });
  } });
  const response = await reader(new Request('http://127.0.0.1:37515/_session/register', { method: 'POST', headers: { Authorization: 'Basic client' }, body: '{"entries":[]}' }));
  assert.equal(response.status, 200);
});

test('HTTP 接入层完整转发会话注册正文，不能因请求正文结束而提前中断', async () => {
  const reader = createCiReader(env, { fetcher: async (_url, init) => {
    assert.equal(init.method, 'POST');
    assert.equal(await new Response(init.body).text(), '{"entries":[]}');
    assert.equal(init.signal.aborted, false);
    return Response.json({ registered: 0 });
  } });
  const server = createReaderServer(reader);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/_session/register`, { method: 'POST', body: '{"entries":[]}' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { registered: 0 });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
