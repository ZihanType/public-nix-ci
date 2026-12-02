// 展开已实现的构建依赖，避免只缓存运行时引用或遗漏构建工具的输出。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function prepareCapture({ build, closure, probe, run = execFileSync }) {
  const derivations = build.map(item => item.drvPath);
  assert.ok(derivations.length && derivations.every(path => /^\/nix\/store\/[^/]+\.drv$/.test(path)), '构建记录缺少有效 derivation');
  assert.match(probe, /^\/nix\/store\/[^/]+$/);
  // Nix 只返回已存在的输出；不使用 --force-realise，不额外构建或下载依赖。
  const paths = [...new Set(run('nix-store', ['--query', '--requisites', '--include-outputs', ...derivations, closure.root, probe], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim().split('\n'))]
    // 上传工具不保存 .drv；它们只用于遍历构建图，不能充当不存在的缓存保留根。
    .filter(path => !path.endsWith('.drv')).sort();
  assert.ok(paths.every(path => /^\/nix\/store\/[^/]+$/.test(path)), '构建依赖查询返回了无效路径');
  const found = new Set(paths);
  assert.ok(found.has(probe) && closure.paths.every(item => found.has(item.path)), '构建依赖集合缺少探针或运行时依赖');
  const capturePaths = [];
  // 与上传工具一致，每批 128 项，避免超过系统命令行长度限制。
  for (let offset = 0; offset < paths.length; offset += 128) {
    const data = JSON.parse(run('nix', ['path-info', '--json', '--json-format', '1', ...paths.slice(offset, offset + 128)], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }));
    capturePaths.push(...(Array.isArray(data) ? data : Object.entries(data).map(([path, item]) => ({ path, ...item }))));
  }
  assert.equal(capturePaths.length, paths.length, '构建依赖元数据数量不完整');
  assert.deepEqual(new Set(capturePaths.map(item => item.path)), found);
  return { ...closure, capturePaths };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { NIXCACHE_BUILD_FILE, NIXCACHE_CLOSURE_FILE, NIXCACHE_PROBE_PATH, RUNNER_TEMP, GITHUB_ENV } = process.env;
  const pathsFile = join(RUNNER_TEMP, 'nixcache-capture-paths.txt');
  const closure = prepareCapture({ build: JSON.parse(readFileSync(NIXCACHE_BUILD_FILE)), closure: JSON.parse(readFileSync(NIXCACHE_CLOSURE_FILE)), probe: NIXCACHE_PROBE_PATH });
  writeFileSync(NIXCACHE_CLOSURE_FILE, JSON.stringify(closure) + '\n');
  // 显式路径不会像 out-link 一样继续解析 store 内的符号链接；也不占用单个环境变量的长度预算。
  writeFileSync(pathsFile, closure.capturePaths.map(item => item.path).join('\n') + '\n');
  appendFileSync(GITHUB_ENV, `NIXCACHE_CAPTURE_PATHS_FILE=${pathsFile}\nNIXCACHE_OUT_LINK=${join(RUNNER_TEMP, 'nixcache-unused-out-links')}/*\n`);
  console.log(JSON.stringify({ system: closure.system, runtimePaths: closure.paths.length, capturePaths: closure.capturePaths.length, buildOnlyPaths: closure.capturePaths.filter(item => !closure.paths.some(runtime => runtime.path === item.path)).length }));
}
