# 私有 Nix 二进制缓存

为私有 `ZihanType/nix-configs` 提供按系统平台并行构建、可信缓存发布和受控读取。工作流固定使用 [nixcache-oci v13.0.4](https://github.com/ZihanType/nixcache-oci/releases/tag/v13.0.4)，所有平台共用一个生产索引。代理在空闲时持续登记本机已有产物，收到新通知或排空请求时优先处理。平台收尾以最多两批并行的离线预演核对选定输出，再按本机闭包逐项复核。已就绪的路径中，优先处理仍有最长引用链在等待的依赖，保持原有授权、复用预检、归档传输和新产物发布并发上限。成功的成本附件另有 `timing` 数值，按阶段记录回执加密传输、续期、冻结及验收分项，缺失时保留未知。续期至冻结的总耗时和验收总耗时仍以本轮计时附件为准。切换步骤见[升级与故障恢复](#升级与故障恢复)。

## 长期需求与验收条件

| 编号 | 需求 | 验收条件 |
| --- | --- | --- |
| NC-01 | 构建全部正式配置 | 从私有 flake 的 `ci.builds` 发现所有配置，每个非空系统平台只启动一个构建任务。支持私有仓库触发、定时预热和手动运行 |
| NC-02 | 保持缓存私有 | 上传前确认目标包是 `private`；客户端读取必须认证；秘密不写入本公共仓库 |
| NC-03 | 保留运行时与构建时依赖 | 从系统 derivation 用 `--requisites --include-outputs` 展开已存在的源码、构建工具及其依赖。未命中私有缓存的路径通过官方验签并确认内容一致后免上传 |
| NC-04 | 验证内容可信 | 检查 NAR 散列、真实未压缩大小、引用及专用 Ed25519 签名；下载要求至少一个可信签名 |
| NC-05 | 构建期间发布就绪产物 | 每条捕获路径都有唯一、可核对的处置结果。其他平台可在构建结束前复制并验签新发布的依赖。后续目标失败或取消不撤回已发布的产物 |
| NC-06 | 防止缓存读写交错 | 部署、备份、初始化、构建、修复、GC、统计整体互斥排队，不自动取消。覆盖捕获到发布及验收，同次构建内各平台仍并行 |
| NC-07 | CI 使用临时代理 | Nix 替代、探针和完整闭包下载经 Runner 内回环代理读取 GHCR。发布工具直接核对快照和私有归档。代理只向固定官方缓存回源 |
| NC-08 | 客户端按设备管理访问 | 个人代理读取私有 GHCR，仅确认缺失才回退官方缓存 |
| NC-09 | 控制线上读取成本 | 代理启动时从 Worker 读取生产索引，后续按游标同步变更。NAR 由原生进程直接从 GHCR 取得 |
| NC-10 | 支持大文件续传 | 保留 Range、If-Range、HTTP 206 和 Content-Range；流式转发，不整份载入内存；跨域跳转不携带私有凭据 |
| NC-11 | 有限恢复临时错误 | 读取临时错误最多额外重试两次；上传最多执行三次并检查回执；权限及确定性错误停止，已开始的流不整段重放 |
| NC-12 | 线上验收保持小规模 | 每平台只使用无依赖、压缩前后均不超过 64KiB 的探针；固定六次认证及元数据请求，下载仅尝试一次 |
| NC-13 | 保留长期回归 | 覆盖认证、全局索引读取、构建依赖捕获、签名与大小、统计去重、范围读取、会话清理、临时错误恢复、上传完整性和访问边界 |
| NC-14 | 复用工具构建结果 | 直接使用 fork 的预编译工具；Nix store 不使用 Actions Cache |
| NC-15 | 分开报告上传量和存储占用 | 初始化、构建及 GC 各自汇总本次实际上传量，每日统计独立报告 GHCR 可核算占用和采集时间；采集不完整保存部分报告并失败，未知项单独注明，大小按 1024 进位 |
| NC-16 | 按 3 天成功发布时间保留 | 重复发布刷新私有闭包和构建依赖；下载不续期，没有永久根；D1 按路径记录发布时间和最近续期 |
| NC-17 | 安全回收 NAR | 所有平台均无保留引用后才删除受控包版本，额外标签不延长保留期；先移除索引，失败和批次余量下次继续；报告完整路径及归档大小，不承诺立即释放物理空间 |
| NC-18 | 复用归档元数据 | 原生工具在本地复用已校验的不可变 OCI 清单副本；可变入口及删除确认保持实时，副本缺失或损坏时回源，不缓存 NAR 或凭据 |
| NC-19 | 定位非构建耗时 | 发布和 GC 日志显示各阶段耗时、缓存命中、传输调用及重试/显式等待；保持默认 JSON 输出和存储占用 Summary 精简 |
| NC-20 | 独立执行每日维护 | GC 北京时间每天 03:17、存储统计每天 04:17 自动触发，分别支持手动运行；GC 默认最多删除 1000 个版本，两者不依赖构建成功或彼此完成 |
| NC-21 | 每个缓存包只需初始化一次 | 新包通过手动工作流初始化。重复运行保留现有索引与账本。日常构建直接调度各平台，编译前读不到索引就停止并提示排查 |
| NC-22 | 元数据升级保留可复用归档 | 优先迁移 D1，核实索引、账本及归档引用。只有明确要求销毁整个缓存包时才允许单独预览和确认删除 |

旧个人 Cachix 已清空，私有 GHCR 迁移及两个系统的完整闭包验收已完成。日常流程不再读写旧个人 Cachix；其他已配置的第三方缓存仍可补充依赖。一次性迁移、历史元数据修复和独立临时诊断入口已退役。

## 首次使用

只有新建目标或删除整个缓存包后，才需要在 GitHub Actions 选择 [init-nix-cache](../.github/workflows/init-nix-cache.yml)，在 `main` 上手动运行一次。所有系统平台共用这次初始化，新增平台、常规预热和 GC 清空条目都不需要重跑。

初始化调用 `actions/init`，使用当前工作流的 `GITHUB_TOKEN` 写入固定空标记，核对包归属、私有性和匿名拉取拒绝，无需检出私有配置或使用签名私钥。已有合法缓存只校验、不重写，初始化失败时按[故障恢复](#升级与故障恢复)排查后可重试。首次 D1 迁移由部署工作流单独执行，负责建立全局生产索引和上传时间账本。见 [ADR-0021](./docs/adr/0021-publish-ready-outputs-during-build.md) 与 [ADR-0010](./docs/adr/0010-initialize-cache-separately.md)。

## 在 Actions 日志判断更新规模

打开 [build-nix-cache](https://github.com/ZihanType/public-nix-ci/actions/workflows/build-nix-cache.yml) 的运行页面。直接展开任务步骤，运行中就能查看。

- 在「检查缓存边界并发现构建平台」展开「预热时更新锁文件并列出输入变化」。仅预热运行此步骤。搜索 `[预热]` 查看输入名和更新前后的 UTC 日期。带斜杠的是间接输入，例如 `tools/lib`。同一天也可能有多次修订。要在本机单独更新，可在私有配置仓库执行 `nix flake update --flake "path:." nixpkgs`，将最后一个参数换成要更新的输入名。命令会取执行时的最新版本。
- 分别打开两个平台的 Build 任务，展开「构建本平台全部配置并显示构建和下载计划」。`[构建]` 显示筛选后的包名和配置类别，无法安全识别的项只计数。`[计划]` 列出要构建的 derivation 数、要从缓存下载的路径数，以及 Nix 报告的下载和解包体积。一个包可能对应多个输出。计划不含后续独立探针，实际下载失败回退或重试可能改变最终工作量。

计划来自同一次 `nix build` 的日志。构建机在本地读取实例和账户标识用于过滤，无法取得时只显示总量。逐项核实的安装包、工具链归档、扩展和通用名可以公开。已知带修订的包只显示固定包名。配置文件、服务单元、脚本、补全和链接按用途汇总。同名的多项用 `×` 标出数量，每个构建项仍计入计划总数。完整 Store 路径、账户、实例、修订和未确认的名称不展示。

## 私有输入和附件

每次派发都使用随机生成的关联码。公开标题为 `build-nix-cache request=<关联码>`，手动和定时运行使用公开运行编号。私有提交只用于内部检出和校验。构建与发布任务从同一份认证密文恢复输入标识，不在任务输出、命令日志或公开摘要中显示私有提交、锁文件摘要、实例名、Store 路径和对象摘要。

首次部署前按[附件管理说明](https://github.com/ZihanType/nixcache-oci/blob/v13.0.4/docs/operations.md#加密附件)准备密钥。输入保留 1 天，每个平台的加密回执和加密验收快照保留 2 天，GC 明细和敏感故障诊断加密保留 7 天，上传量汇总、加密盘点与加密观测记录保留 30 天。下载并解压后，用 `nixcache artifact decrypt file.enc --output result.json` 恢复。其他机器可从私有仓库的 `artifact-key.age` 交互导入，备份密码不随仓库同步。计量只含请求计数和字节。历史运行按原保存期限到期。

## 日常流程

1. [构建工作流](../.github/workflows/build-nix-cache.yml) 先运行回归检查，固定私有仓库提交。定时和手动 `prewarm=true` 仅在这里临时更新一次 `flake.lock`，以加密产物传递，保留 1 天。
2. [平台调度](./build-systems.mjs) 从 `ci.builds.<system>.<manager>.<outputName>` 发现平台。管理器区分同名输出，系统决定 Runner。空配置、缺少接口或未映射的平台会导致调度失败。见 [ADR-0007](./docs/adr/0007-derive-builds-by-system.md)。发现完成后直接启动各平台任务。
3. 每个平台检出固定提交并验证锁文件摘要，登记所有已选目标及输出。代理通过作业 OIDC 读取 Worker 生产索引，确认包为私有并拒绝匿名拉取。代理启动后才将回环地址交给 Nix，并设置 `narinfo-cache-negative-ttl = 0`。同一平台的全部配置仍共用一次 `nix build --keep-going` 和本机 Store。
4. [构建后钩子](docs/adr/0021-publish-ready-outputs-during-build.md)只通知本机代理。后台按登记图与实际输出核对归属，签名并直传 GHCR。运行依赖齐备后由 Worker 发布，其他平台再次查询即可使用。构建结束后调用一次 `capture`，由代理内部排空已接收的通知、按目标补漏并生成回执，然后调用 `stop`。单独执行 `drain` 会提前释放签名密钥。构建失败的平台保存诊断并继续报告失败。
5. 所有平台结束后关闭本轮发布授权。取消整轮或无法核实回执来源时只关轮。正常收尾时，即使某平台中断且没有回执，本轮已发布及已成功登记复用的私有路径仍和依赖统一续期。跨日重跑只沿用同一输入下签发不足两天、原尝试和实际归档都通过核实的完整回执。失效平台需要重建。
6. 对各平台回执独立核对，按本轮可确认的范围冻结验收快照。构建流程不执行 GC 或全量存储扫描。
7. 构建和发布结束后，`report-uploads` 仅下载同次工作流各次运行尝试的计量 artifact，在 Run Summary 展示实际上传量及来源。构建或发布失败时仍可生成报告。
8. 独立只读任务按原始快照和冻结级别核对私有归档、内容和签名。仅冻结时已核实官方签名的外部路径可以回源，不能改换私有路径的来源。

### 构建失败后能复用什么

软件包和系统配置各有自己的 Store 路径。正式派发、手动构建和预热均允许[部分发布](docs/adr/0021-publish-ready-outputs-during-build.md)。后续构建失败、取消或上传中断，已经生效的有效产物仍然可读。授权不明或缺少运行依赖的产物不会提前出现在生产索引。

摘要分别记录构建、发布和验收。上传失败或缺回执的平台不参加验收，其他有效回执仍照常验收。既有产物可继续使用，工作流和本地监听仍报告失败。重跑构建时，按本次实际执行的轮次冻结新快照，可沿用输入相同、未重跑平台的有效回执。只重跑验收时读取原轮次的加密附件，不需要重新下载最初的输入和各平台回执。

### 缺失归档复核

构建失败结束后，`repair-nix-cache.yml` 进入同一互斥队列。自动修复只接受本仓主分支受信构建的 `workflow_run` 事件。从原运行的验收尝试选择唯一匹配的加密附件，核对归属、提交及有效期。没有专用附件时跳过。工作流不检出来源代码，只用固定发行版的 `nixcache snapshot repair` 核对原快照、当前签名条目以及 GHCR 正文和清单。初次失败记录仍保留。

灾备完成、重新开放服务后，可手动触发主分支的同一工作流。独立作业 `repair-recovered` 仅复核恢复时标记的清单故障，不接收旧任务、附件或原运行编号，不触发自动复验。修复、手动复核及复验领取按本次维护运行与尝试分别保留 30 天匿名用量附件。核对 UTC 日用量时一并收集，包括没有候选的领取作业。

部署时将 `NIXCACHE_REPAIR_WORKFLOW_REF` 单独绑定到该工作流在主分支的完整引用。只有独立修复工作流可申请修复用途的 OIDC 身份。确证缺失后，读者停止取得共用该归档的条目。鉴权、超时、服务故障或冲突均不触发隔离。首次冻结满 24 小时后须重新构建。

独立修复作业使用 `packages: write` 补建缺失的受控清单，验收作业保持只读。工具重新下载并校验原归档，在清单摘要与快照一致时才提交补建请求，随后回读核实。补建不上传 NAR，不刷新保留时间。若正文也缺失，保留隔离依据，等待后续受信构建补传。

### 修复后自动复验

补建清单的作业释放互斥资源后，或者后续构建补传正文并结束后，修复工作流检查尚未复验的原运行。它只加载受信默认分支的调度代码。独立领取作业以修复 OIDC 和只读包权限，核对原失败尝试的加密诊断、原构建轮次的快照原件、输入和已恢复的归档身份。材料丢失、首次冻结已满 24 小时或压缩身份变化时，必须重新构建并由新一轮快照验收。

同一快照只能领取一次。调度作业仅用 `actions: write` 和源码读取权限，再次检查原运行、尝试、失败作业和窗口，单独重跑「按原始快照验收缓存」。调度中断、响应不明或复验再次失败都不会自动重发。查看原运行各次尝试的日志和摘要即可分别核对首次故障和只读复验结论。原构建和发布故障仍有效。下游汇总按尝试保留，复验不会启动构建调度恢复，也不会重新登记、发布或续期。

### 选择缓存验收级别

手动构建时，`prewarm` 只决定是否临时更新依赖。`verification` 默认选 `auto`，也可指定 `full` 强制完整验收。日常私有派发使用自动模式。上线验收阶段强制完整验收。工作流在首次冻结前核对 [GitHub Actions 记录](./docs/adr/0018-tier-cache-verification.md)，只读重跑沿用原快照和原级别。

- **轻量验收**适用于常规构建和当天已通过定时完整验收的后续预热。核对全部捕获私有归档的存在性与大小，逐平台下载验收探针，按摘要去重并流式校验任一参与平台本轮上传且进入任一参与平台运行时闭包的归档。同一归档对应不同路径时分别验签。
- **完整验收**还从空缓存恢复所有成功系统根产物的运行时闭包。首次启用、初始化或重建后持续执行完整验收直至通过。历史查询异常时也执行完整验收。两级均不批量下载纯构建依赖。固定标题「按原始快照验收缓存」下的步骤和摘要显示级别，部分发布的验收不计入首次或每日完整验收。
- 原运行只读复验和首次验收都按实际成功完成的北京时间计算。每天第一轮定时预热执行完整验收，失败后由下一轮定时预热对自己的快照补验。手动执行和私有派发可以满足首次要求，不抵扣每日定时验收。隔离测试不计入生产记录。全天无成功记录时不额外派发构建。
- 任务摘要列出选择原因、分阶段耗时、归档数量、实际下载量及磁盘清理情况。验收失败会使运行失败，保留已生效的发布。从首次冻结起 24 小时内可重跑失败的验收任务。

GC 和存储统计分别由独立工作流每日触发，也可手动运行。部署、备份、初始化、构建、修复写入、GC 和存储统计共用 `nixcache-operations` 互斥组，维护不会附带到每次构建中。

GHCR 命名空间固定为 `zihantype/public-nix-ci-private`，工具在其下管理 `nix-cache` 包。构建作业使用 `packages: write` 和 `id-token: write`，通过 OIDC 分别申请读取和发布身份，无需 Cloudflare 管理凭据。签名密钥仅交给受信发布步骤，构建钩子不接触密钥。跨任务收集回执或计量需要 `actions: read`。无法确认包私有时停止上传。

## 工作流入口

下表列出缓存工作流。构建流程负责签名探针和完整闭包验收。

| 入口 | 用途 | 触发方式 |
| --- | --- | --- |
| [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml) | 核对 Worker 和独立 D1，按需先备份再迁移并部署 | 仅手动，默认预检 |
| [backup-nix-cache.yml](../.github/workflows/backup-nix-cache.yml) | 密封并上传独立备份 | 仅手动 |
| [init-nix-cache.yml](../.github/workflows/init-nix-cache.yml) | 首次建包、写入空标记并核实私有性，单独报告初始化上传量 | 仅手动 |
| [repair-nix-cache.yml](../.github/workflows/repair-nix-cache.yml) | 复核加密缺失诊断、隔离失效条目并调度原快照只读复验 | 主分支构建结束后，仅失败触发自动修复写入。另可手动复核灾备清单 |
| [build-nix-cache.yml](../.github/workflows/build-nix-cache.yml) | 按平台构建、签名上传、索引发布、实际上传量及独立分级验收 | 私有仓库 dispatch、每四小时定时预热、手动 |
| [recover-nix-cache.yml](../.github/workflows/recover-nix-cache.yml) | 核实未获托管 Runner 的原因，限次重跑原运行的失败任务 | 由构建工作流派发 |
| [gc-nix-cache.yml](../.github/workflows/gc-nix-cache.yml) | 按 3 天保留策略回收，记录路径明细及自身元数据上传量 | 北京时间每日 03:17（UTC 前一天 19:17）、手动 |
| [report-nix-cache.yml](../.github/workflows/report-nix-cache.yml) | 只读统计 GHCR 可核算占用及 Cloudflare 账户和项目用量 | 北京时间每日 04:17（UTC 前一天 20:17）、手动 |

其他软件更新工作流与 Nix 缓存流程独立维护。

当日免费额度紧张时，可在启用日常调度前将仓库变量 `NIXCACHE_PREWARM_RESUME_AT` 设为下一额度窗口的 UTC 时刻，格式为 `YYYY-MM-DDTHH:mm:ssZ`。仅定时预热检查此变量。排队结束后若仍未到点，跳过平台发现及后续任务，不生成回执，不抵扣首次或每日完整验收。到点后按原定时计划恢复，不补跑。时间格式错误会令检查失败。未设置或删除该变量时照常运行。手动构建与预热、私有派发、调度恢复和独立维护仍按各自的上线条件运行。

定时仅表示触发时间，实际开始取决于调度与互斥队列。部署、备份、初始化、构建、GC 和统计工作流顶层使用同一个固定组名、`queue: max` 和 `cancel-in-progress: false`，不按分支或工作流名拆组。修复工作流只在写入作业使用同一组，释放后才申请复验，避免持锁等待原运行。同次构建内的各平台仍并行。队列最多容纳 100 个等待运行，满后新运行被取消。排队机制见 [GitHub 并发文档](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)。

## 读取路径与访问边界

| 调用方 | 路径 |
| --- | --- |
| CI 构建中的 Nix 替代、验收探针 | 回环代理 → 私有 GHCR |
| 快照摘要、首次冻结时间与重试窗口 | 验收工具 → Worker，只读核对 D1 原记录 |
| 归档存在性与大小核对、轻量验收新增归档 | 验收工具 → 私有 GHCR |
| 第三方依赖的官方缓存查询 | Runner 只向 `cache.nixos.org` 发送候选路径哈希并读取签名元数据 |
| 完整闭包验收 | 回环代理 → GHCR，官方依赖回源 `cache.nixos.org` |
| 用户客户端 | 个人代理 → 私有 GHCR 或官方缓存，凭据保存在本机 |

`proxy` Action 启动单个 Rust 代理，等待就绪并在构建结束后清理。代理只监听 `127.0.0.1:37515`，同一进程处理元数据、完整 NAR 和范围读取。构建和验收均保留既有 Nix 配置，把连接等待预算设为 120 秒，避免递归查询时元数据排队耗尽默认等待时间。并发上限和空闲超时保持原配置。`verify` Action 启动独立的临时回环服务，只提供快照指定的元数据和归档。从空文件缓存验证探针和完整闭包，轻量验收的新增归档由工具直接读取 GHCR。

轻量验收跳过磁盘清理。完整验收只在预计空间不足时清理一次性托管 Runner 的预装工具。验证文件缓存使用 zstd，各平台顺序验收并及时释放数据。本机不下载 NAR 或执行系统构建。

个人设备的独立只读凭据、回环认证和分段下载见[本地代理说明](https://github.com/ZihanType/nixcache-oci/blob/v13.0.4/docs/operations.md#个人设备)。构建任务使用工作流凭据，默认关闭分段。客户端的分段、重试和本地进度不会传入 CI 报告。

## CI 缓存优先级与测速

日常构建按缓存的 Priority 选择来源，数值越小越优先；配置中的排列顺序不代表优先级。当前未显式覆盖缓存自报值：Numtide 为 30，Runner 内 GHCR 代理为 40。完整闭包验收则显式指定回环代理，不受日常构建的来源选择影响。

2026-12-03 的[远端对照测速](https://github.com/ZihanType/public-nix-ci/actions/runs/47044878500)在每个平台选择 6 个两边都有、NAR 散列与大小一致的产物，交替测 5 轮，并发 4 项。下表的预热结果取后 4 轮中位数，包含元数据查询、压缩 NAR 传输和解压校验：

| Runner | 未压缩样本量 | GHCR 首次 / 预热 | Numtide 首次 / 预热 |
| --- | --- | --- | --- |
| Ubuntu 22.04 x86_64 | 113.1MiB | 2.80s / 1.28s | 1.58s / 1.06s |
| macOS 26 ARM64 | 111.5MiB | 3.12s / 0.98s | 0.82s / 0.57s |

本次共同样本由 Numtide 更快，因此保留现有优先级。这里的首次读取仅指本地代理冷启动，无法清空远端 CDN 缓存；结果不包含落盘安装和系统构建，不能推算完整构建的加速比例。GHCR 保存运行时闭包、已实现的构建依赖及私有、自建产物，不作为全部第三方缓存的完整镜像。

## 构建依赖、缓存大小与保留时间

[构建工作流](../.github/workflows/build-nix-cache.yml)向 `capture` 传入仓库、平台、附件密钥、输入标识文件和 `build-json`。后者记录本次 `nix build --json` 的全部选定输出，构建失败时改用带 `failedBuild` 的报告。工具按路径去重，核对运行时闭包及已实现的构建依赖。

上传代理在构建期间和收尾时先核对生产索引与本地官方签名。未命中且仅有第三方签名的候选路径会向官方缓存匿名查询对应哈希的 `.narinfo`。没有关闭该查询的开关。每次请求最多 5 秒，超时、查询失败或签名无效时按需私有上传。已验签的同哈希路径全名、NAR 散列、未压缩大小或引用集合冲突时，拒绝相关发布并保留诊断，独立产物仍可补漏，整轮失败。

除输入变化和构建计划外，捕获阶段仅显示筛选后的计数、请求与耗时。免上传的路径仍在捕获集合内，官方签名保存在回执中供发布时离线复核。已有私有副本继续复用和续期。

构建结果为空、缺少输出或路径无效时，捕获失败。成功报告还要求每条结果都有可用的 `drvPath`。工具不会扫描构建前后的 store 差集。

Runner 启用 `keep-derivations` 和 `keep-outputs`，在本次上传前保留构建图与已存在的输出。构建模式下，工具根据 `drvPath` 调用 `nix-store --query --requisites --include-outputs`，找到源码、已实现的构建工具及其运行依赖。derivation 仅用于遍历，不上传或用作保留根。不会额外实现尚不存在的输出。该语义见 [Nix 查询文档](https://nix.dev/manual/nix/2.34/command-ref/nix-store/query)。

`input-id-file` 指向 Runner 本地的输入标识文件，内容由私有配置提交 SHA 和本轮 `flake.lock` 的 SHA-256 组成。预热可能在同一提交上更新锁文件。`capture` 将标识写入回执，`finish` 逐平台核对，`freeze` 固定参与平台及各自的回执来源，避免只重跑某个平台时混用不同输入的构建结果。

回执包含本次模式、根产物、运行时闭包、所选范围内的路径元数据和独立探针。每个路径在 `outcomes` 中恰好对应 `uploaded`、`reused`、`official` 之一。已有私有路径通过生产索引核对内容和签名后复用，新增及复用的私有路径随成功发布续期。带官方缓存签名且未进入私有缓存的依赖可由官方缓存提供。发布时从根重新遍历引用，完整验收实际恢复成功根产物的运行时闭包。

初始化、构建和 GC 各有独立的 `report-uploads`，通过 `actions: read` 下载本次运行的计量 artifact，调用 `report` Action 的 `metrics` 模式。初始化使用 `prepare-job`，构建用 `build-prefix`，GC 用 `gc-job`。工具按任务名和运行尝试检查计量文件是否齐全，步骤标题可以自由更改。报告任务不需要包读取权限，也不连接 GHCR。各工作流分别保留来源明细和 `nixcache-upload-report-attempt-*` JSON artifact。

每日 `report-nix-cache.yml` 使用 `packages: read` 和 `id-token: write`，调用 `report` Action 的 `inventory` 模式。Worker 的 `NIXCACHE_REPORT_WORKFLOW_REF` 固定为 `ZihanType/public-nix-ci/.github/workflows/report-nix-cache.yml@refs/heads/main`。只读身份只能列出 D1 活跃归档，不能发布或回收。扫描前后复核活跃归档与 Packages 版本首页。归档仅用 HEAD 核实保存大小，按压缩后内容摘要去重。

`usage` 模式只通过 GraphQL 采集用量。为目标账户创建独立的统计令牌，仅授予 [Account Analytics Read](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)，无需 D1 清单或 SQL 权限。令牌存放在 `NIXCACHE_ANALYTICS_TOKEN` Secret，账户与项目数据库 UUID 用变量 `CLOUDFLARE_ACCOUNT_ID`、`NIXCACHE_D1_ID`。不要将部署令牌用于统计。构建、签名和验收不接收统计凭据。

报告分别展示账户与项目在 UTC 当日的请求量、CPU P50 / P99、D1 读写行数及可核实的免费额度占比。构建附带统计另列本次尝试开始至采集前的用量，窗口可能包括其他流量。采集不完整时缺项标为未知，独立统计保留部分报告并失败，构建附带统计只告警。

日用量附件的 `cloudflare.daily.account.storageSample` 和 `cloudflare.daily.project.storageSample` 记录字节数、占存储上限的百分比、观测库数及最早和最晚采样时刻。账户汇总最近 24 小时内各观测库的最新样本，项目只取指定库。各库时刻可能不同，可能遗漏新库或包含已删除的库。没有可靠样本时为 `null`，实测零字节有效。`complete` 只表示已取得所列指标，实时总量和剩余额度仍未知。详见[构建观测与免费额度](https://github.com/ZihanType/nixcache-oci/blob/v13.0.4/docs/operations.md#构建观测与免费额度)。

本地 `nixcache report overview --days 14 --html cache.html` 按运行和尝试对照样本。按同平台、同用途、相同输入组和缓存组比较整轮耗时、构建中的传输量和重叠、收尾等待、发布延迟以及账户和项目用量。覆盖率以代理启动时的签名内容为准，同轮跨机复用和重跑复用以真实归档复制、签名和发布来源为准。可读延迟从构建完成通知算到 D1 生产索引生效。构建前未覆盖、收到通知且由本机在本次尝试首次发布的路径，即使复用已有归档也计入延迟，复用归档不增加上传量。缺少构建完成通知的上传延迟标为未知。

存储统计的 Run Summary 顶部显示 GHCR 可核算占用和采集起止时间，下面列出：

| 分类 | 内容 |
| --- | --- |
| A | 当前生产索引引用的 NAR |
| B | 其他可读取 NAR，包括历史、待删除及尚未发布内容 |
| C | 当前归档的受控清单与配置 |
| D | 历史及其他可枚举内容与元数据 |

上传报告与存储报告分别使用简表，大小均以 KB、MB、GB 等自动单位显示，每 1024 进位；不显示饼图、计算公式或对象数量。口径说明置于各报告末尾的小字中，存储报告保留上标引用。精确存储数据保存在 `ghcr-storage-report-attempt-*` artifact 中，包含采集起止时间。

fork 的 `NIXCACHE_UPLOAD_JOURNAL` 在 HTTP 客户端消费请求体时记录大小，包含 NAR、清单和失败重试。HEAD 命中复用为零，不包含 HTTP/TLS 协议开销，因而不等于存储净增量。初始化来源为 `nixcache-upload-prepare-*`，构建来源为 `nixcache-upload-build-*`，GC 来源为 `nixcache-upload-gc-*`。同一次 `GITHUB_RUN_ID` 的各次重跑尝试累加；GitHub 复用的成功任务按原始实际执行去重，不跨独立运行累计。原回执的逻辑大小不作为上传量。缺失计量或未结束请求会显示“不完整”和已知的至少上传量；上传报告告警，不改变初始化、发布或回收的结果。整轮取消时报告任务跳过。

存储统计发生请求失败、限流、元数据损坏或缺失、扫描预算耗尽，以及检测到外部版本变更时，保存能生成的部分报告、明确不完整原因，并将本次独立统计运行标为失败；不自动重做全量扫描，保留既有请求级有限重试。工作流整体互斥消除了这四个入口之间的扫描竞态，但不掩盖其他采集故障。GHCR 未提供接口的孤立 blob、后台保留及临时数据属于不可观测占用，单独说明，不视为零，也不单独导致统计失败。

统计客户端遇到限流、临时网关错误和连接中断时最多额外尝试两次。单次尝试最长 90 秒。权限错误、摘要不符、受控清单校验失败均使报告标为不完整。NAR 始终只发 HEAD。

[运行 49569654495](https://github.com/ZihanType/public-nix-ci/actions/runs/49569654495) 在约 26 分钟内耗尽了工具默认的 30000 次 HTTP 请求预算，历史对象和最终一致性复核未能完成。每日统计将 `request-budget` 设为 60000 次，任务超时同步放宽至 60 分钟。认证、分页、重定向、重试和首尾核对都计入同一上限。一个对象可能消耗多次请求，可通过 JSON 中的 `inventory.requests` 和 `inventory.requestBudget` 核对实际用量和上限。复核读取失败和确认版本变化会分别报告。

排障时下载对应尝试的 `ghcr-storage-report-attempt-*`，先看 `inventory.issues`，再用 `inventory.failures` 定位读取阶段、操作、对象摘要或版本页、是否属于生产数据、可取得的状态码和尝试次数。报告只保留固定的错误分类和经过约束的字段，避免公开临时下载地址、认证信息及响应正文。

生产保留期为 **3 天（72 小时）**。工作流调用 `ZihanType/nixcache-oci/actions/gc@v13.0.4`，显式传入 `retention-days: 3`。以 D1 的首次发布时间或最近续期时间为准。恰满三天仍保留。构建取消后，已发布的产物及其私有依赖仍可复用。保留期内的产物递归保护跨平台私有依赖和引用环。引用保护不改写原时间，下载与验收重试不续期。

GC 每天北京时间 03:17 触发，也可在 `main` 手动运行。构建、GC、备份共用 `nixcache-operations` 工作流级互斥组。工作流的 `NIXCACHE_METADATA_URL` 与构建使用相同的元数据服务地址。Worker 的 `NIXCACHE_GC_WORKFLOW_REF` 绑定 `ZihanType/public-nix-ci/.github/workflows/gc-nix-cache.yml@refs/heads/main`。GC 作业通过 `id-token: write` 获得独立的元数据回收身份，使用 `packages: write` 和 Action 默认的 `github.token` 访问归档。包设置需授予本仓库 Admin 权限。

先在 D1 同时移除过期且无保护的条目和对应账本，登记待回收内容，再由原生工具核对所有平台及待发布归档的引用、受控清单、压缩大小和包版本。孤立受控 NAR 的版本创建时间也必须超过三天。额外标签不延长受控版本的保留期。每轮最多处理 1,000 个版本，确认删除结果后才更新 D1。删除中断或超过批次上限时，下轮从当前引用重新判断。先前已不存在的归档不重复计入删除数量或大小。

GC 公开摘要只显示汇总数量和大小。试运行单列计划数量。完整路径、关联归档及删除结果保存在加密的 `nixcache-gc-report-attempt-*` 附件中。失败和超出批次的记录保留在 D1，下轮继续处理。

GHCR 包版本删除成功也不代表底层空间立即释放，服务端不可观测占用由 GHCR 处理。Actions 附件有各自的期限，独立于生产缓存的保留策略。旧版本曾通过[生产包权限验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47074714996)：本工作流的 `GITHUB_TOKEN` 成功创建并删除只引用空配置的探测版本，没有修改生产索引或 NAR。

GHCR 的容器存储和带宽[目前免费](https://docs.github.com/en/billing/concepts/product-billing/github-packages)，这不等于永久服务承诺。GitHub 文档中的[删除后 30 天可恢复](https://docs.github.com/en/packages/learn-github-packages/deleting-and-restoring-a-package)是恢复窗口，不是缓存保留期。构建依赖与运行时产物采用同一 3 天规则，物理删除逐批完成。

## 独立备份与恢复

每日 GC 结束后由同一工作流的后续作业备份。也可在 `main` 手动运行 [backup-nix-cache](../.github/workflows/backup-nix-cache.yml)。迁移已有数据库前在部署工作流内直接执行同一 `actions/backup`，只有密文附件成功上传后才能继续。三条路径都在 `nixcache-operations` 组内运行，备份作业仅需读取工具与获取 OIDC 身份。Worker 的 `NIXCACHE_BACKUP_WORKFLOW_REFS` 绑定本仓库 `main` 的 `gc-nix-cache.yml`、`backup-nix-cache.yml` 和 `deploy-nix-cache-worker.yml` 完整引用数组。

`nixcache-backup-attempt-<尝试>` 的 `nixcache-backup.enc` 保留 30 天，不含设备授权和归档正文。按[恢复手册](https://github.com/ZihanType/nixcache-oci/blob/v13.0.4/docs/recovery.md)先暂停调度并排空所有任务。在管理员机器执行时间点回退或导入独立备份，所有旧令牌都失效。恢复期间禁止部署或移除 `NIXCACHE_MAINTENANCE`。逐台重签、复核原保留时间和存活闭包、完整验收成功后才能恢复调度。

## 工具发行与职责边界

工作流统一引用 `ZihanType/nixcache-oci/actions/<名称>@v13.0.4`。安装器直接下载匹配平台的 `nixcache`，验证 SHA-256 后加入 PATH。本仓库负责构建私有系统、发布和验收，工具仓库负责通用实现与发版。

受控 NAR 清单按流式归档上限校验大小，默认 16 GiB；读取清单只检查描述符，不下载归档内容。OCI 配置等缓冲元数据仍保持 64 MiB 上限，避免大于 64 MiB 的构建工具归档在上传复用或 GC 扫描时被误拒绝。

## 升级与故障恢复

按 [ADR-0022](./docs/adr/0022-preserve-archives-during-metadata-migration.md)，升级时优先迁移 D1，保留 GHCR 已有归档及受控清单。无法直接迁移时保留原库，暂停 GC，先准备可信备份的转换方案或由受信构建重新登记产物。核实跨平台引用和可用性后再恢复 GC。

### 升级切换

1. 暂停外部派发和旧调度，排空所有正在运行与排队的旧任务。确认工具仓已完成正式发行、本机 Apple Silicon 校验，并核对公共工作流的固定版本。保持仓库变量 `NIXCACHE_ROLLOUT` 未设置，逐步核实后再开放。禁止重跑旧工作流。
2. 按[部署手册](https://github.com/ZihanType/nixcache-oci/blob/v13.0.4/docs/operations.md#部署元数据服务)核对原有 D1 名称和 UUID，只有首次接入才建立空库。已有服务升级时若预检识别为空库，立即停止。仅在 `main` 手动运行 [部署工作流](../.github/workflows/deploy-nix-cache-worker.yml)。首次不勾选 `deploy`，检查发行包、同版 SQL、账号、子域、D1 和维护状态。必须确认服务地址为 `https://nixcache-metadata.zihantype-nixcache.workers.dev`。库内已有表但缺少 Worker、维护中或权限无法确认时停止。
3. 再勾选 `deploy`，已有服务先在同次尝试内密封、上传并核对独立备份。从 v12.0.1 升级时原地应用迁移 0013 至 0020，核实独立修复身份。批量登记出现严重回归时，通过同版工具的 `nixcache reuse-mode single` 逐项登记并回读，不降级 Worker。D1 写权限、无待迁移、预览已关闭、全部绑定匹配、匿名请求返回 401、OIDC 受信备份可读均通过后才能继续。首部署必须读取零条。若部署令牌权限不足，保持停写，在管理员本机使用[同版预检与部署入口](https://github.com/ZihanType/nixcache-oci/blob/v13.0.4/docs/operations.md#本机管理员部署)，再核实线上拒绝匿名读取和受信备份。禁止向普通构建传入管理令牌。
4. 已有缓存包沿用原目标，不重新初始化。核对私有性、拒绝匿名拉取、生产索引、时间账本及归档引用。首次迁入 D1 的整包删除授权已使用。只有明确要求销毁整个缓存包时才可由管理员单独预览、核对范围并确认。禁止在 CI 中整包删除。
5. 保持外部派发暂停。将 `NIXCACHE_ROLLOUT` 设为 `acceptance`，只有新包或已明确销毁后需要原名重建时，才在 `main` 手动运行 [init-nix-cache](../.github/workflows/init-nix-cache.yml)。只允许原包名。确认包为 Private、关联和权限正确且匿名拉取遭拒，再让私有配置仓锁定同版清单提交。若私有推送已触发本轮验收，跟踪该次运行，否则手动触发 `prewarm=false`、`verification=full`。
6. 核实真实 Linux 和 macOS Runner 上全部配置的构建、签名探针和完整运行时闭包验收，确认本机只读设备能通过代理取得已发布内容。任一环节失败时保留已发布内容，修复后重试。全部成功且免费额度足够时才设置 `NIXCACHE_ROLLOUT=enabled` 并恢复外部调度。验收阶段禁止预热、GC 和自动定时操作，手动备份、预检和部署独立可用。

### 验收记录

将本地交付门禁与真实生产验收分开保存。交付记录包含三仓提交、发行清单和版本、SHA-256 校验、本机 Apple Silicon、临时 D1 迁移及回环测试结果。日常测试不创建线上包或颁发设备令牌。仅在[取消付费前的完全冷启动验收](docs/adr/0023-measure-rebuilds-without-clearing-production.md)中允许为本次测量创建临时私有包，仍不发放设备令牌或清空生产缓存。生产记录另外保存部署、备份、初始化和构建的运行链接，以及 Worker 绑定复核、包权限、各平台闭包和本机只读结果。私有标识、路径和明细仅放在受保护的记录中。

每个平台和尝试独立填表。按相同输入、用途及初始缓存状态比较，单独区分构建前命中、同轮跨机复制、重跑复用和未知。缺失样本填“未知”。先核实账户及项目的 UTC 日用量，再根据实测调整批量和并发并以相同条件复测。

| 运行与尝试 | 平台、输入组、缓存组 | 总时长、构建时长 | 构建中上传字节、重叠时间 | 收尾等待、首次可读延迟 | Worker 请求与 CPU、D1 读写及存储、免费额度占比 | 验收结果 |
| --- | --- | --- | --- | --- | --- | --- |
| 待生产验收 | x86_64-linux | 待测 | 待测 | 待测 | 待测 | 待验 |
| 待生产验收 | aarch64-darwin | 待测 | 待测 | 待测 | 待测 | 待验 |

### 首次建包中断与重试

首次建包失败后，先核对报错中的包名。新包在确认私有前只能写入不含私有数据的 `nixcache-initialized` 标记。若发现意外内容，停止切换并排查。保留 `NIXCACHE_REQUIRE_PRIVATE=true`。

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
| `NIXCACHE_ROLLOUT` | 仓库变量 | 未设置时关闭构建，`acceptance` 仅开放验收，`enabled` 启用日常调度 |
| `NIXCACHE_PREWARM_RESUME_AT` | 可选仓库变量 | 仅在 `enabled` 时限制[定时预热](#工作流入口)的最早执行时刻 |
| `CLOUDFLARE_ACCOUNT_ID`、`NIXCACHE_D1_ID` | 仓库变量 | 独立数据库与账号，仅供部署和只读用量统计 |
| `CLOUDFLARE_API_TOKEN` | 部署 Secret | 仅部署作业传入，建议在 `nixcache-metadata` 环境限制到 `main` |
| `NIXCACHE_ANALYTICS_TOKEN` | 单独的只读 Secret | Cloudflare 统计，禁止使用部署令牌替代 |
| `PRIVATE_REPO_ACCESS_TOKEN` | GitHub Secret | 检出私有系统配置仓库 |
| `NIXCACHE_ARTIFACT_KEY` | GitHub Secret | 用于输入标识、回执、报告及诊断的独立密钥，由 `nixcache artifact init-key` 设置 |
| `NIXCACHE_LOCK_KEY` | GitHub Secret | 预热锁文件的 AES-256-GCM 专用密钥，32 个随机字节的小写十六进制编码。轮换前先等待旧运行结束 |
| `NIX_SIGNING_KEY` | GitHub Secret | 为发布内容签名，私钥不进入 Git |
| `NIXCACHE_PUBLIC_KEY` | 工作流配置 | 验证内容及签名身份 |
| `GITHUB_TOKEN` | 单次工作流凭据 | CI 读取或写入私有 GHCR |

归档 HEAD 请求遇到短暂断连、超时或网关错误时最多额外重试两次。若收尾失败，先核实平台回执、实际尝试编号和授权关闭结果。原始输入或回执已失效时，重新运行整轮构建。

若仅验收失败，可在首次冻结后 24 小时内重跑失败任务。重试只用原轮次的加密附件和 D1 中的首次冻结记录，不重新发布或续期，不改变验收级别和截止时间。满 24 小时、缺少附件、无法核实原快照或原归档失效时，请在 main 新建运行。

macOS 系统构建固定使用 `macos-26`，目标为 `aarch64-darwin`。Runner 不可用时等待排队，不切换其他 macOS 版本。

## 本地查看统计

使用已登录 GitHub 的 `gh` 和本地附件密钥，运行 `nixcache report overview --days 30 --html cache.html`。页面可离线查看。用 `uploads`、`reuse` 或 `retention` 单独查询，追加 `--json` 可导出汇总。

按北京时间自然日、平台和常规构建或预热分别累计路径数与 NAR 字节。私有覆盖率使用捕获集合，实际复用率排除构建前已有路径及探针。来源不明单列，缺失数据会告警。收集至少 14 个完整观测日后，按[路径用途回放](docs/adr/0016-measure-reuse-before-changing-retention.md)比较运行时 3 或 7 天、构建依赖 1 或 3 天、探针固定 3 天的四种组合。生产继续统一保留 3 天。

## 构建通知接入

使用支持[构建通知](docs/adr/0021-publish-ready-outputs-during-build.md)的工具发行版时，在恢复本轮输入并安装 Nix 后通过 `private-run.sh` 运行 `node build-systems.mjs register`。该命令只枚举本平台的实例名，统一由 Nix 在一次离线预演中求值派生及其选定输出。任一选定配置求值失败时停止登记。清单 `$RUNNER_TEMP/build-targets.json` 包含选定输出、派生路径、缓存仓库、平台、输入和运行尝试。清单摘要 `build-targets.sha256` 与公开计划需要过滤的私有名称 `build-instances.json` 只保存在 Runner 私有目录。

启动代理时给 `actions/proxy` 传入清单作为 `build-targets`，另传 `$RUNNER_TEMP/input-id` 作为 `input-id-file`。通过 `NIXCACHE_BUILD_TARGETS_SHA256_FILE` 传递摘要文件路径。配套的代理核对清单摘要、登记上下文和本机派生图，设置 `NIXCACHE_BUILD_SESSION`。构建步骤再次核对本机提交、锁文件、登记上下文和清单摘要，然后以清单中明确选定的派生和输出启动一次实际构建。多个配置共享本机依赖，构建失败时继续使用同一份目标图。

启用 `NIXCACHE_OBSERVE` 时，登记阶段在 Runner 临时目录保存 `registration.json`，记录开始、平台求值完成及目标清单写成的时刻。构建步骤直接读取代理会话的 `preparation.json` 取得本轮目标图在构建前已有的本机路径，缺失时标未知。`reuse-evidence.json` 同时保存 Nix 复制事件、实际子进程开始与退出时刻及退出码。等待标准流关闭后再写文件，退出后的解析时间仍计入收尾。观测文件不能授权发布。

核对暖构建耗时时，读取 `nixcache-timing-attempt-*` 中与运行尝试号相符的记录。`roundMs` 取工具从核对回执、统一续期开始至冻结完成的毫秒数，包含中间等待。`verifyMs` 取工具从还原原快照至完成验收的毫秒数。只从当次成功阶段提取尝试号和耗时，缺失或沿用的旧数据标未知。每个平台从 Nix 退出到本机回执生成的 `timing.finishMs` 在加密观测附件中。结合实际验收级别区分完整、轻量和复验，切勿相加并行阶段。

上传量和 Cloudflare 报告完成后，使用已有 Jobs API 结果计算本次尝试的整轮耗时，在 Summary 和 `nixcache-timing-attempt-*` 中显示。每个平台排队取该作业创建到 Runner 开始的差。并行用时从最早一个平台开始到最后一个完成，其后串行阶段包括跨作业调度等待。整轮从第一个实际作业开始至报告采样，排除工作流起跑前的排队。当前报告以采样时刻截止，过往报告以实际作业完成时间截止。排队可能与另一平台执行重叠，不能逐项相加。重跑时按作业名称与原始执行起止时间排除沿用项，缺失时间标未知。计量失败只告警。

## 验证与文档

消费者回归由 `node --test nix-cache/tests/*.test.mjs` 执行，覆盖私有输入、平台和构建配置、工作流约束、发布和验收。依赖 Nix 的用例在安装了 Nix 的 Runner 上运行。通用的回执校验、代理清理与排队、上传计量、统计、回环 GHCR、Worker 与本地 D1 的发布及回收验证随工具发行。生产闭包由每轮构建的独立任务验收。

### 冷构建工作流本地演练

`node --test nix-cache/tests/cold-target.test.mjs` 按 [ADR-0023](docs/adr/0023-measure-rebuilds-without-clearing-production.md) 演练两个冷构建目标。仅使用本地模拟的创建回执和服务回读，不安装线上工作流，不申请真实令牌，也不执行生产 GC。工具仓的 `bash test/test-e2e.sh` 另用真实 Nix、临时 Worker、D1 和回环归档核对每一份正文和受控清单的来源。

1. [目标检查](cold-target.mjs)从固定提交和锁文件校验作业输入，限定独立手动工作流。以场景和运行号命名 Worker、D1 及写入目标。B 使用全新的私有包。A 使用独立临时写入层，仅可按摘要读取模拟生产归档。
2. 先确认同名资源不存在，独占创建并记录身份，再通过独立回读核对账户、数据库 ID、Worker 绑定和归属。首次构建要求索引为空、归档只含初始化标记、包为私有且拒绝匿名读取。两个平台使用相同的外部源和本轮私有索引。额外私有入口、本机私有残留和旧回执都阻止放行。
3. 受信作业单独保存创建记录。重试须复核原记录，单列为重试，不能充当首轮冷样本。清理前重新核对整组资源，仅按核实过的身份删除。创建记录缺失、不完整或归属变化时停止并保留现状。演练结果不计入生产每日完整验收。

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
