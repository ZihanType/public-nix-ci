// 真实下载由后续 nix copy 执行；此处先检查生产索引、认证边界与 narinfo。
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { checkWorker } from './check-worker.mjs';

const credential = process.env.NIXCACHE_CLIENT_AUTH;
const system = process.env.NIXCACHE_SYSTEM;
const base = new URL(process.env.NIXCACHE_WORKER_URL);
assert.equal(base.protocol, 'https:');
assert.match(base.hostname, /^nixcache\.[a-z0-9-]+\.workers\.dev$/);
assert.match(credential ?? '', /^Basic [A-Za-z0-9+/]+=*$/);

const probe = JSON.parse(await readFile(process.env.RUNNER_TEMP + '/probe.json', 'utf8'));
assert.equal(probe.system, system);
const path = await checkWorker(probe, { base, credential, delivery: process.env.NIXCACHE_NAR_DELIVERY ?? 'proxy' });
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
