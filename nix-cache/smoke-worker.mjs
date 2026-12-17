// 在远端本地运行真实 Wasm，检查认证包装层与上游入口的兼容性。
import assert from 'node:assert/strict';
const origin = 'http://127.0.0.1:8787';
const credential = 'Basic ' + Buffer.from('nixcache:runtime-test').toString('base64');
let lastError;
for (let attempt = 0; attempt < 30; attempt++) {
  try {
    const response = await fetch(origin + '/nix-cache-info');
    assert.equal(response.status, 401);
    lastError = null;
    break;
  } catch (error) {
    lastError = error;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}
if (lastError) throw lastError;
for (const path of ['/nix-cache-info', '/missing.narinfo', '/nar/missing.nar.xz', '/_status']) {
  const response = await fetch(origin + path);
  assert.equal(response.status, 401);
  const wrong = await fetch(origin + path, { headers: { Authorization: 'Basic ' + btoa('nixcache:wrong') } });
  assert.equal(wrong.status, 401, '错误口令不应进入真实 Wasm 读取路由');
}
for (const method of ['GET', 'HEAD']) {
  const response = await fetch(origin + '/nix-cache-info', { method, headers: { Authorization: credential } });
  assert.equal(response.status, 200, `真实 Wasm 的 ${method} 请求失败`);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  if (method === 'GET') assert.match(await response.text(), /^StoreDir: \/nix\/store$/m);
  else assert.equal(await response.text(), '');
}
console.log('真实 Worker 入口的认证与 Wasm 调用已通过。');
