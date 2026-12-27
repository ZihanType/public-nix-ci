// 只用临时输入和合成的服务回读。通过工作流交给构建作业的目标、权限和清理范围验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { selectVerification } from '../verification.mjs';
import { inputIdentity } from '../lock-file.mjs';
import { coldTarget, rehearse, cleanup } from '../cold-target.mjs';

const revision = '1'.repeat(40), lock = Buffer.from('{"version":7}');
const external = ['https://cache.nixos.org', 'https://extra.example.org'];
const policy = {
  account:'test-account', repository:'example/ci', ownerId:31, production:'example/live',
  input:inputIdentity(lock, revision), external,
};
const job = {
  revision, lock, event:'workflow_dispatch', run:'351', attempt:'1',
  workflow:'example/ci/.github/workflows/cold-nix-cache.yml@refs/heads/main',
};

test('同一输入只开放本轮私有目标和约定的外部源，只有 A 另有按摘要读取权限', () => {
  const a = coldTarget(policy, {...job, scenario:'A'});
  const b = coldTarget(policy, {...job, scenario:'B', run:'352'});
  assert.equal(a.repo,'example/nixcache-cold-a-351');
  assert.equal(b.repo,'example/nixcache-cold-b-352');
  assert.deepEqual(a.archive,{kind:'scratch',readDigests:'example/live'});
  assert.deepEqual(b.archive,{kind:'private-package'});
  assert.deepEqual(a.external,external);
  assert.deepEqual(b.external,external);
  assert.equal(a.input,b.input);
  for (const change of [
    {revision:'2'.repeat(40)}, {lock:Buffer.from('{}')}, {event:'schedule'}, {scenario:'other'},
    {workflow:job.workflow.replace('cold-', 'build-')}, {run:'../live'},
    {workflow:job.workflow.replace('main', 'test')},
  ]) assert.throws(() => coldTarget(policy, {...job,scenario:'B',...change}));
});

// 第三方接口在本地只保留非敏感的资源身份和检查结论。
function fixture() {
  const inventory = new Map();
  return {
    inventory,
    async read(kind) { return structuredClone(inventory.get(kind) ?? null); },
    async create(kind, spec) {
      if (inventory.has(kind)) throw Error('同名目标已存在');
      const record = {...spec, id:kind + '-id'};
      inventory.set(kind,record);
      return {...structuredClone(record),created:true};
    },
    async remove(kind, {id}) {
      assert.equal(inventory.get(kind)?.id,id);
      inventory.delete(kind);
    },
    async inspect() {
      return {
        emptyIndex:true, markerOnly:true, visibility:'private', anonymousDenied:true,
        privateSources:[inventory.get('worker').repo], external, restoredReceipts:[], localPrivate:[],
      };
    },
  };
}
const build = {...job, scenario:'B'};

test('同名目标、包权限、Worker 绑定或 D1 身份无法确认时，不放行构建', async () => {
  for (const kind of ['worker','database','private-package']) {
    const service = fixture();
    service.inventory.set(kind, {name:'nixcache-cold-b-351', id:'already-here'});
    await assert.rejects(rehearse(policy,build,service,[]));
    assert.deepEqual([...service.inventory.keys()],[kind]);
  }
  for (const mismatch of [
    {emptyIndex:false}, {markerOnly:false}, {visibility:'public'}, {anonymousDenied:false},
    {privateSources:['example/live']}, {privateSources:['example/nixcache-cold-b-351','example/nixcache-cold-a-350']},
    {external:[...external,'https://old.example.org']}, {restoredReceipts:['old.enc']}, {localPrivate:['old']},
  ]) {
    const service = fixture(), inspect = service.inspect;
    service.inspect = async () => ({...await inspect(), ...mismatch});
    await assert.rejects(rehearse(policy,build,service,[]));
  }
  for (const [kind, change] of [
    ['database',{id:'other'}], ['database',{owner:'foreign'}], ['worker',{repo:'example/live'}],
    ['worker',{workflow:'build'}], ['worker',{database:'wrong-id'}],
    ['private-package',{owner:32}], ['private-package',{name:'live/nix-cache'}],
  ]) {
    const service = fixture(), read = service.read;
    service.read = async k => {
      const resource = await read(k);
      return resource && k === kind ? {...resource,...change} : resource;
    };
    await assert.rejects(rehearse(policy,build,service,[]));
  }
  // 预检后另一个作业抢先建包。即使名字与权限都匹配，也不能接管。
  const raced = fixture(), create = raced.create, partial = [];
  raced.create = async (kind,spec) => ({...await create(kind,spec),created:kind !== 'private-package'});
  await assert.rejects(rehearse(policy,build,raced,partial));
  await assert.rejects(cleanup(policy,build,raced,partial));
  assert.ok(raced.inventory.has('private-package'));
  const denied = fixture();
  denied.inspect = async () => { throw Error('鉴权失败'); };
  await assert.rejects(rehearse(policy,build,denied,[]));
  const service = fixture(), record = [];
  const result = await rehearse(policy,build,service,record);
  assert.equal(result.database,'database-id');
  assert.equal(service.inventory.get('worker').database,'database-id');
  assert.equal(service.inventory.get('worker').repo,result.repo);
  assert.equal(service.inventory.get('worker').workflow,job.workflow);
  assert.equal(service.inventory.get('private-package').owner,31);
});

test('只重试同一输入和本轮资源，逐项核实归属后才清理', async () => {
  for (const scenario of ['A','B']) {
    const first = {...job,scenario}, retry = {...first,attempt:'2'};
    const record = [], service = fixture();
    const plan = await rehearse(policy,first,service,record);
    const owned = scenario === 'A' ? 'scratch' : 'private-package';
    assert.deepEqual([...service.inventory.keys()].sort(), ['worker','database',owned].sort());
    const initial = structuredClone(record);
    service.inventory.set('live',{name:'production',id:'existing'});
    const inspect = service.inspect;
    service.inspect = async () => ({...await inspect(),emptyIndex:false,markerOnly:false});
    await assert.rejects(rehearse(policy,first,service,record));
    const rerun = await rehearse(policy,retry,service,record);
    assert.equal(rerun.retry,true);
    assert.equal(rerun.repo,plan.repo);
    assert.deepEqual(record,initial);
    await assert.rejects(rehearse(policy,{...retry,run:'367'},service,record));
    const another = { ...policy, input:inputIdentity(Buffer.from('{}'),revision) };
    await assert.rejects(rehearse(another,{...retry,lock:Buffer.from('{}')},service,record));
    await assert.rejects(cleanup(policy,{...retry,scenario:scenario === 'A'?'B':'A'},service,record));
    await assert.rejects(cleanup(policy,retry,service,[]));
    const database = service.inventory.get('database');
    for (const change of [{id:'someone-else'},{owner:null}]) {
      service.inventory.set('database',{...database,...change});
      await assert.rejects(cleanup(policy,retry,service,record));
      assert.equal(service.inventory.size,4);
    }
    service.inventory.set('database',database);
    await cleanup(policy,retry,service,record);
    assert.deepEqual([...service.inventory.keys()],['live']);
    assert.deepEqual(record,initial);
  }
});

test('隔离完整验收不能抵扣生产每日验收，也不会触发生产 GC', () => {
  const now = Date.parse('2026-12-24T13:00:00Z');
  const success = age => ({
    name:'按原始快照验收缓存 · full', conclusion:'success',
    started_at:new Date(now-age-60000).toISOString(), completed_at:new Date(now-age).toISOString(),
  });
  const day = 24*3600*1000;
  const scheduled = age => ({
    event:'schedule', head_branch:'main', path:'.github/workflows/build-nix-cache.yml',
    repository:{id:31}, head_repository:{id:31}, created_at:new Date(now-age-60000).toISOString(),
    jobs:[success(age)],
  });
  const choose = current => selectVerification({
    now,event:'schedule',created:now-2*day,history:[scheduled(day),current],
  });
  assert.equal(choose(scheduled(0)),'covered');
  assert.equal(choose({...scheduled(0),path:'.github/workflows/cold-nix-cache.yml'}),'daily');
  const workflow = name => readFileSync(new URL('../../.github/workflows/' + name, import.meta.url),'utf8');
  assert.doesNotMatch(workflow('gc-nix-cache.yml'),/workflow_run|cold-nix-cache/);
  assert.doesNotMatch(workflow('build-nix-cache.yml'),/cold-nix-cache/);
});
