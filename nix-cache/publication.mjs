// ADR-0019。只按可信构建步骤的结果选择平台，不解析回执，也不把缺附件推断为无产物。
import assert from 'node:assert/strict';
import { jobKey } from './job-key.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { capacityFailure } from './recovery.mjs';
import { supportedSystem } from './build-systems.mjs';

// Runner 记录只决定实际尝试。资格来自工作流交付的结构化结果和附件，不依赖步骤展示名。
function receipt(system, jobs, attempt, annotations, files) {
  const runs = jobs.filter(job => jobKey(job) === 'Build ' + system && job.run_attempt <= attempt)
    .sort((a,b) => a.run_attempt - b.run_attempt);
  const job = runs.at(-1);
  assert.ok(job && job.status === 'completed' && Array.isArray(job.steps));
  // 首次执行和后来复制的记录都必须唯一，不能用重复的历史记录确定回执归属。
  const attempts = runs.map(r => r.run_attempt);
  assert.ok(attempts.every(value => Number.isSafeInteger(value) && value > 0));
  assert.equal(new Set(attempts).size, attempts.length);
  // 重跑失败任务时 GitHub 会用新的任务编号复制其他平台的原执行记录。
  // 回执仍绑定实际执行的尝试，按 Runner 和原始起止时间找到首次记录。
  const original = runs.find(r => r.runner_id === job.runner_id && r.started_at === job.started_at &&
    r.completed_at === job.completed_at && r.conclusion === job.conclusion);
  const execution = original.run_attempt;
  assert.ok(Number.isSafeInteger(execution) && execution > 0);
  const missing = (build,publish) => ({execution,build,publish,receipt:'无回执'});
  if (capacityFailure(job,annotations)) return {...missing('未分配到 Runner','未执行'),capacity:true};
  assert.ok(Number.isSafeInteger(job.runner_id) && job.runner_id > 0 && job.started_at && job.completed_at);
  const outcomes = ['complete','partial','empty'].filter(value =>
    files.has('nixcache-outcome-'+system+'-'+value+'-attempt-'+execution));
  assert.ok(outcomes.length <= 1,'平台结果冲突');
  const [marker] = outcomes;
  const delivered = files.has('nixcache-receipt-'+system+'-attempt-'+execution);
  const diagnosed = files.has('diagnostic-'+system+'-attempt-'+execution);
  if (!marker) {
    assert.ok(['failure','timed_out','cancelled'].includes(job.conclusion),'成功平台缺少交付记录');
    return missing('未完成','失败');
  }
  if (marker === 'complete') {
    assert.ok(job.conclusion === 'success' && delivered);
  } else {
    assert.equal(job.conclusion,'failure');
    if (!diagnosed) return missing('失败','必需诊断未交付');
    if (marker === 'empty') return missing('失败','无已实现产物');
    assert.ok(delivered);
  }
  return {execution,build:marker === 'complete' ? '成功' : '失败',receipt:'完整',
    publish:marker === 'complete' ? '待发布' : '待部分发布',
    complete:marker === 'complete', attempt:execution};
}

export function publication(systems, jobs, attempt, annotations, files) {
  assert.ok(Number.isSafeInteger(attempt) && attempt > 0);
  assert.ok(systems.length && new Set(systems).size === systems.length);
  const results = systems.map(system => {
    assert.ok(supportedSystem(system), '不支持的回执平台');
    return {system,...receipt(system,jobs,attempt,annotations,files)};
  });
  // 快照轮次跟随实际构建。重跑平台即使没有新回执，也须区分于只读验收重试。
  const round = Math.max(...results.map(r => r.execution));
  const fresh = results.some(r => r.attempt === round);
  const received = fresh ? results.filter(r => r.attempt) : [];
  return {
    round,
    systems: received.map(r => r.system).join(','),
    attempts: Object.fromEntries(received.map(r => [r.system,r.attempt])),
    capacityOnly: results.some(r => r.capacity) && results.every(r => r.capacity || r.complete),
    complete: results.every(r => r.complete === true),
    summary: results.map(r => '| ' + [r.system,r.build,
      r.attempt && !fresh ? '保留原快照' : r.publish,r.receipt].join(' | ') + ' |').join('\n'),
  };
}

// 作业刚结束时，Actions 的只读接口可能暂时缺记录。只等待查询就绪，结果校验不重试。
export async function readJobs(systems,attempt,read,wait=delay) {
  for (const pause of [0,2000,5000,10000]) {
    if (pause) await wait(pause);
    let jobs;
    try { jobs = read().flatMap(page=>page.jobs); }
    catch { continue; }
    const builds = jobs.filter(job => systems.some(system => jobKey(job) === 'Build ' + system));
    if (new Set(builds.filter(job=>job.run_attempt === attempt).map(jobKey)).size === systems.length &&
        builds.every(job=>job.status === 'completed' && Array.isArray(job.steps))) return jobs;
  }
  throw Error('未能取得完整的构建任务记录');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const api = (path,...args) => JSON.parse(execFileSync('gh',
    ['api','repos/'+env.GITHUB_REPOSITORY+'/'+path,...args],
    {encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:30000,maxBuffer:16*1024*1024}));
  try {
    const systems = env.SYSTEMS.split(',');
    const jobs = await readJobs(systems,Number(env.GITHUB_RUN_ATTEMPT),()=>api('actions/runs/'+env.GITHUB_RUN_ID+'/jobs?filter=all&per_page=100','--paginate','--slurp'));
    const pages = api('actions/runs/'+env.GITHUB_RUN_ID+'/artifacts?per_page=100','--paginate','--slurp');
    const artifacts = pages.flatMap(page=>page.artifacts);
    assert.ok(pages.length && pages.every(page=>page.total_count === artifacts.length));
    const files = new Set(artifacts.filter(item=>item.expired===false && item.size_in_bytes>0).map(item=>item.name));
    assert.equal(new Set(artifacts.map(item=>item.name)).size,artifacts.length);
    const result = publication(systems,jobs,
      Number(env.GITHUB_RUN_ATTEMPT),id=>api('check-runs/'+id+'/annotations?per_page=100'),files);
    appendFileSync(env.GITHUB_OUTPUT, 'round='+result.round+'\nsystems='+result.systems+'\nattempts='+JSON.stringify(result.attempts)+
      '\ncapacity-only='+result.capacityOnly+'\ncomplete='+result.complete+'\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, '### 构建结果\n\n| 平台 | 构建 | 发布准备 | 回执 |\n|---|---|---|---|\n'+result.summary+'\n\n');
  } catch {
    console.error('::error::无法核实构建、上传和回执来源，已停止发布。');
    process.exitCode = 1;
  }
}
