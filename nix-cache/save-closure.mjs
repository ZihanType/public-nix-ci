// 保存本次构建的完整运行时闭包，供发布后的完整下载结果核对。
import { realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const root = realpathSync('./result');
const data = JSON.parse(execFileSync('nix', ['path-info', '--recursive', '--json', '--json-format', '1', root], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
const paths = Array.isArray(data) ? data : Object.entries(data).map(([path, item]) => ({ path, ...item }));
if (!paths.length || !paths.some(item => item.path === root)) throw new Error('系统闭包为空或不包含根路径。');
writeFileSync(process.env.NIXCACHE_CLOSURE_FILE, JSON.stringify({ system: process.env.NIXCACHE_SYSTEM, root, paths }) + '\n');
console.log(JSON.stringify({ system: process.env.NIXCACHE_SYSTEM, root, paths: paths.length, narBytes: paths.reduce((sum, item) => sum + item.narSize, 0) }));
