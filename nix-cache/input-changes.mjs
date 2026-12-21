// 按用户在 flake 中使用的名字展示更新，避免把临时节点编号或私有锁文件发到网页。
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

function date(locked) {
  if (!Number.isSafeInteger(locked?.lastModified)) return '';
  const value = new Date(locked.lastModified * 1000);
  return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '';
}

export function inputChanges(before, after) {
  const old = inputs(before), current = inputs(after);
  const lines = [];
  let hidden = 0;
  const names = [...new Set([...old.keys(), ...current.keys()])].sort();
  for (const name of names) {
    const a = old.get(name), b = current.get(name);
    if (isDeepStrictEqual(a, b)) continue;
    if (!name.split('/').every(part => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)) ||
        /[a-f0-9]{32}/i.test(name) || [a, b].some(item => item && item.type !== 'github')) {
      hidden++;
      continue;
    }
    const action = !a ? '新增' : !b ? '移除' : '更新';
    const dates = [date(a), date(b)].filter(Boolean).join(' → ');
    lines.push('[预热] ' + action + ' ' + name + (dates ? '  ' + dates : ''));
  }
  if (hidden) lines.push('[预热] 另有 ' + hidden + ' 项变化，已隐藏名称');
  return lines.length ? lines : ['[预热] 没有输入变化'];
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
