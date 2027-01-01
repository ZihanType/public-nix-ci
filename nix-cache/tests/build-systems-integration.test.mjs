import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';

// 使用无外部输入的 flake，确认发现阶段无需跨平台求值，同平台构建不遗漏第二个根。
test('从真实 flake 发现平台，一次构建跨管理器同名的两个配置并检查构建输出', { skip: spawnSync('nix', ['--version']).status !== 0 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-systems-'));
  try {
    const cwd = join(directory, 'flake');
    mkdirSync(cwd);
    const buildFile = join(directory, 'build.json');
    const env = {
      ...process.env, RUNNER_TEMP: directory, GITHUB_OUTPUT: join(directory, 'outputs'),
      // 测试固定本地锁文件。预热工作流的回归步骤不持有生产密封密钥。
      NIX_CONFIG: (process.env.NIX_CONFIG || '') + '\nexperimental-features = nix-command flakes\nsandbox = false\nsubstituters =\n',
    };
    delete env.LOCK_KEY;
    const run = (command, args) => execFileSync(command, args, { cwd, env, encoding: 'utf8' });
    const script = (name, ...args) => run(process.execPath, [fileURLToPath(new URL('../' + name + '.mjs', import.meta.url)), ...args]);
    // 只标记 nix build 调用，实际编译输出沿用正式构建的 internal-json。
    env.REAL_NIX = run('sh', ['-c', 'command -v nix']).trim();
    writeFileSync(join(directory, 'nix'), `#!/bin/sh
# 登记后只保留派生构建能力，不能重新向 flake 索取已经登记的目标。
if [ "$1" = eval ] && [ -n "$FIXTURE_REGISTERED" ]; then exit 90; fi
if [ "$1" = build ]; then
  echo nixcache-build-invoked >&2
  exec "$REAL_NIX" "$@"
fi
if [ "$1" = path-info ] && [ "$2" = --all ]; then
  # 禁止观测访问整机 Store。回退到全量扫描时应丢失基线，后续断言会失败。
  exit 1
fi
exec "$REAL_NIX" "$@"
`, { mode: 0o755 });
    env.PATH = directory + ':' + env.PATH;
    const system = run('nix', ['eval', '--raw', '--impure', '--expr', 'builtins.currentSystem']);
    writeFileSync(join(cwd, 'flake.nix'), `{
      outputs = {self}: let
        shared = builtins.derivation {
          name = "shared-nixcache-dep";
          nonce = "${directory.split('/').pop()}";
          system = "${system}";
          builder = "/bin/sh";
          args = [ "-c" "echo nixcache-built-$nonce >&2 && printf %s $nonce > $out" ];
        };
        item = name: builtins.derivation {
          inherit name shared;
          system = "${system}";
          builder = "/bin/sh";
          outputs = if name == "cache-one" then [ "out" "dev" ] else [ "out" ];
          args = [ "-c" "printf %s $shared > $out; if test -n \\"$dev\\"; then echo headers > $dev; fi" ];
        };
      in {
        configurationInstances.fixture.definition = { primaryUser.name = "private-user"; outputName = "same.host"; };
        packages.${system}."flat.name" = item "flat";
        ci.builds = {
          ${system} = {
            nixos."same.host" = (item "cache-one") // { meta.outputsToInstall = [ "out" "dev" ]; };
            system-manager."same.host" = item "cache-two";
          };
          ${system === 'x86_64-linux' ? 'aarch64-darwin' : 'x86_64-linux'}.home-manager = builtins.listToAttrs (builtins.genList
            (i: { name = "elsewhere-\${toString i}"; value = throw "发现阶段不允许求值系统配置"; }) 8);
          empty.nixos = { };
        };
      };
    }`);
    const lock = join(cwd,'flake.lock');
    const emptyLock = JSON.stringify({version:7, root:'root', nodes:{root:{}}});
    writeFileSync(lock, emptyLock);
    run('git',['init','--quiet']);
    const commit = () => run('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
      'commit','--no-gpg-sign','--quiet','--allow-empty','-m','fixture']);
    run('git',['add','flake.nix','flake.lock']);
    commit();
    Object.assign(env, { GITHUB_RUN_ID:'921', GITHUB_RUN_ATTEMPT:'3', GITHUB_REPOSITORY:'fixture/ci' });
    const common = () => ['--run-id','921','--run-attempt',env.GITHUB_RUN_ATTEMPT,'--run-repository','fixture/ci'];
    const save = () => run('nixcache',['ci','source','save','--directory',env.RUNNER_TEMP,
      '--repo','fixture/cache','--prewarm','false',...common()]);
    const identity = () => run('nixcache',['ci','source','identity','--input-id-file',join(env.RUNNER_TEMP,'input-id'),...common()]);
    const registerArgs = () => ['ci','source','register',...scope,'--attribute','ci.builds','--target-depth','2','--directory',env.RUNNER_TEMP,
      '--input-id-file',join(env.RUNNER_TEMP,'input-id'),'--timing',join(env.RUNNER_TEMP,'registration.json'),...common()];
    const counts = join(directory,'counts.json');
    run('nixcache',['ci','source','plan','--attribute','ci.builds','--target-depth','2','--output',counts,...common()]);
    script('build-systems', counts);
    const output = readFileSync(env.GITHUB_OUTPUT, 'utf8');
    assert.doesNotMatch(output, /same\.host|elsewhere|nixos|system-manager|home-manager/);
    assert.equal(JSON.parse(output.slice('targets='.length)).length, 2);
    // 从同一批配置登记可复核的选定输出。构建钩子运行在 daemon 身份下，
    // 只检查构建通知的公开结果，不给它额外的凭据或 Runner 环境。
    save();
    assert.ok(!existsSync(join(directory,'flake.lock.enc')));
    const inputId = readFileSync(join(directory,'input-id'),'utf8');
    const scope = ['--repo','fixture/cache','--system',system];
    // 另一种调用方只提供一层包名，发现和登记不要求配置管理器。
    const flat = join(directory, 'flat');
    mkdirSync(flat);
    const single = ['--attribute','packages','--target-depth','1'];
    run('nixcache',['ci','source','plan',...single,'--output',join(flat,'counts'),...common()]);
    assert.deepEqual(JSON.parse(readFileSync(join(flat,'counts'))), { [system]: 1 });
    run('nixcache',['ci','source','register',...scope,...single,'--directory',flat,
      '--input-id-file',join(directory,'input-id'),...common()]);
    assert.equal(JSON.parse(readFileSync(join(flat,'build-targets.json'))).targets.length,1);
    const log = run('nixcache',registerArgs());
    const registration = JSON.parse(readFileSync(join(directory,'registration.json')));
    const stages = ['startedAtMs', 'discoveryAtMs', 'discoveredAtMs', 'evaluatedAtMs', 'selectedAtMs', 'finishedAtMs'];
    const times = stages.map(stage => registration[stage]);
    assert.ok(times.every(Number.isSafeInteger));
    assert.deepEqual(times, times.toSorted((a,b) => a-b));
    assert.doesNotMatch(log, /private-user|cache-one|same\.host|nix\/store/);
    assert.ok(!log.includes(inputId));
    const registered = JSON.parse(readFileSync(join(directory, 'build-targets.json')));
    assert.deepEqual({...registered, targets:undefined}, {
      runId:'921', runAttempt:'3', repo:'fixture/cache', inputId, system, targets:undefined,
    });
    assert.equal(registered.targets.length, 2);
    assert.ok(registered.targets.every(item => item.drvPath.endsWith('.drv')));
    assert.deepEqual(registered.targets.map(t=>Object.keys(t.outputs).sort().join(',')).sort(), ['dev,out','out']);
    const session = env.FIXTURE_REGISTERED = join(directory, 'session');
    mkdirSync(session, { mode:0o700 });
    const hook = join(session, 'post-build-hook');
    writeFileSync(hook, `#!/bin/sh
printf '%s\\n' "$OUT_PATHS" >> "${session}/notified"
`, { mode:0o700 });
    writeFileSync(join(session, 'hook'), hook);
    const key = join(directory,'attachment');
    writeFileSync(key,randomBytes(32).toString('base64'),{mode:0o600});
    const manifest = join(directory,'build-targets.json');
    const context = () => [...scope.slice(0,4),'--artifact-key-file',key,
      '--input-id-file',join(directory,'input-id'),'--run-id','921','--run-attempt','3',
      '--run-repository','fixture/ci'];
    Object.assign(env,{GITHUB_REPOSITORY:'fixture/ci',GITHUB_ACTIONS:'true'});
    const invoke = (overrides={}) => spawnSync('nixcache', ['build',...context(),
      '--build-session',session,'--proxy-port','37515','--build-targets',manifest,
      '--build-targets-sha256-file',join(directory,'build-targets.sha256'),'--output-directory',directory],
      {cwd,env:{...env,...overrides},encoding:'utf8'});
    const reject = overrides => {
      const stale = invoke(overrides);
      assert.notEqual(stale.status, 0);
      assert.doesNotMatch(stale.stderr, /nixcache-build-invoked|private-user|cache-one|same\.host/);
      rmSync(join(directory,'build-diagnostic.enc'),{force:true});
    };
    reject({GITHUB_RUN_ATTEMPT:'4'});
    scope[3]='aarch64-darwin'===system?'x86_64-linux':'aarch64-darwin';
    reject();
    scope[3]=system;
    writeFileSync(lock,emptyLock+'\n');
    assert.throws(()=>identity());
    writeFileSync(lock,emptyLock);
    commit();
    assert.throws(()=>identity());
    run('git',['checkout','--quiet','--detach','HEAD^']);
    writeFileSync(manifest, JSON.stringify({...registered, targets:registered.targets.slice(1)}));
    reject();
    writeFileSync(manifest, JSON.stringify(registered));
    identity();
    const unavailable = join(directory,'nix-store');
    writeFileSync(unavailable,'#!/bin/sh\nexit 90\n',{mode:0o755});
    const build=invoke();
    rmSync(unavailable);
    assert.equal(build.status, 0, build.stderr);
    assert.doesNotMatch(build.stdout+build.stderr, /private-user|same\.host|nix\/store/);
    const logs=join(directory,'nixcache-build-log');
    for(const file of ['events.log','timing.json']){
      const plain = join(directory,file+'.gz');
      run('nixcache',['artifact','open','diagnostic',join(logs,file+'.gz.enc'),plain,...context()]);
      writeFileSync(join(logs,file),gunzipSync(readFileSync(plain)));
    }
    const observed = JSON.parse(readFileSync(join(directory,'reuse-evidence.json')));
    assert.equal(observed.before, undefined);
    assert.deepEqual(observed.copies, {});
    const events = readFileSync(join(logs,'events.log'),'utf8');
    assert.equal(events.split('nixcache-build-invoked').length - 1, 1);
    const marker = 'nixcache-built-' + directory.split('/').pop();
    assert.equal(events.split(marker).length - 1, 1);
    assert.ok(!build.output.slice(1).join('').includes(marker));
    const timing = JSON.parse(readFileSync(join(logs,'timing.json')));
    const builds = timing.activities.filter(a=>a.kind==='build');
    assert.equal(timing.complete,true);
    assert.equal(builds.length,3);
    assert.equal(builds.filter(a=>a.path.endsWith('-shared-nixcache-dep.drv')).length,1);
    assert.ok(builds.every(a=>Number.isSafeInteger(a.durationMs) && a.durationMs>=0));
    console.log('登记耗时',registration.finishedAtMs-registration.startedAtMs,'ms，求值耗时',registration.evaluatedAtMs-registration.startedAtMs,'ms');
    const built = JSON.parse(readFileSync(buildFile));
    const roots = built.map(item => item.outputs.out);
    assert.equal(roots.length, 2);
    assert.equal(new Set(roots).size, 2);
    // 较新的 Nix 仅在实际构建的结果中附带根派生时间。预演仍须选中相同的派生和输出。
    assert.deepEqual(registered.targets, built.map(({drvPath,outputs}) => ({drvPath,outputs})));
    const [one, two] = roots.map(path => readFileSync(path, 'utf8'));
    const dev = registered.targets.find(t=>t.outputs.dev).outputs.dev;
    assert.equal(readFileSync(dev,'utf8').trim(),'headers');
    assert.deepEqual(readFileSync(join(session, 'notified'), 'utf8').trim().split(/\s+/).sort(), [one,...roots,dev].sort());
    delete env.FIXTURE_REGISTERED;
    assert.equal(one, two);
    assert.match(one, /-shared-nixcache-dep$/);
    assert.equal(readFileSync(one, 'utf8'), directory.split('/').pop());
    for (const root of roots) assert.equal(run('nix-store', ['--query', '--references', root]).trim(), one);

    // 整个平台只有一个失败的系统根时，仍要交付目标图。成功依赖由工具查询，
    // 禁止从 stdout 猜测、重复构建或把先前另一个系统根混入本次结果。
    const original = readFileSync(join(cwd,'flake.nix'),'utf8');
    const failing = original.replace('printf %s $shared > $out','exit 1')
      .replace('system-manager."same.host" = item "cache-two";','');
    writeFileSync(join(cwd,'flake.nix'),failing);
    rmSync(buildFile);
    run('git',['add','flake.nix']);
    commit();
    for (const name of ['input-id','build-targets.json','build-targets.sha256','reuse-evidence.json','registration.json']) rmSync(join(directory,name));
    save();
    run('nixcache',registerArgs());
    const failed=invoke();
    assert.notEqual(failed.status,0);
    assert.doesNotMatch(failed.stderr,/nixcache-build-invoked|private-user/);
    const {failedBuild} = JSON.parse(readFileSync(join(directory,'failed-build.json')));
    assert.equal(failedBuild.length,1);
    assert.ok(failedBuild[0].endsWith('-cache-one.drv'));
    const graph = run('nix-store',['--query','--requisites','--include-outputs',...failedBuild]).split('\n');
    assert.ok(graph.includes(one));
    assert.ok(!roots.some(root=>graph.includes(root)));
    const evidence = JSON.parse(readFileSync(join(directory,'reuse-evidence.json')));
    assert.equal(evidence.status,failed.status);
    assert.ok(evidence.finishedAtMs >= evidence.startedAtMs);

    // 另一次尝试中选中的分支求值失败，不能删掉它继续登记其他配置。
    const broken = env.RUNNER_TEMP = join(directory,'broken');
    mkdirSync(broken);
    writeFileSync(join(cwd,'flake.nix'), original.replace('item "cache-two"','throw "bad target"'));
    run('git',['add','flake.nix']);
    commit();
    save();
    env.GITHUB_RUN_ATTEMPT = '4';
    const failedRegistration = spawnSync('nixcache', registerArgs(), {cwd,env,encoding:'utf8'});
    assert.notEqual(failedRegistration.status, 0);
    assert.equal(JSON.parse(readFileSync(join(broken,'registration.json'))).success, false);
    assert.ok(!existsSync(join(broken,'build-targets.json')));
  } finally { rmSync(directory, { recursive:true, force:true }); }
});
