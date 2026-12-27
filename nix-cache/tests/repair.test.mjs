import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { invalidArtifacts, invalidRuns } from './repair-cases.mjs';

const workflow = name => readFileSync(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');

test('独立修复、手动灾备复核和领取均按本次运行保存匿名成本，领取不授予包写权限', () => {
  const source = workflow('repair-nix-cache');
  for (const stage of ['repair','repair-recovered','claim']) {
    const job = source.split('\n  '+stage+':\n')[1]?.split(/\n  [\w-]+:\n/)[0];
    assert.ok(job,stage);
    assert.match(job,/uses: ZihanType\/nixcache-oci\/actions\/install@v13\.0\.4/);
    assert.ok(job.includes('NIXCACHE_OPERATIONS: ${{ runner.temp }}/'+stage+'.private'));
    assert.match(job,/if: always\(\)[^\n]*\n +continue-on-error: true\n +uses: ZihanType\/nixcache-oci\/actions\/cost@v13\.0\.4/);
    assert.ok(job.includes('stage: '+stage+'\n'));
    if (stage === 'claim') assert.doesNotMatch(job,/packages: write/);
    if (stage === 'repair-recovered') {
      assert.match(job,/github.event_name == 'workflow_dispatch' && github.ref == 'refs\/heads\/main'/);
      assert.match(job,/group: nixcache-operations/);
      assert.match(job,/nixcache snapshot repair-recovered/);
      assert.doesNotMatch(job,/actions: write|ARTIFACT_KEY|--source-run|checkout@/);
    }
  }
});

test('只有独立修复工作流在原构建结束后排队复核，验收不申请写权限', () => {
  const [repair, claim, dispatch] = workflow('repair-nix-cache').split(/\n  (?:claim|dispatch):/);
  const build = workflow('build-nix-cache');
  const deploy = workflow('deploy-nix-cache-worker');
  for (const source of [build, deploy, workflow('gc-nix-cache')]) {
    assert.match(source, /^concurrency:\n  group: nixcache-operations\n  queue: max\n  cancel-in-progress: false/m);
  }
  assert.match(repair,/^  repair:\n    concurrency:\n      group: nixcache-operations\n      queue: max\n      cancel-in-progress: false/m);
  assert.doesNotMatch(repair,/^concurrency:/m);
  assert.match(claim, /needs: repair/);
  assert.match(claim, /needs.repair.result == 'success'/);
  assert.match(claim, /github.event.workflow_run.conclusion == 'success'/);
  assert.match(claim, /actions: read\n      packages: read\n      id-token: write/);
  assert.match(claim, /node nix-cache\/reverify.mjs claim/);
  assert.match(dispatch, /needs: claim/);
  assert.match(dispatch, /needs.claim.outputs.attempt == github.run_attempt/);
  assert.match(dispatch, /actions: write/);
  assert.match(dispatch, /node nix-cache\/reverify.mjs dispatch/);
  assert.doesNotMatch(claim + dispatch, /concurrency:|packages: write|NIX_SIGNING_KEY|CLOUDFLARE/);
  assert.doesNotMatch(dispatch, /id-token:|packages:|secrets\.|nixcache-oci/);
  assert.match(repair, /workflow_run:\n    workflows: \[build-nix-cache\]\n    types: \[completed\]\n    branches: \[main\]/);
  assert.match(repair, /id-token: write/);
  assert.match(repair, /uses: ZihanType\/nixcache-oci\/actions\/install@v13\.0\.4/);
  assert.match(repair, /nixcache snapshot repair/);
  assert.match(repair, /packages: write/);
  assert.doesNotMatch(repair, /checkout@|SIGNING_KEY|CLOUDFLARE|actions: write/);
  assert.match(deploy, /NIXCACHE_REPAIR_WORKFLOW_REF: ZihanType\/public-nix-ci\/\.github\/workflows\/repair-nix-cache.yml@refs\/heads\/main/);
  assert.doesNotMatch(build.split('\n  verify-publication:')[1].split('\n  report-uploads:')[0],
    /actions: write|packages: write|snapshot repair|gh workflow/);
  assert.match(build,/name: 记录原快照只读复验结果/);
  assert.match(build.split('\n  plan-recovery:')[1],/github.run_attempt == needs.publish-index.outputs.round/);
});

test('按尝试选取唯一的加密附件，拒绝冒名工作流、外仓、过期和错误运行', t => {
  const step = workflow('repair-nix-cache').match(/id: evidence[\s\S]+?run: \|\n((?:          .*\n)+)/)[1];
  const root = mkdtempSync(join(tmpdir(), 'repair-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const event = join(root, 'event');
  const output = join(root, 'output');
  writeFileSync(join(root, 'gh'), '#!/bin/bash\nset -eu\n[[ "$*" == "api repos/owner/ci/actions/runs/33/artifacts?name=nixcache-repair-attempt-2" ]]\necho "$REPLY_JSON"\n', {mode:0o700});
  const run = { id:33, run_attempt:2, head_sha:'a'.repeat(40), path:'.github/workflows/build-nix-cache.yml',
    head_branch:'main', repository:{id:8}, head_repository:{id:8}, event:'schedule', conclusion:'failure' };
  const artifact = { id:44, name:'nixcache-repair-attempt-2', expired:false, size_in_bytes:200,
    workflow_run:{ id:33, head_sha:run.head_sha, head_branch:'main', repository_id:8, head_repository_id:8 }};
  function inspect(override = {}, artifacts = [artifact]) {
    writeFileSync(event, JSON.stringify({action:'completed',workflow_run:{...run,...override}}));
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-euo','pipefail','-c',step], {encoding:'utf8', env:{
      PATH:root + ':' + process.env.PATH, GITHUB_EVENT_PATH:event, GITHUB_OUTPUT:output,
      GITHUB_REPOSITORY:'owner/ci', GITHUB_REPOSITORY_ID:'8',
      REPLY_JSON:JSON.stringify({total_count:artifacts.length, artifacts}),
    }});
    return [result.status,readFileSync(output,'utf8').trim()];
  }
  assert.deepEqual(inspect(),[0,'artifact=44']);
  assert.deepEqual(inspect({},[]),[0,'']);
  for (const change of invalidRuns) {
    assert.notEqual(inspect(change)[0],0);
  }
  for (const item of invalidArtifacts(artifact)) {
    assert.notEqual(inspect({},[item])[0],0);
  }
  const invalid = {head_sha:'invalid'};
  assert.notEqual(inspect(invalid,[{...artifact,workflow_run:{...artifact.workflow_run,...invalid}}])[0],0);
  assert.notEqual(inspect({},[artifact,artifact])[0],0);
});
