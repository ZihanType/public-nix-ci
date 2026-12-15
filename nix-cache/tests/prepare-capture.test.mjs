import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { prepareCapture } from '../prepare-capture.mjs';
import { runtimeClosure } from '../save-closure.mjs';

// 使用无外部输入的 flake，确认发现阶段无需跨平台求值，同平台构建不遗漏第二个根。
test('从真实 flake 发现平台，一次构建跨管理器同名的两个配置并验证闭包', { skip: spawnSync('nix', ['--version']).status !== 0 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-systems-'));
  try {
    const cwd = join(directory, 'flake');
    mkdirSync(cwd);
    const env = {
      ...process.env, RUNNER_TEMP: directory, GITHUB_OUTPUT: join(directory, 'outputs'),
      NIXCACHE_BUILD_FILE: join(directory, 'build.json'),
      NIXCACHE_CLOSURE_FILE: join(directory, 'closure.json'),
      NIX_CONFIG: (process.env.NIX_CONFIG || '') + '\nexperimental-features = nix-command flakes\nsandbox = false\nsubstituters =\n',
    };
    const run = (command, args) => execFileSync(command, args, { cwd, env, encoding: 'utf8' });
    const script = (name, ...args) => run(process.execPath, [fileURLToPath(new URL('../' + name + '.mjs', import.meta.url)), ...args]);
    const system = env.NIXCACHE_SYSTEM = run('nix', ['eval', '--raw', '--impure', '--expr', 'builtins.currentSystem']);
    writeFileSync(join(cwd, 'flake.nix'), `{
      outputs = {self}: let
        item = name: builtins.derivation {
          inherit name;
          system = "${system}";
          builder = "/bin/sh";
          args = [ "-c" "printf %s $name > $out" ];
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
    script('build-systems', 'build');
    script('save-closure');
    const {roots} = JSON.parse(readFileSync(env.NIXCACHE_CLOSURE_FILE));
    assert.deepEqual(roots.map(path => readFileSync(path, 'utf8')).sort(), ['cache-one', 'cache-two']);
    env.NIXCACHE_VERIFIED_STORE = 'file://' + join(directory, 'verify');
    run('nix', ['copy', '--to', env.NIXCACHE_VERIFIED_STORE, ...roots]);
    script('verify-closure');
  } finally { rmSync(directory, { recursive:true, force:true }); }
});

test('同平台保留所有根产物，重复实例及共享的运行时依赖只捕获一次', () => {
  const [first, second, shared, probe] = ['first','second','shared','probe'].map(name => '/nix/store/' + 'a'.repeat(32) + '-' + name);
  const build = [first, second, first].map(out => ({ outputs: {out}, drvPath: out + '.drv' }));
  const paths = [first, second, shared].map(path => ({path}));
  const closure = runtimeClosure(build, () => JSON.stringify(paths));
  assert.deepEqual(closure.roots, [first, second]);
  const prepared = prepareCapture({ build, closure, probe, run(command, args) {
    if (command === 'nix-store') {
      assert.ok([first, second, first + '.drv', second + '.drv'].every(path => args.includes(path)));
      return [first, shared, second, shared, probe].join('\n');
    }
    return JSON.stringify([...paths, {path:probe}]);
  } });
  assert.equal(prepared.capturePaths.length, 4);
  assert.throws(() => runtimeClosure(build, () => JSON.stringify([{path:first}])), /缺少根/);
});

// 只在安装了 Nix 的远端任务运行：构建几个字节的产物，不下载依赖。
test('捕获运行时不引用的真实构建依赖，保留其内容元数据和 GC 根', { skip: spawnSync('nix', ['--version']).status !== 0 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-build-closure-'));
  const env = { ...process.env, NIX_CONFIG: (process.env.NIX_CONFIG || '') + '\nexperimental-features = nix-command flakes\nsandbox = false\nsubstituters =\n' };
  const run = (command, args, options) => execFileSync(command, args, { ...options, env });
  try {
    const expression = `let
      tool = builtins.derivation { name = "nixcache-build-only-tool"; system = builtins.currentSystem; builder = "/bin/sh"; args = [ "-c" "printf tool > $out" ]; };
      alias = builtins.derivation { name = "nixcache-build-only-alias"; system = builtins.currentSystem; builder = "/bin/sh"; target = tool; args = [ "-c" "/bin/ln -s $target $out" ]; };
    in builtins.derivation { name = "nixcache-runtime-without-tool"; system = builtins.currentSystem; builder = "/bin/sh"; buildTool = alias; args = [ "-c" "test -s $buildTool; printf app > $out" ]; }`;
    const build = JSON.parse(run('nix', ['build', '--impure', '--expr', expression, '--json', '--no-link'], { encoding: 'utf8' }));
    const root = build[0].outputs.out;
    const data = JSON.parse(run('nix', ['path-info', '--json', '--json-format', '1', '--recursive', root], { encoding: 'utf8' }));
    const paths = Array.isArray(data) ? data : Object.entries(data).map(([path, item]) => ({ path, ...item }));
    assert.equal(paths.length, 1, '构建工具不应进入应用运行时闭包');
    const prepared = prepareCapture({ build, closure: { system: 'test', roots:[root], paths }, probe: root, run });
    const tool = prepared.capturePaths.find(item => item.path.endsWith('-nixcache-build-only-tool'));
    assert.ok(tool && tool.narSize > 0 && tool.narHash);
    const alias = prepared.capturePaths.find(item => item.path.endsWith('-nixcache-build-only-alias'));
    assert.ok(alias && alias.path !== tool.path, '符号链接产物必须保留自己的 store 路径');
    assert.equal(readlinkSync(alias.path), tool.path);
    assert.deepEqual(prepared.paths, paths, '完整系统验收仍使用运行时闭包');
    assert.ok(!prepared.capturePaths.some(item => item.path.endsWith('.drv')), 'derivation 只用于遍历，不作为可下载产物');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
