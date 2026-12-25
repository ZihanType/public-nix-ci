import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// 使用无外部输入的 flake，确认发现阶段无需跨平台求值，同平台构建不遗漏第二个根。
test('从真实 flake 发现平台，一次构建跨管理器同名的两个配置并检查构建输出', { skip: spawnSync('nix', ['--version']).status !== 0 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-systems-'));
  try {
    const cwd = join(directory, 'flake');
    mkdirSync(cwd);
    const env = {
      ...process.env, RUNNER_TEMP: directory, GITHUB_OUTPUT: join(directory, 'outputs'),
      NIXCACHE_BUILD_FILE: join(directory, 'build.json'),
      NIX_CONFIG: (process.env.NIX_CONFIG || '') + '\nexperimental-features = nix-command flakes\nsandbox = false\nsubstituters =\n',
    };
    const run = (command, args) => execFileSync(command, args, { cwd, env, encoding: 'utf8' });
    const script = (name, ...args) => run(process.execPath, [fileURLToPath(new URL('../' + name + '.mjs', import.meta.url)), ...args]);
    // 只为此次集成测试打开构建日志，分别统计 nix build 调用和共享 derivation 实际执行次数。
    env.REAL_NIX = run('sh', ['-c', 'command -v nix']).trim();
    writeFileSync(join(directory, 'nix'), `#!/bin/sh
if [ "$1" = build ]; then
  echo nixcache-build-invoked >&2
  exec "$REAL_NIX" "$@" --print-build-logs
fi
if [ "$1" = path-info ] && [ "$2" = --all ]; then
  # 基线只需本夹具已有的依赖，避免把开发机的整个 Store 读进测试。
  echo "$FIXTURE_DEP"
  exit 0
fi
exec "$REAL_NIX" "$@"
`, { mode: 0o755 });
    env.PATH = directory + ':' + env.PATH;
    const system = env.NIXCACHE_SYSTEM = run('nix', ['eval', '--raw', '--impure', '--expr', 'builtins.currentSystem']);
    writeFileSync(join(cwd, 'flake.nix'), `{
      outputs = {self}: let
        shared = builtins.derivation {
          name = "shared-nixcache-dep";
          nonce = "${directory.split('/').pop()}";
          system = "${system}";
          builder = "/bin/sh";
          args = [ "-c" "echo nixcache-built-$nonce >&2 && printf %s $nonce > $out" ];
        };
        item = name: builtins.derivation {
          inherit name shared;
          system = "${system}";
          builder = "/bin/sh";
          args = [ "-c" "printf %s $shared > $out" ];
        };
      in { ci.builds = {
        ${system} = {
          nixos."same.host" = item "cache-one";
          system-manager."same.host" = item "cache-two";
        };
        ${system === 'x86_64-linux' ? 'aarch64-darwin' : 'x86_64-linux'}.home-manager = builtins.listToAttrs (builtins.genList
          (i: { name = "elsewhere-\${toString i}"; value = throw "发现阶段不允许求值系统配置"; }) 8);
        empty.nixos = { };
      }; };
    }`);
    script('build-systems', 'plan');
    const output = readFileSync(env.GITHUB_OUTPUT, 'utf8');
    assert.doesNotMatch(output, /same\.host|elsewhere|nixos|system-manager|home-manager/);
    assert.equal(JSON.parse(output.slice('targets='.length)).length, 2);
    const build = spawnSync(process.execPath, [
      fileURLToPath(new URL('../build-systems.mjs', import.meta.url)), 'build',
    ], { cwd, env, encoding: 'utf8' });
    assert.equal(build.status, 0, build.stderr);
    assert.equal(build.stderr.split('nixcache-build-invoked').length - 1, 1, build.stderr);
    const marker = 'nixcache-built-' + directory.split('/').pop();
    assert.equal(build.stderr.split(marker).length - 1, 1, build.stderr);
    const roots = JSON.parse(readFileSync(env.NIXCACHE_BUILD_FILE)).map(item => item.outputs.out);
    assert.equal(roots.length, 2);
    assert.equal(new Set(roots).size, 2);
    const [one, two] = roots.map(path => readFileSync(path, 'utf8'));
    assert.equal(one, two);
    assert.match(one, /-shared-nixcache-dep$/);
    assert.equal(readFileSync(one, 'utf8'), directory.split('/').pop());
    for (const root of roots) assert.equal(run('nix-store', ['--query', '--references', root]).trim(), one);

    // 整个平台只有一个失败的系统根时，仍要交付目标图。成功依赖由工具查询，
    // 禁止从 stdout 猜测、重复构建或把先前另一个系统根混入本次结果。
    const original = readFileSync(join(cwd,'flake.nix'),'utf8');
    const failing = original.replace('printf %s $shared > $out','exit 1')
      .replace('system-manager."same.host" = item "cache-two";','');
    writeFileSync(join(cwd,'flake.nix'),failing);
    rmSync(env.NIXCACHE_BUILD_FILE);
    env.FIXTURE_DEP = one;
    env.NIXCACHE_OBSERVE = 'true';
    const failed = spawnSync(process.execPath,[
      fileURLToPath(new URL('../build-systems.mjs', import.meta.url)), 'build',
    ],{cwd,env,encoding:'utf8'});
    assert.notEqual(failed.status,0);
    assert.equal(failed.stderr.split('nixcache-build-invoked').length-1,1);
    const {failedBuild} = JSON.parse(readFileSync(join(directory,'failed-build.json')));
    assert.equal(failedBuild.length,1);
    assert.ok(failedBuild[0].endsWith('-cache-one.drv'));
    const graph = run('nix-store',['--query','--requisites','--include-outputs',...failedBuild]).split('\n');
    assert.ok(graph.includes(one));
    assert.ok(!roots.some(root=>graph.includes(root)));
    assert.ok(JSON.parse(readFileSync(join(directory,'reuse-evidence.json'))).before.includes(one));
  } finally { rmSync(directory, { recursive:true, force:true }); }
});
