// ADR-0019。只按可信构建步骤的结果选择平台，不解析回执，也不把缺附件推断为无产物。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { capacityFailure } from './recovery.mjs';
import { supportedSystem } from './build-systems.mjs';

const capture = '上传运行时及构建依赖并生成回执';
const complete = '已保存完整构建回执';
const partial = '已保存部分构建回执';
const empty = '本平台没有可发布的构建产物';
const failure = '保留原构建失败';
const diagnostic = '仅在取得本轮失败目标和加密诊断后继续捕获';
const build = '构建本平台全部配置并显示构建和下载计划';

function receipt(system, jobs, attempt, annotations) {
  const runs = jobs.filter(job => job.name === 'Build ' + system && job.run_attempt <= attempt)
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
  const passed = name => job.steps.some(s => s.name === name && s.conclusion === 'success');
  const [marker,...others] = [complete,partial,empty].filter(passed);
  // 上传中断或之前的步骤失败时，只排除此平台，不可倒取上一次执行的附件。
  const captures = job.steps.filter(s => s.name === capture);
  if (!marker && captures.length <= 1 && ['failure','timed_out','cancelled'].includes(job.conclusion)) {
    const built = passed(diagnostic) ? '失败' :
      passed(build) ? '成功' : '未完成';
    return missing(built,'失败');
  }
  assert.ok(marker && !others.length && captures.length === 1 && passed(capture));
  // 捕获、代理、回执上传和清理失败均不能忽略。
  // 仅接受已明确告警的附带诊断上传失败。构建失败时要求的原始诊断仍须成功。
  const failed = job.steps.filter(s => s.conclusion === 'failure' &&
    !(s.name === '保存加密诊断' && passed('提示诊断交付失败')));
  assert.ok(job.steps.every(s => ['success','skipped','failure'].includes(s.conclusion)));
  if (marker === complete) {
    // 日志不是发布凭据。即使步骤记录保留上传失败，也只接受已告警且作业成功的情况。
    const logOnly = failed.length === 1 && failed[0].name === '保存成功的平台构建日志' &&
      passed('提示平台构建日志上传失败');
    assert.ok(job.conclusion === 'success' && passed(build) && (!failed.length || logOnly));
  } else {
    // 继续执行的原构建步骤可能被记为成功，因此同时核对只在失败时运行的诊断步骤。
    assert.ok(job.steps.some(s => s.name === build && s.conclusion !== 'skipped') &&
      passed(diagnostic));
    assert.ok(job.conclusion === 'failure' && failed.some(s => s.name === failure) &&
      failed.every(s => [build,failure].includes(s.name)));
    if (marker === empty) return missing('失败','无已实现产物');
  }
  return {execution,build:marker === complete ? '成功' : '失败',receipt:'完整',
    publish:marker === complete ? '待发布' : '待部分发布',
    complete:marker === complete, attempt:execution};
}

export function publication(systems, jobs, attempt, annotations) {
  assert.ok(Number.isSafeInteger(attempt) && attempt > 0);
  assert.ok(systems.length && new Set(systems).size === systems.length);
  const results = systems.map(system => {
    assert.ok(supportedSystem(system), '不支持的回执平台');
    return {system,...receipt(system,jobs,attempt,annotations)};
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
    const builds = jobs.filter(job => systems.some(system => job.name === 'Build ' + system));
    if (new Set(builds.filter(job=>job.run_attempt === attempt).map(job=>job.name)).size === systems.length &&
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
    const result = publication(systems,jobs,
      Number(env.GITHUB_RUN_ATTEMPT),id=>api('check-runs/'+id+'/annotations?per_page=100'));
    appendFileSync(env.GITHUB_OUTPUT, 'round='+result.round+'\nsystems='+result.systems+'\nattempts='+JSON.stringify(result.attempts)+
      '\ncapacity-only='+result.capacityOnly+'\ncomplete='+result.complete+'\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, '### 构建结果\n\n| 平台 | 构建 | 发布准备 | 回执 |\n|---|---|---|---|\n'+result.summary+'\n\n');
  } catch {
    console.error('::error::无法核实构建、上传和回执来源，已停止发布。');
    process.exitCode = 1;
  }
}
