import { stripVTControlCharacters } from 'node:util';

// 只识别 Nix 计划中的数量和大小。路径、名称、警告和构建器输出留在私有日志。
const builds = /^(?:this derivation|these (\d+) derivations) will be built:$/;
const size = String.raw`(\d+(?:\.\d+)? (?:[KMGTPE]i)?B)`;
const downloads = new RegExp(String.raw`^(?:this path|these (\d+) paths) will be fetched(?: \(${size} download, ${size} unpacked\))?:$`);

export function buildPlan(emit) {
  let build = 0, download = 0, sizes = '', reported = false;
  function report() {
    if (reported || !(build || download)) return;
    reported = true;
    emit('[计划] 构建 ' + build + ' 项，下载 ' + download + ' 条路径' + sizes);
  }
  return {
    line(raw) {
      if (reported) return;
      const line = stripVTControlCharacters(raw);
      const buildHeader = builds.exec(line);
      if (buildHeader) {
        build = Number(buildHeader[1] ?? 1);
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
    },
    finish(success) {
      report();
      if (!reported && success) emit('[计划] Nix 没有列出需要构建或下载的项');
    },
  };
}
