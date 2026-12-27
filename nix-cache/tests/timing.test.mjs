import assert from 'node:assert/strict';
import test from 'node:test';
import { timing, render } from '../timing.mjs';

const epoch = Date.UTC(2026,11,1);
const iso = seconds => new Date(epoch + seconds*1000).toISOString();
const job = (name,created,start,end,run_attempt=1) => ({name,created_at:iso(created),started_at:iso(start),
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

test('按本次尝试保留续期冻结和验收耗时，拒绝其他尝试及非数值材料',()=>{
  const jobs = [job('本次构建实际上传量',0,1,2),job('本次构建实际上传量',3,4,5,2)];
  const [past,current] = timing(jobs,epoch+5000,{attempt:2,freeze:'{"attempt":2,"ms":12984}',verify:'{"attempt":2,"ms":58250}'});
  assert.equal(current.roundMs,12984);
  assert.equal(current.verifyMs,58250);
  assert.equal(past.roundMs,undefined);
  const [,bad] = timing(jobs,epoch+5000,{attempt:2,freeze:'{"attempt":1,"ms":12984}',verify:'{"attempt":2,"ms":"private-value"}'});
  assert.equal(bad.roundMs,null);
  assert.equal(bad.verifyMs,null);
  assert.doesNotMatch(JSON.stringify(bad),/private-value/);
});
