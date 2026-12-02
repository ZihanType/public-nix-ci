// 在 CI 自动创建独立 KV，生成不含凭据的 Worker 配置。
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const output = resolve(process.env.NIXCACHE_WORKER_DIR ?? 'worker-package');
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const offline = process.argv.includes('--offline');
if (!offline && (!/^[a-f0-9]{32}$/i.test(account ?? '') || !token)) throw new Error('缺少 Cloudflare 部署凭据。');
async function cloudflare(path, method = 'GET', body) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/${path}`, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 404 && path === 'workers/subdomain' && method === 'GET') return { result: null };
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(`Cloudflare ${path} 失败：${response.status}，代码 ${(data.errors ?? []).map(error => error.code).join(',')}`);
  return data;
}
let subdomain = 'offline';
const namespaces = [];
if (!offline) {
  subdomain = (await cloudflare('workers/subdomain')).result?.subdomain;
  if (!subdomain) {
    const chosen = process.env.NIXCACHE_WORKERS_SUBDOMAIN;
    if (!/^[a-z0-9][a-z0-9-]{2,50}$/.test(chosen ?? '')) throw new Error('需要合法的 workers.dev 子域名。');
    subdomain = (await cloudflare('workers/subdomain', 'PUT', { subdomain: chosen })).result.subdomain;
  }
  // 账户可能已有其他 KV，必须检查全部分页后再决定是否创建。
  for (let page = 1; ; page++) {
    const data = await cloudflare(`storage/kv/namespaces?per_page=100&page=${page}`);
    namespaces.push(...data.result);
    if (page >= (data.result_info?.total_pages ?? 1)) break;
  }
}
await mkdir(output, { recursive: true });
const workers = [];
for (const [system, name] of [['aarch64-darwin', 'nixcache-darwin'], ['x86_64-linux', 'nixcache-linux']]) {
  const title = `nixcache-production-${system}`;
  let kv = namespaces.find(namespace => namespace.title === title);
  if (!kv && !offline) kv = (await cloudflare('storage/kv/namespaces', 'POST', { title })).result;
  const config = {
    name, main: 'worker-entry.mjs', compatibility_date: '2026-12-01',
    workers_dev: false, preview_urls: false,
    vars: {
      NIXCACHE_REPO: 'zihantype/public-nix-ci-private', NIXCACHE_REGISTRY: 'ghcr.io',
      REGISTRY_USERNAME: 'ZihanType', NIXCACHE_BASELINE_TAG: 'cache-index',
      NIXCACHE_SYSTEM: system, NIXCACHE_INDEX_TTL: '300',
      // 禁用 KV 读写，避免读取不再更新的大根索引；直接使用内存与 GHCR。
      NIXCACHE_KV_READ: 'false', NIXCACHE_KV_WRITE: 'false',
      // 平台服务不回退；统一入口只在两个平台都缺失时读取官方缓存。
      NIXCACHE_UPSTREAM_CACHES: '',
    },
    kv_namespaces: [{ binding: 'NIXCACHE_KV', id: kv?.id ?? '00000000000000000000000000000000' }],
  };
  await writeFile(resolve(output, `wrangler-${system}.json`), JSON.stringify(config, null, 2) + '\n');
  workers.push({ system, name, url: `https://nixcache.${subdomain}.workers.dev` });
}
const gateway = {
  name: 'nixcache', main: 'gateway-entry.mjs', compatibility_date: '2026-12-01',
  workers_dev: true, preview_urls: false,
  services: [
    { binding: 'DARWIN_CACHE', service: 'nixcache-darwin' },
    { binding: 'LINUX_CACHE', service: 'nixcache-linux' },
  ],
};
await writeFile(resolve(output, 'wrangler-gateway.json'), JSON.stringify(gateway, null, 2) + '\n');
await writeFile(resolve(output, 'workers.json'), JSON.stringify(workers, null, 2) + '\n');
console.log(JSON.stringify(workers));
