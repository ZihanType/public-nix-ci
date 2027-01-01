// ADR-0007：公共 CI 只根据系统平台选择 Runner，构建目标由私有 flake 提供。
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const runners = new Map([
  ['aarch64-darwin', 'macos-26'],
  ['x86_64-linux', 'ubuntu-22.04'],
]);

export function planSystems(counts) {
  const targets = [], missing = [];
  for (const [system, count] of Object.entries(counts)) {
    if (count === 0) continue;
    assert.ok(Number.isSafeInteger(count) && count > 0, '平台配置数量无效');
    const runner = runners.get(system);
    if (!runner) missing.push(system);
    else targets.push({ system, runner });
  }
  assert.ok(!missing.length, '缺少 Runner 映射：' + JSON.stringify(missing));
  assert.ok(targets.length, 'ci.builds 中的正式配置集合为空');
  return targets;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const targets = planSystems(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  appendFileSync(process.env.GITHUB_OUTPUT, 'targets=' + JSON.stringify(targets) + '\n');
}
