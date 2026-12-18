import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const read = name => readFileSync(new URL('../../.github/workflows/' + name, import.meta.url), 'utf8');

test('网关离线构建按核心、下载模式和工具链隔离缓存，只交付已验证的部署目录', () => {
  const workflow = read('deploy-nix-cache-worker.yml');
  const [build, deploy] = workflow.split('  deploy-worker:');
  assert.doesNotMatch(build, /secrets\.|CLOUDFLARE_API_TOKEN|ensure-subdomain/);
  assert.match(build, /key: .*inputs\.nar_delivery.*worker-core\.outputs\.digest.*config\.ts.*package\*\.json/);
  assert.match(build, /npm run build[\s\S]+cf deploy --prebuilt --dry-run[\s\S]+cf dev /);
  assert.match(build, /upload-artifact@[\s\S]+path: nix-cache\/\.cloudflare\/output\/v1\//);
  assert.match(deploy, /if: inputs\.deploy[\s\S]+download-artifact@[\s\S]+path: nix-cache\/\.cloudflare\/output\/v1/);
  assert.doesNotMatch(deploy, /npm run build|cf build/);
});

test('切换 Worker 前须用线上只读令牌确认私有包和两端签名探针，切换后仍需真实下载', () => {
  const workflow = read('deploy-nix-cache-worker.yml');
  const [deploy, verify] = workflow.split('  deploy-worker:')[1].split('  verify-reader:');
  const [before, publish] = deploy.split('cf deploy --prebuilt --no-provision --secrets-file');
  assert.ok(publish && verify);
  assert.match(before, /uses: ZihanType\/nixcache-oci\/actions\/install@/);
  assert.match(before, /GH_TOKEN: \$\{\{ secrets\.NIXCACHE_GHCR_READ_TOKEN \}\}/);
  assert.match(before, /\.env\.NIXCACHE_REPO\.value == \$repo/);
  assert.match(before, /\.env\.NIXCACHE_NAR_DELIVERY\.value == \$delivery/);
  assert.match(before, /nixcache probe[\s\S]*node ensure-subdomain\.mjs[\s\S]*umask 077/);
  assert.match(before, /gh api .*\.visibility[\s\S]+test "\$visibility" = private/);
  assert.match(before, /for system in aarch64-darwin x86_64-linux; do[\s\S]+nixcache probe --system "\$system"[\s\S]+--max-bytes 65536/);
  assert.doesNotMatch(before, /continue-on-error|\|\| true/);
  assert.match(verify, /needs: deploy-worker[\s\S]+nix copy[\s\S]+nix store verify/);
});

test('构建、GC、统计整体共用固定排队锁，同次构建按发现的平台并行', () => {
  const build = read('build-nix-cache.yml'), gc = read('gc-nix-cache.yml'), report = read('report-nix-cache.yml');
  assert.doesNotMatch(gc, /install-nix-action|nix-installer-action/);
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
  for (const workflow of [build,gc,report,read('deploy-nix-cache-worker.yml')]) {
    const versions = [...workflow.matchAll(/uses: ZihanType\/nixcache-oci\/[^@]+@(\S+)/g)];
    assert.ok(versions.length && versions.every(([,tag]) => tag === 'v4.0.0'));
  }
  assert.ok(build.includes('nixcache-oci/actions/capture@') && build.includes('nixcache-oci/actions/promote@'));
  assert.equal(build.match(/public-key: .*env.NIXCACHE_PUBLIC_KEY/g)?.length,4);
  assert.doesNotMatch(build, /track-uploads:/);
  assert.match(build, /prepare-cache:[\s\S]+capture --prepare-private[\s\S]+build-cache:\s+needs: \[validate-runtime, prepare-cache\]/);
  assert.doesNotMatch(build, /unsigned:|nixcache-oci\/gc@|kind: inventory/);
  assert.match(build, /kind: metrics/);
  const validate = build.split('  prepare-cache:')[0];
  assert.match(validate, /uses: cachix\/install-nix-action@[\s\S]+node --test nix-cache\/tests/);
  const prepare = build.split('  prepare-cache:')[1].split('  build-cache:')[0];
  const name = build.match(/^          prepare-step: (.+)$/m)?.[1];
  assert.ok(name && prepare.includes('      - name: ' + name + '\n'));
  assert.match(prepare, /NIXCACHE_UPLOAD_JOURNAL: .*\/prepare\.jsonl/);
  assert.match(prepare, /if: always\(\)[\s\S]+name: nixcache-upload-prepare-attempt-.*github\.run_attempt[\s\S]+path: .*\/prepare\.jsonl/);
  assert.match(gc, /retention-days: '3'/);
  assert.match(gc, /cron: '17 19 \* \* \*'/);
  assert.match(gc, /max-deletions: '1000'/);
  assert.match(report, /cron: '17 20 \* \* \*'/);
  for (const workflow of [gc,report]) assert.match(workflow, /^  workflow_dispatch:/m);
  assert.doesNotMatch(report, /continue-on-error|collect-upload-metrics|needs:/);
});

test('只读占用统计为历史对象和最终复核预留请求及时间，上传计量沿用默认设置', () => {
  const report = read('report-nix-cache.yml');
  // 49569654495 在第 26 分钟耗尽 30000 次请求，工作流为两项上限预留一倍余量。
  assert.match(report, /^          kind: inventory$/m);
  assert.match(report, /^          request-budget: '60000'$/m);
  assert.match(report, /^    timeout-minutes: 60$/m);
  assert.match(report, /^      packages: read$/m);
  for (const name of ['build-nix-cache.yml', 'gc-nix-cache.yml']) {
    assert.doesNotMatch(read(name), /request-budget:/);
  }
});

test('从本轮构建结果捕获运行时闭包和已实现的构建依赖', () => {
  const workflow = read('build-nix-cache.yml');
  const steps = workflow.split(/^      - /m);
  const findAction = action => steps.find(step => step.includes('uses: ZihanType/nixcache-oci/actions/' + action + '@'));
  const capture = findAction('capture'), promote = findAction('promote'), report = findAction('report');
  assert.ok(capture && promote && report);
  for (const [step, key] of [[capture, 'capture-step'], [promote, 'publish-step']]) {
    assert.match(step, /^          input-id: \$\{\{ env\.NIXCACHE_REVISION \}\}-\$\{\{ env\.NIXCACHE_LOCK_HASH \}\}$/m);
    const name = step.match(/^name: (.+)$/m)?.[1];
    assert.ok(name && report.split('\n').includes('          ' + key + ': ' + name));
  }
  assert.match(capture, /^          build-json: \$\{\{ runner\.temp \}\}\/build\.json$/m);
  assert.match(capture, /^          capture-mode: build-closure$/m);
  assert.match(capture, /^          check-official-cache: 'true'$/m);
  assert.match(capture, /^          probe: \$\{\{ env\.NIXCACHE_PROBE_PATH \}\}$/m);
});

test('安装代理工具前，Nix 不能请求尚未启动的回环缓存', async () => {
  const workflow = read('build-nix-cache.yml');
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

test('私有任务仅在代理就绪后构建，失败时仍清理代理', () => {
  const build = read('build-nix-cache.yml');
  assert.match(build, /operation: start[\s\S]+build-systems\.mjs" build[\s\S]+if: always\(\) && steps.ghcr-proxy.outcome == 'success'[\s\S]+operation: stop/);
  assert.ok(build.indexOf('确认上传目标为私有') < build.indexOf('nixcache-oci/actions/capture@'));
  assert.ok(build.includes('upstream: https://cache.nixos.org'));
});
