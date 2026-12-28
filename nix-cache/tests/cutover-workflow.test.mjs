import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drill, production, profile } from '../cutover/flow/evidence.mjs';
import { generate } from '../cutover/flow/generate.mjs';

test('正式入口固定在 main，核实两代上线开关，保留每四小时预热',()=>{
  const workflow=name=>readFileSync(new URL('../../.github/workflows/'+name+'.yml',import.meta.url),'utf8');
  const file=workflow('backup-nix-cache');
  assert.equal(file,generate(production));
  const prefix=file.split('\n  import:')[0];
  assert.match(prefix,/github\.ref == 'refs\/heads\/main'.*workflow_dispatch/);
  assert.match(prefix,/github\.run_attempt == '1' && github\.workflow_sha == github\.sha/);
  assert.match(prefix,/CUTOVER_OPERATION: \$\{\{ inputs\.operation \}\}/);
  for (const name of ['NIXCACHE_ROLLOUT','NIXCACHE_GHCR_ROLLOUT'])
    assert.ok(prefix.includes(name+': ${{ vars.'+name+' }}'));
  const jobs=file.split(/^  [a-z0-9-]+:\n    (?:name|needs)/m);
  for (const job of jobs.slice(1)) {
    const gate=job.split('    runs-on:')[0];
    if (!gate.includes('按原始快照验收缓存')) assert.match(gate,/github\.run_attempt == '1'/);
    else {
      assert.doesNotMatch(gate,/github\.run_attempt == '1'/);
      assert.match(gate,/github\.triggering_actor == 'ZihanType'/);
      assert.match(gate,/needs\.publish-index\.outputs\.round == '1'/);
      assert.match(job,/packages: read/);
      assert.match(job,/name: cutover-mapping-1\n/);
      assert.match(job,/name: cutover-evidence-\$\{\{ github.run_attempt \}\}/);
    }
  }
  assert.match(workflow('build-nix-cache'),/cron: "37 \*\/4 \* \* \*"/);
});

test('同一入口生成两种固定配置，演练无生产包、生产私钥、私有输入和 OIDC',()=>{
  const current=readFileSync(new URL('../../.github/workflows/backup-nix-cache.yml',import.meta.url),'utf8');
  assert.equal(current,generate(profile));
  const sample=generate(drill), live=generate(production);
  assert.doesNotMatch(sample,/public-nix-ci-private|secrets\.NIX_SIGNING_KEY|PRIVATE_REPO|id-token:|metadata-url|NIXCACHE_METADATA_URL|actions\/install@v14/);
  assert.match(sample,/refs\/heads\/platform\/11-verify/);
  assert.match(sample,/seed-v13\.sh/);
  assert.match(sample,/build-release-tool\.sh aarch64-apple-darwin/);
  assert.match(sample,/uses: \.\/cutover-tool\/actions\/capture/);
  assert.match(sample,/nix-cache\/cutover\/drill\/flake/);
  assert.doesNotMatch(sample,/steps\.signing\.outputs|signing-key:/);
  assert.match(sample,/cloud\.mjs signing[\s\S]*NIX_SIGNING_KEY=.*signing\.key/);
  assert.match(live,/refs\/heads\/main/);
  assert.match(live,/id-token: write[\s\S]+actions\/install@v13\.0\.4[\s\S]+artifact open backup/);
  assert.equal(live.match(/id-token: write/g).length,1);
  assert.match(live,/PRIVATE_REPO_ACCESS_TOKEN/);
  assert.doesNotMatch(live,/seed-v13|drill\/flake|compile-linux/);
  for (const workflow of [sample,live]) {
    assert.match(workflow,/group: nixcache-operations\n  queue: max\n  cancel-in-progress: false/);
    assert.equal(workflow.match(/concurrency:/g).length,1);
    assert.deepEqual([...workflow.split('concurrency:')[0].matchAll(/^      ([a-z_]+):$/gm)].map(m=>m[1]),
      ['operation','source_run','source_attempt','evidence_id','proof']);
    assert.doesNotMatch(workflow,/repository_dispatch|^  (schedule|push|report-uploads|plan-recovery):|steps\.policy|nix flake update/m);
    const [migration,cleanup]=workflow.split('\n  cleanup:\n');
    assert.doesNotMatch(migration,/cloud\.mjs cleanup/);
    assert.match(migration,/needs: .*guard.*\n    if: .*operation == 'migrate'/);
    assert.match(migration,/name: Build .*matrix.target.system/);
    assert.match(migration,/cloud\.mjs receipts[\s\S]*actions\/finish[\s\S]*reason: manual[\s\S]*cloud\.mjs commit/);
    assert.match(migration,/actions\/verify[\s\S]*全平台完整验收通过 · GHCR[\s\S]*cloud\.mjs evidence[\s\S]*保存清理证据/);
    // 一次性工作流关闭日常观测。验收保留 Action 原始摘要，不读取或交付未采集的计时。
    assert.match(migration,/NIXCACHE_OBSERVE: 'false'/);
    assert.doesNotMatch(migration,/verify-timing\.json|verification-timing\.json|nixcache-verification-attempt-/);
    assert.match(cleanup,/needs: guard\n    if: .*operation == 'cleanup'/);
    assert.match(cleanup,/cloud\.mjs cleanup[\s\S]*if: always\(\)[\s\S]*progress\.enc/);
    assert.doesNotMatch(cleanup,/id-token:|SIGNING_KEY|NIXCACHE_METADATA|build-systems/);
  }
});

test('导入、接续和独立重建必须使用同一完整工具修订',()=>{
  const files=[
    '../cutover/drill/build.sh','../cutover/import/build.sh','../cutover/drill/record.py',
    '../cutover/drill/test.py','../cutover/flow/test.py',
    '../../.github/workflows/backup-nix-cache.yml','../../.github/workflows/rehearse-rebuild.yml',
  ];
  assert.match(profile.toolSha,/^[0-9a-f]{40}$/);
  for (const file of files) {
    const text=readFileSync(new URL(file,import.meta.url),'utf8');
    assert.ok(text.includes(profile.toolSha),file);
  }
});

test('首次导入只在原维护作业读取旧记录和使用签名，接续跳过所有旧版、准备与提交步骤',()=>{
  const [start,after]=generate(production).split('\n  validate-runtime:');
  const job=start.split('\n  import:')[1];
  const steps=job.split(/^      - /m).slice(1);
  for (const label of ['actions/install@v13.0.4','nixcache backup','nixcache-cutover prepare',
    '先交付加密计划','nixcache-cutover commit']) {
    const step=steps.find(s=>s.includes(label));
    assert.match(step,/if: inputs\.source_run == ''/);
  }
  const resume=steps.find(s=>s.includes('cloud.mjs resume'));
  assert.match(resume,/if: inputs\.source_run != ''/);
  assert.doesNotMatch(resume,/METADATA_URL|NIX_SIGNING_KEY|backup|commit/);
  assert.doesNotMatch(after,/METADATA_URL|actions\/install@v13|id-token:|nixcache backup/);
  assert.equal((job.match(/secrets.NIX_SIGNING_KEY/g) || []).length,1);
  assert.equal((after.match(/secrets.NIX_SIGNING_KEY/g) || []).length,1);
  assert.match(after,/artifact seal inputs[\s\S]*artifact open inputs[\s\S]*检出本轮私有提交[\s\S]*验证私有提交及锁文件/);
});

test('旧维护导出与打开密文失败时只公开阶段，不传播外部命令中的私有内容',t=>{
  const step=generate(production).split(/^      - /m).find(s=>s.includes('nixcache backup'));
  const script=step.split('        run: |\n')[1];
  const root=mkdtempSync(join(tmpdir(),'cutover-private-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'cutover'));
  for (const failure of ['backup','artifact']) {
    const result=spawnSync('bash',['-euo','pipefail','-c',`
      nixcache() {
        if [[ $1 == "$FAIL" ]]; then
          echo /nix/store/private-old-input >&2
          return 42
        fi
      }
      ${script}`],{encoding:'utf8',env:{RUNNER_TEMP:root,FAIL:failure}});
    assert.notEqual(result.status,0);
    assert.doesNotMatch(result.stdout+result.stderr,/private-old-input/);
    assert.match(result.stdout+result.stderr,/::error::/);
  }
});

test('清理只在本次派发内按完整批次串行接续，每段重新核实，异常或最终仍有剩余时停止',()=>{
  const [,first,second,last]=generate(production).split(/^  cleanup(?:-[23])?:\n/m);
  for (const [i,job] of [first,second,last].entries()) {
    const previous=['guard','cleanup','cleanup-2'][i];
    assert.ok(job?.includes('needs: '+previous+'\n'));
    assert.match(job,/if: inputs.operation == 'cleanup' && github.run_attempt == '1'/);
    if (i) {
      assert.ok(job.includes('needs.'+previous+".result == 'success'"));
      assert.ok(job.includes('needs.'+previous+".outputs.more == 'true'"));
    }
    assert.match(job,/node nix-cache\/cutover\/flow\/cloud.mjs cleanup[\s\S]*if: always\(\)/);
    assert.ok(job.includes('name: cutover-progress-'+(i+1)+'-'));
    assert.doesNotMatch(job,/continue-on-error|actions: write|id-token:|NIX_SIGNING_KEY|PRIVATE_REPO_ACCESS_TOKEN/);
  }
  assert.match(last,/if: steps.cleanup.outputs.more == 'true'[\s\S]*exit 1/);
});
