// 只允许在受信构建的原尝试中单独重跑验收。修复作业无 Actions 写权限，调度作业没有附件密钥、包权限或 OIDC。
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

const env = process.env;
const base = 'repos/' + env.GITHUB_REPOSITORY + '/actions/';
const id = value => Number.isSafeInteger(value) && value > 0;
const identifier = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && id(Number(value));
const summary = message => appendFileSync(env.GITHUB_STEP_SUMMARY,message+'\n');
// 只读重试窗口从 原发布计划首次冻结的 UTC 秒开始。调度前和验收时分别复核。
function valid({run,attempt,round,frozenAt}) {
  const elapsed = Date.now()/1000 - frozenAt;
  return [run,attempt,round].every(identifier) && Number(round) <= Number(attempt) &&
    id(frozenAt) && elapsed >= 0 && elapsed < 24*60*60;
}
// 每次请求独立密封，复验材料目录清理前完成交付。原始错误和密封工具的输出均不进入公开日志。
function diagnosed(args,options) {
  const warning = () => console.error('::warning::无法保存修复阶段附带诊断。');
  let dir;
  try {
    dir = mkdtempSync(join(env.RUNNER_TEMP,'repair-trace-'));
  } catch {
    warning();
    return execFileSync('nixcache',args,options);
  }
  const trace = join(dir,'trace');
  try {
    return execFileSync('nixcache',[...args,'--diagnostic-output',trace],options);
  } finally {
    try {
      if (existsSync(trace)) {
        const output = join(env.RUNNER_TEMP,'repair-diagnostics');
        mkdirSync(output,{recursive:true,mode:0o700});
        const sealed = join(dir,'trace.enc');
        execFileSync('nixcache',['artifact','seal','diagnostic',trace,sealed,
          '--repo',repo,'--run-repository',env.GITHUB_REPOSITORY,'--run-id',env.GITHUB_RUN_ID,
          '--run-attempt',env.GITHUB_RUN_ATTEMPT,'--artifact-key-file',join(credentials,'key')],options);
        renameSync(sealed,join(output,basename(dir)+'.enc'));
      }
    } catch {
      warning();
    }
    try { rmSync(dir,{recursive:true,force:true}); } catch { warning(); }
  }
}

function invoke(tool,args,cwd) {
  if (tool === 'nixcache') {
    args.push('--repo',repo,'--public-key',key,'--run-repository',env.GITHUB_REPOSITORY,
      '--run-id',env.GITHUB_RUN_ID,'--run-attempt',env.GITHUB_RUN_ATTEMPT,
      '--github-token-file',join(credentials,'token'));
    if (args[1] === 'repair') args.push('--artifact-key-file',join(credentials,'key'));
  }
  const child = {...env};
  delete child.GITHUB_TOKEN;
  delete child.GH_TOKEN;
  if (tool === 'gh') {
    child.GH_HOST = 'github.com';
    child.GH_TOKEN = planning ? readFileSync(join(credentials,'token'),'utf8').trim() : env.GH_TOKEN;
    if (!child.GH_TOKEN?.trim()) throw Error('缺少作业令牌');
  }
  const options = {cwd,env:child,encoding:'utf8',stdio:'pipe'};
  return tool === 'nixcache' ? diagnosed(args,options) : execFileSync(tool,args,options);
}
const api = (path,...args) => JSON.parse(invoke('gh',['api',base+path,...args]));
const pages = (path,key) => api(path+'?per_page=100','--paginate','--slurp').flatMap(page => page[key]);

// 证据格式随工具演进。原工作流来自核实过的提交，只读取文件，绝不执行其中的代码。
function sameRelease(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw Error();
  const path = '.github/workflows/build-nix-cache.yml';
  const tag = yaml => {
    const matches = [...yaml.matchAll(/^ *uses: ZihanType\/nixcache-oci\/actions\/verify@(v\d+\.\d+\.\d+) *$/gm)];
    return matches.length === 1 ? matches[0][1] : undefined;
  };
  const current = tag(readFileSync(new URL('../'+path,import.meta.url),'utf8'));
  if (!current) throw Error();
  const source = invoke('gh',['api','repos/'+env.GITHUB_REPOSITORY+'/contents/'+path+'?ref='+sha,
    '-H','Accept: application/vnd.github.raw+json']);
  return current === tag(source);
}

function target(plan) {
  if (!valid(plan)) throw Error();
  const path = 'runs/'+plan.run;
  const origin = api(path);
  if (origin.id !== Number(plan.run) || origin.run_attempt !== Number(plan.attempt) ||
      String(origin.repository.id) !== env.GITHUB_REPOSITORY_ID || origin.repository.id !== origin.head_repository.id ||
      origin.path !== '.github/workflows/build-nix-cache.yml' || origin.head_branch !== 'main' ||
      !/^[0-9a-f]{40}$/.test(origin.head_sha) || !['schedule','repository_dispatch','workflow_dispatch'].includes(origin.event) ||
      origin.status !== 'completed' || origin.conclusion !== 'failure') throw Error();
  if (!sameRelease(origin.head_sha)) throw Error();
  const jobs = pages(path+'/attempts/'+plan.attempt+'/jobs','jobs')
    .filter(job => job.name === '按原始快照验收缓存' && job.run_id === origin.id && job.run_attempt === origin.run_attempt);
  const [job] = jobs;
  if (jobs.length !== 1 || !id(job.id) || job.conclusion !== 'failure' ||
      !job.steps.some(step => /^核对原快照、探针与归档 · (full|incremental)$/.test(step.name) && step.conclusion === 'failure')) throw Error();
  const artifacts = pages(path+'/artifacts','artifacts');
  const names = ['nixcache-repair-attempt-'+plan.attempt, 'nixcache-snapshot-attempt-'+plan.round];
  for (const name of names) {
    const matches = artifacts.filter(item => item.name === name);
    const [item] = matches;
    if (matches.length !== 1 || !id(item.id) || item.expired !== false || !(item.size_in_bytes > 0) ||
        item.workflow_run.id !== origin.id || item.workflow_run.head_sha !== origin.head_sha ||
        item.workflow_run.repository_id !== origin.repository.id || item.workflow_run.head_branch !== 'main' ||
        item.workflow_run.head_repository_id !== origin.head_repository.id) throw Error();
  }
  return {job:job.id,names};
}

function claim(plan,names) {
  const dir = mkdtempSync(join(env.RUNNER_TEMP,'retry-'));
  try {
    const original = join(dir,'original');
    mkdirSync(original);
    for (const [index,name] of names.entries()) {
      invoke('gh',['run','download',plan.run,'--repo',env.GITHUB_REPOSITORY,'--name',name],index ? original : dir);
    }
    if (!readFileSync(join(dir,'snapshot.enc')).equals(readFileSync(join(original,'snapshot.enc')))) throw Error();
    return JSON.parse(invoke('nixcache',['snapshot','repair','--claim-retry','--input','snapshot.enc',
      '--diagnostics','verify-diagnostic.enc','--source-run',plan.run,'--source-attempt',plan.attempt],dir)).retry === true;
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}

const [mode,repo,key,credentials] = process.argv.slice(2);
if (!['repair','claim','dispatch'].includes(mode)) throw Error('无效复验阶段');
const planning = mode !== 'dispatch';
if (planning && (!repo || !key || !credentials)) throw Error('缺少缓存目标、可信公钥或凭据目录');
if (mode === 'repair') {
  try {
    if (!sameRelease(env.SOURCE_REVISION)) {
      summary('原验收使用其他版本的工具，跳过该次修复，请重新构建。');
    } else {
      process.stdout.write(invoke('nixcache',['snapshot','repair','--input','snapshot.enc',
        '--diagnostics','verify-diagnostic.enc','--source-run',env.SOURCE_RUN,
        '--source-attempt',env.SOURCE_ATTEMPT],join(env.RUNNER_TEMP,'repair')));
    }
  } catch (error) {
    console.error('::error::复核原快照失败，请查看加密诊断。');
    process.exitCode = error.status || 1;
  }
} else {
  reverify();
}

function reverify() {
  const plans = [];
  let candidates;
  try {
    candidates = JSON.parse(planning ? invoke('nixcache',['snapshot','retries']) : env.PLANS);
    if (!Array.isArray(candidates)) throw Error();
  } catch {
    throw Error('无法核实原快照的复验资格，请检查修复记录。');
  }
  const attempted = new Set();
  for (const plan of candidates) {
    try {
      const {job,names} = target(plan);
      const {run,attempt,round,frozenAt} = plan;
      const snapshot = run+'/'+round;
      if (attempted.has(snapshot)) continue;
      attempted.add(snapshot);
      if (planning) {
        if (claim(plan,names)) plans.push({run,attempt,round,frozenAt,job});
        else summary('原归档身份未能核实或复验已领取，不再自动重试。身份变化时请重新构建。');
      } else {
        if (job !== plan.job || !valid(plan)) throw Error();
        try {
          invoke('gh',['api',base+'jobs/'+job+'/rerun','-X','POST']);
          summary('已申请原运行的只读复验。首次验收、构建和发布的失败记录仍然保留。');
        } catch {
          summary('未确认只读复验的调度结果，不再自动重发。请核对原运行的尝试记录。');
          process.exitCode = 1;
        }
      }
    } catch {
      summary('原运行、修复结果、附件或 24 小时窗口无法核实，未确认复验。材料失效时请重新构建。');
    }
  }
  if (planning) appendFileSync(env.GITHUB_OUTPUT,'plans='+JSON.stringify(plans)+'\n');
}
