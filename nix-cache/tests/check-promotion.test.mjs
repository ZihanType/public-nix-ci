import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { checkBuild, checkPlatform } from '../check-promotion.mjs';

const { info, entry } = JSON.parse(readFileSync(new URL('metadata-fixture.json', import.meta.url)));
entry.nar_size = info.narSize;
const hash = info.path.slice(11, 43);
const system = 'aarch64-darwin';
const build = {
  closure: { system, capturePaths:[info], attempt:'1' },
  receipt: { observed_paths:[hash], new_entries:{} },
};
const index = { manifests: [{ platform:{architecture:'arm64', os:'darwin'}, digest:'darwin' }] };

test('重跑仅接受对应平台、提交和锁文件的完整回执', () => {
  const env = {
    NIXCACHE_REVISION:'revision', NIXCACHE_LOCK_HASH:'lock', NIXCACHE_REPO:'fixture/cache',
    NIXCACHE_PUBLIC_KEY:'zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=',
  };
  const target = {system};
  const closure = { ...build.closure, ...target, revision:'revision', lockHash:'lock',
    paths:[info], roots:[info.path], probe:info.path };
  const receipt = { ...build.receipt, system, repo:env.NIXCACHE_REPO, public_key:env.NIXCACHE_PUBLIC_KEY,
    upload_complete:true, new_entries:{[hash]:entry}, active_gc_roots:[hash], stats:{built_paths:1,uploaded_blobs:1} };
  checkBuild(target, closure, receipt, env);
  for (const mismatch of [{system:'x86_64-linux'}, {revision:'other'}, {lockHash:'other'}]) {
    assert.throws(() => checkBuild(target, {...closure, ...mismatch}, receipt, env), /重新运行完整工作流/);
  }
  assert.throws(() => checkBuild(target, closure, {...receipt,upload_complete:false}, env), /未完整/);
});
function client(existing = entry) {
  return {
    manifest: async digest => {
      assert.equal(digest, 'darwin');
      return {data:{layers:[{digest:'root'}]}};
    },
    metadata: async digest => {
      if (digest === 'root') return {data:{system, shards:[{prefix:'7m', entry_count:1, blob_digest:'shard'}]}};
      assert.equal(digest,'shard');
      return {data:{prefix:'7m', entries:{[hash]:existing}}};
    },
    blobSize: async () => { throw new Error('首轮不得检查历史依赖的归档'); },
  };
}

test('已复用的路径也逐项对照当前生产索引', async () => {
  await checkPlatform(build, index, client(), '1');
  for (const change of [{narSize:1}, {narHash:'sha256-' + Buffer.alloc(32).toString('base64')}, {references:[info.path]}]) {
    const other = structuredClone(build);
    Object.assign(other.closure.capturePaths[0], change);
    await assert.rejects(checkPlatform(other, index, client(), '1'), /生产索引冲突/);
  }
});

test('区分新上传和被 GC 删除的复用路径', async () => {
  await assert.rejects(checkPlatform(build, index, client({...entry,nar_size:1}), '1'), /生产索引冲突/);
  const empty = {manifests:[]};
  await assert.rejects(checkPlatform(build, empty, client(), '1'), /缺少复用路径/);
  await checkPlatform({...build, receipt:{...build.receipt, new_entries:{[hash]:entry}}}, empty, client(), '1');
});

test('只重跑失败平台时检查旧回执归档是否仍存在', async () => {
  const registry = client();
  registry.blobSize = async () => null;
  await assert.rejects(checkPlatform(build, index, registry, '2'), /归档/);
  registry.blobSize = async digest => {
    assert.equal(digest,entry.nar_digest);
    return entry.narinfo_meta.file_size;
  };
  await checkPlatform(build, index, registry, '2');
});
