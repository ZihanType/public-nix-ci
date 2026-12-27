// 写作业从事件独立取证，领取和调度从 API 再取证。两条入口必须拒绝相同的越界材料。
export const invalidRuns = [
  {path:'.github/workflows/other.yml'}, {head_repository:{id:4}},
  {head_branch:'feature'}, {event:'pull_request'}, {conclusion:'success'}, {head_sha:'invalid'},
];

export const invalidArtifacts = item => [
  {...item,expired:true}, {...item,name:'wrong'}, {...item,size_in_bytes:0},
  ...[{id:34},{head_branch:'feature'},{repository_id:4},{head_repository_id:4},{head_sha:'b'.repeat(40)}]
    .map(fields=>({...item,workflow_run:{...item.workflow_run,...fields}})),
];
