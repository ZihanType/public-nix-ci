// 按 flake 中的输入路径统计变化，公开报告只给出合计。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

function inputs({ root, nodes }) {
  const result = new Map();
  function visit(id, parent, ancestors) {
    if (ancestors.has(id)) return;
    const node = nodes[id];
    for (const [alias, child] of Object.entries(node.inputs ?? {})) {
      // follows 指向已经登记的输入，重复计算会夸大更新规模。
      if (Array.isArray(child)) continue;
      const name = parent ? parent + '/' + alias : alias;
      result.set(name, nodes[child].locked);
      visit(child, name, new Set(ancestors).add(id));
    }
  }
  visit(root, '', new Set());
  return result;
}

export function inputChanges(before, after) {
  const old = inputs(before), current = inputs(after);
  let added = 0, updated = 0, removed = 0;
  for (const [name, locked] of current) {
    if (!old.has(name)) added++;
    else if (!isDeepStrictEqual(old.get(name), locked)) updated++;
  }
  for (const name of old.keys()) {
    if (!current.has(name)) removed++;
  }
  if (!(added || updated || removed)) return ['[预热] 没有输入变化'];
  return [`[预热] 新增 ${added}，更新 ${updated}，移除 ${removed}`];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const original = execFileSync('git', ['show', 'HEAD:flake.lock'], {stdio: ['ignore', 'pipe', 'ignore']});
    const updated = readFileSync('flake.lock');
    for (const line of inputChanges(JSON.parse(original), JSON.parse(updated))) console.log(line);
  } catch {
    // 观察信息不影响后续锁文件验证，解析错误可能带有原文。
    console.log('[预热] 无法比较输入变化');
  }
}
