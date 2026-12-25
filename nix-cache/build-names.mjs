// ADR-0012。无版本名逐项放行，扩展和归档的后缀本身无法证明名称可公开。
const publicNames = new Set([
  'bufbuild-vscode-buf.vsix', 'changwang-copy-file-path-with-range.vsix',
  'codelldb-darwin-arm64.vsix', 'gruntfuggly-todo-tree.vsix',
  'ms-ceintl-vscode-language-pack-zh-hans.vsix', 'ms-vscode-remote-explorer.vsix',
  'ms-vscode-remote-remote-ssh-edit.vsix', 'ms-vscode-remote-remote-ssh.vsix',
  'pkief-material-icon-theme.vsix', 'rust-lang-rust-analyzer.vsix', 'thinker-sort-json.vsix',
  'cargo-vendor-dir', 'npm-deps', 'source', 'rust-src-nightly.tar.gz',
  'cleanup', 'dconf-cleanup', 'home-configuration-reference-manpage',
  'home-configuration-reference-manpage-fish-completions', 'home-manager-agent-domains',
  'home-manager-agent-restart-triggers', 'home-manager-agents', 'link', 'xdg-autostart-entries',
  'activate', 'deactivate', 'nologin', 'preActivationAssertions', 'prepopulate', 'register-profile', 'tmpfiles.d',
  'dummy-fc-dir1', 'dummy-fc-dir1-fish-completions', 'dummy-fc-dir2', 'dummy-fc-dir2-fish-completions',
  'dummy-xdg-mime-dirs1', 'dummy-xdg-mime-dirs1-fish-completions',
  'dummy-xdg-mime-dirs2', 'dummy-xdg-mime-dirs2-fish-completions',
  'gtk3-immodule.cache', 'gtk3-immodule.cache-fish-completions',
  'brew', 'Brewfile', 'darwin-help', 'darwin-manpages', 'darwin-manual-html',
  'darwin-option', 'darwin-rebuild', 'darwin-uninstaller', 'fonts', 'launchd',
  'launchd-certificate-environment', 'set-environment', 'system-applications', 'system-path',
  'awesun', 'code', 'code-fish-completions', 'xdg-open',
]);

const archives = [
  /^awesun_\d+\.\d+\.\d+\.\d+_amd64\.deb$/,
  /^VSCode_\d+\.\d+\.\d+_(?:darwin-arm64\.zip|linux-x64\.tar\.gz)$/,
  /^WeChatLinux_\d+\.\d+\.\d+\.\d+_x86_64\.AppImage$/,
  /^(?:cargo|clippy|rust-docs|rust-std|rustc|rustfmt)-nightly-(?:aarch64-apple-darwin|x86_64-unknown-linux-gnu)\.tar\.gz$/,
  /^(?:Feishu-linux_x64|wpsoffice-cn)-\d+(?:\.\d+){2,3}\.deb$/,
  /^datagrip-\d+(?:\.\d+){2,3}\.tar\.gz$/,
  /^github-copilot-\d+\.\d+\.\d+-(?:darwin-arm64|linux-x64)\.tgz$/,
];

// 只返回已确认的固定标签。完整 Git 修订为 40 位，LLVM 的短修订为 12 位。
const revised = [
  [/^rust-analyzer-nightly-[a-f0-9]{40}$/, 'rust-analyzer-nightly'],
  [/^rust-analyzer-nightly-[a-f0-9]{40}-fish-completions$/, 'rust-analyzer-nightly-fish-completions'],
  [/^tikv-jemalloc-sys-0\.7\.1\+5\.3\.1-0-g[a-f0-9]{40}$/, 'tikv-jemalloc-sys-0.7.1+5.3.1'],
  [/^rustc_apfloat-0\.2\.3\+llvm-[a-f0-9]{12}$/, 'rustc_apfloat'],
];

// 账户、实例名和配置链接可能带数字。用途必须先于版本匹配，类别从不拼接原名。
const generated = [
  [/^unit-home-manager-/, 'Home Manager 用户服务'],
  [/^profiles-per-user-/, '用户配置链接'],
  [/^hm[-_].*-fish-completions$/, 'Home Manager Fish 补全'],
  [/^hm[-_].*\.fish$/, 'Home Manager Fish 脚本'],
  [/^hm[-_].*\.sh$/, 'Home Manager Shell 脚本'],
  [/^hm[-_]/, 'Home Manager 配置文件'],
  [/-etc-link$/, 'etc 配置链接'],
  [/^system-manager-.*\.sh$/, 'System Manager 脚本'],
  [/^system-manager-.*units$/, 'System Manager 服务单元'],
  [/^system-manager-.*path$/, 'System Manager 环境路径'],
  [/\.timer$/, 'systemd 定时器'],
  [/\.target$/, 'systemd 目标'],
  [/\.socket$/, 'systemd 套接字'],
  [/^X-Restart-Triggers-/, 'systemd 重启条件'],
  [/^(?:unit-|systemd-)|\.service$/, 'systemd 服务配置'],
  [/\.(?:plist|domain)$/, 'launchd 配置'],
  [/^taps-/, 'Homebrew 软件源（taps）'],
  [/^setup-homebrew(?:-|$)/, 'Homebrew 安装配置（setup-homebrew）'],
  [/^(?:etc-|etcFiles$)/, 'etc 配置'],
  [/^activation-(?!script(?:-|$))/, '用户激活脚本'],
  [/\.(?:policy|desktop)$/, '桌面集成文件'],
  [/\.(?:conf|toml|json|ya?ml|ini)$|-(?:config|settings|profile)$/, '应用或系统配置'],
  [/-skills$|^agent-context$/, '工具配置资源'],
  [/-\d+-fish-completions$/, 'Fish 补全'],
  [/\.fish$/, 'Fish 脚本'],
  [/\.sh$/, 'Shell 脚本'],
  [/\.js$/, 'JavaScript 脚本'],
];
const stableNames = [
  'nixos-system', 'darwin-system', 'system-manager', 'home-manager-generation',
  'home-manager-path', 'home-manager-applications', 'home-manager-fonts', 'home-manager-files',
  'activation-script', 'user-environment', 'services', 'etc',
];

// 版本号必须位于末尾或已知构建后缀之前，不能因名字中间出现数字就公开文件名。
const versioned = /-\d+(?:\.\d+)*(?:\+\d+(?:\.\d+)*)?(?:-(?:alpha|beta|rc)(?:\.\d+)?)?(?:-(?:bin|dev|lib|out|npm-deps|patched|extracted|host-runtime|host-identity|desktop-runtime|vendor(?:-staging)?))?(?:-fish-completions)?$/;
const awesun = /^awesun-runtime-\d+\.\d+\.\d+\.\d+-(?:fhsenv-profile|fhsenv-rootfs|init|bwrap)$/;
// 文件名后面追加编号也可能匹配版本号。未知文件仍不公开原名。
const numberedFile = /\.(?:conf|toml|json|ya?ml|ini|plist|sh|js|fish|service|timer|socket|desktop|vsix|zip|gz|deb|tgz|appimage)-\d/i;

export function packageName(name, privateNames) {
  const lower = name.toLowerCase();
  const sensitive = privateNames.some(part => lower.includes(part));
  if (!sensitive && (publicNames.has(name) || archives.some(pattern => pattern.test(name)) || awesun.test(name))) return name;
  for (const [pattern, label] of revised) {
    if (pattern.test(name)) return label;
  }
  for (const [pattern, label] of generated) {
    if (pattern.test(name)) return label;
  }
  const stable = stableNames.find(prefix => name === prefix || name.startsWith(prefix + '-'));
  if (stable) return stable;
  // 拦截 Nix 的 32 位散列和 Git 常用的 7 位以上短修订，保留扩展中的 10 位数字版本。
  const revision = /[0-9abcdfghijklmnpqrsvwxyz]{32}|[0-9a-f]{12}|(?:^|[._+-])g?(?=[0-9a-f]{7,}(?:$|[._+-]))[0-9a-f]*[a-f]/i;
  if (!sensitive && !revision.test(name) && !numberedFile.test(name) && versioned.test(name)) return name;
  return name.endsWith('-fish-completions') ? 'Fish 补全' : null;
}
