import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const read = name => readFileSync(new URL('../../.github/workflows/' + name, import.meta.url), 'utf8');

test('初始化、构建、GC、统计共用固定排队锁，同次构建按发现的平台并行', () => {
  const init = read('init-nix-cache.yml');
  const build = read('build-nix-cache.yml'), gc = read('gc-nix-cache.yml'), report = read('report-nix-cache.yml');
  assert.doesNotMatch(gc, /install-nix-action|nix-installer-action/);
  for (const workflow of [init,build,gc,report,read('rebuild-nix-cache.yml')]) {
    const concurrency = workflow.match(/^concurrency:\n((?:  .+\n)+)/m)?.[1];
    assert.match(concurrency ?? '', /^  group: nixcache-operations$/m);
    assert.match(concurrency, /^  queue: max$/m);
    assert.match(concurrency, /^  cancel-in-progress: false$/m);
    assert.doesNotMatch(workflow, /^    concurrency:/m, '子任务不能与父工作流重复获取同一锁');
  }
  assert.match(build, /fail-fast: false[\s\S]*matrix:[\s\S]*target: .*fromJSON\(needs.validate-runtime.outputs.targets\)/);
  assert.doesNotMatch(build, /Avalon|work-ubuntu|for system in aarch64-darwin/);
  assert.equal(build.match(/nixcache ci source prewarm/g)?.length, 1);
  assert.ok(build.indexOf('nixcache ci source prewarm') < build.indexOf('nixcache ci source plan'));
  assert.match(build, /nixcache download-inputs[\s\S]+--sealed-diagnostic-output[\s\S]+nixcache ci source checkout/);
  assert.doesNotMatch(build, /commit_sha|source_run|NIXCACHE_REVISION|NIXCACHE_LOCK_HASH|NIXCACHE_PROBE_PATH|outputs\.lock_hash/);
  assert.match(build, /build-nix-cache request=\$\{\{ github.event.client_payload.request_id \|\| github.run_id \}\}/);
  for (const workflow of [init,build,gc,report,read('rebuild-nix-cache.yml'),read('repair-nix-cache.yml')]) {
    const versions = [...workflow.matchAll(/uses: ZihanType\/nixcache-oci\/[^@]+@(\S+)/g)];
    assert.ok(versions.length && versions.every(([,tag]) => tag === 'v20.0.1'));
  }
  const darwin = build.split('在 Darwin 缓存构建中验证发行件')[1].split('      - name:')[0];
  for (const option of ['--input-dir', '--output-dir', '--artifact-key-file', '--non-interactive']) {
    assert.ok(darwin.includes(option), option);
  }
  assert.doesNotMatch(darwin, /--(?:backup|artifact-key-stored|allow-dialog)\b/);
  assert.match(darwin, /nixcache proxy --help .*--non-interactive/);
  assert.match(darwin, /nixcache artifact decrypt --help[\s\S]+nixcache report --help/);
  assert.ok(build.includes('nixcache-oci/actions/capture@') && build.includes('nixcache-oci/actions/finish@'));
  assert.equal(build.match(/public-key: .*env.CACHE_PUBLIC_KEY/g)?.length,4);
  assert.doesNotMatch(build, /track-uploads:/);
  assert.doesNotMatch(build, /prepare-cache|prepare-step|--prepare-private|nixcache-oci\/actions\/init@|nixcache init\b/);
  assert.match(build, /^  build-cache:\n    needs: validate-runtime$/m);
  const uploads = build.split('  report-uploads:')[1].split('  plan-recovery:')[0];
  assert.match(uploads, /needs: \[validate-runtime, build-cache, publish-index\]/);
  assert.doesNotMatch(uploads, /needs: .*verify-publication|VERIFY_TIME|CLOUDFLARE|ANALYTICS|kind: usage|packages:/);
  assert.match(uploads, /artifact-key: .*NIXCACHE_ARTIFACT_KEY/);
  assert.match(build, /artifact seal metrics [^\n]+stream\.jsonl[^\n]+metrics\.enc/);
  assert.match(build, /nixcache-upload-build-.*\n +path: .*metrics\.enc/);
  assert.doesNotMatch(build, /path: .*stream\.jsonl/);
  assert.doesNotMatch(build, /unsigned:|nixcache-oci\/gc@|kind: inventory/);
  assert.match(build, /kind: metrics/);
  const validate = build.split('  build-cache:')[0];
  assert.match(validate, /uses: cachix\/install-nix-action@[\s\S]+node --test nix-cache\/tests/);
  assert.match(gc, /^          retention-days: '3'$/m);
  assert.match(gc, /^          snapshot-retention-days: '3'$/m);
  assert.match(gc, /cron: '17 19 \* \* \*'/);
  assert.match(gc, /max-deletions: '1000'/);
  const [collect, summary] = gc.split('\n  report-uploads:');
  assert.doesNotMatch(gc, /id-token|metadata-url|NIXCACHE_METADATA_URL|actions\/backup@/);
  assert.match(collect, /packages: write[\s\S]+actions\/gc@/);
  assert.match(collect, /public-key: .*env.CACHE_PUBLIC_KEY/);
  assert.doesNotMatch(collect, /SIGNING_KEY|CLOUDFLARE_|input-id-file/);
  assert.doesNotMatch(summary, /id-token: write/);
  assert.match(collect,/mode: apply/);
  assert.equal(gc.match(/github-token: .*github.token/g)?.length,2);
  assert.match(report, /cron: '17 20 \* \* \*'/);
  for (const workflow of [gc,report]) assert.match(workflow, /^  workflow_dispatch:/m);
  assert.doesNotMatch(report, /continue-on-error|collect-upload-metrics|needs:/);
});

test('只有手动初始化能创建私有缓存，独立汇总各次尝试的上传量', () => {
  const workflow = read('init-nix-cache.yml');
  const [init, report] = workflow.split('\n  report-uploads:');
  assert.ok(report);
  assert.equal(init.split('\non:\n')[1].split(/\n\S/)[0].trim(), 'workflow_dispatch:');
  const repo = read('build-nix-cache.yml').match(/^  CACHE_REPO: .+$/m)[0];
  assert.ok(init.split('\n').includes(repo));
  assert.match(init, /packages: write/);
  assert.doesNotMatch(workflow, /secrets\.|checkout@|install-nix-action|capture-step:|publish-step:|gc-step:/);
  const name = report.match(/^          prepare-job: (.+)$/m)?.[1];
  assert.ok(name && init.includes('    name: ' + name + '\n'));
  assert.match(init, /repo: \$\{\{ env.CACHE_REPO \}\}[\s\S]*public-key: .*CACHE_PUBLIC_KEY[\s\S]*metrics: 'true'/);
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
  assert.match(finish, /round: .*needs.select-publication.outputs.round/);
  assert.match(report, /build-prefix: Build/);
  assert.match(report, /prewarm: .*env.PREWARM/);
  assert.match(report, /publish-job: 核对平台回执并统一发布/);
  assert.match(report, /round: .*needs\.publish-index\.outputs\.round/);
  assert.match(report, /receipt-attempts: .*needs\.publish-index\.outputs\.attempts/);
  assert.match(report, /public-key: .*CACHE_PUBLIC_KEY/);
  const verify = workflow.split('  verify-publication:')[1].split('  report-uploads:')[0];
  assert.match(verify,/nixcache-verification-attempt-.*\n +path: .*verify-timing\.json/);
  assert.match(workflow,/nixcache ci select[\s\S]*nixcache stage .*publication start/);
  assert.match(verify,/packages: read[\s\S]+actions\/verify@/);
  assert.match(workflow, /verification:[\s\S]*default: auto\s+options: \[auto, full\]/);
  assert.match(workflow, /node nix-cache\/verification\.mjs/);
  assert.equal(findAction('freeze'),undefined);
  assert.match(finish, /level: .*needs\.select-publication\.outputs\.level/);
  assert.match(finish, /systems: .*env\.SYSTEMS/);
  assert.match(finish, /input-attempt: .*needs\.validate-runtime\.outputs\.input-attempt/);
  assert.match(workflow, /verification: .*steps\.finish\.outputs\.level/);
  assert.match(workflow, /complete: .*steps\.finish\.outputs\.complete/);
  assert.match(workflow, /核对完整验收记录[\s\S]*?id: finish[\s\S]*?汇总发布结果/);
  assert.match(verify, /^    name: verify-publication · 按原始快照验收缓存$/m);
  assert.match(verify, /核对原快照、探针与归档 · .*needs\.publish-index\.outputs\.verification/);
  assert.match(verify,/全平台完整验收通过 · GHCR\n +id: verified-full\n +if: needs\.publish-index\.result == 'success' && needs\.publish-index\.outputs\.complete == 'true' && needs\.publish-index\.outputs\.verification == 'full'/);
  assert.doesNotMatch(verify, /sudo rm|inputs\.verification|verification\.mjs/);
  assert.doesNotMatch(verify,/packages: write|actions\/promote|nixcache-inputs/);
  assert.match(capture, /^          build-json: .*steps\.build\.outcome .*'build\.json' .*'failed-build\.json'/m);
  assert.doesNotMatch(capture, /signing-key:|probe:|paths:/);
  assert.doesNotMatch(workflow, /NIXCACHE_PROBE_EXPR|actions\/promote@/);
  assert.doesNotMatch(finish,/metadata-url:/);
});

test('构建失败仍可上传和验收，保护诊断、保留失败且不放宽校验', () => {
  const workflow = read('build-nix-cache.yml');
  const build = workflow.split('\n  build-cache:')[1].split('\n  publish-index:')[0];
  const publish = workflow.split('\n  publish-index:')[1].split('\n  verify-publication:')[0];
  const verify = workflow.split('\n  verify-publication:')[1].split('\n  report-uploads:')[0];
  assert.match(build,/id: build[\s\S]*continue-on-error: true[\s\S]*failure-ready[\s\S]*if-no-files-found: error[\s\S]*actions\/capture@[\s\S]*failed-build\.json/);
  assert.match(build,/actions\/capture@[\s\S]*保留原构建失败[\s\S]*nixcache ci outcome[\s\S]*!cancelled\(\) && steps.outcome.outputs.result[\s\S]*保存加密构建诊断/);
  assert.match(publish,/if: "always\(\) && needs\.validate-runtime\.result == 'success'/);
  const steps = publish.split(/^      - /m).filter(s => s.includes('nixcache-oci/actions/finish@'));
  assert.equal(steps.length,1);
  assert.match(steps[0], /success\(\) && !cancelled\(\) && needs\.select-publication\.result == 'success' && needs\.select-publication\.outputs\.systems != ''/);
  assert.match(publish,/packages: write/);
  assert.doesNotMatch(publish+verify,/NIX_SIGNING_KEY|id-token:|metadata-url:|NIXCACHE_METADATA_URL|close-only:/);
  const select=workflow.split('\n  select-publication:')[1].split('\n  publish-index:')[0];
  assert.match(select,/nixcache ci select[\s\S]*node nix-cache\/verification\.mjs/);
  assert.doesNotMatch(select,/packages: write|actions: write/);
  assert.doesNotMatch(publish,/checkout@|node nix-cache/);
  assert.match(publish,/systems: .*env\.SYSTEMS/);
  const job = publish.match(/^    name: (.+)$/m)[1];
  assert.equal(steps[0].match(/^          publish-job: (.+)$/m)[1],job);
  assert.match(publish,/receipt-attempts: .*needs\.select-publication\.outputs\.attempts/);
  assert.match(verify,/if: "!cancelled\(\) && needs\.publish-index\.outputs\.systems != ''"/);
  assert.match(verify,/round: .*needs\.publish-index\.outputs\.round/);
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

test('预加载和等待就绪可独立交付诊断，关闭代理补交尚未交付的诊断', () => {
  const steps = read('build-nix-cache.yml').split('\n      - ').filter(step => step.includes('/actions/proxy@'));
  assert.deepEqual(steps.map(step => step.match(/operation: (\w+)/)[1]), ['preload','ready','stop']);
  for (const step of steps) {
    assert.match(step, /artifact-key: .*secrets\.NIXCACHE_ARTIFACT_KEY/);
    assert.match(step, /repo: .*env\.CACHE_REPO/);
    assert.match(step, /system: .*env\.BUILD_SYSTEM/);
  }
  assert.doesNotMatch(steps[1], /signing-key:|github-token:/);
  assert.doesNotMatch(steps[2], /signing-key:|github-token:/);
});

test('私有任务仅在代理就绪后构建，失败时仍清理代理', () => {
  const build = read('build-nix-cache.yml');
  assert.match(build, /operation: ready[\s\S]+nixcache build[\s\S]+if: always\(\) && steps.ghcr-proxy.outcome == 'success'[\s\S]+operation: stop/);
  assert.match(build,/BUILD_SESSION: .*steps.ready.outputs.build-session/);
  assert.match(build,/PROXY_PORT: .*steps.ready.outputs.port/);
  assert.match(build,/build-session: .*steps.ready.outputs.build-session/);
  assert.doesNotMatch(build, /packages\/container|_refresh|37515/);
  assert.ok(build.includes('upstream: https://cache.nixos.org'));
});

test('只传递加密输入，每次重跑保留相同操作的来源', () => {
  const build = read('build-nix-cache.yml');
  assert.match(build, /nixcache artifact seal inputs[\s\S]+input\.enc[\s\S]+flake\.lock\.enc[\s\S]+retention-days: 2/);
  assert.doesNotMatch(build.split('  build-cache:')[0],/overwrite: true/);
  assert.ok(build.includes('name: nixcache-inputs-attempt-${{ github.run_attempt }}'));
  assert.ok(build.includes('INPUT_ATTEMPT: ${{ needs.validate-runtime.outputs.input-attempt }}'));
  assert.doesNotMatch(build, /GITHUB_ENV|\.outputs\.revision|repository: ZihanType\/nix-configs/);
  assert.match(build, /nixcache build[\s\S]*--build-session .*--proxy-port [\s\S]*--result-file/);
  assert.match(build, /nixcache ci source prewarm[\s\S]*--sealed-diagnostic-output .*prewarm-diagnostic\.enc/);
  assert.doesNotMatch(build, /before\.lock|input-changes\.mjs|--original-lock/);
  assert.match(build, /id: plan-diagnostic\s+if: always\(\)[\s\S]*prewarm-diagnostic\.enc[\s\S]*build-diagnostic\.enc/);
  assert.match(build, /ci source plan --attribute ci\.builds --target-depth 2/);
  assert.match(build, /ci source register --attribute ci\.builds --target-depth 2/);
  for (const file of ['gc-nix-cache.yml','report-nix-cache.yml']) {
    assert.match(read(file), /artifact-key: .*secrets.NIXCACHE_ARTIFACT_KEY/);
    assert.doesNotMatch(read(file), /packages\/container/);
  }
});

test('只有本轮目标登记后才能启用 CI 后台上传，捕获时排空，签名材料不进入构建步骤', () => {
  const workflow = read('build-nix-cache.yml');
  const job = workflow.split('\n  build-cache:')[1].split('\n  publish-index:')[0];
  const steps = job.split(/^      - /m);
  const start = steps.find(s => s.includes('operation: preload'));
  const ready = steps.find(s => s.includes('operation: ready'));
  assert.doesNotMatch(job,/operation: drain/);
  const register = steps.find(s => s.includes('nixcache ci source register'));
  const build = steps.find(s => s.includes('nixcache build --repo'));
  const capture = steps.find(s => s.includes('actions/capture@'));
  assert.ok(start && register && ready && build && capture);
  const sequence = [start, register, ready, build, capture].map(s => steps.indexOf(s));
  assert.deepEqual(sequence, [...sequence].sort((a,b) => a - b));
  assert.match(register, /nixcache ci source register/);
  assert.doesNotMatch(workflow.split("\n  validate-runtime:")[0] + job, /id-token:|metadata-url:|NIXCACHE_METADATA_URL|REUSE_MODE/);
  assert.match(job, /^      packages: write$/m);
  assert.match(start, /system: .*env.BUILD_SYSTEM/);
  assert.match(start, /build-targets: .*runner.temp.*\/build-targets\.json/);
  assert.match(start, /build-targets-sha256-file: .*runner.temp.*\/build-targets\.sha256/);
  assert.match(start, /input-id-file: .*runner.temp.*\/input-id/);
  assert.match(ready, /build-targets: .*runner.temp.*\/build-targets\.json/);
  assert.match(start, /signing-key: .*secrets\.NIX_SIGNING_KEY/);
  assert.doesNotMatch(register + ready + build + capture, /NIX_SIGNING_KEY|CLOUDFLARE|GITHUB_TOKEN/);
  assert.equal(job.match(/NIX_SIGNING_KEY/g).length,1);
});

test('上传计量失败只告警，独立盘点只读 GHCR 并核对生产公钥', () => {
  const [build,attached] = read('build-nix-cache.yml').split('\n  report-uploads:');
  assert.match(build,/operation: stop[\s\S]*nixcache-upload-build-/);
  assert.match(attached,/continue-on-error: true[\s\S]*kind: metrics/);
  const daily = read('report-nix-cache.yml');
  assert.match(daily,/packages: read[\s\S]*kind: inventory/);
  assert.match(daily,/public-key: .*env\.CACHE_PUBLIC_KEY/);
  assert.doesNotMatch(daily+attached,/packages: write|kind: usage|id-token:|metadata-url:|CLOUDFLARE|NIXCACHE_ANALYTICS_TOKEN/);
});

test('日常作业共用生产目标和信任配置，不读取外部元数据服务或管理凭据', () => {
  const build = read('build-nix-cache.yml');
  for (const kind of ['build','gc','rebuild','report','repair','init','recover','time']) {
    const source = read(kind+'-nix-cache.yml');
    assert.doesNotMatch(source, /id-token:|METADATA_URL|D1_ID|REUSE_MODE|ANALYTICS_TOKEN|CLOUDFLARE|actions\/(?:worker|backup)@/i);
    if (['recover','time'].includes(kind)) continue;
    assert.doesNotMatch(source,/NIXCACHE_(REQUIRE_PRIVATE|REPO|SYSTEM|PUBLIC_KEY|BUILD_SESSION|OBSERVE|PORT):/);
    for (const step of source.split(/^      - /m)) {
      if (!step.includes('ZihanType/nixcache-oci/actions/')) continue;
      if (/actions\/install@|operation: (ready|stop)/.test(step)) continue;
      assert.match(step, /repo: .*env.CACHE_REPO/);
      if (!step.includes('actions/capture@')) assert.match(step, /github-token: .*github.token/);
      if (/actions\/(capture|finish|verify)@|operation: preload/.test(step)) assert.match(step, /observe: .*env.OBSERVE/);
    }
    for (const key of ['CACHE_PUBLIC_KEY','CACHE_REPO']) {
      const value = build.split('\n').find(line => line.startsWith('  ' + key + ':'));
      assert.ok(value && source.split('\n').includes(value),kind+' '+key);
    }
  }
});

test('主分支写入只认新版上线开关，默认每四小时预热，验收阶段强制全量', () => {
  const init = read('init-nix-cache.yml'), build = read('build-nix-cache.yml');
  assert.match(init, /确认私有且拒绝匿名拉取[\s\S]*空索引和账本/);
  for (const kind of ['build','init','gc','report','recover','repair','rebuild']) {
    const workflow = read(kind + '-nix-cache.yml');
    assert.match(workflow, /github\.ref [!=]= 'refs\/heads\/main'/);
    assert.match(workflow, /github\.repository [!=]= 'ZihanType\/public-nix-ci'/);
    assert.match(workflow, /\(vars\.NIXCACHE_GHCR_ROLLOUT \|\| 'enabled'\) == 'enabled'/);
    assert.doesNotMatch(workflow, /NIXCACHE_ROLLOUT|NIXCACHE_PREWARM_RESUME_AT/);
  }
  assert.match(build, /repository_dispatch:\s+types: \[build-nix-cache\]/);
  assert.match(build, /cron: "37 \*\/4 \* \* \*"/);
  assert.match(build, /PREWARM: .*github\.event_name == 'schedule' .*inputs\.prewarm/);
  assert.match(build, /vars.NIXCACHE_GHCR_ROLLOUT == 'acceptance' && !inputs.prewarm/);
  assert.match(build, /REQUESTED_VERIFICATION: .*vars.NIXCACHE_GHCR_ROLLOUT == 'acceptance' && 'full'/);
  assert.match(read('gc-nix-cache.yml'), /if: always\(\).*needs.gc.result != 'skipped'/);
  for (const job of ['build-cache','publish-index','report-uploads','plan-recovery']) {
    const condition = build.split('\n  ' + job + ':')[1].split('    runs-on:')[0];
    assert.match(condition, /needs.validate-runtime.result == 'success'/, job);
  }
});

test('终态计时只监听原构建结束事件，包含报告失败，不等待生产锁或重新加载来源代码', () => {
  const workflow = read('time-nix-cache.yml');
  assert.match(workflow,/workflow_run:\s+workflows: \[build-nix-cache\]\s+types: \[completed\]\s+branches: \[main\]/);
  assert.match(workflow,/workflow_run\.head_repository\.id == github\.event\.repository\.id/);
  assert.match(workflow,/workflow_run\.path == '\.github\/workflows\/build-nix-cache\.yml'/);
  assert.match(workflow,/nixcache ci timing/);
  assert.match(workflow,/completed --source-run/);
  assert.doesNotMatch(workflow,/conclusion ==|concurrency:|packages:|write|secrets\.|download-artifact|ref:|head_sha/);
});

test('实际构建成功就单独交付本轮两份密文，后续捕获失败也执行，上传故障仅告警', () => {
  const build = read('build-nix-cache.yml').split('\n  build-cache:')[1].split('\n  publish-index:')[0];
  const steps = build.split(/^      - /m);
  const uploads = steps.filter(step => step.includes('name: nixcache-build-log-'));
  assert.equal(uploads.length,1);
  const [logs] = uploads;
  assert.ok(steps.indexOf(logs)>steps.findIndex(step=>step.includes('operation: stop')));
  assert.match(logs,/if: always\(\) && steps\.build\.outputs\.nix-succeeded == 'true'/);
  assert.match(logs,/continue-on-error: true/);
  assert.match(logs,/uses: actions\/upload-artifact@v7/);
  assert.ok(logs.includes('name: nixcache-build-log-${{ matrix.target.system }}-attempt-${{ github.run_attempt }}'));
  assert.deepEqual(logs.match(/^            .+$/gm).map(s=>s.trim()).sort(),[
    '${{ runner.temp }}/nixcache-build-log/events.log.gz.enc',
    '${{ runner.temp }}/nixcache-build-log/timing.json.gz.enc',
  ]);
  assert.match(logs,/retention-days: 7\b/);
  assert.match(logs,/if-no-files-found: warn/);
  assert.doesNotMatch(logs,/secrets\.|overwrite:/);
  assert.match(build,/steps\.build-log\.outcome == 'failure'[\s\S]*::warning::/);
  assert.match(build,/保存加密构建诊断\n +if: always\(\) && steps.required-diagnostic.outcome == 'skipped'/);
});

test('公共仓只选择策略与展示结果，操作、诊断和复核由发行工具执行',()=>{
  for (const name of ['build-systems','verification']) {
    const script=readFileSync(new URL('../'+name+'.mjs',import.meta.url),'utf8');
    assert.doesNotMatch(script,/child_process|GH_TOKEN|ARTIFACT_KEY|SIGNING_KEY/);
  }
  const build=read('build-nix-cache.yml');
  assert.match(build,/nixcache ci history[\s\S]*node nix-cache\/verification\.mjs/);
  assert.match(build,/publication-retention-days: '30'/);
  assert.match(read('repair-nix-cache.yml'),/nixcache ci review[\s\S]*nixcache-review-.*\.id .*attempt-.*run_attempt/);
  assert.match(read('time-nix-cache.yml'),/nixcache ci timing[\s\S]*nixcache-elapsed-.*\.id .*attempt-.*run_attempt/);
  assert.match(read('recover-nix-cache.yml'),/nixcache ci capacity[\s\S]*recover --source-run/);
});
