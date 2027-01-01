import assert from 'node:assert/strict';
import test from 'node:test';
import { timing, render, completedTiming } from '../timing.mjs';

const epoch = Date.UTC(2026,11,1);
const iso = seconds => new Date(epoch + seconds*1000).toISOString();
const job = (name,created,start,end,run_attempt=1) => ({name,runner_id:1,created_at:iso(created),started_at:iso(start),
  completed_at:end===null ? null : iso(end),status:end===null ? 'in_progress' : 'completed',run_attempt,conclusion:end===null ? null : 'success'});

test('并行平台按首尾取整轮和报告用时，排队单列，旧尝试复制作业不重复计时',()=>{
  const linux = job('Build x86_64-linux',10,15,55);
  const jobs = [job('检查缓存边界并发现构建平台',0,3,10),linux,
    job('Build aarch64-darwin',10,25,60),job('private-secret',60,63,70),
    job('本次构建实际上传量',70,75,80),
    {...linux,run_attempt:2},job('Build aarch64-darwin',100,102,126,2),
    job('本次构建实际上传量',126,130,null,2)];
  const [first,next] = timing(jobs,epoch+136000);
  assert.equal(first.elapsedMs,77000);
  assert.equal(first.parallelMs,45000);
  assert.equal(first.latest,'aarch64-darwin');
  assert.equal(first.platforms['aarch64-darwin'].queueMs,15000);
  assert.equal(first.reportMs,5000);
  assert.equal(next.parallelMs,24000);
  assert.equal(next.reportMs,6000);
  assert.equal(next.elapsedMs,34000);
  assert.equal(next.platforms['x86_64-linux'],undefined);
  assert.doesNotMatch(render([first,next]),/private-secret/);
});

test('时间不全、Runner 未执行和未知名称不得冒充零耗时或进入摘要',()=>{
  const [attempt] = timing([{name:'Build aarch64-darwin',run_attempt:1,conclusion:'cancelled'},
    job('Build private-name',0,1,2)],epoch+5000);
  assert.equal(attempt.parallelMs,null);
  assert.match(render([attempt]),/未知/);
  assert.doesNotMatch(render([attempt]),/private-name/);
});

test('未分配 Runner 即使有起止时间，也只保留整轮等待和失败结论', () => {
  const run = {id:17,created_at:iso(0),run_attempt:1,status:'completed',conclusion:'failure'};
  const jobs = [
    job('Build x86_64-linux',1,4,60),
    {...job('Build aarch64-darwin',1,10,90),runner_id:0,runner_name:null,steps:[],conclusion:'failure'},
    job('本次构建实际上传量',90,92,96),
  ].map((j,id)=>({...j,run_id:run.id,id:id+1}));
  const final = completedTiming(run,[{jobs,total_count:3}]);
  assert.equal(final.totalMs,96000);
  assert.equal(final.attempts[0].overlapMs,null);
  for (const attempt of [timing(jobs,epoch+96000)[0],final.attempts[0]]) {
    assert.equal(attempt.parallelMs,56000);
    assert.equal(attempt.latest,'x86_64-linux');
    assert.equal(attempt.afterBuildMs,36000);
    assert.deepEqual(attempt.platforms['aarch64-darwin'],{queueMs:null,elapsedMs:null,result:'failure'});
  }
  delete jobs[1].runner_id;
  assert.equal(completedTiming(run,[{jobs,total_count:3}]).attempts[0].overlapMs,null);
});

test('报告采样保留本次统一发布用时与时点，不把验收作业时间当成已知阶段耗时',()=>{
  const jobs = [job('本次构建实际上传量',0,1,2),job('本次构建实际上传量',3,4,5,2)];
  const [past,current] = timing(jobs,epoch+5000,{attempt:2,freeze:'{"attempt":2,"ms":12984}',verify:'{"attempt":2,"ms":58250}'});
  assert.equal(current.roundMs,12984);
  assert.equal(current.verifyMs,undefined);
  assert.equal(current.sampledAtMs,epoch+5000);
  assert.equal(past.roundMs,undefined);
  const [,bad] = timing(jobs,epoch+5000,{attempt:2,freeze:'{"attempt":1,"ms":12984}',verify:'{"attempt":2,"ms":"private-value"}'});
  assert.equal(bad.roundMs,null);
  assert.equal(bad.verifyMs,undefined);
  assert.doesNotMatch(JSON.stringify(bad),/private-value/);
});

test('终态按公共工作流创建到最后完成的作业计时，覆盖报告失败及同一运行的独立重试', async () => {
  const { completedTiming } = await import('../timing.mjs');
  const run = {id:17,created_at:iso(0),run_attempt:2,status:'completed',conclusion:'failure'};
  const jobs = [
    job('Build x86_64-linux',10,15,55),job('Build aarch64-darwin',10,25,60),
    job('核对平台回执并统一发布',60,70,80),
    job('verify-publication · 任意验收标题',80,90,120),
    {...job('本次构建实际上传量',80,82,130),conclusion:'failure'},
    job('verify-publication · 任意验收标题',160,165,185,2),
    job('Build x86_64-linux',10,15,55,2),
  ].map((j,id)=>({...j,run_id:run.id,id:id+1}));
  const pages = [{jobs:jobs.slice(0,3),total_count:7},{jobs:jobs.slice(3),total_count:7}];
  const final = completedTiming(run,pages);
  assert.equal(final.totalMs,185000);
  assert.equal(final.firstQueueMs,15000);
  assert.equal(final.attempts[0].overlapMs,30000);
  assert.equal(final.attempts[0].verifyMs,30000);
  assert.equal(final.attempts[0].reportMs,48000);
  assert.equal(final.attempts[0].reportResult,'failure');
  assert.equal(final.attempts[0].elapsedMs,130000);
  assert.equal(final.attempts[1].elapsedMs,25000);
  assert.deepEqual(final.attempts[1].platforms,{});
  assert.equal(final.attempts[1].reportMs,null);
  assert.throws(()=>completedTiming(run,pages.slice(0,1)));
  for (const bad of [{run_id:18},{completed_at:null},{status:'in_progress'},{id:1}]) {
    const broken = structuredClone(pages);
    Object.assign(broken[1].jobs[0],bad);
    assert.throws(()=>completedTiming(run,broken));
  }
  assert.throws(()=>completedTiming({...run,status:'in_progress'},pages));
});

test('统计作业启动前已开始下一次重试时，按当前完成事件的尝试号截止', async () => {
  const { completedTiming } = await import('../timing.mjs');
  const run = {id:17,created_at:iso(0),run_attempt:1,status:'completed',conclusion:'failure'};
  const jobs = [
    {...job('本次构建实际上传量',1,3,8),conclusion:'failure'},
    job('verify-publication · 任意验收标题',9,10,null,2),
  ].map((j,id)=>({...j,run_id:run.id,id:id+1}));
  const final = completedTiming(run,[{jobs,total_count:2}]);
  assert.equal(final.totalMs,8000);
  assert.equal(final.attempts.length,1);
  assert.equal(final.attempts[0].reportResult,'failure');
  assert.throws(()=>completedTiming(run,[{jobs,total_count:3}]));
});
