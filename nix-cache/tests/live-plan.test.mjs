import assert from 'node:assert/strict';
import test from 'node:test';
import { inputChanges } from '../input-changes.mjs';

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
  assert.deepEqual(inputChanges(old, current), ['[预热] 新增 0，更新 2，移除 0']);
});

test('新增、移除、非 GitHub 来源和不合法的名称都不会输出原始修订、地址或路径', () => {
  const old = lock('pkgs', 'rev'), current = lock('pkgs', 'rev');
  delete current.nodes.main.inputs.tools;
  Object.assign(current.nodes.main.inputs, { fenix: 'new', 'bad\n::warning::': 'new', local: 'file' });
  current.nodes.new = gh('a'.repeat(40));
  current.nodes.file = {locked: {type:'path', path:'/private/local'}};
  const output = inputChanges(old, current).join('\n');
  assert.equal(output, '[预热] 新增 3，更新 0，移除 2');
  assert.doesNotMatch(output, /warning|private|local|protected|aaaa|fenix|tools/);
});

const path = name => '  /nix/store/' + 'a'.repeat(32) + '-' + name;
