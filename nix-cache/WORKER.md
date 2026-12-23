# 私有缓存读取网关

客户端沿用 `https://nixcache.zihantype-nixcache.workers.dev`。从 v4.0.0 起，由单个 Worker 校验客户端身份，再读取 GHCR 的全局索引。切换前先完成[全平台构建和闭包验收](./README.md#升级与故障恢复)。

## NAR 下载模式

这两种模式控制读取网关如何交付私有 NAR 正文，与客户端的 Shadowrocket、Mihomo 等网络代理设置无关。Avalon（Darwin）和 work-ubuntu（Linux）共用同一模式选择。

| 配置值 | 部署选择 | 正文传输路径 | 用途 |
| --- | --- | --- | --- |
| `proxy` | 工作流默认值 | GitHub CDN → 认证 Worker → 客户端 | 客户端网络无法直连 CDN 时使用 |
| `redirect` | 当前线上选择 | Worker 认证并返回 307，正文由 GitHub CDN → 客户端直接传输 | 避免 Worker 长时间转发大文件 |

两种模式都要求客户端先通过统一入口认证。narinfo 保留稳定的 NAR 地址，临时 CDN 地址仅用于本次下载授权。Nix 客户端负责最终内容哈希和签名校验。

重新部署时显式传入 `nar_delivery=redirect`，保持两个平台的线上模式。

```fish
gh workflow run deploy-nix-cache-worker.yml --repo ZihanType/public-nix-ci --ref main \
  -f deploy=true -f nar_delivery=redirect
```

需要回退时，将最后一个参数改为 `-f nar_delivery=proxy` 并重新部署。工作流和缺省运行配置仍默认 `proxy`，避免未显式选择时改变已有行为；仅推送代码不会切换线上模式，必须运行部署工作流。两个平台的部署及读取验收全部成功后，才算本次切换完成。

## 认证与可信内容

所有入口都要求 HTTP Basic 认证，包括缓存信息、状态、公钥、narinfo 和 NAR。凭据缺失或错误返回 401；服务端秘密缺失时关闭读取；只允许 GET、HEAD，响应禁止共享缓存。网关校验后移除客户端口令，避免传给注册表。仅当全局缓存明确返回 404 时才向固定的官方缓存回源，内部故障保持为错误。

客户端通过 Nix 的 `netrc-file` 提供用户名和口令，签名公钥负责确认下载内容可信。认证文件由客户端所属的私有配置管理，本公共仓库不保存口令值。凭据在客户端的存储方式由该私有配置决定。

直链模式下，已认证的 NAR 请求会收到一次临时下载授权：Worker 返回 GHCR 提供的签名 CDN 地址，客户端直接下载正文。持有该地址的人在其有效期内可以读取这一份 NAR，因此签名查询串不应写入日志或长期保存；客户端口令及注册表令牌均不放入该地址。Nix 的内容哈希及签名验证继续生效。

## 部署配置

入口为 [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml)。默认 `deploy=false`，执行消费者测试、下载校验、打包预演和本地 Wasm 认证测试。只有显式选择部署才使用 Cloudflare 账户和生产秘密。部署前核对配置中的目标，用 Worker 的长期只读令牌确认包仍为私有，并从全局索引验证两个平台的签名探针。任一检查失败时保留原入口。部署后仍需通过统一入口实际下载并验签。

| GitHub Actions 配置 | 类型 | 用途 |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | 部署账户 |
| `NIXCACHE_WORKERS_SUBDOMAIN` | Variable | 尚无 `workers.dev` 子域名时使用的名称，已有则复用 |
| `CLOUDFLARE_API_TOKEN` | Secret | 只用于部署和资源管理 |
| `NIXCACHE_GHCR_READ_TOKEN` | Secret | 长期 GHCR 只读凭据，作为统一入口的注册表访问凭据 |
| `NIXCACHE_CLIENT_AUTH` | Secret | `Basic ` 加客户端用户名与随机口令的 Base64 |

Cloudflare 令牌限定到部署账户，权限为 Workers Scripts Edit、Account Settings Read。GHCR classic PAT 只需要 `read:packages`。CI 自带的 `GITHUB_TOKEN` 是单次运行凭据，不能用于 Worker 长期读取。

[cloudflare.config.ts](./cloudflare.config.ts) 配置一个带认证的 Worker，无需服务绑定和 KV。构建时只声明秘密的名称。部署前，工作流检查预构建产物中的仓库名、下载模式和秘密声明，验证私有包和两个平台的探针，再由 [ensure-subdomain.mjs](./ensure-subdomain.mjs) 确认账户的 workers.dev 子域名。

手动工作流的 `nar_delivery` 参数统一设置 `NIXCACHE_NAR_DELIVERY`。`cf build` 将选定的下载模式写入部署产物，非法值会中止构建。上线时 [Cloudflare CLI](https://developers.cloudflare.com/cf/projects/#deploy-a-prebuilt-build) 通过 `cf deploy --prebuilt` 使用已验证的产物。长期只读令牌和客户端口令通过 Runner 临时目录中的私有 JSON 文件传给 `--secrets-file`，部署步骤退出时删除。

在本目录使用带 npm 的 Node.js 26。`npm ci` 按 [锁文件](./package-lock.json) 安装 `cf`、Vite 和 Cloudflare 插件，仅允许 `workerd` 执行安装脚本。准备好工具发行版的 `build/worker/shim.mjs` 及同包文件后，用以下命令预演直链模式，无需生产凭据。

```fish
npm ci
and env NIXCACHE_NAR_DELIVERY=redirect npm run build
and npm exec -- cf deploy --prebuilt --dry-run --no-provision
```

## 资源与流式读取

元数据从 GHCR 获取，在实例内存中缓存。仅在核心明确返回 404 时，入口才向 `cache.nixos.org` 请求 NAR 或 narinfo。认证信息不会随请求发送，只转发 Range 和 If-Range。后端故障返回错误。

Rust/Wasm 核心根据全局索引定位 NAR，处理注册表认证、临时错误重试、范围请求和直链。JavaScript 入口负责客户端认证和响应限制。仅当核心确认内容缺失时，由核心向固定的 `https://cache.nixos.org` 回源，禁止将客户端凭据传给上游。

- `proxy` 模式直接转发 Cloudflare 原生正文流，正文无需逐块进入 Wasm 或整份载入内存。跨域跳转移除 Authorization，保留 Range 和 If-Range，并核对 206 的范围和长度。Runner 本地的 Rust 代理另外校验完整归档的 SHA-256。
- `redirect` 模式只跟随 GHCR 同源跳转。遇到 GHCR 返回的 HTTPS 临时 CDN 地址即取消注册表响应正文，返回无正文的 307，不再请求 CDN。下载目标仅接受 `pkg-containers.githubusercontent.com`，要求带查询串且不含用户信息、非默认端口或片段。不合规跳转或 GHCR 直接返回正文均产生错误，不静默恢复长连接代理。入口仅允许核心返回受限跳转，仅为 NAR 接受合法的 307，元数据不能跳到外部。

直链模式仍在 narinfo 中保留稳定的 `/nar/...` 地址，不缓存临时 Location。Nix 遇到可重试的连接错误后，可以携带 Range 重新访问稳定入口取得地址；CDN 返回 403 时不能假定 Nix 会自动刷新，因此上线前还需验证实际链接有效期、跨域凭据隔离和断线续传。本机与 work-ubuntu 均需能够通过各自网络访问实际 GitHub CDN 域名，不应只为 workers.dev 配置网络规则。

元数据与 NAR 请求在开始转发正文前对临时网关错误有限重试。已开始传输的正文由客户端按范围续传。

公共 CI、完整闭包及批量检查均通过 Runner 内代理直读 GHCR，不使用线上网关。免费额度不足或线上网关不可用不会阻断 CI 的缓存读取链路。

## 回归与上线验收

构建流程保留以下长期检查：

- Node 测试覆盖客户端认证边界和重定向目标限制，工具仓库的 Wasm 测试覆盖索引读取、令牌复用、官方回源和范围响应。网关只允许合法的私有 NAR 临时直链，不会将入口凭据传给 CDN。
- 本地可用 Nix 时，客户端回归用本地回环服务主动截断下载，确认 Nix 重新访问认证入口、取得新地址并从已接收字节续传，且跨域不传递入口口令。无 Nix 的环境明确跳过此项；它不代替真实 CDN 网络验收。
- `cf deploy --prebuilt --dry-run` 和 `cf workers check --prebuilt` 验证部署产物和本地启动。`cf dev` 在回环地址加载真实发行版 Wasm，使用临时测试凭据检查未认证、错误凭据和有效凭据的行为。部署后分别下载两个平台的小探针并验签。

线上验收是 [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml) 的最后一个任务，仅在 `deploy=true` 且统一入口部署成功后运行。每个平台仅选一个无运行时引用、压缩前后均不超过 64KiB 的专用探针；认证和元数据检查固定六次请求，直链模式增加一次认证 NAR 请求，确认 307 及目标限制，均不跟随或输出签名地址，失败即停；随后只下载该探针并验签，文件传输尝试次数为一次。线上入口不执行完整闭包或压力测试。

首次启用直链前，应在隔离预览中分别验证 Darwin 与 Linux 的真实 NAR，包含完整内容哈希、限速下载和主动断开后的续传。小探针成功不能代替大文件稳定性验证；尚未执行这些检查时，不应宣称线上断流已经修复。

每次先获取发行版核心及其实际内容散列，再按核心散列、下载模式、入口代码、配置、npm 依赖清单与锁文件及工作流摘要精确缓存。缓存和跨任务传递的范围仅限 `.cloudflare/output/v1/`，不含本地凭据和运行时状态。命中后复用最终产物，继续执行单元测试、部署预演和启动检查。本仓库不编译 Rust。

## 凭据轮换

Cloudflare API Token 或 GHCR PAT 到期前，更新对应 GitHub Secret 并重新部署；客户端无需持有这些管理或注册表令牌。轮换客户端口令时，同时更新 `NIXCACHE_CLIENT_AUTH`、重新部署，并更新客户端私有配置中的 netrc 凭据。

关联需求与 CI 读取边界见 [README.md](./README.md)，关键取舍见 [ADR](./docs/adr/)。

## 私有读取统计

认证入口把请求类别、原始方法、私有或官方来源、处理结果、耗时和状态码写入部署账户的 Workers Analytics Engine 数据集 `nixcache_gateway`。无需客户端标识。临时直链只计签发，不能推定客户端已下载。写入失败保留缓存响应，不向客户端披露内部来源。详见 [ADR-0017](docs/adr/0017-observe-private-gateway-with-analytics-engine.md)。

本地使用 [`nixcache` v7.1.0](https://github.com/ZihanType/nixcache-oci/releases/tag/v7.1.0) 和支持 `cf analytics-engine sql query` 的 [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/)。首次使用时运行 `cf auth login`，已登录时可直接查询。查询身份需要部署账户的 Account Analytics Read 权限。

```fish
nixcache report worker --days 30 --html worker.html
nixcache report worker --days 7 --json
```

报告按北京时间自然日汇总采样估算值。多账户无法自动选择时设置 `CLOUDFLARE_ACCOUNT_ID`。可用 `CLOUDFLARE_AUTH_PROFILE` 选择登录配置，显式导出的 `CLOUDFLARE_API_TOKEN` 优先。查询在临时目录运行，忽略当前项目的 `.env` 和 Cloudflare 配置。查询凭据无需放入公共工作流。

没有观测记录时，JSON 中的 `worker` 为空数组。查询失败时为 `null`，`issues` 给出排查提示。此时 `report worker` 以非零状态退出并保留已有 HTML，`report overview` 仍生成包含其他可用统计的报告。
