// 逐项读取真实闭包的 narinfo；不下载 NAR，不以自动重试掩盖临时故障。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const closure = JSON.parse(readFileSync(process.env.NIXCACHE_CLOSURE_FILE, 'utf8'));
const base = new URL(process.env.NIXCACHE_WORKER_URL);
assert.equal(base.origin, 'https://nixcache.zihantype-nixcache.workers.dev');
const authorization = process.env.NIXCACHE_CLIENT_AUTH;
assert.match(authorization ?? '', /^Basic [A-Za-z0-9+/]+=*$/);
const paths = Array.isArray(closure.paths) ? closure.paths : Object.keys(closure.paths);
const hashes = paths.map(path => {
  const storePath = typeof path === 'string' ? path : path.path;
  const hash = storePath?.match(/^\/nix\/store\/([0123456789abcdfghijklmnpqrsvwxyz]{32})-/)?.[1];
  assert.ok(hash, '闭包中的路径格式必须有效');
  return hash;
});
const concurrency = Number(process.env.NIXCACHE_PROBE_CONCURRENCY ?? 32);
assert.ok(Number.isInteger(concurrency) && concurrency > 0 && concurrency <= 64);
const rounds = Number(process.env.NIXCACHE_PROBE_ROUNDS ?? 2);
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 5);
const report = { startedAt: new Date().toISOString(), paths: hashes.length, concurrency, rounds, checked: 0, failures: [] };
for (let round = 0; round < rounds; round++) {
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < hashes.length) {
      const hash = hashes[next++];
      try {
        const response = await fetch(new URL('/' + hash + '.narinfo', base), {
          headers: { Authorization: authorization }, signal: AbortSignal.timeout(90000),
        });
        const body = await response.text();
        if (response.status !== 200 || !body.includes('StorePath: /nix/store/' + hash + '-')) {
          report.failures.push({ round, hash, status: response.status, ray: response.headers.get('CF-Ray') });
        }
      } catch (error) {
        report.failures.push({ round, hash, error: error.name });
      }
      report.checked++;
    }
  }));
  console.log(JSON.stringify({ round, checked: report.checked, failures: report.failures.length }));
}
report.finishedAt = new Date().toISOString();
writeFileSync(process.env.NIXCACHE_PROBE_REPORT ?? 'metadata-probe.json', JSON.stringify(report, null, 2) + '\n');
assert.equal(report.failures.length, 0, `元数据请求有 ${report.failures.length} 次故障；无自动重试`);
