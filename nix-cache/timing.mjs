// 观察真实执行过的作业。复用成功任务时 GitHub 保留起止时间，归入最早一次尝试。
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const duration = (a,b) => Number.isFinite(a) && Number.isFinite(b) && b>=a ? b-a : null;
const elapsed = value => Number.isFinite(value) ? value/1000+' 秒' : '未知';
const platform = /^Build (aarch64-darwin|x86_64-linux)$/;
const report = '本次构建实际上传量';

// 重跑可能沿用前次成功作业的输出。只采纳本次实际执行、由 Action 记录的耗时。
function stageMs(output,attempt) {
  try {
    const sample = JSON.parse(output);
    if (sample.attempt===attempt && Number.isSafeInteger(sample.ms) && sample.ms>=0) return sample.ms;
  } catch { /* 缺少计时或步骤失败时保留未知。 */ }
  return null;
}

export function timing(jobs, now, stages={}) {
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
  return Object.entries(Object.groupBy(executions,job=>job.run_attempt)).map(([attempt,group])=>{
    const start = Math.min(...group.map(job=>Date.parse(job.started_at)).filter(Number.isFinite));
    const reporting = group.find(job=>job.name===report);
    // 当前报告在执行中，以写摘要前的采样时刻为止。旧尝试必须有实际完成时间。
    const end = reporting?.completed_at ? Date.parse(reporting.completed_at)
      : reporting?.status==='in_progress' ? now : NaN;
    const platforms = {};
    let first = Infinity, last = -Infinity, latest;
    for (const job of group) {
      const system = platform.exec(job.name)?.[1];
      if (!system) continue;
      const a = Date.parse(job.started_at), b = Date.parse(job.completed_at);
      const elapsedMs = duration(a,b);
      platforms[system] = {queueMs:duration(Date.parse(job.created_at),a),elapsedMs,
        result:['cancelled','success','failure','timed_out'].includes(job.conclusion) ? job.conclusion : 'unknown'};
      if (elapsedMs===null) continue;
      first = Math.min(first,a);
      if (b>last) { last=b; latest=system; }
    }
    const current = Number(attempt) === stages.attempt;
    const metrics = current ? {roundMs:stageMs(stages.freeze,stages.attempt),verifyMs:stageMs(stages.verify,stages.attempt)} : {};
    return {attempt:Number(attempt),...metrics,elapsedMs:duration(start,end),parallelMs:duration(first,last),
      serialMs:duration(last,end),reportMs:duration(Date.parse(reporting?.started_at),end),platforms,latest};
  });
}

export function render(attempts) {
  const rows = ['### 本轮用时（截至报告采样）'];
  for (const a of attempts) {
    rows.push('第 '+a.attempt+' 次尝试从首个作业开始共 '+elapsed(a.elapsedMs)+'，并行平台用时 '+elapsed(a.parallelMs)+
      '，最晚完成 '+(a.latest ?? '未知')+'，其后串行阶段 '+elapsed(a.serialMs)+'（含报告 '+elapsed(a.reportMs)+'）。');
    for (const [name,p] of Object.entries(a.platforms)) {
      rows.push(name+' 排队 '+elapsed(p.queueMs)+'，实际执行 '+elapsed(p.elapsedMs)+'，结果 '+p.result+'。');
    }
  }
  return rows.join('\n\n')+'\n\n';
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {RUNNER_TEMP:dir,GITHUB_STEP_SUMMARY:summary} = process.env;
  try {
    // 通用上传报告已经读取所有尝试的 Jobs API。只取计时时间戳和已知平台，不回显作业名。
    const attempts = timing(JSON.parse(readFileSync(join(dir,'jobs.json'))),Date.now(),{
      attempt:Number(process.env.GITHUB_RUN_ATTEMPT),freeze:process.env.FREEZE_TIME,verify:process.env.VERIFY_TIME,
    });
    if (!attempts.length) throw new Error();
    appendFileSync(summary,render(attempts));
    writeFileSync(join(dir,'build-timing.json'), JSON.stringify(attempts), {mode:0o600});
  } catch { console.log('::warning::无法完整核对排队及整轮耗时。'); }
}
