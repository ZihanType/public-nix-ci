// 只允许在受信构建的原尝试中单独重跑验收。修复作业无 Actions 写权限，调度作业没有附件密钥、包权限或 OIDC。
import { verificationJob } from './job-key.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const base = 'repos/' + env.GITHUB_REPOSITORY + '/actions/';
const id = value => Number.isSafeInteger(value) && value > 0;
const identifier = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && id(Number(value));
const summary = message => appendFileSync(env.GITHUB_STEP_SUMMARY,message+'\n');
// 只读重试窗口从 原发布计划首次冻结的 UTC 秒开始。调度前和验收时分别复核。
function valid({run,attempt,round,frozenAt,expiresAt}) {
  const elapsed = Date.now()/1000 - frozenAt;
  return [run,attempt,round].every(identifier) && Number(round) <= Number(attempt) &&
    id(frozenAt) && id(expiresAt) && elapsed >= 0 && Date.now()/1000 < expiresAt;
}
// 这里只查询仓库策略所需的历史。失败时不把外部程序的原文写进公开日志。
function query(args) {
  if (!env.GH_TOKEN?.trim()) throw Error();
  return execFileSync('gh',args,{encoding:'utf8',stdio:'pipe',env:{...env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}});
}
const api = (path,...args) => JSON.parse(query(['api',base+path,...args]));
function pages(path,key) {
  const list = api(path+'?per_page=100','--paginate','--slurp');
  if (!Array.isArray(list) || !list.length || !list.every(page => Array.isArray(page[key]))) throw Error();
  const items = list.flatMap(page => page[key]);
  if (!list.every(page => page.total_count === items.length) || new Set(items.map(item=>item.id)).size !== items.length) throw Error();
  for (const item of items) {
    if (!id(item.id) || typeof item.name !== 'string' || !item.name) throw Error();
    if (key === 'jobs') {
      if (!id(item.run_id) || !id(item.run_attempt) || typeof item.conclusion !== 'string') throw Error();
    } else if (typeof item.expired !== 'boolean' || !Number.isSafeInteger(item.size_in_bytes) || item.size_in_bytes < 0) {
      throw Error();
    }
  }
  return items;
}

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
  const source = query(['api','repos/'+env.GITHUB_REPOSITORY+'/contents/'+path+'?ref='+sha,
    '-H','Accept: application/vnd.github.raw+json']);
  return current === tag(source);
}

function target(plan) {
  if (!valid(plan)) {
    if (id(plan.expiresAt) && Date.now()/1000 >= plan.expiresAt) return;
    throw Error();
  }
  const path = 'runs/'+plan.run;
  const origin = api(path);
  if (origin.id !== Number(plan.run) || !id(origin.run_attempt) || !origin.status) throw Error();
  if (!id(origin.repository?.id) || !id(origin.head_repository?.id) ||
      ![origin.path,origin.head_branch,origin.head_sha,origin.event,origin.status].every(value => typeof value === 'string' && value) ||
      (origin.status === 'completed' && typeof origin.conclusion !== 'string')) throw Error();
  if (origin.run_attempt !== Number(plan.attempt) ||
      String(origin.repository.id) !== env.GITHUB_REPOSITORY_ID || origin.repository.id !== origin.head_repository.id ||
      origin.path !== '.github/workflows/build-nix-cache.yml' || origin.head_branch !== 'main' ||
      !/^[0-9a-f]{40}$/.test(origin.head_sha) || !['schedule','repository_dispatch','workflow_dispatch'].includes(origin.event) ||
      origin.status !== 'completed' || origin.conclusion !== 'failure') return;
  if (!sameRelease(origin.head_sha)) return;
  const jobs = pages(path+'/attempts/'+plan.attempt+'/jobs','jobs')
    .filter(job => verificationJob(job) && job.run_id === origin.id && job.run_attempt === origin.run_attempt);
  const [job] = jobs;
  // 专用修复附件只在原验收发现可修复故障时生成，Rust 还会核对密文及原快照。
  if (jobs.length > 1) throw Error();
  if (!job || job.conclusion !== 'failure') return;
  const artifacts = pages(path+'/artifacts','artifacts');
  const names = ['nixcache-repair-attempt-'+plan.attempt, 'nixcache-snapshot-attempt-'+plan.round];
  for (const name of names) {
    const matches = artifacts.filter(item => item.name === name);
    const [item] = matches;
    if (matches.length > 1) throw Error();
    if (!item || item.expired || item.size_in_bytes === 0) return;
    const source = item.workflow_run;
    if (!id(source?.id) || !id(source.repository_id) || !id(source.head_repository_id) ||
        typeof source.head_sha !== 'string' || typeof source.head_branch !== 'string') throw Error();
    if (source.id !== origin.id || source.head_sha !== origin.head_sha ||
        source.repository_id !== origin.repository.id || source.head_branch !== 'main' ||
        source.head_repository_id !== origin.head_repository.id) return;
  }
  return job.id;
}

const mode = process.argv[2];
try {
  if (mode === 'repair') {
    if (sameRelease(env.SOURCE_REVISION)) appendFileSync(env.GITHUB_OUTPUT,'compatible=true\n');
    else summary('原验收使用其他版本的工具，跳过该次修复，请重新构建。');
  } else {
    if (!['select','preflight'].includes(mode)) throw Error();
    const planning = mode === 'select';
    const items = JSON.parse(planning ? readFileSync(join(env.RUNNER_TEMP,'candidates'),'utf8') : env.PLANS);
    if (!Array.isArray(items)) throw Error();
    const plans = [];
    for (const item of items) {
      const snapshot = planning ? item : item.snapshot;
      try {
        if (!planning && !id(item.job)) throw Error();
        const job = target(snapshot);
        if (!job || (!planning && job !== item.job)) {
          summary('原运行、版本或附件已不符合复验条件，跳过。');
          continue;
        }
        plans.push({snapshot,job});
      } catch {
        process.exitCode = 1;
        console.error('::error::无法核实作业、原运行或附件，未发出复验请求。请人工核对。');
      }
    }
    // 部分查询失败仍保留非零状态。已独立核实的其他作业可以继续，避免耗尽它们的一次性资格。
    if (plans.length || !process.exitCode) appendFileSync(env.GITHUB_OUTPUT,'plans='+JSON.stringify(plans)+'\n');
  }
} catch {
  process.exitCode = 1;
  console.error('::error::无法读取复验参数或查询原工作流，未发出复验请求。');
}
