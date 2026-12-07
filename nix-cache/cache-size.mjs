// 每日独立扫描 GHCR 存储，不收集其他工作流的上传计量。
import { appendFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInventoryClient, scanInventory } from './cache-inventory.mjs';
import { formatSize, renderReport } from './report-format.mjs';

export async function readCacheSize(env, fetcher = fetch) {
  return scanInventory(createInventoryClient(env, fetcher));
}

export async function reportCacheSize(env, fetcher = fetch) {
  const startedAt = new Date().toISOString();
  const inventory = await readCacheSize(env, fetcher);
  const report = {repository:env.NIXCACHE_REPO, startedAt, measuredAt:new Date().toISOString(), inventory};
  const summary = renderReport(report);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  if (env.NIXCACHE_REPORT_FILE) writeFileSync(env.NIXCACHE_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', {mode:0o600});
  console.log(`GHCR 可核算占用：${formatSize(inventory.totalBytes)}。分类见运行 Summary，存在不可观测占用。`);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await reportCacheSize(process.env);
  if (!report.inventory.complete) { console.log('::error::存储统计不完整，已保存可用结果，详见 Summary。'); process.exitCode = 1; }
}
