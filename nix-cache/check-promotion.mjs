// ADR-0007：发布前检查同一平台的路径冲突和过期回执。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInventoryClient, parallel } from './cache-inventory.mjs';
import { hashBytes, references, validateReceipt } from './receipt-metadata.mjs';

function fingerprint({ path, narHash, narSize, references: refs }) {
  assert.ok(Number.isSafeInteger(narSize) && narSize > 0);
  return JSON.stringify([path, hashBytes(narHash).toString('hex'), narSize, references(refs)]);
}

// 从已提交的顶层索引取不可变描述符。OCI 的架构名与 Nix 不同。
function platformName({ architecture, os }) {
  const arch = { amd64:'x86_64', arm64:'aarch64' }[architecture] ?? architecture;
  return arch + '-' + os;
}

export async function checkPlatform({ closure, receipt }, index, client, attempt) {
  const { system } = closure;
  // 复用的条目只在 observed_paths 留下哈希，需以本地捕获的完整元数据核对。
  const captured = new Map(closure.capturePaths.map(info => [info.path.slice(11, 43), fingerprint(info)]));
  assert.equal(captured.size, closure.capturePaths.length, '捕获记录中存在重复的路径哈希');
  const available = new Map(Object.entries(receipt.new_entries));
  const descriptors = index.manifests.filter(item => platformName(item.platform) === system);
  assert.ok(descriptors.length <= 1, '平台索引重复');
  if (descriptors.length) {
    const manifest = await client.manifest(descriptors[0].digest);
    const {data:root} = await client.metadata(manifest.data.layers[0].digest);
    assert.equal(root.system, system);
    // v2.0.0 的分片前缀是 store 哈希的前两位。仅核对本轮涉及的分片。
    const prefixes = new Set([...captured.keys()].map(hash => hash.slice(0, 2)));
    const shards = root.shards.filter(shard => prefixes.has(shard.prefix) && shard.entry_count > 0);
    await parallel(shards, async shard => {
      const {data} = await client.metadata(shard.blob_digest);
      assert.equal(data.prefix, shard.prefix);
      assert.equal(Object.keys(data.entries).length, shard.entry_count);
      for (const [hash, entry] of Object.entries(data.entries)) {
        if (!captured.has(hash)) continue;
        const meta = entry.narinfo_meta;
        const value = fingerprint({path:meta.store_path, narHash:meta.nar_hash, narSize:entry.nar_size, references:meta.references});
        if (captured.get(hash) !== value) throw new Error(`${system} 生产索引冲突：${hash}`);
        if (!available.has(hash)) available.set(hash, entry);
      }
    });
  }

  const reused = new Map();
  for (const hash of receipt.observed_paths) {
    const entry = available.get(hash);
    assert.ok(entry, `${system} 缺少复用路径：${hash}，请重新运行完整工作流`);
    // 两次尝试间可能发生 GC。只对复用的平台追加 HEAD，不下载 NAR。
    if (closure.attempt !== attempt) reused.set(entry.nar_digest, entry.narinfo_meta.file_size);
  }
  await parallel([...reused], async ([digest, size]) => {
    assert.equal(await client.blobSize(digest), size, '旧回执的归档已失效，请重新运行完整工作流');
  });
  console.log(`${system}：核对 ${captured.size} 条路径和 ${reused.size} 份重跑归档。`);
}

export function checkBuild({ system }, closure, receipt, env) {
  assert.ok(closure.system === system &&
    closure.revision === env.NIXCACHE_REVISION && closure.lockHash === env.NIXCACHE_LOCK_HASH,
  '平台或输入已变化，请重新运行完整工作流');
  assert.ok(closure.roots.length && closure.roots.every(root => closure.paths.some(item => item.path === root)),
    '闭包缺少根产物');
  assert.equal(receipt.repo, env.NIXCACHE_REPO);
  assert.equal(receipt.active_gc_roots.length, closure.capturePaths.length);
  assert.equal(receipt.stats.built_paths, receipt.stats.uploaded_blobs);
  assert.equal(Object.keys(receipt.new_entries).length, receipt.stats.uploaded_blobs);
  assert.ok(Object.values(receipt.new_entries).some(entry => entry.narinfo_meta.store_path === closure.probe),
    '回执缺少本平台探针');
  validateReceipt(closure, receipt, env.NIXCACHE_PUBLIC_KEY);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const targets = JSON.parse(env.NIXCACHE_TARGETS);
  assert.ok(targets.length, '没有构建平台');
  const client = createInventoryClient(env);
  const baseline = await client.manifest('cache-index');
  assert.ok(baseline, '无法验证当前生产索引，停止发布');
  for (const target of targets) {
    const read = kind => JSON.parse(readFileSync(join(env.RUNNER_TEMP, kind + 's', `${kind}-${target.system}.json`)));
    const closure = read('closure'), receipt = read('receipt');
    checkBuild(target, closure, receipt, env);
    await checkPlatform({closure, receipt}, baseline.data, client, env.GITHUB_RUN_ATTEMPT);
  }
}
