// 认证内容只写到 store 外的运行时文件，配置和日志只引用文件路径。
import assert from 'node:assert/strict';
import { writeFile, chmod } from 'node:fs/promises';
const url = new URL(process.env.NIXCACHE_WORKER_URL);
assert.equal(url.protocol, 'https:');
const credential = process.env.NIXCACHE_CLIENT_AUTH;
assert.match(credential ?? '', /^Basic [A-Za-z0-9+/]+=*$/);
const decoded = Buffer.from(credential.slice(6), 'base64').toString('utf8');
const colon = decoded.indexOf(':');
const login = decoded.slice(0, colon);
const password = decoded.slice(colon + 1);
assert.match(login, /^[a-zA-Z0-9_-]+$/);
assert.match(password, /^[a-f0-9]{64}$/);
if (process.env.GITHUB_ACTIONS === 'true') console.log('::add-mask::' + password);
await writeFile(process.env.NIXCACHE_NETRC_FILE, `machine ${url.hostname}\nlogin ${login}\npassword ${password}\n`, { mode: 0o600 });
await chmod(process.env.NIXCACHE_NETRC_FILE, 0o600);
