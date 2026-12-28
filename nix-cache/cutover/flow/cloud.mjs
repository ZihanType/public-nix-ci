// 协调两次独立运行。明文仅留在 Runner 私有目录，异常和外部命令 stderr 不能暴露路径或摘要。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { both, evidence, maxAge, number, profile, systems, target } from './evidence.mjs';
import { admit, github, importPlan, source } from './github.mjs';

export function publish(env,stage) {
  both(env.SYSTEMS.split(','));
  const attempts=JSON.parse(env.ATTEMPTS);
  both(Object.keys(attempts));
  for (const system of systems) assert.equal(attempts[system],number(env.GITHUB_RUN_ATTEMPT));
  assert.equal(env.ROUND,env.GITHUB_RUN_ATTEMPT);
  assert.equal(env.INPUT_ATTEMPT,env.GITHUB_RUN_ATTEMPT);
  assert.equal(env.COMPLETE,'true');
  if (stage==='commit') {
    assert.equal(env.OPERATION,'commit');
    assert.equal(env.FAILED,'false');
    assert.equal(env.LEVEL,'full');
  } else assert.equal(stage,'receipts');
}

export async function authorize(get,env,inputs,access,now=Date.now) {
  await admit(get,env,inputs);
  assert.equal(env.NIXCACHE_TOOL_SHA,profile.toolSha);
  assert.equal(inputs.operation,'cleanup');
  const original=await source(get,inputs,now());
  const {identity}=original;
  const read=name=>access.read(name,original[name],identity);
  const {json:record}=await read('evidence');
  const mapping=await read('mapping'), snapshot=await read('snapshot');
  const {publicKey}=record;
  assert.deepEqual(record,evidence({identity,publicKey,mapping:mapping.json,plan:snapshot.json,now:now(),
    attachments:{mapping:mapping.sealed,snapshot:snapshot.sealed}}));
  assert.deepEqual(await source(get,inputs,now()),original);
  // 下层按原快照实读两份归档，并以正文重算 HMAC，才允许进入逐批删除。
  const report=await access.cleanup(identity,publicKey,inputs);
  for (const key of ['deleted','absent','remaining','noVersion','unowned'])
    assert.ok(Number.isSafeInteger(report[key]) && report[key]>=0);
  assert.ok(report.remaining===0 || report.deleted>0);
  return report;
}

function cleanupAccess(api,dir,env) {
  const cli=join(dir,'nixcache-cutover');
  const run=(identity,op,args,extra={})=>{
    return execFileSync(cli,[op,'--source-run',identity.run,'--source-attempt',identity.attempt,...args],{
      cwd:dir,env:{...env,NIXCACHE_REPO:target(identity),CUTOVER_NONCE:identity.nonce,
        NIXCACHE_PUBLIC_KEY:profile.publicKey,CUTOVER_SOURCE_SHA:identity.sha,...extra},stdio:['ignore','pipe','pipe'],
    });
  };
  return {
    async read(name,artifact,identity) {
      const input=name+'.enc',output=name+'.json';
      const sealed=await api.download(artifact,dir,input);
      writeFileSync(join(dir,input),sealed,{flag:'wx',mode:0o600});
      run(identity,'open-repair',['--purpose',name==='snapshot'?'snapshot':'diagnostic',
        ...name==='evidence'?['--verification-attempt',identity.verificationAttempt]:[],
        '--input',input,'--output',output]);
      return {sealed,json:JSON.parse(readFileSync(join(dir,output)))};
    },
    cleanup(identity,publicKey,inputs) {
      const report=run(identity,'cleanup',['--mapping','mapping.enc','--snapshot','snapshot.enc','--evidence','evidence.enc',
        '--verification-attempt',identity.verificationAttempt,
        '--progress',join(dir,'progress.enc'),'--evidence-id',inputs.evidence_id,'--proof',inputs.proof],
        {NIXCACHE_PUBLIC_KEY:publicKey});
      return JSON.parse(report);
    },
  };
}

async function main(command,env) {
  if (command==='evidence') number(env.GITHUB_RUN_ATTEMPT);
  else assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
  assert.equal(env.NIXCACHE_TOOL_SHA,profile.toolSha);
  if (['receipts','commit'].includes(command)) return publish(env,command);
  const dir=join(env.RUNNER_TEMP,'cutover');
  const output=(key,value)=>appendFileSync(env.GITHUB_OUTPUT,key+'='+value+'\n');
  const {GITHUB_RUN_ID:run,GITHUB_RUN_ATTEMPT:attempt,GITHUB_SHA:sha,NIXCACHE_PUBLIC_KEY:publicKey}=env;
  if (command==='gate' || command==='cleanup' || command==='resume') {
    const api=github(env.GH_TOKEN);
    const inputs=JSON.parse(env.CUTOVER_INPUTS);
    if (command==='cleanup') {
      const report=await authorize(api.get,env,inputs,cleanupAccess(api,dir,env));
      appendFileSync(env.GITHUB_STEP_SUMMARY,
        '本段删除 '+report.deleted+'，先前已缺失 '+report.absent+'，剩余 '+report.remaining+
        '，无可删版本 '+report.noVersion+'，归属未明 '+report.unowned+'。\n');
      output('more',report.remaining>0);
      return;
    }
    await admit(api.get,env,inputs);
    if (command==='resume') {
      assert.equal(env.NIXCACHE_REPO,profile.repo);
      assert.equal(publicKey,profile.publicKey);
      const plan=await importPlan(api.get,inputs,run);
      const bytes=await api.download(plan.artifact,dir,plan.snapshot?'mapping.enc':'plan.enc');
      const snapshot=plan.snapshot && await api.download(plan.snapshot,dir,'snapshot.enc');
      assert.deepEqual(await importPlan(api.get,inputs,run),plan);
      writeFileSync(join(dir,'original.enc'),bytes,{flag:'wx',mode:0o600});
      if (snapshot) writeFileSync(join(dir,'previous.enc'),snapshot,{flag:'wx',mode:0o600});
      execFileSync(join(dir,'nixcache-cutover'),['resume','--source-run',inputs.source_run,
        '--source-attempt','1','--input','original.enc','--output','mapping.enc',
        ...snapshot?['--snapshot','previous.enc']:[],
        ...plan.recoverPause?['--recover-pause']:[]],
        {cwd:dir,env:{...env,CUTOVER_SOURCE_SHA:plan.artifact.workflow_run.head_sha},stdio:['ignore','pipe','pipe']});
      return;
    }
    if (inputs.operation==='migrate') {
      if (inputs.source_run) await importPlan(api.get,inputs,run);
      const nonce=profile.drill?randomBytes(16).toString('hex'):'production';
      output('nonce',nonce);
      output('repo',target({run,attempt,nonce}));
    } else await source(api.get,inputs);
    return;
  }
  const identity={run,attempt:'1',verificationAttempt:attempt,sha,nonce:env.CUTOVER_NONCE};
  const repo=target(identity);
  assert.equal(repo,env.NIXCACHE_REPO);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const exec=(bin,...args)=>execFileSync(bin,args,{cwd:dir,env,stdio:['ignore','pipe','pipe']});
  const seal=(name,record)=>{
    const file=join(dir,name+'.json');
    writeFileSync(file,JSON.stringify(record),{mode:0o600,flag:'wx'});
    exec('nixcache','artifact','seal','diagnostic',file,name+'.enc');
    unlinkSync(file);
  };
  const open=name=>{
    const file=join(dir,name+'.json');
    exec('nixcache','artifact','open',name==='snapshot'?'snapshot':'diagnostic',name+'.enc',file);
    return JSON.parse(readFileSync(file));
  };
  if (command==='evidence') {
    const mapping=open('mapping'),plan=open('snapshot');
    const raw=name=>readFileSync(join(dir,name+'.enc'));
    const record=evidence({identity,publicKey,mapping,plan,attachments:{mapping:raw('mapping'),snapshot:raw('snapshot')}});
    seal('evidence',record);
    output('until',new Date(Date.parse(record.frozenAt)+maxAge).toISOString());
    return;
  }
  assert.ok(profile.drill);
  const signing={kind:'drill-signing',...identity,repo,toolSha:profile.toolSha};
  if (command==='keys') {
    exec('nix-store','--generate-binary-cache-key','drill-1','secret','public');
    const key=readFileSync(join(dir,'secret'),'utf8').trim();
    const trusted=readFileSync(join(dir,'public'),'utf8').trim();
    seal('signing',{...signing,key,publicKey:trusted});
    unlinkSync(join(dir,'secret'));
    output('public-key',trusted);
    return;
  }
  assert.equal(command,'signing');
  const {key,...scope}=open('signing');
  unlinkSync(join(dir,'signing.json'));
  assert.deepEqual(scope,{...signing,publicKey});
  assert.match(key,/^drill-1:[A-Za-z0-9+/]{86}==$/);
  // 作业内的私钥始终位于私有目录，既不经过日志命令，也不进入步骤输出。
  writeFileSync(join(dir,'signing.key'),key,{flag:'wx',mode:0o600});
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const env={...process.env};
    delete env.NIXCACHE_SYSTEM;
    delete env.NIXCACHE_INPUT_ID;
    await main(process.argv[2],env);
  } catch {
    console.error('::error::无法核对本次派发、原始材料或读取证明，已停止本次操作。');
    process.exitCode=1;
  }
}
