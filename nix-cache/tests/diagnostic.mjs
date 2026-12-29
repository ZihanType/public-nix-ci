import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 用独立文件模拟解密方提供密钥，工具看不到构建步骤的环境。
export function openDiagnostic({cwd,env}, input, output, system = 'x86_64-linux') {
  const key = join(cwd,'fixture-key');
  writeFileSync(key,env.ARTIFACT_KEY,{mode:0o600});
  return spawnSync('nixcache',['artifact','open','diagnostic',input,output,
    '--repo','test/cache','--system',system,'--run-repository',env.GITHUB_REPOSITORY,
    '--run-id',env.GITHUB_RUN_ID,'--run-attempt',env.GITHUB_RUN_ATTEMPT,'--artifact-key-file',key],
    {cwd,env:{PATH:env.PATH},encoding:'utf8'});
}
