// ADR-0023。调用方给定受信的基准输入和外部源，仅从当前作业取受约束的身份字段。
// 此模块只做工作流演练，不加载生产配置、附件或凭据，也不访问云服务。
import { isDeepStrictEqual } from 'node:util';
import { inputIdentity } from './lock-file.mjs';

function requireMatch(valid) {
  if (!valid) throw Error('冷构建输入或资源归属无法确认，停止操作');
}

export function coldTarget(policy, job) {
  const {repository, production, input, external} = policy;
  const {scenario, workflow, run, attempt, revision, lock, event} = job;
  requireMatch(['A','B'].includes(scenario) && event === 'workflow_dispatch' &&
    workflow === repository + '/.github/workflows/cold-nix-cache.yml@refs/heads/main' &&
    [run, attempt].every(value => typeof value === 'string' && /^[1-9]\d*$/.test(value)) &&
    /^[a-f0-9]{40}$/.test(revision) && Buffer.isBuffer(lock) && lock.length > 0 &&
    inputIdentity(lock, revision) === input);
  const name = 'nixcache-cold-' + scenario.toLowerCase() + '-' + run;
  const repo = production.split('/')[0].toLowerCase() + '/' + name;
  requireMatch(repo !== production.toLowerCase() && external.includes('https://cache.nixos.org'));
  return {
    repo, name, run, attempt, workflow, input, external:[...external],
    archive:scenario === 'A' ? {kind:'scratch', readDigests:production} : {kind:'private-package'},
  };
}

function resources(policy, target) {
  const {name, repo, workflow, archive} = target;
  const owner = policy.account;
  requireMatch(typeof owner === 'string' && owner && Number.isSafeInteger(policy.ownerId) && policy.ownerId > 0);
  return [
    ['database', () => ({name, owner})],
    ['worker', database => ({name, owner, database, repo, workflow})],
    [archive.kind, () => archive.kind === 'scratch'
      ? {name, owner, readDigests:archive.readDigests}
      : {name:repo.split('/')[1] + '/nix-cache', owner:policy.ownerId}],
  ];
}

function confirm(expected, observed) {
  requireMatch(observed && typeof observed.id === 'string' && observed.id &&
    Object.entries(expected).every(([key,value]) => observed[key] === value));
}

// 读回时重新从受信输入推导允许操作的目标，不能让回执自行指定操作范围。
async function checkCreated(policy, target, service, record) {
  const requested = resources(policy,target);
  requireMatch(record.length === requested.length && record[0].kind === 'database');
  for (const [kind, spec] of requested) {
    const expected = spec(record[0].id);
    const receipt = record.find(item => item.kind === kind);
    confirm({...expected,input:target.input,created:true},receipt);
    confirm({...expected,id:receipt.id},await service.read(kind,target));
  }
}

// read 返回确证不存在才允许独占创建。鉴权失败和未知状态须由适配器报错，不能归为空缺。
// 创建回执由受信作业独立保管。创建中断时保留部分记录，禁止自动接管或删除。
export async function rehearse(policy, job, service, record) {
  const target = coldTarget(policy,job);
  const retry = target.attempt !== '1';
  if (!retry) {
    const requested = resources(policy,target);
    requireMatch(record.length === 0);
    for (const [kind] of requested) requireMatch(await service.read(kind,target) === null);
    for (const [kind, spec] of requested) {
      const expected = spec(record[0]?.id);
      const created = await service.create(kind, expected);
      confirm({...expected,created:true}, created);
      record.push({kind, input:target.input, created:true, id:created.id, ...expected});
    }
  }
  await checkCreated(policy,target,service,record);
  const result = await service.inspect(target);
  // 私有源按实际端点所属目标归并，包含备用入口。A 的按摘要读取在归档层完成，不给 Nix 生产索引。
  requireMatch((retry || (result.emptyIndex === true && result.markerOnly === true)) &&
    result.visibility === 'private' && result.anonymousDenied === true &&
    isDeepStrictEqual(result.privateSources,[target.repo]) &&
    isDeepStrictEqual(result.external,target.external) &&
    isDeepStrictEqual(result.restoredReceipts,[]) && isDeepStrictEqual(result.localPrivate,[]));
  return {...target, database:record[0].id, retry};
}

// 清理必须先整体核对，再按 ID 条件删除。不得按名称兜底或调用生产 GC。
export async function cleanup(policy, job, service, record) {
  const target = coldTarget(policy,job);
  await checkCreated(policy,target,service,record);
  for (const receipt of record.toReversed()) await service.remove(receipt.kind,receipt);
}
