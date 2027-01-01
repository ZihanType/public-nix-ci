import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { invalidArtifacts, invalidRuns } from './repair-cases.mjs';

const candidate = {expiresAt:Date.parse('2026-12-25T15:30:00Z') / 1000,run:'33',attempt:'3',round:'2',frozenAt:Date.parse('2026-12-24T15:30:00Z') / 1000};
const run = {id:33,run_attempt:3,path:'.github/workflows/build-nix-cache.yml',status:'completed',conclusion:'failure',
  head_branch:'main',head_sha:'a'.repeat(40),repository:{id:8},head_repository:{id:8},event:'schedule'};
const verify = {id:53,run_id:33,run_attempt:3,name:'verify-publication · 任意验收标题',conclusion:'failure',
  steps:[{name:'核对原快照、探针与归档 · full',conclusion:'failure'}]};
const artifact = (id,name) => ({id,name,expired:false,size_in_bytes:200,workflow_run:{
  id:33,head_sha:run.head_sha,head_branch:'main',repository_id:8,head_repository_id:8}});
const artifacts = [artifact(11,'nixcache-repair-attempt-3'),artifact(12,'nixcache-snapshot-attempt-2')];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'reverify-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = name => join(dir,name);
  const put = (name,content) => writeFileSync(file(name),content,{mode:0o700});
  put('token','mock-token');
  put('key','mock-key');
  put('clock.cjs', 'Date.now = () => Number(process.env.NOW);');
  put('gh', `#!/bin/bash
set -eu
[[ "$GH_TOKEN" == mock-token ]]
case "$*" in
  'api repos/owner/ci/contents/.github/workflows/build-nix-cache.yml?ref='${run.head_sha}' -H Accept: application/vnd.github.raw+json') echo "$VERIFY_ACTION";;
  'api repos/owner/ci/actions/runs/33') echo "$RUN";;
  'api repos/owner/ci/actions/runs/33/attempts/3/jobs?per_page=100'*) echo "$JOBS";;
  'api repos/owner/ci/actions/runs/33/artifacts?per_page=100'*) echo "$ARTIFACTS";;
  *) exit 1;;
esac`);
  const env = {
    PATH:dir + ':' + process.env.PATH, RUNNER_TEMP:dir,GITHUB_REPOSITORY:'owner/ci',GITHUB_REPOSITORY_ID:'8',
    GITHUB_RUN_ATTEMPT:'1',GITHUB_RUN_ID:'44',GITHUB_OUTPUT:file('output'),GITHUB_STEP_SUMMARY:file('summary'),
    VERIFY_ACTION:readFileSync('.github/workflows/build-nix-cache.yml','utf8').match(/^ *uses: .*actions\/verify@.*$/m)[0],
    SOURCE_REVISION:run.head_sha,
    NOW:String((candidate.frozenAt + 86399)*1000),
    RUN:JSON.stringify(run),JOBS:JSON.stringify([{total_count:3,jobs:[
      {...verify,id:51,name:'Build linux'}, {...verify,id:52,name:'核对平台回执并统一发布'},verify
    ]}]),ARTIFACTS:JSON.stringify([{total_count:2,artifacts}]),
    ORIGINAL:'encrypted',CLAIM:'{"retry":true}',CANDIDATES:JSON.stringify([candidate])
  };
  return (mode='select',changes={}) => {
    put('candidates',JSON.stringify([candidate]));
    put('output','');
    const result=spawnSync(process.execPath,['-r',file('clock.cjs'),'nix-cache/reverify.mjs',mode],{
      encoding:'utf8',env:{...env,PLANS:JSON.stringify([{snapshot:candidate,job:53}]),GH_TOKEN:'mock-token',...changes}
    });
    assert.doesNotMatch(result.stderr+result.stdout,/mock-token|private-input/);
    return {...result,output:readFileSync(file('output'),'utf8'),
      selected:result.status===0 && mode!=='repair' ? JSON.parse(readFileSync(file('output'),'utf8').slice('plans='.length)) : []};
  };
}

test('调用方只选择原运行的验收作业，查询失败与确认失效分开',t=>{
  const execute=fixture(t);
  assert.equal(execute('repair').output,'compatible=true\n');
  for (const mode of ['select','preflight']) {
    assert.deepEqual(execute(mode).selected,[{snapshot:candidate,job:53}]);
    for (const change of invalidRuns) {
      const result=execute(mode,{RUN:JSON.stringify({...run,...change})});
      assert.equal(result.status,0,result.stderr);
      assert.deepEqual(result.selected,[]);
    }
    for (const item of invalidArtifacts(artifacts[0])) {
      const result=execute(mode,{ARTIFACTS:JSON.stringify([{total_count:2,artifacts:[item,artifacts[1]]}])});
      assert.equal(result.status,0);
      assert.deepEqual(result.selected,[]);
    }
    for (const fault of [
      {RUN:JSON.stringify({...run,status:undefined})},
      {JOBS:JSON.stringify([{total_count:1,jobs:[{...verify,id:undefined}]}])},
      {ARTIFACTS:JSON.stringify([{total_count:1,artifacts:[{...artifacts[0],expired:undefined}]}])},
      {ARTIFACTS:JSON.stringify([{total_count:1,artifacts:[{...artifacts[0],workflow_run:{}}]}])},
      {RUN:'private-input'},{JOBS:'[]'},{ARTIFACTS:'[{"total_count":1,"artifacts":[]}]'}]) {
      const result=execute(mode,fault);
      assert.equal(result.status,1);
      assert.equal(result.output,'');
      assert.match(result.stderr,/未发出复验请求/);
    }
    assert.deepEqual(execute(mode,{NOW:String(candidate.expiresAt*1000)}).selected,[]);
  }
  assert.deepEqual(execute('preflight',{PLANS:JSON.stringify([{snapshot:candidate,job:55}])}).selected,[]);
  const mixed=execute('preflight',{PLANS:JSON.stringify([{snapshot:candidate,job:null},{snapshot:candidate,job:53}])});
  assert.equal(mixed.status,1);
  assert.deepEqual(JSON.parse(mixed.output.slice('plans='.length)),[{snapshot:candidate,job:53}]);
  const incremental={...verify,steps:[{name:'核对原快照、探针与归档 · incremental',conclusion:'failure'}]};
  assert.equal(execute('select',{JOBS:JSON.stringify([{total_count:1,jobs:[incremental]}])}).selected[0].job,53);
  assert.doesNotMatch(readFileSync('nix-cache/reverify.mjs','utf8'),/execFileSync\('nixcache'|POST/);
});
