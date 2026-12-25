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

test('计划列完立即发布，下载数量独立于构建，不混入任意日志或生成路径', () => {
  const {plan, lines} = report();
  plan.line('trace: hidden');
  plan.line(path('outside.drv'));
  plan.line('these 4 derivations will be built:');
  plan.line(path('foo-1.2.3.drv'));
  plan.line(path('nixos-system-private-host-27.05.drv'));
  plan.line(path('config-person.drv'));
  plan.line(path('tool-' + 'b'.repeat(40) + '.drv'));
  assert.match(lines.join('\n'), /foo-1\.2\.3/);
  plan.line('these 1370 paths will be fetched (5.4 GiB download, 25.0 GiB unpacked):');
  plan.line(path('sensitive-download'));
  plan.line('building ' + path('outside.drv'));
  plan.finish(true);
  const text = lines.join('\n');
  assert.match(text, /构建 4 .*下载 1370 .*5\.4 GiB.*25\.0 GiB/);
  assert.doesNotMatch(text, /hidden|outside|private-host|office|person|bbbb|nix\/store|\.drv|sensitive/);
});

function show(names) {
  const {plan,lines} = report();
  plan.line('these ' + names.length + ' derivations will be built:');
  for (const name of names) plan.line(path(name + '.drv'));
  plan.finish(false);
  return lines.join('\n');
}

test('无法取得账户清单时只显示总数', () => {
  const lines = [];
  const plan = buildPlan(null,line=>lines.push(line));
  plan.line('this derivation will be built:');
  plan.line(path('sensitive-1.2.3.drv'));
  plan.finish(false);
  assert.match(lines.join('\n'),/另有 1 项名称已隐藏/);
  assert.doesNotMatch(lines.join('\n'),/sensitive/);
});

test('核实的安装包、扩展和通用名可以公开，其他同后缀文件和账户不能公开', () => {
  const visible = [
    'VSCode_1.151.1_darwin-arm64.zip','VSCode_1.151.1_linux-x64.tar.gz',
    'awesun_16.8.0.34767_amd64.deb','WeChatLinux_4.1.13.29_x86_64.AppImage',
    'clippy-nightly-aarch64-apple-darwin.tar.gz','rust-src-nightly.tar.gz',
    'rust-lang-rust-analyzer.vsix','code-fish-completions','cargo-vendor-dir',
    'vscode-extension-sample-1.125.2026122501','rowan-0.18.0-alpha.2',
  ];
  const text = show([...visible,'private-host-1.2','PERSON-7','tool-office-2',
    'custom-2.3.vsix','custom-2.3.deb','custom-1.2.tar.gz','custom-2.3.sh.log',
    'custom-1.0-secret','hidden_12.zip','custom-nightly-x86_64-unknown-linux-gnu.tar.gz',
    'custom.sh-1.0','custom.vsix-123','custom.json-1.2','custom.plist-123']);
  for (const item of visible) assert.ok(text.includes(item));
  assert.doesNotMatch(text,/private-host|PERSON|office|custom|hidden/);
  assert.match(text,/另有 14 项名称已隐藏/);
});

test('含修订的已核实包只输出固定名，任意长短散列和近似文件名不得泄露', () => {
  const rev = '2b3a'.repeat(10);
  const text = show(['rust-analyzer-nightly-'+rev,'rust-analyzer-nightly-'+rev+'-fish-completions',
    'tikv-jemalloc-sys-0.7.1+5.3.1-0-g'+rev,'rustc_apfloat-0.2.3+llvm-'+rev.slice(0,12),
    'other-1.0+'+rev,'other-'+rev.slice(0,7)+'-1.0','other-1.2.3-g'+rev.slice(0,12),
    'other-'+ 'z'.repeat(32)+'-1.1','other-rust-analyzer-nightly-'+rev]);
  assert.match(text,/rust-analyzer-nightly\n/);
  assert.match(text,/rust-analyzer-nightly-fish-completions\n/);
  assert.match(text,/tikv-jemalloc-sys-0\.7\.1\+5\.3\.1\n/);
  assert.match(text,/rustc_apfloat\n/);
  assert.doesNotMatch(text,/other|2b3a|zzzzz|llvm-/);
  assert.match(text,/另有 5 项名称已隐藏/);
});

test('含数字的配置和脚本按用途合并，公开名字重复时仍计入构建总数', () => {
  const text = show(['hm_sensitive-12.json','hm-sensitive-1.ini','sensitive-1.conf-etc-link',
    'sensitive-2-etc-link','unit-sensitive-11.timer','sensitive-123.service','sensitive.plist',
    'sensitive.policy','sensitive-1.fish','sensitive-1-fish-completions','activation-sensitive-12',
    'sensitive-123.toml','sensitive-4.js','sensitive-2.sh','sensitive-skills','source','source']);
  for (const label of ['Home Manager 配置文件 × 2','etc 配置链接 × 2','systemd 定时器',
    'systemd 服务配置','launchd 配置','桌面集成文件','Fish 脚本','Fish 补全','用户激活脚本',
    '应用或系统配置','JavaScript 脚本','Shell 脚本','工具配置资源','source × 2','构建 17 项']) {
    assert.ok(text.includes(label),label);
  }
  assert.doesNotMatch(text,/sensitive|已隐藏/);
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
