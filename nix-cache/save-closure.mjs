// 同一平台可以有多个根，同一路径的闭包元数据只保存一次。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function queryClosure(roots, run = execFileSync, store) {
  // 与捕获阶段一致，允许 path-info 返回最多 32 MiB 元数据。
  const data = JSON.parse(run('nix', ['path-info', ...(store ? ['--store', store] : []),
    '--recursive', '--json', '--json-format', '1', ...roots], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
  return Array.isArray(data) ? data : Object.entries(data).map(([path, item]) => ({ path, ...item }));
}

export function runtimeClosure(build, run) {
  const roots = [...new Set(build.map(item => item.outputs.out))];
  assert.ok(roots.length && roots.every(path => /^\/nix\/store\/[^/]+$/.test(path)), '构建记录缺少根产物');
  const paths = queryClosure(roots, run);
  const found = new Set(paths.map(item => item.path));
  assert.ok(roots.every(root => found.has(root)), '运行时闭包缺少根产物');
  return { roots, paths };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { NIXCACHE_BUILD_FILE, NIXCACHE_CLOSURE_FILE, NIXCACHE_SYSTEM: system,
    NIXCACHE_REVISION: revision, NIXCACHE_LOCK_HASH: lockHash, GITHUB_RUN_ATTEMPT: attempt, NIXCACHE_PROBE_PATH: probe } = process.env;
  const { roots, paths } = runtimeClosure(JSON.parse(readFileSync(NIXCACHE_BUILD_FILE)));
  writeFileSync(NIXCACHE_CLOSURE_FILE, JSON.stringify({ system, revision, lockHash, attempt, probe, roots, paths }) + '\n');
  console.log(JSON.stringify({ system, roots: roots.length, paths: paths.length, narBytes: paths.reduce((sum, item) => sum + item.narSize, 0) }));
}
