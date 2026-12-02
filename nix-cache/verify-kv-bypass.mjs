// 在 GitHub Runner 中运行真实 Wasm，验证禁用 KV 后元数据查询不再读取 KV。
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync, openSync, closeSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
const directory = resolve(process.env.NIXCACHE_WORKER_DIR ?? 'worker-package');
const config = JSON.parse(readFileSync(resolve(directory, 'wrangler-aarch64-darwin.json')));
const credential = process.env.NIXCACHE_CLIENT_AUTH;
assert.ok(credential?.startsWith('Basic '));
assert.ok(process.env.NIXCACHE_GHCR_READ_TOKEN);
const withoutBinding = process.argv.includes('--without-kv');
const port = withoutBinding ? 8789 : 8788;
// 生产配置不再绑定 KV；本地测试仍分别覆盖绑定存在与缺失的两条路径。
if (withoutBinding) delete config.kv_namespaces;
else config.kv_namespaces = [{ binding: 'NIXCACHE_KV', id: '00000000000000000000000000000000' }];
config.main = 'worker-kv-test-entry.mjs';
config.vars.NIXCACHE_KV_READ = 'false';
config.vars.NIXCACHE_KV_WRITE = 'false';
const temporary = ['.dev.vars', 'worker-kv-test-entry.mjs', 'wrangler-kv-test.json'];
copyFileSync(new URL('./tests/worker-kv-runtime-entry.mjs', import.meta.url), resolve(directory, temporary[1]));
writeFileSync(resolve(directory, temporary[2]), JSON.stringify(config));
writeFileSync(resolve(directory, temporary[0]),
  `GITHUB_TOKEN=${JSON.stringify(process.env.NIXCACHE_GHCR_READ_TOKEN)}\nNIXCACHE_CLIENT_AUTH=${JSON.stringify(credential)}\n`, { mode: 0o600 });
const log = openSync(resolve(process.env.RUNNER_TEMP, 'kv-runtime.log'), 'w', 0o600);
const child = spawn('npx', ['--yes', 'wrangler@4.170.0', 'dev', '--local', '--port', String(port), '--config', resolve(directory, temporary[2])], { stdio: ['ignore', log, log] });
try {
  let ready = false;
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/nix-cache-info`, { signal: AbortSignal.timeout(1000) });
      if (response.status === 401) { ready = true; break; }
    } catch {}
    if (child.exitCode !== null) throw new Error('测试 Worker 未能启动，详见远端 kv-runtime.log');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(ready, '测试 Worker 启动超时');
  // 这是迁移验证中已经存在的 Darwin 手册产物；只读取 narinfo。
  const response = await fetch(`http://127.0.0.1:${port}/7m12xrrnkq1ys71l5fx4slw63bsajyn1.narinfo`, {
    headers: { Authorization: credential }, signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, '真实 GHCR 元数据查询失败');
  assert.match(text, /^StorePath: \/nix\/store\/7m12xrrnkq1ys71l5fx4slw63bsajyn1-/m);
  const counter = response.headers.get('X-Test-KV-Reads');
  assert.match(counter ?? '', /^\d+$/, '缺少测试入口的 KV 计数器');
  const reads = Number(counter);
  console.log((withoutBinding ? '未绑定 KV；' : '已绑定 KV；') + '真实元数据请求的 KV 读取次数：' + reads);
  assert.equal(reads, 0, 'NIXCACHE_KV_READ=false 时仍然读取了 KV');
} finally {
  child.kill('SIGTERM');
  closeSync(log);
  for (const name of temporary) rmSync(resolve(directory, name), { force: true });
}
