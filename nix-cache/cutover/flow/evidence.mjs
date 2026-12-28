// ADR-0024。只有改动受审源码和重新生成工作流才能更换目标。参数不接受包名或工具引用。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const shared = {
  repository:'ZihanType/public-nix-ci', workflow:'.github/workflows/backup-nix-cache.yml',
  version:'14.0.0', toolSha:'863b2a54be718463b17ce33ffba81374d0950936',
};
export const drill = {...shared, branch:'platform/11-verify', drill:true};
export const production = {...shared, branch:'main', drill:false,
  repo:'zihantype/public-nix-ci-private',
  // v14.0.0 正式清单 01016b5 中的 aarch64-darwin 发行文件，按下载字节核对。
  darwinDigest:'sha256:a9ba21154a50037f9bce8beb297d9155cb01bc0614236eb41ee7ab5c12e6cc9f',
  publicKey:'zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY='};
export const profile = production;

export const systems = ['x86_64-linux','aarch64-darwin'];
export const digest = body => 'sha256:' + createHash('sha256').update(body).digest('hex');
const digestPattern = /^sha256:[a-f0-9]{64}$/;
export const maxAge = 24*60*60*1000; // 首次冻结后只读复验窗口，下载和重跑均不刷新。
export function number(value) {
  assert.ok(typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

export function target({run,attempt,nonce}) {
  number(run);
  number(attempt);
  if (!profile.drill) {
    assert.equal(nonce,'production');
    return production.repo;
  }
  assert.match(nonce,/^[a-f0-9]{32}$/);
  return 'zihantype/nixcache-drill-migration-' + run + '-' + attempt + '-' + nonce;
}

export function both(keys) {
  assert.deepEqual(keys.toSorted(),systems.toSorted());
}

function origin(identity) {
  const {run,attempt,verificationAttempt=attempt,nonce,sha} = identity;
  assert.equal(attempt,'1');
  number(verificationAttempt);
  assert.match(sha,/^[a-f0-9]{40}$/);
  return {...profile, run, attempt, verificationAttempt, nonce, sha, repo:target(identity), kind:'evidence', operation:'migrate', level:'full'};
}

export function validate(record, identity, now=Date.now()) {
  for (const [key,value] of Object.entries(origin(identity))) assert.equal(record[key],value);
  const at = Date.parse(record.frozenAt);
  assert.ok(at <= now && now < at + maxAge);
  assert.match(record.publicKey,/^[a-zA-Z0-9._-]+:[A-Za-z0-9+/]{43}=$/);
  if (profile.drill) assert.notEqual(record.publicKey.split(':')[1],production.publicKey.split(':')[1]);
  assert.match(record.input,/^[a-f0-9]{40}-[a-f0-9]{64}$/);
  assert.ok(Number.isSafeInteger(record.privateCount) && record.privateCount > 0);
  for (const key of ['backupDigest','importDigest','baselineDigest','mappingDigest','snapshotDigest','indexDigest'])
    assert.match(record[key],digestPattern);
  assert.notEqual(record.indexDigest,record.importDigest);
  assert.notEqual(record.indexDigest,record.baselineDigest);
  both(Object.keys(record.probes));
  for (const {path, archive, manifest, size} of Object.values(record.probes)) {
    assert.match(path,/^\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-nixcache-probe$/);
    assert.match(archive,digestPattern);
    assert.match(manifest,digestPattern);
    assert.ok(Number.isSafeInteger(size) && size > 0);
  }
  for (const field of ['path','archive','manifest'])
    assert.equal(new Set(systems.map(system=>record.probes[system][field])).size,systems.length);
}

// 只在完整验收之后密封，清理时从三份有独立认证上下文的原件还原并逐项相等比较。
export function evidence({identity,mapping,plan,publicKey,attachments,now=Date.now()}) {
  const source = origin(identity), {round,prepared} = plan;
  const {backupDigest,importDigest,baselineDigest,privateCount} = mapping;
  assert.equal(mapping.kind,'mapping');
  assert.equal(mapping.workflowSha,identity.sha);
  for (const key of ['repo','run','attempt','toolSha']) assert.equal(mapping[key],source[key]);
  const attempt = number(identity.attempt);
  assert.equal(prepared.previous,baselineDigest);
  assert.equal(digest(prepared.body),prepared.digest);
  assert.equal(round.run,number(identity.run));
  assert.equal(round.attempt,attempt);
  assert.equal(round.repo,source.repo);
  assert.equal(round.failed,false);
  assert.equal(plan.publisher,attempt);
  assert.equal(plan.reason,'manual');
  both(plan.expected);
  both(Object.keys(plan.selection));
  both(Object.keys(round.receipts));
  const probes = {};
  for (const system of systems) {
    const envelope = round.receipts[system];
    assert.equal(plan.selection[system],attempt);
    assert.equal(envelope.attempt,attempt);
    assert.equal(digest(envelope.body),envelope.digest);
    const receipt = JSON.parse(envelope.body), {capture} = receipt;
    assert.equal(receipt.repo,round.repo);
    assert.equal(receipt.system,system);
    assert.equal(receipt.public_key,publicKey);
    assert.equal(receipt.origin.run_id,round.run);
    assert.equal(receipt.origin.run_attempt,attempt);
    assert.equal(capture.attempt,attempt);
    assert.equal(capture.input,round.input);
    assert.equal(capture.build_json_mode,'build-closure');
    assert.ok(capture.partial == null && Array.isArray(capture.runtime) && Array.isArray(capture.roots));
    assert.ok(capture.roots.length && capture.roots.every(p=>p!==capture.probe && capture.runtime.includes(p)));
    const hash = capture.probe.split('/').at(-1).slice(0,32);
    const entry = prepared.selected[hash], meta = entry.narinfo_meta;
    assert.equal(meta.store_path,capture.probe);
    assert.deepEqual(meta.references,[]);
    assert.equal(capture.private[hash].entry.narinfo_meta.store_path,capture.probe);
    probes[system] = {path:capture.probe, archive:entry.nar_digest, manifest:entry.manifest.digest, size:meta.file_size};
  }
  const record = {...source, publicKey, backupDigest, importDigest, baselineDigest, privateCount, probes,
    input:round.input, frozenAt:new Date(prepared.frozen_at*1000).toISOString(),
    indexDigest:prepared.digest, mappingDigest:digest(attachments.mapping), snapshotDigest:digest(attachments.snapshot)};
  validate(record,identity,now);
  return record;
}
