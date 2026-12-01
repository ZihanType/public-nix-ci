// 真实下载由后续 nix copy 执行；此处先检查生产索引、认证边界与 narinfo。
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { zstdDecompressSync } from 'node:zlib';

const repo = 'zihantype/public-nix-ci-private/nix-cache';
const types = 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json';
const token = process.env.NIXCACHE_GHCR_READ_TOKEN;
const credential = process.env.NIXCACHE_CLIENT_AUTH;
const system = process.env.NIXCACHE_SYSTEM;
const base = new URL(process.env.NIXCACHE_WORKER_URL);
assert.equal(base.protocol, 'https:');
assert.match(base.hostname, /^nixcache-(darwin|linux)\.[a-z0-9-]+\.workers\.dev$/);
assert.match(credential ?? '', /^Basic [A-Za-z0-9+/]+=*$/);

const authorization = await fetch('https://ghcr.io/token?' + new URLSearchParams({ service: 'ghcr.io', scope: `repository:${repo}:pull` }), {
  headers: { Authorization: 'Basic ' + Buffer.from('ZihanType:' + token).toString('base64') },
});
assert.equal(authorization.status, 200, 'GHCR 只读令牌必须能访问私有包');
const registryToken = (await authorization.json()).token;
async function registry(path) {
  const response = await fetch(`https://ghcr.io/v2/${repo}/${path}`, {
    headers: { Authorization: 'Bearer ' + registryToken, Accept: types },
  });
  assert.equal(response.status, 200, '无法读取私有 GHCR 缓存索引');
  return response;
}
const index = await (await registry('manifests/cache-index')).json();
const descriptor = index.manifests.find(item => `${item.platform?.architecture}-${item.platform?.os}` === system
  || (system === 'aarch64-darwin' && item.platform?.architecture === 'arm64' && item.platform?.os === 'darwin')
  || (system === 'x86_64-linux' && item.platform?.architecture === 'amd64' && item.platform?.os === 'linux'));
assert.ok(descriptor, `缺少平台 ${system}`);
const manifest = await (await registry('manifests/' + descriptor.digest)).json();
const rootBytes = Buffer.from(await (await registry('blobs/' + manifest.layers[0].digest)).arrayBuffer());
const root = JSON.parse(zstdDecompressSync(rootBytes));
assert.equal(root.repo, 'zihantype/public-nix-ci-private');
const shards = root.shards.filter(shard => shard.entry_count > 0);
let probe;
let probeShard;
for (const shard of shards) {
  const bytes = Buffer.from(await (await registry('blobs/' + shard.blob_digest)).arrayBuffer());
  const data = JSON.parse(zstdDecompressSync(bytes));
  const entries = Array.isArray(data.entries) ? data.entries : Object.values(data.entries);
  probe = entries.find(entry => entry.narinfo_meta.store_path.endsWith('-nixcache-probe'));
  if (probe) { probeShard = shard; break; }
}
assert.ok(probe, '生产索引中没有验证产物');
const path = probe.narinfo_meta.store_path;
const hash = path.slice('/nix/store/'.length).split('-')[0];
const narinfoPath = `/${hash}.narinfo`;

async function checkDenied(pathname, auth) {
  const response = await fetch(new URL(pathname, base), { headers: auth ? { Authorization: auth } : {}, redirect: 'manual' });
  assert.equal(response.status, 401, `未授权访问必须拒绝：${pathname}`);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
}
// 新部署和 GHCR 索引传播最多等待约两分钟；任何错误都不能判为成功。
let narinfo;
let error;
for (let attempt = 0; attempt < 24; attempt++) {
  try {
    await checkDenied('/nix-cache-info');
    await checkDenied('/_status');
    await checkDenied(narinfoPath);
    await checkDenied(narinfoPath, 'Basic incorrect');
    const response = await fetch(new URL(narinfoPath, base), { headers: { Authorization: credential }, redirect: 'manual' });
    assert.equal(response.status, 200, '已认证 narinfo 读取失败');
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    narinfo = await response.text();
    assert.ok(narinfo.includes('StorePath: ' + path));
    error = null;
    break;
  } catch (caught) {
    error = caught;
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
}
if (error) throw error;
// KV 往返必须保留全部条目；这会直接捕获 JS Map 被序列化为空对象的问题。
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const cfToken = process.env.CLOUDFLARE_API_TOKEN;
assert.ok(account && cfToken, '验证 KV 完整性需要 Cloudflare 读取权限');
async function cloudflare(path) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/${path}`, {
    headers: { Authorization: 'Bearer ' + cfToken }, signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 200, '无法读取 Cloudflare KV 验证数据');
  return response.json();
}
let namespace;
for (let page = 1; ; page++) {
  const data = await cloudflare('namespaces?per_page=100&page=' + page);
  namespace = data.result.find(item => item.title === 'nixcache-production-' + system);
  if (namespace || page >= (data.result_info?.total_pages ?? 1)) break;
}
assert.ok(namespace, '缺少平台 KV');
let kvError;
for (let attempt = 0; attempt < 24; attempt++) {
  try {
    const wrapper = await cloudflare('namespaces/' + namespace.id + '/values/' + encodeURIComponent('shard_v8_' + probeShard.blob_digest));
    assert.equal(wrapper.manifest_digest, probeShard.blob_digest);
    assert.equal(Object.keys(wrapper.data.entries).length, probeShard.entry_count, 'KV 中的分片条目丢失');
    assert.equal(wrapper.data.entries[hash]?.narinfo_meta.store_path, path, 'KV 中的验证产物丢失');
    kvError = null;
    break;
  } catch (caught) {
    kvError = caught;
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
}
if (kvError) throw kvError;
console.log('KV 往返后的分片条目已验证：' + system);
const narURL = new URL(narinfo.match(/^URL: (.+)$/m)?.[1], base);
assert.equal(narURL.origin, base.origin, 'NAR 不得绕过 Worker 认证');
await checkDenied(narURL.pathname);
const decoded = Buffer.from(credential.slice(6), 'base64').toString('utf8');
const colon = decoded.indexOf(':');
assert.ok(colon > 0);
const login = decoded.slice(0, colon);
const password = decoded.slice(colon + 1);
if (process.env.GITHUB_ACTIONS === 'true') console.log('::add-mask::' + password);
assert.match(login, /^[a-zA-Z0-9_-]+$/);
assert.match(password, /^[a-f0-9]{64}$/);
await writeFile(process.env.NIXCACHE_NETRC_FILE, `machine ${base.hostname}\nlogin ${login}\npassword ${password}\n`, { mode: 0o600 });
await writeFile(process.env.NIXCACHE_PROBE_FILE, path + '\n');
console.log(`认证边界和 narinfo 已验证：${system} ${path}`);
