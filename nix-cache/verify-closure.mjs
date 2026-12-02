// 对比全新文件缓存中实际取得的依赖、NAR 散列与原始闭包，不能只核对根路径。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const expected = JSON.parse(readFileSync(process.env.NIXCACHE_CLOSURE_FILE, 'utf8'));
const data = JSON.parse(execFileSync('nix', ['path-info', '--store', process.env.NIXCACHE_VERIFIED_STORE, '--recursive', '--json', '--json-format', '1', expected.root], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
const paths = Array.isArray(data) ? data : Object.entries(data).map(([path, item]) => ({ path, ...item }));
const actual = new Map(paths.map(item => [item.path, item]));
assert.equal(actual.size, expected.paths.length, '闭包路径数量不一致');
for (const path of expected.paths) {
  const found = actual.get(path.path);
  assert.ok(found, '缺少运行时依赖：' + path.path);
  assert.equal(found.narHash, path.narHash, 'NAR 散列不一致：' + path.path);
  assert.equal(found.narSize, path.narSize, 'NAR 大小不一致：' + path.path);
  assert.deepEqual([...found.references].sort(), [...path.references].sort(), '运行时引用不一致：' + path.path);
}
console.log(`${expected.system}：完整闭包 ${paths.length} 个路径的内容与引用均匹配。`);
