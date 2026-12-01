// 模拟 API 并记录删除调用，保证失败条件下不会向真实服务发送请求。
import { writeFileSync } from 'node:fs';
const mode = process.env.TEST_MODE;
let clearCalls = 0;
process.on('exit', () => writeFileSync(process.env.TEST_RECORD, JSON.stringify({ clearCalls })));
const sha = 'a'.repeat(40);
const json = data => Response.json(data);
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.hostname === 'app.cachix.org') {
    if (url.pathname.endsWith('/contents')) return json(clearCalls ? [] : ['old-1', 'old-2']);
    if (url.pathname.endsWith('/clear')) {
      clearCalls++;
      return json(null);
    }
  }
  if (url.hostname === 'api.github.com') {
    if (url.pathname.endsWith('/actions/runs/42')) return json({
      conclusion: 'success', head_branch: 'main', path: '.github/workflows/build-nix-cache.yml',
      display_title: 'build-nix-cache source-run=1.1 sha=' + (mode === 'wrong-sha' ? 'b'.repeat(40) : sha),
      html_url: 'https://github.com/ZihanType/public-nix-ci/actions/runs/42',
    });
    if (url.pathname.endsWith('/actions/runs/42/jobs')) return json({ jobs: [{ conclusion: 'success', steps: [{ name: '完整验证两个系统闭包', conclusion: mode === 'skipped' ? 'skipped' : 'success' }] }] });
    if (url.pathname.endsWith('/runs')) return json({ workflow_runs: mode === 'old-writer' ? [{ head_sha: 'old' }] : [] });
    if (url.pathname.includes('/contents/')) return json({ content: Buffer.from('uses: cachix/cachix-action@v17').toString('base64') });
  }
  throw new Error('测试中出现未预期的 API 请求：' + url.origin + url.pathname);
};
