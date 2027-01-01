import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = operation => readFileSync(new URL('../../.github/workflows/' + operation + '-nix-cache.yml', import.meta.url), 'utf8');

test('同一互斥组内只用单台 Linux 手动重建，无旧索引、私有配置或签名权限', () => {
  const recovery = read('rebuild');
  assert.equal(recovery.split('\non:\n')[1].split(/\n\S/)[0].trim(), 'workflow_dispatch:');
  assert.match(recovery, /github.ref == 'refs\/heads\/main'/);
  assert.match(recovery, /\(vars.NIXCACHE_GHCR_ROLLOUT \|\| 'enabled'\) == 'enabled'/);
  assert.match(recovery, /vars.NIXCACHE_GHCR_ROLLOUT == 'acceptance'/);
  assert.match(recovery, /^concurrency:\n  group: nixcache-operations\n  queue: max\n  cancel-in-progress: false$/m);
  assert.deepEqual(recovery.match(/runs-on:.+/g), ['runs-on: ubuntu-latest']);
  assert.match(recovery, /permissions:\n      contents: read\n      packages: write/);
  assert.match(recovery, /uses: ZihanType\/nixcache-oci\/actions\/install@v20\.0\.1\s+[\s\S]*CACHE_TOKEN: \$\{\{ github.token \}\}[\s\S]*nixcache rebuild-index --repo "\$CACHE_REPO" --public-key "\$CACHE_PUBLIC_KEY"[\s\S]*--github-token-stdin/);
  assert.doesNotMatch(recovery, /matrix:|secrets\.|checkout@|install-nix|build-cache|artifact@|id-token:|actions:|NIX_SIGNING|D1|worker|metadata-url|continue-on-error/);
  for (const key of ['CACHE_REPO','CACHE_PUBLIC_KEY']) {
    const expected = read('build').split('\n').find(line => line.startsWith('  ' + key + ': '));
    assert.ok(expected && recovery.split('\n').includes(expected));
  }
});

test('构建在检出私有输入和派发平台之前只读检查重建是否仍在暂停', () => {
  const validate = read('build').split('\n  validate-runtime:')[1].split('\n  build-cache:')[0];
  assert.match(validate, /packages: read[\s\S]+actions\/install@[\s\S]+CACHE_TOKEN: \$\{\{ github.token \}\}[\s\S]*nixcache check-scheduling --repo "\$CACHE_REPO" --github-token-stdin[\s\S]+PRIVATE_REPO_ACCESS_TOKEN/);
  assert.doesNotMatch(validate, /packages: write/);
  const optional = validate.split(/^      - /m).filter(step=>step.includes('continue-on-error:'));
  assert.equal(optional.length,1);
  assert.match(optional[0],/if: always\(\)[\s\S]*uses: actions\/upload-artifact@[\s\S]*build-diagnostic\.enc/);
  assert.ok(validate.indexOf('nixcache check-scheduling') < validate.indexOf('nixcache ci source checkout'));
});

test('升级时先验证现有元数据，仅在 Darwin 平台作业运行发行件检查', () => {
  const workflow = read('build');
  const [validate, platform] = workflow.split('\n  build-cache:');
  assert.match(validate, /nixcache check-scheduling[\s\S]+if: vars\.NIXCACHE_GHCR_ROLLOUT == 'acceptance'\n[\s\S]+nixcache metadata --repo "\$CACHE_REPO" --public-key "\$CACHE_PUBLIC_KEY" --github-token-stdin[\s\S]+PRIVATE_REPO_ACCESS_TOKEN/);
  assert.doesNotMatch(workflow, /nixcache rebuild-index/);
  const build = platform.split('\n  publish-index:')[0];
  assert.match(build, /actions\/install@[\s\S]+if: runner\.os == 'macOS' && vars\.NIXCACHE_GHCR_ROLLOUT == 'acceptance'[\s\S]+codesign --verify --strict[\s\S]+nixcache --version[\s\S]+nixcache check-scheduling/);
});
