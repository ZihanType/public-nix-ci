// 发布前把回执与真实系统闭包核对，避免压缩大小污染 Nix 签名指纹。
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const alphabet = '0123456789abcdfghijklmnpqrsvwxyz';
export function hashBytes(value) {
  if (value.startsWith('sha256-')) return Buffer.from(value.slice(7), 'base64');
  assert.ok(value.startsWith('sha256:'), '只接受 SHA-256 NAR 散列');
  const text = value.slice(7);
  if (/^[a-f0-9]{64}$/.test(text)) return Buffer.from(text, 'hex');
  assert.match(text, /^[0123456789abcdfghijklmnpqrsvwxyz]{52}$/);
  const bytes = Buffer.alloc(32);
  for (let n = 0; n < text.length; n++) {
    const value = alphabet.indexOf(text[text.length - 1 - n]);
    const bit = n * 5, index = Math.floor(bit / 8), shift = bit % 8;
    if (index < bytes.length) bytes[index] |= value << shift;
    if (index + 1 < bytes.length) bytes[index + 1] |= value >> (8 - shift);
  }
  return bytes;
}
function nix32(bytes) {
  let text = '';
  for (let n = Math.ceil(bytes.length * 8 / 5) - 1; n >= 0; n--) {
    const bit = n * 5, index = Math.floor(bit / 8), shift = bit % 8;
    text += alphabet[((bytes[index] >> shift) | ((bytes[index + 1] ?? 0) << (8 - shift))) & 31];
  }
  return text;
}
export const references = values => values.map(value => value.startsWith('/nix/store/') ? value : '/nix/store/' + value).sort();

export function validateReceipt(closure, receipt, publicKey) {
  assert.equal(receipt.system, closure.system);
  assert.equal(receipt.upload_complete, true, '回执上传未完整完成，不能续期');
  assert.equal(receipt.public_key, publicKey);
  const [name, encoded] = publicKey.split(':');
  const bytes = Buffer.from(encoded, 'base64');
  assert.equal(bytes.length, 32);
  // RFC 8410 的 Ed25519 SubjectPublicKeyInfo 前缀，后接原始 32 字节公钥。
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), bytes]), format: 'der', type: 'spki' });
  const expected = new Map((closure.capturePaths ?? closure.paths).map(item => [item.path, item]));
  assert.ok(Array.isArray(receipt.observed_paths), '回执缺少上传续期集合，需升级 capture 工具');
  const observed = new Set(receipt.observed_paths);
  assert.equal(observed.size, receipt.observed_paths.length, '续期集合有重复路径');
  const candidates = new Set([...expected.keys()].map(path => path.slice(11, 43)));
  for (const hash of observed) {
    assert.match(hash, /^[0123456789abcdfghijklmnpqrsvwxyz]{32}$/);
    assert.ok(candidates.has(hash), '续期集合包含捕获集合之外的路径');
  }
  for (const [hash, entry] of Object.entries(receipt.new_entries)) {
    assert.ok(observed.has(hash), '新上传条目未包含在续期集合中');
    const meta = entry.narinfo_meta;
    assert.equal(meta.store_path.slice('/nix/store/'.length, '/nix/store/'.length + 32), hash);
    const info = expected.get(meta.store_path);
    if (closure.capturePaths) assert.ok(info, '回执包含捕获集合之外的路径');
    const rawSize = info?.narSize ?? entry.nar_size;
    assert.ok(Number.isSafeInteger(rawSize) && rawSize > 0);
    assert.equal(entry.nar_size, rawSize, `原始 NAR 大小错误：${hash}`);
    if (info) {
      assert.deepEqual(hashBytes(meta.nar_hash), hashBytes(info.narHash), '回执 NAR 散列与构建闭包不同');
      assert.deepEqual(references(meta.references), references(info.references), '回执运行时引用与构建闭包不同');
    }
    const fingerprint = Buffer.from(`1;${meta.store_path};sha256:${nix32(hashBytes(meta.nar_hash))};${rawSize};${references(meta.references).join(',')}`);
    assert.ok(meta.signatures.some(signature => signature.startsWith(name + ':')
      && verify(null, fingerprint, key, Buffer.from(signature.slice(name.length + 1), 'base64'))), '回执没有覆盖真实内容和大小的有效专用签名');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [closurePath, receiptPath, ...extra] = process.argv.slice(2);
  assert.ok(closurePath && receiptPath && extra.length === 0, '用法：closure.json receipt.json');
  const closure = JSON.parse(readFileSync(closurePath));
  const receipt = JSON.parse(readFileSync(receiptPath));
  validateReceipt(closure, receipt, process.env.NIXCACHE_PUBLIC_KEY);
  console.log(JSON.stringify({ system: closure.system, entries: Object.keys(receipt.new_entries).length, signatures: 'valid' }));
}
