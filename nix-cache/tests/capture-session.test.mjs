// 通过真实 shell 调用和假 CLI 回执复现 GHCR 断连，不运行 Nix 构建或上传。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const script = fileURLToPath(new URL('../capture-session.sh', import.meta.url));
function run(mode, paths) {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-capture-test-'));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const receipt = join(directory, 'receipt.json');
  writeFileSync(receipt, JSON.stringify({ stats: { built_paths: 23, uploaded_blobs: 23 }, new_entries: {} }));
  const pathsFile = join(directory, 'capture-paths');
  if (paths) writeFileSync(pathsFile, paths.join('\n') + '\n');
  writeFileSync(join(bin, 'nixcache-builder'), `#!/usr/bin/env node
const fs = require('node:fs');
const root = process.env.RUNNER_TEMP;
const countFile = root + '/calls';
const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile)) + 1 : 1;
fs.writeFileSync(countFile, String(count));
if (!process.env.NIXCACHE_UPLOAD_JOURNAL) process.exit(43);
fs.writeFileSync(process.env.NIXCACHE_UPLOAD_JOURNAL, JSON.stringify({event:'journal',version:1}) + '\\n' + JSON.stringify({event:'begin',id:'request'}) + '\\n' + JSON.stringify({event:'end',id:'request',body_bytes:1024}) + '\\n');
if (process.argv.slice(2, 4).join(' ') !== 'session capture') process.exit(40);
fs.writeFileSync(root + '/arguments', JSON.stringify(process.argv.slice(4)));
if (fs.existsSync(process.env.NIXCACHE_OUTPUT_RECEIPT)) process.exit(41);
if ((fs.statSync(process.env.NIXCACHE_SIGNING_KEY_FILE).mode & 511) !== 384) process.exit(42);
const mode = process.env.FIXTURE_MODE;
if (mode === 'exit' && count === 1) {
  console.error('Network connection failed to endpoint');
  process.exit(7);
}
const incomplete = mode === 'permanent' || mode === 'persistent' || mode === 'invalid' || (mode === 'partial' && count === 1);
const uploaded = incomplete ? 22 : 23;
fs.writeFileSync(process.env.NIXCACHE_OUTPUT_RECEIPT, JSON.stringify({
  stats: { built_paths: 23, uploaded_blobs: uploaded },
  new_entries: Object.fromEntries(Array.from({ length: mode === 'corrupt' ? 22 : uploaded }, (_, i) => [i, {}])),
}));
if (incomplete) console.error(mode === 'permanent' ? '403 Forbidden' : mode === 'invalid' ? 'Invalid metadata for blob sha256:aa522ff' : 'Failed to export & upload: Network connection failed to endpoint');
// 复现上游真实行为：部分上传失败，进程退出码仍为 0。
process.exit(0);
`, { mode: 0o755 });
  writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\nprintf "%s\\n" "$1" >> "$RUNNER_TEMP/delays"\n', { mode: 0o755 });
  try {
    const result = spawnSync('bash', [script], {
      env: { ...process.env, PATH: bin + ':' + process.env.PATH, RUNNER_TEMP: directory, NIXCACHE_SYSTEM: 'x86_64-linux', NIXCACHE_OUTPUT_RECEIPT: receipt, NIXCACHE_UPLOAD_JOURNAL_DIR: join(directory, 'uploads'), NIX_SIGNING_KEY: 'fixture-key', FIXTURE_MODE: mode, NIXCACHE_CAPTURE_PATHS_FILE: paths ? pathsFile : '' },
      encoding: 'utf8', timeout: 10000,
    });
    return {
      ...result,
      arguments: JSON.parse(readFileSync(join(directory, 'arguments'), 'utf8')),
      calls: Number(readFileSync(join(directory, 'calls'), 'utf8')),
      delays: existsSync(join(directory, 'delays')) ? readFileSync(join(directory, 'delays'), 'utf8').trim().split('\n').map(Number) : [],
      receipt: existsSync(receipt) ? JSON.parse(readFileSync(receipt, 'utf8')) : null,
      journals: readdirSync(join(directory, 'uploads')).sort(),
      keyRemains: readdirSync(directory).some(name => name.startsWith('nixcache-signing-key.')),
    };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('GHCR 部分上传失败但 CLI 返回 0 时，根据回执重试至完整', () => {
  const result = run('partial');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls, 2);
  assert.deepEqual(result.journals, ['capture-1.jsonl', 'capture-2.jsonl']);
  assert.equal(result.receipt.stats.uploaded_blobs, 23);
  assert.deepEqual(result.delays, [2]);
  assert.equal(result.keyRemains, false);
});
test('持续断连最多执行三次，最终拒绝部分回执并清理签名密钥', () => {
  const result = run('persistent');
  assert.notEqual(result.status, 0);
  assert.equal(result.calls, 3);
  assert.deepEqual(result.delays, [2, 4]);
  assert.equal(result.receipt.stats.uploaded_blobs, 22);
  assert.equal(result.keyRemains, false);
});
test('网络错误导致 CLI 非零退出时仍能恢复，不能误用旧回执', () => {
  const result = run('exit');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls, 2);
});
test('权限错误不重试，完整上传只执行一次', () => {
  const denied = run('permanent');
  assert.notEqual(denied.status, 0);
  assert.equal(denied.calls, 1);
  assert.deepEqual(denied.delays, []);
  const complete = run('complete');
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(complete.calls, 1);
  assert.equal(complete.keyRemains, false);
});
test('损坏回执或散列中的状态码数字不能被误判为临时网络错误', () => {
  for (const mode of ['invalid', 'corrupt']) {
    const result = run(mode);
    assert.notEqual(result.status, 0);
    assert.equal(result.calls, 1);
    assert.deepEqual(result.delays, []);
  }
});

test('完整捕获清单以独立显式参数传递，保留符号链接产物的原始路径', () => {
  const paths = [
    '/nix/store/8r7ngr4y927z2pnxgnw4bjqkzl5pbcvv-pkg-config-wrapper-0.29.2-man',
    '/nix/store/6k839z3qzy5g0ykcjrrhikb5yy4q2ddy-nix-2.35.6-man',
  ];
  const result = run('complete', paths);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.arguments, paths);
  assert.equal(result.keyRemains, false);
});
