// ADR-0018、ADR-0024。只在首次冻结前选择验收级别，只读重试沿用加密快照。
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const workflow = 'build-nix-cache.yml';
const day = ms => Math.floor((ms + 8 * 3600_000) / 86400_000);
const relevant = run => run.head_branch === 'main' &&
  Number.isSafeInteger(run.repository?.id) && run.repository.id === run.head_repository?.id &&
  run.path === '.github/workflows/' + workflow &&
  ['schedule','workflow_dispatch','repository_dispatch'].includes(run.event);

export function selectVerification({ now, created, event, requested, history }) {
  if (requested === 'full') return 'manual';
  if (!history || !Number.isFinite(created) || created > now) return 'history';
  let enabled = false;
  const covered = new Set();
  for (const run of history.filter(relevant)) {
    // 重跑只读验收的时间可能晚于原名重建。原运行也须属于当前缓存包。
    if (!(Date.parse(run.created_at) >= created)) continue;
    for (const job of run.jobs) {
      // 旧服务和当前 GHCR 缓存共用包名及创建时间，只接受切换后的全平台标记。
      const full = job.name === '按原始快照验收缓存' && job.steps?.some(step =>
        step.name === '全平台完整验收通过 · GHCR' && step.conclusion === 'success');
      if (!full || job.conclusion !== 'success') continue;
      const start = Date.parse(job.started_at), end = Date.parse(job.completed_at);
      if (!(start >= created && end >= start && end <= now)) continue;
      enabled = true;
      if (run.event === 'schedule') covered.add(day(end));
    }
  }
  if (!enabled) return 'rollout';
  if (event !== 'schedule') return 'regular';
  if (covered.has(day(now))) return 'covered';
  return covered.has(day(now)-1) ? 'daily' : 'catchup';
}

const run = promisify(execFile);
async function api(path,token) {
  // 只读，禁止将包或任务的原始响应写入公开日志。
  const { stdout } = await run('gh', ['api',path], {
    timeout:15000,maxBuffer:8*1024*1024,
    env:{...process.env,GH_HOST:'github.com',GH_TOKEN:token,GITHUB_TOKEN:undefined},
  });
  return JSON.parse(stdout);
}

// 仅为选择级别读取生产账本，沿用历史查询的单请求等待上限，失败时完整验收。
async function rebuiltAt(repo,token) {
  const stdout = execFileSync('nixcache',['check-scheduling','--rebuilt-at','--repo',repo,'--github-token-stdin'],{
    timeout:15000,input:token,env:{...process.env,GH_TOKEN:undefined,GITHUB_TOKEN:undefined},stdio:'pipe',
  });
  return JSON.parse(stdout);
}

export async function evidence(env, now, read, rebuilt) {
  const [owner, repo] = env.repo.split('/');
  // 当前缓存属于用户账户。原名重建后旧包的验收不得解除首次完整验收。
  const name = repo + '/nix-cache';
  const base = 'repos/' + env.GITHUB_REPOSITORY + '/actions/';
  const [pkg, { workflow_runs:runs }, at] = await Promise.all([
    read('users/' + owner + '/packages/container/' + encodeURIComponent(name)),
    read(base + 'workflows/' + workflow + '/runs?branch=main&per_page=100'),
    // 恢复调度可能已生效，即使专用工作流最后没有成功。只认实际提交的重建时间。
    rebuilt(env.repo)
  ]);
  if (pkg.name !== name || pkg.visibility !== 'private') throw Error('无法核对缓存包');
  if (at !== null && typeof at !== 'string') throw Error('无法核对重建时间');
  const created = Math.max(Date.parse(pkg.created_at), at === null ? 0 : Date.parse(at));
  const candidates = runs.filter(run => relevant(run) && String(run.id) !== env.GITHUB_RUN_ID &&
    run.status === 'completed' && Date.parse(run.updated_at) >= created)
    .sort((a,b)=>Date.parse(b.updated_at)-Date.parse(a.updated_at));
  async function withJobs(run) {
    const jobs = [];
    for (let page=1; ; page++) {
      const batch = await read(base + 'runs/' + run.id + '/jobs?filter=all&per_page=100&page=' + page);
      jobs.push(...batch.jobs);
      if (batch.jobs.length < 100) break;
    }
    return {...run,jobs};
  }
  const history = [];
  // 先查最近一轮，命中即返回。其余分批读取，限制并发，覆盖跨日重试。
  const batchSize = 4;
  for (let i=0; i<candidates.length;) {
    const size = i === 0 ? 1 : batchSize;
    history.push(...await Promise.all(candidates.slice(i,i+size).map(withJobs)));
    i += size;
    const choice = selectVerification({now,created,event:env.GITHUB_EVENT_NAME,history});
    if (choice === 'regular' || choice === 'covered') break;
    const next = candidates[i];
    if (!next) break;
    const nextDay = day(Date.parse(next.updated_at));
    if (choice === 'daily' && nextDay < day(now)) break;
    if (choice === 'catchup' && nextDay < day(now)-1) break;
    // 切换前的历史任务没有级别。超过当天、前一天及重试窗口后保守执行完整验收。
    if (nextDay < day(now)-2) break;
  }
  return { history, created };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, requested] = process.argv.slice(2);
  const env = {repo, GITHUB_RUN_ID:process.env.GITHUB_RUN_ID, GITHUB_REPOSITORY:process.env.GITHUB_REPOSITORY,
    GITHUB_EVENT_NAME:process.env.GITHUB_EVENT_NAME, GITHUB_OUTPUT:process.env.GITHUB_OUTPUT};
  const token = readFileSync(0,'utf8').trim();
  if (!repo || !token) throw Error('缺少缓存仓库或作业令牌');
  const now = Date.now(), event = env.GITHUB_EVENT_NAME;
  if (!['auto','full'].includes(requested)) throw Error('无效验收选项');
  let result = {history:null};
  if (requested !== 'full') {
    try { result = await evidence(env, now, path => api(path,token), target => rebuiltAt(target,token)); }
    catch { console.log('::warning::无法核对完整验收历史，本次要求完整验收。'); }
  }
  const reason = selectVerification({now,event,requested,...result});
  appendFileSync(env.GITHUB_OUTPUT, 'reason=' + reason + '\n');
}
