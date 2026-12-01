import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { validateReceipt } from '../receipt-metadata.mjs';

// 本次真实失败的 jq 手册产物：zstd 比原始 NAR 大 9 字节，签名覆盖原始大小。
const { info, entry } = JSON.parse(readFileSync(new URL('./metadata-fixture.json', import.meta.url)));
const publicKey = 'zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=';
const hash = info.path.slice(11, 43);
const closure = { system: 'aarch64-darwin', paths: [info] };
const receipt = { system: closure.system, public_key: publicKey, new_entries: { [hash]: entry } };

test('拒绝原始大小被压缩大小覆盖的真实回执', () => {
  assert.throws(() => validateReceipt(closure, receipt, publicKey), /原始 NAR 大小错误/);
});
test('只修复大小，保持 blob、签名、引用和原始回执不变', () => {
  const { receipt: fixed, repaired } = validateReceipt(closure, receipt, publicKey, { repair: true });
  assert.equal(repaired, 1);
  const expected = structuredClone(receipt);
  expected.new_entries[hash].nar_size = info.narSize;
  assert.deepEqual(fixed, expected);
  assert.equal(receipt.new_entries[hash].nar_size, entry.nar_size);
  assert.equal(validateReceipt(closure, fixed, publicKey).repaired, 0);
});
test('拒绝内容、引用、公钥、签名或未知大小错误', () => {
  for (const mutate of [
    value => { value.new_entries[hash].narinfo_meta.nar_hash = 'sha256-' + Buffer.alloc(32).toString('base64'); },
    value => { value.new_entries[hash].narinfo_meta.references = ['/nix/store/11111111111111111111111111111111-other']; },
    value => { value.public_key = 'wrong:key'; },
    value => { value.new_entries[hash].narinfo_meta.signatures = []; },
    value => { value.new_entries[hash].nar_size++; },
  ]) {
    const bad = structuredClone(receipt); mutate(bad);
    assert.throws(() => validateReceipt(closure, bad, publicKey, { repair: true }));
  }
});
