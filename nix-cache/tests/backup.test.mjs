import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = name => readFileSync(new URL('../../.github/workflows/' + name + '-nix-cache.yml', import.meta.url), 'utf8');

test('手动备份和定时 GC 后的备份都在整轮互斥范围内，不能持有包权限或 Cloudflare 凭据', () => {
  const manual = workflow('backup');
  assert.match(manual, /^  workflow_dispatch:/m);
  assert.doesNotMatch(manual, /schedule:|actions\/gc@/);
  const gc = workflow('gc');
  assert.match(gc, /  backup:\n(?:    .*\n)*    needs: gc\n    if: .*github.event_name == 'schedule'/);
  for (const source of [manual, gc]) {
    assert.match(source, /^concurrency:\n  group: nixcache-operations\n  queue: max\n  cancel-in-progress: false/m);
    const job = source.split('\n  backup:\n')[1].split(/\n  [^ ]/)[0];
    assert.match(job, /id-token: write/);
    assert.match(job, /actions\/backup@v\d+\.\d+\.\d+/);
    assert.match(job, /artifact-key: .*secrets.NIXCACHE_ARTIFACT_KEY/);
    assert.doesNotMatch(job, /packages:|CLOUDFLARE|SIGNING_KEY|workflow_dispatch|concurrency:/);
  }
});
