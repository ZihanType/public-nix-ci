// 为公开包不能改回私有的 GHCR 限制迁移缓存；只在远端 CI 执行。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

const owner = 'ZihanType';
const sourceRepo = 'zihantype/public-nix-ci/nix-cache';
const targetRepo = 'zihantype/public-nix-ci-private/nix-cache';
const sourcePackage = 'public-nix-ci/nix-cache';
const targetPackage = 'public-nix-ci-private/nix-cache';
const mode = process.argv[2] ?? '--inspect';
// 初始化使用本人已授权的 gh OAuth 令牌，避免公共 CI 创建出公开包。
// 令牌仅保存在内存中，不打印、不写入文件。
const token = mode === '--initialize-private'
  ? execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  : process.env.GITHUB_TOKEN;
if (!token) throw new Error('需要当前 CI 的 GITHUB_TOKEN。');
if (!['--inspect', '--migrate', '--delete-old', '--initialize-private', '--reset-empty-target'].includes(mode)) throw new Error('未知操作。');
const manifestTypes = 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json';
const digestOf = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function github(path, method = 'GET') {
  const response = await fetch('https://api.github.com' + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
  });
  if (response.status === 404 && method === 'GET') return null;
  if (!response.ok) throw new Error(`GitHub ${method} ${path} 返回 ${response.status}`);
  return response.status === 204 ? null : response.json();
}
const packagePath = name => `/users/${owner}/packages/container/${encodeURIComponent(name)}`;

const registryAuth = await fetch('https://ghcr.io/token?' + new URLSearchParams([
  ['service', 'ghcr.io'], ['scope', `repository:${sourceRepo}:pull`], ['scope', `repository:${targetRepo}:pull,push`],
]), { headers: { Authorization: 'Basic ' + Buffer.from(owner + ':' + token).toString('base64') } });
if (!registryAuth.ok) throw new Error('GHCR 授权失败：' + registryAuth.status);
const registryToken = (await registryAuth.json()).token;
if (!registryToken) throw new Error('GHCR 未返回访问令牌。');

async function registry(repo, path, options = {}) {
  return fetch(`https://ghcr.io/v2/${repo}/${path}`, {
    ...options,
    headers: { Authorization: 'Bearer ' + registryToken, Accept: manifestTypes, ...options.headers },
  });
}
async function readBlob(digest) {
  const response = await registry(sourceRepo, 'blobs/' + digest);
  if (!response.ok) throw new Error('读取缓存索引失败：' + response.status);
  return Buffer.from(await response.arrayBuffer());
}
async function uploadBytes(bytes) {
  const digest = digestOf(bytes);
  const start = await registry(targetRepo, 'blobs/uploads/', { method: 'POST' });
  if (start.status !== 202) throw new Error('初始化私有包失败：' + start.status);
  const location = new URL(start.headers.get('location'), 'https://ghcr.io');
  if (location.origin !== 'https://ghcr.io') throw new Error('GHCR 上传地址异常。');
  location.searchParams.set('digest', digest);
  const result = await fetch(location, { method: 'PUT', body: bytes, headers: { Authorization: 'Bearer ' + registryToken, 'Content-Type': 'application/octet-stream' } });
  if (!result.ok) throw new Error('写入私有包配置失败：' + result.status);
  return { digest, size: bytes.length };
}
async function putManifest(reference, bytes, mediaType) {
  const response = await registry(targetRepo, 'manifests/' + reference, { method: 'PUT', body: bytes, headers: { 'Content-Type': mediaType } });
  if (!response.ok) throw new Error('写入私有包清单失败：' + response.status);
}
async function assertPrivate() {
  const metadata = await github(packagePath(targetPackage));
  if (metadata?.visibility !== 'private') throw new Error(`目标包未确认是 private，拒绝复制缓存数据。当前状态：${metadata?.visibility ?? '不存在'}`);
  return metadata;
}
async function anonymousDenied(repo) {
  const auth = await fetch('https://ghcr.io/token?' + new URLSearchParams({ service: 'ghcr.io', scope: `repository:${repo}:pull` }));
  if ([401, 403, 404].includes(auth.status)) return true;
  if (!auth.ok) throw new Error('匿名权限检查遇到网络错误：' + auth.status);
  const anonymousToken = (await auth.json()).token;
  const response = await fetch(`https://ghcr.io/v2/${repo}/manifests/cache-index`, { headers: { Authorization: 'Bearer ' + anonymousToken, Accept: manifestTypes, 'Cache-Control': 'no-cache' } });
  if (response.ok) return false;
  if ([401, 403, 404].includes(response.status)) return true;
  throw new Error('匿名索引检查遇到网络错误：' + response.status);
}

if (mode === '--reset-empty-target') {
  const target = await github(packagePath(targetPackage));
  if (!target || target.visibility === 'private') {
    console.log('目标包不存在或已为私有，无需清理空包。');
    process.exit(0);
  }
  const tagsResponse = await registry(targetRepo, 'tags/list');
  if (!tagsResponse.ok) throw new Error('读取目标包标签失败。');
  const tags = (await tagsResponse.json()).tags;
  if (tags?.length !== 1 || tags[0] !== 'privacy-bootstrap') throw new Error('目标包含有非初始化标签，拒绝删除。');
  const manifestResponse = await registry(targetRepo, 'manifests/privacy-bootstrap');
  if (!manifestResponse.ok) throw new Error('读取空包清单失败。');
  const manifest = await manifestResponse.json();
  if (manifest.layers?.length !== 0 || manifest.config?.digest !== digestOf(Buffer.from('{}'))) throw new Error('目标包不是本次创建的空包，拒绝删除。');
  await github(packagePath(targetPackage), 'DELETE');
  console.log('本次创建的空公开目标包已清理；源缓存未改动。');
  process.exit(0);
}

if (mode === '--delete-old') {
  if (process.env.MIGRATION_VERIFIED !== 'true') throw new Error('尚未验证私有缓存下载，拒绝删除旧包。');
  await assertPrivate();
  if (!(await anonymousDenied(targetRepo))) throw new Error('目标包仍可匿名读取，拒绝删除旧包。');
  const old = await github(packagePath(sourcePackage));
  if (old) await github(packagePath(sourcePackage), 'DELETE');
  // 包删除后的注册表状态可能延迟同步，最多等待约一分钟。
  for (let attempt = 0; attempt < 12; attempt++) {
    if (await anonymousDenied(sourceRepo)) {
      console.log('旧公开包已移除；新私有包和旧命名空间均拒绝匿名读取。');
      process.exit(0);
    }
    await sleep(5000);
  }
  throw new Error('旧包删除已提交，但匿名读取检查尚未收敛。');
}

const sourceMetadata = await github(packagePath(sourcePackage));
const targetMetadata = await github(packagePath(targetPackage));
console.log(JSON.stringify({ source: sourceMetadata && { name: sourceMetadata.name, visibility: sourceMetadata.visibility, html_url: sourceMetadata.html_url }, target: targetMetadata && { name: targetMetadata.name, visibility: targetMetadata.visibility } }));
if (!sourceMetadata) throw new Error('源缓存包不存在。');
if (mode === '--inspect') process.exit(0);

if (!targetMetadata) {
  if (mode !== '--initialize-private') throw new Error('请先使用已授权的个人 gh 登录初始化私有空包，公共 CI 不创建新包。');
  // 先用无敏感内容的空 OCI 清单创建包，确认私有后才复制 NAR 和索引。
  const config = await uploadBytes(Buffer.from('{}'));
  const mediaType = 'application/vnd.oci.image.manifest.v1+json';
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType, config: { ...config, mediaType: 'application/vnd.oci.image.config.v1+json' }, layers: [], annotations: { 'org.opencontainers.image.source': 'https://github.com/ZihanType/public-nix-ci' } }));
  await putManifest('privacy-bootstrap', manifest, mediaType);
  // GitHub Packages 元数据可能稍晚于注册表可见。
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await github(packagePath(targetPackage))) break;
    await sleep(2000);
  }
}
await assertPrivate();
if (!(await anonymousDenied(targetRepo))) throw new Error('私有包允许匿名读取，停止迁移。');
if (mode === '--initialize-private') {
  console.log('私有空包已初始化，并确认拒绝匿名读取；可以继续远端迁移。');
  process.exit(0);
}

const manifests = new Map();
const convertedManifests = new Map();
const blobs = new Set();
const rewrittenBlobs = new Map();
const probes = [];
let entries = 0;
async function collectManifest(reference, system) {
  const response = await registry(sourceRepo, 'manifests/' + reference);
  if (!response.ok) throw new Error('读取源清单失败：' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const sourceDigest = digestOf(bytes);
  if (convertedManifests.has(sourceDigest)) return convertedManifests.get(sourceDigest);
  const manifest = JSON.parse(bytes.toString());
  if (manifest.manifests) {
    for (const child of manifest.manifests) {
      const platform = child.platform;
      const arch = platform.architecture === 'arm64' ? 'aarch64' : platform.architecture === 'amd64' ? 'x86_64' : platform.architecture;
      child.digest = await collectManifest(child.digest, `${arch}-${platform.os}`);
      child.size = manifests.get(child.digest).bytes.length;
    }
  } else {
    for (const descriptor of [manifest.config, ...manifest.layers]) if (descriptor) blobs.add(descriptor.digest);
    const root = JSON.parse(zstdDecompressSync(await readBlob(manifest.layers[0].digest)).toString());
    for (const shard of root.shards.filter(item => item.entry_count > 0)) {
      blobs.add(shard.blob_digest);
      const payload = JSON.parse(zstdDecompressSync(await readBlob(shard.blob_digest)).toString());
      for (const entry of Object.values(payload.entries)) {
        blobs.add(entry.nar_digest);
        entries++;
        if (entry.narinfo_meta.store_path.endsWith('-nixcache-probe') && !probes.some(probe => probe.system === system)) probes.push({ system, path: entry.narinfo_meta.store_path });
      }
    }
    // 上游严格校验根索引的 repo。Merkle 根仅由分片计算，NAR 与签名不变。
    root.repo = targetRepo.replace(/\/nix-cache$/, '');
    const rewritten = zstdCompressSync(Buffer.from(JSON.stringify(root)));
    const digest = digestOf(rewritten);
    rewrittenBlobs.set(digest, rewritten);
    manifest.layers[0] = { ...manifest.layers[0], digest, size: rewritten.length };
  }
  const rewrittenBytes = Buffer.from(JSON.stringify(manifest));
  const digest = digestOf(rewrittenBytes);
  // 子清单先进入 Map，确保复制顺序先依赖后顶层索引。
  manifests.set(digest, { bytes: rewrittenBytes, mediaType: manifest.mediaType });
  convertedManifests.set(sourceDigest, digest);
  return digest;
}
const topDigest = await collectManifest('cache-index');
if (probes.length !== 2) throw new Error('未找到两个平台的验证产物，停止迁移。');
console.log(JSON.stringify({ cacheEntries: entries, blobs: blobs.size, manifests: manifests.size, platforms: probes.map(probe => probe.system) }));

for (const digest of blobs) {
  const response = await registry(targetRepo, 'blobs/uploads/?' + new URLSearchParams({ mount: digest, from: sourceRepo }), { method: 'POST' });
  if (response.status === 201) continue;
  if (response.status !== 202) throw new Error('复制缓存 blob 失败：' + response.status);
  // 注册表不支持跨包挂载时，在 CI 中流式转发，不在本机下载缓存。
  const source = await registry(sourceRepo, 'blobs/' + digest);
  if (!source.ok) throw new Error('读取源 blob 失败：' + source.status);
  const location = new URL(response.headers.get('location'), 'https://ghcr.io');
  if (location.origin !== 'https://ghcr.io') throw new Error('GHCR 上传地址异常。');
  location.searchParams.set('digest', digest);
  const uploaded = await fetch(location, { method: 'PUT', body: source.body, duplex: 'half', headers: { Authorization: 'Bearer ' + registryToken, 'Content-Type': 'application/octet-stream' } });
  if (!uploaded.ok) throw new Error('转发缓存 blob 失败：' + uploaded.status);
}
for (const [digest, bytes] of rewrittenBlobs) {
  const uploaded = await uploadBytes(bytes);
  if (uploaded.digest !== digest) throw new Error('根索引重写后的摘要不一致。');
}
for (const [digest, manifest] of manifests) await putManifest(digest, manifest.bytes, manifest.mediaType);
const top = manifests.get(topDigest);
for (const descriptor of JSON.parse(top.bytes.toString()).manifests) {
  const platform = descriptor.platform;
  const arch = platform.architecture === 'arm64' ? 'aarch64' : platform.architecture === 'amd64' ? 'x86_64' : platform.architecture;
  const child = manifests.get(descriptor.digest);
  await putManifest(`cache-index-${arch}-${platform.os}`, child.bytes, child.mediaType);
}
await putManifest('cache-index', top.bytes, top.mediaType);
await assertPrivate();
if (!(await anonymousDenied(targetRepo))) throw new Error('迁移后目标包允许匿名读取。');
await writeFile(process.env.RUNNER_TEMP + '/private-cache-probes.json', JSON.stringify(probes));
console.log('缓存数据和索引已复制到私有包；旧公开包保留到下载验证成功之后再删除。');
