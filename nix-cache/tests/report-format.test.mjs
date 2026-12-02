import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSize, renderReport, summarizeJournal } from '../report-format.mjs';

test('大小只显示自动进位的 KB/MB/GB，保存格式不另行解压估算', () => {
  for (const [bytes, text] of [[0, '0 KB'], [1, '0.001 KB'], [1024, '1.00 KB'], [1024 ** 2 - 1, '1.00 MB'], [1024 ** 2, '1.00 MB'], [1024 ** 3, '1.00 GB'], [1024 ** 4, '1.00 TB']]) assert.equal(formatSize(bytes), text);
  assert.throws(() => formatSize(-1));
});

test('跳过内容不产生上传事件，重复请求分别累计，部分记录不能误报为完整', () => {
  const lines = [{ event:'journal', version:1 }, { event:'begin', id:'one' }, { event:'end', id:'one', body_bytes:1024 }, { event:'begin', id:'retry' }, { event:'end', id:'retry', body_bytes:1024 }];
  const report = summarizeJournal(lines.map(line => JSON.stringify(line)).join('\n'));
  assert.equal(report.bytes, 2048);
  assert.equal(report.complete, true);
  assert.equal(summarizeJournal('{"event":"journal","version":1}\n').bytes, 0);
  assert.equal(summarizeJournal('{"event":"journal","version":1}\n{"event":"begin","id":"lost"}\n').complete, false);
  assert.equal(summarizeJournal('').complete, false);
});

test('Summary 展示守恒公式和可核算饼图，未知项不填零、不混入图中', () => {
  const report = { repository:'fixture/cache', measuredAt:'2026-12-03T00:00:00Z', inventory:{ totalBytes:3072, complete:true, issues:[], categories:[{id:'A',label:'当前 NAR',bytes:2048,objects:1},{id:'B',label:'待处理 NAR',bytes:1024,objects:1}] }, uploads:{ bytes:1024,complete:true,issues:[],sources:[{label:'Avalon',bytes:1024,complete:true}] } };
  const summary = renderReport(report);
  assert.match(summary, /可核算总量 = A \+ B = 3\.00 KB/);
  assert.match(summary, /```mermaid\npie/);
  assert.match(summary, /存在不可观测占用/);
  assert.doesNotMatch(summary.split('```mermaid')[1].split('```')[0], /"未知/);
  assert.doesNotMatch(summary, /字节|GiB|未压缩 NAR/);
  assert.throws(() => renderReport({ ...report, inventory:{...report.inventory,totalBytes:1} }), /分类之和/);
});
