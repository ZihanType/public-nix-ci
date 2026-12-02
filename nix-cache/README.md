# OCI 二进制缓存发布

这是缓存接入流程的第二步：由公共 CI 将新增构建产物及其运行时依赖签名后上传到 GHCR。读取入口已部署为带认证的统一 Worker。CI 已停止读写旧 Cachix，Nix store 不再使用 GitHub Actions Cache。

## 迁移验收

2026-12-02，两个系统的完整闭包已从统一 Worker 下载，并逐项核对内容、引用和可信签名：Avalon 749 个路径，work-ubuntu 1,454 个路径。用户随后确认已删除旧 Cachix 缓存。日常构建继续向私有 GHCR 发布新增产物，旧 Cachix 不再参与读写。

删除后的读取验收使用 [verify-nix-cache-worker.yml](../.github/workflows/verify-nix-cache-worker.yml)。它在全新远端 Runner 上确认 GHCR 包仍为私有，检查匿名与错误口令访问被拒绝，再从统一入口下载两个平台的专用验证产物并校验签名。该流程只执行读取，可独立运行，无需重新构建系统或部署 Worker。

2026-12-02，用户在 Cachix 网页后台清空旧缓存后，[删除后验收运行](https://github.com/ZihanType/public-nix-ci/actions/runs/46801296090)的两个平台均通过。迁移完成，统一入口仍要求客户端认证。

## 工作流程

入口是 [build-nix-cache.yml](../.github/workflows/build-nix-cache.yml)。两个构建节点分别处理 `aarch64-darwin` 的 Avalon 和 `x86_64-linux` 的 work-ubuntu：

1. 两个系统在 Runner 内启动只监听 `127.0.0.1:37515` 的原生代理，使用短期 `GITHUB_TOKEN` 直接读取私有 GHCR；官方和其他既有第三方缓存仍可补充依赖。构建阶段不访问 Cloudflare Worker。
2. 以固定提交 `7c1a288dfa5d2ef6df6cb461be52302bc62ec9cf` 为基础，在远端构建带迁移补丁的 builder。补丁只跳过官方缓存签名，允许从 Cachix 和其他非官方来源取得的运行时依赖重新签名、上传到私有 GHCR；代理与发布工具仍使用固定版本。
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
- `NIXCACHE_REPO` 固定为 `zihantype/public-nix-ci-private`；上游工具在此命名空间下管理 `nix-cache` package。它是 GHCR 命名空间，不是新的 GitHub 源码仓库。
- 上传前必须通过 GitHub API 确认包的可见性为 `private`，否则停止上传。
- `VERSION` 与两个 Action 的提交 SHA 必须一起更新，以保持工具和 Action 版本一致。

## 与已有缓存的关系

原始工具会跳过所有带外部签名的路径，不能直接完成迁移。`builder-migration.patch` 调整此行为，`builder-migration-test.patch` 在远端先复现丢失非官方依赖的问题，再验证修复。官方路径仍由 `cache.nixos.org` 提供。

每次构建都会保存系统根路径及完整闭包的路径、NAR 散列、大小和引用。启用手动输入 `verify_closures` 或仓库 Variable `NIXCACHE_VERIFY_FULL_CLOSURE=true` 时，发布节点通过 Runner 内代理向全新的文件缓存下载两个系统的整个运行时闭包；逐项核对内容和引用，并验证至少一个可信签名。代理只回退到官方缓存，不使用旧 Cachix。两个闭包均验证成功后，才允许清空旧缓存。

本流程迁移当前配置需要的依赖，不保留未被当前系统引用的历史垃圾。日常构建保留小型探针下载验证，完整验证用于迁移和后续专项检查。

## 迁移为私有 GHCR 包

GitHub 不支持把已公开的 package 直接改回私有，因此使用独立的私有包 `public-nix-ci-private/nix-cache` 保存当前生产索引中的缓存。本节记录私有包初始化和迁移过程；当前 CI 已停止读写本人的旧 Cachix。

入口为 [migrate-nix-cache-private.yml](../.github/workflows/migrate-nix-cache-private.yml)，实现为 [migrate-private.mjs](./migrate-private.mjs)。默认只检查当前包的可见性；显式启用 `migrate` 才执行迁移：

1. 先通过个人 `gh` 登录授权 `write:packages`，在本机执行 `node nix-cache/migrate-private.mjs --initialize-private`。它仅上传无敏感内容的空 OCI 清单，确认目标包是私有包并拒绝匿名读取；令牌仅保存在进程内存中。
2. 复制当前生产索引、平台清单、分片和引用的 NAR blob。根索引的 `repo` 更新为私有命名空间，并同步更新根 blob、子清单和顶层索引的摘要及大小；分片内容、Merkle 根和 Nix 签名不变。优先使用注册表内的跨包挂载，不支持时仅在 CI 中流式转发。
3. 从私有包向新的文件缓存下载两个平台的验证产物，检查内容和签名。
4. 下载验证通过后删除旧公开 package，再检查旧命名空间和私有包均不允许匿名读取。

迁移与日常索引发布使用同一个串行锁。删除前的任何错误都会保留旧公开包，便于排查和重试。历史未被当前索引引用的旧版本不迁移。

本次实际确认：公共仓库的 `GITHUB_TOKEN` 创建新包时继承了公开可见性，因此公共 CI 只允许向预先初始化的私有包复制数据。`reset_empty_target` 只用于清理初始化失败的空公开包，并在删除前检查唯一标签及空配置摘要；含缓存数据时拒绝删除。

私有 GHCR 需要授权读取。后续接入代理时应同时限制代理客户端访问，避免带有读取令牌的公开代理绕过 GHCR 的私有权限。

本地可运行 `node --test nix-cache/tests/migrate-private.test.mjs`，检查命名空间与清单引用重写、分片引用的 NAR 复制以及公开目标拦截。

## 带认证的 Cloudflare Worker

第三步的部署、令牌权限和真实下载验证见 [WORKER.md](./WORKER.md)。

完整闭包也可通过 [verify-nix-cache-closure.yml](../.github/workflows/verify-nix-cache-closure.yml) 复用已有构建运行的元数据独立验证，无需再次构建。两个平台在独立远端 Runner 上向全新文件缓存下载，使用 zstd 保存验证缓存，避免默认 xz 的重压缩开销。

## CI 与 Worker 的访问边界

| 流程 | 读取路径 | 线上 Worker 请求 |
| --- | --- | --- |
| 日常构建、发布后验证 | Runner 内代理 → 私有 GHCR | 0 |
| 完整闭包和批量元数据验证 | Runner 内代理 → GHCR，官方依赖回源 cache.nixos.org | 0 |
| 大文件散列与压缩格式验证 | Runner 内代理 → 私有 GHCR | 0 |
| Wasm、认证和 KV 回归检查 | Runner 内的测试实例 → GHCR | 0 |
| Worker 部署后或手动读取验收 | 线上统一入口，小型专用探针 | 必要的小量访问 |

`proxy-session.sh` 负责启动、就绪检查和清理原生代理；`download-closure.sh` 与 `probe-proxy-metadata.mjs` 只接受固定回环地址，避免把 Worker 误设为批量下载源。CI 使用 GitHub 自带的短期令牌，不需要 Worker 的客户端口令。

线上读取验收统一复用 [verify-nix-cache-worker.yml](../.github/workflows/verify-nix-cache-worker.yml)，只在手动触发或实际部署后运行。每个平台只允许一个压缩前后均不超过 64KiB、无运行时引用的探针。元数据与认证检查固定六次请求，失败即停止；Nix 下载只尝试一次，不执行整轮重试。不得通过该入口做闭包遍历或批量压力测试。

发布前额外核对回执中的 NAR 散列、未压缩大小、引用与真实 Ed25519 签名。上游导出器会把大于原始大小的压缩大小错误写入 `NarSize`，迁移补丁同时修复此问题；已发布条目可通过 `repair-nix-cache-metadata.yml` 对照原始构建元数据仅更正大小，NAR blob 和签名不变。

日常构建已删除 `nix-community/cache-nix-action`，只保留 Worker 最终产物与 Rust 编译工具的 Actions Cache。完整闭包验证通过后，旧 Cachix 内容由用户在网页后台手动清空。

macOS ARM 托管 Runner 可能因容量不足而排队失败。手动运行可将 `darwin_runner` 设为同架构的 `macos-15`；默认仍为 `macos-26`，目标平台始终为 `aarch64-darwin`。
