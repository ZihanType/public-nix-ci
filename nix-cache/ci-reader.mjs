// 复用已验证的原生 NAR 流与 Range 转发；元数据和会话操作仍由 nixcache-proxy 处理。
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { nativeNarWorker } from './worker-cache.mjs';
import { createBlobReader } from './native-blob.mjs';

export function createCiReader(env, { fetcher = fetch } = {}) {
  async function rawFetch(url, init = {}) {
    const headers = new Headers(init.headers);
    // OCI 散列覆盖压缩后的原始字节，HTTP 层不能自动重新压缩或解压。
    headers.set('Accept-Encoding', 'identity');
    return fetcher(url, { ...init, headers });
  }
  class Backend {
    constructor() { this.env = env; }
    fetch(request) {
      const url = new URL(request.url);
      const headers = new Headers(request.headers);
      for (const name of ['Host', 'Connection', 'Transfer-Encoding', 'Authorization']) headers.delete(name);
      const init = { method: request.method, headers, signal: request.signal, redirect: 'error' };
      if (request.body) Object.assign(init, { body: request.body, duplex: 'half' });
      return rawFetch(new URL(url.pathname + url.search, 'http://127.0.0.1:37516'), init);
    }
  }
  const Reader = nativeNarWorker(Backend, createBlobReader(rawFetch));
  const reader = new Reader();
  return async request => {
    const url = new URL(request.url);
    const response = await reader.fetch(request);
    // 官方 NAR 不在私有索引中；只允许固定官方回退，不传递任何凭据。
    if (response.status === 404 && /^\/nar\/[A-Za-z0-9._+-]+$/.test(url.pathname)) {
      await response.body?.cancel();
      const headers = new Headers();
      for (const name of ['Range', 'If-Range']) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
      return rawFetch('https://cache.nixos.org' + url.pathname, { headers, signal: request.signal, redirect: 'error' });
    }
    return response;
  };
}

export function createReaderServer(reader) {
  return createServer(async (incoming, outgoing) => {
    const controller = new AbortController();
    outgoing.on('close', () => controller.abort());
    try {
      const url = new URL(incoming.url, 'http://127.0.0.1:37515');
      if (url.origin !== 'http://127.0.0.1:37515') throw new Error('Invalid local request');
      const init = { method: incoming.method, headers: incoming.headers, signal: controller.signal };
      if (!['GET', 'HEAD'].includes(incoming.method)) Object.assign(init, { body: Readable.toWeb(incoming), duplex: 'half' });
      const response = await reader(new Request(url, init));
      const headers = new Headers(response.headers);
      for (const name of ['Connection', 'Transfer-Encoding', 'Keep-Alive', 'Set-Cookie']) headers.delete(name);
      outgoing.writeHead(response.status, Object.fromEntries(headers));
      if (incoming.method === 'HEAD' || !response.body) {
        await response.body?.cancel();
        outgoing.end();
      } else {
        await pipeline(Readable.fromWeb(response.body), outgoing);
      }
    } catch (error) {
      if (outgoing.headersSent) outgoing.destroy();
      else {
        outgoing.writeHead(502, { 'Content-Type': 'text/plain' });
        outgoing.end('GHCR reader unavailable\n');
      }
      if (!controller.signal.aborted) console.error('Runner 读取失败：' + error.name);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const reader = createCiReader({ NIXCACHE_REGISTRY: 'ghcr.io', NIXCACHE_REPO: process.env.NIXCACHE_REPO, GITHUB_TOKEN: process.env.GITHUB_TOKEN });
  const server = createReaderServer(reader);
  server.listen(37515, '127.0.0.1');
  process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
