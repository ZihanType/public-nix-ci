// 本机仅允许两种命令。绝不向个人代理交付 Actions 派发令牌，不启用交互式凭据回退。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, profile, systems, validate } from './evidence.mjs';
import { downloadTimeoutMs, github, head, requestFields, source } from './github.mjs';

// CLI 的复制命令和代理首次拉取索引均可能访问远端，沿用整件下载预算。
// 回环状态只读本机内存，十秒无响应即停。就绪文件每秒最多查二十次，不阻塞授权失败退出。
const commandTimeoutMs = downloadTimeoutMs;
const readyTimeoutMs = downloadTimeoutMs;
const statusTimeoutMs = 10_000;
const readyPollMs = 50;

// 从空的 HOME 开始，既不复用本机的二进制缓存，也不继承 CI 令牌、替代源或写入配置。
function environment(home) {
  return {PATH:process.env.PATH, HOME:home, TMPDIR:home, XDG_CACHE_HOME:join(home,'.cache'),
    NIX_REMOTE:'local?root='+join(home,'store'), NIX_USER_CONF_FILES:'/dev/null',
    NIX_CONFIG:'experimental-features = nix-command flakes\nsubstituters =\nmin-free = 0\n'};
}

function run(binary,args,env) {
  return execFileSync(binary,args,{env,stdio:['ignore','pipe','pipe'],timeout:commandTimeoutMs});
}

async function binary(api,original,dir) {
  const path=join(dir,'nixcache');
  let data;
  if (profile.drill) {
    data=await api.download(original.binary,dir,'nixcache');
  } else {
    // 正式切换时将已验证的 Apple Silicon 发行摘要和工具源码一并固定在受审配置。
    assert.match(profile.darwinDigest,/^sha256:[a-f0-9]{64}$/);
    const url='https://github.com/ZihanType/nixcache-oci/releases/download/bin-'+profile.toolSha+'/nixcache-aarch64-darwin';
    const res=await fetch(url,{signal:AbortSignal.timeout(downloadTimeoutMs)});
    assert.ok(res.ok);
    data=Buffer.from(await res.arrayBuffer());
    assert.equal(digest(data),profile.darwinDigest);
  }
  writeFileSync(path,data,{flag:'wx',mode:0o700});
  assert.equal(run(path,['--version'],environment(dir)).toString().trim(),'nixcache '+profile.version);
  return path;
}

export async function execute(api,args,now=Date.now,registry='ghcr.io') {
  if (args[0]==='migrate') {
    const [operation,source_run,source_attempt]=args;
    assert.ok(args.length===1 || args.length===3 && source_run && source_attempt);
    const inputs=args.length===1?{operation}:{operation,source_run,source_attempt};
    requestFields(inputs);
    await head(api.get);
    return api.dispatch(inputs);
  }
  assert.ok(args.length===4 && args[0]==='resume');
  const [,source_run,source_attempt,evidence_id]=args;
  const refs={source_run,source_attempt,evidence_id};
  const original=await source(api.get,refs,now());
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'nixcache-cutover-'));
  try {
    const cli=await binary(api,original,dir);
    const sealed=await api.download(original.evidence,dir,'evidence.enc');
    const file=join(dir,'evidence.enc');
    writeFileSync(file,sealed,{flag:'wx',mode:0o600});
    const record=JSON.parse(run(cli,['artifact','decrypt',file,'--non-interactive'],environment(dir)));
    validate(record,original.identity,now());
    const bodies=[];
    for (const system of systems) bodies.push(await download(cli,record,system,dir,registry));
    assert.notEqual(bodies[0].toString().split('\n')[1],bodies[1].toString().split('\n')[1]);
    // 两份带随机值的完整正文按 Linux、Darwin 排列。云端必须从原归档独立重算。
    const proof=createHmac('sha256',Buffer.concat(bodies))
      .update('nixcache-cleanup-v1\n'+evidence_id+'\n'+digest(sealed)+'\n').digest('hex');
    assert.deepEqual(await source(api.get,refs,now()),original);
    validate(record,original.identity,now());
    await api.dispatch({operation:'cleanup',...refs,proof});
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}

if (import.meta.main) {
  try {
    await execute(github(process.env.NIXCACHE_DISPATCH_TOKEN),process.argv.slice(2));
    console.log('已派发，请在受信工作流中核对本轮结果。');
  } catch {
    console.error('派发未确认。请核实显式 API 权限、运行与附件、工具版本和静默读取授权，保留原证据后再接续。');
    process.exitCode=1;
  }
}

async function download(cli,record,system,dir,registry) {
  const home=mkdtempSync(join(dir,system+'-'));
  const env=environment(home), ready=join(home,'ready');
  const socket=createServer();
  socket.listen(0,'127.0.0.1');
  await once(socket,'listening');
  const {port}=socket.address();
  socket.close();
  await once(socket,'close');
  const proxy=spawn(cli,['proxy','--personal','--non-interactive','--repo',record.repo,
    '--trusted-key',record.publicKey,'--snapshot-digest',record.indexDigest,'--segments','memory',
    '--upstream','','--ready-file',ready,'--port',String(port)],{env,stdio:'ignore'});
  const exited=once(proxy,'close').catch(()=>{});
  try {
    // 授权失败或端口冲突立即退出。只给正常的远端初始化预留两分钟。
    const until=Date.now()+readyTimeoutMs;
    while (!existsSync(ready)) {
      assert.ok(proxy.pid && proxy.exitCode===null && proxy.signalCode===null && Date.now()<until);
      await delay(readyPollMs);
    }
    const netrc=join(home,'.cache/nixcache-proxy',record.repo,'local-'+port+'.netrc');
    assert.equal(statSync(netrc).mode&0o777,0o600);
    const [,password]=readFileSync(netrc,'utf8').match(/^machine 127\.0\.0\.1 login nixcache password (\S+)\n$/);
    const url='http://127.0.0.1:'+port;
    async function traffic() {
      const res=await fetch(url+'/_status',{redirect:'error',signal:AbortSignal.timeout(statusTimeoutMs),
        headers:{Authorization:'Basic '+Buffer.from('nixcache:'+password).toString('base64')}});
      assert.ok(res.ok);
      const status=await res.json();
      assert.equal(status.registry,registry);
      assert.equal(status.repo,record.repo);
      assert.equal(status.snapshot_digest,record.indexDigest);
      assert.deepEqual(status.upstream,[]);
      assert.ok(status.remote_connected===true && status.integrity_error===false && status.remote_error===null);
      assert.ok(Number.isSafeInteger(status.nar_bytes));
      return status.nar_bytes;
    }
    assert.equal(await traffic(),0);
    const {path,size}=record.probes[system];
    const nix=(...args)=>run('nix',['--option','netrc-file',netrc,'--option','trusted-public-keys',record.publicKey,...args],env);
    nix('copy','--from',url+'/private','--to',env.NIX_REMOTE,path);
    assert.ok(await traffic()>=size);
    nix('store','verify','--sigs-needed','1',path);
    const info=JSON.parse(nix('path-info','--json','--sigs',path))[path];
    assert.deepEqual(info.references,[]);
    assert.ok(info.signatures.some(sig=>sig.startsWith(record.publicKey.split(':')[0]+':')));
    const file=join(home,'store',path);
    assert.ok(statSync(file).isFile());
    const body=readFileSync(file);
    const header=system+' '+record.run+'.'+record.attempt+'\n';
    assert.equal(body.length,header.length+65); // 32 字节随机数的十六进制表示及换行。
    assert.equal(body.subarray(0,header.length).toString(),header);
    assert.match(body.subarray(header.length).toString(),/^[a-f0-9]{64}\n$/);
    return body;
  } finally {
    proxy.kill('SIGKILL');
    await exited;
  }
}
