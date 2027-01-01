import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function prewarm(t, before, after, fail=false) {
  const cwd = mkdtempSync(join(tmpdir(), 'prewarm-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const options = {cwd,encoding:'utf8',env:{HOME:cwd,PATH:cwd+':'+process.env.PATH,TMPDIR:tmpdir(),
    GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:'fixture/ci',GITHUB_RUN_ID:'29',GITHUB_RUN_ATTEMPT:'2'}};
  const context = ['--run-repository','fixture/ci','--run-id','29','--run-attempt','2'];
  const put = (file,value) => writeFileSync(join(cwd,file),value,{mode:0o700});
  put('flake.lock', JSON.stringify(before));
  put('next', typeof after === 'string' ? after : JSON.stringify(after));
  put('nix', '#!/bin/sh\n[ "$*" = "flake update --flake path:." ] || exit 2\n' +
      (fail ? 'echo private-nix-error >&2; exit 3\n' : 'cp next flake.lock\n'));
  put('key',randomBytes(32).toString('base64'));
  const result=spawnSync('nixcache',['ci','source','prewarm',...context,'--sealed-diagnostic-output','warm.enc',
    '--diagnostic-repo','fixture/cache','--diagnostic-key-file','key'],options);
  assert.equal(result.status,fail?1:0,result.stderr);
  assert.doesNotMatch(result.stdout+result.stderr,/private|protected|fenix|tools|aaaa|flake\.lock/);
  let trace='';
  if (existsSync(join(cwd,'warm.enc'))) {
    execFileSync('nixcache',['artifact','open','diagnostic','warm.enc','trace','--artifact-key-file','key',
      '--repo','fixture/cache',...context],options);
    trace = readFileSync(join(cwd,'trace'),'utf8');
  }
  return {stdout:result.stdout.trim(),stderr:result.stderr,trace};
}

const gh = (rev, lastModified) => ({ locked: { type: 'github', rev, lastModified, narHash: 'protected' } });
const lock = (name, rev, time) => ({
  root: 'main', nodes: {
    main: { inputs: { nixpkgs: name, tools: 'tools', shared: ['nixpkgs'] } },
    [name]: gh(rev, time),
    tools: { ...gh('same', time), inputs: { lib: 'lib', pkgs: ['nixpkgs'] } },
    lib: gh(rev, time),
  },
});

test('按 flake 输入路径比较，忽略节点重编号和 follows，不显示原始内容', t => {
  const old = lock('pkgs', 'old-private', 1735689600);
  const current = lock('pkgs_2', 'old-private', 1735689600);
  assert.equal(prewarm(t,old,current).stdout,'[预热] 没有输入变化');
  current.nodes.pkgs_2 = gh('new-private', 1735776000);
  current.nodes.lib = gh('new-private', 1735689600);
  assert.equal(prewarm(t,old,current).stdout,'[预热] 新增 0，更新 2，移除 0');
});

test('新增、移除、非 GitHub 来源和不合法的名称都不会输出原始修订、地址或路径', t => {
  const old = lock('pkgs', 'rev'), current = lock('pkgs', 'rev');
  delete current.nodes.main.inputs.tools;
  Object.assign(current.nodes.main.inputs, { fenix: 'new', 'bad\n::warning::': 'new', local: 'file' });
  current.nodes.new = gh('a'.repeat(40));
  current.nodes.file = {locked: {type:'path', path:'/private/local'}};
  const output = prewarm(t,old,current).stdout;
  assert.equal(output, '[预热] 新增 3，更新 0，移除 2');
  assert.doesNotMatch(output, /warning|private|local|protected|aaaa|fenix|tools/);
});

test('预热展示失败只告警并密封诊断，更新本身失败则停止',t=>{
  const before = lock('pkgs','private');
  for (const after of ['{"root":"main","nodes":{},"nodes":{}}', {root:'private-missing',nodes:{}}]) {
    const result=prewarm(t,before,after);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/::warning::.*无法比较输入变化/);
    assert.match(result.trace,/预热输入比较失败/);
    assert.match(result.trace,/source\/changes\.rs:/);
  }
  const failed=prewarm(t,before,before,true);
  assert.match(failed.trace,/退出状态.*3/);
  assert.equal(failed.stdout,'');
});
