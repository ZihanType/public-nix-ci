import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

// GC 删除 NAR 版本并提交新账本后，旧账本仍保存被删除清单的摘要。
function retiredLedgerFixture({current = false, listed = false, missingStatus = 404} = {}) {
  const f = fixture(), deleted = hash('retired-nar'), missing = hash('retired-nar-manifest');
  const add = (map, data) => { const digest = hash(data); map.set(digest, data); return digest; };
  const ledgerData = zstdCompressSync(Buffer.from(JSON.stringify({uploads:{}, nars:{[deleted]:{manifest_digest:missing, compressed_size:4096}}})));
  const ledger = add(f.blobs, ledgerData), config = hash('{}');
  const ledgerManifest = add(f.manifests, Buffer.from(JSON.stringify({
    config:{digest:config,size:f.blobs.get(config).length,mediaType:'application/json'},
    layers:[{digest:ledger,size:ledgerData.length,mediaType:'application/vnd.nixcache.upload-ledger.v1+json+zstd'}],
  })));
  const top = current ? add(f.manifests, Buffer.from(JSON.stringify({
    ...JSON.parse(f.manifests.get(f.top)), annotations:{'org.nixos.nixcache.upload-ledger.v1':ledgerManifest},
  }))) : f.top;
  const fake = async (input, options) => {
    const url = new URL(input);
    if (url.origin === 'https://api.github.com') {
      return Response.json([...f.manifests.keys(), ...(listed ? [missing] : [])].map(name => ({name})));
    }
    if (url.pathname.endsWith('/manifests/cache-index')) return new Response(f.manifests.get(top));
    if (url.pathname.endsWith('/manifests/' + missing)) return new Response(null, {status:missingStatus});
    return f.fake(input, options);
  };
  return {...f, fake, missing};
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

test('历史账本引用已回收的 NAR 清单时，可读取内容仍可完整核算', async () => {
  const f = retiredLedgerFixture();
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake));
  assert.equal(report.complete, true, report.issues.join(';'));
  const expected = [...f.manifests.values(), ...f.blobs.values()].reduce((sum, bytes) => sum + bytes.length, 3072);
  assert.equal(report.totalBytes, expected);
  assert.equal(report.categories[0].bytes, 2048);
  assert.equal(report.categories[1].bytes, 1024);
});

test('当前账本或活跃版本缺失 NAR 清单时，仍须报告统计不完整', async () => {
  for (const options of [{current:true}, {listed:true}]) {
    const f = retiredLedgerFixture(options);
    const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake));
    assert.equal(report.complete, false);
    assert.ok(report.issues.includes('部分清单在扫描期间不可读取'));
  }
});

test('历史账本之外的索引仍引用缺失清单时，不能因账本旧引用而忽略', async () => {
  const f = retiredLedgerFixture();
  const index = Buffer.from(JSON.stringify({manifests:[{digest:f.missing,size:0}]}));
  f.manifests.set(hash(index), index);
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake));
  assert.equal(report.complete, false);
  assert.ok(report.issues.includes('部分清单在扫描期间不可读取'));
});

test('历史账本引用清单的权限错误仍须报告统计不完整', async () => {
  const f = retiredLedgerFixture({missingStatus:403});
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, f.fake));
  assert.equal(report.complete, false);
  assert.ok(report.issues.includes('部分元数据读取或校验失败'));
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


// 实际调用下载脚本再解析产物，覆盖含下划线的 x86_64-linux 来源。
test('下载和汇总均包含两个平台及发布计量，不遗漏 x86_64-linux', () => {
  const directory = mkdtempSync(join(tmpdir(), 'collect-uploads-'));
  try {
    const bin = join(directory, 'bin'), uploads = join(directory, 'uploads');
    mkdirSync(bin);
    const fake = join(bin, 'gh');
    writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const names = ['nixcache-upload-build-aarch64-darwin-attempt-1','nixcache-upload-build-x86_64-linux-attempt-1','nixcache-upload-publish-attempt-1'];
const args = process.argv.slice(2);
if (args[0] === 'api') {
  console.log(JSON.stringify([{artifacts:names.map(name=>({name}))}]));
} else {
  const name = args[args.indexOf('--name')+1], dir = args[args.indexOf('--dir')+1];
  if (!names.includes(name)) process.exit(1);
  fs.mkdirSync(dir,{recursive:true});
  const journal = [{event:'journal',version:1},{event:'begin',id:'one'},{event:'end',id:'one',body_bytes:624}];
  fs.writeFileSync(path.join(dir,'capture-1.jsonl'),journal.map(row=>JSON.stringify(row)).join('\\n')+'\\n');
}
`);
    chmodSync(fake, 0o755);
    const result = spawnSync('bash', [fileURLToPath(new URL('../collect-upload-metrics.sh', import.meta.url))], {
      env: {...process.env, PATH:bin+':'+process.env.PATH, GITHUB_REPOSITORY:'fixture/cache', GITHUB_RUN_ID:'123', NIXCACHE_UPLOADS_DIR:uploads}, encoding:'utf8',
    });
    assert.equal(result.status,0,result.stderr);
    const expected = expectedUploadSources([
      ...['Build Avalon','Build work-ubuntu'].map(name=>({name,run_attempt:1,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'success'}]})),
      {name:'发布、回收并验证 OCI 缓存索引',run_attempt:1,steps:[{name:'统一发布生产索引',conclusion:'success'}]},
    ]);
    const report = readUploadSources(uploads,expected);
    assert.equal(report.complete,true,report.issues.join(';'));
    assert.equal(report.bytes,624*3);
    assert.equal(report.sources.length,3);
    // 即使任务列表未返回该来源，目录发现也不能遗漏 Linux 记录。
    const discovered = readUploadSources(uploads,[]);
    assert.equal(discovered.sources.length,3);
    assert.equal(discovered.bytes,report.bytes);
  } finally {rmSync(directory,{recursive:true,force:true});}
});

// GitHub 给复用成功任务分配新 ID/run_attempt，但起止时间仍属于原始执行。
test('仅重跑其他任务时，复用的上传阶段不能被误判为缺少新计量', () => {
  const original = {
    name:'Build work-ubuntu', started_at:'2026-12-03T20:12:33Z', completed_at:'2026-12-03T20:19:53Z',
    steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'success'}],
  };
  const copies = [4,2,1,3].map(attempt=>({...original,id:100+attempt,run_attempt:attempt}));
  const root = mkdtempSync(join(tmpdir(),'reused-upload-'));
  try {
    const directory = join(root,'nixcache-upload-build-x86_64-linux-attempt-1');
    mkdirSync(directory);
    writeFileSync(join(directory,'capture.jsonl'),'{"event":"journal","version":1}\n{"event":"begin","id":"one"}\n{"event":"end","id":"one","body_bytes":624}\n');
    const sources = expectedUploadSources(copies);
    const report = readUploadSources(root,sources);
    assert.equal(report.complete,true,report.issues.join(';'));
    assert.equal(sources.length,1);
    assert.equal(report.bytes,624);
    // 真正重新执行的任务具有新的执行时间，仍必须要求它自己的计量文件。
    const actualRerun = {...original,id:105,run_attempt:5,started_at:'2026-12-03T20:30:00Z',completed_at:'2026-12-03T20:31:00Z'};
    const missing = readUploadSources(root,expectedUploadSources([...copies,actualRerun]));
    assert.equal(missing.complete,false);
    assert.deepEqual(missing.issues,['x86_64-linux 上传（第 5 次运行）缺少计量文件']);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
