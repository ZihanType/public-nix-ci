// 聚合所有重跑尝试的上传计量，再只读扫描 GHCR，将报告写入运行 Summary。
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInventoryClient, scanInventory } from './cache-inventory.mjs';
import { formatSize, renderReport, summarizeJournal } from './report-format.mjs';

const captureStep = '上传运行时及构建依赖并生成回执';
const publishSteps = ['统一发布生产索引', '按最近 3 天成功发布回收缓存'];
export function expectedUploadSources(jobs) {
  const sources = new Map(), executions = new Map();
  for (const job of jobs) {
    assert.ok(Number.isSafeInteger(job.run_attempt) && job.run_attempt > 0, '任务缺少重跑次数，无法完整统计');
    // GitHub 会给复用的成功任务分配新 ID，却保留原始执行时间；归回最早的真实尝试。
    // 缺少时间的记录不去重，避免把真正丢失的上传计量静默隐藏。
    const identity = job.started_at && job.completed_at
      ? JSON.stringify([job.name, job.started_at, job.completed_at]) : Symbol();
    const previous = executions.get(identity);
    if (!previous || job.run_attempt < previous.run_attempt) executions.set(identity,job);
  }
  for (const job of executions.values()) {
    const executed = name => job.steps?.some(step => step.name === name && step.conclusion !== 'skipped');
    const attempt = job.run_attempt;
    let key, label;
    if (executed(captureStep)) {
      const system = {'Build Avalon':'aarch64-darwin', 'Build work-ubuntu':'x86_64-linux'}[job.name];
      assert.ok(system, '未知构建平台');
      key = `nixcache-upload-build-${system}-attempt-${attempt}`;
      label = `${system} 上传（第 ${attempt} 次运行）`;
    } else if (publishSteps.some(executed)) {
      key = `nixcache-upload-publish-attempt-${attempt}`;
      label = `索引发布与 GC（第 ${attempt} 次运行）`;
    }
    if (key) sources.set(key, {key, label});
  }
  return [...sources.values()];
}

export function readUploadSources(directory, expected) {
  const sources = [], issues = [];
  const names = existsSync(directory) ? readdirSync(directory).filter(name => /^nixcache-upload-(build-[a-z0-9_-]+|publish)-attempt-\d+$/.test(name)) : [];
  const all = new Map(expected.map(source => [source.key, source]));
  for (const key of names) if (!all.has(key)) all.set(key, {key, label:key});
  for (const {key, label} of all.values()) {
    const root = join(directory, key);
    const files = existsSync(root) ? readdirSync(root).filter(name => name.endsWith('.jsonl')) : [];
    let bytes = 0, complete = files.length > 0;
    if (!complete) issues.push(label + '缺少计量文件');
    for (const file of files) {
      try {
        const path = join(root, file);
        assert.ok(statSync(path).size <= 16 * 1024 ** 2, '计量文件超过上限');
        const result = summarizeJournal(readFileSync(path, 'utf8'));
        bytes += result.bytes; complete &&= result.complete;
        issues.push(...result.issues.map(issue => label + '：' + issue));
      } catch { complete = false; issues.push(label + '计量文件不可读取'); }
    }
    sources.push({label, bytes, complete});
  }
  return {bytes:sources.reduce((sum, source) => sum + source.bytes, 0), complete:sources.every(source => source.complete), sources, issues:[...new Set(issues)]};
}

export async function readCacheSize(env, fetcher = fetch) {
  return scanInventory(createInventoryClient(env, fetcher));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let expected = [], jobsComplete = true;
  try {
    assert.ok(process.env.NIXCACHE_JOBS_FILE);
    expected = expectedUploadSources(JSON.parse(readFileSync(process.env.NIXCACHE_JOBS_FILE, 'utf8')));
  } catch { jobsComplete = false; }
  const uploads = readUploadSources(process.env.NIXCACHE_UPLOADS_DIR ?? '.', expected);
  if (!jobsComplete) { uploads.complete = false; uploads.issues.push('未提供任务清单，无法确认是否取得所有上传计量'); }
  const inventory = await readCacheSize(process.env);
  const report = {repository:process.env.NIXCACHE_REPO, measuredAt:new Date().toISOString(), inventory, uploads};
  const summary = renderReport(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  if (process.env.NIXCACHE_REPORT_FILE) writeFileSync(process.env.NIXCACHE_REPORT_FILE, JSON.stringify(report, null, 2) + '\n', {mode:0o600});
  console.log(`本次实际上传请求体：${uploads.complete ? '' : '至少 '}${formatSize(uploads.bytes)}；GHCR 可核算占用：${formatSize(inventory.totalBytes)}。分类及上传明细见运行 Summary，存在不可观测占用。`);
  if (!inventory.complete || !uploads.complete) { console.log('::warning::本次统计不完整，详见 Summary。'); process.exitCode = 1; }
}
