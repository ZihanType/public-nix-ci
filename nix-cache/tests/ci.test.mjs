import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const revision = 'a'.repeat(40);
const branch = {id:91,full_name:'fixture/ci'};
const ts = Math.floor(Date.now()/1000)*1000-60000;
const [start,first,end] = [0,1000,3000].map(delta=>new Date(ts+delta).toISOString());
const source = ['--source-run','33','--source-attempt','1'];
const trust = ['--workflow','flow.yml','--branch','main','--event','schedule,workflow_dispatch'];
const mapping = ['--build-prefix','Build','--verify-job','verify','--publish-job','publish','--report-job','report'];
const auth = ['--github-token-file','token'];
const systems = ['--expect-systems','x86_64-linux,aarch64-darwin'];
const run = (id,workflow='flow.yml') => ({
  id,run_attempt:1,path:'.github/workflows/'+workflow,head_sha:revision,head_branch:'main',display_title:'相同运行标题',
  repository:branch,head_repository:branch,event:id===33?'schedule':'workflow_run',status:'completed',
  conclusion:'success',created_at:start,updated_at:end,
});
const job = (name,id)=>({
  id:id+1,name,run_id:33,run_attempt:1,runner_id:101+id,conclusion:'success',status:'completed',
  created_at:start,started_at:first,completed_at:end,steps:[{conclusion:'success'}],
});
const file = (id,name,runId=33)=>({
  id,name,expired:false,size_in_bytes:10,
  workflow_run:{id:runId,head_sha:revision,head_branch:'main',repository_id:91,head_repository_id:91},
});
const page = (key,items)=>[{total_count:items.length,[key]:items}];
const follow = name=>'actions/artifacts?name='+name+'&per_page=100';
const list = id=>'actions/runs/'+id+'/artifacts?per_page=100';
const read = (dir,name)=>readFileSync(join(dir,name),'utf8');

// 工具只看到临时目录里的 gh。未登记的请求、写请求或令牌泄露直接失败。
function fixture(t) {
  const cwd=mkdtempSync(join(tmpdir(),'nixcache-ci-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const env={PATH:cwd+':'+process.env.PATH,TMPDIR:tmpdir(),HOME:cwd};
  const write=(name,data)=>writeFileSync(join(cwd,name),typeof data==='string'?data:JSON.stringify(data),{mode:0o600});
  write('token','fixture-only');
  writeFileSync(join(cwd,'gh'),String.raw`#!/usr/bin/env node
const fs=require('node:fs');
const data=JSON.parse(fs.readFileSync(__dirname+'/fixture.json'));
const args=process.argv.slice(2);
if (process.env.GH_TOKEN!=='fixture-only' || args.join(' ').includes('fixture-only')) process.exit(70);
if (args[0]==='api' && !args.includes('POST')) {
  const key=args.find(a=>a.startsWith('repos/fixture/ci/')||a.startsWith('users/')).replace(/^repos\/fixture\/ci\//,'');
  if (!(key in data.routes)) process.exit(71);
  const body=data.routes[key];
  if (args.includes('--slurp')!==Array.isArray(body)) process.exit(72);
  process.stdout.write(typeof body==='string'?body:JSON.stringify(body));
} else if (args[0]==='run' && args[1]==='download' && args[3]==='--repo' && args[4]==='fixture/ci' && args[5]==='--name') {
  const files=data.downloads[args[2]+'/'+args[6]];
  if (!files) process.exit(73);
  for (const [file,value] of Object.entries(files)) fs.writeFileSync(file,value?.encoded?Buffer.from(value.encoded,'base64'):typeof value==='string'?value:JSON.stringify(value));
} else process.exit(74);
`,{mode:0o700});
  const jobs=['Build x86_64-linux','Build aarch64-darwin','publish','verify · 原始快照','report'].map(job);
  const origin=run(33);
  const routes={'actions/runs/33':origin,'actions/runs/77':run(77,'review.yml'),'actions/runs/78':run(78,'elapsed.yml')};
  const downloads={};
  const files=[];
  const ci=(args,options={})=>{
    const {id=33,attempt=1,ok=true}=options;
    routes['actions/runs/33/jobs?filter=all&per_page=100']=page('jobs',jobs);
    routes[list(33)]=page('artifacts',files);
    write('fixture.json',{routes,downloads});
    write('summary','');write('result','');
    const result=spawnSync('nixcache',['ci',...args,'--run-repository','fixture/ci','--run-id',String(id),'--run-attempt',String(attempt)],{cwd,env,encoding:'utf8'});
    assert.ifError(result.error);
    assert.equal(result.signal,null);
    assert.equal(result.status===0,ok,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-only/);
    return {stdout:result.stdout,output:read(cwd,'result'),summary:read(cwd,'summary')};
  };
  const audit=(checks,options={},args=[])=>{
    const params=[];
    if (checks.includes('review')) params.push('--review-workflow','review.yml');
    if (checks.includes('timing')) params.push('--timing-workflow','elapsed.yml');
    return JSON.parse(ci(['upgrade','--repo','fixture/cache',...auth,...systems,...mapping,...trust,
      '--checks',checks,...params,...args],options).stdout);
  };
  return {cwd,jobs,origin,routes,downloads,files,ci,write,audit};
}

test('部分失败只接纳携带诊断的回执，复制任务保留原尝试，冲突标记阻止发布',t=>{
  const {ci,jobs,files,origin,write,downloads}=fixture(t);
  write('key',Buffer.alloc(32,1).toString('base64'));
  const select=['select','--repo','fixture/cache','--artifact-key-file','key','--build-prefix','Build',...auth,...systems,'--result-file','result','--summary','summary'];
  jobs[1].conclusion='failure';
  files.push(file(1,'nixcache-receipt-x86_64-linux-attempt-1'),file(2,'nixcache-outcome-x86_64-linux-complete-attempt-1'),
    file(3,'nixcache-receipt-aarch64-darwin-attempt-1'),file(4,'nixcache-outcome-aarch64-darwin-partial-attempt-1'));
  assert.match(ci(select).output,/systems=x86_64-linux\n/);
  files.push(file(5,'diagnostic-aarch64-darwin-attempt-1'));
  assert.match(ci(select).output,/systems=x86_64-linux\n/);
  downloads['33/diagnostic-aarch64-darwin-attempt-1']={'build-diagnostic.enc':'invalid'};
  downloads['33/nixcache-receipt-aarch64-darwin-attempt-1']={'receipt.enc':'invalid'};
  assert.match(ci(select).output,/systems=x86_64-linux\n/);
  origin.run_attempt=2;
  jobs.push({...jobs[0],run_attempt:2,id:10},{...jobs[1],id:11,runner_id:987,run_attempt:2,conclusion:'success'});
  files.push(file(6,'nixcache-receipt-aarch64-darwin-attempt-2'),file(7,'nixcache-outcome-aarch64-darwin-complete-attempt-2'));
  const result=ci(select,{attempt:2}).output;
  assert.match(result,/round=2/);
  assert.deepEqual(JSON.parse(result.match(/attempts=(.+)/)[1]),{'x86_64-linux':1,'aarch64-darwin':2});
  files.push(file(8,'nixcache-outcome-aarch64-darwin-empty-attempt-2'));
  ci(select,{attempt:2,ok:false});
});

test('容量恢复只接受未分配 Runner 的构建任务和两项同时出现的注解',t=>{
  const {ci,jobs,routes}=fixture(t);
  const plan=['capacity',...trust,...auth,'--build-prefix','Build','--publish-job','publish','--planning-job','planning',
    'plan','--result-file','result'];
  Object.assign(jobs[0],{conclusion:'failure',runner_id:0,steps:[]});
  const notes=[{message:'The job was not acquired by Runner of type hosted even after multiple attempts'}];
  routes['check-runs/1/annotations?per_page=100']=[notes];
  assert.equal(ci(plan).output,'retry=false\n');
  notes.push({message:'Due to capacity constraints, jobs targeting macos-26 runners may experience longer queue times.'});
  assert.equal(ci(plan).output,'retry=true\n');
  jobs[0].runner_id=2;
  assert.equal(ci(plan).output,'retry=false\n');
});

test('复验核对公共构建工作流中验收作业实际使用的发行版',t=>{
  const {ci,jobs,origin,routes,files}=fixture(t);
  origin.conclusion=jobs[3].conclusion='failure';
  jobs[3].name='verify-publication · 原始快照';
  const workflow='build-nix-cache.yml';
  origin.path='.github/workflows/'+workflow;
  routes['contents/'+origin.path+'?ref='+revision]=readFileSync(new URL('../../'+origin.path,import.meta.url),'utf8');
  files.push(file(9,'nixcache-repair-attempt-1'));
  const policy=['--workflow',workflow,'--branch','main','--event','schedule',...auth,
    '--tool-repository','ZihanType/nixcache-oci','--verify-job','verify-publication','--result-file','result'];
  assert.match(ci(['origin',...policy,...source],{id:77}).output,/artifact=9/);
});

test('复验按原提交的发行版、指定尝试和唯一原附件预检，拒绝错误来源',t=>{
  const {ci,jobs,origin,routes,files,write}=fixture(t);
  origin.conclusion=jobs[3].conclusion='failure';
  const version=spawnSync('nixcache',['--version'],{encoding:'utf8'}).stdout.trim().split(' ')[1];
  const path='contents/.github/workflows/flow.yml?ref='+revision;
  const definition = tag => `jobs:
  archive:
    steps:
      - uses: fixture/tool/actions/verify@v${version}
  verify:
    steps:
      - run: |
          uses: fixture/tool/actions/verify@v${version}
      - uses: "fixture/tool/actions/verify@${tag}" # fixed release`;
  routes[path]=definition('v'+version);
  files.push(file(9,'nixcache-repair-attempt-1'),file(10,'nixcache-snapshot-attempt-1'));
  const policy=[...trust,...auth,'--tool-repository','fixture/tool','--verify-job','verify','--result-file','result'];
  assert.match(ci(['origin',...policy,...source],{id:77}).output,/artifact=9/);
  const frozenAt=Math.floor(Date.now()/1000)-60;
  const snapshot={run:'33',attempt:'1',round:'1',frozenAt,expiresAt:frozenAt+86400};
  write('candidates',[snapshot]);
  const choose=(mode,ok=true)=>JSON.parse(ci(['recheck',mode,...policy,'--input','candidates'],{id:77,ok}).output.slice(6));
  const selected=choose('select');
  assert.deepEqual(selected,[{snapshot,job:4}]);
  write('candidates',selected);
  assert.deepEqual(choose('preflight'),selected);
  routes[path]=definition('v'+version+'-other');
  assert.deepEqual(choose('preflight'),[]);
  assert.equal(ci(['origin',...policy,...source],{id:77}).output,'');
  routes[path]=definition('v'+version)+'\n      - uses: fixture/tool/actions/verify@v'+version;
  assert.deepEqual(choose('preflight'),[]);
  routes[path]=definition('v'+version);
  files[0].workflow_run.repository_id=9;
  ci(['origin',...policy,...source],{id:77,ok:false});
});

test('终态用时由原作业复算，后续复核按原运行与尝试匹配，拒绝同标题错配、过期、重复及缺记录',t=>{
  const {cwd,ci,routes,downloads,audit}=fixture(t);
  ci(['review',...source,'--results','success,skipped','--output','review.json'],{id:77});
  ci(['timing',...mapping,...auth,'--summary','summary','--output','completed-timing.json','completed',...source],{id:78});
  for (const [kind,id,path] of [['review',77,'review.json'],['elapsed',78,'completed-timing.json']]){
    const name='nixcache-'+kind+'-33-attempt-1';
    const task={...job('交付记录',id),run_id:id};
    routes['actions/runs/'+id+'/jobs?filter=all&per_page=100']=page('jobs',[task]);
    routes['check-runs/'+task.id+'/annotations?per_page=100']=[[]];
    const evidence=file(id,name,id);
    routes[follow(name)]=routes[list(id)]=page('artifacts',[evidence]);
    downloads[id+'/'+name]={[path]:JSON.parse(read(cwd,path))};
  }
  const name='nixcache-review-33-attempt-1';
  const record=downloads['77/'+name]['review.json'];
  assert.equal(audit('review,timing,steps,build').status,'passed');
  assert.equal(audit('publication',{ok:false}).checks[0].status,'insufficient');
  const timing=downloads['78/nixcache-elapsed-33-attempt-1']['completed-timing.json'];
  assert.equal(timing.totalMs,3000);
  const reviewJob=routes['actions/runs/77/jobs?filter=all&per_page=100'][0].jobs[0];
  reviewJob.steps[0].conclusion='failure';
  routes['check-runs/79/annotations?per_page=100']=[[{message:'private-timing'}]];
  const hidden=audit('review,timing',{ok:false});
  assert.deepEqual(hidden.checks.map(c=>c.issues[0].reason.kind),['annotations','step']);
  assert.doesNotMatch(JSON.stringify(hidden),/private-timing/);
  reviewJob.steps[0].conclusion='success';
  routes['check-runs/79/annotations?per_page=100']=[[]];
  timing.totalMs++;
  record.source.run=34;
  const failed=audit('review,timing,build',{ok:false});
  assert.deepEqual(failed.checks.map(c=>c.status),['passed','failed','failed']);
  record.source.run=33;
  record.source.attempt=2;
  assert.equal(audit('review',{ok:false}).status,'failed');
  record.source.attempt=1;
  const [entry]=routes[follow(name)][0].artifacts;
  entry.expired=true;
  assert.equal(audit('review',{ok:false}).status,'insufficient');
  entry.expired=false;
  routes[follow(name)]=page('artifacts',[entry,file(99,name,79)]);
  assert.equal(audit('review',{ok:false}).status,'failed');
  routes[follow(name)]=page('artifacts',[]);
  assert.equal(audit('review',{ok:false}).status,'insufficient');
});

test('完整验收历史只接受当前缓存包重建之后的全平台标记',t=>{
  const {ci,origin,routes,files,downloads,write,cwd}=fixture(t);
  routes['users/fixture/packages/container/cache%2Fnix-cache']={name:'cache/nix-cache',created_at:start,visibility:'private'};
  routes['actions/workflows/flow.yml/runs?per_page=100']=page('workflow_runs',[origin]);
  const name='nixcache-verified-full-attempt-1';
  files.push(file(44,name));
  downloads['33/'+name]={verified:'full\n'};
  const history=output=>ci(['history',...trust,...auth,'--repo','fixture/cache','--verify-job','verify',
    '--rebuilt-at-file','rebuilt.json','--lookback-hours','65535','--output',output],{id:99});
  write('rebuilt.json',null);
  history('before');
  assert.equal(JSON.parse(read(cwd,'before'))[0].event,'schedule');
  write('rebuilt.json',JSON.stringify(end));
  history('after');
  assert.deepEqual(JSON.parse(read(cwd,'after')),[]);
});

test('已发布平台必须等于预期集合，拒绝无效布尔、重复和空值冒充成功',t=>{
  const {ci,cwd}=fixture(t);
  const both='x86_64-linux,aarch64-darwin';
  const conclude=(expected,actual,complete,failed,ok=false,finish='success',capacity=false)=>
    ci(['conclude','--capacity-only',String(capacity),'--finish',finish,'--expected',expected,'--systems',actual,
        '--complete',complete,'--failed',failed,'--summary','summary','--capacity-record','capacity.json'],{ok});
  conclude(both,'aarch64-darwin,x86_64-linux','true','false',true);
  conclude(both,'x86_64-linux','true','false');
  conclude(both,'wrong-system','true','false');
  conclude(both,both+',x86_64-linux','true','false');
  conclude(both,both,'true','0');
  conclude(both,both,'TRUE','false');
  conclude('','','true','false');
  conclude('','','false','false',false,'skipped',true);
  conclude('','','','',false,'skipped',true);
  assert.equal(JSON.parse(read(cwd,'capacity.json')).source.run,33);
});

test('升级核查收集每个平台、内部步骤和注解的全部问题，分类不输出私有原文',t=>{
  const {audit,jobs,routes}=fixture(t);
  jobs[0].conclusion='failure';
  jobs[0].steps=[{conclusion:'failure',name:'private-step'},{conclusion:null},{conclusion:'cancelled'}];
  jobs.splice(1,1);
  jobs[1].steps=[];
  jobs[2].steps=[{conclusion:'failure',name:'private-step'}];
  routes['check-runs/1/annotations?per_page=100']=[[{message:'private-warning'}]];
  routes['check-runs/4/annotations?per_page=100']=[[{message:'private-warning'}]];
  routes['check-runs/5/annotations?per_page=100']=[[]];
  const report=audit('build,steps,annotations',{ok:false});
  assert.doesNotMatch(JSON.stringify(report),/private-/);
  const [build,steps,annotations]=report.checks;
  assert.equal(build.status,'failed');
  assert.deepEqual(build.issues.map(i=>[i.system,i.status]).sort(),
    [['aarch64-darwin','insufficient'],['x86_64-linux','failed']]);
  assert.deepEqual(steps.issues.filter(i=>i.reason.kind==='step').map(i=>[i.job,i.reason.position,i.status]),
    [[1,1,'failed'],[1,2,'insufficient'],[1,3,'failed'],[4,1,'failed']]);
  assert.ok(steps.issues.some(i=>i.job===3 && i.reason.kind==='missing-steps'));
  assert.deepEqual(annotations.issues.map(i=>[i.job,i.status]),[[1,'failed'],[3,'insufficient'],[4,'failed']]);
  jobs[0].conclusion='success';
  assert.equal(audit('build',{ok:false}).status,'insufficient');
});

test('采样只认可报告期间的完整作业数据，空尝试、篡改总时长均拒绝',t=>{
  const {cwd,origin,jobs,files,downloads,ci,audit}=fixture(t);
  const report=jobs.at(-1);
  Object.assign(report,{status:'in_progress',completed_at:null,conclusion:null});
  ci(['timing',...mapping,...auth,'--summary','summary','--output','build-timing.json','sample']);
  const record=JSON.parse(read(cwd,'build-timing.json'));
  origin.updated_at=new Date(Date.now()+1000).toISOString();
  Object.assign(report,{status:'completed',completed_at:origin.updated_at,conclusion:'success'});
  const attach=(id,name,path,body)=>{
    const key='nixcache-'+name+'-attempt-1';
    files.push(file(id,key));
    downloads['33/'+key]={[path]:body};
  };
  const stage={attempt:1,startedAtMs:ts+1000,finishedAtMs:ts+2500,success:true,elapsedMs:1500};
  attach(81,'verification','verify-timing.json',stage);
  attach(82,'freeze','freeze-timing.json',{...stage,roundMs:1500});
  attach(83,'timing','build-timing.json',record);
  assert.equal(audit('stages').status,'passed');
  stage.elapsedMs=null;
  assert.equal(audit('stages',{ok:false}).status,'insufficient');
  stage.elapsedMs=1500;
  record.totalMs++;
  assert.equal(audit('stages',{ok:false}).status,'failed');
  record.totalMs--;
  record.attempts=[];
  assert.equal(audit('stages',{ok:false}).status,'failed');
});

test('诊断覆盖前次故障，拒绝无平台、错误平台、错误尝试的密文和通用诊断冒充失败回执依据',t=>{
  const {cwd,origin,jobs,files,downloads,write,audit}=fixture(t);
  origin.run_attempt=2;
  jobs[0].conclusion='failure';
  jobs.push({...job('Build x86_64-linux',51),run_attempt:2});
  const key='diagnostic-x86_64-linux-attempt-1';
  write('diagnostic-key',Buffer.alloc(32,37).toString('base64'));
  write('private.log','private-failure');
  const args=['--artifact-key-file','diagnostic-key'];
  const check=ok=>audit('diagnostics',{ok,attempt:2},args);
  const missing=check(false);
  assert.equal(missing.status,'insufficient');
  assert.equal(missing.checks[0].issues[0].reason.attempt,1);
  files.push(file(90,key));
  const seal=(system,attempt)=>{
    const path='sample-'+(system||'generic')+'-'+attempt+'.enc';
    const result=spawnSync('nixcache',['artifact','seal','diagnostic','private.log',path,
      '--repo','fixture/cache','--run-repository','fixture/ci','--run-id','33','--run-attempt',attempt,...args,
      ...(system?['--system',system]:[])],{cwd,encoding:'utf8',env:{PATH:process.env.PATH,TMPDIR:tmpdir()}});
    assert.equal(result.status,0,result.stderr);
    downloads['33/'+key]={'build-diagnostic.enc':{encoded:readFileSync(join(cwd,path)).toString('base64')}};
  };
  for (const [system,attempt] of [[null,'1'],['aarch64-darwin','1'],['x86_64-linux','2']]){
    seal(system,attempt);
    assert.equal(check(false).status,'failed');
  }
  seal('x86_64-linux','1');
  assert.equal(check(true).status,'passed');
  files.push(file(91,'nixcache-outcome-x86_64-linux-partial-attempt-1'));
  assert.equal(check(false).status,'failed');
});

test('只有与构建和诊断一致的标记才能交付，部分发布仍保留失败',t=>{
  const {ci,cwd}=fixture(t);
  for(const [build,diagnostic,capture,deliver] of [
    ['success','skipped','complete',true],
    ['failure','success','partial',true],
    ['failure','success','empty',true],
    ['failure','skipped','partial',false],
    ['failure','success','complete',false],
    ['success','skipped','empty',false],
    ['failure','skipped','',false],
  ]){
    const path=[build,diagnostic,capture].join('-');
    const args=['outcome','--build',build,'--diagnostic',diagnostic,'--capture',capture,
      '--output',path,'--result-file','result','--summary','summary'];
    const {output}=ci(args,{ok:deliver && build==='success'});
    assert.equal(output,deliver?'result='+capture+'\n':'');
    if(deliver) assert.equal(read(cwd,path),capture);
    else assert.throws(()=>read(cwd,path),{code:'ENOENT'});
  }
});
