import { stripVTControlCharacters } from 'node:util';

// 只识别 Nix 计划中的标题和有限条 .drv 记录。下载路径、警告和构建器输出留在私有日志。
const builds = /^(?:this derivation|these (\d+) derivations) will be built:$/;
const size = String.raw`(\d+(?:\.\d+)? (?:[KMGTPE]i)?B)`;
const downloads = new RegExp(String.raw`^(?:this path|these (\d+) paths) will be fetched(?: \(${size} download, ${size} unpacked\))?:$`);
const drv = /^\s+\/nix\/store\/[0-9abcdfghijklmnpqrsvwxyz]{32}-([a-zA-Z0-9][a-zA-Z0-9_.+-]*)\.drv$/;

// 无版本的配置产物常含用户名、主机名或文件名，只输出预定义类别。
// 先识别这些前缀，避免带数字的账户被误认为包版本。
const generated = [
  [/^unit-home-manager-/, 'Home Manager 用户服务'],
  [/^profiles-per-user-/, '用户配置链接'],
  [/^(?:unit-|systemd-)/, 'systemd 服务配置'],
  [/^hm-/, 'Home Manager 配置文件'],
  [/^taps-/, 'Homebrew 软件源（taps）'],
  [/^setup-homebrew(?:-|$)/, 'Homebrew 安装配置（setup-homebrew）'],
  [/^(?:etc-|etcFiles$)/, 'etc 配置'],
];
const stableNames = [
  'nixos-system', 'darwin-system', 'system-manager', 'home-manager-generation',
  'home-manager-path', 'home-manager-applications', 'home-manager-fonts', 'home-manager-files',
  'activation-script', 'user-environment', 'services', 'etc',
];

function packageName(name, privateNames) {
  for (const [pattern, label] of generated) {
    if (pattern.test(name)) return label;
  }
  const stable = stableNames.find(prefix => name === prefix || name.startsWith(prefix + '-'));
  if (stable) return stable;
  if (privateNames.some(part => name.toLowerCase().includes(part)) ||
      /[0-9a-f]{32}|[0-9abcdfghijklmnpqrsvwxyz]{32}/i.test(name)) return null;
  // 仅放行带版本的包，未知的无版本项按数量汇报。
  if (!/-\d+(?:[._+-]|$)/.test(name) || /\.(?:service|conf|json|plist|sh|timer|target|socket)$/i.test(name)) return null;
  return name;
}

export function buildPlan(instances, emit) {
  const privateNames = instances.flatMap(name => name.toLowerCase().split('@')).filter(Boolean);
  let build = 0, download = 0, remaining = 0, hidden = 0, sizes = '';
  let reported = false;
  function report() {
    if (reported || !(build || download)) return;
    reported = true;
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
        const name = match && packageName(match[1], privateNames);
        if (name) emit('[构建] ' + name);
        else hidden++;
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
