import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { evidence, selectVerification } from '../verification.mjs';

const now = Date.parse('2026-12-24T16:40:00Z'); // 北京时间 25 日 00:40
const day = 86400000;
const job = (ago, overrides = {}) => ({
  name:'verify-publication · 任意验收标题', conclusion:'success',
  verifiedFull:true,run_attempt:1,
  started_at:new Date(now - ago - 300000).toISOString(),
  completed_at:new Date(now - ago).toISOString(), ...overrides
});
const run = (jobs, event='schedule') => ({
  jobs, event, head_branch:'main', path:'.github/workflows/build-nix-cache.yml',
  repository:{id:1}, head_repository:{id:1}, created_at:new Date(now-day).toISOString()
});
const choose = (history, options={}) => selectVerification({
  now, created:now-7*day, event:'schedule', requested:'auto', history, ...options
});

test('切换前的成功、增量任务和旧包记录都不能解除首次完整验收', () => {
  assert.equal(choose([]),'rollout');
  assert.equal(choose([run([job(10,{verifiedFull:false,steps:[{name:'全平台完整验收通过',conclusion:'success'}]}),
    job(0,{name:'按原始快照验收缓存 · full'}),job(0,{verifiedFull:false,steps:[{name:'核对原快照、探针与归档 · incremental',conclusion:'success'}]})])]),'rollout');
  assert.equal(choose([run([job(0,{conclusion:'failure'}),job(day)])],{created:now-day/2}),'rollout');
  assert.equal(choose([run([job(0)],'workflow_dispatch')],{event:'repository_dispatch'}),'regular');
  assert.equal(choose([run([job(day)])],{requested:'full',event:'workflow_dispatch'}),'manual');
});

test('只计算 main 指定工作流的定时完整验收，按成功完成时刻跨日，覆盖重跑', () => {
  const previous = run([job(day)]);
  const failed = run([job(60000,{conclusion:'failure'})]);
  assert.equal(choose([failed,previous]),'daily');
  assert.equal(choose([previous,run([job(0)],'workflow_dispatch')]),'daily');
  assert.equal(choose([previous,{...run([job(0)]),head_branch:'dev'}]),'daily');
  assert.equal(choose([previous,{...run([job(0)]),path:'other'}]),'daily');
  assert.equal(choose([previous,run([job(40*60000+1)])]),'daily');
  assert.equal(choose([previous,failed,run([job(40*60000)])]),'covered');
  assert.equal(choose([run([job(2*day)])]),'catchup');
  assert.equal(choose([run([job(day)])],{event:'workflow_dispatch'}),'regular');
});

test('查询失败保守地选择完整，不能覆盖强制手动选择', () => {
  assert.equal(choose(null),'history');
  assert.equal(choose(null,{event:'repository_dispatch',requested:'full'}),'manual');
  assert.equal(choose([],{created:NaN}),'history');
  assert.equal(choose(null,{event:'workflow_dispatch',requested:'full'}),'manual');
});

test('同一原快照复验只按全平台成功完成的北京时间和原运行来源计入历史', () => {
  const full = {name:'全平台完整验收通过 · GHCR',conclusion:'success'};
  const failed = job(day,{name:'verify-publication · 任意验收标题',run_attempt:1,conclusion:'failure'});
  const retried = job(40*60000,{name:failed.name,run_attempt:2,
    steps:[full,{name:'记录原快照只读复验结果',conclusion:'success'}]});
  const origin = run([failed,retried]);
  assert.equal(choose([origin]),'covered');
  for (const event of ['workflow_dispatch','repository_dispatch']) {
    assert.equal(choose([{...origin,event}]),'catchup');
    assert.equal(choose([{...origin,event}],{event:'repository_dispatch'}),'regular');
  }
  for (const replacement of [
    {jobs:[failed,{...retried,verifiedFull:false,steps:[{...full,conclusion:'skipped'}]}]},
    {jobs:[failed,{...retried,conclusion:'failure'}]}, {head_repository:{id:2}},
    {path:'.github/workflows/isolated-nix-cache.yml'}
  ]) assert.equal(choose([{...origin,...replacement}]),'rollout');
  // 原包在两次尝试之间被重建，重跑旧快照不能证明新包已经通过验收。
  assert.equal(choose([origin],{created:now-day/2}),'rollout');
  assert.equal(failed.conclusion,'failure');
});

test('完整验收只认交付的结果和作业结论，改步骤标题不改变范围',()=>{
  assert.equal(choose([run([job(0,{steps:[{name:'任意展示名'}]})])]),'covered');
  for (const invalid of [{verifiedFull:false},{conclusion:'failure'},{conclusion:'skipped'}]) {
    assert.equal(choose([run([job(0,invalid)])]),'rollout');
    assert.equal(choose([run([job(day),job(0,invalid)])]),'daily');
  }
});

const marker={artifacts:[{name:'nixcache-verified-full-attempt-1',expired:false,size_in_bytes:6}]};
test('只读包创建时间、已提交账本和不同尝试的任务，跳过本次运行，命中即停止', async () => {
  const env = {repo:'owner/cache',GITHUB_REPOSITORY:'owner/public',GITHUB_RUN_ID:'5',GITHUB_EVENT_NAME:'schedule'};
  const requests = [];
  const fixture = path => {
    requests.push(path);
    if (path.includes('/artifacts?')) return marker;
    if (path.startsWith('users/')) return {name:'cache/nix-cache',visibility:'private',created_at:new Date(now-day).toISOString()};
    if (path.includes('workflows/')) return {workflow_runs:[5,4,3].map(id=>({
      ...run([]),id,status:'completed',updated_at:new Date(now).toISOString()
    }))};
    assert.match(path,/runs\/4\/jobs\?filter=all/);
    return path.endsWith('page=1') ? {jobs:Array(100).fill(job(0,{conclusion:'failure'}))} : {jobs:[job(0)]};
  };
  const result = await evidence(env,now,fixture,async()=>null);
  assert.equal(choose(result.history, {created:result.created}),'covered');
  assert.equal(requests.length,5);
  assert.equal(requests[0],'users/owner/packages/container/cache%2Fnix-cache');
  await assert.rejects(evidence(env,now,()=>({name:'other',visibility:'private'}),async()=>null));
});

test('历史读取按最近更新时间分批，失败重跑记录优先于较早创建的运行', async () => {
  const env = {repo:'owner/cache',GITHUB_REPOSITORY:'owner/public',GITHUB_RUN_ID:'9',GITHUB_EVENT_NAME:'schedule'};
  const jobs = [];
  const result = await evidence(env,now,async path=>{
    if (path.includes('/artifacts?')) return marker;
    if (path.startsWith('users/')) return {name:'cache/nix-cache',visibility:'private',created_at:new Date(now-7*day).toISOString()};
    if (path.includes('workflows/')) return {workflow_runs:[1,2,3,4,5,6].map(id=>({
      ...run([]),id,status:'completed',updated_at:new Date(now-(6-id)*1000).toISOString()
    }))};
    const id = Number(path.split('/runs/')[1].split('/')[0]);
    jobs.push(id);
    return {jobs:[id === 4 ? job(3000) : job(1000,{conclusion:'failure'})]};
  },async()=>null);
  assert.deepEqual(jobs,[6,5,4,3,2]);
  assert.equal(choose(result.history,{created:result.created}),'covered');
});

test('以生产账本为准，已开放调度但工作流中断或较早创建的重建重跑后均需完整验收', async () => {
  const env = {repo:'owner/cache', GITHUB_REPOSITORY:'owner/public', GITHUB_RUN_ID:'10', GITHUB_EVENT_NAME:'schedule'};
  const fixture = path => {
    if (path.includes('/artifacts?')) return marker;
    if (path.startsWith('users/')) return {name:'cache/nix-cache',visibility:'private',created_at:new Date(now-7*day).toISOString()};
    if (path.includes('rebuild-nix-cache.yml')) throw Error('验收判据不依赖成功重建工作流的创建顺序');
    if (path.includes('workflows/')) return {workflow_runs:[{...run([]), id:8, status:'completed',updated_at:new Date(now).toISOString()}]};
    return {jobs:[job(0)]}; // 重跑原快照的验收作业晚于新一次重建。
  };
  for (const [rebuilt,choice] of [[now-2*day,'covered'],[now-3600000,'rollout'],[now+1,'history']]) {
    const record = await evidence(env,now,fixture,async()=>new Date(rebuilt).toISOString());
    assert.equal(choose(record.history,{created:record.created}),choice);
    if (choice==='rollout') assert.equal(choose(record.history,{event:'workflow_dispatch',created:record.created}),'rollout');
  }
  await assert.rejects(evidence(env,now,fixture,async()=>{throw Error('调度标记回读失败');}));
});

test('选择验收级别时仅按指定目标和输入令牌查询生产账本与运行历史',t=>{
  const dir = mkdtempSync(join(tmpdir(),'verify-token-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const executable = (name,body) => writeFileSync(join(dir,name),'#!/bin/bash\nset -eu\n'+body,{mode:0o700});
  executable('gh',`
    [[ "$GH_HOST" == github.com && "$GH_TOKEN" == fixture-token && -z "\${GITHUB_TOKEN-}" ]] || exit 17
    case "$*" in
      'api users/owner/packages/container/cache%2Fnix-cache') echo '{"name":"cache/nix-cache","visibility":"private","created_at":"2020-01-01T00:00:00Z"}' ;;
      'api repos/owner/ci/actions/workflows/build-nix-cache.yml/runs?branch=main&per_page=100') echo '{"workflow_runs":[]}' ;;
      *) exit 1 ;;
    esac
  `);
  writeFileSync(join(dir,'rebuilt.json'),'null');
  assert.doesNotMatch(readFileSync('nix-cache/verification.mjs','utf8'),/execFileSync\('nixcache'/);
  const env = {PATH:dir+':'+process.env.PATH, GITHUB_REPOSITORY:'owner/ci', GITHUB_RUN_ID:'5',
    GITHUB_OUTPUT:join(dir,'output'), GITHUB_STEP_SUMMARY:join(dir,'summary'), GITHUB_EVENT_NAME:'schedule', GH_TOKEN:'other',GITHUB_TOKEN:'other',
    NIXCACHE_REPO:'other/package', GH_HOST:'other.invalid'};
  const check = input => spawnSync(process.execPath,['nix-cache/verification.mjs','owner/cache','auto',join(dir,'rebuilt.json')],
    {input,env,encoding:'utf8'});
  assert.notEqual(check('').status,0);
  const result = check('fixture-token\n');
  assert.equal(result.status,0,result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr,/fixture-token|other/);
  assert.equal(readFileSync(env.GITHUB_OUTPUT,'utf8'),'level=full\n');
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY,'utf8'),/full.*首次启用/);
  const failed = check('broken-token\n');
  assert.equal(failed.status,0,failed.stderr);
  assert.match(failed.stdout,/warning.*历史查询退出码 17/);
  const summary=readFileSync(env.GITHUB_STEP_SUMMARY,'utf8');
  assert.match(summary,/full.*历史查询退出码/);
  assert.doesNotMatch(failed.stdout+failed.stderr+summary,/broken-token|fixture-token/);
});
