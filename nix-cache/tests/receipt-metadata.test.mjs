import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateReceipt } from '../receipt-metadata.mjs';

// 真实 jq 手册产物：zstd 比原始 NAR 大 9 字节，签名必须覆盖原始大小。
const { info, entry } = JSON.parse(readFileSync(new URL('./metadata-fixture.json', import.meta.url)));
const publicKey = 'zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=';
const hash = info.path.slice(11, 43);
const closure = { system: 'aarch64-darwin', paths: [info] };
const receipt = { system: closure.system, public_key: publicKey, new_entries: { [hash]: entry }, observed_paths: [hash], upload_complete: true };

test('拒绝原始大小被压缩大小覆盖的真实回执', () => {
  assert.throws(() => validateReceipt(closure, receipt, publicKey), /原始 NAR 大小错误/);
});
test('验证正确大小和真实签名，不修改回执内容', () => {
  const valid = structuredClone(receipt);
  valid.new_entries[hash].nar_size = info.narSize;
  const before = structuredClone(valid);
  validateReceipt(closure, valid, publicKey);
  assert.deepEqual(valid, before);
  assert.equal(receipt.new_entries[hash].nar_size, entry.nar_size);
});
test('拒绝内容、引用、公钥、签名或未知大小错误', () => {
  for (const mutate of [
    value => { value.new_entries[hash].narinfo_meta.nar_hash = 'sha256-' + Buffer.alloc(32).toString('base64'); },
    value => { value.new_entries[hash].narinfo_meta.references = ['/nix/store/11111111111111111111111111111111-other']; },
    value => { value.public_key = 'wrong:key'; },
    value => { value.new_entries[hash].narinfo_meta.signatures = []; },
    value => { value.new_entries[hash].nar_size++; },
  ]) {
    const bad = structuredClone(receipt);
    bad.new_entries[hash].nar_size = info.narSize;
    mutate(bad);
    assert.throws(() => validateReceipt(closure, bad, publicKey));
  }
});

test('构建依赖回执也必须与真实捕获元数据核对', () => {
  const valid = structuredClone(receipt);
  valid.new_entries[hash].nar_size = info.narSize;
  const capture = { ...closure, paths: [], capturePaths: [info] };
  validateReceipt(capture, valid, publicKey);
  assert.throws(() => validateReceipt({ ...capture, capturePaths: [] }, valid, publicKey), /捕获集合之外/);
  assert.throws(() => validateReceipt({ ...capture, capturePaths: [{ ...info, narSize: info.narSize + 1 }] }, valid, publicKey), /原始 NAR 大小错误/);
});

test('拒绝缺失、越界或漏掉新上传条目的续期集合', () => {
  for (const observed_paths of [undefined, [], [hash, hash], ['1'.repeat(32)]]) {
    const invalid = structuredClone(receipt);
    invalid.new_entries[hash].nar_size = info.narSize;
    invalid.observed_paths = observed_paths;
    assert.throws(() => validateReceipt(closure, invalid, publicKey), /续期/);
  }
});

test('拒绝未完成或未验证的上传回执续期', () => {
  for (const upload_complete of [false, undefined]) {
    const invalid = structuredClone(receipt);
    invalid.new_entries[hash].nar_size = info.narSize;
    invalid.upload_complete = upload_complete;
    assert.throws(() => validateReceipt(closure, invalid, publicKey), /上传未完整完成/);
  }
});
