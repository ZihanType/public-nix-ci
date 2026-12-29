// ADR-0007：公共 CI 只根据系统平台选择 Runner，构建目标由私有 flake 提供。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { appendFileSync, linkSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { inputIdentity } from './lock-file.mjs';
import { reuseEvidence } from './reuse-evidence.mjs';
import { buildPlan } from './build-plan.mjs';
import { buildLog } from './build-log.mjs';

const runners = new Map([
  ['aarch64-darwin', 'macos-26'],
  ['x86_64-linux', 'ubuntu-22.04'],
]);

// 登记、构建和选择回执均使用同一份 Runner 映射。
export function supportedSystem(system) {
  return runners.has(system);
}

export function planSystems(counts) {
  const targets = [], missing = [];
  for (const [system, count] of Object.entries(counts)) {
    if (count === 0) continue;
    assert.ok(Number.isSafeInteger(count) && count > 0, '平台配置数量无效');
    const runner = runners.get(system);
    if (!runner) missing.push(system);
    else targets.push({ system, runner });
  }
  assert.ok(!missing.length, '缺少 Runner 映射：' + JSON.stringify(missing));
  assert.ok(targets.length, 'ci.builds 中的正式配置集合为空');
  return targets;
}

export function buildTargets(system, managers) {
  assert.ok(supportedSystem(system), '不支持的构建平台');
  const targets = [];
  for (const [manager, names] of Object.entries(managers)) {
    // 双引号保留名称中的点号，拒绝会改变属性路径或输出选择的字符。
    assert.ok(/^[a-zA-Z0-9_-]+$/.test(manager), '配置管理器名称含不支持的字符');
    for (const name of names) {
      assert.ok(/^[a-zA-Z0-9_@.+-]+$/.test(name), '配置实例名称含不支持的字符');
      targets.push(`path:.#ci.builds.${system}."${manager}"."${name}"`);
    }
  }
  assert.ok(targets.length, '该平台已无配置，请重新运行完整工作流');
  return targets;
}

function evaluate(path, expression) {
  return JSON.parse(execFileSync('nix', ['eval', '--no-update-lock-file', '--json', path, '--apply', expression],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
}

function scope(dir, system, repo) {
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: runAttempt } = process.env;
  const inputId = readFileSync(join(dir, 'input-id'), 'utf8').trim();
  assert.ok(repo && system && inputId, '缺少本轮输入或构建上下文');
  // 与工具的正 u64 编号一致。保留十进制文本，避免 JSON 数字丢失精度。
  for (const id of [runId, runAttempt]) {
    assert.ok(/^[1-9][0-9]*$/.test(id) && BigInt(id) < 2n ** 64n, '无效运行编号或尝试编号');
  }
  assert.ok(inputId === inputIdentity(), '私有提交或锁文件与本轮输入不符');
  // 预热允许改写 flake.lock，其他配置变动不能沿用旧目标。
  execFileSync('git', ['diff', '--quiet', 'HEAD', '--', '.', ':(exclude)flake.lock']);
  return { runId, runAttempt, repo, system, inputId };
}

function platform(system) {
  const builds = evaluate(`path:.#ci.builds.${system}`,
    'builtins.mapAttrs (_: builtins.mapAttrs (_: target: target.drvPath))');
  const managers = Object.fromEntries(Object.entries(builds).map(([m,items]) => [m,Object.keys(items)]));
  const derivations = [...new Set(Object.values(builds).flatMap(Object.values))];
  return { derivations, targets: buildTargets(system, managers) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_OUTPUT, RUNNER_TEMP } = process.env;
  const { values } = parseArgs({args:process.argv.slice(3),options:{
    repo:{type:'string'}, system:{type:'string'}, live:{type:'boolean'}, observe:{type:'string',default:'false'},
    'build-session':{type:'string'}, 'proxy-port':{type:'string'}, 'log-dir':{type:'string'},
  }});
  const {repo, system, live, 'build-session':session, 'proxy-port':port} = values;
  assert.ok(['true','false'].includes(values.observe), '无效观测选项');
  const observe = values.observe === 'true';
  if (process.argv[2] !== 'plan') {
    assert.ok(supportedSystem(system), '构建平台缺失或不支持');
    assert.ok(session === undefined || session.length > 0, '缺少构建会话');
  }
  if (process.argv[2] === 'plan') {
    // 只取各平台的数量，避免强制求值其他平台的配置或将实例名带入矩阵。
    const counts = evaluate('path:.#ci.builds',
      'builtins.mapAttrs (_: managers: builtins.foldl\' (n: targets: n + builtins.length (builtins.attrNames targets)) 0 (builtins.attrValues managers))');
    const targets = planSystems(counts);
    console.log('本轮构建平台', targets);
    appendFileSync(GITHUB_OUTPUT, 'targets=' + JSON.stringify(targets) + '\n');
  } else if (process.argv[2] === 'register') {
    const registration = {startedAtMs:Date.now(), success:false};
    try {
      const identity = scope(RUNNER_TEMP, system, repo);
      // 由 Nix 给出每个目标实际选中的输出。预演禁止代换，避免在读取代理启动前请求远端。
      // 这里只枚举实例名，派生和默认输出由一次 Nix 预演共同求值。
      registration.discoveryAtMs = Date.now();
      const managers = evaluate(`path:.#ci.builds.${system}`, 'builtins.mapAttrs (_: builtins.attrNames)');
      const targets = buildTargets(system, managers);
      registration.discoveredAtMs = Date.now();
      const result = execFileSync('nix',
        ['build', '--dry-run', '--offline', '--no-update-lock-file', '--no-link', '--json', ...targets],
        {encoding:'utf8', stdio:['ignore','pipe','pipe']});
      registration.evaluatedAtMs = Date.now();
      // 只取预演中 Nix 实际选定的输出，保留多输出语义，无需再次求值 flake。
      const selected = JSON.parse(result);
      assert.ok(selected.length && selected.every(t => t.drvPath && Object.keys(t.outputs).length), '构建目标未选定输出');
      registration.selectedAtMs = Date.now();
      const manifest = JSON.stringify({...identity, targets:selected});
      const digest = createHash('sha256').update(manifest).digest('hex');
      writeFileSync(join(RUNNER_TEMP, 'build-targets.sha256'), digest, { mode:0o600, flag:'wx' });
      // 摘要先到，完整目标文件一次出现。独占创建拒绝覆盖另一次登记。
      const pending = join(RUNNER_TEMP, 'build-targets.pending');
      writeFileSync(pending, manifest, {mode:0o600, flag:'wx'});
      linkSync(pending, join(RUNNER_TEMP, 'build-targets.json'));
      unlinkSync(pending);
      registration.success = true;
    } finally {
      if (observe) {
        registration.finishedAtMs = Date.now();
        try {
          writeFileSync(join(RUNNER_TEMP,'registration.json'), JSON.stringify(registration), {mode:0o600});
        } catch { console.log('::warning::缺少目标登记耗时。'); }
      }
    }
  } else if (process.argv[2] === 'build') {
    // --keep-going 失败时 stdout 可能完全为空。保留同一批目标的派生供失败收尾使用。
    let targets, derivations;
    const options = [];
    if (session) {
      const digest = readFileSync(join(RUNNER_TEMP, 'build-targets.sha256'), 'utf8');
      const manifest = readFileSync(join(RUNNER_TEMP, 'build-targets.json'));
      const registered = JSON.parse(manifest);
      const sameRound = Object.entries(scope(RUNNER_TEMP, system, repo)).every(([k,v]) => registered[k] === v);
      assert.ok(sameRound && createHash('sha256').update(manifest).digest('hex') === digest,
        '构建输入与已登记目标不符');
      derivations = [...new Set(registered.targets.map(t => t.drvPath))];
      // 直接构建已登记的派生与输出，防止重新求值改变输出选择。
      targets = registered.targets.map(t => t.drvPath + '^' + Object.keys(t.outputs).join(','));
      options.push('--option', 'post-build-hook', readFileSync(join(session, 'hook'), 'utf8').trim());
    } else {
      ({derivations, targets} = platform(system));
    }
    console.log(`构建 ${system} 的 ${targets.length} 个配置`);
    // 工作流将描述符 3 接到网页日志。Nix 子进程只继承下面声明的三个标准流。
    const plan = live
      ? buildPlan(line => writeSync(3, line + '\n'))
      : null;
    const evidence = observe ? reuseEvidence(RUNNER_TEMP, derivations, {session,port}) : null;
    const child = spawn('nix', ['build', ...options, ...(evidence ? ['--log-format', 'internal-json'] : []), '--keep-going', '--no-update-lock-file', '--json',
      '--out-link', join(RUNNER_TEMP, 'result'), ...targets], { stdio: ['ignore', 'pipe', 'pipe'] });
    // exit 是 Nix 退出边界。等待 close 收完复制事件后再保存，不让输出排空缩短收尾。
    let finishedAtMs;
    child.once('exit', () => { finishedAtMs = Date.now(); });
    const output = [];
    child.stdout.on('data', chunk => output.push(chunk));
    // 包装脚本提供独立的私有目录。按行处理和保存原始字节共用同一次构建。
    const dir = values['log-dir'];
    const recording = dir && evidence ? buildLog(dir, child.stderr) : null;
    const log = createInterface({ input: child.stderr, crlfDelay: Infinity });
    log.on('line', line => {
      if (!recording) process.stderr.write(line + '\n');
      if (evidence) evidence.line(line, message=>plan?.line(message),recording?.observe);
      else plan?.line(line);
    });
    const [status, signal] = await once(child, 'close');
    evidence?.finish(finishedAtMs,status);
    plan?.finish(status === 0);
    const timed = await recording?.finish(finishedAtMs,status === 0);
    if (live && timed === false) writeSync(3, '::warning::平台构建计时记录不完整。\n');
    if (signal || status === null) throw new Error('构建进程已中断');
    if (status !== 0) {
      const failedBuild = derivations;
      writeFileSync(join(RUNNER_TEMP, 'failed-build.json'), JSON.stringify({failedBuild}), {mode:0o600,flag:'wx'});
      // 保留非零结果，交给 private-run.sh 加密失败诊断。
      process.exitCode = status;
    } else {
      writeFileSync(join(RUNNER_TEMP, 'build.json'), Buffer.concat(output), {mode:0o600,flag:'wx'});
    }
  } else throw new Error('需要指定 plan、register 或 build');
}
