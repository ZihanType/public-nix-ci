# 私有缓存读取网关

客户端统一使用 `https://nixcache.zihantype-nixcache.workers.dev`。网关通过 Service Bindings 查询 `nixcache-darwin` 和 `nixcache-linux`；两个内部服务各自固定平台，关闭公开 `workers.dev` 和预览地址。

## NAR 下载模式

这两种模式控制读取网关如何交付私有 NAR 正文，与客户端的 Shadowrocket、Mihomo 等网络代理设置无关。Avalon（Darwin）和 work-ubuntu（Linux）共用同一模式选择。

| 配置值 | 部署选择 | 正文传输路径 | 用途 |
| --- | --- | --- | --- |
| `proxy` | 工作流默认值 | GitHub CDN → 平台 Worker → 统一网关 → 客户端 | 在客户端网络无法直连 CDN 时回退 |
| `redirect` | 当前线上选择 | Worker 认证并返回 307，正文由 GitHub CDN → 客户端直接传输 | 避免 Worker 长时间转发大文件 |

两种模式都要求客户端先通过统一入口认证。narinfo 保留稳定的 NAR 地址，临时 CDN 地址仅用于本次下载授权。Nix 客户端负责最终内容哈希和签名校验。

重新部署时显式传入 `nar_delivery=redirect`，保持两个平台的线上模式。

```fish
gh workflow run deploy-nix-cache-worker.yml --repo ZihanType/public-nix-ci --ref main \
  -f deploy=true -f nar_delivery=redirect
```

需要回退时，将最后一个参数改为 `-f nar_delivery=proxy` 并重新部署。工作流和缺省运行配置仍默认 `proxy`，避免未显式选择时改变已有行为；仅推送代码不会切换线上模式，必须运行部署工作流。两个平台的部署及读取验收全部成功后，才算本次切换完成。

## 认证与可信内容

所有入口都要求 HTTP Basic 认证，包括缓存信息、状态、公钥、narinfo 和 NAR。凭据缺失或错误返回 401；服务端秘密缺失时关闭读取；只允许 GET、HEAD，响应禁止共享缓存。客户端口令在认证边界校验后移除，不传给注册表；网关仅在两个平台均返回 404 时向固定的官方缓存回源，内部故障保持为错误。

客户端通过 Nix 的 `netrc-file` 提供用户名和口令，签名公钥负责确认下载内容可信。认证文件由客户端所属的私有配置管理，本公共仓库不保存口令值。凭据在客户端的存储方式由该私有配置决定。

直链模式下，已认证的 NAR 请求会收到一次临时下载授权：Worker 返回 GHCR 提供的签名 CDN 地址，客户端直接下载正文。持有该地址的人在其有效期内可以读取这一份 NAR，因此签名查询串不应写入日志或长期保存；客户端口令及注册表令牌均不放入该地址。Nix 的内容哈希及签名验证继续生效。

## 部署配置

入口是 [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml)，只支持手动运行。默认 `deploy=false`：在 Runner 内执行回归和真实 Wasm 检查，将 fork 已发布的预编译核心与认证、路由入口组装并缓存，不编译 Rust。设为 `deploy=true` 后，再部署两个平台服务和统一网关，并执行线上小探针验收。

| GitHub Actions 配置 | 类型 | 用途 |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | 部署账户 |
| `NIXCACHE_WORKERS_SUBDOMAIN` | Variable | 尚无 `workers.dev` 子域名时使用的名称，已有则复用 |
| `CLOUDFLARE_API_TOKEN` | Secret | 只用于部署和资源管理 |
| `NIXCACHE_GHCR_READ_TOKEN` | Secret | 长期 GHCR 只读凭据，作为内部服务的注册表访问凭据 |
| `NIXCACHE_CLIENT_AUTH` | Secret | `Basic ` 加客户端用户名与随机口令的 Base64 |

Cloudflare 令牌限定到部署账户，权限为 Workers Scripts Edit、Account Settings Read。GHCR classic PAT 只需要 `read:packages`。CI 自带的 `GITHUB_TOKEN` 是单次运行凭据，不能用于 Worker 长期读取。

`prepare-workers.mjs` 确认账户的 workers.dev 子域名，生成不含秘密的配置。KV 已关闭，不再查询或创建命名空间，也不向生产服务绑定 KV。打包任务将线上配置写入独立的部署目录，通过一个产物传给后续任务；缓存目录保留离线配置。部署先更新统一网关，使其同时兼容代理正文和合法的 307，再更新两个内部服务，最后在同一工作流内分别验收两个平台。首次部署仍需要已存在的服务绑定目标。

手动工作流的 `nar_delivery` 参数控制两个平台的读取方式，默认 `proxy`。选择 `redirect` 时，生成的两份平台配置均设置 `NIXCACHE_NAR_DELIVERY=redirect`；选回 `proxy` 并部署即可回退。离线配置生成也接受同名环境变量，非法值在访问 Cloudflare 或写入配置之前失败。最终产物缓存保留默认代理配置，线上部署配置始终按本次输入重新生成。

`esbuild` 和 `workerd` 的安装脚本在 [wrangler.npmrc](./wrangler.npmrc) 中显式允许，npm 与 npx 共同读取该清单。

## 资源与流式读取

当前 `NIXCACHE_KV_READ=false`、`NIXCACHE_KV_WRITE=false`，读取不依赖 KV 可用性，缺少绑定也能回源。元数据从 GHCR 获取并在内存缓存；保留既有命名空间不会产生 KV 读写。

[v3 Rust/Wasm 核心](https://github.com/ZihanType/nixcache-oci/blob/v3.2.0/docs/adr/0005-forward-native-nar-streams.md) 根据平台索引定位 NAR，处理注册表认证、临时错误重试、范围请求和直链。这里的 JavaScript 包装层负责客户端认证、服务路由、官方回退和网关响应约束。

- `proxy` 模式直接转发 Cloudflare 原生正文流，正文无需逐块进入 Wasm 或整份载入内存。跨域跳转移除 Authorization，保留 Range 和 If-Range，并核对 206 的范围和长度。Runner 本地的 Rust 代理另外校验完整归档的 SHA-256。
- `redirect` 模式只跟随 GHCR 同源跳转。遇到 GHCR 返回的 HTTPS 临时 CDN 地址即取消注册表响应正文，返回无正文的 307，不再请求 CDN。下载目标仅接受 `pkg-containers.githubusercontent.com`，要求带查询串且不含用户信息、非默认端口或片段。不合规跳转或 GHCR 直接返回正文均产生错误，不静默恢复长连接代理。总入口显式使用 `redirect: manual`，仅为 NAR 接受合法的 307，元数据不能跳到外部。

直链模式仍在 narinfo 中保留稳定的 `/nar/...` 地址，不缓存临时 Location。Nix 遇到可重试的连接错误后，可以携带 Range 重新访问稳定入口取得地址；CDN 返回 403 时不能假定 Nix 会自动刷新，因此上线前还需验证实际链接有效期、跨域凭据隔离和断线续传。本机与 work-ubuntu 均需能够通过各自网络访问实际 GitHub CDN 域名，不应只为 workers.dev 配置网络规则。

元数据与 NAR 请求在开始转发正文前对临时网关错误有限重试。已开始传输的正文由客户端按范围续传。

公共 CI、完整闭包及批量检查均通过 Runner 内代理直读 GHCR，不使用线上网关。免费额度不足或线上网关不可用不会阻断 CI 的缓存读取链路。

## 回归与上线验收

构建流程保留以下长期检查：

- Node 测试覆盖客户端认证边界、双平台路由、官方回退和重定向目标限制。网关只允许合法的私有 NAR 临时直链，不会将入口凭据传给 CDN。
- 本地可用 Nix 时，客户端回归用本地回环服务主动截断下载，确认 Nix 重新访问认证入口、取得新地址并从已接收字节续传，且跨域不传递入口口令。无 Nix 的环境明确跳过此项；它不代替真实 CDN 网络验收。
- fork 的发行门禁检查 KV 序列化、分片完整性、禁用 KV 及临时读取错误恢复；本仓库直接复用经过校验的核心产物。
- 在 Runner 上，工具从生产索引动态选择已验签且无引用的小探针。真实 Wasm 在绑定 KV 时验证代理模式的 206 范围读取，未绑定时验证直链模式的 307 响应。两种场景都检查 KV 读取次数为零。
- Wrangler 对内部服务和网关分别检查打包。

线上验收是 [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml) 的最后一个任务，仅在 `deploy=true` 且统一入口与两个平台均部署成功后运行。每个平台仅选一个无运行时引用、压缩前后均不超过 64KiB 的专用探针；认证和元数据检查固定六次请求，直链模式增加一次认证 NAR 请求，确认 307 及目标限制，均不跟随或输出签名地址，失败即停；随后只下载该探针并验签，文件传输尝试次数为一次。线上入口不执行完整闭包或压力测试。

首次启用直链前，应在隔离预览中分别验证 Darwin 与 Linux 的真实 NAR，包含完整内容哈希、限速下载和主动断开后的续传。小探针成功不能代替大文件稳定性验证；尚未执行这些检查时，不应宣称线上断流已经修复。

每次先获取发行版核心及其实际内容散列，再按核心散列、入口代码、工具策略和打包工作流摘要精确缓存 `worker-package`。本仓库不编译 Rust。命中后复用最终产物；单元测试和实际部署后的读取验收继续执行。缓存保存前清理真实测试凭据和运行时临时文件。

## 凭据轮换

Cloudflare API Token 或 GHCR PAT 到期前，更新对应 GitHub Secret 并重新部署；客户端无需持有这些管理或注册表令牌。轮换客户端口令时，同时更新 `NIXCACHE_CLIENT_AUTH`、重新部署，并更新客户端私有配置中的 netrc 凭据。

关联需求与 CI 读取边界见 [README.md](./README.md)，关键取舍见 [ADR](./docs/adr/)。
