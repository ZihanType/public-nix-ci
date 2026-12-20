import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = name => fileURLToPath(new URL('../' + name, import.meta.url));

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'private inputs '));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  const env = {
    PATH:process.env.PATH, RUNNER_TEMP:cwd, GITHUB_RUN_ID:'43', GITHUB_RUN_ATTEMPT:'1',
    GITHUB_REPOSITORY:'test/ci', NIXCACHE_REPO:'test/cache', GITHUB_OUTPUT:join(cwd,'outputs'),
    NIXCACHE_LOCK_KEY:randomBytes(32).toString('hex'),
    NIXCACHE_ARTIFACT_KEY:randomBytes(32).toString('base64'),
  };
  return {cwd, env, encoding:'utf8'};
}

test('普通和预热输入只写进本地文件，锁文件和提交必须与原输入匹配', t => {
  const opts = fixture(t);
  const {cwd, env} = opts;
  const git = (...args) => execFileSync('git', args, opts).trim();
  git('init', '-q');
  const commit = () => git('-c','user.name=Fixture','-c','user.email=test@example.invalid',
    'commit','--allow-empty','-qm','fixture');
  commit();
  const lock = join(cwd,'flake.lock');
  const input = join(cwd,'input-id');
  const run = mode => spawnSync(process.execPath, [script('lock-file.mjs'), mode],opts);
  for (const prewarm of ['false','true']) {
    env.NIXCACHE_PREWARM = prewarm;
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
    PRIVATE_REPO_ACCESS_TOKEN:'private-test-token'});
  const result = spawnSync('bash',[script('checkout.sh')],opts);
  assert.notEqual(result.status,0);
  assert.equal(result.stdout + result.stderr,'');
  assert.ok(!existsSync(join(opts.cwd,'.git')));
});

test('失败诊断加密，实例名、Store 路径、提交与摘要均不进入公开日志', t => {
  if (spawnSync('nixcache',['artifact','--help']).status !== 0) return t.skip('需要 v6 原生工具');
  const opts = fixture(t);
  const {cwd,env} = opts;
  const marker = '/nix/store/' + 'a'.repeat(32) + '-private-host ' + 'f'.repeat(40) + ' sha256:' + 'e'.repeat(64);
  const result = spawnSync('bash',[script('private-run.sh'),'build','bash','-c',
    'test -z "$NIXCACHE_ARTIFACT_KEY" && echo "$1" >&2 && exit 42','fixture',marker],opts);
  assert.equal(result.status,42);
  assert.doesNotMatch(result.stdout + result.stderr,/private-host|nix\/store|fffffff|sha256/);
  const encrypted = join(cwd,'build-diagnostic.enc');
  assert.ok(!readFileSync(encrypted).includes('private-host'));
  const output = join(cwd,'opened');
  const open = () => spawnSync('nixcache',['artifact','open','diagnostic',encrypted,output],opts);
  env.GITHUB_RUN_ID='44';
  assert.notEqual(open().status,0);
  assert.ok(!existsSync(output));
  env.GITHUB_RUN_ID='43';
  assert.equal(open().status,0);
  assert.equal(readFileSync(output,'utf8').trim(),marker);
});
