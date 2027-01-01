import assert from 'node:assert/strict';
import test from 'node:test';
import { planSystems } from '../build-systems.mjs';

test('十个配置只生成两个平台任务，矩阵不暴露实例名', () => {
  const targets = planSystems({ 'aarch64-darwin':3, 'x86_64-linux':7 });
  assert.deepEqual(targets, [
    { system:'aarch64-darwin', runner:'macos-26' },
    { system:'x86_64-linux', runner:'ubuntu-22.04' },
  ]);
});

test('允许单平台，空配置或未知平台在调度前失败', () => {
  assert.deepEqual(planSystems({ 'x86_64-linux':1, 'aarch64-darwin':0 }),
    [{system:'x86_64-linux', runner:'ubuntu-22.04'}]);
  assert.throws(() => planSystems({}), /为空/);
  assert.throws(() => planSystems({'x86_64-linux':0}), /为空/);
  assert.throws(() => planSystems({'aarch64-linux':1,'x86_64-darwin':1}), /aarch64-linux.*x86_64-darwin/);
});
