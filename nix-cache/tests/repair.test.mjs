import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = name => readFileSync(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');

test('修复和领取分别串行写入 GHCR，手动复核不需要原快照或私钥', () => {
  const source = workflow('repair-nix-cache');
  for (const stage of ['repair','repair-recovered','claim']) {
    const job = source.split('\n  '+stage+':\n')[1]?.split(/\n  [\w-]+:\n/)[0];
    assert.ok(job,stage);
    assert.match(job,/uses: ZihanType\/nixcache-oci\/actions\/install@v20\.0\.1/);
    assert.doesNotMatch(job,/id-token|actions\/cost|METADATA_URL|NIXCACHE_OPERATIONS|actions: write/);
    assert.match(job,/packages: write/);
    assert.match(job,/group: nixcache-operations/);
    assert.doesNotMatch(job,/checkout@|node nix-cache/);
    if (stage === 'repair-recovered') {
      assert.match(job,/github.event_name == 'workflow_dispatch' && github.ref == 'refs\/heads\/main'/);
      assert.match(job,/group: nixcache-operations/);
      assert.match(job,/nixcache snapshot repair-recovered/);
      assert.doesNotMatch(job,/actions: write|ARTIFACT_KEY|--source-run|checkout@/);
    }
  }
});

test('只有独立修复工作流在原构建结束后排队复核，验收不申请写权限', () => {
  const [repair, dispatch] = workflow('repair-nix-cache').split(/\n  dispatch:/);
  const build = workflow('build-nix-cache');
  for (const source of [build, workflow('gc-nix-cache')]) {
    assert.match(source, /^concurrency:\n  group: nixcache-operations\n  queue: max\n  cancel-in-progress: false/m);
  }
  assert.match(repair,/^  repair:\n    concurrency:\n      group: nixcache-operations\n      queue: max\n      cancel-in-progress: false/m);
  assert.doesNotMatch(repair,/^concurrency:/m);
  assert.match(repair, /nixcache ci recheck select/);
  assert.match(repair,/nixcache snapshot claim-retries/);
  assert.match(repair, /--tool-repository ZihanType\/nixcache-oci/);
  for (const stage of ['origin','select','preflight']) {
    const job=repair.split('\n  '+stage+':\n')[1].split(/\n  [\w-]+:\n/)[0];
    assert.doesNotMatch(job,/actions: write|packages: write/);
    assert.match(job,/nixcache ci (?:origin|recheck)/);
  }
  for (const stage of ['select','claim','preflight']) {
    assert.ok((repair+dispatch).includes('!cancelled() && needs.'+stage+'.outputs.attempt == github.run_attempt'));
    assert.ok((repair+dispatch).includes("needs."+stage+".outputs.plans != '[]'"));
  }
  assert.match(dispatch, /needs: preflight/);
  assert.match(dispatch, /needs.preflight.outputs.attempt == github.run_attempt/);
  assert.match(dispatch, /actions: write/);
  assert.match(repair, /nixcache ci recheck preflight/);
  assert.doesNotMatch(dispatch,/checkout@|node nix-cache/);
  assert.match(dispatch,/nixcache rerun-jobs/);
  assert.doesNotMatch(dispatch, /id-token:|packages:|secrets\.|artifact-key|snapshot claim-retries/);
  assert.match(repair, /workflow_run:\n    workflows: \[build-nix-cache\]\n    types: \[completed\]\n    branches: \[main\]/);
  assert.doesNotMatch(repair, /id-token:|NIXCACHE_METADATA_URL/);
  assert.match(repair, /uses: ZihanType\/nixcache-oci\/actions\/install@v20\.0\.1/);
  assert.match(repair, /nixcache ci origin/);
  assert.match(repair, /continue-on-error: true[\s\S]*repair\.enc[\s\S]*retention-days: 7/);
  assert.match(repair, /steps.diagnostic.outcome == 'failure'/);
  assert.match(repair, /packages: write/);
  assert.doesNotMatch(repair, /SIGNING_KEY|CLOUDFLARE|actions: write/);
  assert.doesNotMatch(build.split('\n  verify-publication:')[1].split('\n  report-uploads:')[0],
    /actions: write|packages: write|snapshot repair|gh workflow/);
  assert.match(build,/name: 记录原快照只读复验结果/);
  assert.match(build.split('\n  plan-recovery:')[1],/github.run_attempt == needs.publish-index.outputs.round/);
});
