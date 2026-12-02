// 本地只启动内存中的回环假服务，不下载 NAR、不运行真实代理或构建软件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = fileURLToPath(new URL('../proxy-session.sh', import.meta.url));
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-proxy-test-'));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'nixcache-proxy'), `#!/usr/bin/env node
const http = require('node:http');
const args = process.argv.slice(2);
if (args[args.indexOf('--listen')+1] !== '127.0.0.1') process.exit(2);
const server = http.createServer((_request, response) => response.end('StoreDir: /nix/store\\n'));
server.listen(37515, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`, { mode: 0o755 });
  const env = { ...process.env, RUNNER_TEMP: directory, NIXCACHE_SYSTEM: 'x86_64-linux', NIXCACHE_REPO: 'fixture/repo', GITHUB_TOKEN: 'fixture', PATH: bin + ':' + process.env.PATH };
  const invoke = (...args) => spawnSync('bash', [script, ...args], { env, encoding: 'utf8', timeout: 10000 });
  return { directory, invoke, close() { invoke('stop'); rmSync(directory, { recursive: true, force: true }); } };
}

test('代理会话在命令成功或失败后都停止，保留命令退出码', () => {
  const context = fixture();
  try {
    for (const status of [0, 7]) {
      const result = context.invoke('run', 'bash', '-c', `test "$NIXCACHE_PROXY_URL" = http://127.0.0.1:37515; exit ${status}`);
      assert.equal(result.status, status, result.stderr);
      assert.equal(existsSync(join(context.directory, 'nixcache-proxy-x86_64-linux.pid')), false);
    }
  } finally { context.close(); }
});

test('代理可以跨 CI step 存活，并由后续清理步骤停止', () => {
  const context = fixture();
  try {
    const started = context.invoke('start');
    assert.equal(started.status, 0, started.stderr);
    assert.equal(existsSync(join(context.directory, 'nixcache-proxy-x86_64-linux.pid')), true);
    assert.equal(context.invoke('stop').status, 0);
  } finally { context.close(); }
});

test('批量元数据和闭包下载拒绝线上 Worker 地址', () => {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-routing-test-'));
  try {
    const closure = join(directory, 'closure.json');
    writeFileSync(closure, JSON.stringify({ paths: [] }));
    const env = { ...process.env, NIXCACHE_PROXY_URL: 'https://nixcache.example.workers.dev', NIXCACHE_CLOSURE_FILE: closure };
    const metadata = spawnSync(process.execPath, [fileURLToPath(new URL('../probe-proxy-metadata.mjs', import.meta.url))], { env, encoding: 'utf8' });
    assert.notEqual(metadata.status, 0);
    assert.match(metadata.stderr, /127\.0\.0\.1/);
    const download = spawnSync('bash', [fileURLToPath(new URL('../download-closure.sh', import.meta.url))], { env, encoding: 'utf8' });
    assert.notEqual(download.status, 0);
    assert.match(download.stderr, /回环代理/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
