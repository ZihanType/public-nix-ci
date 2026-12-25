# 私有 Nix 二进制缓存

为私有 `ZihanType/nix-configs` 提供按系统平台并行构建、可信缓存发布和受控读取。工作流固定使用 [nixcache-oci v7.3.1](https://github.com/ZihanType/nixcache-oci/releases/tag/v7.3.1)，所有平台共用一个生产索引。切换步骤见[升级与故障恢复](#升级与故障恢复)。

## 长期需求与验收条件

| 编号 | 需求 | 验收条件 |
| --- | --- | --- |
| NC-01 | 构建全部正式配置 | 从私有 flake 的 `ci.builds` 发现所有配置，每个非空系统平台只启动一个构建任务。支持私有仓库触发、定时预热和手动运行 |
| NC-02 | 保持缓存私有 | 上传前确认目标包是 `private`；客户端读取必须认证；秘密不写入本公共仓库 |
| NC-03 | 保留运行时与构建时依赖 | 从系统 derivation 用 `--requisites --include-outputs` 展开已存在的源码、构建工具及其依赖。未命中私有缓存的路径通过官方验签并确认内容一致后免上传 |
| NC-04 | 验证内容可信 | 检查 NAR 散列、真实未压缩大小、引用及专用 Ed25519 签名；下载要求至少一个可信签名 |
| NC-05 | 完整上传后发布 | 每条捕获路径都有唯一、可核对的处置结果。构建失败仍可发布成功依赖。参与平台的回执、探针和签名必须齐全且与生产索引无冲突。上传或校验失败停止发布 |
| NC-06 | 防止缓存读写交错 | 初始化、构建、GC、统计整体互斥排队，不自动取消。覆盖捕获到发布及验收，同次构建内各平台仍并行 |
| NC-07 | CI 不消耗线上 Worker 配额 | 构建、发布验证和完整闭包验收只经 Runner 内回环代理读取 GHCR；只向固定官方缓存回源 |
| NC-08 | 提供统一客户端入口 | 单个认证 Worker 查询跨平台索引，故障返回错误，仅确认缺失才回退官方缓存 |
| NC-09 | 控制线上读取成本 | 元数据在内存复用，过期从 GHCR 重新读取。NAR 通过原生字节流转发或返回临时直链 |
| NC-10 | 支持大文件续传 | 保留 Range、If-Range、HTTP 206 和 Content-Range；流式转发，不整份载入内存；跨域跳转不携带私有凭据 |
| NC-11 | 有限恢复临时错误 | 读取临时错误最多额外重试两次；上传最多执行三次并检查回执；权限及确定性错误停止，已开始的流不整段重放 |
| NC-12 | 线上验收保持小规模 | 每平台只使用无依赖、压缩前后均不超过 64KiB 的探针；固定六次认证及元数据请求，下载仅尝试一次 |
| NC-13 | 保留长期回归 | 覆盖认证、全局索引读取、构建依赖捕获、签名与大小、统计去重、范围读取、会话清理、临时错误恢复、上传完整性和访问边界 |
| NC-14 | 复用工具构建结果 | 直接使用 fork 的预编译工具及 Worker 核心；精确缓存 Worker 最终部署包；Nix store 不使用 Actions Cache |
| NC-15 | 分开报告上传量和存储占用 | 初始化、构建及 GC 各自汇总本次实际上传量，每日统计独立报告 GHCR 可核算占用和采集时间；采集不完整保存部分报告并失败，未知项单独注明，大小按 1024 进位 |
| NC-16 | 按 3 天成功发布时间保留 | 重复发布刷新私有闭包和构建依赖；下载不续期，没有永久根；独立账本避免纯续期重写分片 |
| NC-17 | 安全回收 NAR | 所有平台均无保留引用后才删除受控包版本，额外标签不延长保留期；先移除索引，失败和批次余量下次继续；报告完整路径及归档大小，不承诺立即释放物理空间 |
| NC-18 | 复用索引元数据 | promote 与 GC 分别在各自 Runner 内复用已校验的不可变元数据副本；可变入口及删除确认保持实时，副本缺失或损坏时回源，不缓存 NAR 或凭据 |
| NC-19 | 定位非构建耗时 | 发布和 GC 日志显示各阶段耗时、缓存命中、传输调用及重试/显式等待；保持默认 JSON 输出和存储占用 Summary 精简 |
| NC-20 | 独立执行每日维护 | GC 北京时间每天 03:17、存储统计每天 04:17 自动触发，分别支持手动运行；GC 默认最多删除 1000 个版本，两者不依赖构建成功或彼此完成 |
| NC-21 | 每个缓存包只需初始化一次 | 新包通过手动工作流初始化。重复运行保留现有索引与账本。日常构建直接调度各平台，编译前读不到索引就停止并提示排查 |
| NC-22 | 仅存储格式变化时清空旧包、原名重建 | 管理员预览并单独确认删包。原名初始化后重新发布，逐平台验收完整闭包和读取网关探针，再恢复调度 |

旧个人 Cachix 已清空，私有 GHCR 迁移及两个系统的完整闭包验收已完成。日常流程不再读写旧个人 Cachix；其他已配置的第三方缓存仍可补充依赖。一次性迁移、历史元数据修复和独立临时诊断入口已退役。

## 首次使用

只有新建目标或删除整个缓存包后，才需要在 GitHub Actions 选择 [init-nix-cache](../.github/workflows/init-nix-cache.yml)，在 `main` 上手动运行一次。所有系统平台共用这次初始化，新增平台、常规预热和 GC 清空条目都不需要重跑。

初始化调用 `actions/init`，使用当前工作流的 `GITHUB_TOKEN` 建立空的全局生产索引和上传时间账本，无需检出私有配置或使用签名私钥。已有合法缓存只校验、不重写，初始化失败时按[故障恢复](#升级与故障恢复)排查后可重试。取舍见 [ADR-0010](./docs/adr/0010-initialize-cache-separately.md)。

## 在 Actions 日志判断更新规模

打开 [build-nix-cache](https://github.com/ZihanType/public-nix-ci/actions/workflows/build-nix-cache.yml) 的运行页面。直接展开任务步骤，运行中就能查看。

- 在「检查缓存边界并发现构建平台」展开「预热时更新锁文件并列出输入变化」。仅预热运行此步骤。搜索 `[预热]` 查看输入名和更新前后的 UTC 日期。带斜杠的是间接输入，例如 `tools/lib`。同一天也可能有多次修订。要在本机单独更新，可在私有配置仓库执行 `nix flake update --flake "path:." nixpkgs`，将最后一个参数换成要更新的输入名。命令会取执行时的最新版本。
- 分别打开两个平台的 Build 任务，展开「构建本平台全部配置并显示构建和下载计划」。`[构建]` 显示筛选后的包名和配置类别，无法安全识别的项只计数。`[计划]` 列出要构建的 derivation 数、要从缓存下载的路径数，以及 Nix 报告的下载和解包体积。一个包可能对应多个输出。计划不含后续独立探针，实际下载失败回退或重试可能改变最终工作量。

计划来自同一次 `nix build` 的日志。构建机在本地读取实例和账户标识用于过滤，无法取得时只显示总量。逐项核实的安装包、工具链归档、扩展和通用名可以公开。已知带修订的包只显示固定包名。配置文件、服务单元、脚本、补全和链接按用途汇总。同名的多项用 `×` 标出数量，每个构建项仍计入计划总数。完整 Store 路径、账户、实例、修订和未确认的名称不展示。

## 私有输入和附件

每次派发都使用随机生成的关联码。公开标题为 `build-nix-cache request=<关联码>`，手动和定时运行使用公开运行编号。私有提交只用于内部检出和校验。构建与发布任务从同一份认证密文恢复输入标识，不在任务输出、命令日志或公开摘要中显示私有提交、锁文件摘要、实例名、Store 路径和对象摘要。

首次部署前按[附件管理说明](https://github.com/ZihanType/nixcache-oci/blob/v7.3.1/docs/operations.md#加密附件)准备密钥。输入与每个平台唯一一份加密回执保留 1 天，未提交凭据、提交计划和发布记录保留 2 天，GC 明细和敏感故障诊断加密保留 7 天，上传量汇总、加密盘点与加密观测记录保留 30 天。下载并解压后，用 `nixcache artifact decrypt file.enc --output result.json` 恢复。其他机器可从私有仓库的 `artifact-key.age` 交互导入，备份密码不随仓库同步。计量只含请求计数和字节。历史运行按原保存期限到期。

## 日常流程

1. [构建工作流](../.github/workflows/build-nix-cache.yml) 先运行回归检查，固定私有仓库提交。定时和手动 `prewarm=true` 仅在这里临时更新一次 `flake.lock`，以加密产物传递，保留 1 天。
2. [平台调度](./build-systems.mjs) 从 `ci.builds.<system>.<manager>.<outputName>` 发现平台。管理器区分同名输出，系统决定 Runner。空配置、缺少接口或未映射的平台会导致调度失败。见 [ADR-0007](./docs/adr/0007-derive-builds-by-system.md)。发现完成后直接启动各平台任务。
3. 每个平台检出固定提交并验证锁文件摘要，由代理 Action 启动并刷新生产索引，同机捕获复用按摘要核验的元数据。读不到时停止，先检查 GHCR 权限和服务状态，新缓存请先手动初始化。所有配置交给同一次 `nix build --keep-going`，Runner 本地 Nix store 中的共同依赖只需要构建一次。实例名不进入公开矩阵或上传报告。网页仅展示筛选后的计划，原始 Nix 输出留在私有日志中。
4. 在构建前记下本轮目标的 derivation。构建成功时使用 Nix 返回的根产物，失败时从原目标图中取回已实现的输出。每个平台在上传前复查目标包为私有，生成独立验收探针，分别上传并检查回执与签名。构建失败的平台保存诊断并继续报告失败。
5. 发布前核对输入和回执，并在本轮所有平台以及全局生产索引中逐项比对路径、NAR 散列、未压缩大小和引用集合。只重跑失败任务时，额外用 HEAD 核实先前成功平台的归档。输入、回执或依赖失效时需要重新运行完整工作流。
6. 参与平台全部通过校验后，先保存加密计划，再按计划唯一一次提交生产索引和时间账本。工作流保存绑定本次运行、构建输入、回执和清单摘要的发布记录。构建流程不执行 GC 或全量存储扫描。
7. 构建和发布结束后，`report-uploads` 仅下载同次工作流各次运行尝试的计量 artifact，在 Run Summary 展示实际上传量及来源。构建或发布失败时仍可生成报告。
8. 独立只读任务按原清单和冻结的验收级别核对私有归档、内容和签名。仅已通过官方签名检查的外部路径可以回源。

### 构建失败后能复用什么

软件包和系统配置各有自己的 Store 路径。一个依赖失败可能阻止整个配置生成，已成功的软件包仍可独立缓存。正式派发、手动构建和预热都允许[部分发布](docs/adr/0019-publish-realised-dependencies.md)。没有已实现输出或确认未取得托管 Runner 的平台可以暂缺。全部平台都没有产物时不提交快照。取消、输入不一致、回执缺失、上传或校验错误都会阻止发布。

摘要分别记录构建、发布和验收。部分发布成功后工作流和本地监听仍报告构建失败。重跑构建产生新回执时，可以与同一输入中未重跑平台的有效回执一起发布新快照。重跑构建没有产生新回执时保留原快照。只重试发布时优先沿用原记录或计划。如果准备计划时中断，工具会核对每次失败的[未提交凭据](docs/adr/0014-retry-verification-without-republishing.md)，确认可以安全重试后复用原回执。

### 选择缓存验收级别

手动构建时，`prewarm` 只决定是否临时更新依赖。`verification` 默认选 `auto`，也可指定 `full` 强制完整验收。私有派发使用自动模式。工作流在发布前核对 [GitHub Actions 记录](./docs/adr/0018-tier-cache-verification.md)，只读重跑沿用原快照和原级别。

- **轻量验收**适用于常规构建和当天已通过定时完整验收的后续预热。核对全部捕获私有归档的存在性与大小，逐平台下载验收探针，并按快照去重、流式校验新上传的运行时归档。
- **完整验收**还从空缓存恢复所有成功系统根产物的运行时闭包。首次启用、初始化或重建后持续执行完整验收直至通过。历史查询异常时也执行完整验收。两级均不批量下载纯构建依赖。固定标题「按原始快照验收缓存」下的步骤和摘要显示级别，部分发布的验收不计入首次或每日完整验收。
- 按北京时间的验收成功时间计算。每天第一轮定时预热执行完整验收，失败后由下一轮定时预热对自己的快照补验。手动执行不抵扣每日定时验收。全天无成功记录时不额外派发构建。
- 任务摘要列出选择原因、分阶段耗时、归档数量、实际下载量及磁盘清理情况。验收失败会使运行失败，保留已生效的发布。24 小时内可重跑失败的验收任务。

GC 和存储统计分别由独立工作流每日触发，也可手动运行。初始化、构建、GC 和存储统计从开始到结束共用 `nixcache-operations` 互斥组，维护不会附带到每次构建中。

GHCR 命名空间固定为 `zihantype/public-nix-ci-private`，工具在其下管理 `nix-cache` package。初始化、构建和发布需要 `packages: write`，跨任务收集回执或计量需要 `actions: read`。无法确定目标私有时停止。

## 工作流入口

缓存功能有以下六个工作流入口。完整闭包验收位于构建流程内，线上小探针验收位于部署流程内。

| 入口 | 用途 | 触发方式 |
| --- | --- | --- |
| [init-nix-cache.yml](../.github/workflows/init-nix-cache.yml) | 首次建包、建立空索引和账本，单独报告初始化上传量 | 仅手动 |
| [build-nix-cache.yml](../.github/workflows/build-nix-cache.yml) | 按平台构建、签名上传、索引发布、实际上传量及独立分级验收 | 私有仓库 dispatch、每四小时定时预热、手动 |
| [recover-nix-cache.yml](../.github/workflows/recover-nix-cache.yml) | 核实未获托管 Runner 的原因，限次重跑原运行的失败任务 | 由构建工作流派发 |
| [gc-nix-cache.yml](../.github/workflows/gc-nix-cache.yml) | 按 3 天保留策略回收，记录路径明细及自身元数据上传量 | 北京时间每日 03:17（UTC 前一天 19:17）、手动 |
| [report-nix-cache.yml](../.github/workflows/report-nix-cache.yml) | 只读统计当前及历史内容的可核算占用 | 北京时间每日 04:17（UTC 前一天 20:17）、手动 |
| [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml) | Worker 打包、本地 Wasm 回归、按需部署及部署后的线上小探针验收 | 手动；默认只打包，`deploy=true` 才部署并验收 |

其他软件更新工作流与 Nix 缓存流程独立维护。

定时仅表示触发时间，实际开始取决于调度与互斥队列。初始化、构建、GC 和统计工作流顶层使用同一个固定组名、`queue: max` 和 `cancel-in-progress: false`，不按分支或工作流名拆组，也不重复设置任务级锁。正在初始化、构建、上传、发布、验收、回收或统计时，其他运行排队等待；多个构建之间也会排队，同次构建内的各平台仍并行。队列最多容纳 100 个等待运行，满后新运行被取消；该排队机制见 [GitHub 并发文档](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)。

## 读取路径与访问边界

| 调用方 | 路径 | 线上 Worker 访问 |
| --- | --- | --- |
| CI 构建和发布后验证 | 回环代理 → 私有 GHCR | 无 |
| 第三方依赖的官方缓存查询 | Runner 只向 `cache.nixos.org` 发送候选路径哈希并读取签名元数据 | 无 |
| 完整闭包验收 | 回环代理 → GHCR，官方依赖回源 `cache.nixos.org` | 无 |
| Worker 打包和认证回归 | Runner 本地的 `cf build` 和 `cf dev` | 无 |
| 用户客户端 | 认证 Worker → 全局索引 → GHCR 或官方缓存 | 有 |
| 线上小探针验收 | 统一认证网关 | 有限访问，失败即停 |

`proxy` Action 启动单个 Rust 代理，等待就绪并在构建结束后清理。代理只监听 `127.0.0.1:37515`，同一进程处理元数据、完整 NAR 和范围读取。构建和验收均保留既有 Nix 配置，把连接等待预算设为 120 秒，避免递归查询时元数据排队耗尽默认等待时间。并发上限和空闲超时保持原配置。`verify` Action 经回环代理验证探针和完整闭包，轻量验收的新增归档由工具直接读取 GHCR。

轻量验收跳过磁盘清理。完整验收只在预计空间不足时清理一次性托管 Runner 的预装工具。验证文件缓存使用 zstd，各平台顺序验收并及时释放数据。本机不下载 NAR 或执行系统构建。

客户端认证、部署权限和凭据轮换见 [WORKER.md](./WORKER.md)。

客户端 NAR 下载支持两种方式：`proxy` 是旧模式，由 Worker 转发正文；`redirect` 是新模式，Worker 鉴权后返回临时直链，正文由客户端直接从 GitHub CDN 下载。两种模式统一应用于 Darwin 与 Linux；新模式的启用和旧模式回退见 [NAR 下载模式](./WORKER.md#nar-下载模式)。

## CI 缓存优先级与测速

日常构建按缓存的 Priority 选择来源，数值越小越优先；配置中的排列顺序不代表优先级。当前未显式覆盖缓存自报值：Numtide 为 30，Runner 内 GHCR 代理为 40。完整闭包验收则显式指定回环代理，不受日常构建的来源选择影响。

2026-12-03 的[远端对照测速](https://github.com/ZihanType/public-nix-ci/actions/runs/47044878500)在每个平台选择 6 个两边都有、NAR 散列与大小一致的产物，交替测 5 轮，并发 4 项。下表的预热结果取后 4 轮中位数，包含元数据查询、压缩 NAR 传输和解压校验：

| Runner | 未压缩样本量 | GHCR 首次 / 预热 | Numtide 首次 / 预热 |
| --- | --- | --- | --- |
| Ubuntu 22.04 x86_64 | 113.1MiB | 2.80s / 1.28s | 1.58s / 1.06s |
| macOS 26 ARM64 | 111.5MiB | 3.12s / 0.98s | 0.82s / 0.57s |

本次共同样本由 Numtide 更快，因此保留现有优先级。这里的首次读取仅指本地代理冷启动，无法清空远端 CDN 缓存；结果不包含落盘安装和系统构建，不能推算完整构建的加速比例。GHCR 保存运行时闭包、已实现的构建依赖及私有、自建产物，不作为全部第三方缓存的完整镜像。

## 构建依赖、缓存大小与保留时间

[构建工作流](../.github/workflows/build-nix-cache.yml)向 `capture` 传入以下设置。

- `build-json` 指向本次 `nix build --json` 的结果。工具收集每个配置返回的全部输出，按路径去重，保留本身为符号链接的 store 路径。
- `capture-mode: build-closure` 让两个平台都捕获运行时闭包及已实现的构建依赖。改为 `runtime-closure` 时，仅构建时使用的工具和源码不会随本轮上传或续期。工具从 v3.1.0 起默认使用 `runtime-closure`，这里显式选择 `build-closure` 以延续原策略。
- `check-official-cache: 'true'` 对未命中生产索引且仅有第三方签名的路径查询官方 `.narinfo`。工具用官方公钥验签，核对完整路径、NAR 散列、未压缩大小和引用集合。查询失败或签名无效时照常上传，已验签的同一路径内容冲突时停止捕获。已有官方签名的路径直接在本地验签。

除输入变化和构建计划外，捕获阶段仅显示筛选后的计数、请求与耗时。免上传的路径仍在捕获集合内，官方签名保存在回执中供发布时离线复核。已有私有副本继续复用和续期。

构建结果为空、缺少输出或路径无效时，捕获失败。`build-closure` 还要求每条结果都有可用的 `drvPath`。工具不会扫描构建前后的 store 差集。

Runner 启用 `keep-derivations` 和 `keep-outputs`，在本次上传前保留构建图与已存在的输出。构建模式下，工具根据 `drvPath` 调用 `nix-store --query --requisites --include-outputs`，找到源码、已实现的构建工具及其运行依赖。derivation 仅用于遍历，不上传或用作保留根。不会额外实现尚不存在的输出。该语义见 [Nix 查询文档](https://nix.dev/manual/nix/2.34/command-ref/nix-store/query)。

`input-id-file` 指向 Runner 本地的输入标识文件，内容由私有配置提交 SHA 和本轮 `flake.lock` 的 SHA-256 组成。预热可能在同一提交上更新锁文件。`capture` 将标识写入回执，`promote` 逐平台核对，避免只重跑某个平台时混用不同输入的构建结果。

回执包含本次模式、根产物、运行时闭包、所选范围内的路径元数据和独立探针。每个路径在 `outcomes` 中恰好对应 `uploaded`、`reused`、`official` 之一。已有私有路径通过生产索引核对内容和签名后复用，新增及复用的私有路径随成功发布续期。带官方缓存签名且未进入私有缓存的依赖可由官方缓存提供。发布时从根重新遍历引用，两种模式的完整下载验收都只比较运行时闭包。

初始化、构建和 GC 各有独立的 `report-uploads`，通过 `actions: read` 下载本次运行的计量 artifact，调用 `report` Action 的 `metrics` 模式。初始化使用 `prepare-job`，构建用 `build-prefix` 和 `publish-job`，GC 用 `gc-job`。工具按任务名和运行尝试检查计量文件是否齐全，步骤标题可以自由更改。报告任务不需要包读取权限，也不连接 GHCR。各工作流分别保留来源明细和 `nixcache-upload-report-attempt-*` JSON artifact。

每日 `report-nix-cache.yml` 通过 `packages: read` 读取包，调用 `report` Action 的 `inventory` 模式，读取所有可枚举的活跃包版本、生产与历史索引及账本。不收集其他运行的上传量。NAR 及不解码的配置和其他对象通过 HEAD 核实保存大小，不盲用清单声明值。不下载 NAR 内容、不访问 Worker。所有内容按 digest 全局去重，相同配置、分片和跨平台 NAR 只计一次。压缩保存的对象计压缩大小，未压缩保存的对象计原始大小，不能用 NAR 解压后的大小推算占用。

历史账本仍可能引用已被 GC 回收的 NAR 清单。仅由历史账本引用的 NAR 清单返回 404 时，按已回收处理，不将统计标为不完整；对应 NAR 仍单独通过 HEAD 核实，可读取内容继续核算。当前账本、索引或活跃包版本要求的清单缺失，以及权限、网络或校验错误，仍须报告不完整。

存储统计的 Run Summary 顶部显示 GHCR 可核算占用和采集起止时间，下面列出：

| 分类 | 内容 |
| --- | --- |
| A | 当前生产索引引用的 NAR |
| B | 其他可读取 NAR，包括历史、待删除及尚未发布内容 |
| C | 当前索引、账本及其清单与配置 |
| D | 历史及其他可枚举内容与元数据 |

上传报告与存储报告分别使用简表，大小均以 KB、MB、GB 等自动单位显示，每 1024 进位；不显示饼图、计算公式或对象数量。口径说明置于各报告末尾的小字中，存储报告保留上标引用。精确存储数据保存在 `ghcr-storage-report-attempt-*` artifact 中，包含采集起止时间。

fork 的 `NIXCACHE_UPLOAD_JOURNAL` 在 HTTP 客户端消费请求体时记录大小，包含 NAR、索引、账本、清单及重试；HEAD 命中复用为零，不包含 HTTP/TLS 协议开销，因而不等于存储净增量。初始化来源为 `nixcache-upload-prepare-*`，构建来源为 `nixcache-upload-build-*` 和 `nixcache-upload-publish-*`，GC 来源为 `nixcache-upload-gc-*`。同一次 `GITHUB_RUN_ID` 的各次重跑尝试累加；GitHub 复用的成功任务按原始实际执行去重，不跨独立运行累计。原回执的逻辑大小不作为上传量。缺失计量或未结束请求会显示“不完整”和已知的至少上传量；上传报告告警，不改变初始化、发布或回收的结果。整轮取消时报告任务跳过。

存储统计发生请求失败、限流、元数据损坏或缺失、扫描预算耗尽，以及检测到外部版本变更时，保存能生成的部分报告、明确不完整原因，并将本次独立统计运行标为失败；不自动重做全量扫描，保留既有请求级有限重试。工作流整体互斥消除了这四个入口之间的扫描竞态，但不掩盖其他采集故障。GHCR 未提供接口的孤立 blob、后台保留及临时数据属于不可观测占用，单独说明，不视为零，也不单独导致统计失败。

统计客户端遇到限流、临时网关错误和连接中断时最多额外尝试两次。单次尝试最长 90 秒。权限错误、摘要不符、解压或图结构校验失败均使报告标为不完整。NAR 始终只发 HEAD。

[运行 49569654495](https://github.com/ZihanType/public-nix-ci/actions/runs/49569654495) 在约 26 分钟内耗尽了工具默认的 30000 次 HTTP 请求预算，历史对象和最终一致性复核未能完成。每日统计将 `request-budget` 设为 60000 次，任务超时同步放宽至 60 分钟。认证、分页、重定向、重试和首尾核对都计入同一上限。一个对象可能消耗多次请求，可通过 JSON 中的 `inventory.requests` 和 `inventory.requestBudget` 核对实际用量和上限。复核读取失败和确认版本变化会分别报告。

排障时下载对应尝试的 `ghcr-storage-report-attempt-*`，先看 `inventory.issues`，再用 `inventory.failures` 定位读取阶段、操作、对象摘要或版本页、是否属于生产数据、可取得的状态码和尝试次数。报告只保留固定的错误分类和经过约束的字段，避免公开临时下载地址、认证信息及响应正文。

生产保留期为 **3 天（72 小时）**。工作流调用 `ZihanType/nixcache-oci/actions/gc@v7.3.1`，显式传入 `retention-days: 3`。成功发布刷新完整私有依赖闭包和本次构建依赖集合，客户端下载不刷新。没有永久保护的最新配置。超过 3 天未再次发布就可退出生产索引，恰好 3 天的边界仍保留。

v10 生产清单依次引用根索引、独立压缩账本和 32 个分片中的非空层。纯续期只写账本与生产清单，复用全局索引的根和内容分片。失败或未提交的发布不续期。初始化、构建、GC、统计共用 `nixcache-operations` 工作流级锁。从构建读取和上传到发布结束都处于同一次互斥范围，避免复用条目在发布前被 GC 移除。所有写入端须采用同一并发约束，不能在切换后混用旧工作流或绕过锁直接发布、回收。

GC 使用复合 Action 的默认 `github-token`。它把 `${{ github.token }}` 映射为 CLI 使用的 `GITHUB_TOKEN`。调用任务保留 `packages: write`，并在包设置中核实本仓库对目标有 Admin 权限。附件密钥仅用于保护报告和诊断。

GC 每天北京时间 03:17 独立触发，也可手动运行；不等待某次构建结束后才触发，不要求构建成功，但实际执行需排队取得共同互斥锁。缺失或损坏的账本直接报错停止。每日单次最多删除 1,000 个版本，受控 NAR 优先分配 900 个名额，历史快照优先分配 100 个，余量互用。只回收能核实归属、没有标签、创建超过 72 小时且未被使用的历史快照。无过期或待处理数据时跳过提交。先移除过期条目，再删除所有平台均不再引用的 NAR，最后提交删除检查点。所有平台仍有活跃引用的共享 NAR 不删除；额外标签不影响 3 天保留期限，过期受控版本及其标签一同删除。失败或批次上限留下的记录下次继续处理。失败发布的受控孤立 NAR 也须超过 3 天才可回收。3 天是过期判定期限，实际移出索引和删除发生在之后的 GC，可能因每日频率、排队或批次限制而更晚。

`nixcache promote` 默认向 stdout 显示阶段、已完成项数、总数、百分比和耗时，每 100 项或每 15 秒更新，不依赖 `RUST_LOG`。每阶段结束显示毫秒精度耗时、元数据缓存命中/未命中、GET/HEAD/写入/DELETE 调用数、重试退避和其他显式等待。GC 另行显示过期引用计算、孤立 NAR 扫描、权限探测与删除确认；其固定删除间隔计入显式等待。请求计数不细分重定向跳数，累计等待不能直接从经过时间相减为网络耗时。NAR 清单准备只建立或复用受控版本，不表示再次上传归档内容。

发布与 GC 分别通过 `NIXCACHE_METADATA_CACHE_DIR` 在各自 Runner 临时目录复用已校验的不可变 OCI 清单、索引分片及时间账本；本次写入的元数据也会预热。两个工作流不再直接共享目录，也不为复用额外上传 artifact。生产入口始终实时读取，命中后仍检查摘要、描述符大小及现有结构校验；副本缺失、损坏或目录不可写会回源，NAR 数据和认证信息不进入目录。副本不能取代工作流互斥或 GHCR 实时存在性检查。阶段统计只进入步骤日志，不增加大小 Summary 内容。

[运行 49758378080](https://github.com/ZihanType/public-nix-ci/actions/runs/49758378080/attempts/1) 首次尝试读取 macOS 索引分片时连接中断，工具未重试就退出。从 v3.3.1 起，GC 和发布读取 OCI 元数据时，连接失败、超时与临时 HTTP 错误共享两次重试机会，依次等待 250 毫秒和 500 毫秒。工具只重读失败的对象，仍需通过原有校验。写入、删除和存储统计的重试策略保持不变。

GC 公开摘要只显示已确认的删除数量和大小。完整路径、关联归档及删除结果保存在加密的 `nixcache-gc-report-attempt-*` 附件中。失败和超出批次的记录随账本保留，下轮继续处理。

GHCR 包版本删除成功也不代表底层空间立即释放，服务端不可观测占用由 GHCR 处理。Actions 附件有各自的期限，独立于生产缓存的保留策略。旧版本曾通过[生产包权限验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47074714996)：本工作流的 `GITHUB_TOKEN` 成功创建并删除只引用空配置的探测版本，没有修改生产索引或 NAR。

GHCR 的容器存储和带宽[目前免费](https://docs.github.com/en/billing/concepts/product-billing/github-packages)，这不等于永久服务承诺。GitHub 文档中的[删除后 30 天可恢复](https://docs.github.com/en/packages/learn-github-packages/deleting-and-restoring-a-package)是恢复窗口，不是缓存保留期。构建依赖与运行时产物采用同一 3 天规则，物理删除逐批完成。

## 工具发行与职责边界

工作流统一引用 `ZihanType/nixcache-oci/actions/<名称>@v7.3.1`。安装器直接下载匹配平台的 `nixcache`，验证 SHA-256 后加入 PATH。Worker 核心来自同一份发行清单。本仓库负责构建私有系统、控制访问、部署和验收，工具仓库负责通用实现与发版。

受控 NAR 清单按流式归档上限校验大小，默认 16 GiB；读取清单只检查描述符，不下载归档内容。索引、上传时间账本等缓冲元数据仍保持 64 MiB 上限，避免大于 64 MiB 的构建工具归档在上传复用或 GC 扫描时被误拒绝。

## 升级与故障恢复

等待旧工作流结束后再切换版本。存储格式不变时保留缓存，只有存储格式改变时才按 [ADR-0013](./docs/adr/0013-rebuild-only-for-storage-format-changes.md) **清空旧包、原名重建**。以下重建步骤仅用于格式改变。整包删除覆盖全部平台和无标签历史版本。安排读取中断和重新构建的时间，删包后靠修复新版完成重建，单独降级工具无法恢复旧数据。

### 升级切换

1. 等待工具正式发行，核对工具、Action 和 Worker 版本及清单。暂停调度，等旧构建、GC、统计和部署全部退出，确认没有旧任务排队，再切换工作流。不要重跑历史工作流。
2. 由管理员执行 `nixcache delete-package --repo zihantype/public-nix-ci-private --dry-run`。核对目标为 `ghcr.io/zihantype/public-nix-ci-private/nix-cache`，检查可见性、版本和标签。确认无误后对同一目标单独执行 `nixcache delete-package --repo zihantype/public-nix-ci-private --confirm`，复查旧包已删除。
3. 保持原包名和 `NIXCACHE_REQUIRE_PRIVATE=true`，手动运行 [init-nix-cache](../.github/workflows/init-nix-cache.yml)。确认包为私有、匿名读取被拒绝、读写权限正确，再以 `prewarm=false` 手动运行全平台构建。
4. 两个平台均发布成功并经 Runner 内代理通过完整闭包验收后，按 [Worker 手册](./WORKER.md) 沿用原地址、认证和直链模式部署读取网关。分别验证两个平台的探针后再恢复调度。

日常构建、初始化、GC 和故障重试均不得自动删包。若已有缓存出现索引不可读、权限不明或账本损坏，先检查目标、权限和服务状态，保留现场。

### 首次建包中断与重试

首次建包失败后，先核对报错中的包名。新包在确认私有前只能写入不含私有数据的 `nixcache-empty-v9` 标记。若发现意外内容，停止切换并排查。保留 `NIXCACHE_REQUIRE_PRIVATE=true`。

| 初始化错误 | 处理方法 |
| --- | --- |
| 当前为 `public`（公开） | 立即停止，禁止上传私有内容。由包管理员核对原目标的可见性和权限。只有原名包满足私有要求后才能重试 |
| 当前为 `internal`（企业内部可见） | 请包管理员在 Package settings 将可见性设为 Private，核对 Actions 访问权限 |
| 无法确认可见性 | 检查目标仓库名、令牌的包读取权限和 Actions 访问权限。若刚创建包，等待 GitHub 同步后重试 |

确认目标正确、缓存包为 Private、匿名读取被拒绝且本仓库有写入权限后，再运行 `init-nix-cache`。已完成初始化的缓存包可直接复用。

若发布前输入已变化或旧回执涉及的内容已被回收，整轮重建。保留期内的共享 NAR 在最后一个引用退出索引后才会进入物理删除批次。

## 历史验收记录

- 2026-12-21 按[切换规则](docs/adr/0011-rebuild-cache-under-the-same-name.md)清空旧包、原名重建。[初始化](https://github.com/ZihanType/public-nix-ci/actions/runs/50651215790)发现新包公开时停在空标记，在浏览器设为 Private 并核对匿名访问被拒绝后重试。v6.0.0 首次发布遇到清单层数上限，[v6.0.1 完整重建](https://github.com/ZihanType/public-nix-ci/actions/runs/50659199033)已统一提交 34 层，两个平台的探针和全部运行时闭包均通过验收。
- [v6.0.1 线上网关](https://github.com/ZihanType/public-nix-ci/actions/runs/50664276355)沿用原地址和临时直链，两个平台的未授权拒绝、下载和签名验证均通过。[跨仓库派发](https://github.com/ZihanType/public-nix-ci/actions/runs/50664506432)按随机关联码精确监听，用时 5 分 6 秒。两端捕获都复用了代理读取的全部 32 个分片，发布端读取 32 片耗时 1.529 秒。
- [GC](https://github.com/ZihanType/public-nix-ci/actions/runs/50664567782)通过 Action 默认的 `github.token` 完成扫描，没有符合保留期条件的删除对象，上传 0 字节，未发出 DELETE 请求。[单独的权限探测](https://github.com/ZihanType/public-nix-ci/actions/runs/50665284234)已使用默认令牌创建并删除专用空版本，复查通过。[存储盘点](https://github.com/ZihanType/public-nix-ci/actions/runs/50664583831)耗时 98 秒，可核算占用 12.19 GB。

- [v5.0.0 临时包首次初始化](https://github.com/ZihanType/nixcache-oci/actions/runs/50452076697/job/155674530425)及[正式发行](https://github.com/ZihanType/nixcache-oci/actions/runs/50453050782)通过。2026-12-19 在[已有私有缓存上运行初始化](https://github.com/ZihanType/public-nix-ci/actions/runs/50454057643)，报告完整、上传 0 字节，前后均为 2176 个包版本，全局生产索引和上传时间账本的版本号及摘要均未变化。
- [v5.0.0 日常构建验收](https://github.com/ZihanType/public-nix-ci/actions/runs/50454154937)用时 6 分 43 秒。平台发现结束的同一秒创建两个构建任务，均在编译前用 1 秒读取索引。私有状态复查、发布、探针下载和验签通过。报告只含两个平台及索引发布，共 501922 字节，初始化计量独立。此次未启用预热或完整闭包验收。
- [v4.0.0 首次重建](https://github.com/ZihanType/public-nix-ci/actions/runs/50074374166)：旧包清空后沿用原名。首次准备在检测到公开空包时停止，改为私有并确认匿名请求被拒绝后重试。两个平台均成功构建、统一发布并通过探针和完整闭包验收。
- [v4.0.0 读取网关切换](https://github.com/ZihanType/public-nix-ci/actions/runs/50089450842)：部署前确认长期只读令牌能读取两个平台的签名探针。沿用原地址和直链模式。macOS 探针一次通过，Linux 首次下载读取 narinfo 时返回 502，单独重试验收成功。该次 502 的原因尚未确定。
- [fork v1.1.0 完整 CI](https://github.com/ZihanType/nixcache-oci/actions/runs/47081830344)：269 项 Rust 测试、Clippy、三个平台工具构建、Nix/VM/Wasm/Loom 及真实 GHCR 生命周期回归；7 个发行资产与清单散列一致。
- [消费端 3 天验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47084328383)：46 项 Node 回归通过；三个过期条目退出索引，两个无引用 NAR 版本分两轮删除；不同平台、不同路径共享的 NAR 仍可读取并验签，纯续期不重写内容分片。
- [Worker 打包验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47084337453)：使用 v1.1.0 核心验证本地包装层，保持 `deploy=false`，没有部署线上 Worker。
- [生产包只读占用验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47093663593)：枚举 43 个版本、核实 3021 个生产 NAR，并统计当前和历史元数据；全包按实际保存大小去重，生成分类、公式和饼图，不访问 Worker。
- [实际上传与占用分类验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47094812630)：50 项 Node 回归、首次上传计量、完全复用零上传、尚未发布 NAR 分类及修正后的保留生命周期回归通过；合成包已清理。
- [最终统计回归](https://github.com/ZihanType/public-nix-ci/actions/runs/47095320380)：51 项 Node 测试、ShellCheck 与最终扫描顺序的生产只读核算全部通过。
- [计量产物收集验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47096622458)：51 项 Node 测试及上传脚本 ShellCheck 通过；用真实 GitHub API 验证单个 artifact 也按来源目录完整提取。
- [实际保存大小回归](https://github.com/ZihanType/public-nix-ci/actions/runs/47098063513)：52 项 Node 测试通过，包括配置及其他对象的 HEAD 大小核实、错误声明修正；artifact 收集与 ShellCheck 继续通过。
- [fork v1.2.0 完整发行门禁](https://github.com/ZihanType/nixcache-oci/actions/runs/47095879702)：273 项 Rust 测试和全部质量门禁通过，三个平台工具与 Worker 核心均已发布，七份资产的服务端摘要与发行清单一致。
- [稳定 v1.2.0 消费验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47100264790)：原生安装器、工具执行、Worker 核心组装及本地运行时打包检查通过；保持 `deploy=false`，没有线上部署和线上 Worker 探针。

## 配置与运维

| 配置 | 来源 | 用途 |
| --- | --- | --- |
| `PRIVATE_REPO_ACCESS_TOKEN` | GitHub Secret | 检出私有系统配置仓库 |
| `NIXCACHE_ARTIFACT_KEY` | GitHub Secret | 用于输入标识、回执、报告及诊断的独立密钥，由 `nixcache artifact init-key` 设置 |
| `NIXCACHE_LOCK_KEY` | GitHub Secret | 预热锁文件的 AES-256-GCM 专用密钥，32 个随机字节的小写十六进制编码。轮换前先等待旧运行结束 |
| `NIX_SIGNING_KEY` | GitHub Secret | 为发布内容签名，私钥不进入 Git |
| `NIXCACHE_PUBLIC_KEY` | 工作流配置 | 验证内容及签名身份 |
| `GITHUB_TOKEN` | 单次工作流凭据 | CI 读取或写入私有 GHCR |

Worker 专用凭据在 [WORKER.md](./WORKER.md) 单独说明。客户端 Basic 口令不等同于 GHCR 令牌；签名公钥只证明内容可信，不能替代读取认证。

发布前用 HEAD 检查归档大小时，临时断连、超时或网关错误最多重试两次。若「统一发布生产索引」在准备计划时失败，可在原回执过期前选择「重新运行失败的作业」。每次已执行的失败尝试都必须有匹配的加密未提交凭据，才会用原回执重新准备。凭据缺失或校验不通过时停止，不会重建或覆盖计划。旧版工作流不会补发这份凭据。

发布成功后，若只有验收失败，可在 GHCR 创建原清单版本后 24 小时内重跑失败任务。验收只读原摘要，即使生产标签已前移也不重复发布或续期。缺少发布记录但有加密计划时，只读确认原清单后补记录。无法证明提交、原归档已失效或超出窗口时，请在 main 新建运行。详见[发布与验收](docs/adr/0014-retry-verification-without-republishing.md)。

macOS 系统构建固定使用 `macos-26`，目标为 `aarch64-darwin`。Runner 不可用时等待排队，不切换其他 macOS 版本。

## 本地查看统计

使用已登录 GitHub 的 `gh` 和本地附件密钥，在本机运行 `nixcache report overview --days 30 --html cache.html`。单文件页面可离线查看。使用 `uploads`、`reuse`、`retention` 或 `worker` 单独查询，追加 `--json` 导出汇总。本地使用 `nixcache` v7.1.0 及以上版本时，`worker` 和 `overview` 可[复用 Cloudflare CLI 的登录](WORKER.md#私有读取统计)。

按北京时间自然日、平台和常规构建或预热分别累计路径数与 NAR 字节。私有覆盖率使用捕获集合，实际复用率排除构建前已有路径及探针。来源不明单列，缺失数据会告警。收集至少 14 个完整观测日后，按[路径用途回放](docs/adr/0016-measure-reuse-before-changing-retention.md)比较运行时 3 或 7 天、构建依赖 1 或 3 天、探针固定 3 天的四种组合。生产继续统一保留 3 天。

## 验证与文档

消费者回归由 `node --test nix-cache/tests/*.test.mjs` 执行，覆盖私有输入、平台和构建配置、工作流约束、网关认证、路由以及客户端续传。依赖 Nix 的用例在安装了 Nix 的 Runner 上运行。通用的回执校验、代理清理与排队、上传计量、统计、真实 GHCR 上传及回收测试随工具发行。部署工作流还用已发行的 Wasm 在本地运行时检查认证和基本读取，生产闭包由每轮构建的独立任务验收。

术语见 [GLOSSARY.md](./GLOSSARY.md)，关键取舍见 [ADR](./docs/adr/)。

- 统计临时错误恢复与故障定位验收（实现 `d920c9d`）：[远端消费者回归](https://github.com/ZihanType/public-nix-ci/actions/runs/48239448750)共 78 项，75 项通过、3 项按环境跳过、0 失败；[生产只读统计](https://github.com/ZihanType/public-nix-ci/actions/runs/48239544901)扫描 3904 个版本，可核算占用 12.94 GB，`complete=true`、无问题或故障详情、分类合计一致，检查注解为零。原失败报告丢失了底层异常，具体原因不能追认；修复后的统计同时覆盖有限恢复与最终故障定位，完整记录见 [修复 spec](../.scratch/ghcr-inventory-recovery/spec.md)。

- [构建、GC 与统计拆分回归](https://github.com/ZihanType/public-nix-ci/actions/runs/47740402847)：65 项 Node 回归中 62 项通过、3 项按环境条件跳过；覆盖整体工作流互斥、每日调度及回收上限、独立 GC 与重跑计量、上传报告不访问 GHCR，以及统计采集失败时保存部分报告并返回失败。验证保持 `deploy=false`，未触发生产 GC 或系统构建。

- 拆分后的主分支生产验收（提交 `a8d7e85`）：[GC](https://github.com/ZihanType/public-nix-ci/actions/runs/47740820455)、[双平台构建与发布](https://github.com/ZihanType/public-nix-ci/actions/runs/47740831201)、[独立存储统计](https://github.com/ZihanType/public-nix-ci/actions/runs/47740841018)全部成功。实际执行区间依次为 2026-12-07 UTC 03:12:59–03:16:29、03:16:31–03:24:46、03:24:48–03:30:13，互不重叠，两个等待运行均保留；同次双平台仍并行。GC 删除 33 个受控版本、无待删余量，元数据上传 647.57 KB；构建三个上传来源合计 489.54 KB；统计扫描 3445 个版本，可核算占用 10.93 GB。三个机器报告均完整，统计分类合计一致；构建通过真实探针下载验签，上传报告与存储报告各自保持已约定的计量边界。

- [精简 Summary 与完整上传计量回归](https://github.com/ZihanType/public-nix-ci/actions/runs/47154517481)：51 项 Node 回归通过，2 项因环境条件跳过，并以正式运行的三个真实计量 artifact 验证 Linux 来源不再遗漏；精简 Summary 使用该次占用快照生成，Worker 保持 `deploy=false`。

- [正式系统构建及完整闭包验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47140831211)：main 历史整理后的两个系统构建、远端下载与验签、完整闭包内容和引用验证通过；该次计量遗漏问题由后续运行修复并验收。
- [Linux 上传来源修复后的真实生产运行](https://github.com/ZihanType/public-nix-ci/actions/runs/47152830896)：两个平台构建、发布、GC 和探针验证通过，上传计量三个来源及占用枚举均完整，统计报告无缺失项及错误或警告注解。
- [精简报告的实际页面验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47156731374)：浏览器确认引用显示为上标 `1, 2`，三条小字说明位于报告末尾并使用单换行，移除双换行后高度由 120px 降至 72px；51 项回归通过、2 项按环境条件跳过。

- [fork v1.2.1 完整发行门禁](https://github.com/ZihanType/nixcache-oci/actions/runs/47167262192)：Rust、Clippy、三个平台工具、Wasm/Loom、Nix/VM 和真实 GHCR 生命周期验证全部通过；七份发行资产的服务端 SHA-256 与清单一致。稳定标签指向包含完整清单的提交，源码为 `ecd2da2`。

- [fork v1.3.0 完整发行门禁](https://github.com/ZihanType/nixcache-oci/actions/runs/47188201267)：三个平台工具、Worker、Rust、Clippy、Wasm/Loom、Nix/VM 及真实 GHCR 生命周期验证通过；覆盖跨进程及复制目录后的元数据复用、损坏回源、实时删除确认和阶段计时。七份发行资产的服务端 SHA-256 与完整清单一致，源码为 `4a3effe`。

- 普通构建元数据排队回归：[修复前](https://github.com/ZihanType/public-nix-ci/actions/runs/47192592466)在同一内存假服务下复现超时，[修复后](https://github.com/ZihanType/public-nix-ci/actions/runs/47193009102) 7 项测试全部通过；普通构建与 `run` 会话均可完成 51 条真实 Nix 元数据查询，不读取 NAR。

- [v1.3.0 正式生产串联验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47193380523/job/144605976023)：两个平台构建、上传、生产索引发布、GC 及真实探针下载验签通过。promote 总用时 109.504 秒，其中首次读取 1,672 个分片用时 90.436 秒；紧随其后的 GC 读取 1,674 个分片全部命中，分片 GET 为 0，读取合计 0.138 秒。GC 总用时 12.538 秒，孤立 NAR 扫描为 7.169 秒、31 次 GET。该结果区分了首次冷读与同一 Runner 内的复用，下一轮优化可优先处理 promote 的首次冷读。
- [成功任务复用与真实报告修正验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47208009718)：55 项 Node 回归中 52 项通过、3 项按环境条件跳过；使用上述运行的真实任务记录、全部计量 artifact 及 2026-12-03 21:26:53 UTC 的完整存储快照重放。五个实际上传来源均完整，合计 1.32 MB，可核算占用 8.90 GB，无错误或警告注解。GitHub 重跑时复制的成功任务按名称及实际起止时间归回最早尝试；真实重新执行的任务仍单独计量，缺失文件仍会告警。原始运行中的统计告警由该修正报告替代。

- [fork v1.3.1 正式发行门禁](https://github.com/ZihanType/nixcache-oci/actions/runs/47255699187)：298 项 Rust 测试、三个平台工具、Worker、Wasm/Loom、Nix/VM 及真实 GHCR 生命周期验证通过。大 NAR 清单复用与孤立归档回收不再误用 64 MiB 缓冲上限；七份发行资产的服务端 SHA-256 与完整清单一致，源码为 `45bc320`。
- [v1.3.1 预热生产验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47263130200)：两个平台的预热构建、运行时及构建依赖上传、生产索引发布、GC 和真实探针下载验签通过，覆盖原先失败的 Linux 上传与 GC；[Worker 打包验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47263134323)也已通过。

- [fork v2.0.0 正式发行门禁](https://github.com/ZihanType/nixcache-oci/actions/runs/47752405994)：三个平台工具、Worker、Rust、Clippy、Wasm/Loom、Nix/VM 和真实 GHCR 生命周期验证通过。安装器仅直接下载和校验发行二进制，删除源码安装入口及 `source` 输入；各平台 14 项安装回归和真实执行验收通过。七份发行资产的服务端 SHA-256 与完整清单一致，源码为 `284c53d`。
- [v2.0.0 生产构建验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47753578618)：65 项消费者回归、双平台构建与上传、生产索引发布和上传报告全部通过。三处工具安装均直接下载并校验源码 `284c53d` 的发行二进制，无 Nix 求值或安装包装；本次 macOS、Linux 和发布任务的安装耗时分别为 2.236、2.342 和 1.848 秒。[Worker 打包验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47753582704)也已通过。
## 构建调度恢复

macOS 作业仍在排队时，发布任务要等待本次构建结束。若 GitHub 确认 macOS 未取得 Runner，且 Linux 已交付有效回执，本次尝试就会先发布并验收 Linux 的缓存，再评估是否恢复调度，无需耗尽恢复次数。后续 macOS 构建成功时，可复用仍有效的 Linux 回执。

定时预热、手动和私有派发共用[调度恢复规则](docs/adr/0015-recover-unscheduled-builds-in-the-same-run.md)。确认平台未取得托管 Runner 且容量不足时，构建工作流的「已安排调度恢复」步骤派发独立恢复工作流。恢复工作流等待 1 分钟或 5 分钟，复核原运行后只重跑失败任务及其下游，最多两次。主动取消、权限错误和已执行的构建失败都不重试。上传量汇总单列未获分配的任务。
