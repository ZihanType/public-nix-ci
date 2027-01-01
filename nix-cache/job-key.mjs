// Actions 作业列表只返回 name。分隔符前是与工作流约定的键，后面的展示文案可自由修改。
export function jobKey(job) {
  if (typeof job.name !== 'string' || !job.name) throw Error('作业缺少标识');
  return job.name.split(' · ',1)[0];
}

export const verificationJob = job => jobKey(job) === 'verify-publication';
