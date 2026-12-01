import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function run(mode) {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-retire-'));
  try {
    mkdirSync(join(directory, '.github/workflows'), { recursive: true });
    writeFileSync(join(directory, '.github/workflows/build-nix-cache.yml'), mode === 'still-reads' ? 'https://zihan-type.cachix.org' : 'private OCI');
    const record = join(directory, 'calls.json');
    const result = spawnSync(process.execPath, ['--import', fileURLToPath(new URL('./retire-cachix-fixture.mjs', import.meta.url)), fileURLToPath(new URL('../retire-cachix.mjs', import.meta.url))], {
      cwd: directory, encoding: 'utf8', env: {
        ...process.env, GITHUB_TOKEN: 'fixture', CACHIX_AUTH_TOKEN: 'fixture', CLEAR_CACHIX: 'true',
        NIXCACHE_VERIFIED_RUN: '42', NIXCACHE_SOURCE_SHA: 'a'.repeat(40), TEST_MODE: mode, TEST_RECORD: record,
      },
    });
    return { status: result.status, calls: JSON.parse(readFileSync(record)), stderr: result.stderr };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

test('提交不符、完整验证未执行、旧来源仍启用或旧发布者未结束时不能清空', () => {
  for (const mode of ['wrong-sha', 'skipped', 'still-reads', 'old-writer']) {
    const result = run(mode);
    assert.notEqual(result.status, 0, mode);
    assert.equal(result.calls.clearCalls, 0, mode);
  }
});

test('完整验证及退役条件全部满足才清空，并确认内容归零', () => {
  const result = run('ready');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.clearCalls, 1);
});
