# OCI 二进制缓存发布

这是缓存接入流程的第二步：由公共 CI 将新增构建产物及其运行时依赖签名后上传到 GHCR。原有 Cachix 继续使用；Cloudflare Worker 部署和客户端接入在后续步骤完成。

## 工作流程

入口是 [build-nix-cache.yml](../.github/workflows/build-nix-cache.yml)。两个构建节点分别处理 `aarch64-darwin` 的 Avalon 和 `x86_64-linux` 的 work-ubuntu：

1. 保留已有系统构建及 Cachix 发布流程。
2. 安装固定提交 `7c1a288dfa5d2ef6df6cb461be52302bc62ec9cf` 对应的 nixcache-oci 预编译工具。
3. 创建包含运行 ID、运行次数和平台名称的小型验证产物，确保每次运行都能验证真实上传。
4. 捕获 `result*` 对应的运行时闭包。使用不存在的快照文件，使检查覆盖完整闭包，而不受已有 store 路径影响。上传不依赖本地代理，因此不额外启动 setup 会话。
5. 使用 `NIX_SIGNING_KEY` 签名并上传产物，保存各平台的 BuildReceipt。检查上传数量、验证产物和签名；任何待上传项丢失或没有专用签名都会使构建失败。
6. 等待两个构建节点成功后，收集两个平台的回执，串行发布生产索引 `cache-index`。
7. 发布节点分别启动两个平台的读取代理，禁用上游回退，将验证产物下载到新的文件缓存，并要求至少一个可信签名。两个平台均通过才算发布成功。

GHCR 不支持本项目所需的索引条件更新，因此所有写入同一生产索引的流程必须使用相同的 `nixcache-production-index` 并发组。每个平台使用独立回执，避免并行构建互相覆盖。

## 密钥与权限

- 构建节点通过仓库 Secret `NIX_SIGNING_KEY` 获取私钥；私钥不进入 Git。
- 工作流中的 `NIXCACHE_PUBLIC_KEY` 是第一步生成的公钥，只用于核对签名身份与下载验证。
- 构建节点和发布节点均需要 `packages: write`；发布节点还需要 `actions: read` 以收集回执。
- `NIXCACHE_REPO` 固定为 `zihantype/public-nix-ci`；上游工具在此命名空间下管理 `nix-cache` package。
- `VERSION` 与两个 Action 的提交 SHA 必须一起更新，以保持工具和 Action 版本一致。

## 与已有缓存的关系

上游的捕获逻辑会跳过带有外部缓存签名的产物，包括从现有 Cachix 获取的产物。因此这一步不会自动搬迁 Cachix 中的历史数据，而是从本次 CI 新生成的产物开始累积 OCI 缓存。小型验证产物用于检查上传与下载链路，不代表系统完整闭包已迁移。

客户端在后续接入时应继续保留现有替代器与公钥。只有完成单独的历史数据迁移和完整闭包验证后，才适合移除 Cachix。
