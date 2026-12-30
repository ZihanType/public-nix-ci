import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { invalidArtifacts, invalidRuns } from './repair-cases.mjs';

const candidate = {run:'33',attempt:'3',round:'2',frozenAt:Date.parse('2026-12-24T15:30:00Z') / 1000};
const run = {id:33,run_attempt:3,path:'.github/workflows/build-nix-cache.yml',status:'completed',conclusion:'failure',
  head_branch:'main',head_sha:'a'.repeat(40),repository:{id:8},head_repository:{id:8},event:'schedule'};
const verify = {id:53,run_id:33,run_attempt:3,name:'按原始快照验收缓存',conclusion:'failure',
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
  'run download 33 --repo owner/ci --name nixcache-repair-attempt-3') echo encrypted > snapshot.enc; echo evidence > verify-diagnostic.enc;;
  'run download 33 --repo owner/ci --name nixcache-snapshot-attempt-'[23]) echo "$ORIGINAL" > snapshot.enc;;
  *POST*) echo "$*" >> "$RUNNER_TEMP/requests"; test -z "\${LOST:-}";;
  *) exit 1;;
esac`);
  put('nixcache', `#!/bin/bash
set -eu
if [[ "$1 $2" == "artifact seal" ]]; then
  [[ "$3" == diagnostic && "$*" != *--github-token* && "$*" == *"--artifact-key-file $RUNNER_TEMP/key" ]]
  if [[ -n "\${SEAL_FAILURE:-}" ]]; then echo partial > "$5"; echo private-input >&2; exit 9; fi
  cp "$4" "$5"
  exit
fi
[[ "$*" == *'--repo owner/cache --public-key fixture-public --run-repository owner/ci --run-id 44 --run-attempt 1'* ]]
[[ "$*" == *"--github-token-file $RUNNER_TEMP/token"* && "$*" != *mock-token* && -z "\${GH_TOKEN-}" ]]
[[ "\${@: -2:1}" == --diagnostic-output ]]
if [[ -n "\${TRACE:-}" ]]; then echo "private-input $2" > "\${@: -1}"; fi
if [[ "$*" == 'snapshot retries '* ]]; then echo "$CANDIDATES"; exit; fi
[[ "$*" == 'snapshot repair --input snapshot.enc --diagnostics verify-diagnostic.enc --source-run 33 --source-attempt 3 '* ||
   "$*" == 'snapshot repair --claim-retry --input snapshot.enc --diagnostics verify-diagnostic.enc --source-run 33 --source-attempt 3 '* ]]
[[ "$*" == *"--artifact-key-file $RUNNER_TEMP/key"* && "$*" != *mock-key* ]]
[[ "$(cat snapshot.enc)" == encrypted && "$(cat verify-diagnostic.enc)" == evidence ]]
echo "$CLAIM"
exit "\${EXIT:-0}"`);
  const env = {
    PATH:dir + ':' + process.env.PATH, RUNNER_TEMP:dir,GITHUB_REPOSITORY:'owner/ci',GITHUB_REPOSITORY_ID:'8',
    GITHUB_RUN_ATTEMPT:'1',GITHUB_RUN_ID:'44',GITHUB_OUTPUT:file('output'),GITHUB_STEP_SUMMARY:file('summary'),
    VERIFY_ACTION:readFileSync('.github/workflows/build-nix-cache.yml','utf8').match(/^ *uses: .*actions\/verify@.*$/m)[0],
    SOURCE_REVISION:run.head_sha,
    NOW:String((candidate.frozenAt + 86399)*1000),
    RUN:JSON.stringify(run),JOBS:JSON.stringify([{jobs:[
      {...verify,id:51,name:'Build linux'}, {...verify,id:52,name:'核对平台回执并统一发布'},verify
    ]}]),ARTIFACTS:JSON.stringify([{artifacts}]),
    ORIGINAL:'encrypted',CLAIM:'{"retry":true}',CANDIDATES:JSON.stringify([candidate])
  };
  return (changes = {}, dispatch = {}) => {
    for (const name of ['summary','requests','output']) put(name,'');
    const invoke = (mode, extra) => {
      const args = mode === 'claim' ? ['owner/cache','fixture-public',dir] : [];
      const result = spawnSync(process.execPath,['-r',file('clock.cjs'),'nix-cache/reverify.mjs',mode,...args],
        {encoding:'utf8',env:{...env,...extra}});
      assert.equal(result.status,mode === 'dispatch' && extra.LOST ? 1 : 0,result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr,/encrypted|evidence|private-input/);
    };
    const traces = () => existsSync(file('repair-diagnostics')) ?
      readdirSync(file('repair-diagnostics')).map(name => readFileSync(file('repair-diagnostics/'+name),'utf8').trim()).sort() : [];
    if (changes.DIRECT) {
      mkdirSync(file('repair'));
      put('repair/snapshot.enc','encrypted');
      put('repair/verify-diagnostic.enc','evidence');
      const result = spawnSync(process.execPath,['nix-cache/reverify.mjs','repair','owner/cache','fixture-public',dir],
        {encoding:'utf8',env:{...env,...changes,SOURCE_RUN:'33',SOURCE_ATTEMPT:'3'}});
      assert.doesNotMatch(result.stderr+result.stdout,/private-input|mock-key|mock-token/);
      assert.equal(readFileSync(file('repair/verify-diagnostic.enc'),'utf8'),'evidence');
      assert.ok(!readdirSync(dir).some(name => name.startsWith('repair-trace-')));
      return {...result,traces:traces()};
    }
    invoke('claim',changes);
    const plans = readFileSync(file('output'),'utf8').match(/^plans=(.+)$/m)?.[1];
    if (plans && plans !== '[]') invoke('dispatch',{...changes,PLANS:plans,GH_TOKEN:'mock-token',...dispatch});
    return {traces:traces(),requests:readFileSync(file('requests'),'utf8'),summary:readFileSync(file('summary'),'utf8')};
  };
}

test('跨日修复只重跑原运行指定尝试的验收作业，原构建和发布故障仍保留', t => {
  const execute = fixture(t);
  assert.equal(execute().requests,'api repos/owner/ci/actions/jobs/53/rerun -X POST\n');
  const incremental = {...verify,steps:[{name:'核对原快照、探针与归档 · incremental',conclusion:'failure'}]};
  assert.match(execute({JOBS:JSON.stringify([{jobs:[incremental]}])}).requests, /jobs\/53\/rerun/);
  for (const change of invalidRuns) {
    assert.equal(execute({RUN:JSON.stringify({...run,...change})}).requests,'');
  }
  for (const item of invalidArtifacts(artifacts[0])) {
    const response = JSON.stringify([{artifacts:[item,artifacts[1]]}]);
    assert.equal(execute({ARTIFACTS:response}).requests,'');
    assert.equal(execute({}, {ARTIFACTS:response}).requests,'');
  }
  for (const [claim,dispatch] of [
    [{CLAIM:'{"retry":false}'}], [{ORIGINAL:'different'}],
    [{ARTIFACTS:JSON.stringify([{artifacts:artifacts.slice(0,1)}])}],
    [{RUN:JSON.stringify({...run,head_repository:{id:2}})}],
    [{}, {JOBS:JSON.stringify([{jobs:[{...verify,run_attempt:2}]}])}],
    [{}, {RUN:JSON.stringify({...run,run_attempt:4})}],
    [{}, {NOW:String((candidate.frozenAt + 86400)*1000)}],
  ]) assert.equal(execute(claim,dispatch).requests,'');
});

test('调度提交后响应丢失时保留失败，不因重复事件再次提交', t => {
  const execute = fixture(t);
  const response = execute({}, {LOST:'1',PLANS:JSON.stringify(Array(2).fill({...candidate,job:53}))});
  assert.equal(response.requests,'api repos/owner/ci/actions/jobs/53/rerun -X POST\n');
  assert.match(response.summary,/未确认.*不再自动重发/);
  assert.doesNotMatch(response.summary,/encrypted|evidence|private-input/);
});

test('领取前查询和两次领取的诊断分别保存，清理后可独立核对', t => {
  const execute = fixture(t);
  const result = execute({TRACE:'1',CLAIM:'{"retry":false}',
    ARTIFACTS:JSON.stringify([{artifacts:[...artifacts,artifact(13,'nixcache-snapshot-attempt-3')]}]),
    CANDIDATES:JSON.stringify([candidate,{...candidate,round:'3'}])});
  assert.deepEqual(result.traces,['private-input repair','private-input repair','private-input retries']);
  assert.equal(result.requests,'');
  assert.doesNotMatch(result.summary,/private-input/);
});

test('独立修复保留标准输出及原证据，诊断密封失败不更改原退出码', t => {
  const clean = fixture(t)({DIRECT:'1'});
  assert.deepEqual(clean.traces,[]);
  assert.deepEqual(JSON.parse(clean.stdout),{retry:true});
  const recovered = fixture(t)({DIRECT:'1',TRACE:'1'});
  assert.deepEqual(recovered.traces,['private-input repair']);
  assert.deepEqual(JSON.parse(recovered.stdout),{retry:true});
  for (const status of [0,23]) {
    const result = fixture(t)({DIRECT:'1',TRACE:'1',SEAL_FAILURE:'1',EXIT:String(status)});
    assert.equal(result.status,status);
    assert.match(result.stderr,/::warning::无法保存修复阶段附带诊断/);
    assert.deepEqual(result.traces,[]);
  }
});

test('不同发行版的验收材料不交给当前工具修复、领取或调度', t => {
  const old = {VERIFY_ACTION:'  uses: ZihanType/nixcache-oci/actions/verify@v1.2.3',TRACE:'1'};
  const result = fixture(t)({...old,DIRECT:'1'});
  assert.equal(result.status,0);
  assert.equal(result.stdout,'');
  assert.deepEqual(result.traces,[]);
  const rejected = fixture(t)(old);
  assert.deepEqual(rejected.traces,['private-input retries']);
  assert.equal(rejected.requests,'');
  assert.equal(fixture(t)({},old).requests,'');
});
