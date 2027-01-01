import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { openDiagnostic } from './diagnostic.mjs';

const script = name => fileURLToPath(new URL('../' + name, import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'private inputs '));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const env = {
    PATH:process.env.PATH, RUNNER_TEMP:cwd, GITHUB_RUN_ID:'43', GITHUB_RUN_ATTEMPT:'1',
    GITHUB_REPOSITORY:'test/ci', GITHUB_OUTPUT:join(cwd,'outputs'),
    LOCK_KEY:randomBytes(32).toString('hex'),
    ARTIFACT_KEY:randomBytes(32).toString('base64'),
  };
  return {cwd, env, encoding:'utf8'};
}

test('普通和预热输入只写进本地文件，锁文件和提交必须与原输入匹配', t => {
  const opts = fixture(t);
  const {cwd, env} = opts;
  const git = (...args) => execFileSync('git', args, opts).trim();
  git('init', '-q');
  const commit = () => git('-c','user.name=Fixture','-c','user.email=test@example.invalid',
    '-c','commit.gpgsign=false','commit','--allow-empty','-qm','fixture');
  commit();
  const lock = join(cwd,'flake.lock');
  const input = join(cwd,'input-id');
  for (const prewarm of ['false','true']) {
    const run = mode => spawnSync('bash',['-c','export -n LOCK_KEY; exec "$@" 8<<<"$LOCK_KEY"',
      'fixture',process.execPath,script('lock-file.mjs'),mode,prewarm],opts);
    writeFileSync(lock,'private lock');
    const saved = run('save');
    assert.equal(saved.status,0,saved.stderr);
    assert.equal(saved.stdout,'');
    assert.ok(!existsSync(env.GITHUB_OUTPUT));
    assert.ok(readFileSync(input,'utf8').startsWith(git('rev-parse','HEAD') + '-'));
    assert.equal(run('restore').status,0);
    writeFileSync(lock,'altered');
    if (prewarm === 'false') assert.notEqual(run('restore').status,0);
    else {
      assert.ok(!readFileSync(join(cwd,'flake.lock.enc')).includes('private lock'));
      assert.equal(run('restore').status,0);
      assert.equal(readFileSync(lock,'utf8'),'private lock');
    }
    commit();
    assert.notEqual(run('restore').status,0);
  }
});

test('检出拒绝不合法的派发提交，公开输出不含输入或凭据', t => {
  const opts = fixture(t);
  const event = join(opts.cwd,'event.json');
  writeFileSync(event, JSON.stringify({client_payload:{commit_sha:'untrusted-private-value'}}));
  Object.assign(opts.env, {GITHUB_EVENT_NAME:'repository_dispatch', GITHUB_EVENT_PATH:event,
    // 输入拒绝逻辑即使退化也不得访问远端或触发系统凭据查询。
    GIT_ALLOW_PROTOCOL:'file', PRIVATE_REPO_ACCESS_TOKEN:'private-test-token'});
  const result = spawnSync('bash',[script('checkout.sh')],opts);
  assert.notEqual(result.status,0);
  assert.equal(result.stdout + result.stderr,'');
  assert.ok(!existsSync(join(opts.cwd,'.git')));
  writeFileSync(join(opts.cwd,'input-id'), 'untrusted-private-value');
  const retry = spawnSync('bash',[script('checkout.sh')],opts);
  assert.notEqual(retry.status,0);
  assert.equal(retry.stdout + retry.stderr,'');
  assert.ok(!existsSync(join(opts.cwd,'.git')));
});

test('私有派发默认接受任意分支，指定范围后只接受远端允许分支的真实提交', t => {
  const opts = fixture(t);
  const {cwd,env} = opts;
  const remote = join(cwd,'repository');
  Object.assign(env, {
    GIT_CONFIG_GLOBAL:join(cwd,'gitconfig'), GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'file',
    GITHUB_EVENT_NAME:'repository_dispatch', GITHUB_EVENT_PATH:join(cwd,'event'),
    PRIVATE_REPO_ACCESS_TOKEN:'fixture-only',
  });
  // 固定文件协议并通过 Git 本身改写 URL，真实检出，禁止网络及宿主凭据查询。
  const git = (...args) => execFileSync('git', args, opts).trim();
  git('init','--quiet','--initial-branch=main',remote);
  git('config','--global','url.file://' + remote + '.insteadOf','https://github.com/ZihanType/nix-configs.git');
  const commit = () => {
    git('-C',remote,'-c','user.name=Fixture','-c','user.email=test@example.invalid',
      'commit','--no-gpg-sign','--allow-empty','-qm','fixture');
    return git('-C',remote,'rev-parse','HEAD');
  };
  const main = commit();
  git('-C',remote,'checkout','--quiet','-b','topic/demo');
  const topic = commit();
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({client_payload:{
    commit_sha:topic,request_id:'a'.repeat(32),ref:'refs/heads/main',
  }}));
  function checkout(refs, expected) {
    const directory = mkdtempSync(join(cwd,'checkout-'));
    const result = spawnSync('bash',[script('checkout.sh')],{
      ...opts,cwd:directory,env:{...env,NIXCACHE_SOURCE_REFS:refs},
    });
    assert.equal(result.stdout + result.stderr,'');
    if (expected) {
      assert.equal(result.status,0,refs);
      assert.equal(git('-C',directory,'rev-parse','HEAD'),expected);
    } else {
      assert.notEqual(result.status,0,refs);
    }
  }
  checkout('',topic);
  checkout('[]',topic);
  checkout('["refs/heads/main"]',null);
  checkout('["refs/heads/main","refs/heads/topic/demo"]',topic);
  for (const bad of ['invalid','{}','[1]','["refs/tags/demo"]','["refs/heads/*"]']) checkout(bad,null);
  env.GITHUB_EVENT_NAME='schedule';
  checkout('["refs/heads/topic/demo"]',null);
  checkout('["refs/heads/main"]',main);
  // 预热后有新提交时，平台仍须检出已经冻结的提交。
  git('-C',remote,'checkout','--quiet','main');
  commit();
  writeFileSync(join(cwd,'input-id'),main+'-'+'b'.repeat(64));
  checkout('',main);
});

test('原生程序与工作流一起升级，可直接执行调度检查、重建、修复和加密交付', t => {
  const options = {encoding:'utf8', env:{PATH:process.env.PATH}};
  const version = spawnSync('nixcache',['--version'],options);
  if (version.error?.code === 'ENOENT' && !process.env.GITHUB_ACTIONS) return t.skip('本地未安装原生工具');
  if (process.env.GITHUB_ACTIONS) assert.equal(version.stdout?.trim(),'nixcache 20.0.0');
  else assert.match(version.stdout?.trim(),/^nixcache (?:[0-9]+\.[0-9]+\.[0-9]+|test-ghcr)$/);
  const commands = {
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

test('失败诊断加密，实例名、Store 路径、提交与摘要均不进入公开日志', t => {
  if (spawnSync('nixcache',['artifact','--help']).status !== 0) return t.skip('需要当前发行版原生工具');
  const opts = fixture(t);
  const {cwd,env} = opts;
  const marker = '/nix/store/' + 'a'.repeat(32) + '-private-host ' + 'f'.repeat(40) + ' sha256:' + 'e'.repeat(64);
  const result = spawnSync('bash',[script('private-run.sh'),'register','test/cache','x86_64-linux','bash','-c',
    'test -z "$ARTIFACT_KEY" && echo "$1" >&2 && exit 42','fixture',marker],opts);
  assert.equal(result.status,42);
  assert.doesNotMatch(result.stdout + result.stderr,/private-host|nix\/store|fffffff|sha256/);
  const encrypted = join(cwd,'build-diagnostic.enc');
  assert.ok(!readFileSync(encrypted).includes('private-host'));
  const output = join(cwd,'opened');
  const open = () => openDiagnostic(opts,encrypted,output);
  env.GITHUB_RUN_ID='44';
  assert.notEqual(open().status,0);
  assert.ok(!existsSync(output));
  env.GITHUB_RUN_ID='43';
  assert.equal(open().status,0);
  assert.equal(readFileSync(output,'utf8').trim(),marker);
});
