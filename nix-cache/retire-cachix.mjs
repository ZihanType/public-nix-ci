// 只有完整系统闭包经统一入口验证成功，且 CI 已停止使用旧缓存，才允许清空。
import assert from 'node:assert/strict';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
const repository = 'ZihanType/public-nix-ci';
const cache = 'zihan-type';
const clear = process.env.CLEAR_CACHIX === 'true';
async function cachix(method, endpoint) {
  const response = await fetch(`https://app.cachix.org/api/v1/cache/${cache}/${endpoint}`, {
    method, headers: { Authorization: 'Bearer ' + process.env.CACHIX_AUTH_TOKEN, 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw new Error(`Cachix ${method} ${endpoint} 返回 ${response.status}；未能确认清理完成。`);
  return response;
}
async function contents() {
  const paths = await (await cachix('GET', 'contents')).json();
  assert.ok(Array.isArray(paths), 'Cachix contents 格式异常');
  return paths;
}
async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
    headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(response.status, 200, '无法核对迁移验证运行');
  return response.json();
}
const before = (await contents()).length;
console.log(JSON.stringify({ cache, pathsBefore: before, clearRequested: clear }));
if (!clear) process.exit(0);
const runId = process.env.NIXCACHE_VERIFIED_RUN;
const sha = process.env.NIXCACHE_SOURCE_SHA;
assert.match(runId ?? '', /^\d+$/);
assert.match(sha ?? '', /^[a-f0-9]{40}$/);
const run = await github('actions/runs/' + runId);
assert.equal(run.conclusion, 'success', '迁移验证尚未成功');
assert.equal(run.head_branch, 'main');
assert.equal(run.path, '.github/workflows/build-nix-cache.yml');
assert.ok(run.display_title.endsWith('sha=' + sha), '验证的配置提交与要求不一致');
const jobs = await github(`actions/runs/${runId}/jobs?per_page=100`);
assert.ok(jobs.jobs.some(job => job.conclusion === 'success' && job.steps.some(step => step.name === '完整验证两个系统闭包' && step.conclusion === 'success')), '没有执行完整闭包验证，禁止清理');
const workflow = await readFile('.github/workflows/build-nix-cache.yml', 'utf8');
const active = workflow.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n');
assert.ok(!active.includes('cachix/cachix-action@'), 'CI 仍向 Cachix 发布');
assert.ok(!active.includes('https://zihan-type.cachix.org'), 'CI 仍引用旧 Cachix');
for (const status of ['in_progress', 'queued']) {
  const runs = await github(`actions/workflows/build-nix-cache.yml/runs?status=${status}&per_page=100`);
  for (const running of runs.workflow_runs) {
    const file = await github(`contents/.github/workflows/build-nix-cache.yml?ref=${running.head_sha}`);
    const source = Buffer.from(file.content, 'base64').toString('utf8');
    assert.ok(!source.includes('uses: cachix/cachix-action@'), '仍有旧工作流可能向 Cachix 写入，禁止清理');
  }
}
await cachix('POST', 'clear');
let remaining = before;
// 清理可能异步执行，最多等待十分钟，以 contents 为空作为成功标准。
for (let attempt = 0; attempt < 120; attempt++) {
  remaining = (await contents()).length;
  if (!remaining) break;
  await new Promise(resolve => setTimeout(resolve, 5000));
}
assert.equal(remaining, 0, 'Cachix 仍有条目，不能宣布清理完成');
const result = { cache, pathsBefore: before, pathsAfter: remaining, verifiedRun: runId, sourceSha: sha, clearedAt: new Date().toISOString() };
await writeFile('cachix-retirement.json', JSON.stringify(result, null, 2) + '\n');
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `Cachix ${cache} 已清空：${before} → 0 个路径。完整闭包验证：${run.html_url}\n`);
console.log(JSON.stringify(result));
