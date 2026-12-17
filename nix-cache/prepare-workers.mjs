// 生成单个不含凭据的 Worker 配置。
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const output = resolve(process.env.NIXCACHE_WORKER_DIR ?? 'worker-package');
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const offline = process.argv.includes('--offline');
const delivery = process.env.NIXCACHE_NAR_DELIVERY ?? 'proxy';
if (!['proxy', 'redirect'].includes(delivery)) throw new Error('NIXCACHE_NAR_DELIVERY 必须为 proxy 或 redirect。');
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

if (!offline) {
  const subdomain = (await cloudflare('workers/subdomain')).result?.subdomain;
  if (!subdomain) {
    const chosen = process.env.NIXCACHE_WORKERS_SUBDOMAIN;
    if (!/^[a-z0-9][a-z0-9-]{2,50}$/.test(chosen ?? '')) throw new Error('需要合法的 workers.dev 子域名。');
    await cloudflare('workers/subdomain', 'PUT', { subdomain: chosen });
  }
}
await mkdir(output, { recursive: true });
const config = {
  name: 'nixcache', main: 'worker-entry.mjs', compatibility_date: '2026-12-01',
  workers_dev: true, preview_urls: false,
  vars: {
    NIXCACHE_REPO: 'zihantype/public-nix-ci-private',
    REGISTRY_USERNAME: 'ZihanType',
    NIXCACHE_NAR_DELIVERY: delivery,
    // 认证层只在全局索引明确未命中时请求官方缓存。
    NIXCACHE_UPSTREAM_CACHES: '',
  },
};
await writeFile(resolve(output, 'wrangler.json'), JSON.stringify(config, null, 2) + '\n');
