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

test('Summary 保留大小表格，注意事项置底小字引用，不显示饼图或计算公式', () => {
  const report = { repository:'fixture/cache', measuredAt:'2026-12-03T00:00:00Z', inventory:{ totalBytes:3072, complete:true, issues:[], categories:[{id:'A',label:'当前 NAR',bytes:2048,objects:1},{id:'B',label:'待处理 NAR',bytes:1024,objects:1}] }, uploads:{ bytes:1024,complete:true,issues:[],sources:[{label:'Avalon',bytes:1024,complete:true}] } };
  const summary = renderReport(report);
  assert.ok(summary.includes("GHCR 可核算占用<sup>1, 2</sup>"));
  assert.match(summary, /\*\*3\.00 KB\*\*/);
  assert.match(summary, /当前 NAR\|2\.00 KB/);
  assert.match(summary, /待处理 NAR\|1\.00 KB/);
  assert.doesNotMatch(summary, /mermaid|pie|可核算总量 =|A \+ B/);
  assert.equal((summary.match(/<sub>/g) ?? []).length, 1);
  assert.equal((summary.match(/<br>/g) ?? []).length, 2);
  // GitHub 会把源码换行也变为 br，已有 br 时不能再附加源码换行。
  assert.doesNotMatch(summary.slice(summary.indexOf('<sub>'),summary.indexOf('</sub>')), /\n/);
  assert.ok(summary.indexOf('<sub>¹ 存在不可观测占用') > summary.indexOf('|Avalon|'));
  assert.match(summary, /<br>² 所有对象按内容摘要在整个包内去重/);
  assert.match(summary, /<br>³ 上传量记录 HTTP 客户端实际消费的请求体/);
  assert.doesNotMatch(summary, /字节|GiB|未压缩 NAR/);
  assert.throws(() => renderReport({ ...report, inventory:{...report.inventory,totalBytes:1} }), /分类之和/);
});
