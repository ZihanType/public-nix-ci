import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('构建、GC、统计整体共用固定排队锁，同次构建按发现的平台并行', () => {
  const read = name => readFileSync(new URL('../../.github/workflows/' + name, import.meta.url), 'utf8');
  const build = read('build-nix-cache.yml'), gc = read('gc-nix-cache.yml'), report = read('report-nix-cache.yml');
  for (const workflow of [build,gc,report]) {
    const concurrency = workflow.match(/^concurrency:\n((?:  .+\n)+)/m)?.[1];
    assert.match(concurrency ?? '', /^  group: nixcache-operations$/m);
    assert.match(concurrency, /^  queue: max$/m);
    assert.match(concurrency, /^  cancel-in-progress: false$/m);
    assert.doesNotMatch(workflow, /^    concurrency:/m, '子任务不能与父工作流重复获取同一锁');
  }
  assert.match(build, /fail-fast: false[\s\S]*matrix:[\s\S]*target: .*fromJSON\(needs.validate-runtime.outputs.targets\)/);
  assert.doesNotMatch(build, /Avalon|work-ubuntu|for system in aarch64-darwin/);
  assert.equal(build.match(/nix flake update --flake/g)?.length, 1);
  assert.ok(build.indexOf('nix flake update --flake') < build.indexOf('build-systems.mjs plan'));
  assert.match(build, /ref: .*needs.validate-runtime.outputs.revision/);
  assert.ok(build.indexOf('check-promotion.mjs') > 0 && build.indexOf('check-promotion.mjs') < build.indexOf('nixcache-builder promote'));
  assert.doesNotMatch(build, /nixcache-oci\/gc@|node nix-cache\/cache-size\.mjs/);
  assert.match(build, /node nix-cache\/upload-report\.mjs/);
  assert.match(gc, /cron: '17 19 \* \* \*'/);
  assert.match(gc, /max-deletions: '1000'/);
  assert.match(report, /cron: '17 20 \* \* \*'/);
  for (const workflow of [gc,report]) assert.match(workflow, /^  workflow_dispatch:/m);
  assert.doesNotMatch(report, /continue-on-error|collect-upload-metrics|needs:/);
  assert.match(report, /if: always\(\)/);
});

test('安装代理工具前，Nix 不能请求尚未启动的回环缓存', async () => {
  const workflow = readFileSync(new URL('../../.github/workflows/build-nix-cache.yml', import.meta.url), 'utf8');
  const build = workflow.split('\n  build-cache:')[1].split('\n  publish-index:')[0];
  // 缓存地址可以来自任务级环境变量，检查范围要覆盖代理启动前的配置。
  const beforeProxy = build.split('      - name: 启动 Runner 内的 GHCR 读取代理')[0];
  assert.match(beforeProxy, /extra-substituters = .+/);
  const loopback = beforeProxy.match(/http:\/\/127\.0\.0\.1:\d+/g) ?? [];

  // 使用已关闭的临时端口复现安装阶段的真实 HTTP 连接拒绝，不访问任何线上缓存。
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const refused = [];
  for (const source of loopback) {
    try {
      await fetch(source.replace(/:\d+$/, ':' + port) + '/nix-cache-info');
    } catch (error) {
      assert.equal(error.cause?.code, 'ECONNREFUSED');
      refused.push(source + '/nix-cache-info: Could not connect to server');
    }
  }
  assert.deepEqual(refused, [], '安装工具时代理尚未启动，不应把它配置成可用缓存');
});

test('代理就绪后才把回环缓存传给后续步骤，保留既有 NIX_CONFIG', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/build-nix-cache.yml', import.meta.url), 'utf8');
  const start = workflow.indexOf('      - name: 启动 Runner 内的 GHCR 读取代理');
  const enable = workflow.indexOf('      - name: 启用已就绪的 GHCR 缓存');
  assert.ok(start > 0 && enable > start);
  const block = workflow.slice(enable).split('\n      - name:')[0];
  const script = block.split('        run: |\n')[1].split('\n').map(line => line.replace(/^          /, '')).join('\n');
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-bootstrap-test-'));
  try {
    const output = join(directory, 'github-env');
    const result = spawnSync('bash', ['-c', script], { env: { ...process.env, GITHUB_ENV: output, NIX_CONFIG: 'max-jobs = 1\nkeep-outputs = false' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const lines = readFileSync(output, 'utf8').trim().split('\n');
    const marker = lines[0].split('<<')[1];
    assert.equal(lines.pop(), marker);
    assert.deepEqual(lines.slice(1), ['max-jobs = 1', 'keep-outputs = false', 'extra-substituters = http://127.0.0.1:37515', 'connect-timeout = 120']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
