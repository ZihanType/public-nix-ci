import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { seal, unseal } from '../lock-file.mjs';

test('预热锁文件仅在本轮对应提交内可恢复，拒绝篡改和错误密钥', () => {
  const key = randomBytes(32).toString('hex');
  const lock = Buffer.from('private flake.lock contents');
  const run = '42/commit';
  const encrypted = seal(lock, key, run);
  assert.ok(!encrypted.includes(lock));
  assert.deepEqual(unseal(encrypted, key, run), lock);
  assert.throws(() => unseal(encrypted, key, '43/commit'));
  assert.throws(() => unseal(encrypted, randomBytes(32).toString('hex'), run));
  encrypted[encrypted.length - 1] ^= 1;
  assert.throws(() => unseal(encrypted, key, run));
});
