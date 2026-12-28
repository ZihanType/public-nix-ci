// 两个入口都从 GitHub 回查身份。客户端只接受显式提供的 API 凭据，不启动 gh、Git 或凭据助手。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, maxAge, number, profile, systems, target } from './evidence.mjs';

// 本机接续按单次请求计时。元数据是小响应，给半分钟。附件和发行工具需传输完整二进制，预留四倍。
const apiTimeoutMs = 30_000;
export const downloadTimeoutMs = 4 * apiTimeoutMs;
const workflows = 'actions/workflows/backup-nix-cache.yml';
const owner = profile.repository.split('/')[0];

export function github(token) {
  assert.ok(token?.trim());
  const send = (path,init={})=>fetch('https://api.github.com/repos/'+profile.repository+'/'+path,{
    headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json'},
    redirect:'manual',signal:AbortSignal.timeout(apiTimeoutMs),...init,
  });
  return {
    async get(path) {
      const response=await send(path);
      assert.equal(response.status,200);
      return response.json();
    },
    async dispatch(inputs) {
      const response=await send(workflows+'/dispatches',{method:'POST',body:JSON.stringify({ref:profile.branch,inputs})});
      assert.ok(response.status===204 || response.status===200);
    },
    async download(artifact,dir,member) {
      const response = await send('actions/artifacts/'+artifact.id+'/zip');
      assert.equal(response.status,302);
      // 临时签名 URL 不携带 GitHub 授权头。只按固定文件名读取，不在目录中展开任意归档路径。
      const url=new URL(response.headers.get('location'));
      assert.equal(url.protocol,'https:');
      const zip=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(downloadTimeoutMs)});
      assert.equal(zip.status,200);
      const data=Buffer.from(await zip.arrayBuffer());
      assert.equal(digest(data),artifact.digest);
      const archive=join(dir,artifact.id+'.zip');
      writeFileSync(archive,data,{flag:'wx',mode:0o600});
      // 清理材料仅含一份原件。256 MiB 对应可接受的单个解压文件上限。
      const unzip=(...args)=>execFileSync('unzip',args,{env:{PATH:process.env.PATH},stdio:['ignore','pipe','pipe'],maxBuffer:256*1024*1024});
      assert.equal(unzip('-Z1',archive).toString().trim(),member);
      return unzip('-p',archive,member);
    },
  };
}

async function list(get,path,key) {
  const rows=[], seen=new Set();
  let count;
  for (let page=1; ; page++) {
    const response=await get(path+(path.includes('?')?'&':'?')+'per_page=100&page='+page);
    count ??= response.total_count;
    assert.ok(Number.isSafeInteger(count) && count>=0 && response.total_count===count);
    const values=response[key];
    assert.ok(Array.isArray(values) && (values.length || count===0));
    for (const row of values) {
      assert.ok(Number.isSafeInteger(row.id) && row.id>0 && !seen.has(row.id));
      seen.add(row.id);
      rows.push(row);
    }
    assert.ok(rows.length<=count);
    if (rows.length===count) return rows;
  }
}

export async function head(get) {
  const {sha}=await get('commits/'+encodeURIComponent(profile.branch));
  assert.match(sha,/^[a-f0-9]{40}$/);
  return sha;
}

// 只承认现有三项自动更新的单文件提交。逐笔沿唯一父提交回溯，不能用合并或事后回退掩盖中间的代码改动。
const generated=new Set(['update-chromium-extensions/extensions.lock','update-snipaste/snipaste.json','update-wechat/wechat.json']);
async function verifiedHeads(get,original) {
  assert.match(original,/^[a-f0-9]{40}$/);
  let tip=await head(get);
  const chain=new Set([tip]);
  while (tip!==original) {
    // 两天内三项定时作业共 16 轮。给每轮最多四笔更新留出请求预算，超出时停止接续。
    assert.ok(!profile.drill && chain.size<=64);
    const item=await get('commits/'+tip);
    assert.equal(item.sha,tip);
    assert.equal(item.author.login,'github-actions[bot]');
    assert.equal(item.committer.login,'github-actions[bot]');
    assert.equal(item.files.length,1);
    assert.equal(item.files[0].status,'modified');
    assert.ok(generated.has(item.files[0].filename));
    assert.equal(item.parents.length,1);
    tip=item.parents[0].sha;
    assert.match(tip,/^[a-f0-9]{40}$/);
    assert.ok(!chain.has(tip));
    chain.add(tip);
  }
  return chain;
}

export function requestFields(inputs) {
  const {operation,source_run,source_attempt,evidence_id,proof}=inputs;
  assert.ok(Object.keys(inputs).every(k=>['operation','source_run','source_attempt','evidence_id','proof'].includes(k)));
  if (operation==='migrate') {
    assert.ok([evidence_id,proof].every(v=>v==null || v===''));
    if ([source_run,source_attempt].every(v=>v==null || v==='')) return;
    assert.ok(!profile.drill);
  } else {
    assert.equal(operation,'cleanup');
    number(evidence_id);
    assert.match(proof,/^[a-f0-9]{64}$/);
  }
  number(source_run);
  if (operation==='migrate' || profile.drill) assert.equal(source_attempt,'1');
  else number(source_attempt);
}

export async function admit(get,env,inputs) {
  const ref = 'refs/heads/'+profile.branch;
  requestFields(inputs);
  const current=number(env.GITHUB_RUN_ID);
  if (inputs.source_run) assert.ok(number(inputs.source_run)<current);
  assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch');
  assert.equal(env.GITHUB_REPOSITORY,profile.repository);
  assert.equal(env.GITHUB_ACTOR,owner);
  assert.equal(env.GITHUB_TRIGGERING_ACTOR,owner);
  assert.equal(env.GITHUB_REF,ref);
  assert.equal(env.GITHUB_WORKFLOW_REF,profile.repository+'/'+profile.workflow+'@'+ref);
  // 重做清理使用一次新的派发，禁止重跑跳过曾经成功的入口检查。
  assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
  if (!profile.drill) {
    assert.equal(env.NIXCACHE_ROLLOUT,'disabled');
    if (inputs.operation==='migrate') assert.equal(env.NIXCACHE_GHCR_ROLLOUT,'disabled');
  }
  const trusted=await verifiedHeads(get,env.GITHUB_SHA);
  // 清理期间同一版定时任务可以在整轮写锁之后排队。旧恢复及修复派发必须排空。
  function drained(row) {
    if (String(row.id)===env.GITHUB_RUN_ID) return true;
    if (typeof row.path!=='string') return false;
    if (!row.path.includes('nix-cache')) return true;
    return inputs.operation==='cleanup' && trusted.has(row.head_sha) && row.head_branch===profile.branch &&
      ['pending','queued','waiting','requested'].includes(row.status) && row.event==='schedule' &&
      /^\.github\/workflows\/(build|gc|report)-nix-cache\.yml$/.test(row.path);
  }
  for (const status of ['in_progress','queued','waiting','pending','requested']) {
    const rows=await list(get,'actions/runs?status='+status,'workflow_runs');
    assert.ok(rows.every(drained));
  }
}

function only(rows,predicate) {
  const found=rows.filter(predicate);
  assert.equal(found.length,1);
  return found[0];
}

async function migration(get,{source_run,source_attempt,operation},now,checkLater=true) {
  const run=number(source_run);
  const prefix='actions/runs/'+run;
  const item=await get(prefix);
  // 重新构建指定首次构建尝试，另从成功运行核实最新验收。清理必须精确指定该验收尝试。
  const attempt=operation==='migrate' && item.conclusion==='success'?
    number(String(item.run_attempt)):number(source_attempt);
  if (profile.drill) assert.equal(attempt,1);
  const sha=item.head_sha;
  assert.equal(item.id,run);
  assert.equal(item.run_attempt,attempt);
  assert.equal(item.repository.full_name,profile.repository);
  assert.equal(item.head_repository.full_name,profile.repository);
  assert.equal(item.path,profile.workflow);
  assert.equal(item.event,'workflow_dispatch');
  assert.equal(item.head_branch,profile.branch);
  await verifiedHeads(get,sha);
  assert.equal(item.actor.login,owner);
  assert.equal(item.triggering_actor.login,owner);
  assert.equal(item.display_title,'cutover migrate');
  assert.equal(item.status,'completed');
  const created=Date.parse(item.created_at);
  assert.ok(created<=now && now-created<2*maxAge);
  const query = new URLSearchParams({branch:profile.branch,event:'workflow_dispatch',created:'>='+item.created_at});
  const runs=checkLater ? await list(get,workflows+'/runs?'+query,'workflow_runs') : [];
  if (checkLater) assert.ok(runs.some(r=>r.id===run));
  // 写入与双平台构建只可能来自首次尝试。独立复验仅使用本次只读作业的结论。
  const jobs=n=>list(get,prefix+'/attempts/'+n+'/jobs','jobs');
  const first=await jobs(1);
  const latest=attempt===1?first:await jobs(attempt);
  const verify='按原始快照验收缓存';
  function completed(name,n=1) {
    const job=only(n===1?first:latest,j=>j.name===name);
    assert.equal(job.run_id,run);
    assert.equal(job.run_attempt,n);
    assert.equal(job.status,'completed');
    return job;
  }
  function passed(name,...steps) {
    const job=completed(name,name===verify?attempt:1);
    if (name===verify && attempt>1) assert.ok(interrupted(completed(verify).conclusion));
    assert.equal(job.conclusion,'success');
    for (const title of steps) assert.equal(only(job.steps,s=>s.name===title).conclusion,'success');
  }
  const artifacts=await list(get,prefix+'/artifacts','artifacts');
  function byName(match) {
    const artifact=only(artifacts,a=>match(a.name));
    assert.equal(artifact.workflow_run.id,run);
    assert.equal(artifact.workflow_run.head_sha,sha);
    assert.ok(artifact.expired===false && Date.parse(artifact.expires_at)>now);
    assert.match(artifact.digest,/^sha256:[a-f0-9]{64}$/);
    return artifact;
  }
  return {sha,attempt,conclusion:item.conclusion,later:runs.filter(r=>r.id>run),completed,passed,artifacts,byName};
}

const interrupted=result=>result==='failure' || result==='cancelled';

function unpublished({conclusion,completed,artifacts}) {
  assert.ok(interrupted(conclusion));
  const publication=completed('核对平台回执并统一发布');
  if (publication.conclusion!=='skipped') {
    assert.equal(publication.conclusion,'cancelled');
    assert.equal(only(publication.steps,s=>s.name==='统一提交本轮生产索引与账本').conclusion,'skipped');
  }
  assert.ok(!artifacts.some(a=>/^nixcache-(plan|snapshot)-attempt-/.test(a.name)));
}

// 中断只复用首轮计划，已验收的运行只恢复归属，时间与当前生产摘要交由一次性程序复核。
export async function importPlan(get,inputs,currentRun,now=Date.now()) {
  requestFields(inputs);
  assert.equal(inputs.operation,'migrate');
  const current=number(currentRun);
  assert.ok(number(inputs.source_run)<current);
  const original=await migration(get,inputs,now);
  const {attempt,later,completed,byName}=original;
  const rebuild=original.conclusion==='success';
  for (const row of later) {
    if (row.id===current) continue;
    if (rebuild && row.id<current && row.display_title==='cutover cleanup' && row.status==='completed') continue;
    assert.ok(row.id<current && row.display_title==='cutover migrate' && interrupted(row.conclusion));
    unpublished(await migration(get,{source_run:String(row.id),source_attempt:'1'},now,false));
  }
  if (rebuild) {
    const {mapping,snapshot}=verified(original,inputs);
    return {artifact:mapping,snapshot};
  }
  unpublished(original);
  const job=completed('导入全部旧路径');
  const step=title=>only(job.steps,s=>s.name===title).conclusion;
  assert.equal(step('先交付加密计划'),'success');
  const commit=step('条件提交并回读导入结果'), saved=step('保存加密映射');
  if (interrupted(commit)) {
    assert.ok(interrupted(job.conclusion) && saved==='skipped');
  } else {
    assert.equal(commit,'success');
    assert.ok(job.conclusion==='success' && saved==='success' ||
      interrupted(job.conclusion) && (interrupted(saved) || saved==='skipped'));
  }
  return {artifact:byName(name=>name==='cutover-plan-'+attempt),recoverPause:interrupted(commit)};
}

export async function source(get,{source_run,source_attempt,evidence_id},now=Date.now()) {
  const original=await migration(get,{source_run,source_attempt},now);
  assert.ok(original.later.every(r=>r.display_title==='cutover cleanup'));
  const result=verified(original,{source_run,source_attempt});
  assert.equal(result.evidence.id,number(evidence_id));
  return result;
}

function verified({sha,attempt,conclusion,passed,byName},{source_run}) {
  assert.equal(conclusion,'success');
  passed('导入全部旧路径','保存加密映射');
  for (const s of systems) passed('Build '+s,'已保存完整构建回执');
  passed('核对平台回执并统一发布','确认本轮原子提交');
  passed('按原始快照验收缓存','全平台完整验收通过 · GHCR','保存清理证据');
  const pattern='cutover-evidence-'+attempt+'-';
  const evidence=byName(name=>name.startsWith(pattern));
  const identity={run:source_run,attempt:'1',verificationAttempt:String(attempt),nonce:evidence.name.slice(pattern.length),sha};
  target(identity);
  const mapping=byName(name=>name==='cutover-mapping-1');
  const snapshot=byName(name=>name==='nixcache-snapshot-attempt-1');
  let binary;
  if (profile.drill) {
    passed('编译 aarch64-darwin 候选工具','交付同轮候选工具');
    binary=byName(name=>name==='nixcache-cli-aarch64-darwin-attempt-'+attempt);
  }
  return {identity,evidence,mapping,snapshot,binary};
}
