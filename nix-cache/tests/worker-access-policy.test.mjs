// 除部署、小探针和 Runner 本地 Wasm 检查外，缓存工作流不能依赖线上 Worker。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

test('批量工作流不得重新引入线上 Worker 地址或客户端口令', () => {
  const directory = new URL('../../.github/workflows/', import.meta.url);
  const allowed = new Set(['deploy-nix-cache-worker.yml']);
  for (const name of readdirSync(directory)) {
    const source = readFileSync(new URL(name, directory), 'utf8');
    if (!/nixcache|nix-cache/.test(source) || allowed.has(name)) continue;
    assert.doesNotMatch(source, /NIXCACHE_(?:CLIENT_AUTH|WORKER_URL)|https?:\/\/[^\s/]+\.workers\.dev/, name + ' 不能消耗线上 Worker 请求额度');
  }
});
