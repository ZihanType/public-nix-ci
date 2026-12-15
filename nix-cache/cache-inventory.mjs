// 只枚举 GHCR 元数据与 NAR 的 HEAD；按保存格式核算，不下载 NAR、不经过 Worker。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const hash = data => 'sha256:' + createHash('sha256').update(data).digest('hex');
const ledgerKey = 'org.nixos.nixcache.upload-ledger.v1';
const isMetadata = type => /^application\/vnd\.(nix\.cache\.(root|shard)\.v[78]|nixcache\.upload-ledger\.v1\+json)\+zstd$/.test(type ?? '');
const isNar = type => type === 'application/vnd.nixcache.nar.v1';
// NC-11 与已确认修复方案：每个请求总共三次尝试，沿用一秒、两秒退避及十秒服务端等待上限。
const maxAttempts = 3;
const transientStatuses = new Set([429, 502, 503, 504, 522, 524]);
const transientCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
function transientError(error) {
  const seen = new Set();
  let transport = false;
  while (error && !seen.has(error)) {
    seen.add(error);
    // fetch failed 也可能由证书或配置错误引起；有具体错误码时按原因判定。
    if (error.name === 'TimeoutError') return true;
    if (error.code !== undefined) return transientCodes.has(error.code);
    if (error.name === 'TypeError' && ['fetch failed', 'terminated'].includes(error.message)) transport = true;
    error = error.cause;
  }
  return transport;
}

// Q2 要求日志与机器报告都可定位故障，但不保留认证、URL 或可注入 Actions 注解的控制字符。
function safeText(value, secrets = []) {
  // 先移除整个 URL，避免替换其中的令牌后留下签名查询参数。
  let text = String(value).replace(/https?:\/\/[^\s<>"']+/gi, '<REDACTED_URL>');
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.replaceAll(secret, '<REDACTED>');
  return text.replace(/\b(Basic|Bearer)\s+[a-z0-9._~+/=-]+/gi, '$1 <REDACTED>')
    .replace(/\b(?:gh[pousr]_[a-z0-9]+|github_pat_[a-z0-9_]+)/gi, '<REDACTED>')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    // 单条原因限制为 2048 字符，防止坏元数据把正文大量带入公开运行日志。
    .slice(0, 2048);
}
function safeError(error, secrets = [], seen = new Set()) {
  // 最多保留五层因果链，避免循环或恶意深层异常妨碍部分报告落盘。
  if (!error || seen.has(error) || seen.size >= 5) return undefined;
  seen.add(error);
  const result = {name:safeText(error.name ?? 'Error', secrets), message:safeText(error.message ?? error, secrets)};
  if (error.code !== undefined) result.code = safeText(error.code, secrets);
  const cause = safeError(error.cause, secrets, seen);
  if (cause) result.cause = cause;
  return result;
}
// 与现有代理一样最多八路请求；统计预算限制错误部署时的扫描成本。
export const parallel = async (items, operation) => {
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
  const basic = Buffer.from('ZihanType:' + env.GITHUB_TOKEN).toString('base64');
  const secrets = new Set([env.GITHUB_TOKEN, basic]);
  let token, requests = 0;
  // 元数据有界读取，阻止错误清单将 NAR 当元数据解压；实际 NAR 从不使用 GET。
  async function bytes(response) {
    const limit = 64 * 1024 ** 2, parts = [];
    let size = 0;
    for await (const part of response.body) {
      size += part.length;
      if (size > limit) throw new Error('元数据超过统计读取上限');
      parts.push(part);
    }
    return Buffer.concat(parts);
  }
  async function request(url, {method = 'GET', headers = {}, allowStatuses = []} = {}) {
    for (let attempt = 1; ; attempt++) {
      let response, signal, stage = 'request';
      try {
        let target = new URL(url), currentHeaders = {'Accept-Encoding':'identity', ...headers};
        // 单次尝试的九十秒覆盖全部跳转和正文，重试时重新获取原始对象的跳转地址。
        signal = AbortSignal.timeout(90_000);
        for (let redirects = 0; ; redirects++) {
          // 三万次预算计入重试和重定向的真实请求，避免恢复机制绕过扫描成本限制。
          assert.ok(++requests <= 30_000, '达到统计请求预算，停止继续扫描');
          if (requests % 1000 === 0 && env.GITHUB_ACTIONS === 'true') console.log(`GHCR 元数据及 HEAD 请求：已完成 ${requests} 次（不含 NAR 下载）`);
          response = await fetcher(target, {method, headers:currentHeaders, redirect:'manual', signal});
          if (![301,302,303,307,308].includes(response.status)) break;
          const location = response.headers.get('location');
          await response.body?.cancel();
          assert.ok(location && redirects < 5, 'GHCR 重定向无效或过多');
          const next = new URL(location, target);
          assert.ok(next.protocol === 'https:' && !next.username && !next.password, '拒绝不安全的重定向');
          if (target.origin !== next.origin) delete currentHeaders.Authorization;
          target = next;
        }
        stage = 'response';
        if (response.status !== 200 && !allowStatuses.includes(response.status)) throw new Error('统计读取失败：HTTP ' + response.status);
        let data;
        if (response.status === 200 && method === 'GET') {
          stage = 'body';
          data = await bytes(response);
        } else await response.body?.cancel();
        return {status:response.status, headers:response.headers, data, attempts:attempt};
      } catch (caught) {
        const error = caught instanceof Error ? caught : new Error(String(caught));
        await response?.body?.cancel().catch(() => {});
        const timedOut = signal?.aborted && signal.reason?.name === 'TimeoutError';
        if (timedOut && !error.cause) error.cause = signal.reason;
        const retryable = transientStatuses.has(response?.status) || timedOut || transientError(error);
        if (!retryable || attempt === maxAttempts) throw Object.assign(error, {attempts:attempt, status:response?.status, stage});
        const wait = Math.min(10, Math.max(1, Number(response?.headers.get('retry-after')) || attempt));
        await new Promise(resolve => setTimeout(resolve, wait * 1000));
      }
    }
  }
  async function inspect(operation, reference, action) {
    const context = {};
    try { return await action(context); }
    catch (error) {
      const details = {operation, reference:typeof reference === 'string' ? safeText(reference, secrets) : reference, attempts:error.attempts ?? context.response?.attempts ?? 0,
        status:error.status ?? context.response?.status, stage:error.stage ?? 'validation', error:safeError(error, secrets)};
      throw Object.assign(new Error(details.error.message), {details});
    }
  }
  async function registry(path, method = 'GET', refresh = false) {
    if (!token || refresh) {
      const response = await request('https://ghcr.io/token?' + new URLSearchParams({service:'ghcr.io', scope:`repository:${repository}:pull`}), {headers:{Authorization:'Basic ' + basic}});
      let auth;
      try { auth = JSON.parse(response.data); }
      catch { throw Object.assign(new SyntaxError('GHCR 读取令牌响应格式无效'), {attempts:response.attempts,status:response.status,stage:'validation'}); }
      const received = auth?.token ?? auth?.access_token;
      if (typeof received !== 'string' || !received) throw Object.assign(new Error('GHCR 未返回读取令牌'), {attempts:response.attempts,status:response.status,stage:'validation'});
      token = received;
      secrets.add(token);
    }
    const response = await request(`https://ghcr.io/v2/${repository}/${path}`, {method, allowStatuses:refresh ? [404] : [401,404], headers:{Authorization:'Bearer ' + token, Accept:'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json'}});
    if (response.status === 401) return registry(path, method, true);
    return response;
  }
  return {
    versions(page) { return inspect('versions', page, async context => {
      const response = context.response = await request(apiBase + `/versions?state=active&per_page=100&page=${page}`, {headers:{Authorization:'Bearer ' + env.GITHUB_TOKEN, Accept:'application/vnd.github+json'}});
      const remaining = response.headers.get('x-ratelimit-remaining');
      assert.ok(remaining === null || Number(remaining) >= 100, '保留 GitHub API 配额，统计提前结束');
      const result = JSON.parse(response.data);
      assert.ok(Array.isArray(result));
      return result;
    }); },
    manifest(reference) { return inspect('manifest', reference, async context => {
      assert.ok(reference === 'cache-index' || digestPattern.test(reference), '无效清单摘要');
      const response = context.response = await registry('manifests/' + reference);
      if (response.status === 404) return null;
      const data = response.data, digest = hash(data);
      if (reference !== 'cache-index') assert.equal(digest, reference, '清单摘要不匹配');
      return {digest, size:data.length, data:JSON.parse(data)};
    }); },
    metadata(digest) { return inspect('metadata', digest, async context => {
      assert.match(digest, digestPattern);
      const response = context.response = await registry('blobs/' + digest);
      assert.equal(response.status, 200, '统计读取失败：HTTP ' + response.status);
      const data = response.data;
      assert.equal(hash(data), digest, '元数据摘要不匹配');
      return {size:data.length, data:JSON.parse(zstdDecompressSync(data, {maxOutputLength:64 * 1024 ** 2}))};
    }); },
    blobSize(digest) { return inspect('blobSize', digest, async context => {
      assert.match(digest, digestPattern);
      const response = context.response = await registry('blobs/' + digest, 'HEAD');
      if (response.status === 404) return null;
      assert.equal(response.status, 200, '对象存在性核实失败：HTTP ' + response.status);
      const length = response.headers.get('content-length');
      assert.ok(length !== null && /^\d+$/.test(length), '对象缺少实际保存大小');
      const size = Number(length);
      assert.ok(Number.isSafeInteger(size) && size >= 0);
      return size;
    }); },
  };
}

export async function scanInventory(client) {
  const objects = new Map(), activeNars = new Set(), narCandidates = new Set();
  const processed = new Set(), pending = [], issues = new Set(), failures = [];
  const requiredManifests = new Map(), missingManifests = new Set();
  let currentGraphComplete = true;
  const issue = (message, current = false) => { issues.add(message); if (current) currentGraphComplete = false; };
  function failure(message, context, error = new Error(message)) {
    issue(message, context.current === true);
    const details = error.details;
    const record = {...context, reason:message, attempts:details?.attempts ?? null, status:details?.status,
      stage:details?.stage ?? 'validation', error:safeError(details?.error ?? error)};
    failures.push(record);
    console.log('[GHCR 统计失败] ' + JSON.stringify(record));
  }
  function remember(digest, size, current, nar = false, exact = false) {
    assert.match(digest, digestPattern);
    assert.ok(Number.isSafeInteger(size) && size >= 0, '对象缺少有效保存大小');
    const old = objects.get(digest);
    if (old && old.size !== size) {
      failure('同一摘要的大小声明不一致，优先使用已读取的实际大小', {phase:'size-verification', operation:'remember', reference:digest, current}, new Error(`声明大小 ${size} 与已记录大小 ${old.size} 不同`));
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
      else if (/nix.*(root|shard|index|ledger)/.test(descriptor.mediaType ?? '') && !nar) failure('存在暂不支持解析的缓存元数据格式', {phase:current ? 'production-metadata' : 'history-metadata', operation:'manifest', reference:record.digest, current}, new Error('不支持的元数据类型：' + descriptor.mediaType));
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
        } catch (error) {
          failure('部分元数据读取或校验失败', {phase:task.current ? 'production-metadata' : 'history-metadata', operation:task.kind, reference:task.digest, current:task.current}, error);
        }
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
        if (activeNars.has(digest)) failure('当前生产索引引用的部分 NAR 已不可读取', {phase:'nar-size', operation:'blobSize', reference:digest, current:true}, Object.assign(new Error('NAR 不存在'), {details:{status:404,stage:'response'}}));
        return;
      }
      remember(digest, size, false, true, true);
      verifiedNars.add(digest);
    } catch (error) {
      // 无法 HEAD 核实的对象不冒用历史条目中声明的大小。
      objects.delete(digest);
      failure('部分 NAR 保存大小未能核实', {phase:'nar-size', operation:'blobSize', reference:digest, current:activeNars.has(digest)}, error);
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
  } catch (error) { failure('生产索引读取不完整', {phase:'production-index', operation:'manifest', reference:'cache-index', current:true}, error); }
  // 先核实生产引用，历史扫描达到预算时仍保留可靠的当前占用。
  await verifyNars();
  const versionNames = [];
  let firstPage, page = 1;
  try {
    for (; page <= 200; page++) {
      const versions = await client.versions(page);
      if (page === 1) firstPage = versions.map(item => item.name).join(',');
      for (const version of versions) { versionNames.push(version.name); enqueue('manifest', version.name, false); }
      if (versions.length < 100) break;
      assert.ok(page < 200, '达到包版本统计上限');
    }
  } catch (error) { failure('GHCR 包版本未完整枚举', {phase:'versions', operation:'versions', reference:page, current:null}, error); }
  await drain();
  // 同一摘要可能先由历史账本发现，随后又被索引或活跃版本要求；遍历完成后统一判定。
  for (const digest of missingManifests) {
    if (requiredManifests.has(digest)) failure('部分清单在扫描期间不可读取', {phase:requiredManifests.get(digest) ? 'production-metadata' : 'history-metadata', operation:'manifest', reference:digest, current:requiredManifests.get(digest)}, Object.assign(new Error('清单不存在'), {details:{status:404,stage:'response'}}));
  }
  await verifyNars();
  // 配置及不解码的其他 layer 同样用 HEAD 核实，不能把声明大小误当成实际保存大小。
  await parallel([...objects].filter(([, object]) => !object.nar && !object.exact), async ([digest, object]) => {
    try {
      const size = await client.blobSize(digest);
      if (size === null) { objects.delete(digest); failure('部分声明的对象已不可读取', {phase:'other-size', operation:'blobSize', reference:digest, current:object.current}, Object.assign(new Error('对象不存在'), {details:{status:404,stage:'response'}})); }
      else remember(digest, size, object.current, false, true);
    } catch (error) { objects.delete(digest); failure('部分其他对象的保存大小未能核实', {phase:'other-size', operation:'blobSize', reference:digest, current:object.current}, error); }
  });
  // 历史清单可能重新声明已删除的 NAR，不能凭旧声明把它重新计入。
  for (const digest of checkedNars) if (!verifiedNars.has(digest)) objects.delete(digest);
  try {
    const latest = await client.manifest('cache-index');
    if (initial?.digest !== latest?.digest) failure('扫描期间生产索引发生变更，报告基于扫描开始的索引', {phase:'consistency', operation:'manifest', reference:'cache-index', current:null});
  } catch (error) { failure('未能核实扫描期间的版本一致性', {phase:'consistency', operation:'manifest', reference:'cache-index', current:null}, error); }
  try {
    if ((await client.versions(1)).map(item => item.name).join(',') !== firstPage) failure('扫描期间包版本发生变更', {phase:'consistency', operation:'versions', reference:1, current:null});
  } catch (error) { failure('未能核实扫描期间的版本一致性', {phase:'consistency', operation:'versions', reference:1, current:null}, error); }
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
  return {totalBytes:categories.reduce((sum, part) => sum + part.bytes, 0), categories, complete:issues.size === 0, issues:[...issues], failures, versions:versionNames.length};
}
