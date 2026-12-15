// ADR-0007：公共 CI 只根据系统平台选择 Runner，构建目标由私有 flake 提供。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_OUTPUT, RUNNER_TEMP, NIXCACHE_SYSTEM: system } = process.env;
  if (process.argv[2] === 'plan') {
    // 只取各平台的数量，避免强制求值其他平台的配置或将实例名带入矩阵。
    const counts = evaluate('path:.#ci.builds',
      'builtins.mapAttrs (_: managers: builtins.foldl\' (n: targets: n + builtins.length (builtins.attrNames targets)) 0 (builtins.attrValues managers))');
    const targets = planSystems(counts);
    console.log('本轮构建平台', targets);
    appendFileSync(GITHUB_OUTPUT, 'targets=' + JSON.stringify(targets) + '\n');
  } else if (process.argv[2] === 'build') {
    const managers = evaluate(`path:.#ci.builds.${system}`, 'builtins.mapAttrs (_: builtins.attrNames)');
    const targets = buildTargets(system, managers);
    console.log(`构建 ${system} 的 ${targets.length} 个配置`);
    // 直接传递参数，不让实例名进入 shell、公开矩阵或 Node 的失败命令行。
    const result = spawnSync('nix', ['build', '--keep-going', '--no-update-lock-file', '--json',
      '--out-link', join(RUNNER_TEMP, 'result'), ...targets], { stdio: ['ignore', 'pipe', 'inherit'] });
    if (result.status !== 0) throw new Error('平台构建失败，跳过该平台的上传');
    writeFileSync(join(RUNNER_TEMP, 'build.json'), result.stdout);
  } else throw new Error('需要指定 plan 或 build');
}
