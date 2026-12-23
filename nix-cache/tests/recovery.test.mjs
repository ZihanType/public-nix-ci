import assert from 'node:assert/strict';
import test from 'node:test';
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
