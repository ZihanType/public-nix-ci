# 私有缓存读取网关

客户端统一使用 `https://nixcache.zihantype-nixcache.workers.dev`。网关通过 Service Bindings 查询 `nixcache-darwin` 和 `nixcache-linux`；两个内部服务各自固定平台，关闭公开 `workers.dev` 和预览地址。

## 认证与可信内容

所有入口都要求 HTTP Basic 认证，包括缓存信息、状态、公钥、narinfo 和 NAR。凭据缺失或错误返回 401；服务端秘密缺失时关闭读取；只允许 GET、HEAD，响应禁止共享缓存。客户端口令在认证边界校验后移除，不传给注册表；网关仅在两个平台均返回 404 时向固定的官方缓存回源，内部故障保持为错误。

客户端通过 Nix 的 `netrc-file` 提供用户名和口令，签名公钥负责确认下载内容可信。认证文件由客户端所属的私有配置管理，本公共仓库不保存口令值。凭据在客户端的存储方式由该私有配置决定。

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

`prepare-workers.mjs` 确认账户的 workers.dev 子域名，生成不含秘密的配置。KV 已关闭，不再查询或创建命名空间，也不向生产服务绑定 KV。打包任务将线上配置写入独立的部署目录，通过一个产物传给后续任务；缓存目录保留离线配置。部署依次更新内部服务和统一网关，随后在同一工作流内完成读取验收。

`esbuild` 和 `workerd` 的安装脚本在 [wrangler.npmrc](./wrangler.npmrc) 中显式允许，npm 与 npx 共同读取该清单。

## 资源与流式读取

当前 `NIXCACHE_KV_READ=false`、`NIXCACHE_KV_WRITE=false`，读取不依赖 KV 可用性，缺少绑定也能回源。元数据从 GHCR 获取并在内存缓存；保留既有命名空间不会产生 KV 读写。

NAR 由 `worker-cache.mjs` 和 `native-blob.mjs` 直接转发，不逐块进入 Wasm、不整份载入内存。注册表令牌仅保留为普通凭据数据，跨域跳转移除 Authorization；Range、If-Range 和范围响应保持传递。

元数据与原生 NAR 读取对临时 502、503、504、522、524 最多额外重试两次，分别等待 250、500ms。权限拒绝和路径缺失按原状态返回，已开始的正文流不整段重放。

公共 CI、完整闭包及批量检查均通过 Runner 内代理直读 GHCR，不使用线上网关。免费额度不足或线上网关不可用不会阻断 CI 的缓存读取链路。

## 回归与上线验收

构建流程保留以下长期检查：

- Node 测试检查认证边界、双平台路由、官方回退、范围读取、重定向凭据隔离及有限重试。
- fork 的发行门禁检查 KV 序列化、分片完整性、禁用 KV 及临时读取错误恢复；本仓库直接复用经过校验的核心产物。
- Runner 本地真实 Wasm 检查认证行为，并对有、无 KV 绑定两种情况要求真实元数据请求的 KV 读取次数为 0。
- Wrangler 对内部服务和网关分别检查打包。

线上验收是 [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml) 的最后一个任务，仅在 `deploy=true` 且统一入口部署成功后运行。每个平台仅选一个无运行时引用、压缩前后均不超过 64KiB 的专用探针；认证和元数据检查固定六次请求，失败即停；随后只下载该探针并验签，文件传输尝试次数为一次。线上入口不执行完整闭包或压力测试。

每次先获取发行版核心及其实际内容散列，再按核心散列、入口代码、工具策略和打包工作流摘要精确缓存 `worker-package`。本仓库不编译 Rust。命中后复用最终产物；单元测试和实际部署后的读取验收继续执行。缓存保存前清理真实测试凭据和运行时临时文件。

## 凭据轮换

Cloudflare API Token 或 GHCR PAT 到期前，更新对应 GitHub Secret 并重新部署；客户端无需持有这些管理或注册表令牌。轮换客户端口令时，同时更新 `NIXCACHE_CLIENT_AUTH`、重新部署，并更新客户端私有配置中的 netrc 凭据。

关联需求与 CI 读取边界见 [README.md](./README.md)，关键取舍见 [ADR](./docs/adr/)。
