// 使用假的 Cloudflare 接口运行配置脚本，锁定无 KV 资源依赖及部署目录隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

for(const existing of [true,false]) test(existing?'复用子域名生成无 KV 配置，保留离线缓存':'首次配置子域名不创建 KV 资源',()=>{
  const directory=mkdtempSync(join(tmpdir(),'worker-config-'));
  const output=join(directory,'deployment-package');
  const cached=join(directory,'worker-package');
  mkdirSync(cached);
  writeFileSync(join(cached,'wrangler-aarch64-darwin.json'),'offline-cache');
  const script=fileURLToPath(new URL('../prepare-workers.mjs',import.meta.url));
  const mock=`
    import assert from 'node:assert/strict';
    import {writeFileSync} from 'node:fs';
    import {pathToFileURL} from 'node:url';
    const calls=[];
    globalThis.fetch=async(url,options)=>{
      const path=new URL(url).pathname;
      assert.equal(path,'/client/v4/accounts/'+process.env.CLOUDFLARE_ACCOUNT_ID+'/workers/subdomain');
      calls.push(options.method);
      if(options.method==='GET' && !${existing}) return new Response('{}',{status:404});
      if(options.method==='PUT') assert.deepEqual(JSON.parse(options.body),{subdomain:'fixture-cache'});
      return new Response(JSON.stringify({success:true,result:{subdomain:'fixture-cache'}}));
    };
    await import(pathToFileURL(process.env.CONFIG_TEST_SCRIPT));
    writeFileSync(process.env.CONFIG_TEST_CALLS,JSON.stringify(calls));
  `;
  try {
    const result=spawnSync(process.execPath,['--input-type=module','-e',mock],{encoding:'utf8',env:{...process.env,
      CONFIG_TEST_SCRIPT:script,CONFIG_TEST_CALLS:join(directory,'calls.json'),NIXCACHE_WORKER_DIR:output,
      CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'configuration-test-token',NIXCACHE_WORKERS_SUBDOMAIN:'fixture-cache',
    }});
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(directory,'calls.json'))),existing?['GET']:['GET','PUT']);
    for(const system of ['aarch64-darwin','x86_64-linux']) {
      const config=JSON.parse(readFileSync(join(output,'wrangler-'+system+'.json')));
      assert.equal(config.workers_dev,false);
      assert.equal(config.vars.NIXCACHE_SYSTEM,system);
      assert.equal(config.vars.NIXCACHE_KV_READ,'false');
      assert.equal(config.vars.NIXCACHE_KV_WRITE,'false');
      assert.equal(config.vars.NIXCACHE_NAR_DELIVERY,'proxy');
      assert.equal('kv_namespaces' in config,false);
    }
    const gateway=JSON.parse(readFileSync(join(output,'wrangler-gateway.json')));
    assert.equal(gateway.workers_dev,true);
    assert.deepEqual(gateway.services.map(binding=>binding.service),['nixcache-darwin','nixcache-linux']);
    assert.equal(readFileSync(join(cached,'wrangler-aarch64-darwin.json'),'utf8'),'offline-cache');
  } finally {rmSync(directory,{recursive:true,force:true});}
});

for (const mode of [undefined, 'proxy', 'redirect', 'invalid']) test(`离线配置为两个平台统一验证下载模式：${mode ?? '默认'}`, () => {
  const directory = mkdtempSync(join(tmpdir(), 'worker-delivery-'));
  const script = fileURLToPath(new URL('../prepare-workers.mjs', import.meta.url));
  const env = { ...process.env, NIXCACHE_WORKER_DIR: directory };
  delete env.NIXCACHE_NAR_DELIVERY;
  if (mode !== undefined) env.NIXCACHE_NAR_DELIVERY = mode;
  try {
    const result = spawnSync(process.execPath, [script, '--offline'], { encoding: 'utf8', env });
    if (mode === 'invalid') {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /必须为 proxy 或 redirect/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      for (const system of ['aarch64-darwin', 'x86_64-linux']) {
        const config = JSON.parse(readFileSync(join(directory, `wrangler-${system}.json`)));
        assert.equal(config.vars.NIXCACHE_NAR_DELIVERY, mode ?? 'proxy');
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
