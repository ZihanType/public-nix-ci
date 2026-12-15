import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { expectedUploadSources, readUploadSources } from '../upload-report.mjs';

test('独立 GC 来源与发布来源分开，GC 重跑的实际执行逐次计量', () => {
  const job = {name:'回收过期 OCI 缓存',steps:[{name:'按最近 3 天成功发布回收缓存',conclusion:'success'}]};
  const sources = expectedUploadSources([{...job,run_attempt:1}, {...job,run_attempt:2}]);
  assert.deepEqual(sources.map(source => source.key), ['nixcache-upload-gc-attempt-1','nixcache-upload-gc-attempt-2']);
  assert.ok(sources.every(source => source.label.startsWith('GC 元数据上传')));
});

test('上传报告 CLI 无 GHCR 凭据也能运行，中断记录保留已知发送量并标记不完整', () => {
  const root = mkdtempSync(join(tmpdir(), 'upload-cli-'));
  try {
    const jobs = join(root, 'jobs.json'), directory = join(root, 'nixcache-upload-gc-attempt-1');
    const output = join(root, 'report.json'), summary = join(root, 'summary.md'), offline = join(root,'offline.mjs');
    mkdirSync(directory);
    writeFileSync(jobs, JSON.stringify([{name:'GC',run_attempt:1,steps:[{name:'按最近 3 天成功发布回收缓存',conclusion:'success'}]}]));
    writeFileSync(offline, "globalThis.fetch = () => { throw new Error('上传计量禁止访问 GHCR'); };\n");
    const journal = join(directory, 'gc.jsonl');
    const lines = [{event:'journal',version:1},{event:'begin',id:'one'},{event:'end',id:'one',body_bytes:1024}];
    writeFileSync(journal, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
    const run = () => spawnSync(process.execPath, ['--import', offline, fileURLToPath(new URL('../upload-report.mjs', import.meta.url))], {
      env:{...process.env, GITHUB_TOKEN:'', NIXCACHE_REPO:'', NIXCACHE_JOBS_FILE:jobs, NIXCACHE_UPLOADS_DIR:root, NIXCACHE_REPORT_FILE:output, GITHUB_STEP_SUMMARY:summary}, encoding:'utf8',
    });
    const success = run();
    assert.equal(success.status, 0, success.stderr);
    assert.equal(JSON.parse(readFileSync(output, 'utf8')).uploads.bytes, 1024);
    assert.doesNotMatch(readFileSync(summary, 'utf8'), /可核算占用|存储内容/);
    writeFileSync(journal, lines.concat({event:'begin',id:'interrupted'}).map(line => JSON.stringify(line)).join('\n') + '\n');
    const partial = run(), report = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(partial.status, 1, partial.stderr);
    assert.equal(report.uploads.bytes, 1024);
    assert.equal(report.uploads.complete, false);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('上传跨重跑尝试累加，已执行却丢失计量的阶段标记不完整', () => {
  const sources = expectedUploadSources([
    {name:'Build aarch64-darwin',run_attempt:1,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'failure'}]},
    {name:'Build aarch64-darwin',run_attempt:2,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'success'}]},
    {name:'发布并验证 OCI 缓存索引',run_attempt:2,steps:[{name:'统一发布生产索引',conclusion:'success'}]},
    {name:'Build x86_64-linux',run_attempt:1,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'skipped'}]},
  ]);
  assert.equal(sources.length, 3);
  const root = mkdtempSync(join(tmpdir(), 'upload-report-'));
  try {
    for (const source of sources.slice(0, 2)) {
      const dir = join(root, source.key); mkdirSync(dir);
      writeFileSync(join(dir,'capture.jsonl'), '{"event":"journal","version":1}\n{"event":"begin","id":"one"}\n{"event":"end","id":"one","body_bytes":1024}\n');
    }
    const report = readUploadSources(root, sources);
    assert.equal(report.bytes, 2048); assert.equal(report.complete, false);
    assert.match(report.issues[0], /缺少计量/);
  } finally {rmSync(root,{recursive:true,force:true});}
});


// 实际调用下载脚本再解析产物，覆盖含下划线的 x86_64-linux 来源。
test('下载和汇总包含两个平台、发布及独立 GC 计量，不遗漏 x86_64-linux', () => {
  const directory = mkdtempSync(join(tmpdir(), 'collect-uploads-'));
  try {
    const bin = join(directory, 'bin'), uploads = join(directory, 'uploads');
    mkdirSync(bin);
    const fake = join(bin, 'gh');
    writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const names = ['nixcache-upload-build-aarch64-darwin-attempt-1','nixcache-upload-build-x86_64-linux-attempt-1','nixcache-upload-publish-attempt-1','nixcache-upload-gc-attempt-1'];
const args = process.argv.slice(2);
if (args[0] === 'api') {
  console.log(JSON.stringify([{artifacts:names.map(name=>({name}))}]));
} else {
  const name = args[args.indexOf('--name')+1], dir = args[args.indexOf('--dir')+1];
  if (!names.includes(name)) process.exit(1);
  fs.mkdirSync(dir,{recursive:true});
  const journal = [{event:'journal',version:1},{event:'begin',id:'one'},{event:'end',id:'one',body_bytes:624}];
  fs.writeFileSync(path.join(dir,'capture-1.jsonl'),journal.map(row=>JSON.stringify(row)).join('\\n')+'\\n');
}
`);
    chmodSync(fake, 0o755);
    const result = spawnSync('bash', [fileURLToPath(new URL('../collect-upload-metrics.sh', import.meta.url))], {
      env: {...process.env, PATH:bin+':'+process.env.PATH, GITHUB_REPOSITORY:'fixture/cache', GITHUB_RUN_ID:'123', NIXCACHE_UPLOADS_DIR:uploads}, encoding:'utf8',
    });
    assert.equal(result.status,0,result.stderr);
    const expected = expectedUploadSources([
      ...['Build aarch64-darwin','Build x86_64-linux'].map(name=>({name,run_attempt:1,steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'success'}]})),
      {name:'发布并验证 OCI 缓存索引',run_attempt:1,steps:[{name:'统一发布生产索引',conclusion:'success'}]},
      {name:'GC',run_attempt:1,steps:[{name:'按最近 3 天成功发布回收缓存',conclusion:'success'}]},
    ]);
    const report = readUploadSources(uploads,expected);
    assert.equal(report.complete,true,report.issues.join(';'));
    assert.equal(report.bytes,624*4);
    assert.equal(report.sources.length,4);
    // 即使任务列表未返回该来源，目录发现也不能遗漏 Linux 记录。
    const discovered = readUploadSources(uploads,[]);
    assert.equal(discovered.sources.length,4);
    assert.equal(discovered.bytes,report.bytes);
  } finally {rmSync(directory,{recursive:true,force:true});}
});

// GitHub 给复用成功任务分配新 ID/run_attempt，但起止时间仍属于原始执行。
test('仅重跑其他任务时，复用的上传阶段不能被误判为缺少新计量', () => {
  const original = {
    name:'Build x86_64-linux', started_at:'2026-12-03T20:12:33Z', completed_at:'2026-12-03T20:19:53Z',
    steps:[{name:'上传运行时及构建依赖并生成回执',conclusion:'success'}],
  };
  const copies = [4,2,1,3].map(attempt=>({...original,id:100+attempt,run_attempt:attempt}));
  const root = mkdtempSync(join(tmpdir(),'reused-upload-'));
  try {
    const directory = join(root,'nixcache-upload-build-x86_64-linux-attempt-1');
    mkdirSync(directory);
    writeFileSync(join(directory,'capture.jsonl'),'{"event":"journal","version":1}\n{"event":"begin","id":"one"}\n{"event":"end","id":"one","body_bytes":624}\n');
    const sources = expectedUploadSources(copies);
    const report = readUploadSources(root,sources);
    assert.equal(report.complete,true,report.issues.join(';'));
    assert.equal(sources.length,1);
    assert.equal(report.bytes,624);
    // 真正重新执行的任务具有新的执行时间，仍必须要求它自己的计量文件。
    const actualRerun = {...original,id:105,run_attempt:5,started_at:'2026-12-03T20:30:00Z',completed_at:'2026-12-03T20:31:00Z'};
    const missing = readUploadSources(root,expectedUploadSources([...copies,actualRerun]));
    assert.equal(missing.complete,false);
    assert.deepEqual(missing.issues,['x86_64-linux 上传（第 5 次运行）缺少计量文件']);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
