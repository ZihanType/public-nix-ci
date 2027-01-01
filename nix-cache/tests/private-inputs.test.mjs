import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'private inputs '));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const env = {
    PATH:process.env.PATH, TMPDIR:tmpdir(), HOME:cwd, GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'file', RUNNER_TEMP:cwd, GITHUB_RUN_ID:'43', GITHUB_RUN_ATTEMPT:'1',
    GITHUB_REPOSITORY:'test/ci', GITHUB_OUTPUT:join(cwd,'outputs'),
    LOCK_KEY:randomBytes(32).toString('hex'),
    ARTIFACT_KEY:randomBytes(32).toString('base64'),
  };
  return {cwd, env, encoding:'utf8'};
}

function source(t) {
  const opts = fixture(t);
  const {cwd,env} = opts;
  const git = (...args) => execFileSync('git',args,opts).trim();
  git('init','-q','-b','main');
  writeFileSync(join(cwd,'flake.lock'),'fixed');
  git('add','flake.lock');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--no-gpg-sign','-qm','fixture');
  const revision = git('rev-parse','HEAD');
  writeFileSync(join(cwd,'token'),'fixture-only',{mode:0o600});
  writeFileSync(join(cwd,'key'),env.LOCK_KEY,{mode:0o600});
  writeFileSync(join(cwd,'seal'),env.ARTIFACT_KEY,{mode:0o600});
  delete env.LOCK_KEY;
  delete env.ARTIFACT_KEY;
  const ci = (args, expected, dir=cwd, attempt='1') => {
    const result = spawnSync('nixcache',['ci','source',...args,'--run-repository','test/ci','--run-id','43','--run-attempt',attempt],
      {...opts,cwd:dir,env:{...env,GITHUB_RUN_ATTEMPT:attempt,GITHUB_ACTIONS:'true'}});
    assert.equal(result.status===0,expected,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/fixture-only|private-user|private-lock|nix\/store/);
    assert.ok(!(result.stdout+result.stderr).includes(revision));
  };
  return {cwd,env,ci,git,revision};
}

for (const prewarm of [false,true]) {
  test('锁文件、提交、原始轮次和密钥逐一绑定，预热 '+prewarm,t=>{
    const {cwd,ci} = source(t);
    const lock = join(cwd,'flake.lock');
    const sealed = join(cwd,'flake.lock.enc');
    const expected = prewarm?'private-lock':'fixed';
    writeFileSync(lock,expected);
    const args = ['--directory',cwd,'--repo','test/cache','--prewarm',String(prewarm)];
    if (prewarm) args.push('--lock-key-file','key');
    ci(['save',...args],true);
    assert.equal(existsSync(sealed),prewarm);
    const restore = (success,original='1')=>ci(['restore',...args,'--input-id-file','input-id','--input-attempt',original],success,cwd,'2');
    if (prewarm) writeFileSync(lock,'fixed');
    restore(true);
    assert.equal(readFileSync(lock,'utf8'),expected);
    writeFileSync(lock,'changed');
    ci(['identity','--input-id-file','input-id'],false);
    if (!prewarm) return restore(false);
    const bytes = readFileSync(sealed);
    assert.ok(!bytes.includes(expected));
    restore(false,'2');
    const key = readFileSync(join(cwd,'key'));
    writeFileSync(join(cwd,'key'),randomBytes(32).toString('hex'));
    restore(false);
    writeFileSync(join(cwd,'key'),key);
    bytes[bytes.length-1] ^= 1;
    writeFileSync(sealed,bytes);
    restore(false);
    assert.equal(readFileSync(lock,'utf8'),'changed');
  });
}

test('指定范围后只接受远端允许分支的真实提交，拒绝不合法的派发参数',t=>{
  const {cwd,ci,git,revision} = source(t);
  // 独立 git 配置只允许本地 file 传输。
  git('config','--global','url.file://'+cwd+'/.git.insteadOf','https://github.com/test/private.git');
  const dispatch=join(cwd,'dispatch');
  const refs=join(cwd,'refs');
  const checkout=(sha,branches,ok)=>{
    writeFileSync(dispatch,JSON.stringify({client_payload:{commit_sha:sha}}));
    writeFileSync(refs,typeof branches === 'string' ? branches : JSON.stringify(branches));
    ci(['checkout','--source-repository','test/private','--dispatch-file',dispatch,
        '--refs-file',refs,'--github-token-file',join(cwd,'token')],ok,mkdtempSync(join(cwd,'checkout-')));
  };
  checkout('--upload-pack=private-user',[],false);
  checkout(revision,['refs/heads/other'],false);
  checkout(revision,['refs/heads/main'],true);
  checkout(revision,[],true);
  checkout(revision,'\n',true);
  for (const raw of ['', ' ', '\t\n', '\n\n']) checkout(revision,raw,false);
});

test('外部求值失败，原文只出现在经认证的密文内',t=>{
  const {cwd,env,ci}=source(t);
  writeFileSync(join(cwd,'nix'),'#!/bin/sh\necho /nix/store/private-user >&2\nexit 1\n',{mode:0o700});
  env.PATH=cwd+':'+env.PATH;
  ci(['plan','--attribute','ci.builds','--target-depth','2','--output','counts','--sealed-diagnostic-output','plan.enc',
    '--diagnostic-key-file','seal','--diagnostic-repo','test/cache'],false);
  const opts={cwd,env:{PATH:env.PATH,TMPDIR:tmpdir()},encoding:'utf8'};
  execFileSync('nixcache',['artifact','open','diagnostic','plan.enc','plan.log','--artifact-key-file','seal',
    '--repo','test/cache','--run-repository','test/ci','--run-id','43','--run-attempt','1'],opts);
  const raw = readFileSync(join(cwd,'plan.log'),'utf8').match(/^stderr\.base64=(.+)$/m)[1];
  assert.equal(Buffer.from(raw,'base64').toString(),'/nix/store/private-user\n');
});

test('原生程序与工作流一起升级，可直接执行调度检查、重建、修复和加密交付', t => {
  const options = {encoding:'utf8', env:{PATH:process.env.PATH}};
  const version = spawnSync('nixcache',['--version'],options);
  if (version.error?.code === 'ENOENT' && !process.env.GITHUB_ACTIONS) return t.skip('本地未安装原生工具');
  if (process.env.GITHUB_ACTIONS) assert.equal(version.stdout?.trim(),'nixcache 20.0.1');
  else assert.match(version.stdout?.trim(),/^nixcache (?:[0-9]+\.[0-9]+\.[0-9]+|test-ghcr)$/);
  const commands = {
    'ci upgrade':['--checks','--review-workflow','--timing-workflow','--expect-systems'],
    'ci source register':['--directory','--attribute','--target-depth','--timing'],
    metadata:['--repo','--public-key','--github-token-stdin'],
    'check-scheduling':['--rebuilt-at','--repo','--github-token-stdin'], 'rebuild-index':['--repo','--public-key','--github-token-stdin'],
    'snapshot retries':['--run-repository','--run-id','--run-attempt','--github-token-file'],
    'snapshot repair-recovered':['--repo','--public-key','--github-token-stdin'],
    'snapshot repair':['--diagnostic-output','--claim-retry','--input','--diagnostics','--source-run','--source-attempt'],
    'inventory':['--output','--request-budget'],
    'artifact decrypt':['--input-dir','--output-dir','--artifact-key-file'],
    report:['--artifact-key-file'],
    'artifact check-key':['--artifact-key-file'], 'artifact seal':['inputs','metrics','diagnostic'], 'artifact open':['inputs','--repo','--run-id','--run-attempt','--system'],
  };
  for (const [command,values] of Object.entries(commands)) {
    const help = spawnSync('nixcache',[...command.split(' '),'--help'],options);
    assert.equal(help.status,0,command);
    if (command === 'artifact decrypt' || command === 'report') {
      assert.doesNotMatch(help.stdout,/--(?:artifact-key-stored|backup|allow-dialog|non-interactive|github-token-stored)\b/);
    }
    for (const value of values) assert.ok(help.stdout.includes(value),command+' '+value);
  }
});

test('下载后的多平台日志保留各自目录，非交互解密不向公开输出写入正文', t => {
  if (spawnSync('nixcache',['--version']).error?.code === 'ENOENT' && !process.env.GITHUB_ACTIONS) {
    return t.skip('本地未安装原生工具');
  }
  const {cwd,env} = fixture(t);
  const options = {cwd,env:{PATH:env.PATH,GITHUB_ACTIONS:'true'},encoding:'utf8'};
  writeFileSync(join(cwd,'key'),env.ARTIFACT_KEY,{mode:0o600});
  const samples = new Map();
  for (const system of ['x86_64-linux','aarch64-darwin']) {
    const folder = 'nixcache-build-log-' + system + '-attempt-1';
    const body = randomBytes(64);
    samples.set(folder,body);
    mkdirSync(join(cwd,'logs',folder),{recursive:true});
    writeFileSync(join(cwd,'sample'),body);
    const result = spawnSync('nixcache',['artifact','seal','diagnostic','sample',
      join('logs',folder,'timing.json.gz.enc'),'--system',system,'--repo','test/cache',
      '--run-repository','test/ci','--run-id','43','--run-attempt','1','--artifact-key-file','key'],options);
    assert.equal(result.status,0,result.stderr);
  }
  const decrypt = () => spawnSync('nixcache',['artifact','decrypt','--input-dir','logs',
    '--output-dir','private','--artifact-key-file','key'],options);
  const result = decrypt();
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'');
  const repeated = decrypt();
  assert.notEqual(repeated.status,0);
  assert.equal(repeated.stdout,'');
  assert.doesNotMatch(repeated.stderr,/timing|nixcache-build-log/);
  for (const [folder,body] of samples) {
    assert.deepEqual(readFileSync(join(cwd,'private',folder,'timing.json.gz')),body);
  }
});
