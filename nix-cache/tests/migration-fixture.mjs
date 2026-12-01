// 仅用于本次迁移的本地协议检查，不连接真实服务。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
const blobs = new Map();
const manifests = new Map();
const expectedNars = [];
const mounted = new Set();
const publishedManifests = new Map();
const hash = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
function blob(value) { const digest = hash(value); blobs.set(digest, value); return { digest, size: value.length }; }
function manifest(value) { const bytes = Buffer.from(JSON.stringify(value)); const digest = hash(bytes); manifests.set(digest, bytes); return digest; }
const config = { ...blob(Buffer.from('{}')), mediaType: 'application/vnd.oci.image.config.v1+json' };
const platforms = [];
for (const [architecture, os, system, storeHash] of [['arm64', 'darwin', 'aarch64-darwin', 'a'.repeat(32)], ['amd64', 'linux', 'x86_64-linux', 'b'.repeat(32)]]) {
  const nar = blob(Buffer.from(system));
  expectedNars.push(nar.digest);
  const shard = blob(zstdCompressSync(Buffer.from(JSON.stringify({ entries: { [storeHash]: { nar_digest: nar.digest, narinfo_meta: { store_path: `/nix/store/${storeHash}-nixcache-probe` } } } }))));
  const root = blob(zstdCompressSync(Buffer.from(JSON.stringify({ repo: 'zihantype/public-nix-ci', registry: 'ghcr.io', merkle_root: 'unchanged-merkle', shards: [{ entry_count: 1, blob_digest: shard.digest }] }))));
  const digest = manifest({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config, layers: [{ ...root, mediaType: 'application/octet-stream' }] });
  platforms.push({ digest, platform: { architecture, os } });
}
const top = manifest({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: platforms });
const json = value => new Response(JSON.stringify(value), { status: 200 });
globalThis.fetch = async function(input, options = {}) {
  const url = new URL(input);
  if (url.hostname === 'api.github.com') {
    const target = decodeURIComponent(url.pathname).includes('public-nix-ci-private');
    assert.equal(options.method ?? 'GET', 'GET');
    return json({ name: target ? 'public-nix-ci-private/nix-cache' : 'public-nix-ci/nix-cache', visibility: target && process.env.MOCK_TARGET_PUBLIC !== 'true' ? 'private' : 'public' });
  }
  assert.equal(url.hostname, 'ghcr.io');
  if (url.pathname === '/token') {
    const authenticated = Boolean(options.headers?.Authorization);
    if (!authenticated && url.searchParams.get('scope').includes('public-nix-ci-private')) return new Response(null, { status: 403 });
    return json({ token: 'mock-registry-token' });
  }
  const target = url.pathname.includes('public-nix-ci-private');
  if (process.env.MOCK_TARGET_PUBLIC === 'true' && target) throw new Error('目标公开时不应发起注册表写入。');
  if (target && options.method === 'POST') {
    const digest = url.searchParams.get('mount');
    if (!digest) return new Response(null, { status: 202, headers: { Location: 'https://ghcr.io/v2/zihantype/public-nix-ci-private/nix-cache/blobs/uploads/test' } });
    assert.ok(blobs.has(digest));
    mounted.add(digest);
    return new Response(null, { status: 201 });
  }
  if (target && options.method === 'PUT') {
    if (url.pathname.includes('/blobs/uploads/')) {
      const bytes = Buffer.from(options.body);
      const digest = hash(bytes);
      assert.equal(digest, url.searchParams.get('digest'));
      blobs.set(digest, bytes);
      mounted.add(digest);
      return new Response(null, { status: 201 });
    }
    const manifestBytes = Buffer.from(options.body);
    const manifestDigest = hash(manifestBytes);
    const reference = url.pathname.split('/').at(-1);
    if (reference.startsWith('sha256:')) assert.equal(reference, manifestDigest, '清单摘要必须匹配新内容');
    publishedManifests.set(manifestDigest, manifestBytes);
    const published = JSON.parse(manifestBytes.toString());
    for (const child of published.manifests ?? []) {
      assert.ok(publishedManifests.has(child.digest), '顶层索引必须引用迁移后的子清单');
      assert.equal(child.size, publishedManifests.get(child.digest).length, '子清单大小必须同步更新');
    }
    if (published.layers?.length) {
      const root = JSON.parse(zstdDecompressSync(blobs.get(published.layers[0].digest)).toString());
      assert.equal(root.repo, 'zihantype/public-nix-ci-private', '迁移后的根索引必须匹配私有命名空间');
      assert.equal(root.merkle_root, 'unchanged-merkle', '迁移不能改动分片 Merkle 根');
    }
    if (url.pathname.endsWith('/cache-index')) for (const digest of blobs.keys()) assert.ok(mounted.has(digest), '顶层索引发布前必须复制所有 blob');
    return new Response(null, { status: 201 });
  }
  const ref = url.pathname.split('/').at(-1);
  if (url.pathname.includes('/manifests/')) {
    const data = manifests.get(ref === 'cache-index' ? top : ref);
    assert.ok(data);
    return new Response(data, { status: 200 });
  }
  if (url.pathname.includes('/blobs/')) {
    assert.ok(blobs.has(ref));
    return new Response(blobs.get(ref), { status: 200 });
  }
  throw new Error('未预期的测试请求：' + url.pathname);
};
process.on('exit', code => {
  if (code === 0 && process.argv.includes('--migrate')) for (const digest of expectedNars) assert.ok(mounted.has(digest), '必须复制只由分片引用的 NAR');
});
