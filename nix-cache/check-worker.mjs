// 每个平台只检查一个无依赖小探针；代理模式六次请求，直链模式多检查一次 307。
import assert from 'node:assert/strict';
import { isNarRedirect } from './worker-nar-redirect.mjs';

export const maxProbeBytes = 64 * 1024; // 上限 64KiB，拒绝误用系统闭包或大 NAR。

export async function checkWorker(probe, { base, credential, delivery = 'proxy', fetcher = fetch }) {
  assert.ok(['proxy', 'redirect'].includes(delivery), '未知 NAR 下载模式');
  base = new URL(base);
  assert.equal(base.protocol, 'https:');
  assert.match(base.hostname, /^nixcache\.[a-z0-9-]+\.workers\.dev$/);
  assert.match(credential ?? '', /^Basic [A-Za-z0-9+/]+=*$/);
  const meta = probe.narinfo_meta;
  assert.ok(meta.store_path.endsWith('-nixcache-probe'), '线上检查只允许专用探针');
  assert.equal(meta.references.length, 0, '线上探针不能携带依赖闭包');
  for (const size of [probe.nar_size, meta.file_size]) {
    assert.ok(Number.isSafeInteger(size) && size > 0 && size <= maxProbeBytes, '线上探针超过 64KiB 上限');
  }
  const path = meta.store_path;
  const hash = path.slice('/nix/store/'.length).split('-')[0];
  assert.match(hash, /^[0123456789abcdfghijklmnpqrsvwxyz]{32}$/);
  const narinfoPath = '/' + hash + '.narinfo';
  async function request(pathname, auth) {
    return fetcher(new URL(pathname, base), {
      headers: auth ? { Authorization: auth } : {},
      redirect: 'manual', signal: AbortSignal.timeout(30000),
    });
  }
  async function denied(pathname, auth) {
    const response = await request(pathname, auth);
    assert.equal(response.status, 401, '未授权读取必须被拒绝');
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    await response.body?.cancel();
  }
  await denied('/nix-cache-info');
  await denied('/_status');
  await denied(narinfoPath);
  await denied(narinfoPath, 'Basic incorrect');
  const response = await request(narinfoPath, credential);
  assert.equal(response.status, 200, '已认证 narinfo 读取失败；停止探测，不放大请求');
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  const text = await response.text();
  assert.ok(text.includes('StorePath: ' + path + '\n'));
  assert.ok(text.includes('NarSize: ' + probe.nar_size + '\n'));
  assert.ok(text.includes('NarHash: ' + meta.nar_hash + '\n'));
  const location = text.match(/^URL: (.+)$/m)?.[1];
  assert.ok(location, 'narinfo 缺少 NAR 地址');
  const narURL = new URL(location, base);
  assert.equal(narURL.origin, base.origin, 'NAR 不得绕过 Worker 认证');
  await denied(narURL.pathname);
  if (delivery === 'redirect') {
    // 不跟随签名地址、不输出其查询串；后续 nix copy 才读取探针正文并验签。
    const redirected = await request(narURL.pathname, credential);
    await redirected.body?.cancel();
    assert.equal(redirected.status, 307, '直链模式必须在认证后返回 307');
    assert.equal(redirected.headers.get('Cache-Control'), 'private, no-store');
    assert.ok(isNarRedirect(redirected.headers.get('Location')), 'NAR 下载目标不符合限制');
  }
  return path;
}
