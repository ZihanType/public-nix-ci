import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function runMigration(extraEnv = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'nixcache-migration-test-'));
  try {
    return spawnSync(process.execPath, [
      '--import', fileURLToPath(new URL('./migration-fixture.mjs', import.meta.url)),
      fileURLToPath(new URL('../migrate-private.mjs', import.meta.url)), '--migrate',
    ], { encoding: 'utf8', env: { ...process.env, GITHUB_TOKEN: 'mock-credential', RUNNER_TEMP: directory, MOCK_TARGET_PUBLIC: 'false', ...extraEnv } });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('迁移包括分片引用的 NAR，并更新根索引命名空间及所有清单摘要', () => {
  const result = runMigration();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"cacheEntries":2/);
});

test('目标包公开时，在任何注册表写入前停止迁移', () => {
  const result = runMigration({ MOCK_TARGET_PUBLIC: 'true' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /目标包未确认是 private/);
});
