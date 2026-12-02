# 私有缓存读取 Worker

入口为 [deploy-nix-cache-worker.yml](../.github/workflows/deploy-nix-cache-worker.yml)。默认只在 GitHub Actions 编译、测试并检查 Wrangler 打包；启用 `deploy` 才创建 Cloudflare 资源并部署。

## 请求路径

Nix 客户端通过 HTTPS 和 netrc 中的 Basic 口令访问 Worker。认证层校验口令后，才调用固定提交的 nixcache-oci Worker；后者使用另一个只读令牌从私有 GHCR 读取索引和 NAR。客户端口令不会传给 GHCR。

客户端统一使用 `https://nixcache.zihantype-nixcache.workers.dev`。入口通过 Cloudflare Service Bindings 同时查询 `nixcache-darwin` 与 `nixcache-linux`；内部服务各自拥有 KV namespace 与固定的 `NIXCACHE_SYSTEM`，关闭 workers.dev 和预览地址，避免不同架构共享上游的全局索引缓存。入口只持有客户端口令，GHCR 只读令牌只绑定在内部服务。两个平台均返回 404 时，统一入口只向固定的 `cache.nixos.org` 查询官方依赖，且不传递私有口令。内部服务出错会保留为错误。当前配置禁用 KV 读写，元数据使用内存缓存并从 GHCR 回源，NAR 留在 GHCR。

所有入口都要求认证，包括 `nix-cache-info`、narinfo、NAR、状态和公钥。缺少服务端凭据时返回 503，口令缺失或错误时返回 401。只允许 GET、HEAD，所有响应设为 `Cache-Control: private, no-store`。`workers.dev` 的预览链接关闭。客户端的 Nix 配置只保存 netrc 文件路径，口令文件放在 Nix store 之外并限制为 0600。

## 配置值

| GitHub Actions 配置 | 类型 | 用途 |
| --- | --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | 指定部署账户 |
| `NIXCACHE_WORKERS_SUBDOMAIN` | Variable | 账户尚无 workers.dev 子域名时使用的名称；已有子域名则复用 |
| `CLOUDFLARE_API_TOKEN` | Secret | 仅部署时使用，不绑定到 Worker |
| `NIXCACHE_GHCR_READ_TOKEN` | Secret | classic PAT，仅需 `read:packages`，部署为 Worker 的 `GITHUB_TOKEN` Secret |
| `NIXCACHE_CLIENT_AUTH` | Secret | `Basic ` 加 `nixcache:随机口令` 的 Base64，部署为同名 Worker Secret |

Cloudflare 令牌限定到当前账户，权限为 Workers Scripts Edit、Workers KV Storage Edit、Account Settings Read。无需域名或 Zone 权限。令牌可以设置到期日；到期前需要更换对应 GitHub Secret 并重新部署。CI 自带的短期 `GITHUB_TOKEN` 不可用于 Worker 长期读取。

部署脚本自动复用或创建两个 KV namespace，生成不含秘密的配置和统一地址，依次部署内部服务与统一入口。认证入口支持缺失秘密时关闭服务，因此首次部署过程中不会短暂公开缓存。

## 验证

日常 CI、完整闭包、批量元数据和大文件验证均改为由 Runner 内代理直读 GHCR，不访问线上 Worker。Wasm 与 KV 测试在 Runner 的本地 Wrangler 实例执行，也不消耗线上 Worker 请求额度。具体边界见 [README.md](./README.md#ci-与-worker-的访问边界)。

完整闭包验证还捕获到 GHCR 返回 HTTP 503/522，而上游读取层只会重试认证。当前元数据 GET 和原生 NAR 读取会对 502、503、504、522、524 最多重试两次，分别等待 250/500ms；等待不占用 Worker CPU。认证拒绝和路径不存在按原状态处理，开始转发 NAR 正文后不重放。远端 Rust 测试覆盖临时错误恢复、次数上限和 404，Node 测试覆盖原生读取的同类行为。

本地只运行 `node --test nix-cache/tests/worker-auth.test.mjs`、语法检查和 actionlint。Rust、Wasm、Wrangler 安装与打包都在远端 CI 执行。

部署后与手动检查统一调用 [verify-nix-cache-worker.yml](../.github/workflows/verify-nix-cache-worker.yml)。每个平台只选择一个不超过 64KiB、无运行时引用的专用探针，固定六次元数据与认证请求；失败即停止，不重试整轮检查。随后由 Nix 下载该单个 NAR 到新的文件缓存并核对可信签名，文件传输尝试次数限制为一次。专用验证产物只发布到私有 GHCR，因此可以验证私有读取链路。

部署中的小型探针用于检查读取链路；清理旧缓存前还必须完成系统闭包验证。迁移验收记录见 [README.md](./README.md#迁移验收)。后续可独立运行 [verify-nix-cache-worker.yml](../.github/workflows/verify-nix-cache-worker.yml)，检查包可见性、客户端认证、两个平台的真实下载与签名，无需重新部署。

## 上游 KV 序列化修复

固定版本的 Worker SDK 会把 Rust HashMap 转成 JavaScript Map，再交给 JSON.stringify，导致分片的 entries 被写成空对象。首次从 GHCR 读取能成功，另一实例从 KV 读取却返回 404。部署时应用 [worker-kv-json.patch](./worker-kv-json.patch)：先通过 serde_json 生成 JSON 字符串，再写入 KV；读取缓存分片时同时核对条目数量和 Merkle 散列。旧的空分片会失效并重新从 GHCR 读取，不删除 GHCR 数据。

当前部署禁用 KV 读写，不依赖已有 KV 内容。打包检查在真实 Wasm 中覆盖保留绑定和移除绑定两种情况，均要求元数据请求的 KV 读取次数为零；上线后再由 Nix 下载到新的文件缓存并检查签名。

## 大文件原生转发

完整闭包验证发现，逐块经过 Wasm 的 NAR 流在免费 Worker 的 CPU 限制下会被中断。平台入口的 `worker-cache.mjs` 仅让 Rust 查询对应 narinfo，再依据已索引的压缩 SHA-256 通过 `native-blob.mjs` 从 GHCR 原生转发字节流；数据不读入 JavaScript 数组或 Wasm 内存。注册表 Bearer 令牌仅缓存为普通字符串，跨域重定向移除 Authorization，Range 请求直接传给对象存储。客户端认证仍在所有入口强制执行。

默认设置 `NIXCACHE_KV_READ=false` 和 `NIXCACHE_KV_WRITE=false`，不消耗 KV 读写额度。根索引、分片和错误回退均绕过 KV，从私有 GHCR 获取索引并保留 Worker 内存缓存；实际 NAR 始终原生流式转发。KV 绑定不存在时也能读取元数据。

`worker-package` 最终产物按固定上游版本、Rust 补丁、入口代码和打包工作流的摘要缓存。精确命中后跳过工具安装、编译和打包；单元测试仍运行，部署后的认证、下载及签名验证也仍运行。构建缓存不保存真实部署凭据，运行时自测文件会先清理；缓存失效时自动重新打包。

2026-12-02 的 Avalon 构建暴露了只关闭 KV 写入的问题：旧根索引超过五分钟后失效，但仍每分钟被读取并经 `serde_wasm_bindgen` 反序列化，浪费免费 CPU。`verify-kv-bypass.mjs` 在真实 Wasm 中统计 KV 调用；旧版本在一次请求中读取两次而失败，修复后要求读取次数为零，并覆盖无 KV 绑定的情况。该检查只在远端读取 narinfo，不下载 NAR。
