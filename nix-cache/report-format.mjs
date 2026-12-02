// Summary 只展示 GHCR 的存储表示大小和实际上传请求体；以 1024 为换算进位。
import assert from 'node:assert/strict';

export function formatSize(bytes) {
  assert.ok(Number.isSafeInteger(bytes) && bytes >= 0, '大小必须是非负安全整数');
  if (bytes === 0) return '0 KB';
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes / 1024, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  let precision = value < 1 ? 3 : 2;
  // 避免舍入后出现 1024.00 KB 之类应当继续进位的展示值。
  if (Number(value.toFixed(precision)) >= 1024 && unit < units.length - 1) {
    value /= 1024; unit++; precision = 2;
  }
  return `${value.toFixed(precision)} ${units[unit]}`;
}

export function summarizeJournal(text) {
  const requests = new Map(), issues = [];
  let initialized = false;
  for (const line of text.split('\n').filter(line => line.trim())) {
    let event;
    try { event = JSON.parse(line); } catch { issues.push('上传计量文件有不完整记录'); continue; }
    if (event.event === 'journal' && event.version === 1) { initialized = true; continue; }
    if (!['begin', 'end'].includes(event.event) || !/^[a-zA-Z0-9-]+$/.test(event.id ?? '')) {
      issues.push('上传计量文件格式不受支持'); continue;
    }
    if (event.event === 'begin') {
      if (requests.has(event.id)) issues.push('上传请求编号重复');
      else requests.set(event.id, null);
    } else if (!requests.has(event.id) || requests.get(event.id) !== null || !Number.isSafeInteger(event.body_bytes) || event.body_bytes < 0) {
      issues.push('上传计量结束记录无效');
    } else requests.set(event.id, event.body_bytes);
  }
  const finished = [...requests.values()].filter(size => size !== null);
  if (!initialized) issues.push('没有找到上传计量初始化记录');
  if (finished.length !== requests.size) issues.push('部分上传请求中断，未形成完整计量记录');
  const bytes = finished.reduce((sum, size) => sum + size, 0);
  assert.ok(Number.isSafeInteger(bytes));
  return { bytes, requests: finished.length, complete: issues.length === 0, issues: [...new Set(issues)] };
}

const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '&#124;').replaceAll('\n', ' ');

export function renderReport(report) {
  const { inventory, uploads } = report;
  const parts = inventory.categories;
  assert.equal(parts.reduce((sum, part) => sum + part.bytes, 0), inventory.totalBytes, '分类之和必须等于可核算总量');
  const incomplete = !inventory.complete || !uploads.complete;
  let out = '# 📦 GHCR 缓存占用报告\n\n';
  out += `|本次实际上传请求体${uploads.complete ? '' : '（统计不完整）'}|GHCR 可核算占用${inventory.complete ? '' : '（扫描不完整）'}|\n|---:|---:|\n`;
  out += `|**${uploads.complete ? '' : '至少 '}${formatSize(uploads.bytes)}**|**${formatSize(inventory.totalBytes)}**|\n\n`;
  out += `统计对象：\`${escape(report.repository)}/nix-cache\`；统计时间：${escape(report.measuredAt)}。\n\n`;
  out += '> **存在不可观测占用。** 未被任何可读取元数据引用的孤立 blob、删除后的后台保留及中断上传临时数据没有完整接口；不计入下列总量和饼图，也不视为 0。\n\n';
  if (incomplete) out += `> **本次统计不完整：** ${[...new Set([...inventory.issues, ...uploads.issues])].map(escape).join('；')}。\n\n`;
  out += '|分类|内容|对象数|实际存储大小|占可核算总量|\n|---|---|---:|---:|---:|\n';
  for (const part of parts) {
    const percent = inventory.totalBytes ? part.bytes / inventory.totalBytes * 100 : 0;
    out += `|${part.id}|${escape(part.label)}|${part.objects}|${formatSize(part.bytes)}|${percent > 0 && percent < 0.01 ? '<0.01' : percent.toFixed(2)}%|\n`;
  }
  out += `\n**可核算总量 = ${parts.map(part => part.id).join(' + ')} = ${formatSize(inventory.totalBytes)}**\n\n`;
  if (inventory.totalBytes > 0) {
    out += '```mermaid\npie\n  title GHCR 可核算占用（不含未知项）\n';
    for (const part of parts.filter(part => part.bytes > 0)) {
      // 图中比例以 KB 数值计算；标签使用自动单位，不向读者暴露原始字节计数。
      out += `  ${JSON.stringify(`${part.id} ${part.label}（${formatSize(part.bytes)}）`)} : ${(part.bytes / 1024).toFixed(6)}\n`;
    }
    out += '```\n\n';
  }
  out += '所有对象按内容摘要在整个包内去重，仅归入一个分类。对象以压缩格式保存时计压缩后的大小，以未压缩格式保存时计原始大小，不用解压后的推算值。KB、MB、GB 均按 1024 进位，显示值经过舍入。\n\n';
  out += '## 本次上传明细\n\n|来源|实际上传请求体|计量状态|\n|---|---:|---|\n';
  for (const source of uploads.sources) out += `|${escape(source.label)}|${source.complete ? '' : '至少 '}${formatSize(source.bytes)}|${source.complete ? '完整' : '不完整'}|\n`;
  out += '\n上传量记录发送到 HTTP 客户端的请求体，包含重试发送，不包含 HTTP/TLS 协议开销；跳过已有内容不计入。统计覆盖本运行已取得计量记录的构建、发布和 GC 步骤，包括重跑尝试。上传量不是 GHCR 净增量。\n';
  return out;
}
