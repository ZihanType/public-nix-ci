import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { createInventoryClient, scanInventory } from '../cache-inventory.mjs';
import { expectedUploadSources, readUploadSources } from '../cache-size.mjs';
const hash = data => 'sha256:' + createHash('sha256').update(data).digest('hex');

function fixture() {
  const manifests = new Map(), blobs = new Map(), nars = new Map();
  const add = (map, data) => { const digest = hash(data); map.set(digest, data); return digest; };
  const pack = data => add(blobs, zstdCompressSync(Buffer.from(JSON.stringify(data))));
  const shared = hash('shared-nar'), old = hash('old-nar'), deleted = hash('deleted');
  nars.set(shared, 2048); nars.set(old, 1024);
  const shard = pack({entries:{a:{nar_digest:shared, nar_size:99999}}});
  const root = pack({shards:[{entry_count:1, blob_digest:shard}]});
  const history = pack({entries:{a:{nar_digest:shared}, b:{nar_digest:old}, c:{nar_digest:deleted}}});
  const config = add(blobs, Buffer.from('{}'));
  const layer = (digest, mediaType) => ({digest, size:blobs.get(digest).length, mediaType});
  const image = digest => add(manifests, Buffer.from(JSON.stringify({schemaVersion:2,config:layer(config,'application/json'),layers:[layer(digest, 'application/vnd.nix.cache.root.v8+zstd')]})));
  const platform = image(root), historic = image(history);
  // 跨平台、历史和配置的重复摘要只核算一次，清单保存为原始 JSON。
  const top = add(manifests, Buffer.from(JSON.stringify({manifests:[{digest:platform,size:0},{digest:platform,size:0}]})));
  let narGets = 0, cdn = 0;
  const fake = async (input, {method='GET', headers, redirect}) => {
    const url = new URL(input);
    assert.equal(redirect, 'manual');
    if (url.origin === 'https://api.github.com') return Response.json([{name:historic},{name:top}]);
    if (url.origin === 'https://cdn.example') {
      cdn++; assert.equal(headers.Authorization, undefined);
      const digest = url.pathname.slice(1);
      assert.ok(blobs.has(digest), 'CDN 只允许下载元数据');
      return new Response(blobs.get(digest));
    }
    if (url.pathname === '/token') return Response.json({token:'fixture-token'});
    assert.equal(headers.Authorization, 'Bearer fixture-token');
    if (url.pathname.includes('/manifests/')) {
      const reference = url.pathname.split('/manifests/')[1];
      return new Response(manifests.get(reference === 'cache-index' ? top : reference), {status:200});
    }
    const digest = url.pathname.split('/blobs/')[1];
    if (method === 'HEAD') {
      const size = nars.get(digest) ?? blobs.get(digest)?.length;
      return new Response(null, {status:size === undefined ? 404 : 200, headers:size === undefined ? {} : {'Content-Length':String(size)}});
    }
    if (nars.has(digest)) narGets++;
    assert.ok(blobs.has(digest), '禁止下载 NAR');
    return new Response(null, {status:307, headers:{Location:'https://cdn.example/' + digest}});
  };
  return {fake, manifests, blobs, top, shared, old, get narGets(){return narGets;}, get cdn(){return cdn;}};
}

test('存储大小按摘要全包去重，NAR 只做 HEAD，压缩元数据和原始清单各按保存格式核算', async () => {
  const f = fixture();
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake));
  assert.equal(report.complete, true, report.issues.join(';'));
  assert.equal(report.categories[0].bytes, 2048);
  assert.equal(report.categories[1].bytes, 1024);
  const expected = [...f.manifests.values(), ...f.blobs.values()].reduce((sum, bytes) => sum + bytes.length, 3072);
  assert.equal(report.totalBytes, expected);
  assert.equal(report.categories.reduce((sum, part) => sum + part.bytes, 0), expected);
  assert.equal(f.narGets, 0); assert.ok(f.cdn > 0);
});

test('配置等不解码对象也读取实际保存大小，不相信错误的清单声明', async () => {
  const f = fixture(), base = createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake);
  const original = await scanInventory(base);
  const config = hash('{}');
  const report = await scanInventory({...base, blobSize:async digest => digest === config ? 10 : base.blobSize(digest)});
  assert.equal(report.totalBytes, original.totalBytes + 8);
  assert.equal(report.complete, false);
  assert.ok(report.issues.some(issue => issue.includes('大小声明不一致')));
});

test('读取失败或版本扫描中变动必须显示不完整，不能把未知当零', async () => {
  const f = fixture(), base = createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake);
  const report = await scanInventory({...base, blobSize:async digest => {if (digest === f.shared) throw new Error('断连'); return base.blobSize(digest);}});
  assert.equal(report.complete, false);
  assert.equal(report.categories[0].bytes, 0);
  assert.ok(report.issues.length > 0);
  let versionCalls = 0;
  const changed = await scanInventory({...base, versions:async () => [{name:++versionCalls === 1 ? f.top : hash('new-version')}]});
  assert.equal(changed.complete, false);
  assert.ok(changed.issues.includes('扫描期间包版本发生变更'));
});

test('历史清单不能把 HEAD 已确认不存在的 NAR 再算入总量', async () => {
  const f = fixture(), base = createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake);
  const report = await scanInventory({...base, blobSize:async digest => digest === f.shared ? null : base.blobSize(digest)});
  assert.equal(report.complete, false);
  assert.equal(report.categories[0].bytes, 0);
  assert.ok(report.issues.includes('当前生产索引引用的部分 NAR 已不可读取'));
});

test('上传跨重跑尝试累加，已执行却丢失计量的阶段标记不完整', () => {
  const sources = expectedUploadSources([
    {name:'Build Avalon',run_attempt:1,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'failure'}]},
    {name:'Build Avalon',run_attempt:2,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'success'}]},
    {name:'发布、回收并验证 OCI 缓存索引',run_attempt:2,steps:[{name:'统一发布生产索引',conclusion:'success'}]},
    {name:'Build work-ubuntu',run_attempt:1,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'skipped'}]},
  ]);
  assert.equal(sources.length, 3);
  const root = mkdtempSync(join(tmpdir(), 'upload-report-'));
  try {
    for (const source of sources.slice(0, 2)) {
      const dir = join(root, source.key); mkdirSync(dir);
      writeFileSync(join(dir,'capture.jsonl'), '{"event":"journal","version":1}\n{"event":"begin","id":"one"}\n{"event":"end","id":"one","body_bytes":1024}\n');
    }
    const report = readUploadSources(root, sources);
    assert.equal(report.bytes, 2048); assert.equal(report.complete, false);
    assert.match(report.issues[0], /缺少计量/);
  } finally {rmSync(root,{recursive:true,force:true});}
});
