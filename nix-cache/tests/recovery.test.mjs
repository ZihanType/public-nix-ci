import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { isRecoverable, retryTargets } from '../recovery.mjs';

const job = {name:'Build aarch64-darwin', run_attempt:1, id:17, conclusion:'cancelled',runner_id:0, runner_name:'',steps:[]};
const annotations = () => [
  {message:'The job was not acquired by Runner of type hosted even after multiple attempts'},
  {message:'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.'},
];
test('只恢复确认容量不足且没有执行步骤的构建任务', () => {
  assert.deepEqual(retryTargets([job,{conclusion:'skipped'},{conclusion:'success'}],1,annotations), [17]);
  assert.deepEqual(retryTargets([{...job,run_attempt:2}],2,annotations), [17]);
  assert.deepEqual(retryTargets([job],1,()=>annotations().slice(1)), []);
  for (const fields of [{steps:[{}]}, {runner_id:1}, {name:'发布'}, {run_attempt:2}, {steps:null}])
    assert.deepEqual(retryTargets([job,{...job,...fields}],1,annotations), []);
  assert.deepEqual(retryTargets([{...job,run_attempt:3}],3,annotations), []);
});
test('不恢复手动取消、过期、其他工作流或非主分支的运行', () => {
  const run = {path:'.github/workflows/build-nix-cache.yml',head_branch:'main',event:'schedule',run_attempt:1,status:'completed',conclusion:'failure'};
  assert.ok(isRecoverable(run,1));
  for (const extra of [{conclusion:'cancelled'},{path:'other'},{status:'queued'},{run_attempt:2},{head_branch:'other'},{event:'pull_request'}])
    assert.equal(isRecoverable({...run,...extra},1),false);
});

test('仅忽略因容量不足而显式保留的汇总失败，发布或验收有误仍不恢复', () => {
  const summary = {name:'核对平台回执并统一发布',run_attempt:1,conclusion:'failure',steps:[
    {name:'汇总发布结果',conclusion:'success'},
    {name:'保留托管 Runner 容量不足导致的整轮失败',conclusion:'failure'},
  ]};
  assert.deepEqual(retryTargets([job,summary],1,annotations),[17]);
  for (const failed of [
    {...summary,steps:[{name:'汇总发布结果',conclusion:'failure'}]},
    {...summary,steps:[...summary.steps,{name:'其他错误',conclusion:'failure'}]},
    {...summary,name:'verify-publication · 任意验收标题'},
  ]) assert.deepEqual(retryTargets([job,failed],1,annotations),[]);
});

test('开关在单平台失败后切换，恢复按原事件和实际预热步骤重新判定',()=>{
  const run = {path:'.github/workflows/build-nix-cache.yml',head_branch:'main',event:'schedule',
    run_attempt:2,status:'completed',conclusion:'failure'};
  const manual = {...run,event:'workflow_dispatch'};
  const validation = conclusion => [{name:'检查缓存边界并发现构建平台',conclusion:'success',
    steps:[{name:'预热时更新锁文件并列出输入变化',conclusion}]}];
  assert.equal(isRecoverable(run,2,'enabled'),true);
  assert.equal(isRecoverable(run,2,'acceptance'),false);
  assert.equal(isRecoverable(manual,2,'acceptance',validation('success')),false);
  assert.equal(isRecoverable(manual,2,'acceptance',[]),false);
  assert.equal(isRecoverable(manual,2,'acceptance',validation('skipped')),true);
  assert.equal(isRecoverable({...run,event:'repository_dispatch'},2,'acceptance'),true);
  assert.equal(isRecoverable(manual,2,'closed',validation('skipped')),false);
});

test('重跑单平台、只重跑发布和安排恢复均重新核对开关，读原快照不依赖开关',()=>{
  const workflow = name => readFileSync(new URL('../../.github/workflows/'+name+'-nix-cache.yml',import.meta.url),'utf8');
  const build = workflow('build');
  const job = name => build.split('\n  '+name+':')[1].split(/\n  [a-z-]+:/)[0];
  for (const name of ['validate-runtime','build-cache','select-publication','publish-index','plan-recovery']) {
    assert.match(job(name),/vars.NIXCACHE_GHCR_ROLLOUT .*'enabled'[\s\S]*'acceptance' && !inputs.prewarm[\s\S]*repository_dispatch[\s\S]*workflow_dispatch/,name);
  }
  assert.match(job('build-cache'), /nixcache check-scheduling --repo "\$CACHE_REPO" --github-token-stdin[\s\S]*download-inputs[\s\S]*PRIVATE_REPO_ACCESS_TOKEN/);
  assert.match(job('select-publication')+job('publish-index'), /vars.NIXCACHE_GHCR_ROLLOUT[\s\S]*node nix-cache\/publication.mjs[\s\S]*actions\/finish/);
  assert.doesNotMatch(job('verify-publication'), /NIXCACHE_GHCR_ROLLOUT|check-scheduling/);
  assert.match(workflow('recover'), /NIXCACHE_GHCR_ROLLOUT: .*vars.NIXCACHE_GHCR_ROLLOUT/);
});
