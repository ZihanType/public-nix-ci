// ADR-0007：公共 CI 只根据系统平台选择 Runner，构建目标由私有 flake 提供。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { inputIdentity } from './lock-file.mjs';
import { reuseEvidence } from './reuse-evidence.mjs';
import { buildPlan } from './build-plan.mjs';

const runners = new Map([
  ['aarch64-darwin', 'macos-26'],
  ['x86_64-linux', 'ubuntu-22.04'],
]);

export function planSystems(counts) {
  const targets = [], missing = [];
  for (const [system, count] of Object.entries(counts)) {
    if (count === 0) continue;
    assert.ok(Number.isSafeInteger(count) && count > 0, '平台配置数量无效');
    const runner = runners.get(system);
    if (!runner) missing.push(system);
    else targets.push({ system, runner });
  }
  assert.ok(!missing.length, '缺少 Runner 映射：' + JSON.stringify(missing));
  assert.ok(targets.length, 'ci.builds 中的正式配置集合为空');
  return targets;
}

export function buildTargets(system, managers) {
  const targets = [];
  for (const [manager, names] of Object.entries(managers)) {
    // 双引号保留名称中的点号，拒绝会改变属性路径或输出选择的字符。
    assert.ok(/^[a-zA-Z0-9_-]+$/.test(manager), '配置管理器名称含不支持的字符');
    for (const name of names) {
      assert.ok(/^[a-zA-Z0-9_@.+-]+$/.test(name), '配置实例名称含不支持的字符');
      targets.push(`path:.#ci.builds.${system}."${manager}"."${name}"`);
    }
  }
  assert.ok(targets.length, '该平台已无配置，请重新运行完整工作流');
  return targets;
}

function evaluate(path, expression) {
  return JSON.parse(execFileSync('nix', ['eval', '--no-update-lock-file', '--json', path, '--apply', expression],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
}

function scope(dir, system) {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: runAttempt, NIXCACHE_REPO: repo } = process.env;
  const inputId = readFileSync(join(dir, 'input-id'), 'utf8').trim();
  assert.ok(runId && runAttempt && repo && system && inputId, '缺少本轮输入或构建上下文');
  assert.ok(inputId === inputIdentity(), '私有提交或锁文件与本轮输入不符');
  // 预热允许改写 flake.lock，其他配置变动不能沿用旧目标。
  execFileSync('git', ['diff', '--quiet', 'HEAD', '--', '.', ':(exclude)flake.lock']);
  return { runId, runAttempt, repo, system, inputId };
}

function platform(system) {
  const builds = evaluate(`path:.#ci.builds.${system}`,
    'builtins.mapAttrs (_: builtins.mapAttrs (_: target: target.drvPath))');
  const managers = Object.fromEntries(Object.entries(builds).map(([m,items]) => [m,Object.keys(items)]));
  const derivations = [...new Set(Object.values(builds).flatMap(Object.values))];
  return { managers, derivations, targets: buildTargets(system, managers) };
}

function privateNames(managers) {
  try {
    // 只在构建机内读取账户和实例标识，绝不写入矩阵、工作流输出或摘要。
    const identities = evaluate('path:.#configurationInstances',
      'xs: builtins.concatMap (i: [ i.definition.primaryUser.name i.definition.outputName ]) (builtins.attrValues xs)');
    assert.ok(Array.isArray(identities) && identities.length && identities.every(s => typeof s === 'string' && s));
    return [...new Set([...identities, ...Object.values(managers).flat()])];
  } catch {
    // 旧输入缺少账户信息时仍可构建，公开计划仅显示总量。
    return null;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_OUTPUT, RUNNER_TEMP, NIXCACHE_SYSTEM: system } = process.env;
  if (process.argv[2] === 'plan') {
    // 只取各平台的数量，避免强制求值其他平台的配置或将实例名带入矩阵。
    const counts = evaluate('path:.#ci.builds',
      'builtins.mapAttrs (_: managers: builtins.foldl\' (n: targets: n + builtins.length (builtins.attrNames targets)) 0 (builtins.attrValues managers))');
    const targets = planSystems(counts);
    console.log('本轮构建平台', targets);
    appendFileSync(GITHUB_OUTPUT, 'targets=' + JSON.stringify(targets) + '\n');
  } else if (process.argv[2] === 'register') {
    const registration = {startedAtMs:Date.now(), success:false};
    try {
      const identity = scope(RUNNER_TEMP, system);
      // 由 Nix 给出每个目标实际选中的输出。预演禁止代换，避免在读取代理启动前请求远端。
      // 这里只枚举实例名，派生和默认输出由一次 Nix 预演共同求值。
      const managers = evaluate(`path:.#ci.builds.${system}`, 'builtins.mapAttrs (_: builtins.attrNames)');
      const targets = buildTargets(system, managers);
      const selected = JSON.parse(execFileSync('nix',
        ['build', '--dry-run', '--offline', '--no-update-lock-file', '--no-link', '--json', ...targets],
        {encoding:'utf8', stdio:['ignore','pipe','pipe']}));
      assert.ok(selected.length && selected.every(t => t.drvPath && Object.keys(t.outputs).length), '构建目标未选定输出');
      const names = privateNames(managers);
      registration.evaluatedAtMs = Date.now();
      const manifest = JSON.stringify({...identity, targets:selected});
      const digest = createHash('sha256').update(manifest).digest('hex');
      writeFileSync(join(RUNNER_TEMP, 'build-instances.json'), JSON.stringify(names), { mode:0o600, flag:'wx' });
      writeFileSync(join(RUNNER_TEMP, 'build-targets.sha256'), digest, { mode:0o600, flag:'wx' });
      writeFileSync(join(RUNNER_TEMP, 'build-targets.json'), manifest, { mode:0o600, flag:'wx' });
      registration.success = true;
    } finally {
      if (process.env.NIXCACHE_OBSERVE === 'true') {
        registration.finishedAtMs = Date.now();
        try {
          writeFileSync(join(RUNNER_TEMP,'registration.json'), JSON.stringify(registration), {mode:0o600});
        } catch { console.log('::warning::缺少目标登记耗时。'); }
      }
    }
  } else if (process.argv[2] === 'build') {
    // --keep-going 失败时 stdout 可能完全为空。保留同一批目标的派生供失败收尾使用。
    const live = process.argv[3] === '--live';
    let targets, derivations, names;
    const options = [];
    const session = process.env.NIXCACHE_BUILD_SESSION;
    if (session) {
      const digest = readFileSync(join(RUNNER_TEMP, 'build-targets.sha256'), 'utf8');
      const manifest = readFileSync(join(RUNNER_TEMP, 'build-targets.json'));
      const registered = JSON.parse(manifest);
      const sameRound = Object.entries(scope(RUNNER_TEMP, system)).every(([k,v]) => registered[k] === v);
      assert.ok(sameRound && createHash('sha256').update(manifest).digest('hex') === digest,
        '构建输入与已登记目标不符');
      if (live) names = JSON.parse(readFileSync(join(RUNNER_TEMP, 'build-instances.json')));
      derivations = [...new Set(registered.targets.map(t => t.drvPath))];
      // 直接构建已登记的派生与输出，防止重新求值改变输出选择。
      targets = registered.targets.map(t => t.drvPath + '^' + Object.keys(t.outputs).join(','));
      options.push('--option', 'post-build-hook', readFileSync(join(session, 'hook'), 'utf8').trim());
    } else {
      const selection = platform(system);
      ({derivations, targets} = selection);
      if (live) names = privateNames(selection.managers);
    }
    console.log(`构建 ${system} 的 ${targets.length} 个配置`);
    // 工作流将描述符 3 接到网页日志。Nix 子进程只继承下面声明的三个标准流。
    const plan = live
      ? buildPlan(names, line => writeSync(3, line + '\n'))
      : null;
    const evidence = process.env.NIXCACHE_OBSERVE === 'true' ? reuseEvidence(RUNNER_TEMP, derivations) : null;
    const child = spawn('nix', ['build', ...options, ...(evidence ? ['--log-format', 'internal-json'] : []), '--keep-going', '--no-update-lock-file', '--json',
      '--out-link', join(RUNNER_TEMP, 'result'), ...targets], { stdio: ['ignore', 'pipe', 'pipe'] });
    // exit 是 Nix 退出边界。等待 close 收完复制事件后再保存，不让输出排空缩短收尾。
    let finishedAtMs;
    child.once('exit', () => { finishedAtMs = Date.now(); });
    const output = [];
    child.stdout.on('data', chunk => output.push(chunk));
    // 原始 stderr 仍由 private-run.sh 保护。按行读取计划，让等待构建时就能看到规模。
    const log = createInterface({ input: child.stderr, crlfDelay: Infinity });
    log.on('line', line => {
      process.stderr.write(line + '\n');
      if (evidence) evidence.line(line, message=>plan?.line(message));
      else plan?.line(line);
    });
    const [status, signal] = await once(child, 'close');
    evidence?.finish(finishedAtMs,status);
    plan?.finish(status === 0);
    if (signal || status === null) throw new Error('构建进程已中断');
    if (status !== 0) {
      const failedBuild = derivations;
      writeFileSync(join(RUNNER_TEMP, 'failed-build.json'), JSON.stringify({failedBuild}), {mode:0o600,flag:'wx'});
      // 保留非零结果，交给 private-run.sh 加密失败诊断。
      process.exitCode = status;
    } else {
      writeFileSync(join(RUNNER_TEMP, 'build.json'), Buffer.concat(output), {mode:0o600,flag:'wx'});
    }
  } else throw new Error('需要指定 plan、register 或 build');
}
