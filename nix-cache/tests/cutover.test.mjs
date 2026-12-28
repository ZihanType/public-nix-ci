import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { evidence, validate, profile } from '../cutover/flow/evidence.mjs';

const linux = 'x86_64-linux', darwin = 'aarch64-darwin';
const systems = [linux,darwin];
const hash = body => 'sha256:' + createHash('sha256').update(body).digest('hex');
const sha = 'a'.repeat(40), input = 'b'.repeat(40) + '-' + '0'.repeat(64);
const publicKey = 'zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=';
const identity = {sha, run:'101', attempt:'1', verificationAttempt:'1', nonce:'production'};
const repo = 'zihantype/public-nix-ci-private';
const now = 1770000000000;
const attachments = {mapping:Buffer.from('mapping encrypted'), snapshot:Buffer.from('snapshot encrypted')};

// 来自 round::Plan、BuildReceipt 和导入映射。密文和回执各有独立摘要。
function fixture(change=()=>{}) {
  const mapping = {kind:'mapping', repo, run:'101', attempt:'1', workflowSha:sha, toolSha:profile.toolSha,
    backupDigest:hash('backup'), importDigest:hash('import'), baselineDigest:hash('import'), privateCount:5};
  const round = {repo, run:101, attempt:1, failed:false, input, receipts:{}};
  const prepared = {previous:mapping.importDigest, body:'published', digest:hash('published'),
    selected:{}, frozen_at:now/1000};
  const plan = {round, expected:systems.slice(), selection:{[linux]:1,[darwin]:1}, prepared, reason:'manual', publisher:1};
  for (const [i,system] of systems.entries()) {
    const key = String(i).repeat(32), probe = '/nix/store/' + key + '-nixcache-probe';
    const root = '/nix/store/' + '3'.repeat(32) + '-real-root';
    prepared.selected[key] = {nar_digest:hash(system),manifest:{digest:hash('manifest-'+system)},
      narinfo_meta:{store_path:probe, references:[], file_size:123}};
    const capture = {attempt:1, input, probe, roots:[root], runtime:[root], build_json_mode:'build-closure',
      private:{[key]:{entry:prepared.selected[key]}}};
    change(capture, system);
    const body = JSON.stringify({repo,system,public_key:publicKey,origin:{run_id:101,run_attempt:1},capture});
    round.receipts[system] = {attempt:1,body,digest:hash(body)};
  }
  return {identity, mapping, plan, publicKey, attachments, now};
}

test('生产验收独立绑定公开工作流提交与私有输入，拒绝替换公钥和映射来源',()=>{
  const args=fixture(), record=evidence(args);
  assert.equal(record.branch,'main');
  assert.equal(record.drill,false);
  assert.equal(record.sha,sha);
  assert.equal(record.input,input);
  assert.equal(record.darwinDigest,'sha256:a9ba21154a50037f9bce8beb297d9155cb01bc0614236eb41ee7ab5c12e6cc9f');
  assert.throws(()=>validate({...record,publicKey:'drill-1:'+Buffer.alloc(32,1).toString('base64')},identity,now));
  args.mapping.workflowSha='b'.repeat(40);
  assert.throws(()=>evidence(args));
});

test('仅同次全平台完整验收产生可接续的证据，拒绝断开的导入与发布记录', () => {
  const args = fixture();
  const record = evidence(args);
  assert.equal(record.indexDigest, hash('published'));
  assert.equal(record.mappingDigest, hash(attachments.mapping));
  assert.equal(record.snapshotDigest, hash(attachments.snapshot));
  assert.equal(record.probes[linux].archive, hash(linux));
  assert.equal(record.probes[darwin].manifest, hash('manifest-'+darwin));
  validate(record, identity, now);
  for (const patch of [{run:'102'},{attempt:'2'},{sha:'c'.repeat(40)},{nonce:'3'.repeat(32)}])
    assert.throws(()=>validate(record,{...identity,...patch},now));
  assert.throws(()=>validate(record,identity,now+24*3600*1000));
  for (const mutate of [a=>a.plan.prepared.previous=hash('other'),a=>a.plan.expected.pop(),
    a=>a.plan.round.failed=true,a=>a.mapping.privateCount=0,a=>a.plan.reason='regular',
    a=>a.plan.round.receipts[linux].attempt=2,a=>a.plan.round.receipts[darwin].body+=' ']) {
    const invalid = fixture();
    mutate(invalid);
    assert.throws(()=>evidence(invalid));
  }
  for (const patch of [{partial:{}},{roots:[]},{runtime:[]},{attempt:2},{input:'old'},{private:{}}])
    assert.throws(()=>evidence(fixture((c,s)=>s===darwin && Object.assign(c,patch))));
});

import { admit, source, importPlan } from '../cutover/flow/github.mjs';

const run = {id:101,run_attempt:1,actor:{login:'ZihanType'},triggering_actor:{login:'ZihanType'},
  head_branch:profile.branch,repository:{full_name:profile.repository},head_repository:{full_name:profile.repository},
  head_sha:sha,path:profile.workflow,event:'workflow_dispatch',display_title:'cutover migrate',
  conclusion:'success',status:'completed',created_at:new Date(now-60000).toISOString()};
const request = {operation:'cleanup',source_run:'101',source_attempt:'1',evidence_id:'40',proof:'1'.repeat(64)};
const workflow = {GITHUB_REPOSITORY:profile.repository,GITHUB_EVENT_NAME:'workflow_dispatch',
  NIXCACHE_ROLLOUT:'disabled',NIXCACHE_GHCR_ROLLOUT:'disabled',
  GITHUB_ACTOR:'ZihanType',GITHUB_TRIGGERING_ACTOR:'ZihanType',GITHUB_RUN_ATTEMPT:'1',
  GITHUB_RUN_ID:'103',GITHUB_REF:'refs/heads/'+profile.branch,GITHUB_SHA:sha,
  GITHUB_WORKFLOW_REF:profile.repository+'/'+profile.workflow+'@refs/heads/'+profile.branch};
function apiFixture() {
  const jobs = [
    ['导入全部旧路径','保存加密映射'],
    ...systems.map(s=>['Build '+s,'已保存完整构建回执']),
    ['核对平台回执并统一发布','确认本轮原子提交'],
    ['按原始快照验收缓存','全平台完整验收通过 · GHCR','保存清理证据'],
    ['编译 aarch64-darwin 候选工具','交付同轮候选工具'],
  ].map(([name,...steps],i)=>({name,run_id:101,id:i+1,run_attempt:1,status:'completed',conclusion:'success',
    steps:steps.map(name=>({name,conclusion:'success'}))}));
  const artifacts = ['cutover-evidence-1-'+identity.nonce,'cutover-mapping-1','nixcache-snapshot-attempt-1',
    'nixcache-cli-aarch64-darwin-attempt-1'].map((name,i)=>({id:40+i,name,expired:false,
      expires_at:new Date(now+60000).toISOString(),digest:hash('archive'),workflow_run:{id:101,head_sha:sha}}));
  const data = {jobs,artifacts,active:[],runs:[structuredClone(run)]};
  data.get = async path=>{
    if (path==='commits/'+encodeURIComponent(profile.branch)) return {sha};
    if (path==='actions/runs/101') return data.runs[0];
    let field='workflow_runs', rows;
    if (path.startsWith('actions/runs?status=')) rows=data.active;
    if (path.startsWith('actions/workflows/backup-nix-cache.yml/runs?')) rows=data.runs;
    if (path.startsWith('actions/runs/101/attempts/1/jobs?')) [field,rows]=['jobs',data.jobs];
    if (path.startsWith('actions/runs/101/artifacts?')) [field,rows]=['artifacts',data.artifacts];
    assert.ok(rows,path);
    return {total_count:rows.length,[field]:rows};
  };
  return data;
}

test('两次入口核实同一受信派发和最新提交，构建、回收、旧修复与队列未排空时停止',async()=>{
  const api=apiFixture();
  await admit(api.get,workflow,{operation:'migrate'});
  await admit(api.get,workflow,request);
  for (const patch of [{GITHUB_ACTOR:'other'},{GITHUB_TRIGGERING_ACTOR:'other'},
    {GITHUB_REF:'refs/heads/old'},{GITHUB_EVENT_NAME:'push'},{GITHUB_SHA:'b'.repeat(40)},
    {GITHUB_RUN_ATTEMPT:'2'},{GITHUB_REPOSITORY:'elsewhere'},{GITHUB_WORKFLOW_REF:'wrong'}])
    await assert.rejects(admit(api.get,{...workflow,...patch},request));
  for (const patch of [{source_run:'103'},{source_attempt:'0'},{proof:'true'},
    {evidence_id:'040'},{target:repo},{operation:'migrate'}])
    await assert.rejects(admit(api.get,workflow,{...request,...patch}));
  api.active=[{id:33,path:'.github/workflows/recover-nix-cache.yml'}];
  await assert.rejects(admit(api.get,workflow,{operation:'migrate'}));
});

test('迁移前须明确关闭两代调度，清理允许新版预热在同一写锁后排队，始终拒绝旧任务',async()=>{
  const api=apiFixture(), live={...workflow,NIXCACHE_GHCR_ROLLOUT:'enabled'};
  for (const key of ['NIXCACHE_ROLLOUT','NIXCACHE_GHCR_ROLLOUT'])
    for (const value of [undefined,'','enabled','acceptance'])
      await assert.rejects(admit(api.get,{...workflow,[key]:value},{operation:'migrate'}));
  await assert.rejects(admit(api.get,{...live,NIXCACHE_ROLLOUT:''},request));
  await admit(api.get,live,request);
  const prewarm={id:104,path:'.github/workflows/build-nix-cache.yml',head_sha:sha,
    head_branch:'main',status:'pending',event:'schedule'};
  for (const path of ['build','gc','report']) {
    api.active=[{...prewarm,path:'.github/workflows/'+path+'-nix-cache.yml'}];
    await admit(api.get,live,request);
    await assert.rejects(admit(api.get,workflow,{operation:'migrate'}));
  }
  for (const patch of [{head_sha:'b'.repeat(40)},{status:'in_progress'},{head_branch:'old'},
    {path:'.github/workflows/recover-nix-cache.yml'}]) {
    api.active=[{...prewarm,...patch}];
    await assert.rejects(admit(api.get,live,request));
  }
});

test('仅无关的自动生成数据可沿 main 前进，派发、附件与证据继续核实各自的原始提交',async()=>{
  const api=apiFixture();
  const bot={login:'github-actions[bot]'};
  const commits=new Map();
  let tip=sha;
  for (const filename of ['update-wechat/wechat.json','update-snipaste/snipaste.json','update-chromium-extensions/extensions.lock']) {
    const next=String(commits.size+1).repeat(40);
    commits.set(next,{sha:next,parents:[{sha:tip}],files:[{filename,status:'modified'}],author:bot,committer:bot});
    tip=next;
  }
  const get=async path=>path==='commits/main'?{sha:tip}:path.startsWith('commits/')?commits.get(path.slice(8)):api.get(path);
  api.active=[{id:80,path:'.github/workflows/update-wechat.yml'},
    {id:107,path:'.github/workflows/build-nix-cache.yml',status:'pending',head_branch:'main',head_sha:tip,event:'schedule'}];
  await admit(get,{...workflow,GITHUB_SHA:'2'.repeat(40)},request);
  assert.deepEqual((await source(get,request,now)).identity,identity);
  const middle=commits.get('2'.repeat(40));
  for (const patch of [
    {files:[]},{files:[...middle.files,{filename:'nix-cache/checkout.sh',status:'modified'}]},
    {files:[{...middle.files[0],status:'renamed'}]},
    {parents:[{sha},{sha:tip}]},{parents:[{sha:'e'.repeat(40)}]},{committer:{login:'unknown'}},
    {author:null},{sha:'b'.repeat(40)},
  ]) {
    commits.set('2'.repeat(40),{...middle,...patch});
    await assert.rejects(source(get,request,now));
  }
  commits.set('2'.repeat(40),middle);
  api.artifacts[0].workflow_run.head_sha=tip;
  await assert.rejects(source(get,request,now));
});

test('回查已完成的精确尝试、作业和唯一的密文附件，拒绝后来迁移、失效与冒名',async()=>{
  const original = await source(apiFixture().get,request,now);
  assert.deepEqual(original.identity,identity);
  for (const change of [
    a=>a.runs[0].conclusion='failure',a=>a.runs[0].triggering_actor.login='other',
    a=>a.runs[0].head_sha='c'.repeat(40),a=>a.runs[0].run_attempt=2,
    a=>a.runs[0].display_title='cutover cleanup',a=>a.runs.push({...run,id:105}),
    a=>a.jobs[0].steps=[],a=>a.jobs[1].conclusion='failure',a=>a.jobs[2].run_attempt=2,
    a=>a.jobs[4].steps[0].conclusion='skipped',a=>a.artifacts[0].id=99,
    a=>a.artifacts.push({...a.artifacts[0],id:90}),a=>a.artifacts[1].expired=true,
    a=>a.artifacts[2].expires_at=new Date(now).toISOString(),a=>a.artifacts[0].workflow_run.id=222,
  ]) {
    const api=apiFixture();
    change(api);
    await assert.rejects(source(api.get,request,now));
  }
});

test('时间不足重新构建时，旧映射只认领原归属，新验收必须绑定新构建前驱',async()=>{
  const api=apiFixture(), inputs={operation:'migrate',source_run:'101',source_attempt:'1'};
  api.runs.push({id:102,display_title:'cutover cleanup',status:'completed',conclusion:'failure'});
  const read=()=>importPlan(api.get,inputs,workflow.GITHUB_RUN_ID,now);
  assert.deepEqual(await read(),{artifact:api.artifacts[1],snapshot:api.artifacts[2]});
  api.artifacts[2].expired=true;
  await assert.rejects(read());
  api.artifacts[2].expired=false;
  api.jobs[4].conclusion='failure';
  await assert.rejects(read());
  const args=fixture();
  args.mapping.baselineDigest=hash('previous');
  assert.throws(()=>evidence(args));
  args.plan.prepared.previous=args.mapping.baselineDigest;
  assert.equal(evidence(args).baselineDigest,args.mapping.baselineDigest);
});

test('原运行单独重验绑定首次双平台提交和本次证据，拒绝跨尝试替换',async()=>{
  for (const interrupted of ['全平台完整验收通过 · GHCR','保存清理证据']) {
    const api=apiFixture(), first=api.jobs[4];
    const retry={...structuredClone(first),id:75,run_attempt:2};
    first.conclusion='failure';
    first.steps.find(s=>s.name===interrupted).conclusion='failure';
    api.runs[0].run_attempt=2;
    api.artifacts[0].name='cutover-evidence-2-production';
    const get=async path=>path.startsWith('actions/runs/101/attempts/2/jobs?')?
      {total_count:1,jobs:[retry]}:api.get(path);
    const refs={...request,source_attempt:'2'};
    await admit(get,workflow,refs);
    const original=await source(get,refs,now);
    assert.deepEqual(original.identity,{...identity,verificationAttempt:'2'});
    assert.deepEqual(await importPlan(get,{operation:'migrate',source_run:'101',source_attempt:'1'},'103',now),
      {artifact:api.artifacts[1],snapshot:api.artifacts[2]});
    const record=evidence({...fixture(),identity:original.identity});
    assert.equal(record.attempt,'1');
    assert.equal(record.verificationAttempt,'2');
    assert.throws(()=>validate(record,identity,now));
    await assert.rejects(source(get,request,now));
    retry.run_attempt=1;
    await assert.rejects(source(get,refs,now));
    retry.run_attempt=2;
    api.artifacts[2].name='nixcache-snapshot-attempt-2';
    await assert.rejects(source(get,refs,now));
    api.artifacts[2].name='nixcache-snapshot-attempt-1';
    api.jobs[3].conclusion='failure';
    await assert.rejects(source(get,refs,now));
  }
});

test('导入成功但构建失败可用原计划接续，拒绝越过发布、重跑、过期或替换原计划',async()=>{
  function interrupted() {
    const api=apiFixture();
    api.runs[0].conclusion='failure';
    api.jobs[0].steps.push(...['先交付加密计划','条件提交并回读导入结果'].map(name=>({name,conclusion:'success'})));
    api.jobs[1].conclusion='failure';
    api.jobs[3].conclusion='skipped';
    api.jobs[4].conclusion='skipped';
    api.artifacts=[{...api.artifacts[1],name:'cutover-plan-1'}];
    return api;
  }
  const inputs={operation:'migrate',source_run:'101',source_attempt:'1'};
  const api=interrupted();
  await admit(api.get,workflow,inputs);
  const read=a=>importPlan(a.get,inputs,workflow.GITHUB_RUN_ID,now);
  assert.deepEqual(await read(api),{artifact:api.artifacts[0],recoverPause:false});
  for (const failure of ['failure','cancelled']) {
    const recovery=interrupted();
    const job=recovery.jobs[0];
    job.conclusion=failure;
    const saved=job.steps.find(s=>s.name==='保存加密映射');
    const committed=job.steps.find(s=>s.name==='条件提交并回读导入结果');
    saved.conclusion=failure;
    assert.deepEqual(await read(recovery),{artifact:recovery.artifacts[0],recoverPause:false});
    saved.conclusion='skipped';
    committed.conclusion=failure;
    assert.deepEqual(await read(recovery),{artifact:recovery.artifacts[0],recoverPause:true});
    committed.conclusion='skipped';
    await assert.rejects(read(recovery));
  }
  api.runs.push({...run,id:102,conclusion:'failure'});
  const interruptedJobs=api.jobs.map(job=>({...job,run_id:102}));
  const deliveries=[];
  const initial=api.get;
  api.get=async path=>{
    if (path==='actions/runs/102') return api.runs[1];
    if (path.startsWith('actions/runs/102/attempts/1/jobs?')) return {total_count:interruptedJobs.length,jobs:interruptedJobs};
    if (path.startsWith('actions/runs/102/artifacts?')) return {total_count:deliveries.length,artifacts:deliveries};
    return initial(path);
  };
  assert.deepEqual(await read(api),{artifact:api.artifacts[0],recoverPause:false});
  deliveries.push({id:75,name:'nixcache-plan-attempt-1'});
  await assert.rejects(read(api));
  deliveries.pop();
  interruptedJobs[3].conclusion='success';
  await assert.rejects(read(api));
  interruptedJobs[3].conclusion='skipped';
  api.runs[1].run_attempt=2;
  await assert.rejects(read(api));
  api.runs[1].run_attempt=1;
  api.runs[1].triggering_actor={login:'other'};
  await assert.rejects(read(api));
  for (const patch of [{source_run:''},{source_attempt:''},{source_attempt:'2'},{proof:'a'.repeat(64)},
    {evidence_id:'40'},{source_run:'105'}])
    await assert.rejects(admit(api.get,workflow,{...inputs,...patch}));
  for (const change of [
    a=>a.runs[0].conclusion='success', a=>a.runs[0].head_sha='c'.repeat(40), a=>a.runs[0].run_attempt=2,
    a=>a.runs.push({...run,id:102}), a=>a.jobs[0].conclusion='failure', a=>a.jobs[0].steps.pop(),
    a=>a.jobs[3].conclusion='success', a=>a.artifacts[0].expired=true,
    a=>a.artifacts[0].workflow_run.id=99, a=>a.artifacts.push({...a.artifacts[0],id:90}),
    a=>a.artifacts.push({...a.artifacts[0],id:90,name:'nixcache-plan-attempt-1'}),
  ]) {
    const invalid=interrupted();
    change(invalid);
    await assert.rejects(read(invalid));
  }
});

import { execute } from '../cutover/flow/local.mjs';
import { github } from '../cutover/flow/github.mjs';

test('云端迁移无需本机读取，接续拒绝无显式凭据或被替换的发行工具',async t=>{
  assert.throws(()=>github(''));
  const api=apiFixture(), sent=[];
  api.dispatch=async inputs=>sent.push(inputs);
  await execute(api,['migrate']);
  assert.deepEqual(sent,[{operation:'migrate'}]);
  const downloads=[];
  t.mock.method(globalThis,'fetch',async url=>{
    downloads.push(url);
    return new Response('forged binary');
  });
  await assert.rejects(execute(api,['resume','101','1','40'],()=>now),{code:'ERR_ASSERTION'});
  assert.deepEqual(downloads,['https://github.com/ZihanType/nixcache-oci/releases/download/bin-863b2a54be718463b17ce33ffba81374d0950936/nixcache-aarch64-darwin']);
  await assert.rejects(execute(api,['cleanup','101','1','40','yes']));
  assert.deepEqual(sent,[{operation:'migrate'}]);
});

test('本机可只交付原导入运行与首次尝试发起云端接续，不接收目标或清理证明',async()=>{
  const api=apiFixture(), sent=[];
  api.dispatch=async inputs=>sent.push(inputs);
  await execute(api,['migrate','101','1']);
  for (const tail of [['101'],['101','2'],['0101','1'],['101','1','40'],['','']])
    await assert.rejects(execute(api,['migrate',...tail]));
  assert.deepEqual(sent,[{operation:'migrate',source_run:'101',source_attempt:'1'}]);
});

import { publish, authorize } from '../cutover/flow/cloud.mjs';

test('统一发布前拒绝任一旧尝试或部分回执，发布后拒绝历史重放/增量验收',()=>{
  const complete={SYSTEMS:systems.join(','),ATTEMPTS:JSON.stringify({[linux]:1,[darwin]:1}),
    ROUND:'1',INPUT_ATTEMPT:'1',COMPLETE:'true',GITHUB_RUN_ATTEMPT:'1'};
  publish(complete,'receipts');
  const committed={...complete,OPERATION:'commit',LEVEL:'full',FAILED:'false'};
  publish(committed,'commit');
  for (const patch of [{SYSTEMS:linux},{ATTEMPTS:'{}'},{ROUND:'2'},{INPUT_ATTEMPT:'2'},{COMPLETE:'false'}])
    assert.throws(()=>publish({...complete,...patch},'receipts'));
  for (const patch of [{OPERATION:'recover'},{FAILED:'true'},{LEVEL:'incremental'}])
    assert.throws(()=>publish({...committed,...patch},'commit'));
});

test('清理入口逐一认证原始附件，证明只能交给对照真实归档核验的删除程序',async()=>{
  const api=apiFixture(), args=fixture(), record=evidence(args);
  const calls=[];
  const env={...workflow,NIXCACHE_TOOL_SHA:profile.toolSha};
  const material={mapping:args.mapping,snapshot:args.plan,evidence:record};
  const files={...attachments,evidence:Buffer.from('evidence encrypted')};
  const report={deleted:1001,absent:0,remaining:1378,noVersion:0,unowned:1};
  const access={
    async read(name,artifact,identity) {
      assert.equal(identity.run,'101');
      return {json:material[name],sealed:files[name]};
    },
    async cleanup(...args) {calls.push(args);return report},
  };
  assert.deepEqual(await authorize(api.get,env,request,access,()=>now),report);
  assert.deepEqual(calls,[[identity,publicKey,request]]);
  for (const invalid of [{indexDigest:hash('changed')},{input:'wrong'},{publicKey:'wrong'},{privateCount:6}]) {
    material.evidence={...record,...invalid};
    await assert.rejects(authorize(api.get,env,request,access,()=>now));
  }
  material.evidence=record;
  files.snapshot=Buffer.from('different ciphertext');
  await assert.rejects(authorize(api.get,env,request,access,()=>now));
  assert.equal(calls.length,1);
  files.snapshot=attachments.snapshot;
  for (const patch of [{deleted:0},{remaining:-1},{remaining:null},{absent:1.5}]) {
    access.cleanup=async()=>({...report,...patch});
    await assert.rejects(authorize(api.get,env,request,access,()=>now));
  }
  access.cleanup=async()=>{throw new Error('清理中断')};
  await assert.rejects(authorize(api.get,env,request,access,()=>now),/清理中断/);
  const done={...report,remaining:0,deleted:0,absent:2379};
  access.cleanup=async()=>done;
  assert.deepEqual(await authorize(api.get,env,request,access,()=>now),done);
});
