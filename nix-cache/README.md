# 私有 Nix 二进制缓存

为私有 `ZihanType/nix-configs` 提供按系统平台并行构建、可信缓存发布和受控读取。所有平台共用一个 GHCR 生产索引。本仓库的工作流和原生工具统一固定到 [nixcache-oci v20.0.1](https://github.com/ZihanType/nixcache-oci/releases/tag/v20.0.1)。[升级切换](#升级切换)保留路径受控清单和归档。

## 长期需求与验收条件

| 编号 | 需求 | 验收条件 |
| --- | --- | --- |
| NC-01 | 构建全部正式配置 | 从私有 flake 的 `ci.builds` 发现所有配置，每个非空系统平台只启动一个构建任务。支持私有仓库触发、定时预热和手动运行 |
| NC-02 | 保持缓存私有 | 上传前确认目标包是 `private`；客户端读取必须认证；秘密不写入本公共仓库 |
| NC-03 | 保留运行时与构建时依赖 | 从系统 derivation 用 `--requisites --include-outputs` 展开已存在的源码、构建工具及其依赖。未命中私有缓存的路径通过官方验签并确认内容一致后免上传 |
| NC-04 | 验证内容可信 | 检查 NAR 散列、真实未压缩大小、引用及专用 Ed25519 签名；下载要求至少一个可信签名 |
| NC-05 | 构建期间上传就绪产物 | 每条捕获路径都有唯一、可核对的处置结果。后台只上传并回读候选。其他读者继续使用已提交版本，取消不发布、不续期 |
| NC-06 | 防止缓存读写交错 | 初始化、构建、修复、重建、GC、统计整体互斥排队，不自动取消。覆盖捕获到发布及验收，同次构建内各平台仍并行 |
| NC-07 | CI 使用临时代理 | Nix 替代、探针和完整闭包下载经 Runner 内回环代理读取 GHCR。发布工具直接核对快照和私有归档。代理只向固定官方缓存回源 |
| NC-08 | 客户端按设备管理访问 | 每台设备使用独立只读 PAT，按本机策略决定私有缓存确认缺失后能否回源 |
| NC-09 | 控制线上读取成本 | 平台代理在求值期间从 GHCR 读取并核实生产索引。就绪前再次比对入口摘要，变化时重载 |
| NC-10 | 支持大文件续传 | 保留 Range、If-Range、HTTP 206 和 Content-Range；流式转发，不整份载入内存；跨域跳转不携带私有凭据 |
| NC-11 | 有限恢复临时错误 | 读取临时错误最多额外重试两次；上传最多执行三次并检查回执；权限及确定性错误停止，已开始的流不整段重放 |
| NC-12 | 线上验收保持小规模 | 每平台只使用无依赖、压缩前后均不超过 64KiB 的探针；两级验收均从空缓存实际下载并验签 |
| NC-13 | 保留长期回归 | 覆盖认证、全局索引读取、构建依赖捕获、签名与大小、统计去重、范围读取、会话清理、临时错误恢复、上传完整性和访问边界 |
| NC-14 | 复用工具构建结果 | 直接使用 fork 的预编译工具；Nix store 不使用 Actions Cache |
| NC-15 | 分开报告上传量和存储占用 | 初始化、构建及 GC 各自汇总本次实际上传量，每日统计独立报告 GHCR 可核算占用和采集时间；采集不完整保存部分报告并失败，未知项单独注明，大小按 1024 进位 |
| NC-16 | 按 3 天成功发布时间保留 | 重复发布刷新私有闭包和构建依赖；下载不续期，没有永久根；上传时间账本按路径记录发布时间和最近续期 |
| NC-17 | 安全回收 NAR | 所有平台均无保留引用后才删除受控包版本，额外标签阻止删除；先移除索引，失败和批次余量下次继续；报告完整路径及归档大小，不承诺立即释放物理空间 |
| NC-18 | 复用归档元数据 | 原生工具在本地复用已校验的不可变 OCI 清单副本；可变入口及删除确认保持实时，副本缺失或损坏时回源，不缓存 NAR 或凭据 |
| NC-19 | 定位非构建耗时 | 发布和 GC 日志显示各阶段耗时、缓存命中、传输调用及重试/显式等待；保持默认 JSON 输出和存储占用 Summary 精简 |
| NC-20 | 独立执行每日维护 | GC 北京时间每天 03:17、存储统计每天 04:17 自动触发，分别支持手动运行；GC 默认最多删除 1000 个版本，两者不依赖构建成功或彼此完成 |
| NC-21 | 每个缓存包只需初始化一次 | 新包通过手动工作流初始化。重复运行保留现有索引与账本。日常构建直接调度各平台，编译前读不到索引就停止并提示排查 |
| NC-22 | 元数据升级保留可复用归档 | 一台 Linux Runner 按路径清单重建索引及账本，核对归档引用并下载探针验签 |

日常平台可使用工作流中已配置的第三方缓存补充依赖，私有产物和索引只保存在 GHCR。

## 首次使用

只有新建目标时，才需要在 GitHub Actions 选择 [init-nix-cache](../.github/workflows/init-nix-cache.yml)，在 `main` 上手动运行一次。所有系统平台共用这次初始化，新增平台、常规预热和 GC 清空条目都不需要重跑。

初始化调用 `actions/init`，使用当前工作流的 `GITHUB_TOKEN` 写入固定空标记，核对包归属、私有性和匿名拉取拒绝。只有确认包内仅含该标记，才创建空索引与账本。全过程无需检出私有配置或使用签名私钥。已有合法缓存只校验、不重写，初始化失败时按[首次建包中断与重试](#首次建包中断与重试)排查。已有路径清单的缓存丢失索引时使用[索引重建](#纯-ghcr-索引重建)，保留归档。

## 在 Actions 日志判断更新规模

打开 [build-nix-cache](https://github.com/ZihanType/public-nix-ci/actions/workflows/build-nix-cache.yml) 的运行页面。直接展开任务步骤，运行中就能查看。

- 在「检查缓存边界并发现构建平台」展开「预热时更新锁文件并列出输入变化」。仅预热运行此步骤。搜索 `[预热]` 查看新增、更新和移除输入的数量。原生工具按可达输入路径比较锁定来源，忽略节点重编号和 follows 引用。比较失败会告警并在 `diagnostic-plan-attempt-<尝试号>` 内保留加密原因，仍继续核实构建输入。要在本机单独更新，可在私有配置仓库执行 `nix flake update --flake "path:." nixpkgs`，将最后一个参数换成要更新的输入名。命令会取执行时的最新版本。
- 打开各平台 Build 任务中的构建步骤，查看正式构建的计划总数和预计下载体积。计划不含之后单独生成的探针，实际重试或回退可能改变工作量。

计划来自同一次 `nix build` 的日志。登记完成后按原有派生和输出选择器构建，跳过账户名求值。仅公开汇总数据，完整 Store 路径、账户、实例、修订及包名不展示。

## 排查成功构建的耗时

每个系统平台的 `nix build` 成功后，[平台构建日志](docs/adr/0025-keep-successful-build-logs-private.md)按实际执行的尝试单独加密，保留 **7 天**。即使后续捕获、统一发布、验收或另一平台失败，仍会尝试上传。只重跑 macOS 时，Linux 日志仍在原尝试的附件中。构建本身失败时查看原有的 `diagnostic-<系统平台>-attempt-<尝试编号>`。

在本机用 fish 下载并查看构建活动耗时最长的十项。将运行编号、平台和尝试编号换成实际值，`$artifact_file` 指向本机附件密钥文件。解密方式见[私有输入和附件](#私有输入和附件)，请勿将明文贴入公开日志。

```fish
set run 123456789
set system x86_64-linux
set attempt 1
set logs (mktemp -d)
gh run download $run -R ZihanType/public-nix-ci -D "$logs" \
    -n "nixcache-build-log-$system-attempt-$attempt"
nixcache artifact decrypt --artifact-key-file "$artifact_file" "$logs/timing.json.gz.enc" --output "$logs/timing.json.gz"
gzip -dc "$logs/timing.json.gz" | jq '{complete, longest: ([.activities[] | select(.kind == "build" and .durationMs != null)] | sort_by(-.durationMs) | .[:10])}'
```

- `timing.json.gz.enc` 中的 `activities` 按观察顺序记录构建（`build`）和从缓存复制到本机的活动（`download`）。按活动 ID 区分同名派生，超出安全整数范围的 ID 用字符串保存。`startedAtMs`、`finishedAtMs` 和阶段 `phases[].atMs` 是 Unix 毫秒时间，`durationMs` 用单调时钟计算，可能包含构建后钩子。并行区间会重叠。
- `complete` 表示计时记录是否完整。全部命中时可以没有构建活动。缺少起止事件时耗时为 `null`，只有结束事件时类型为 `unknown`。活动结束本身不能证明该项成功。
- `events.log.gz.enc` 保留 Nix 原始事件、编译输出和警告。需要查明细时用相同方式解密为 `events.log.gz`，再用 `gzip -dc` 读取。两份文件独立处理，单份压缩后超过 128 MiB 时跳过该文件并告警。日志缺失或不完整时，构建和发布仍按原规则判定。

## 私有输入和附件

每次派发都使用随机生成的关联码。公开标题为 `build-nix-cache request=<关联码>`，手动和定时运行使用公开运行编号。私有提交只用于内部检出和校验。构建任务使用 `download-inputs`、发布任务使用 `publication-inputs` 从同一份认证密文恢复输入标识，不在任务输出、命令日志或公开摘要中显示私有提交、锁文件摘要、实例名、Store 路径和对象摘要。

私有仓库的普通推送触发 `repository_dispatch`，除派发类型外仅携带完整提交和随机关联码。手动与定时构建默认使用私有仓库 `main`。本项目不限制来源分支。其他使用者可将 `NIXCACHE_SOURCE_REFS` 设为 `["refs/heads/main"]`，首次检出时要求派发提交是远端允许分支的当前提交，手动与定时构建则要求列表允许主分支。核对失败即停止。各平台和失败重跑仍使用已冻结的输入，避免分支移动导致混用。公共工作流本身始终要求受信仓库和主分支。

构建、发布、验收、回收或报告阶段发生重试或改用备用方式时，具备附件密钥的步骤会保留七天的加密诊断。无故障的成功运行不会生成这类附件。附带诊断上传失败只告警。构建失败的必需诊断无法交付时，排除该平台并保留整轮失败，其他有效回执仍可发布。原始平台构建日志、构建失败的必需诊断和修复依据分别处理。只有验收失败且明确发现缺失或冲突时，才另存两天的原快照及验收证据供复核。

代理捕获阶段加密成功后，只有上传确认才会推进已交付位置。停止代理时会补交尚未确认的记录。代理在构建开始前退出时，按失败平台、代理操作和尝试号下载 `nixcache-proxy-diagnostic-<平台>-<preload 或 ready>-attempt-<尝试号>`，解密其中的 `proxy-diagnostic.enc`。代理 Action 会在该步失败后收集可用的错误链和进程输出。没有启动构建时可能没有构建诊断，上传计量缺失也不能说明代理退出原因。

独立修复、候选查询和领取分别通过 `--sealed-diagnostic-output` 交付加密诊断，各自保留七天。`--diagnostics` 始终读取原始验收证据。调度作业不持有密钥。操作前按原构建提交核对验收工具版本，不同版本的材料需要重新构建。

工作流使用 `NIXCACHE_ARTIFACT_KEY` 加密附件。本地通过 `--artifact-key-file` 指定保存同一把密钥的文件。构建输入、平台回执、发布计划、未提交凭据和发布记录都加密保留 2 天，GC 明细和敏感故障诊断加密保留 7 天，上传量汇总、加密盘点与加密观测记录保留 30 天。下载并解压后，用 `nixcache artifact decrypt --artifact-key-file "$artifact_file" file.enc --output result.json` 恢复。计量只含请求计数和字节。历史运行按原保存期限到期。

### 在 SSH 或本机对话中分析多份日志

按附件名称分别下载，保持平台和尝试编号对应的目录。示例使用 fish，`$artifact_file` 指向本机附件密钥文件。解密不需要控制终端或桌面授权。

```fish
set run 123456789
set work (path resolve (mktemp -d))
gh run download $run -R ZihanType/public-nix-ci -p 'nixcache-build-log-*' -D "$work/logs"
nixcache artifact decrypt --input-dir "$work/logs" --output-dir "$work/clear" --artifact-key-file "$artifact_file"
```

历史报告也通过文件读取附件密钥，只在选中加密内容后读取。

批量解密保留相对目录，只去掉最后的 `.enc`，解密后的 `events.log.gz` 和 `timing.json.gz` 仍需用 `gzip -dc` 读取。不要混入由独立锁文件密钥保护的 `flake.lock.enc`。输出目录与输入目录必须分开，已有文件不会被覆盖。部分失败时保留成功文件，返回非零，单独重试失败项。只向分析工具提供文件路径，不在对话中粘贴密钥，分析结束后清理明文。

## 日常流程

1. [构建工作流](../.github/workflows/build-nix-cache.yml) 先运行回归检查，固定私有仓库提交。定时和手动 `prewarm=true` 仅在这里临时更新一次 `flake.lock`，按输入生成尝试独立加密传递，保留 2 天，不覆盖其他尝试。
2. [平台调度](./build-systems.mjs) 从 `ci.builds.<system>.<manager>.<outputName>` 发现平台。管理器区分同名输出，系统决定 Runner。空配置、缺少接口或未映射的平台会导致调度失败。见 [ADR-0007](./docs/adr/0007-derive-builds-by-system.md)。发现完成后直接启动各平台任务。
3. 每个平台检出固定提交并验证锁文件摘要。`actions/proxy` 的 `preload` 先启动代理，确认私有包和匿名访问拒绝，同时由 `register` 求值并原子交付全部目标及摘要。`ready` 等待代理核对登记图和索引新鲜度后，再把回环地址与钩子交给 Nix。同一平台的全部配置按登记的派生和输出共用一次 `nix build --keep-going` 和本机 Store。构建任务只需包写入权限，无需 OIDC。签名私钥和包令牌只交给代理。
4. [构建后钩子](docs/adr/0024-publish-once-with-path-manifests.md)只通知本机代理。代理核对派生和实际输出后分队列核实归档与清单。官方证明须通过固定公钥验签并匹配完整原始内容，才能免传。构建结束调用一次 `capture` 排空通知，按目标补漏并生成加密回执，然后调用 `stop`。构建失败但回执完整时，可发布已核实的部分成果，同时保留失败结论。
5. 其他客户端在汇总提交前仍读取上一版。提交前取消不发布、不续期。没有回执的平台不能仅凭已上传的归档参加本轮发布。
6. 用 `nixcache ci outcome` 核对本平台的构建、捕获和诊断交付，部分回执交付后仍保留失败。用 `nixcache ci select` 核对实际平台作业和来源尝试后，单个发布任务调用 `actions/finish`。它在提交前保存加密计划，一次替换生产索引与账本的共同入口，回读核实后交付包含冻结验收快照的加密发布记录。没有有效回执、同路径原始内容或引用冲突时都不发布、不续期。构建流程不执行 GC 或全量存储扫描。
7. 统一发布后，`report-uploads` 与 `verify-publication` 并行执行。报告按同一份发布记录和原尝试的加密观测样本核对复用率，并汇总各次尝试的实际发送量、重复字节和索引开销。构建或发布失败时仍可生成报告。
8. 独立只读任务按原始快照和冻结级别核对私有归档、内容和签名。仅冻结时已核实官方签名的外部路径可以回源，不能改换私有路径的来源。

### 构建失败后能复用什么

工作流按平台收集已核实路径。由 `nixcache build` 区分 Nix 原始退出和报告交付故障。Nix 失败时，只有失败报告已生成、必需诊断已加密且上传成功，本平台才能提交部分回执。缺少任一项就排除本平台，其他已核实的平台照常发布，整轮仍报告失败。中断、取消或上传失败时，此前已提交的产物仍可读。未经核实或缺少运行依赖的候选无权进入生产索引。

摘要分别记录构建、发布和验收。上传失败或缺回执的平台不参加验收，其他有效回执仍照常验收。既有产物可继续使用，工作流和本地监听仍报告失败。重跑构建至少有一份本轮有效回执时，才可沿用输入相同、未重跑平台的有效回执并冻结新快照。缺少本轮有效回执时保留原快照，不发布或续期。只重跑验收时读取原轮次的加密附件，不需要重新下载最初的输入和各平台回执。

回执必须同时具备运行编号、尝试编号、作业和 Runner 身份。复用时保留签发回执时的原身份。若缺少任一项，重新执行完整工作流。

只重跑发布时先读取同一轮次的发布记录。记录缺失且已有计划时，只能按原生产清单摘要核对原始字节，确认成功才补齐记录。两件均缺失时须逐次证明此前发布任务未进入提交。无法确认时终止，不依靠当前标签或日志推断。独立复验从首次冻结起算 24 小时。重跑平台只能提供新回执，沿用其他平台的回执时，签发须未满 48 小时，并须重新核实每份清单和去重后的正文大小。

### 缺失归档复核

构建失败结束后，`repair-nix-cache.yml` 进入同一互斥队列。自动修复只接受本仓主分支受信构建的 `workflow_run` 事件。从原运行的验收尝试选择唯一匹配的加密附件，核对归属、提交及有效期。没有专用附件时跳过。工作流不检出来源代码，只用固定发行版的 `nixcache snapshot repair` 核对原快照、当前签名条目以及 GHCR 正文和清单。初次失败记录仍保留。

验收诊断使用同一份密文。失败诊断保留 7 天。只有明确记录归档缺失或冲突时，才把该密文与原始加密快照一同交付独立复核，保留 2 天。

确证单条路径的清单丢失或损坏时只隔离该路径和依赖方。正文缺失或损坏会隔离共用它的所有路径，隔离沿私有和官方引用反向传播。权限、限流和超时不作为缺失证明。

修复作业以 `packages: write` 维护生产账本和补建清单。工具下载并验签核实原归档、清单及引用，只能补建与原摘要一致的清单，回读核对后才能解除隔离。正文缺失时等待后续受信构建补传。恢复结束后可在主分支手动触发 `repair-recovered` 复核隔离中的归档和清单。手动作业不接收原运行材料，不触发复验。

### 修复后自动复验

每次受信构建成功或失败后，只读作业使用默认分支的策略代码，从原运行和附件中选择候选。修复与领取分别进入同一互斥队列，写作业直接用固定版本的工具复核原验收尝试、加密诊断、快照原件和已恢复的归档身份。只有领取成功时才将一次调度记入 GHCR 账本，不改变原冻结时间和路径保留期限。材料丢失、首次冻结后达到复验期限（最多 24 小时，且不超过所用回执的有效期）或压缩身份变化时须重新构建。

同一快照只能领取一次。`nixcache ci origin` 与 `nixcache ci recheck` 核对受信运行、实际作业、原附件和原提交固定的工具版本。`snapshot claim-retries` 核对原始附件并领取，`rerun-jobs` 在派发前再次核对作业编号与原尝试。查询失败会报告未发出，提交请求后失去响应会报告结果未知，两者都保留失败状态。同批其他已独立核实的作业仍可继续，只传递当前尝试已通过核对的计划。调度作业仅用 `actions: write` 和源码读取权限，再次检查原运行、尝试、失败作业和窗口，单独重跑「按原始快照验收缓存」。调度中断、响应不明或复验再次失败都不会自动重发。查看原运行各次尝试的日志和摘要即可分别核对首次故障和只读复验结论。原构建和发布故障仍有效。下游汇总按尝试保留，复验不会启动构建调度恢复，也不会重新登记、发布或续期。

### 选择缓存验收级别

手动构建时，`prewarm` 只决定是否临时更新依赖。`verification` 默认选 `auto`，也可指定 `full` 强制完整验收。日常私有派发使用自动模式。上线验收阶段强制完整验收。工作流在首次冻结前用 `nixcache ci history` 查询近 72 小时的完整验收事实，由 `verification.mjs` 按北京时间选择级别。详见[GitHub Actions 记录](./docs/adr/0018-tier-cache-verification.md)，只读重跑沿用原快照和原级别。

- **增量验收**适用于常规构建和当天已通过定时完整验收的后续预热。核对捕获集合的签名、引用和隔离状态，只逐路径回读本轮变化及独立探针的清单，按摘要核查压缩正文存在性与大小。各平台探针从空缓存下载并验签，进入任一参与平台运行时闭包的变化归档按摘要去重下载并流式校验。变化包括复用已有正文的新路径、直接修复、重压缩及清单变化。纯续期或间接解除隔离不计入。同一归档对应不同路径时分别验签。
- **完整验收**检查本轮捕获的全部私有路径清单与正文的存在性和大小，再从空缓存恢复所有成功系统根产物的运行时闭包。首次启用、初始化或重建后持续执行完整验收直至通过。历史查询异常时也执行完整验收。两级均不批量下载纯构建依赖。工作流以作业键 `verify-publication` 定位验收，只认可作业成功且同次尝试存在有效的 `nixcache-verified-full-attempt-<尝试号>` 附件的记录。切换前记录和部分发布均不能抵扣首次或每日完整验收。
- 原运行只读复验和首次验收都按实际成功完成的北京时间计算。每天第一轮定时预热执行完整验收，失败后由下一轮定时预热对自己的快照补验。手动执行和私有派发可以满足首次要求，不抵扣每日定时验收。隔离测试不计入生产记录。全天无成功记录时不额外派发构建。
- 任务摘要列出选择原因、分阶段耗时、归档数量、实际下载量及磁盘清理情况。验收失败会使运行失败，保留已生效的发布。从首次冻结起 24 小时内可重跑失败的验收任务。

GC 和存储统计分别由独立工作流每日触发，也可手动运行。初始化、构建、重建、修复写入、GC 和存储统计共用 `nixcache-operations` 互斥组，维护不会附带到每次构建中。

GHCR 命名空间固定为 `zihantype/public-nix-ci-private`，工具在其下管理 `nix-cache` 包。构建和统一发布任务使用 `packages: write`，验收任务只需 `packages: read`。三个任务均无需 OIDC。签名私钥仅交给受信构建代理，构建钩子和发布任务不接触私钥。跨任务收集回执或计量需要 `actions: read`。无法确认包私有时停止上传。

## 工作流入口

下表列出缓存工作流。构建流程负责签名探针和完整闭包验收。

| 入口 | 用途 | 触发方式 |
| --- | --- | --- |
| [init-nix-cache.yml](../.github/workflows/init-nix-cache.yml) | 首次建包，核实私有性后建立空索引和账本，单独报告上传量 | 仅手动 |
| [repair-nix-cache.yml](../.github/workflows/repair-nix-cache.yml) | 复核加密缺失诊断、隔离失效条目并调度原快照只读复验 | 主分支构建结束后领取复验，仅失败时复核新诊断。另可手动复核故障 |
| [build-nix-cache.yml](../.github/workflows/build-nix-cache.yml) | 按平台构建、签名上传、索引发布、实际上传量及独立分级验收 | 私有仓库 dispatch、每四小时定时预热、手动 |
| [rebuild-nix-cache.yml](../.github/workflows/rebuild-nix-cache.yml) | 在一台 Linux Runner 从 GHCR 路径清单重建索引与账本，实际下载探针并验签 | 仅主分支手动 |
| [recover-nix-cache.yml](../.github/workflows/recover-nix-cache.yml) | 核实未获托管 Runner 的原因，限次重跑原运行的失败任务 | 由构建工作流派发 |
| [gc-nix-cache.yml](../.github/workflows/gc-nix-cache.yml) | 按 3 天保留策略回收，记录路径明细及自身元数据上传量 | 北京时间每日 03:17（UTC 前一天 19:17）、手动 |
| [report-nix-cache.yml](../.github/workflows/report-nix-cache.yml) | 只读统计 GHCR 可核算占用，完整明细加密 | 北京时间每日 04:17（UTC 前一天 20:17）、手动 |

其他软件更新工作流与 Nix 缓存流程独立维护。

每四小时的第 37 分钟自动预热。定时或手动预热只更新本轮临时锁，公开日志只展示更改规模。定时预热独立判断当天是否需要完整验收。

定时仅表示触发时间，实际开始取决于调度与互斥队列。初始化、构建、重建、GC 和统计工作流顶层使用同一个固定组名、`queue: max` 和 `cancel-in-progress: false`，不按分支或工作流名拆组。修复工作流只在写入作业使用同一组，在组内领取复验，释放后才调度，避免持锁等待原运行。同次构建内的各平台仍并行。队列最多容纳 100 个等待运行，满后新运行被取消。排队机制见 [GitHub 并发文档](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency)。

## 读取路径与访问边界

| 调用方 | 路径 |
| --- | --- |
| CI 构建中的 Nix 替代、验收探针 | 回环代理 → 私有 GHCR |
| 快照摘要、首次冻结时间与重试窗口 | 验收工具 → 认证加密的发布记录及 GHCR 原生产清单摘要 |
| 归档存在性与大小核对、增量验收新增归档 | 验收工具 → 私有 GHCR |
| 登记图内仅有第三方签名的已授权路径，以及收尾时实际引用且缺证的同派生其他输出和图外运行依赖 | Runner 只向 `cache.nixos.org` 发送路径哈希，匿名读取签名元数据 |
| 完整闭包验收 | 回环代理 → GHCR，官方依赖回源 `cache.nixos.org` |
| 用户客户端 | 个人代理 → 私有 GHCR 或官方缓存，凭据保存在本机 |

`proxy` Action 启动单个 Rust 代理，等待就绪并在构建结束后清理。代理只监听 `127.0.0.1:37515`，同一进程处理元数据、完整 NAR 和范围读取。构建和验收均保留既有 Nix 配置，把连接等待预算设为 120 秒，避免递归查询时元数据排队耗尽默认等待时间。并发上限和空闲超时保持原配置。`verify` Action 启动独立的临时回环服务，只提供快照指定的元数据和归档。从空文件缓存验证探针和完整闭包，增量验收的新增归档由工具直接读取 GHCR。

增量验收跳过磁盘清理。完整验收只在预计空间不足时清理一次性托管 Runner 的预装工具。验证文件缓存使用 zstd，各平台顺序验收并及时释放数据。个人设备的首次切换验证另行从空缓存下载双平台探针。

个人设备的独立只读凭据、回环认证和分段下载见[本地代理说明](https://github.com/ZihanType/nixcache-oci/blob/v20.0.1/docs/operations.md#个人设备)。构建任务使用工作流凭据，默认关闭分段。客户端的分段、重试和本地进度不会传入 CI 报告。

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

上传代理只向 `https://cache.nixos.org/<路径哈希>.narinfo` 匿名查询[官方签名](https://github.com/ZihanType/nixcache-oci/blob/v20.0.1/docs/operations.md#官方缓存查询)。每次请求最多 5 秒，没有关闭该查询的开关。

- 构建前已获授权的图内路径未命中私有缓存且仅有第三方签名时，可以查询官方缓存。超时、查询失败或签名无效时，代理可按已核实的归属私有上传。
- 构建前，代理将已选派生声明的其余输出记为候选，仅限登记时已知完整路径的输出，不主动构建。收尾时须核实同一派生中已实现的选定输出直接或间接引用了该候选，且候选已在本机实现、完整路径与登记值精确匹配。
- 对符合上述条件的候选和图外运行依赖，受信 CI 只在收尾核实登记目标并沿本机实际引用遍历后补查。当前私有条目可复用，账本中的官方证明或本机有效官方签名可免传。私有条目隔离或内容冲突时直接拒发平台回执。构建通知不能触发这类查询。
- 仍缺证时，即使依赖没有签名，也先按哈希补查。若本机有同名官方签名却无法通过验签，同派生候选直接拒发回执，不再查询，图外依赖仍可补查。若补查超时、响应无效或返回的官方签名未通过验签，两类路径均拒发平台回执。
- 只有官方明确返回 HTTP 404，代理才可为核实过的同派生候选签名并补传到私有缓存。其他图外依赖一律禁止私有签名或上传，收到 404 时拒发整个平台的回执。

已验签的同哈希路径全名、NAR 散列、未压缩大小或引用集合与本机冲突时，同样拒发平台回执。独立产物继续补漏，整轮仍失败。逐项失败路径和原因只在[加密诊断](https://github.com/ZihanType/nixcache-oci/blob/v20.0.1/docs/operations.md#加密附件)中交付。

除输入变化和构建计划外，捕获阶段仅显示筛选后的计数、请求与耗时。免上传的路径仍在捕获集合内，官方签名保存在回执中供发布时离线复核。已有私有副本继续复用和续期。

构建结果为空、缺少输出或路径无效时，捕获失败。成功报告还要求每条结果都有可用的 `drvPath`。工具不会扫描构建前后的 store 差集。

Runner 启用 `keep-derivations` 和 `keep-outputs`，在本次上传前保留构建图与已存在的输出。构建模式下，工具根据 `drvPath` 调用 `nix-store --query --requisites --include-outputs`，找到源码、已实现的构建工具及其运行依赖。derivation 仅用于遍历，不上传或用作保留根。不会额外实现尚不存在的输出。该语义见 [Nix 查询文档](https://nix.dev/manual/nix/2.34/command-ref/nix-store/query)。

`input-id-file` 指向 Runner 本地的输入标识文件，内容由私有配置提交 SHA 和本轮 `flake.lock` 的 SHA-256 组成。预热可能在同一提交上更新锁文件。`capture` 将标识写入回执，`finish` 逐平台核对并固定参与平台及各自的回执来源，避免只重跑某个平台时混用不同输入的构建结果。

回执包含本次模式、根产物、运行时闭包、所选范围内的路径元数据和独立探针。每个路径在 `outcomes` 中恰好对应 `uploaded`、`reused`、`official` 之一。已有私有路径通过生产索引核对内容和签名后复用，新增及复用的私有路径随成功发布续期。带官方缓存签名且未进入私有缓存的依赖可由官方缓存提供。发布时从根重新遍历引用，完整验收实际恢复成功根产物的运行时闭包。

初始化、构建和 GC 各有独立的 `report-uploads`，通过 `actions: read` 下载本次运行的计量 artifact，调用 `report` Action 的 `metrics` 模式。初始化使用 `prepare-job`，构建用 `build-prefix` 和 `publish-job`，GC 用 `gc-job`。工具按任务名和运行尝试检查计量文件是否齐全，步骤标题可以自由更改。报告任务不需要包读取权限，也不连接 GHCR。各工作流分别保留来源明细和 `nixcache-upload-report-attempt-*` JSON artifact。

每日 `report-nix-cache.yml` 只申请 `contents: read` 和 `packages: read`，调用 `report` Action 的 `inventory` 模式。使用构建时同一个目标和可信公钥，扫描前后复核 GHCR 入口及版本，归档仅用 HEAD 核实保存大小，按压缩后内容摘要去重。盘点失败仍保存能生成的加密明细。

本地 `nixcache report overview --repo ZihanType/public-nix-ci --github-token-file /path/to/token --artifact-key-file "$artifact_file" --days 14 --html cache.html` 按运行和尝试对照可用样本。按同平台、用途、输入和缓存状态比较整轮耗时、传输量、重叠、收尾等待及发布延迟。复用已有正文不计入上传量，失败重试和重复传输计入。

存储统计的 Run Summary 顶部显示 GHCR 可核算占用和采集起止时间，下面列出：

| 分类 | 内容 |
| --- | --- |
| A | 当前生产索引引用的 NAR |
| B | 其他可读取 NAR，包括历史、待删除及尚未发布内容 |
| C | 当前归档的受控清单与配置 |
| D | 历史及其他可枚举内容与元数据 |

上传报告与存储报告分别使用简表，大小均以 KB、MB、GB 等自动单位显示，每 1024 进位；不显示饼图、计算公式或对象数量。口径说明置于各报告末尾的小字中，存储报告保留上标引用。精确存储数据保存在 `ghcr-storage-report-attempt-*` artifact 中，包含采集起止时间。

工具在 HTTP 客户端消费请求体时向 `--upload-journal` 指定的文件记录大小，包含 NAR、清单和失败重试。HEAD 命中复用为零，不包含 HTTP/TLS 协议开销，因而不等于存储净增量。初始化来源为 `nixcache-upload-prepare-*`，构建和发布的加密计量来源为 `nixcache-upload-build-*` 和 `nixcache-upload-publish-*`，GC 来源为 `nixcache-upload-gc-*`。同一次 `GITHUB_RUN_ID` 的各次重跑尝试累加；GitHub 复用的成功任务按原始实际执行去重，不跨独立运行累计。原回执的逻辑大小不作为上传量。缺失计量或未结束请求会显示“不完整”和已知的至少上传量；上传报告告警，不改变初始化、发布或回收的结果。整轮取消时报告任务跳过。

存储统计发生请求失败、限流、元数据损坏或缺失、扫描预算耗尽，以及检测到外部版本变更时，保存能生成的部分报告、明确不完整原因，并将本次独立统计运行标为失败；不自动重做全量扫描，保留既有请求级有限重试。工作流整体互斥消除了各工作流之间的扫描竞态，但不掩盖其他采集故障。GHCR 未提供接口的孤立 blob、后台保留及临时数据属于不可观测占用，单独说明，不视为零，也不单独导致统计失败。

统计客户端遇到限流、临时网关错误和连接中断时最多额外尝试两次。单次尝试最长 90 秒。权限错误、摘要不符、受控清单校验失败均使报告标为不完整。NAR 始终只发 HEAD。

[运行 49569654495](https://github.com/ZihanType/public-nix-ci/actions/runs/49569654495) 在约 26 分钟内耗尽了工具默认的 30000 次 HTTP 请求预算，历史对象和最终一致性复核未能完成。每日统计将 `request-budget` 设为 60000 次，任务超时同步放宽至 60 分钟。认证、分页、重定向、重试和首尾核对都计入同一上限。一个对象可能消耗多次请求，可通过 JSON 中的 `inventory.requests` 和 `inventory.requestBudget` 核对实际用量和上限。复核读取失败和确认版本变化会分别报告。

排障时下载对应尝试的 `ghcr-storage-report-attempt-*`，先看 `inventory.issues`，再用 `inventory.failures` 定位读取阶段、操作、对象摘要或版本页、是否属于生产数据、可取得的状态码和尝试次数。报告只保留固定的错误分类和经过约束的字段，避免公开临时下载地址、认证信息及响应正文。

[GC 工作流](../.github/workflows/gc-nix-cache.yml)分别配置产物保留期 `retention-days` 和历史元数据快照保留期 `snapshot-retention-days`，当前各为 **3 天（72 小时）**。工作流显式选择 `mode: apply` 并设置 `max-deletions: 1000`。改为 `mode: dry-run` 预览时仍须同时指定两个保留期和删除上限。

产物以上传时间账本中的首次发布时间或最近续期时间为准。恰满三天仍保留。构建取消后，已发布的产物及其私有依赖仍可复用。保留期内的产物递归保护跨平台私有依赖和引用环。引用保护不改写原时间，下载与验收重试不续期。

GC 每天北京时间 03:17 触发，也可在 `main` 手动运行。作业只需包的 Admin 授权、`packages: write` 和可信公钥。与初始化、构建、恢复和修复共用 `nixcache-operations`，防止回收在途上传。

超过产物保留期未续期且不再被有效产物引用的路径先退出索引，在同一份生产清单内登记待回收项。跨平台和途经官方的依赖同样受保护。所有使用方都退出后，按路径清单逐一验签并核对版本 ID，保留额外标签、旧格式和归属不明的内容。未发布版本从服务端创建时起至少保留一个产物保留期。历史元数据快照必须确证曾生效并被替换、无标签且自 GHCR 创建起超过快照保留期。每次最多处理 1,000 个版本，历史快照预留 100 个，双方均可使用另一类的剩余额度。任一分页、权限、生产入口或删除结果无法确认时停止，下一轮从现状重查。

GC 公开摘要只显示汇总数量和大小。试运行单列计划数量。完整路径、关联归档及删除结果保存在加密的 `nixcache-gc-report-attempt-*` 附件中。失败和超出批次的记录保留在上传时间账本，下轮继续处理。

GHCR 包版本删除成功也不代表底层空间立即释放，服务端不可观测占用由 GHCR 处理。Actions 附件有各自的期限，独立于生产缓存的保留策略。旧版本曾通过[生产包权限验收](https://github.com/ZihanType/public-nix-ci/actions/runs/47074714996)：本工作流的 `GITHUB_TOKEN` 成功创建并删除只引用空配置的探测版本，没有修改生产索引或 NAR。

GHCR 的容器存储和带宽[目前免费](https://docs.github.com/en/billing/concepts/product-billing/github-packages)，这不等于永久服务承诺。GitHub 文档中的[删除后 30 天可恢复](https://docs.github.com/en/packages/learn-github-packages/deleting-and-restoring-a-package)是恢复窗口，不是缓存保留期。构建依赖与运行时产物采用同一 3 天规则，物理删除逐批完成。

## 工具发行与职责边界

工作流统一引用同一发行版的 Action。安装器直接下载匹配平台的 `nixcache`，验证 SHA-256 后加入 PATH。本仓库负责构建私有系统、发布和验收，工具仓库负责通用实现与发版。

受控 NAR 清单按流式归档上限校验大小，默认 16 GiB；读取清单只检查描述符，不下载归档内容。OCI 配置等缓冲元数据仍保持 64 MiB 上限，避免大于 64 MiB 的构建工具归档在上传复用或 GC 扫描时被误拒绝。

## 升级与故障恢复

### 纯 GHCR 索引重建

在 `main` 手动运行 [rebuild-nix-cache](../.github/workflows/rebuild-nix-cache.yml)。计划内格式升级和意外丢失索引使用同一入口。保留初始化标记、受控路径清单和压缩归档，无需先删除旧索引。加载私有配置、构建系统及访问签名私钥均不在恢复范围内。

工作流等待 `nixcache-operations` 队列中的在途写入退出。工具在 GHCR 写入独立的暂停标记，逐版本核验私有清单及引用，从恢复提交起按产物保留期统一续期。只有回读新索引和探针验签通过才恢复调度。公开结果列出无效版本、冲突、缺失引用、隔离路径和探针核验等计数。正文仅按摘要核对存在性和大小，普通归档的等长损坏须在实际下载时发现。

重建未放行前中断会保留暂停标记。开放调度后工作流仍可能因最后的回读失败而中断，发布前用 `nixcache check-scheduling --rebuilt-at --repo zihantype/public-nix-ci-private --github-token-file /path/to/token` 核对生产账本和缓存包创建时间，只接受两者之后创建并成功完成全平台完整验收的运行。无法确定时执行完整验收。排除权限、网络或归档故障后重新运行同一入口。每个平台在检出私有输入前重新核实调度标记。重跑单个平台、仅重跑发布和安排调度恢复均重新检查当前开关及原事件，写入和回收命令也独立检查。验收阶段恢复手动运行时，必须能证明原准入作业跳过了预热。独立复验仍按原快照只读执行。成功后首次构建需做全平台完整验收，重跑更早的快照不能抵扣。详见 [ADR-0024](./docs/adr/0024-publish-once-with-path-manifests.md#统一恢复)。

### 升级切换

日常升级、重试、恢复、GC 和性能测试均禁止删除整个生产缓存包。升级前核对稳定标签、三平台发行件摘要和私有配置的锁定提交，确保 Action 与工具版本一致。Apple Silicon 的签名与实际运行随 Darwin 缓存构建验证。

1. 切换前将仓库变量 [`NIXCACHE_GHCR_ROLLOUT`](#配置与运维) 设为 `disabled`，等待写入、恢复、重试和排队任务全部结束。旧工作流的半成品只由原版本处理。
2. 更新公共工作流后设为 `acceptance`，再推送同版私有配置。由私有派发触发一次全平台完整验收，无需重复手动派发。需要单独发起时，在 `main` 手动运行 [build-nix-cache](../.github/workflows/build-nix-cache.yml)，选择 `prewarm=false` 和 `verification=full`。
3. 检出私有输入前，`nixcache metadata` 以只读权限核对生产索引和上传时间账本。通过后直接复用现有缓存。失败时先区分网络、权限、签名和格式问题，禁止仅因读取失败自动重建。
4. 确认元数据格式不兼容时，按[索引重建](#纯-ghcr-索引重建)保留路径清单和归档，在 `main` 手动运行 [rebuild-nix-cache](../.github/workflows/rebuild-nix-cache.yml)。重建条目的来源允许为空，保护期从重建时刻起算。探针和调度标记核实通过后重新发起完整验收。
5. 确认两平台构建、统一发布和完整验收全部通过后，设为 `enabled`，恢复定时预热和每日维护。Runner 未分配时仍缺少该平台的验证。

[首次切换到 v14](docs/adr/0024-publish-once-with-path-manifests.md#首次切换到-v14)已完成，原名重建仅限该次切换。首次验收要求 Linux 和 macOS 的全部正式配置在同一尝试中成功构建、统一发布并通过[全平台完整验收](https://github.com/ZihanType/public-nix-ci/actions/runs/52334209448/attempts/1)。个人设备须经新版只读代理的仅私有入口，从空缓存实际下载并验签该次尝试的两个新探针，核对运行、尝试、索引摘要和探针内容后才能切换并复查常驻代理。凭据需要交互时暂停本机步骤，保留云端验收记录。

### 验收记录

记录三仓版本、发布清单与实际资产摘要、回环测试结果、独立包的索引恢复演练、双平台完整验收和本机验证。详细身份与路径只进受保护的记录。

从日常构建持续积累性能数据，不限定轮次，也不为采样额外派发构建。按工具版本和构建输入区分完全命中与真实日常增量，仅探针变化不算业务增量。公开运行链接、分类依据和[分段耗时](#直接核实公共构建用时)。

- 分平台列出排队、实际执行及 Nix 退出至回执交付的耗时。标明两平台实际重叠时间、重跑和沿用回执的情况。两平台执行时间没有重叠时也可比较。
- 整次运行计入排队、网络波动、重试和报告。单列统一发布与快照冻结、增量验收的耗时，另记完整验收耗时和闭包恢复结果。

单独核实连续三个完整自然日的稳定性。逐日检查每四小时一次的定时预热、[每日全平台完整验收及必要的补验](#选择缓存验收级别)、GC 和存储统计。

### 首次建包中断与重试

首次建包失败后，先核对报错中的包名。新包在确认私有前只能写入不含私有数据的 `nixcache-initialized` 标记。若发现意外内容，停止切换并排查。缓存包必须为私有，工具不提供可见性开关。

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
| `NIXCACHE_GHCR_ROLLOUT` | 可选仓库变量 | 未设置或 `enabled` 开启日常调度。`acceptance` 允许非预热的手动与私有构建并强制完整验收，允许手动维护、修复与恢复，禁止定时、预热和 GC。其他值关闭上述入口 |
| `NIXCACHE_SOURCE_REFS` | 可选 GitHub Secret | 私有分支完整引用的 JSON 数组。本项目未设置，等价于 `[]`，允许所有分支。显式空白无效 |
| `PRIVATE_REPO_ACCESS_TOKEN` | GitHub Secret | 检出私有系统配置仓库 |
| `NIXCACHE_ARTIFACT_KEY` | GitHub Secret | 用于输入标识、回执、报告及诊断的独立密钥，由 `nixcache artifact init-key` 设置 |
| `NIXCACHE_LOCK_KEY` | GitHub Secret | 预热锁文件的 AES-256-GCM 专用密钥，32 个随机字节的小写十六进制编码。轮换前先等待旧运行结束 |
| `NIX_SIGNING_KEY` | GitHub Secret | 为发布内容签名，私钥不进入 Git |
| `CACHE_REPO` | 工作流配置 | 显式传给 Action 的 `repo` 和工具的 `--repo`，指向私有缓存包所属仓库 |
| `CACHE_PUBLIC_KEY` | 工作流配置 | 通过 `public-key` 或 `--public-key` 指定验证内容及签名身份的信任根 |
| `github.token` | 单次工作流凭据 | 由需要访问 GitHub 或 GHCR 的步骤显式传给 `github-token` 或通过文件、标准输入交给命令 |

归档 HEAD 请求遇到短暂断连、超时或网关错误时最多额外重试两次。若收尾失败，先核实平台回执、实际尝试编号和统一发布结果。原始输入或回执已失效时，重新运行整轮构建。

若仅验收失败，可在首次冻结后 24 小时内重跑失败任务。重试只用原轮次的加密附件及首次冻结的生产清单摘要，不重新发布或续期，不改变验收级别和截止时间。满 24 小时、缺少附件、无法核实原快照或原归档失效时，请在 main 新建运行。

macOS 系统构建固定使用 `macos-26`，目标为 `aarch64-darwin`。Runner 不可用时等待排队，不切换其他 macOS 版本。

## 本地查看统计

分别准备仅限当前用户读取的 GitHub 令牌文件和附件密钥文件。运行 `nixcache report overview --repo ZihanType/public-nix-ci --github-token-file /path/to/token --artifact-key-file "$artifact_file" --days 30 --html cache.html`。这里的 `--repo` 指保存历史工作流的仓库。页面可离线查看。用 `uploads`、`reuse` 或 `retention` 单独查询，追加 `--json` 可导出汇总。

按北京时间自然日、平台和常规构建或预热分别累计路径数与 NAR 字节。私有覆盖率使用捕获集合，实际复用率排除构建前已有路径及探针。来源不明单列，缺失数据会告警。收集至少 14 个完整观测日后，按[路径用途回放](docs/adr/0016-measure-reuse-before-changing-retention.md)比较运行时 3 或 7 天、构建依赖 1 或 3 天、探针固定 3 天的四种组合。生产继续统一保留 3 天。

## 构建通知接入

使用支持[构建通知](docs/adr/0024-publish-once-with-path-manifests.md)的工具发行版时，在恢复本轮输入并安装 Nix 后运行 `nixcache ci source register --attribute ci.builds --target-depth 2` 并传入本轮输入和平台。发现和登记都显式指定平台下两层属性，分别对应配置管理器和实例名。该命令只枚举本平台的实例名，统一由 Nix 在一次离线预演中求值派生及其选定输出。任一选定配置求值失败时停止登记。清单 `$RUNNER_TEMP/build-targets.json` 包含选定输出、派生路径、缓存仓库、平台、输入和运行尝试。清单及其摘要 `build-targets.sha256` 只保存在 Runner 私有目录。

启动代理时给 `actions/proxy` 传入清单作为 `build-targets`，另传 `$RUNNER_TEMP/input-id` 作为 `input-id-file`。预加载步骤通过 `build-targets-sha256-file` 传递摘要文件路径。代理核对清单摘要、登记上下文和本机派生图后，`ready` 步骤用 `build-session` 和 `port` 输出交付构建会话目录及代理端口。构建和捕获步骤使用同一会话。构建步骤再次核对本机提交、锁文件、登记上下文和清单摘要，然后以清单中明确选定的派生和输出启动一次实际构建。多个配置共享本机依赖，构建失败时继续使用同一份目标图。

启用 `observe` 输入时，登记阶段在 Runner 临时目录保存 `registration.json`，记录开始、平台求值完成及目标清单写成的时刻。构建步骤直接读取代理会话的 `preparation.json` 取得本轮目标图在构建前已有的本机路径，缺失时标未知。`reuse-evidence.json` 同时保存 Nix 复制事件、实际子进程开始与退出时刻及退出码。等待标准流关闭后再写文件，退出后的解析时间仍计入收尾。观测文件不能授权发布。

`nixcache-timing-attempt-*` 记录当前报告的采样时点。`roundMs` 取本次尝试从汇总回执到发布提交回读的毫秒数。验收阶段由独立作业交付。每个平台的收尾计时从 Nix 退出到加密回执交付完成。合并分析时先核对尝试号和验收级别，缺失或沿用的旧数据标为未知。

报告采样从原运行创建时计时，另外列出第一个实际作业开始前的排队用时。每个平台的排队耗时取作业创建到 Runner 开始的差，可能与另一平台执行重叠，不能逐项相加。计量失败只告警。整轮最终用时由原构建结束后启动的只读工作流核实。

## 验证与文档

消费者回归由 `node --test nix-cache/tests/*.test.mjs` 执行，覆盖私有输入、平台和构建配置、工作流约束、发布和验收。CI 使用本工作流固定的发行版检验原生命令与参数，并实际加密和打开诊断。依赖 Nix 的用例在安装了 Nix 的 Runner 上运行。通用的回执校验、代理清理与排队、上传计量、统计、回环 GHCR 的发布、回收与恢复验证随工具发行。生产闭包由每轮构建的独立任务验收。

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

## 本机核查升级

等原运行、[后续复核](../.github/workflows/repair-nix-cache.yml)与[终态计时](../.github/workflows/time-nix-cache.yml)分别结束后，在本机执行核查。先将 `run` 和 `attempt` 设为原运行编号和尝试号，`public_key` 使用独立核对的缓存公钥。`token_file` 和 `artifact_key_file` 分别指向仅本人可读的 GitHub 只读令牌文件及附件密钥文件。以下示例核对同次尝试新构建两个平台、发布并通过完整验收的运行。

```fish
nixcache ci upgrade --run-repository ZihanType/public-nix-ci --run-id "$run" --run-attempt "$attempt" \
    --repo zihantype/public-nix-ci-private --public-key "$public_key" \
    --github-token-file "$token_file" --artifact-key-file "$artifact_key_file" \
    --workflow build-nix-cache.yml --branch main --event schedule,workflow_dispatch,repository_dispatch \
    --expect-systems aarch64-darwin,x86_64-linux --build-prefix Build \
    --publish-job 核对平台回执并统一发布 --verify-job verify-publication --report-job 本次构建实际上传量 \
    --review-workflow repair-nix-cache.yml --timing-workflow time-nix-cache.yml \
    --checks build,publication,full-verification,steps,annotations,uploads,observation,stages,timing,review,diagnostics
```

结果按项给出 `passed`、`failed` 或 `insufficient`。同一项的 `issues` 分别列出平台、作业编号、步骤序号或注解数量，未公开注解和诊断正文。核查覆盖原运行截至所选尝试的故障。需要核查特定故障时可重复指定 `--required-diagnostic` 和原附件名。通用控制命令的诊断不能代替必需的平台诊断。复核和计时分别通过原运行编号和尝试号查找唯一附件，再核对仓库、来源工作流、交付身份、正文、实际作业、步骤和注解。报告采样按 `sampledAtMs` 复算并与报告作业的执行区间交叉核对。缺失、过期、重复和身份冲突都不能通过，标题和完成先后不作为依据。原运行不等待后续工作流。核查只读，未完成时不改变已生效的发布、缓存验收或调度。

## 构建调度恢复

macOS 作业仍在排队时，发布任务要等待本次构建结束。若 GitHub 确认 macOS 未取得 Runner，且 Linux 已交付有效回执，本次尝试就会先发布并验收 Linux 的缓存，再评估是否恢复调度，无需耗尽恢复次数。后续 macOS 构建成功时，可复用仍有效的 Linux 回执。

定时预热、手动和私有派发共用[调度恢复规则](docs/adr/0015-recover-unscheduled-builds-in-the-same-run.md)。确认平台未取得托管 Runner 且容量不足时，构建工作流的「已安排调度恢复」步骤派发独立恢复工作流。恢复工作流等待 1 分钟或 5 分钟，复核原运行后只重跑失败任务及其下游，最多两次。主动取消、权限错误和已执行的构建失败都不重试。上传量汇总单列未获分配的任务。

### 直接核实公共构建用时

采样和终态统计均要求有 Runner 分配或步骤执行的证据。仅有作业起止时间的平台保留失败结论和整轮等待，平台排队与执行时间标为未知，不参与计算实际重叠。

`report-uploads` 在验收期间采样，报告中明确标注采样时点。原构建结束后，[只读统计工作流](../.github/workflows/time-nix-cache.yml)读取原运行所有尝试的作业列表，核对完整分页后只统计截至本次完成事件的尝试。整轮从公共工作流创建时刻计至最后一个实际作业结束。事件投递期间新启动的重试留给下一次完成事件统计。验收和报告并行执行，任一失败都保留耗时。排队、重试和报告均计入总耗时。该统计工作流本身不计入原运行。

首次尝试从运行创建时计时。后续尝试从本次首个新作业创建时计时，沿用的成功作业归回原尝试。整次运行保留尝试之间的间隔。并行平台用时覆盖最早启动至最晚完成，另列两平台实际重叠时间。发布和验收作业时间包含 Runner 准备，精确阶段耗时见相应步骤的摘要。统一发布从首次汇总平台作业到原始提交回读并冻结结果，验收阶段另存 `nixcache-verification-attempt-<尝试>`，不阻塞上传报告。无法核对的数据标为未知，缺页或未完成时不生成终态结论。汇总数据随 `nixcache-elapsed-<运行>-attempt-<尝试>` 保留 30 天。
