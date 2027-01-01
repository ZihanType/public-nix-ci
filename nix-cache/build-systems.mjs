// ADR-0007：公共 CI 只根据系统平台选择 Runner，构建目标由私有 flake 提供。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { appendFileSync, linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inputIdentity } from './lock-file.mjs';

const runners = new Map([
  ['aarch64-darwin', 'macos-26'],
  ['x86_64-linux', 'ubuntu-22.04'],
]);

// 登记、构建和选择回执均使用同一份 Runner 映射。
export function supportedSystem(system) {
  return runners.has(system);
}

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
  assert.ok(supportedSystem(system), '不支持的构建平台');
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

function scope(dir, system, repo) {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: runAttempt } = process.env;
  const inputId = readFileSync(join(dir, 'input-id'), 'utf8').trim();
  assert.ok(repo && system && inputId, '缺少本轮输入或构建上下文');
  // 与工具的正 u64 编号一致。保留十进制文本，避免 JSON 数字丢失精度。
  for (const id of [runId, runAttempt]) {
    assert.ok(/^[1-9][0-9]*$/.test(id) && BigInt(id) < 2n ** 64n, '无效运行编号或尝试编号');
  }
  assert.ok(inputId === inputIdentity(), '私有提交或锁文件与本轮输入不符');
  // 预热允许改写 flake.lock，其他配置变动不能沿用旧目标。
  execFileSync('git', ['diff', '--quiet', 'HEAD', '--', '.', ':(exclude)flake.lock']);
  return { runId, runAttempt, repo, system, inputId };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_OUTPUT, RUNNER_TEMP } = process.env;
  const { values } = parseArgs({args:process.argv.slice(3),options:{
    repo:{type:'string'}, system:{type:'string'}, observe:{type:'string',default:'false'},
  }});
  const {repo, system} = values;
  assert.ok(['true','false'].includes(values.observe), '无效观测选项');
  const observe = values.observe === 'true';
  if (process.argv[2] !== 'plan') {
    assert.ok(supportedSystem(system), '构建平台缺失或不支持');
  }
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
      const identity = scope(RUNNER_TEMP, system, repo);
      // 由 Nix 给出每个目标实际选中的输出。预演禁止代换，避免在读取代理启动前请求远端。
      // 这里只枚举实例名，派生和默认输出由一次 Nix 预演共同求值。
      registration.discoveryAtMs = Date.now();
      const managers = evaluate(`path:.#ci.builds.${system}`, 'builtins.mapAttrs (_: builtins.attrNames)');
      const targets = buildTargets(system, managers);
      registration.discoveredAtMs = Date.now();
      const result = execFileSync('nix',
        ['build', '--dry-run', '--offline', '--no-update-lock-file', '--no-link', '--json', ...targets],
        {encoding:'utf8', stdio:['ignore','pipe','pipe']});
      registration.evaluatedAtMs = Date.now();
      // 只取预演中 Nix 实际选定的输出，保留多输出语义，无需再次求值 flake。
      const selected = JSON.parse(result);
      assert.ok(selected.length && selected.every(t => t.drvPath && Object.keys(t.outputs).length), '构建目标未选定输出');
      registration.selectedAtMs = Date.now();
      const manifest = JSON.stringify({...identity, targets:selected});
      const digest = createHash('sha256').update(manifest).digest('hex');
      writeFileSync(join(RUNNER_TEMP, 'build-targets.sha256'), digest, { mode:0o600, flag:'wx' });
      // 摘要先到，完整目标文件一次出现。独占创建拒绝覆盖另一次登记。
      const pending = join(RUNNER_TEMP, 'build-targets.pending');
      writeFileSync(pending, manifest, {mode:0o600, flag:'wx'});
      linkSync(pending, join(RUNNER_TEMP, 'build-targets.json'));
      unlinkSync(pending);
      registration.success = true;
    } finally {
      if (observe) {
        registration.finishedAtMs = Date.now();
        try {
          writeFileSync(join(RUNNER_TEMP,'registration.json'), JSON.stringify(registration), {mode:0o600});
        } catch { console.log('::warning::缺少目标登记耗时。'); }
      }
    }
  } else if (process.argv[2] === 'identity') {
    scope(RUNNER_TEMP, system, repo);
  } else throw new Error('需要指定 plan、register 或 identity');
}
