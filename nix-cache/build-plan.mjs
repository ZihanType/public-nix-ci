import { stripVTControlCharacters } from 'node:util';
import { packageName } from './build-names.mjs';

// 只识别 Nix 计划中的标题和有限条 .drv 记录。下载路径、警告和构建器输出留在私有日志。
const builds = /^(?:this derivation|these (\d+) derivations) will be built:$/;
const size = String.raw`(\d+(?:\.\d+)? (?:[KMGTPE]i)?B)`;
const downloads = new RegExp(String.raw`^(?:this path|these (\d+) paths) will be fetched(?: \(${size} download, ${size} unpacked\))?:$`);
const drv = /^\s+\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-([a-zA-Z0-9][a-zA-Z0-9_.+-]*)\.drv$/;

export function buildPlan(instances, emit) {
  const privateNames = instances?.flatMap(name => name.toLowerCase().split('@')).filter(Boolean);
  let build = 0, download = 0, remaining = 0, hidden = 0, sizes = '';
  const counts = new Map();
  let reported = false;
  function flushNames() {
    for (const [name,count] of counts) {
      emit('[构建] ' + name + (count === 1 ? '' : ' × ' + count));
    }
    counts.clear();
  }
  function report() {
    if (reported || !(build || download)) return;
    reported = true;
    flushNames();
    hidden += remaining;
    if (hidden) emit('[构建] 另有 ' + hidden + ' 项名称已隐藏');
    emit('[计划] 构建 ' + build + ' 项，下载 ' + download + ' 条路径' + sizes);
  }
  return {
    line(raw) {
      if (reported) return;
      const line = stripVTControlCharacters(raw);
      const buildHeader = builds.exec(line);
      if (buildHeader) {
        build = remaining = Number(buildHeader[1] ?? 1);
        emit('[计划] 需构建 ' + build + ' 项');
        return;
      }
      const fetchHeader = downloads.exec(line);
      if (fetchHeader) {
        download = Number(fetchHeader[1] ?? 1);
        if (fetchHeader[2]) sizes = '（下载 ' + fetchHeader[2] + '，解包 ' + fetchHeader[3] + '）';
        report();
        return;
      }
      if (remaining && /^\s+\/nix\/store\//.test(line)) {
        remaining--;
        const match = drv.exec(line);
        const name = match && privateNames && packageName(match[1], privateNames);
        if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
        else hidden++;
        // 计划列完立即显示，合并同类项无需等待构建结束。
        if (!remaining) flushNames();
        return;
      }
      if (line.trim()) report();
    },
    finish(success) {
      report();
      if (!reported && success) emit('[计划] Nix 没有列出需要构建或下载的项');
    },
  };
}
