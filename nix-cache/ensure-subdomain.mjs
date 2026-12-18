// 仅在生产部署通过私有包和探针检查后确保子域名存在。
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!/^[a-f0-9]{32}$/i.test(account ?? '') || !token) throw new Error('缺少 Cloudflare 部署凭据。');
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

const subdomain = (await cloudflare('workers/subdomain')).result?.subdomain;
if (!subdomain) {
  const chosen = process.env.NIXCACHE_WORKERS_SUBDOMAIN;
  if (!/^[a-z0-9][a-z0-9-]{2,50}$/.test(chosen ?? '')) throw new Error('需要合法的 workers.dev 子域名。');
  await cloudflare('workers/subdomain', 'PUT', { subdomain: chosen });
}
