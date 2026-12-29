import assert from 'node:assert/strict';
import test from 'node:test';
import { planSystems, buildTargets } from '../build-systems.mjs';

test('十个配置只生成两个平台任务，矩阵不暴露实例名', () => {
  const targets = planSystems({ 'aarch64-darwin':3, 'x86_64-linux':7 });
  assert.deepEqual(targets, [
    { system:'aarch64-darwin', runner:'macos-26' },
    { system:'x86_64-linux', runner:'ubuntu-22.04' },
  ]);
});

test('同一平台的不同管理器可构建同名实例，实例名中的点号保留在一个属性内', () => {
  const system = 'x86_64-linux';
  const targets = buildTargets(system, { nixos:['work'], 'system-manager':['work', 'other.host'], 'home-manager':[] });
  assert.deepEqual(targets, [
    'path:.#ci.builds.x86_64-linux."nixos"."work"',
    'path:.#ci.builds.x86_64-linux."system-manager"."work"',
    'path:.#ci.builds.x86_64-linux."system-manager"."other.host"',
  ]);
  assert.throws(() => buildTargets('unknown-linux', { nixos:['work'] }), /平台/);
  assert.throws(() => buildTargets(system, { nixos:[] }));
  assert.throws(() => buildTargets(system, { nixos:['unclosed"'] }));
  assert.throws(() => buildTargets(system, { 'bad"':['work'] }));
});

test('允许单平台，空配置或未知平台在调度前失败', () => {
  assert.deepEqual(planSystems({ 'x86_64-linux':1, 'aarch64-darwin':0 }),
    [{system:'x86_64-linux', runner:'ubuntu-22.04'}]);
  assert.throws(() => planSystems({}), /为空/);
  assert.throws(() => planSystems({'x86_64-linux':0}), /为空/);
  assert.throws(() => planSystems({'aarch64-linux':1,'x86_64-darwin':1}), /aarch64-linux.*x86_64-darwin/);
});
