// ADR-0007：各平台固定使用同一私有提交和锁文件，预热时只传递密文。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// AES-256-GCM 使用 32 字节密钥、96 位随机 IV 和 128 位认证标签。
const ivSize = 12, tagSize = 16;
function keyBytes(hex) {
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('缺少有效的 NIXCACHE_LOCK_KEY');
  return Buffer.from(hex, 'hex');
}

export function seal(lock, key, context) {
  const iv = randomBytes(ivSize);
  const cipher = createCipheriv('aes-256-gcm', keyBytes(key), iv);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(lock), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function unseal(data, key, context) {
  const cipher = createDecipheriv('aes-256-gcm', keyBytes(key), data.subarray(0, ivSize));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(data.subarray(ivSize, ivSize + tagSize));
  return Buffer.concat([cipher.update(data.subarray(ivSize + tagSize)), cipher.final()]);
}

const currentRevision = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

// 还原预热输入和复用本轮目标时都核对同一提交和实际使用的锁文件。
export function inputIdentity(lock = readFileSync('flake.lock'), revision = currentRevision()) {
  return revision + '-' + createHash('sha256').update(lock).digest('hex');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { RUNNER_TEMP, GITHUB_RUN_ID } = process.env;
  if (!['true','false'].includes(process.argv[3])) throw Error('缺少明确的预热选择');
  const prewarm = process.argv[3] === 'true';
  // private-run.sh 只为保存和恢复锁文件的进程提供专用描述符。
  const key = prewarm ? readFileSync(8,'utf8').trim() : undefined;
  const input = join(RUNNER_TEMP, 'input-id');
  const revision = currentRevision();
  const context = GITHUB_RUN_ID + '/' + revision;
  const encrypted = join(RUNNER_TEMP, 'flake.lock.enc');
  if (process.argv[2] === 'save') {
    const lock = readFileSync('flake.lock');
    if (prewarm) writeFileSync(encrypted, seal(lock, key, context));
    writeFileSync(input, inputIdentity(lock, revision), { mode: 0o600 });
  } else if (process.argv[2] === 'restore') {
    try {
      const lock = prewarm ? unseal(readFileSync(encrypted), key, context) : readFileSync('flake.lock');
      if (inputIdentity(lock, revision) !== readFileSync(input, 'utf8')) throw new Error('锁文件摘要不一致');
      if (prewarm) writeFileSync('flake.lock', lock);
    } catch {
      throw new Error('无法验证本轮锁文件，请重新运行完整工作流');
    }
  } else throw new Error('需要指定 save 或 restore');
}
