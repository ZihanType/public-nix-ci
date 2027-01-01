import test from 'node:test';
import assert from 'node:assert/strict';
import { publication as choose, readJobs } from '../publication.mjs';

const linux = 'x86_64-linux', darwin = 'aarch64-darwin';
const systems = [linux,darwin];
const complete='complete', partial='partial', empty='empty';
const step = (name,conclusion='success') => ({name,conclusion});
const capture='任意展示标题';
function job(system,marker,attempt=1) {
  const files=['nixcache-outcome-'+system+'-'+marker+'-attempt-'+attempt];
  if (marker!==empty) files.push('nixcache-receipt-'+system+'-attempt-'+attempt);
  if (marker!==complete) files.push('diagnostic-'+system+'-attempt-'+attempt);
  return {id:attempt, name:'Build '+system+' · 展示名可改', run_attempt:attempt, runner_id:attempt, status:'completed',
    started_at:'start-'+attempt,completed_at:'end-'+attempt,conclusion:marker===complete ? 'success':'failure',
    steps:[step(capture)],files};
}
function publication(systems,jobs,attempt,annotations){
  return choose(systems,jobs,attempt,annotations,new Set(jobs.flatMap(job=>job.files)));
}

test('正式、手动和预热统一按实际回执选择，两个平台都构建失败也能发布成功依赖', () => {
  for (const left of [partial,complete,empty]) {
    for (const right of [partial,complete,empty]) {
      const result = publication(systems,[job(linux,left),job(darwin,right)],1);
      const expected = systems.filter((_,i)=>[left,right][i] !== empty);
      assert.equal(result.systems,expected.join(','));
      assert.deepEqual(result.attempts,Object.fromEntries(expected.map(s=>[s,1])));
      assert.equal(result.complete,left === complete && right === complete);
    }
  }
});

test('只重跑发布或验收时沿用原编号，重跑失败平台生成新的回执组合', () => {
  const first = job(linux,complete), failed = job(darwin,partial);
  const copy = {...first,id:21,run_attempt:2};
  const result = publication(systems,[copy,failed,first],2);
  assert.deepEqual(result.attempts,{[linux]:1,[darwin]:1});
  assert.equal(result.complete,false);
  const next = publication(systems,[job(darwin,complete,2),copy,failed,first],2);
  assert.deepEqual(next.attempts,{[linux]:1,[darwin]:2});
  assert.equal(next.complete,true);
});

test('重跑没有新回执时保留原快照，单独重试发布也不能凭旧回执再发布', () => {
  const first = job(linux,complete), failed = job(darwin,partial);
  const copy = {...first,id:21,run_attempt:2};
  const jobs = [first,failed,copy,job(darwin,empty,2)];
  const result = publication(systems,jobs,2);
  assert.equal(result.systems,'');
  assert.equal(result.round,2);
  assert.deepEqual(result.attempts,{});
  assert.match(result.summary,/保留原快照/);
  assert.equal(result.complete,false);
  const retry = publication(systems,[...jobs,{...copy,id:31,run_attempt:3}],3);
  assert.equal(retry.systems,'');
  assert.equal(retry.round,2);
  const next = publication(systems,[...jobs,job(linux,partial,3)],3);
  assert.deepEqual(next.attempts,{[linux]:3});
});

test('缺少已保存的回执、其他步骤失败、任务取消、重复或未完成时不可沿用旧回执', () => {
  const previous = [job(darwin,complete),job(linux,partial)];
  const next = job(linux,partial,2);
  for (const invalid of [
    {...next,conclusion:'cancelled'}, {...next,status:'in_progress'},
    {...next,files:[...next.files,'nixcache-outcome-'+linux+'-complete-attempt-2']},
    {...next,files:next.files.filter(file=>!file.includes('receipt'))},
    {...next,conclusion:'success'},
  ]) assert.throws(()=>publication(systems,[...previous,invalid],2));
  assert.throws(()=>publication(systems,[...previous,next,next],2));
  assert.throws(()=>publication(systems,[next],2));
});

test('兼容 GitHub 将继续执行的构建步骤记录为成功，仍须确认失败诊断和最终失败', () => {
  const failed = job(linux,partial);
  failed.steps[0].conclusion = 'success';
  const result = publication([linux],[failed],1);
  assert.equal(result.complete,false);
  assert.equal(result.systems,linux);
});

test('仅在确认托管 Runner 未分配时允许暂缺，取消或调度原因不明时拒绝发布', () => {
  const missing = {...job(darwin,empty),runner_id:0,runner_name:'',steps:[],conclusion:'cancelled'};
  const jobs = [job(linux,complete),missing];
  const annotations = [
    {message:'The job was not acquired by Runner of type hosted even after multiple attempts'},
    {message:'Due to capacity constraints, jobs targeting macos-26 runners may experience longer queue times.'},
  ];
  const result = publication(systems,jobs,1,()=>annotations);
  assert.equal(result.systems,linux);
  assert.equal(result.complete,false);
  assert.throws(()=>publication(systems,jobs,1,()=>annotations.slice(1)));
  assert.throws(()=>publication(systems,jobs,1,()=>[]));
});

test('短时查询错误和未完成记录可稍后再查，始终缺少作业时停止', async () => {
  const first = job(linux,complete), second = job(darwin,partial);
  const pauses = [];
  let calls = 0;
  const jobs = await readJobs(systems,1,()=>{
    if (++calls === 1) throw Error('临时不可用');
    if (calls === 2) return [{jobs:[first]}];
    if (calls === 3) return [{jobs:[first,{...second,status:'in_progress'}]}];
    return [{jobs:[first]},{jobs:[second]}];
  },ms=>pauses.push(ms));
  assert.deepEqual(jobs,[first,second]);
  assert.equal(pauses.length,3);
  await assert.rejects(readJobs(systems,1,()=>[{jobs:[first]}],()=>{}),/未能取得完整/);
});

test('重跑构建成功但上传失败，两平台旧回执均不能发起新发布', () => {
  const rerun = job(linux,complete,2);
  rerun.conclusion = 'failure';
  rerun.files=[];
  rerun.steps = [rerun.steps[0],step(capture,'failure')];
  const result = publication(systems,[job(linux,complete),job(darwin,complete),rerun],2);
  assert.deepEqual(result.attempts,{});
  assert.equal(result.complete,false);
  assert.equal(result.round,2);
  assert.match(result.summary,/x86_64-linux .*未完成.*失败.*无回执/);
});

test('重跑记录暂缺时不能沿用旧平台回执，未就绪超时也要拒绝', async () => {
  const first = job(linux,complete), other = job(darwin,complete);
  const partial = [first,other,{...other,run_attempt:2}];
  const rerun = {...job(linux,complete,2),files:[],conclusion:'failure',steps:[first.steps[0],step(capture,'failure')]};
  let ready = false;
  const jobs = await readJobs(systems,2,()=>[{jobs: ready ? [...partial,rerun] : partial}],()=>{ ready = true; });
  assert.deepEqual(publication(systems,jobs,2).attempts,{});
  await assert.rejects(readJobs(systems,2,()=>[{jobs:partial}],()=>{}),/未能取得完整/);
});

test('已分配的重跑作业在回执标记前中断，不倒取上轮附件', () => {
  const previous = job(linux,complete), other = job(darwin,complete);
  for (const conclusion of ['failure','timed_out','cancelled']) {
    for (const steps of [[],[previous.steps[0]],[previous.steps[0],step(capture)]]) {
      const interrupted = {...job(linux,complete,2),files:[],conclusion,steps};
      const selected = publication(systems,[previous,other,{...other,run_attempt:2},interrupted],2);
      assert.deepEqual(selected.attempts,{});
      assert.equal(selected.complete,false);
      assert.equal(selected.round,2);
    }
  }
});

test('汇总只将已证实的纯 Runner 容量缺口交给调度恢复，整轮仍不完整', () => {
  const missing = system => ({...job(system,empty),runner_id:0,runner_name:'',steps:[],conclusion:'failure'});
  const annotations = () => [
    {message:'The job was not acquired by Runner of type hosted even after multiple attempts'},
    {message:'Due to capacity constraints, jobs targeting hosted runners may experience longer queue times.'},
  ];
  for (const [left,capacityOnly] of [[missing(linux),true],[job(linux,complete),true],[job(linux,partial),false],
      [{...job(linux,partial),steps:[]},false]]) {
    const result = publication(systems,[left,missing(darwin)],1,annotations);
    assert.equal(result.capacityOnly,capacityOnly);
    assert.equal(result.complete,false);
  }
});

test('回执筛选只报告上传与构建状态，不会在生产提交前宣称发布成功', () => {
  const result = publication(systems,[job(linux,complete), job(darwin,partial)],1);
  assert.match(result.summary,/x86_64-linux .*成功.*待发布/);
  assert.match(result.summary,/aarch64-darwin .*失败.*待部分发布/);
  assert.doesNotMatch(result.summary,/已发布/);
});

test('平台日志上传故障已告警时仍发布成功回执，其他失败继续拒绝',()=>{
  const built=job(linux,complete);
  built.steps.push(step('保存成功的平台构建日志','failure'),step('提示平台构建日志上传失败'));
  assert.equal(publication([linux],[built],1).complete,true);
  assert.throws(()=>publication([linux],[{...built,conclusion:'failure'}],1));
  built.files=[];
  assert.throws(()=>publication([linux],[built],1));
});

test('拒绝未知平台、重复来源尝试和无效的 Runner 编号', () => {
  const first = job(linux, complete);
  const copy = {...first, id:21, run_attempt:2};
  assert.throws(() => publication([linux,linux], [first], 1));
  assert.throws(() => publication(['unknown-linux'], [job('unknown-linux',complete)], 1), /平台/);
  assert.throws(() => publication([linux], [first,first,copy], 2));
  for (const value of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => publication([linux], [first], value));
    assert.throws(() => publication([linux], [{...first, runner_id:value}], 1));
  }
});

test('附带诊断上传失败且已告警，完整或部分回执仍可发布，原失败保持不变', () => {
  for (const marker of [complete,partial]) {
    const built = job(linux,marker);
    built.steps.push(step('保存加密诊断','failure'));
    built.steps.push(step('提示诊断交付失败'));
    const result = publication([linux],[built],1);
    assert.equal(result.complete,marker === complete);
    assert.match(result.summary,marker === complete ? /待发布/ : /待部分发布/);
    built.files=built.files.filter(file=>!file.includes('receipt'));
    assert.throws(()=>publication([linux],[built],1));
  }
});

test('必需诊断上传失败只排除当前平台，其他已核实的平台仍进入发布',()=>{
  const failed = job(linux,partial);
  failed.files=failed.files.filter(file=>!file.startsWith('diagnostic-'));
  const result=publication(systems,[failed,job(darwin,complete)],1);
  assert.equal(result.complete,false);
  assert.deepEqual(result.attempts,{[darwin]:1});
});
