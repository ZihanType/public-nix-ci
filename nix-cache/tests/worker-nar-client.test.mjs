import test from 'node:test';
// 用本地服务验证真实 Nix 的重定向、凭据隔离及断流续传；不访问线上缓存。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('真实 Nix 跨域下载不传入口口令，断流后取得新地址并按偏移续传', {
  skip: spawnSync('nix', ['--version']).status !== 0, timeout: 30000,
}, async () => {
  const bytes = randomBytes(256 * 1024);
  const hash = 'sha256-' + createHash('sha256').update(bytes).digest('base64');
  const directory = await mkdtemp(join(tmpdir(), 'redirect-client-'));
  let storePath;
  let gateways = 0;
  const cdnCalls = [];
  const cdn = createServer((request, response) => {
    cdnCalls.push({ range: request.headers.range, authorized: Boolean(request.headers.authorization), url: request.url });
    const offset = Number(request.headers.range?.match(/^bytes=(\d+)-$/)?.[1] ?? 0);
    response.writeHead(offset ? 206 : 200, {
      'Accept-Ranges': 'bytes', 'Content-Length': bytes.length - offset,
      ...(offset ? { 'Content-Range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}),
    });
    if (cdnCalls.length === 1) {
      response.write(bytes.subarray(0, 32768));
      setTimeout(() => response.destroy(), 100);
    } else response.end(bytes.subarray(offset));
  });
  cdn.listen(0, '127.0.0.1');
  await once(cdn, 'listening');
  const gateway = createServer((request, response) => {
    if (request.headers.authorization !== 'Basic ' + Buffer.from('fixture:fixture-password').toString('base64')) {
      response.writeHead(401); response.end(); return;
    }
    gateways++;
    response.writeHead(307, {
      Location: `http://localhost:${cdn.address().port}/blob?generation=${gateways}`,
      'Cache-Control': 'private, no-store',
    });
    response.end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  function command(program, args) {
    return new Promise((resolve, reject) => {
      const process = spawn(program, args, { timeout: 20000, env: { ...globalThis.process.env, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' } });
      let stdout = '', stderr = '';
      process.stdout.on('data', value => { stdout += value; });
      process.stderr.on('data', value => { stderr += value; });
      process.on('error', reject);
      process.on('close', code => resolve({ code, stdout, stderr }));
    });
  }
  try {
    const netrc = join(directory, 'netrc');
    await writeFile(netrc, 'machine 127.0.0.1\nlogin fixture\npassword fixture-password\n', { mode: 0o600 });
    const result = await command('nix', [
      '--extra-experimental-features', 'nix-command', 'store', 'prefetch-file', '--json', '--name', 'nixcache-redirect-client-check', '--expected-hash', hash,
      '--option', 'netrc-file', netrc, '--option', 'filetransfer-retry-attempts', '2',
      '--option', 'connect-timeout', '5', `http://127.0.0.1:${gateway.address().port}/nar`,
    ]);
    assert.equal(result.code, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    storePath = output.storePath;
    assert.equal(output.hash, hash);
    assert.equal(gateways, 2);
    assert.equal(cdnCalls.length, 2);
    assert.ok(cdnCalls.every(call => !call.authorized));
    assert.equal(cdnCalls[1].range, 'bytes=32768-');
    assert.notEqual(cdnCalls[0].url, cdnCalls[1].url);
  } finally {
    gateway.closeAllConnections(); cdn.closeAllConnections();
    await Promise.all([new Promise(resolve => gateway.close(resolve)), new Promise(resolve => cdn.close(resolve))]);
    await rm(directory, { recursive: true, force: true });
    if (storePath) {
      const removed = await command('nix', ['--extra-experimental-features', 'nix-command', 'store', 'delete', storePath]);
      assert.equal(removed.code, 0, removed.stderr);
    }
  }
});
