// 观察真实执行过的作业。复用成功任务时 GitHub 保留起止时间，归入最早一次尝试。
import { jobKey, verificationJob } from './job-key.mjs';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const duration = (a,b) => Number.isFinite(a) && Number.isFinite(b) && b>=a ? b-a : null;
const elapsed = value => Number.isFinite(value) ? value/1000+' 秒' : '未知';
const platform = /^Build (aarch64-darwin|x86_64-linux)$/;
const report = '本次构建实际上传量';
// GitHub 也会给未分配 Runner 的作业填入起止时间。只有分配或执行证据才用于计算区间。
const ran = job => Number.isSafeInteger(job.runner_id) && job.runner_id > 0 ||
  Boolean(job.runner_name) || Array.isArray(job.steps) && job.steps.length > 0;

// 重跑可能沿用前次成功作业的输出。只采纳本次实际执行、由 Action 记录的耗时。
function stageMs(output,attempt) {
  try {
    const sample = JSON.parse(output);
    if (sample.attempt===attempt && Number.isSafeInteger(sample.ms) && sample.ms>=0) return sample.ms;
  } catch { /* 缺少计时或步骤失败时保留未知。 */ }
  return null;
}

function executionsByAttempt(jobs) {
  const seen = new Set();
  const executions = jobs.toSorted((a,b)=>a.run_attempt-b.run_attempt).filter(job=>{
    if (!Number.isSafeInteger(job.run_attempt) || job.run_attempt<1 || job.conclusion==='skipped') return false;
    if (job.started_at && job.completed_at) {
      const identity = JSON.stringify([job.name,job.started_at,job.completed_at]);
      if (seen.has(identity)) return false;
      seen.add(identity);
    }
    return true;
  });
  return Object.entries(Object.groupBy(executions,job=>job.run_attempt));
}

const result = job => ['cancelled','success','failure','timed_out'].includes(job?.conclusion) ? job.conclusion : 'unknown';

// 报告进行中只有采样值。终态从原运行创建时间计到最后一个作业完成，后续尝试间的间隔保留在总量中。
export function timing(jobs, now, stages={}) {
  return executionsByAttempt(jobs).map(([attempt,group])=>{
    const start = Math.min(...group.filter(ran).map(job=>Date.parse(job.started_at)).filter(Number.isFinite));
    const reporting = group.find(job=>job.name===report);
    // 当前报告在执行中，以写摘要前的采样时刻为止。旧尝试必须有实际完成时间。
    const end = reporting?.completed_at ? Date.parse(reporting.completed_at)
      : reporting?.status==='in_progress' ? now : NaN;
    const platforms = {};
    let first = Infinity, last = -Infinity, latest;
    for (const job of group) {
      const system = platform.exec(jobKey(job))?.[1];
      if (!system) continue;
      const a = ran(job) ? Date.parse(job.started_at) : NaN, b = Date.parse(job.completed_at);
      const elapsedMs = duration(a,b);
      platforms[system] = {queueMs:duration(Date.parse(job.created_at),a),elapsedMs,
        result:result(job)};
      if (elapsedMs===null) continue;
      first = Math.min(first,a);
      if (b>last) { last=b; latest=system; }
    }
    const current = Number(attempt) === stages.attempt;
    const metrics = current ? {roundMs:stageMs(stages.freeze,stages.attempt),sampledAtMs:now} : {};
    return {attempt:Number(attempt),...metrics,elapsedMs:duration(start,end),parallelMs:duration(first,last),
      afterBuildMs:duration(last,end),reportMs:duration(Date.parse(reporting?.started_at),end),platforms,latest};
  });
}

export function completedTiming(run, pages) {
  const all = pages.flatMap(page => page.jobs);
  const created = Date.parse(run.created_at);
  if (run.status !== 'completed' || !Number.isFinite(created) ||
      !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !all.length ||
      pages.some(page => page.total_count !== all.length) ||
      new Set(all.map(job => job.id)).size !== all.length ||
      all.some(job => !Number.isSafeInteger(job.id) || job.run_id !== run.id ||
        !Number.isSafeInteger(job.run_attempt) || job.run_attempt < 1)) throw Error('原运行作业列表不完整');
  // workflow_run 事件异步投递。完整分页可能已经出现之后的重试，留给相应的完成事件统计。
  const jobs = all.filter(job => job.run_attempt <= run.run_attempt);
  if (jobs.some(job => job.status !== 'completed' || (job.conclusion !== 'skipped' &&
      duration(created, Date.parse(job.completed_at)) === null))) throw Error('原运行作业时间不完整');
  const groups = executionsByAttempt(jobs);
  if (!groups.length || Number(groups.at(-1)[0]) !== run.run_attempt) throw Error('缺少本次实际执行');
  const attempts = timing(jobs);
  let last = created;
  for (const [index,[attempt,group]] of groups.entries()) {
    const stats = attempts[index];
    const start = Number(attempt) === 1 ? created : Math.min(...group.map(job=>Date.parse(job.created_at)));
    const end = Math.max(...group.map(job=>Date.parse(job.completed_at)));
    last = Math.max(last,end);
    const builds = group.filter(job=>platform.test(jobKey(job)) && ran(job));
    const latest = Math.max(...builds.map(job=>Date.parse(job.completed_at)));
    const overlap = Math.min(...builds.map(job=>Date.parse(job.completed_at))) -
      Math.max(...builds.map(job=>Date.parse(job.started_at)));
    const verify = group.find(verificationJob);
    const publish = group.find(job=>job.name==='核对平台回执并统一发布');
    const reporting = group.find(job=>job.name===report);
    Object.assign(stats,{
      elapsedMs:duration(start,end),afterBuildMs:duration(latest,end),
      overlapMs:builds.length === 2 && Number.isFinite(overlap) ? Math.max(0,overlap) : null,
      verifyMs:duration(Date.parse(verify?.started_at),Date.parse(verify?.completed_at)),
      publishMs:duration(Date.parse(publish?.started_at),Date.parse(publish?.completed_at)),
      reportResult:result(reporting),verifyResult:result(verify),publishResult:result(publish),
    });
  }
  const first = Math.min(...jobs.filter(job=>job.conclusion!=='skipped' && ran(job)).map(job=>Date.parse(job.started_at)));
  return {run:run.id,result:result(run),totalMs:duration(created,last),firstQueueMs:duration(created,first),attempts};
}

export function render(attempts, completed=false) {
  const rows = [completed ? '### 各次尝试的作业用时' : '### 本轮用时（截至报告采样）'];
  for (const a of attempts) {
    rows.push('第 '+a.attempt+' 次尝试'+(completed ? '共 ' : '从首个作业开始共 ')+elapsed(a.elapsedMs)+'，并行平台用时 '+elapsed(a.parallelMs)+
      '，最晚完成 '+(a.latest ?? '未知')+'，平台结束后 '+elapsed(a.afterBuildMs)+'（含报告 '+elapsed(a.reportMs)+'）。');
    if (completed) rows.push('两平台实际重叠 '+elapsed(a.overlapMs)+'，发布作业 '+elapsed(a.publishMs)+
      '（'+a.publishResult+'），验收作业 '+elapsed(a.verifyMs)+'（'+a.verifyResult+'），报告结果 '+a.reportResult+'。');
    if (a.sampledAtMs) rows.push('采样于 '+new Date(a.sampledAtMs).toISOString()+'，统一发布 '+elapsed(a.roundMs)+'。');
    for (const [name,p] of Object.entries(a.platforms)) {
      rows.push(name+' 排队 '+elapsed(p.queueMs)+'，实际执行 '+elapsed(p.elapsedMs)+'，结果 '+p.result+'。');
    }
  }
  return rows.join('\n\n')+'\n\n';
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {RUNNER_TEMP:dir,GITHUB_STEP_SUMMARY:summary} = process.env;
  if (process.argv[2] === 'completed') {
    const {workflow_run:run} = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH));
    const final = completedTiming(run, JSON.parse(readFileSync(join(dir,'jobs-pages.json'))));
    const link = process.env.GITHUB_SERVER_URL+'/'+process.env.GITHUB_REPOSITORY+'/actions/runs/'+run.id;
    appendFileSync(summary,'[原构建运行]('+link+') 从创建到最后作业完成共 **'+elapsed(final.totalMs)+
      '**，含首次排队 '+elapsed(final.firstQueueMs)+' 和重试间隔。首次尝试从运行创建起计，重试从本次首个新作业创建起计。\n\n'+render(final.attempts,true));
    writeFileSync(join(dir,'completed-timing.json'), JSON.stringify(final), {mode:0o600});
  } else try {
    // 通用上传报告已经读取所有尝试的 Jobs API。只取计时时间戳和已知平台，不回显作业名。
    const attempts = timing(JSON.parse(readFileSync(join(dir,'jobs.json'))),Date.now(),{
      attempt:Number(process.env.GITHUB_RUN_ATTEMPT),freeze:process.env.FREEZE_TIME,
    });
    if (!attempts.length) throw new Error();
    appendFileSync(summary,render(attempts));
    writeFileSync(join(dir,'build-timing.json'), JSON.stringify(attempts), {mode:0o600});
  } catch { console.log('::warning::无法完整核对排队及整轮耗时。'); }
}
