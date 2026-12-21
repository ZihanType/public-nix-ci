import assert from 'node:assert/strict';
import test from 'node:test';
import { inputChanges } from '../input-changes.mjs';
import { buildPlan } from '../build-plan.mjs';

const gh = (rev, lastModified) => ({ locked: { type: 'github', rev, lastModified, narHash: 'protected' } });
const lock = (name, rev, time) => ({
  root: 'main', nodes: {
    main: { inputs: { nixpkgs: name, tools: 'tools', shared: ['nixpkgs'] } },
    [name]: gh(rev, time),
    tools: { ...gh('same', time), inputs: { lib: 'lib', pkgs: ['nixpkgs'] } },
    lib: gh(rev, time),
  },
});

test('按 flake 输入路径比较，忽略节点重编号和 follows，不显示原始内容', () => {
  const old = lock('pkgs', 'old-private', 1735689600);
  const current = lock('pkgs_2', 'old-private', 1735689600);
  assert.deepEqual(inputChanges(old, current), ['[预热] 没有输入变化']);
  current.nodes.pkgs_2 = gh('new-private', 1735776000);
  current.nodes.lib = gh('new-private', 1735689600);
  assert.deepEqual(inputChanges(old, current), [
    '[预热] 更新 nixpkgs  2025-01-01 → 2025-01-02',
    '[预热] 更新 tools/lib  2025-01-01 → 2025-01-01',
  ]);
});

test('新增、移除、非 GitHub 来源和不合法的名称都不会输出原始修订、地址或路径', () => {
  const old = lock('pkgs', 'rev'), current = lock('pkgs', 'rev');
  delete current.nodes.main.inputs.tools;
  Object.assign(current.nodes.main.inputs, { fenix: 'new', 'bad\n::warning::': 'new', local: 'file' });
  current.nodes.new = gh('a'.repeat(40));
  current.nodes.file = {locked: {type:'path', path:'/private/local'}};
  const output = inputChanges(old, current).join('\n');
  assert.match(output, /新增 fenix/);
  assert.match(output, /移除 tools/);
  assert.doesNotMatch(output, /warning|private|local|protected|aaaa/);
});

const path = name => '  /nix/store/' + 'a'.repeat(32) + '-' + name;
function report() {
  const lines = [];
  const plan = buildPlan(['private-host', 'person@office'], line => lines.push(line));
  return { lines, plan };
}

test('读取计划时立即逐行发布，下载数量独立于构建，不混入任意日志或生成路径', () => {
  const {plan, lines} = report();
  plan.line('trace: hidden');
  plan.line(path('outside.drv'));
  plan.line('these 4 derivations will be built:');
  plan.line(path('foo-1.2.3.drv'));
  assert.match(lines.join('\n'), /foo-1\.2\.3/);
  plan.line(path('nixos-system-private-host-27.05.drv'));
  plan.line(path('config-person.drv'));
  plan.line(path('tool-' + 'b'.repeat(40) + '.drv'));
  plan.line('these 1370 paths will be fetched (5.4 GiB download, 25.0 GiB unpacked):');
  plan.line(path('sensitive-download'));
  plan.line('building ' + path('outside.drv'));
  plan.finish(true);
  const text = lines.join('\n');
  assert.match(text, /构建 4 .*下载 1370 .*5\.4 GiB.*25\.0 GiB/);
  assert.doesNotMatch(text, /hidden|outside|private-host|office|person|bbbb|nix\/store|\.drv|sensitive/);
});

test('单项、仅下载和无需构建，失败时不把未知计划写成零', () => {
  const {plan,lines} = report();
  plan.line('this path will be fetched (11.2 KiB download, 2.3 MiB unpacked):');
  plan.finish(true);
  assert.match(lines.join('\n'), /构建 0 .*下载 1 /);
  const single = report();
  single.plan.line('this derivation will be built:');
  single.plan.line(path('my-tool-2.drv'));
  single.plan.finish(true);
  assert.match(single.lines.join('\n'), /my-tool-2/);
  assert.match(single.lines.join('\n'), /构建 1 .*下载 0 /);
  const empty = report();
  empty.plan.finish(true);
  assert.match(empty.lines.join('\n'), /没有.*构建或下载/);
  const failed = report();
  failed.plan.finish(false);
  assert.doesNotMatch(failed.lines.join('\n'), /构建 0|下载 0|没有.*构建/);
});

test('生成项中未登记为实例的账户只显示类别，未知文件只计数', () => {
  const {plan,lines} = report();
  plan.line('these 7 derivations will be built:');
  for (const name of [
    'unit-home-manager-sensitive-123.service', 'profiles-per-user-sensitive-123-etc-link',
    'hm-sensitive-123.json', 'sensitive.file', 'other-sensitive', 'darwin-system-sensitive-2026',
    'python3.14-example-1.2.3',
  ]) plan.line(path(name + '.drv'));
  plan.finish(true);
  const text = lines.join('\n');
  assert.doesNotMatch(text, /sensitive/);
  assert.match(text, /Home Manager 用户服务/);
  assert.match(text, /用户配置链接/);
  assert.match(text, /另有 2 项名称已隐藏/);
  assert.match(text, /python3\.14-example-1\.2\.3/);
  assert.match(text, /构建 7 项/);
});

test('两条 Homebrew 配置显示不同的用途，不输出软件源和账户后缀', () => {
  const {plan,lines} = report();
  plan.line('these 3 derivations will be built:');
  for (const name of ['taps-sensitive', 'setup-homebrew', 'darwin-system-sensitive']) {
    plan.line(path(name + '.drv'));
  }
  plan.line('these 696 paths will be fetched (2.0 GiB download, 11.1 GiB unpacked):');
  assert.deepEqual(lines.filter(line => line.startsWith('[构建]')), [
    '[构建] Homebrew 软件源（taps）', '[构建] Homebrew 安装配置（setup-homebrew）', '[构建] darwin-system',
  ]);
  assert.match(lines.at(-1), /构建 3 项，下载 696 条路径/);
});
