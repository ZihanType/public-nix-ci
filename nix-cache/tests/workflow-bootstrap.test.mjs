import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = name => readFileSync(new URL('../../.github/workflows/' + name, import.meta.url), 'utf8');

test('初始化、构建、GC、统计共用固定排队锁，同次构建按发现的平台并行', () => {
  const init = read('init-nix-cache.yml');
  const build = read('build-nix-cache.yml'), gc = read('gc-nix-cache.yml'), report = read('report-nix-cache.yml');
  assert.doesNotMatch(gc, /install-nix-action|nix-installer-action/);
  for (const workflow of [init,build,gc,report,read('backup-nix-cache.yml'),read('deploy-nix-cache-worker.yml')]) {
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
  assert.match(build, /actions\/download-artifact@[\s\S]+nixcache artifact open inputs[\s\S]+checkout\.sh/);
  assert.doesNotMatch(build, /commit_sha|source_run|NIXCACHE_REVISION|NIXCACHE_LOCK_HASH|NIXCACHE_PROBE_PATH|outputs\.lock_hash/);
  assert.match(build, /build-nix-cache request=\$\{\{ github.event.client_payload.request_id \|\| github.run_id \}\}/);
  for (const workflow of [init,build,gc,report,read('backup-nix-cache.yml'),read('deploy-nix-cache-worker.yml'),read('repair-nix-cache.yml')]) {
    const versions = [...workflow.matchAll(/uses: ZihanType\/nixcache-oci\/[^@]+@(\S+)/g)];
    assert.ok(versions.length && versions.every(([,tag]) => tag === 'v13.0.4'));
  }
  assert.ok(build.includes('nixcache-oci/actions/capture@') && build.includes('nixcache-oci/actions/finish@'));
  assert.equal(build.match(/public-key: .*env.NIXCACHE_PUBLIC_KEY/g)?.length,5);
  assert.doesNotMatch(build, /track-uploads:/);
  assert.doesNotMatch(build, /prepare-cache|prepare-step|--prepare-private|nixcache-oci\/actions\/init@|nixcache init\b/);
  assert.match(build, /^  build-cache:\n    needs: validate-runtime$/m);
  assert.match(build, /report-uploads:[\s\S]+needs: \[validate-runtime, build-cache, publish-index, verify-publication\]/);
  assert.doesNotMatch(build, /unsigned:|nixcache-oci\/gc@|kind: inventory/);
  assert.match(build, /kind: metrics/);
  const validate = build.split('  build-cache:')[0];
  assert.match(validate, /uses: cachix\/install-nix-action@[\s\S]+node --test nix-cache\/tests/);
  assert.match(gc, /retention-days: '3'/);
  assert.match(gc, /cron: '17 19 \* \* \*'/);
  assert.match(gc, /max-deletions: '1000'/);
  const [collect, summary] = gc.split('\n  report-uploads:');
  assert.match(collect, /^      id-token: write$/m);
  assert.match(collect, /packages: write[\s\S]+actions\/gc@/);
  assert.match(gc, /^  NIXCACHE_METADATA_URL: https:\/\/nixcache-metadata\.[\w-]+\.workers\.dev$/m);
  assert.match(collect, /metadata-url: \$\{\{ env.NIXCACHE_METADATA_URL \}\}/);
  assert.doesNotMatch(collect, /SIGNING_KEY|CLOUDFLARE_|input-id-file/);
  assert.doesNotMatch(summary, /id-token: write/);
  assert.doesNotMatch(gc, /GH_TOKEN:|GITHUB_TOKEN:|github-token:/);
  assert.match(report, /cron: '17 20 \* \* \*'/);
  for (const workflow of [gc,report]) assert.match(workflow, /^  workflow_dispatch:/m);
  assert.doesNotMatch(report, /continue-on-error|collect-upload-metrics|needs:/);
});

test('只有手动初始化能创建私有缓存，独立汇总各次尝试的上传量', () => {
  const workflow = read('init-nix-cache.yml');
  const [init, report] = workflow.split('\n  report-uploads:');
  assert.ok(report);
  assert.equal(init.split('\non:\n')[1].split(/\n\S/)[0].trim(), 'workflow_dispatch:');
  const repo = read('build-nix-cache.yml').match(/^  NIXCACHE_REPO: .+$/m)[0];
  assert.ok(init.split('\n').includes(repo));
  assert.match(init, /NIXCACHE_REQUIRE_PRIVATE: 'true'[\s\S]*packages: write/);
  assert.doesNotMatch(workflow, /secrets\.|checkout@|install-nix-action|capture-step:|publish-step:|gc-step:/);
  const name = report.match(/^          prepare-job: (.+)$/m)?.[1];
  assert.ok(name && init.includes('    name: ' + name + '\n'));
  assert.match(init, /repo: \$\{\{ env.NIXCACHE_REPO \}\}\s+metrics: 'true'/);
  assert.match(report, /needs: init-cache\s+if: always\(\) && !cancelled\(\)[\s\S]+actions: read[\s\S]+actions\/report@[\s\S]+kind: metrics/);
  assert.doesNotMatch(report, /packages:/);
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
  const capture = findAction('capture'), finish = findAction('finish'), report = findAction('report');
  assert.ok(capture && finish && report);
  for (const step of [capture, finish]) {
    assert.match(step, /artifact-key: .*secrets.NIXCACHE_ARTIFACT_KEY/);
  }
  assert.match(capture, /input-id-file: .*runner.temp/);
  assert.match(finish, /round: .*steps.receipts.outputs.round/);
  assert.match(report, /build-prefix: Build/);
  assert.doesNotMatch(report, /publish-job:/);
  const verify = workflow.split('  verify-publication:')[1].split('  report-uploads:')[0];
  assert.match(verify,/packages: read[\s\S]+actions\/verify@/);
  assert.match(workflow, /verification:[\s\S]*default: auto\s+options: \[auto, full\]/);
  assert.match(workflow, /node nix-cache\/verification\.mjs/);
  const freeze = findAction('freeze');
  assert.ok(freeze);
  assert.match(freeze, /retry: .*steps\.finish\.outputs\.retry/);
  assert.match(freeze, /reason: .*steps\.policy\.outputs\.reason/);
  assert.match(freeze, /systems: .*env\.SYSTEMS/);
  assert.match(freeze, /round: .*steps\.receipts\.outputs\.round/);
  assert.match(freeze, /artifact-key: .*secrets.NIXCACHE_ARTIFACT_KEY/);
  assert.match(workflow, /verification: .*steps\.freeze\.outputs\.level/);
  assert.match(workflow, /complete: .*steps\.freeze\.outputs\.complete/);
  assert.match(workflow, /核对完整验收记录[\s\S]*?steps\.finish\.outputs\.retry != 'true'[\s\S]*?id: freeze[\s\S]*?汇总发布结果/);
  assert.match(verify, /^    name: 按原始快照验收缓存$/m);
  assert.match(verify, /核对原快照、探针与归档 · .*needs\.publish-index\.outputs\.verification/);
  assert.match(verify,/全平台完整验收通过\n +if: needs\.publish-index\.result == 'success' && needs\.publish-index\.outputs\.complete == 'true' && needs\.publish-index\.outputs\.verification == 'full'/);
  assert.doesNotMatch(verify, /sudo rm|inputs\.verification|verification\.mjs/);
  assert.doesNotMatch(verify,/packages: write|actions\/promote|nixcache-inputs/);
  assert.match(capture, /^          build-json: \$\{\{ runner\.temp \}\}\/build\.json$/m);
  assert.doesNotMatch(capture, /signing-key:|probe:|paths:/);
  assert.doesNotMatch(workflow, /NIXCACHE_PROBE_EXPR|actions\/promote@/);
  assert.match(finish,/metadata-url: .*NIXCACHE_METADATA_URL/);
});

test('构建失败仍可上传和验收，保护诊断、保留失败且不放宽校验', () => {
  const workflow = read('build-nix-cache.yml');
  const build = workflow.split('\n  build-cache:')[1].split('\n  publish-index:')[0];
  const publish = workflow.split('\n  publish-index:')[1].split('\n  verify-publication:')[0];
  const verify = workflow.split('\n  verify-publication:')[1].split('\n  report-uploads:')[0];
  assert.match(build,/id: build[\s\S]*continue-on-error: true[\s\S]*failed-build\.json[\s\S]*actions\/capture@/);
  assert.match(build,/actions\/capture@[\s\S]*已保存部分构建回执[\s\S]*保留原构建失败[\s\S]*run: exit 1[\s\S]*保存加密构建诊断/);
  assert.match(publish,/if: "always\(\) && needs\.validate-runtime\.result == 'success'/);
  const steps = publish.split(/^      - /m).filter(s => s.includes('nixcache-oci/actions/finish@'));
  const guard = close => steps.find(s => s.includes('close-only:') === close).match(/if: (.+)/)[1];
  assert.match(guard(false), /!cancelled\(\) && steps\.receipts\.outcome == 'success'/);
  assert.match(guard(true), /cancelled\(\) \|\| steps\.receipts\.outcome != 'success'/);
  assert.match(publish,/id-token: write/);
  assert.match(publish,/packages: read/);
  assert.doesNotMatch(publish,/NIX_SIGNING_KEY|packages: write/);
  assert.match(publish,/node nix-cache\/publication\.mjs[\s\S]*systems: .*steps\.receipts\.outputs\.systems/);
  assert.match(publish,/receipt-attempts: .*steps\.receipts\.outputs\.attempts/);
  assert.match(verify,/if: "!cancelled\(\) && needs\.publish-index\.outputs\.systems != ''"/);
  assert.match(verify,/id-token: write/);
  assert.match(verify,/round: .*needs\.publish-index\.outputs\.round/);
  assert.match(verify,/metadata-url: .*NIXCACHE_METADATA_URL/);
  assert.match(verify,/receipt-attempts: .*needs\.publish-index\.outputs\.attempts/);
  assert.match(workflow,/plan-recovery:[\s\S]*needs: .*verify-publication/);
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
  assert.match(build, /NIXCACHE_REQUIRE_PRIVATE: 'true'/);
  assert.doesNotMatch(build, /packages\/container|_refresh|37515/);
  assert.ok(build.includes('upstream: https://cache.nixos.org'));
});

test('只传递加密输入，每次重跑保留相同操作的来源', () => {
  const build = read('build-nix-cache.yml');
  assert.match(build, /nixcache artifact seal inputs[\s\S]+input\.enc[\s\S]+flake\.lock\.enc[\s\S]+retention-days: 1/);
  assert.doesNotMatch(build, /GITHUB_ENV|\.outputs\.revision|repository: ZihanType\/nix-configs/);
  assert.match(build, /private-run\.sh" build node .*build-systems\.mjs" build --live 3>&1/);
  assert.match(build, /private-run\.sh prewarm nix flake update[^\n]*\n +env -u NIXCACHE_ARTIFACT_KEY node .*input-changes\.mjs/);
  for (const file of ['gc-nix-cache.yml','report-nix-cache.yml']) {
    assert.match(read(file), /artifact-key: .*secrets.NIXCACHE_ARTIFACT_KEY/);
    assert.doesNotMatch(read(file), /packages\/container/);
  }
});

test('只有本轮目标登记后才能启用 CI 后台上传，捕获时排空，签名材料不进入构建步骤', () => {
  const workflow = read('build-nix-cache.yml');
  const job = workflow.split('\n  build-cache:')[1].split('\n  publish-index:')[0];
  const steps = job.split(/^      - /m);
  const start = steps.find(s => s.includes('operation: start'));
  assert.doesNotMatch(job,/operation: drain/);
  const register = steps.find(s => s.includes('build-systems.mjs" register'));
  const build = steps.find(s => s.includes('build-systems.mjs" build'));
  const capture = steps.find(s => s.includes('actions/capture@'));
  assert.ok(start && register && build && capture);
  const sequence = [register, start, build, capture].map(s => steps.indexOf(s));
  assert.deepEqual(sequence, [...sequence].sort((a,b) => a - b));
  assert.match(register, /private-run\.sh" register node/);
  assert.match(job, /^      id-token: write$/m);
  assert.match(job, /^      packages: write$/m);
  assert.match(start, /build-targets: .*runner.temp.*\/build-targets\.json/);
  assert.match(start, /NIXCACHE_BUILD_TARGETS_SHA256_FILE: .*runner.temp.*\/build-targets\.sha256/);
  assert.match(start, /input-id-file: .*runner.temp.*\/input-id/);
  assert.match(start, /metadata-url: .*NIXCACHE_METADATA_URL/);
  assert.match(start, /signing-key: .*secrets\.NIX_SIGNING_KEY/);
  assert.doesNotMatch(register + build + capture, /NIX_SIGNING_KEY|CLOUDFLARE/);
  assert.equal(job.match(/NIX_SIGNING_KEY/g).length,1);
});

test('普通构建不取得管理或统计凭据，用量随构建附带告警，独立盘点即使部分失败仍保存可用结果', () => {
  const [build,attached] = read('build-nix-cache.yml').split('\n  report-uploads:');
  assert.doesNotMatch(build,/CLOUDFLARE_|NIXCACHE_ANALYTICS_TOKEN/);
  assert.match(build,/operation: stop[\s\S]*nixcache-upload-build-/);
  assert.match(attached,/continue-on-error: true[\s\S]*kind: usage[\s\S]*secrets.NIXCACHE_ANALYTICS_TOKEN/);
  const daily = read('report-nix-cache.yml');
  assert.match(daily,/id-token: write[\s\S]*kind: inventory[\s\S]*metadata-url:/);
  const [inventory,analytics] = daily.split('\n  report-usage:');
  assert.doesNotMatch(inventory,/NIXCACHE_ANALYTICS_TOKEN/);
  assert.match(analytics,/kind: usage[\s\S]*secrets.NIXCACHE_ANALYTICS_TOKEN/);
  assert.doesNotMatch(analytics,/id-token:|packages:|ARTIFACT_KEY|continue-on-error|needs:/);
  assert.doesNotMatch(daily+attached,/CLOUDFLARE_API_TOKEN|packages: write/);
});

test('部署仅限 main 的独立手动工作流，预检、同轮备份、迁移和线上复核依次执行', () => {
  const deploy = read('deploy-nix-cache-worker.yml');
  assert.match(deploy, /workflow_dispatch:[\s\S]+type: boolean\s+default: false/);
  assert.match(deploy, /github.ref == 'refs\/heads\/main'/);
  assert.match(deploy, /actions: read[\s\S]+id-token: write/);
  assert.doesNotMatch(deploy, /packages:|NIX_SIGNING_KEY|PRIVATE_REPO_ACCESS_TOKEN|wrangler|checkout@/i);
  const [inspect, backup, update] = deploy.split(/      - id: (?:backup|deploy)\n/);
  assert.match(inspect, /id: inspect[\s\S]+actions\/worker@v13\.0\.4[\s\S]+operation: inspect/);
  assert.match(backup, /inputs.deploy && steps.inspect.outputs.fresh == 'false'[\s\S]+actions\/backup@/);
  assert.match(update, /inputs.deploy && .*steps.backup.outcome == 'success'[\s\S]+operation: deploy/);
  assert.match(update, /backup-id: .*steps.backup.outputs.artifact-id/);
  assert.match(update, /expected-fresh: .*steps.inspect.outputs.fresh/);
  assert.match(update, /nixcache backup --output/);
  assert.match(update, /FRESH[\s\S]*--expect-empty/);
  assert.doesNotMatch(update, /已加密备份 0 条/);
  assert.match(update, /401/);
  const build = read('build-nix-cache.yml');
  for (const key of ['NIXCACHE_PUBLIC_KEY','NIXCACHE_METADATA_URL','NIXCACHE_REPO']) {
    const value = build.split('\n').find(line => line.startsWith('  ' + key + ':'));
    for (const target of [deploy,read('gc-nix-cache.yml'),read('backup-nix-cache.yml'),read('report-nix-cache.yml')]) {
      if (target.includes('name: report-nix-cache') && key === 'NIXCACHE_PUBLIC_KEY') continue;
      assert.ok(value && target.split('\n').includes(value),key);
    }
  }
  for (const kind of ['gc', 'backup', 'deploy', 'init', 'build', 'report', 'recover']) {
    const name = kind + '-nix-cache' + (kind === 'deploy' ? '-worker' : '') + '.yml';
    if (kind !== 'deploy') assert.doesNotMatch(read(name), /CLOUDFLARE_API_TOKEN|actions\/worker@/);
    if (!['init','recover'].includes(kind)) assert.ok(deploy.includes(name + '@refs/heads/main'));
  }
});

test('上线开关关闭调度，验收阶段强制全量且不预热，初始化仅写空标记', () => {
  const init = read('init-nix-cache.yml'), build = read('build-nix-cache.yml');
  assert.match(init, /空标记/);
  assert.doesNotMatch(init, /空索引|上传时间账本|nixcache-empty/);
  for (const kind of ['build', 'init', 'gc', 'report', 'recover']) {
    const workflow = read(kind + '-nix-cache.yml');
    assert.match(workflow, /github.ref == 'refs\/heads\/main'/);
    assert.match(workflow, /vars.NIXCACHE_ROLLOUT == 'enabled'/);
  }
  assert.match(build, /vars.NIXCACHE_ROLLOUT == 'acceptance'[\s\S]+!inputs.prewarm/);
  assert.match(build, /REQUESTED_VERIFICATION: .*vars.NIXCACHE_ROLLOUT == 'acceptance' && 'full'/);
  assert.match(read('gc-nix-cache.yml'), /!cancelled\(\).*schedule.*needs.gc.result != 'skipped'/);
});

test('仅配置了恢复时刻的定时预热检查 UTC 窗口，到点才发现平台，跳过不产生回执或调度恢复', t => {
  const workflow = read('build-nix-cache.yml');
  const [before, after] = workflow.split('\n  validate-runtime:');
  const guard = before.split('\n  prewarm-window:')[1];
  assert.ok(guard);
  const enabled = "github.ref == 'refs/heads/main' && vars.NIXCACHE_ROLLOUT == 'enabled'";
  assert.ok(guard.includes("if: github.event_name == 'schedule' && " + enabled + " && vars.NIXCACHE_PREWARM_RESUME_AT != ''"));
  assert.doesNotMatch(guard, /secrets\.|checkout@|id-token:/);
  assert.match(guard, /RESUME_AT: \$\{\{ vars.NIXCACHE_PREWARM_RESUME_AT \}\}/);
  assert.match(guard, /ready: \$\{\{ steps.window.outputs.ready \}\}/);
  const validate = after.split('    steps:')[0].replace(/\s+/g, ' ');
  assert.match(validate, /needs: prewarm-window/);
  assert.ok(validate.includes("!cancelled() && (github.event_name != 'schedule' || (" + enabled +
    " && (vars.NIXCACHE_PREWARM_RESUME_AT == '' || needs.prewarm-window.outputs.ready == 'true')))"));
  for (const job of ['build-cache', 'publish-index', 'report-uploads', 'plan-recovery']) {
    const condition = workflow.split('\n  ' + job + ':')[1].split('    runs-on:')[0];
    assert.match(condition, /needs.validate-runtime.result == 'success'/, job);
  }

  // 直接执行工作流的检查步骤，只固定 Runner 时钟和临时输出文件。
  const directory = mkdtempSync(join(tmpdir(), 'prewarm-'));
  t.after(() => rmSync(directory, {recursive:true, force:true}));
  const script = guard.split('        run: |\n')[1].replace(/^          /gm, '');
  const now = Date.parse('2028-01-01T00:00:00Z');
  for (const [resume, ready] of [
    ['2028-01-01T00:00:01Z', false],
    ['2028-01-01T00:00:00Z', true],
    ['2027-12-31T23:59:59Z', true],
    ['2027-12-31T23:59:59', null],
    ['2028-01-01T08:00:00+08:00', null],
    ['2027-02-29T00:00:00Z', null],
    ['+100000-01-01T00:00:00Z', null],
    ['invalid', null],
  ]) {
    const output = join(directory, resume);
    const result = spawnSync('bash', ['-ec', script], {encoding:'utf8', env:{
      PATH:process.env.PATH, RESUME_AT:resume, GITHUB_OUTPUT:output,
      NODE_OPTIONS:'--import=data:text/javascript,' + encodeURIComponent('Date.now = () => ' + now),
    }});
    if (ready === null) {
      assert.notEqual(result.status, 0, resume);
      assert.match(result.stderr, /NIXCACHE_PREWARM_RESUME_AT/);
      assert.equal(readFileSync(output, 'utf8'), '');
      continue;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, 'utf8'), 'ready=' + ready + '\n');
  }
});
