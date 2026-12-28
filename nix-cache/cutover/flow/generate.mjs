// ADR-0024。复用同级作业，保留实际构建、回执和完整验收步骤名，不创建第二把锁。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { drill, production, profile } from './evidence.mjs';

const workflows = new URL('../../../.github/workflows/',import.meta.url);
const read=url=>readFileSync(url,'utf8');

function template(name,params={}) {
  return read(new URL(name+'.yml.in',import.meta.url)).trimEnd().replace(/@([a-z]+)@/g,(_,key)=>{
    assert.ok(Object.hasOwn(params,key),'缺少模板参数 '+name+'/'+key);
    return params[key];
  }).replace(/^\n/gm,'');
}

function index(text,token) {
  const i=text.indexOf(token);
  assert.ok(i>=0 && text.lastIndexOf(token)===i,'日常工作流的替换位置不唯一 '+token);
  return i;
}

function before(text,marker) {
  return text.slice(0,index(text,marker));
}

function replace(text,marker,content) {
  index(text,marker);
  return text.replace(marker,()=>content);
}

function remove(text,start,end) {
  const i=index(text,start),j=index(text,end);
  assert.ok(i<j);
  return text.slice(0,i)+text.slice(j);
}

const step=label=>'      - name: '+label;
const checkout='      - uses: actions/checkout@v7';
const install='      - uses: ZihanType/nixcache-oci/actions/install@v14.0.0';
const source=template('source');
const linux=template('candidate',{system:'x86_64-linux',digest:'needs.compile-linux.outputs.digest'});
const matrix=template('candidate',{system:'${{ matrix.target.system }}',
  digest:"matrix.target.system == 'aarch64-darwin' && needs.compile-darwin.outputs.digest || needs.compile-linux.outputs.digest"});
const scope=stage=>template('scope',{
  step:stage==='receipts'?'限定本次两平台完整回执':'确认本轮原子提交',
  stage,id:stage==='receipts'?'receipts':'finish',
  result:stage==='receipts'?'':[
    '          LEVEL: ${{ steps.finish.outputs.level }}',
    '          OPERATION: ${{ steps.finish.outputs.operation }}',
    '          FAILED: ${{ steps.finish.outputs.failed }}',
  ].join('\n'),
});

function daily(target) {
  const sample=target.drill, document=read(new URL('build-nix-cache.yml',workflows));
  const jobs=['validate-runtime','build-cache','publish-index','verify-publication','report-uploads'];
  function job(i,dependencies) {
    const label='  '+jobs[i]+':\n';
    let text=before(document.slice(index(document,label)),'  '+jobs[i+1]+':\n').trimEnd();
    text=remove(text,label,'\n    name: ').slice(1).replace(/^    (needs|if): .*\n/gm,'');
    const needs=['guard','import',...dependencies];
    if (sample) needs.push('compile-linux');
    if (sample && i===1) needs.push('compile-darwin');
    const vars=[
      '      NIXCACHE_REPO: ${{ needs.guard.outputs.repo }}',
      '      CUTOVER_NONCE: ${{ needs.guard.outputs.nonce }}',
      '      NIXCACHE_PUBLIC_KEY: ${{ needs.import.outputs.public-key }}',
    ].join('\n');
    if (text.includes('\n    env:\n')) text=replace(text,'\n    env:\n','\n    env:\n'+vars+'\n');
    else text=replace(text,'    steps:\n','    env:\n'+vars+'\n    steps:\n');
    // 生产只读验收可以在原运行重跑，沿用首次提交的输出。其余步骤与演练仍限首次尝试。
    const gate=!sample && jobs[i]==='verify-publication'?
      "github.actor == 'ZihanType' && github.triggering_actor == 'ZihanType' && github.workflow_sha == github.sha && needs.publish-index.outputs.round == '1'":
      "github.run_attempt == '1'";
    return label+'    needs: ['+needs.join(', ')+"]\n    if: success() && inputs.operation == 'migrate' && "+gate+'\n'+text;
  }
  let validate=job(0,[]);
  validate=remove(validate,step('核对上线阶段'),checkout);
  validate=remove(validate,step('预热时更新锁文件'),step('从私有 flake'));
  validate=replace(validate,step('加密本轮输入标识及可选的预热锁文件'),[
    step('强制两平台同时参与'),
    '        env:',
    '          TARGETS: ${{ steps.plan.outputs.targets }}',
    '        run: |',
    '          jq -e \'map(.system) | sort == ["aarch64-darwin","x86_64-linux"]\' <<< "$TARGETS" >/dev/null',
    step('加密本轮输入标识'),
  ].join('\n'));
  let build=job(1,['validate-runtime']);
  build=remove(build,step('核对上线阶段'),step('获取当前发布逻辑'));
  build=remove(build,step('加密本次上传计量'),step('保留原构建失败'));

  let publish=job(2,['validate-runtime','build-cache']);
  publish=remove(publish,step('核对上线阶段'),checkout);
  publish=remove(publish,step('安装用于查询生产账本的同版工具'),step('提交全局生产索引'));
  publish=remove(publish,'        if: >-\n','        uses: ZihanType/nixcache-oci/actions/finish');
  publish=replace(publish,step('提交全局生产索引与账本或只读恢复原记录'),scope('receipts')+'\n'+step('统一提交本轮生产索引与账本'));
  publish=before(publish,'          # 有记录或计划时')+'          reason: manual\n'+scope('commit');
  publish=remove(publish,'      frozen-at:','    runs-on:');
  let verify=job(3,['validate-runtime','publish-index']);
  // 迁移关闭日常观测，验收 Action 保留计时摘要，此处没有可供另存的阶段文件。
  verify=remove(verify,step('记录本次验收用时'),step('全平台完整验收通过 · GHCR'));
  verify=before(verify,step('记录部分发布的验收范围'))+template('evidence');
  verify=replace(verify,'    steps:\n',[
    '    steps:',checkout,'        with:','          persist-credentials: false',
    '      - uses: actions/setup-node@v7','        with:',"          node-version: '26'",'',
  ].join('\n'));

  if (sample) {
    validate=remove(validate,step('检出本轮私有输入'),'      - uses: cachix/install-nix-action');
    validate=replace(validate,install,source+'\n'+linux)
      .replaceAll('working-directory: nix-configs','working-directory: nix-cache/cutover/drill/flake')
      .replaceAll('../nix-cache/','../../../').replace('从私有 flake','从样本 flake');
    build=remove(build,step('检出本轮私有提交'),step('验证私有提交及锁文件'));
    build=replace(build,install,source+'\n'+matrix);
    for (const name of ['验证私有提交及锁文件','登记本轮平台构建目标与选定输出','构建本平台全部配置并显示构建和下载计划']) {
      build=replace(build,step(name),step(name.replace('私有提交','样本提交'))+
        '\n        working-directory: ${{ runner.temp }}/public-ci/nix-cache/cutover/drill/flake');
    }
    build=replace(build,step('启动 Runner 内的 GHCR 读取代理与后台上传'),
      template('signing')+'\n'+step('启动 Runner 内的 GHCR 读取代理与后台上传'));
    build=replace(build,'          signing-key: ${{ secrets.NIX_SIGNING_KEY }}\n','');
    publish=replace(publish,step('核对各平台实际构建结果和回执来源'),
      source+'\n'+linux+'\n'+step('核对各平台实际构建结果和回执来源'));
    verify=replace(verify,install,source+'\n'+linux);
  }
  const text=[validate,build,publish,verify].join('\n\n')
    .replaceAll(/^          NIXCACHE_LOCK_KEY: .*\n/gm,'')
    .replaceAll(/^          if \[\[ "\$NIXCACHE_PREWARM" .*\n/gm,'');
  if (!sample) return text;
  return text.replaceAll(/ZihanType\/nixcache-oci\/actions\/(proxy|capture|finish|verify)@v14\.0\.0/g,
    './cutover-tool/actions/$1');
}

export function generate(target) {
  assert.ok(target===drill || target===production);
  const sample=target.drill, bootstrap=template('bootstrap',{source});
  const publicKey=sample?'${{ steps.keys.outputs.public-key }}':production.publicKey;
  const parts=[template('guard',{source:target.toolSha,branch:target.branch})];
  if (sample) parts.push(
    template('compile',{os:'linux',system:'x86_64-linux',runner:'ubuntu-26.04',target:'x86_64-unknown-linux-musl'}),
    template('compile',{os:'darwin',system:'aarch64-darwin',runner:'ubuntu-26.04-arm',target:'aarch64-apple-darwin'}),
  );
  parts.push(template('import',{
    linux:sample?', compile-linux':'',oidc:sample?'':'      id-token: write',
    public:publicKey, secret:sample?'':'          NIX_SIGNING_KEY: ${{ secrets.NIX_SIGNING_KEY }}',
    signing:sample?'          NIX_SIGNING_KEY=$(cat signing.key)\n          export NIX_SIGNING_KEY\n          unlink signing.key':'',
    input:sample?template('seed',{candidate:linux}):template('backup',{public:publicKey}),bootstrap,
  }),daily(target));
  // 每段最多处理 1,001 个旧版本。三段可覆盖切换前盘点的 2,380 个标签，演练只需一段。
  const cleanup=sample?['cleanup']:['cleanup','cleanup-2','cleanup-3'];
  for (const [i,job] of cleanup.entries()) {
    const previous=cleanup[i-1] ?? 'guard';
    parts.push(template('cleanup',{
      bootstrap,job,previous,segment:i+1,
      continue:i?" && needs."+previous+".result == 'success' && needs."+previous+".outputs.more == 'true'":'',
      last:i===cleanup.length-1?template('remaining'):'',
    }).trimEnd());
  }
  return parts.join('\n\n')+'\n';
}

if (import.meta.main) writeFileSync(new URL('backup-nix-cache.yml',workflows),generate(profile));
