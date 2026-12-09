import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { createInventoryClient, scanInventory } from '../cache-inventory.mjs';
import { reportCacheSize } from '../cache-size.mjs';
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

test('每日存储报告不要求上传来源，采集失败仍保存已核实内容与采集时间', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'storage-report-'));
  try {
    const f = fixture(), output = join(directory, 'report.json'), summary = join(directory, 'summary.md');
    const fake = async (url, options) => {
      if (String(url).endsWith('/blobs/' + f.shared) && options.method === 'HEAD') return new Response(null, {status:403});
      return f.fake(url, options);
    };
    const report = await reportCacheSize({NIXCACHE_REPO:'fixture/cache', GITHUB_TOKEN:'secret', NIXCACHE_REPORT_FILE:output, GITHUB_STEP_SUMMARY:summary}, fake);
    assert.equal(report.inventory.complete, false);
    assert.ok(report.inventory.totalBytes > 0);
    assert.equal(report.uploads, undefined);
    assert.ok(Date.parse(report.startedAt) <= Date.parse(report.measuredAt));
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), report);
    assert.match(readFileSync(summary, 'utf8'), /统计不完整/);
    assert.doesNotMatch(readFileSync(summary, 'utf8'), /上传来源|本次实际上传/);
  } finally { rmSync(directory, {recursive:true, force:true}); }
});

test('独立统计 CLI 在采集失败时返回失败并保留部分报告', () => {
  const directory = mkdtempSync(join(tmpdir(), 'storage-cli-'));
  try {
    const offline = join(directory, 'offline.mjs'), output = join(directory, 'report.json');
    writeFileSync(offline, 'globalThis.fetch = async () => new Response(null, {status:403});\n');
    const result = spawnSync(process.execPath, ['--import', offline, fileURLToPath(new URL('../cache-size.mjs', import.meta.url))], {
      env:{...process.env, NIXCACHE_REPO:'fixture/cache', GITHUB_TOKEN:'fixture', NIXCACHE_REPORT_FILE:output, GITHUB_STEP_SUMMARY:join(directory,'summary.md')}, encoding:'utf8',
    });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(readFileSync(output, 'utf8')).inventory.complete, false);
    assert.match(result.stdout, /::error::存储统计不完整/);
  } finally { rmSync(directory, {recursive:true, force:true}); }
});

// 本次修复要求有限重试；替换退避时钟，保留真实请求与响应体处理路径。
function immediateRetries(t) {
  const waits = [];
  t.mock.method(globalThis, 'setTimeout', (callback, milliseconds) => {
    waits.push(milliseconds);
    queueMicrotask(callback);
  });
  return waits;
}
const resetError = () => new TypeError('fetch failed', {cause:Object.assign(new Error('connection reset'), {code:'ECONNRESET'})});

test('统计的鉴权、版本枚举、清单、元数据及 HEAD 均能有限恢复连接失败', async t => {
  const waits = immediateRetries(t);
  for (const operation of ['token', 'versions', 'manifest', 'metadata', 'blobSize']) {
    const f = fixture(), metadata = [...f.blobs.keys()][0];
    let attempts = 0;
    const fake = async (input, options) => {
      const url = new URL(input);
      const target = operation === 'token' ? url.pathname === '/token'
        : operation === 'versions' ? url.origin === 'https://api.github.com'
        : operation === 'manifest' ? url.pathname.endsWith('/manifests/cache-index')
        : operation === 'metadata' ? url.origin === 'https://cdn.example'
        : options.method === 'HEAD';
      if (target && ++attempts <= 2) throw resetError();
      return f.fake(input, options);
    };
    const client = createInventoryClient({NIXCACHE_REPO:'fixture/cache', GITHUB_TOKEN:'secret'}, fake);
    waits.length = 0;
    if (operation === 'versions') assert.equal((await client.versions(1)).length, 2);
    else if (operation === 'metadata') assert.ok((await client.metadata(metadata)).data.entries);
    else if (operation === 'blobSize') assert.equal(await client.blobSize(f.shared), 2048);
    else assert.equal((await client.manifest('cache-index')).digest, f.top);
    assert.equal(attempts, 3, operation);
    assert.deepEqual(waits, [1000, 2000], operation);
  }
});

test('元数据正文中断重新请求原始对象，重新获取重定向且跨域不携带认证', async t => {
  const waits = immediateRetries(t), f = fixture(), digest = [...f.blobs.keys()][0];
  let attempts = 0, redirects = 0;
  const fake = async (input, options) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/blobs/' + digest)) {
      redirects++;
      return new Response(null, {status:307, headers:{Location:`https://cdn.example/${digest}?sig=${redirects}`}});
    }
    if (url.origin === 'https://cdn.example') {
      assert.equal(options.headers.Authorization, undefined);
      if (++attempts <= 2) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('partial')); },
        pull(controller) { controller.error(new TypeError('terminated', {cause:resetError()})); },
      }));
    }
    return f.fake(input, options);
  };
  const record = await createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake).metadata(digest);
  assert.ok(record.data.entries);
  assert.equal(attempts, 3);
  assert.equal(redirects, 3);
  assert.deepEqual(waits, [1000, 2000]);
});

test('HTTP 临时错误与超时共用三次尝试，重试前释放响应并遵守 Retry-After 上限', async t => {
  const waits = immediateRetries(t), f = fixture();
  let attempts = 0, cancelled = false;
  const fake = async (input, options) => {
    if (new URL(input).pathname.endsWith('/manifests/cache-index')) {
      if (++attempts === 1) return new Response(new ReadableStream({cancel(){cancelled = true;}}), {status:503, headers:{'Retry-After':'999'}});
      assert.ok(cancelled);
      if (attempts === 2) throw new DOMException('request timed out', 'TimeoutError');
    }
    return f.fake(input, options);
  };
  const record = await createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake).manifest('cache-index');
  assert.equal(record.digest, f.top);
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [10000, 2000]);
});

test('连接错误耗尽后报告生产阶段、操作、摘要、次数及原始错误码', async t => {
  immediateRetries(t);
  const f = fixture(), digest = JSON.parse(f.manifests.get(f.top)).manifests[0].digest;
  let attempts = 0;
  const fake = async (input, options) => {
    if (new URL(input).pathname.endsWith('/manifests/' + digest)) { attempts++; throw resetError(); }
    return f.fake(input, options);
  };
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake));
  assert.equal(attempts, 3);
  assert.equal(report.complete, false);
  assert.ok(report.totalBytes > 0);
  const failure = report.failures.find(item => item.reference === digest);
  assert.equal(failure.phase, 'production-metadata');
  assert.equal(failure.operation, 'manifest');
  assert.equal(failure.current, true);
  assert.equal(failure.attempts, 3);
  assert.equal(failure.stage, 'request');
  assert.equal(failure.error.cause.code, 'ECONNRESET');
});

test('权限错误仅尝试一次，HTTP 状态与历史归属写入机器报告和脱敏日志', async t => {
  immediateRetries(t);
  const f = retiredLedgerFixture({missingStatus:403}), logs = [];
  t.mock.method(console, 'log', line => logs.push(line));
  let attempts = 0;
  const fake = async (input, options) => {
    if (new URL(input).pathname.endsWith('/manifests/' + f.missing)) attempts++;
    return f.fake(input, options);
  };
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake));
  assert.equal(report.complete, false);
  assert.equal(attempts, 1);
  const failure = report.failures.find(item => item.reference === f.missing);
  assert.equal(failure.phase, 'history-metadata');
  assert.equal(failure.current, false);
  assert.equal(failure.status, 403);
  assert.equal(failure.attempts, 1);
  assert.ok(logs.some(line => line.includes(f.missing) && line.includes('403')));
});

test('摘要、解压及 JSON 校验失败不重试，并保留安全的异常详情', async t => {
  const waits = immediateRetries(t);
  for (const mode of ['digest', 'zstd', 'json']) {
    const f = fixture();
    const bytes = mode === 'json' ? zstdCompressSync(Buffer.from('{broken-json')) : Buffer.from('not-zstd');
    const digest = mode === 'digest' ? hash('different-content') : hash(bytes);
    let attempts = 0;
    const fake = async (input, options) => {
      if (new URL(input).pathname.endsWith('/blobs/' + digest)) { attempts++; return new Response(bytes); }
      return f.fake(input, options);
    };
    await assert.rejects(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake).metadata(digest), error => {
      assert.equal(error.details.operation, 'metadata');
      assert.equal(error.details.reference, digest);
      assert.equal(error.details.attempts, 1);
      assert.equal(error.details.status, 200);
      assert.equal(error.details.stage, 'validation');
      assert.ok(error.details.error.message);
      return true;
    });
    assert.equal(attempts, 1, mode);
  }
  assert.deepEqual(waits, []);
});

test('故障详情与日志移除凭据、认证头、签名 URL 和控制字符', async t => {
  immediateRetries(t);
  const f = fixture(), logs = [], secret = 'fixture-private-secret', token = 'fixture-token';
  const basic = Buffer.from('ZihanType:' + secret).toString('base64');
  t.mock.method(console, 'log', line => logs.push(line));
  const fake = async (input, options) => {
    if (new URL(input).origin === 'https://cdn.example') {
      throw new TypeError(`fetch failed ${secret} ${basic} Bearer ${token} https://cdn.example/${token}?sig=private-signature\n::error::untrusted`, {cause:Object.assign(new Error('socket closed'),{code:'ECONNRESET'})});
    }
    return f.fake(input, options);
  };
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:secret}, fake));
  assert.equal(report.complete, false);
  assert.ok(report.failures.length > 0);
  const serialized = JSON.stringify(report.failures) + logs.join('');
  for (const sensitive of [secret, token, basic, 'private-signature', 'https://cdn.example']) assert.ok(!serialized.includes(sensitive), sensitive);
  assert.match(serialized, /REDACTED/);
  assert.ok(report.failures.every(item => !item.error.message.includes('\n')));
});

test('临时正文错误恢复后，完整扫描结果与无故障核算一致且不下载 NAR', async t => {
  immediateRetries(t);
  const f = fixture(), digest = [...f.blobs.keys()][0];
  let attempts = 0;
  const fake = async (input, options) => {
    const url = new URL(input);
    if (url.origin === 'https://cdn.example' && url.pathname === '/' + digest && ++attempts <= 2) {
      return new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}));
    }
    return f.fake(input, options);
  };
  const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake));
  const expected = [...f.manifests.values(), ...f.blobs.values()].reduce((sum, bytes) => sum + bytes.length, 3072);
  assert.equal(attempts, 3);
  assert.equal(report.complete, true, report.issues.join(';'));
  assert.equal(report.totalBytes, expected);
  assert.deepEqual(report.failures, []);
  assert.equal(f.narGets, 0);
});

test('HTTP 临时故障和正文断流耗尽时保留三次尝试、状态与读取阶段', async t => {
  immediateRetries(t);
  for (const mode of ['status', 'body']) {
    const f = fixture(), digest = [...f.blobs.keys()][0];
    let attempts = 0;
    const fake = async (input, options) => {
      if (new URL(input).origin === 'https://cdn.example' && new URL(input).pathname === '/' + digest) {
        attempts++;
        return mode === 'status' ? new Response(null, {status:503})
          : new Response(new ReadableStream({start(controller){controller.error(new TypeError('terminated'));}}));
      }
      return f.fake(input, options);
    };
    const report = await scanInventory(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake));
    assert.equal(report.complete, false);
    assert.equal(attempts, 3);
    const failure = report.failures.find(item => item.reference === digest);
    assert.equal(failure.operation, 'metadata');
    assert.equal(failure.attempts, 3);
    assert.equal(failure.status, mode === 'status' ? 503 : 200);
    assert.equal(failure.stage, mode === 'status' ? 'response' : 'body');
  }
});

test('证书错误与不安全跳转属于确定性错误，不能因外层 fetch failed 而重试', async t => {
  const waits = immediateRetries(t);
  for (const mode of ['certificate', 'redirect']) {
    let attempts = 0;
    const f = fixture();
    const fake = async (input, options) => {
      if (new URL(input).pathname.endsWith('/manifests/cache-index')) {
        attempts++;
        if (mode === 'redirect') return new Response(null, {status:307,headers:{Location:'http://insecure.example/manifest'}});
        throw new TypeError('fetch failed', {cause:Object.assign(new Error('certificate expired'), {code:'CERT_HAS_EXPIRED'})});
      }
      return f.fake(input, options);
    };
    await assert.rejects(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake).manifest('cache-index'));
    assert.equal(attempts, 1, mode);
  }
  assert.deepEqual(waits, []);
});

test('单次尝试的截止时间覆盖正文；正文 AbortError 能按实际超时原因重试', async t => {
  immediateRetries(t);
  const f = fixture(), digest = [...f.blobs.keys()][0], controllers = new Map();
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    assert.equal(milliseconds, 90_000);
    const controller = new AbortController();
    controllers.set(controller.signal, controller);
    return controller.signal;
  });
  let attempts = 0, originalSignal;
  const fake = async (input, options) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/blobs/' + digest)) originalSignal = options.signal;
    if (url.origin === 'https://cdn.example') {
      assert.equal(options.signal, originalSignal);
      if (++attempts <= 2) return new Response(new ReadableStream({start(stream) {
        options.signal.addEventListener('abort', () => stream.error(new DOMException('body aborted', 'AbortError')), {once:true});
        queueMicrotask(() => controllers.get(options.signal).abort(new DOMException('deadline reached', 'TimeoutError')));
      }}));
    }
    return f.fake(input, options);
  };
  assert.ok((await createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake).metadata(digest)).data.entries);
  assert.equal(attempts, 3);
});

test('令牌响应校验失败只请求一次，保留状态与次数且不输出响应内容', async t => {
  const waits = immediateRetries(t);
  for (const body of ['{broken unparseable-private-token', 'null', '{}']) {
    let attempts = 0;
    const fake = async input => {
      assert.equal(new URL(input).pathname, '/token');
      attempts++;
      return new Response(body);
    };
    await assert.rejects(createInventoryClient({NIXCACHE_REPO:'fixture/cache',GITHUB_TOKEN:'secret'}, fake).manifest('cache-index'), error => {
      assert.equal(error.details.attempts, 1);
      assert.equal(error.details.status, 200);
      assert.equal(error.details.stage, 'validation');
      assert.ok(!JSON.stringify(error.details).includes('unparseable-private-token'));
      return true;
    });
    assert.equal(attempts, 1);
  }
  assert.deepEqual(waits, []);
});
