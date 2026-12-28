// 只由 test.py 在隔离目录调用。Actions API 为本地固定响应，探针和签名均来自回环原件。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { digest, profile, systems } from './evidence.mjs';
import { execute } from './local.mjs';

if (!profile.drill) throw new Error('回环测试只能在隔离演练目录中执行');
const [indexDigest,body,command,binary]=process.argv.slice(2);
const {NIXCACHE_PUBLIC_KEY:publicKey,NIXCACHE_REPO:repo,NIXCACHE_TEST_GHCR_PORT:port}=process.env;
const nonce=repo.slice(-32),sha=process.env.GITHUB_SHA || 'a'.repeat(40),attempt='1',run='321';
const now=Date.now();
if (command==='seal') {
  writeFileSync('evidence.json',JSON.stringify({...profile,publicKey,repo,nonce,sha,attempt,verificationAttempt:attempt,run,indexDigest,
    operation:'migrate',kind:'evidence',level:'full',probes:JSON.parse(body),input:sha+'-'+'0'.repeat(64),
    frozenAt:new Date(now).toISOString(),privateCount:5,backupDigest:digest('backup'),
    importDigest:digest('import'),baselineDigest:digest('import'),mappingDigest:digest('mapping'),snapshotDigest:digest('snapshot')}));
  execFileSync(binary,['artifact','seal','diagnostic','evidence.json','evidence.enc']);
} else {
  const item={id:321,run_attempt:1,actor:{login:'ZihanType'},triggering_actor:{login:'ZihanType'},
    head_branch:profile.branch,repository:{full_name:profile.repository},head_repository:{full_name:profile.repository},
    head_sha:sha,path:profile.workflow,event:'workflow_dispatch',display_title:'cutover migrate',
    conclusion:'success',status:'completed',created_at:new Date(now-60000).toISOString()};
  const jobs=[
    ['导入全部旧路径','保存加密映射'], ...systems.map(s=>['Build '+s,'已保存完整构建回执']),
    ['核对平台回执并统一发布','确认本轮原子提交'],['按原始快照验收缓存','全平台完整验收通过 · GHCR','保存清理证据'],
    ['编译 aarch64-darwin 候选工具','交付同轮候选工具'],
  ].map(([name,...steps],i)=>({name,run_id:321,id:i+1,run_attempt:1,status:'completed',conclusion:'success',
    steps:steps.map(name=>({name,conclusion:'success'}))}));
  const artifacts=['cutover-evidence-1-'+nonce,'cutover-mapping-1','nixcache-snapshot-attempt-1',
    'nixcache-cli-aarch64-darwin-attempt-1'].map((name,i)=>({id:40+i,name,expired:false,
      expires_at:new Date(now+60000).toISOString(),digest:digest('archive'),workflow_run:{id:321,head_sha:sha}}));
  await execute({
    async get(path) {
      if (path.startsWith('commits/')) return {sha};
      if (path==='actions/runs/321') return item;
      if (path.includes('/jobs?')) return {total_count:jobs.length,jobs};
      if (path.includes('/artifacts?')) return {total_count:artifacts.length,artifacts};
      return {total_count:1,workflow_runs:[item]};
    },
    async download(_,dir,member) {return readFileSync(member==='nixcache'?'wrap':member)},
    async dispatch(request) {writeFileSync('dispatch',JSON.stringify(request),{flag:'wx'})},
  },['resume','321','1','40'],Date.now,'127.0.0.1:'+port);
}
