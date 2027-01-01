// ADR-0015。原运行结束后再重跑，避免等待期间占用缓存维护锁。
import { jobKey } from './job-key.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export function capacityFailure(job, annotations) {
  if (!/^Build [a-z0-9_-]+$/.test(jobKey(job)) || !['failure','cancelled'].includes(job.conclusion) ||
      job.runner_id !== 0 || job.runner_name || !Array.isArray(job.steps) || job.steps.length ||
      !Number.isSafeInteger(job.id)) return false;
  const messages = annotations(job.id).map(a=>a.message);
  return messages.includes('The job was not acquired by Runner of type hosted even after multiple attempts') &&
    messages.some(s=>/^Due to capacity constraints, jobs targeting .+ runners may experience longer queue times\.$/.test(s));
}

export function retryTargets(jobs, attempt, annotations) {
  if (![1, 2].includes(attempt)) return [];
  const targets = [];
  for (const job of jobs) {
    if (['success','skipped'].includes(job.conclusion) || job.name === '评估构建调度恢复') continue;
    if (job.run_attempt !== attempt) return [];
    // 发布汇总只为维持整轮失败而单独标记容量缺口，仍要独立复核每个 Build 注解。
    if (job.name === '核对平台回执并统一发布' && job.conclusion === 'failure' && Array.isArray(job.steps)) {
      const failed = job.steps.filter(s => !['success','skipped'].includes(s.conclusion));
      if (failed.length === 1 && failed[0].name === '保留托管 Runner 容量不足导致的整轮失败' &&
          failed[0].conclusion === 'failure' && job.steps.some(s => s.name === '汇总发布结果' && s.conclusion === 'success')) continue;
    }
    if (!capacityFailure(job,annotations)) return [];
    targets.push(job.id);
  }
  return targets;
}

export function isRecoverable(run, attempt, rollout='enabled', jobs=[]) {
  if (rollout === 'acceptance') {
    if (run.event === 'schedule') return false;
    if (run.event === 'workflow_dispatch') {
      // 恢复事件本身没有原始布尔输入。仅接受最近一次成功的准入作业明确跳过预热的记录。
      const validation = jobs.filter(job=>job.name==='检查缓存边界并发现构建平台');
      if (validation.length!==1 || validation[0].conclusion!=='success') return false;
      const steps = validation[0].steps?.filter(step=>step.name==='预热时更新锁文件并列出输入变化');
      if (steps?.length!==1 || steps[0].conclusion!=='skipped') return false;
    }
  } else if (rollout !== 'enabled') return false;
  return run.path === '.github/workflows/build-nix-cache.yml' && run.head_branch === 'main' &&
    ['repository_dispatch','workflow_dispatch','schedule'].includes(run.event) &&
    run.status === 'completed' && run.conclusion === 'failure' && run.run_attempt === attempt;
}

async function main(mode) {
  const env = process.env;
  const planning = mode === 'plan';
  const id = planning ? env.GITHUB_RUN_ID : env.BUILD_RUN;
  const attempt = Number(planning ? env.GITHUB_RUN_ATTEMPT : env.BUILD_ATTEMPT);
  if (!/^[1-9][0-9]*$/.test(id) || ![1,2].includes(attempt)) return;
  const api = (path, ...args) => execFileSync('gh', ['api', 'repos/' + env.GITHUB_REPOSITORY + '/' + path, ...args], {encoding:'utf8'});
  const url = 'actions/runs/' + id;
  function eligible() {
    const run = JSON.parse(api(url));
    const rollout = env.NIXCACHE_GHCR_ROLLOUT;
    const latest = rollout==='acceptance' && run.event==='workflow_dispatch'
      ? JSON.parse(api(url+'/jobs?filter=latest&per_page=100','--paginate','--slurp')).flatMap(page=>page.jobs)
      : [];
    return isRecoverable(run,attempt,rollout,latest);
  }
  if (!planning) {
    // 首次等一分钟，第二次等五分钟。延迟后复核用户取消或手动重跑。
    await delay((attempt === 1 ? 60 : 300) * 1000);
    if (!eligible()) return;
  }
  const jobs = JSON.parse(api(url + '/attempts/' + attempt + '/jobs?per_page=100', '--paginate','--slurp')).flatMap(p=>p.jobs);
  const ids = retryTargets(jobs, attempt, job=>JSON.parse(api('check-runs/' + job + '/annotations?per_page=100')));
  if (planning) {
    appendFileSync(env.GITHUB_OUTPUT, 'retry=' + Boolean(ids.length) + '\n');
    appendFileSync(env.GITHUB_STEP_SUMMARY, ids.length ? '确认托管 Runner 容量不足，申请恢复本次运行。\n' : '未满足调度恢复条件。\n');
  } else if (ids.length && eligible()) {
    api(ids.length === 1 ? 'actions/jobs/' + ids[0] + '/rerun' : url + '/rerun-failed-jobs', '-X', 'POST');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2]);
