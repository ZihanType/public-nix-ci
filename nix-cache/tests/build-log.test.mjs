import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const script = name => fileURLToPath(new URL('../' + name, import.meta.url));
const path = '/nix/store/' + 'a'.repeat(32) + '-private-package';
const drv = path + '.drv';
const event = data => '@nix ' + JSON.stringify(data) + '\n';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'platform log '));
  t.after(() => rmSync(cwd, {recursive:true,force:true}));
  const env = {
    PATH:cwd + ':' + process.env.PATH, RUNNER_TEMP:cwd, GITHUB_REPOSITORY:'test/ci',
    GITHUB_RUN_ID:'43', GITHUB_RUN_ATTEMPT:'2', NIXCACHE_SYSTEM:'x86_64-linux',
    NIXCACHE_OBSERVE:'true', NIXCACHE_REPO:'test/cache', GITHUB_STEP_SUMMARY:join(cwd,'summary'),
    NIXCACHE_ARTIFACT_KEY:randomBytes(32).toString('base64'),
  };
  const options = {cwd,env,encoding:'utf8'};
  const executable = (name,body) => writeFileSync(join(cwd,name),'#!/bin/bash\nset -eu\n'+body,{mode:0o700});
  executable('nix-store','exit 0');
  executable('nix',`
    test -z "\${NIXCACHE_ARTIFACT_KEY:-}" && test -z "\${GITHUB_STEP_SUMMARY:-}" || exit 99
    if [[ "$1" == eval ]]; then
      echo '{"nixos":{"private-host":"${drv}"}}'
      exit 0
    fi
    test "$1" = build
    cat input >&2
    echo '[{"private":"build-output"}]'
    exit "$BUILD_STATUS"
  `);
  const output = join(cwd,'nixcache-build-log');
  function build(raw,status=0) {
    env.BUILD_STATUS=String(status);
    writeFileSync(join(cwd,'input'),raw);
    const result = spawnSync('bash',[script('private-run.sh'),'build',process.execPath,
      script('build-systems.mjs'),'build','--live'],{...options,timeout:15000,stdio:['ignore','pipe','pipe','pipe']});
    assert.equal(result.status,status,result.stderr);
    const web=result.output.slice(1).join('');
    assert.doesNotMatch(web,/private|nix\/store|build-output/);
    assert.ok(!existsSync(env.GITHUB_STEP_SUMMARY));
    assert.ok(!readdirSync(cwd).some(file=>file.startsWith('build-log.')));
    return web;
  }
  function open(file) {
    const encrypted = join(output,file+'.gz.enc');
    assert.ok(!readFileSync(encrypted).includes('private'));
    const dest = join(cwd,file+'.gz');
    const result = spawnSync('nixcache',['artifact','open','diagnostic',encrypted,dest],options);
    assert.equal(result.status,0,result.stderr);
    return gunzipSync(readFileSync(dest));
  }
  return {cwd,env,output,executable,build,open};
}

test('同名派生和下载并行时，两个独立密文保留原始事件和各自的计时',t=>{
  const {cwd,env,output,build,open}=fixture(t);
  const other = drv.replace('a'.repeat(32),'b'.repeat(32));
  const raw = event({action:'msg',msg:'these 2 derivations will be built:'}) +
    event({action:'start',id:10,type:105,fields:[drv,'',1,1]}) +
    event({action:'start',id:11,type:100,fields:[path,'https://cache.nixos.org','local']}) +
    event({action:'start',id:12,type:105,fields:[other,'',1,1]}) +
    event({action:'result',type:104,id:10,fields:['buildPhase']}) +
    event({action:'result',type:101,id:10,fields:['private compiler output']}) +
    event({action:'stop',id:12}) + event({action:'stop',id:11}) + event({action:'stop',id:10}) +
    'private warning\r\nlast line';
  assert.match(build(raw),/需构建 2 项/);
  assert.ok(!existsSync(join(cwd,'build-diagnostic.enc')));
  assert.deepEqual(readdirSync(output).sort(),['events.log.gz.enc','timing.json.gz.enc']);
  const wrong = spawnSync('nixcache',['artifact','open','diagnostic',join(output,'timing.json.gz.enc'),'wrong-platform'],
    {cwd,env:{...env,NIXCACHE_SYSTEM:'aarch64-darwin'}});
  assert.notEqual(wrong.status,0);
  assert.ok(!existsSync(join(cwd,'wrong-platform')));
  assert.equal(open('events.log').toString(),raw);
  const timing=JSON.parse(open('timing.json'));
  assert.equal(timing.complete,true);
  assert.deepEqual(timing.activities.map(a=>[a.id,a.kind,a.path]),[
    [10,'build',drv],[11,'download',path],[12,'build',other],
  ]);
  const [first,,last]=timing.activities;
  assert.deepEqual(first.phases.map(p=>p.name),['buildPhase']);
  assert.ok(first.startedAtMs<=last.startedAtMs && last.finishedAtMs<=first.finishedAtMs);
  for (const a of timing.activities) {
    assert.ok(a.startedAtMs>0 && a.finishedAtMs>=a.startedAtMs);
    assert.ok(Number.isSafeInteger(a.durationMs) && a.durationMs>=0);
  }
});

test('未观察到构建可以是空列表，缺少起止事件时显式标未知且不丢已知信息',t=>{
  const hit=fixture(t);
  hit.build(event({action:'start',type:102,id:1})+event({action:'stop',id:1}));
  const empty=JSON.parse(hit.open('timing.json'));
  assert.equal(empty.complete,true);
  assert.deepEqual(empty.activities,[]);

  const partial=fixture(t);
  const raw=event({action:'start',type:105,id:2,fields:[drv]}) +
    event({action:'stop',id:3}) + '@nix {malformed\n';
  assert.match(partial.build(raw),/::warning::/);
  const report=JSON.parse(partial.open('timing.json'));
  assert.equal(report.complete,false);
  const [unfinished,unmatched]=report.activities;
  assert.equal(unfinished.finishedAtMs,null);
  assert.equal(unfinished.durationMs,null);
  assert.equal(unmatched.startedAtMs,null);
  assert.equal(unmatched.durationMs,null);
  assert.ok(unmatched.finishedAtMs>0);
  assert.equal(partial.open('events.log').toString(),raw);
});

test('原始日志压缩后超出密封内存预算时交付计时记录，禁止截断或交付半成品',t=>{
  const {build,open,output,executable}=fixture(t);
  // 用稀疏文件模拟超过 128 MiB 的压缩结果。其他输入仍交给真实 gzip。
  const gzip=spawnSync('sh',['-c','command -v gzip'],{encoding:'utf8'}).stdout.trim();
  executable('gzip',`
    if [[ "$*" == *events.log ]]; then
      node -e 'require("node:fs").ftruncateSync(1,129*1024*1024)'
    else
      exec "${gzip}" "$@"
    fi
  `);
  const web=build(event({action:'msg',msg:'private command'}));
  assert.match(web,/::warning::.*原始构建日志缺失/);
  assert.deepEqual(readdirSync(output),['timing.json.gz.enc']);
  assert.equal(JSON.parse(open('timing.json')).complete,true);
});

test('一份密封失败只交付另一份密文，临时输出和错误明细均不公开',t=>{
  const tool=spawnSync('sh',['-c','command -v nixcache'],{encoding:'utf8'}).stdout.trim();
  for (const failed of ['events.log','timing.json']) {
    const {build,open,output,executable}=fixture(t);
    executable('nixcache',`
      if [[ "$2" == seal && "$4" == */${failed}.gz ]]; then
        echo private-partial-output > "$5"
        echo private-error >&2
        exit 1
      fi
      exec "${tool}" "$@"
    `);
    const web=build(event({action:'msg',msg:'private warning'}));
    assert.match(web,/::warning::/);
    const other=failed==='events.log'?'timing.json':'events.log';
    assert.deepEqual(readdirSync(output),[other+'.gz.enc']);
    assert.ok(open(other).length);
  }
});

test('失败构建只保存原失败诊断，保留编译输出和退出码',t=>{
  const {env,cwd,output,build}=fixture(t);
  const raw=event({action:'result',type:101,id:2,fields:['private diagnostic']});
  assert.match(build(raw,42),/::error::build 阶段失败/);
  assert.ok(!existsSync(output));
  assert.ok(existsSync(join(cwd,'failed-build.json')));
  const result=spawnSync('nixcache',['artifact','open','diagnostic','build-diagnostic.enc','opened'],{cwd,env});
  assert.equal(result.status,0);
  assert.ok(readFileSync(join(cwd,'opened'),'utf8').includes(raw));
});

test('超出安全整数的相邻活动 ID 各自配对',t=>{
  const {build,open}=fixture(t);
  const raw=['9007199254740992','9007199254740993'].map(id=>`@nix {"action":"start","type":105,"fields":["${drv}"],"id":${id}}\n`).join('')+
    '@nix {"action":"stop","id":9007199254740993}\n@nix {"action":"stop","id":9007199254740992}\n';
  build(raw);
  const timing=JSON.parse(open('timing.json'));
  assert.equal(timing.complete,true);
  assert.deepEqual(timing.activities.map(a=>a.id),['9007199254740992','9007199254740993']);
});

test('原始事件无法落盘时仍排空输出，公开计划和计时正常交付',t=>{
  const {output,executable,build,open}=fixture(t);
  executable('nix',`
    if [[ "$1" == eval ]]; then
      # 以同名目录触发真实的文件创建错误，不依赖宿主用户的写权限。
      mkdir "$NIXCACHE_BUILD_LOG_DIR/events.pending"
      echo '{"nixos":{"private-host":"${drv}"}}'
      exit 0
    fi
    cat input >&2
    echo '[]'
  `);
  const raw=event({action:'msg',msg:'this derivation will be built:'})+
    event({action:'start',type:105,id:1,fields:[drv]})+
    event({action:'result',type:101,id:1,fields:['private output']}).repeat(10000)+
    event({action:'stop',id:1});
  const web=build(raw);
  assert.match(web,/需构建 1 项/);
  assert.match(web,/::warning::.*原始构建日志缺失/);
  assert.deepEqual(readdirSync(output),['timing.json.gz.enc']);
  const report=JSON.parse(open('timing.json'));
  assert.equal(report.complete,true);
  assert.equal(report.activities[0].path,drv);
});
