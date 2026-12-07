// 只枚举 GHCR 元数据与 NAR 的 HEAD；按保存格式核算，不下载 NAR、不经过 Worker。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const hash = data => 'sha256:' + createHash('sha256').update(data).digest('hex');
const ledgerKey = 'org.nixos.nixcache.upload-ledger.v1';
const isMetadata = type => /^application\/vnd\.(nix\.cache\.(root|shard)\.v[78]|nixcache\.upload-ledger\.v1\+json)\+zstd$/.test(type ?? '');
const isNar = type => type === 'application/vnd.nixcache.nar.v1';
// 与现有代理一样最多八路请求；统计预算限制错误部署时的扫描成本。
const parallel = async (items, operation) => {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(8, items.length)}, async () => {
    while (next < items.length) await operation(items[next++]);
  }));
};

export function createInventoryClient(env, fetcher = fetch) {
  assert.match(env.NIXCACHE_REPO, /^[a-z0-9._-]+\/[a-z0-9._-]+$/);
  assert.ok(env.GITHUB_TOKEN, '缺少 GHCR 读取凭据');
  const [owner, name] = env.NIXCACHE_REPO.split('/');
  const repository = env.NIXCACHE_REPO + '/nix-cache';
  const apiBase = `https://api.github.com/${env.NIXCACHE_OWNER_TYPE === 'orgs' ? 'orgs' : 'users'}/${owner}/packages/container/${encodeURIComponent(name + '/nix-cache')}`;
  let token, requests = 0;
  async function request(url, {method = 'GET', headers = {}} = {}) {
    assert.ok(++requests <= 30_000, '达到统计请求预算，停止继续扫描');
    if (requests % 1000 === 0 && env.GITHUB_ACTIONS === 'true') console.log(`GHCR 元数据及 HEAD 请求：已完成 ${requests} 次（不含 NAR 下载）`);
    for (let attempt = 0; ; attempt++) {
      let target = new URL(url), currentHeaders = {'Accept-Encoding':'identity', ...headers}, response;
      for (let redirects = 0; ; redirects++) {
        response = await fetcher(target, {method, headers:currentHeaders, redirect:'manual', signal:AbortSignal.timeout(90_000)});
        if (![301,302,303,307,308].includes(response.status)) break;
        const location = response.headers.get('location');
        await response.body?.cancel();
        assert.ok(location && redirects < 5, 'GHCR 重定向无效或过多');
        const next = new URL(location, target);
        assert.ok(next.protocol === 'https:' && !next.username && !next.password, '拒绝不安全的重定向');
        if (target.origin !== next.origin) delete currentHeaders.Authorization;
        target = next;
      }
      if (![429,502,503,504,522,524].includes(response.status) || attempt === 2) return response;
      const wait = Math.min(10, Math.max(1, Number(response.headers.get('retry-after')) || attempt + 1));
      await response.body?.cancel();
      await new Promise(resolve => setTimeout(resolve, wait * 1000));
    }
  }
  // 元数据有界读取，阻止错误清单将 NAR 当元数据解压；实际 NAR 从不使用 GET。
  async function bytes(response) {
    assert.equal(response.status, 200, '统计读取失败：HTTP ' + response.status);
    const limit = 64 * 1024 ** 2, parts = [];
    let size = 0;
    for await (const part of response.body) {
      size += part.length;
      if (size > limit) { await response.body?.cancel().catch(() => {}); throw new Error('元数据超过统计读取上限'); }
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
  async function registry(path, method = 'GET', refresh = false) {
    if (!token || refresh) {
      const response = await request('https://ghcr.io/token?' + new URLSearchParams({service:'ghcr.io', scope:`repository:${repository}:pull`}), {headers:{Authorization:'Basic ' + Buffer.from('ZihanType:' + env.GITHUB_TOKEN).toString('base64')}});
      const auth = JSON.parse(await bytes(response));
      token = auth.token ?? auth.access_token;
      assert.ok(token, 'GHCR 未返回读取令牌');
    }
    const response = await request(`https://ghcr.io/v2/${repository}/${path}`, {method, headers:{Authorization:'Bearer ' + token, Accept:'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json'}});
    if (response.status === 401 && !refresh) { await response.body?.cancel(); return registry(path, method, true); }
    return response;
  }
  return {
    async versions(page) {
      const response = await request(apiBase + `/versions?state=active&per_page=100&page=${page}`, {headers:{Authorization:'Bearer ' + env.GITHUB_TOKEN, Accept:'application/vnd.github+json'}});
      const remaining = response.headers.get('x-ratelimit-remaining');
      assert.ok(remaining === null || Number(remaining) >= 100, '保留 GitHub API 配额，统计提前结束');
      const result = JSON.parse(await bytes(response));
      assert.ok(Array.isArray(result));
      return result;
    },
    async manifest(reference) {
      assert.ok(reference === 'cache-index' || digestPattern.test(reference), '无效清单摘要');
      const response = await registry('manifests/' + reference);
      if (response.status === 404) { await response.body?.cancel(); return null; }
      const data = await bytes(response), digest = hash(data);
      if (reference !== 'cache-index') assert.equal(digest, reference, '清单摘要不匹配');
      return {digest, size:data.length, data:JSON.parse(data)};
    },
    async metadata(digest) {
      assert.match(digest, digestPattern);
      const data = await bytes(await registry('blobs/' + digest));
      assert.equal(hash(data), digest, '元数据摘要不匹配');
      return {size:data.length, data:JSON.parse(zstdDecompressSync(data, {maxOutputLength:64 * 1024 ** 2}))};
    },
    async blobSize(digest) {
      assert.match(digest, digestPattern);
      const response = await registry('blobs/' + digest, 'HEAD');
      if (response.status === 404) return null;
      assert.equal(response.status, 200, '对象存在性核实失败：HTTP ' + response.status);
      const length = response.headers.get('content-length');
      assert.ok(length !== null && /^\d+$/.test(length), '对象缺少实际保存大小');
      const size = Number(length);
      assert.ok(Number.isSafeInteger(size) && size >= 0);
      return size;
    },
  };
}

export async function scanInventory(client) {
  const objects = new Map(), activeNars = new Set(), narCandidates = new Set();
  const processed = new Set(), pending = [], issues = new Set();
  const requiredManifests = new Map(), missingManifests = new Set();
  let currentGraphComplete = true;
  const issue = (message, current = false) => { issues.add(message); if (current) currentGraphComplete = false; };
  function remember(digest, size, current, nar = false, exact = false) {
    assert.match(digest, digestPattern);
    assert.ok(Number.isSafeInteger(size) && size >= 0, '对象缺少有效保存大小');
    const old = objects.get(digest);
    if (old && old.size !== size) {
      issue('同一摘要的大小声明不一致，优先使用已读取的实际大小', current);
      if (old.exact && !exact) size = old.size;
    }
    objects.set(digest, {size, current:current || old?.current || false, nar:nar || old?.nar || false, exact:exact || old?.exact || false});
    if (nar) narCandidates.add(digest);
  }
  function enqueue(kind, digest, current, allowMissing = false) {
    assert.match(digest, digestPattern);
    if (kind === 'manifest' && !allowMissing) requiredManifests.set(digest, current || requiredManifests.get(digest) || false);
    // 先完整读取生产图；其后历史遍历不会降低已确认的生产归属。
    const key = kind + digest;
    if (!processed.has(key)) { processed.add(key); pending.push({kind, digest, current}); }
    else if (current && objects.has(digest)) objects.get(digest).current = true;
  }
  function entries(data, current) {
    assert.ok(data && typeof data === 'object', '索引条目缺失');
    for (const entry of Object.values(data)) {
      assert.match(entry.nar_digest, digestPattern);
      narCandidates.add(entry.nar_digest);
      if (current) activeNars.add(entry.nar_digest);
    }
  }
  function manifest(record, current) {
    remember(record.digest, record.size, current, false, true);
    const data = record.data;
    if (data.manifests) for (const descriptor of data.manifests) enqueue('manifest', descriptor.digest, current);
    for (const descriptor of [data.config, ...(data.layers ?? [])].filter(Boolean)) {
      const nar = isNar(descriptor.mediaType);
      remember(descriptor.digest, descriptor.size, current, nar);
      if (isMetadata(descriptor.mediaType)) enqueue('metadata', descriptor.digest, current);
      else if (/nix.*(root|shard|index|ledger)/.test(descriptor.mediaType ?? '') && !nar) issue('存在暂不支持解析的缓存元数据格式', current);
    }
    if (data.annotations?.[ledgerKey]) enqueue('manifest', data.annotations[ledgerKey], current);
  }
  function metadata(record, digest, current) {
    remember(digest, record.size, current, false, true);
    const data = record.data;
    if (data.shards) {
      assert.ok(Array.isArray(data.shards));
      for (const shard of data.shards.filter(shard => shard.entry_count > 0)) enqueue('metadata', shard.blob_digest, current);
    } else if (data.entries) entries(data.entries, current);
    else if (data.nars && data.uploads) {
      for (const [digest, artifact] of Object.entries(data.nars)) {
        assert.match(digest, digestPattern);
        narCandidates.add(digest);
        // 历史账本保留 GC 前的 NAR 清单摘要，404 可表示已完成回收；当前账本仍须可读。
        enqueue('manifest', artifact.manifest_digest, current, !current);
      }
    } else throw new Error('未知缓存元数据结构');
  }
  async function drain() {
    while (pending.length) {
      const batch = pending.splice(0, 8);
      await parallel(batch, async task => {
        try {
          const record = await client[task.kind](task.digest);
          if (!record) { missingManifests.add(task.digest); return; }
          if (task.kind === 'manifest') manifest(record, task.current);
          else metadata(record, task.digest, task.current);
        } catch { issue('部分元数据读取或校验失败', task.current); }
      });
    }
  }
  const checkedNars = new Set(), verifiedNars = new Set();
  async function verifyNars() {
    await parallel([...narCandidates].filter(digest => !checkedNars.has(digest)), async digest => {
    checkedNars.add(digest);
    try {
      const size = await client.blobSize(digest);
      if (size === null) {
        objects.delete(digest);
        if (activeNars.has(digest)) issue('当前生产索引引用的部分 NAR 已不可读取', true);
        return;
      }
      remember(digest, size, false, true, true);
      verifiedNars.add(digest);
    } catch {
      // 无法 HEAD 核实的对象不冒用历史条目中声明的大小。
      objects.delete(digest);
      issue('部分 NAR 保存大小未能核实', activeNars.has(digest));
    }
    });
  }
  let initial;
  try {
    initial = await client.manifest('cache-index');
    assert.ok(initial, '生产索引不存在');
    processed.add('manifest' + initial.digest);
    manifest(initial, true);
    await drain();
  } catch { issue('生产索引读取不完整', true); }
  // 先核实生产引用，历史扫描达到预算时仍保留可靠的当前占用。
  await verifyNars();
  const versionNames = [];
  let firstPage;
  try {
    for (let page = 1; page <= 200; page++) {
      const versions = await client.versions(page);
      if (page === 1) firstPage = versions.map(item => item.name).join(',');
      for (const version of versions) { versionNames.push(version.name); enqueue('manifest', version.name, false); }
      if (versions.length < 100) break;
      assert.ok(page < 200, '达到包版本统计上限');
    }
  } catch { issue('GHCR 包版本未完整枚举'); }
  await drain();
  // 同一摘要可能先由历史账本发现，随后又被索引或活跃版本要求；遍历完成后统一判定。
  for (const digest of missingManifests) {
    if (requiredManifests.has(digest)) issue('部分清单在扫描期间不可读取', requiredManifests.get(digest));
  }
  await verifyNars();
  // 配置及不解码的其他 layer 同样用 HEAD 核实，不能把声明大小误当成实际保存大小。
  await parallel([...objects].filter(([, object]) => !object.nar && !object.exact), async ([digest, object]) => {
    try {
      const size = await client.blobSize(digest);
      if (size === null) { objects.delete(digest); issue('部分声明的对象已不可读取', object.current); }
      else remember(digest, size, object.current, false, true);
    } catch { objects.delete(digest); issue('部分其他对象的保存大小未能核实', object.current); }
  });
  // 历史清单可能重新声明已删除的 NAR，不能凭旧声明把它重新计入。
  for (const digest of checkedNars) if (!verifiedNars.has(digest)) objects.delete(digest);
  try {
    const latest = await client.manifest('cache-index');
    if (initial?.digest !== latest?.digest) issue('扫描期间生产索引发生变更，报告基于扫描开始的索引');
    if ((await client.versions(1)).map(item => item.name).join(',') !== firstPage) issue('扫描期间包版本发生变更');
  } catch { issue('未能核实扫描期间的版本一致性'); }
  const categories = [
    {id:'A', label:'当前生产索引引用的 NAR', bytes:0, objects:0},
    {id:'B', label:'其他可读取 NAR（历史、待删除或尚未发布）', bytes:0, objects:0},
    {id:'C', label:'当前索引、账本及其清单与配置', bytes:0, objects:0},
    {id:'D', label:'历史及其他可枚举内容与元数据', bytes:0, objects:0},
  ];
  for (const [digest, object] of objects) {
    const index = object.nar ? (activeNars.has(digest) ? 0 : currentGraphComplete ? 1 : 3) : object.current ? 2 : 3;
    categories[index].bytes += object.size;
    categories[index].objects++;
  }
  return {totalBytes:categories.reduce((sum, part) => sum + part.bytes, 0), categories, complete:issues.size === 0, issues:[...issues], versions:versionNames.length};
}
