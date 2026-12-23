# 使用 Analytics Engine 统计读取网关的请求

Cloudflare 的通用请求指标无法区分私有命中和官方回源。v7 由 Rust 核心标明来源与处理结果，认证入口区分原始请求方法，向 [Workers Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/get-started/) 异步提交匿名数据点。接受额外的统计写入和[采样误差](https://developers.cloudflare.com/analytics/analytics-engine/sampling/)，统计失败不影响缓存读取。

业务统计只记录请求类别、方法、来源、结果和耗时等固定字段，排除客户端身份、IP、包名、路径、哈希、地址和凭据。沿用[原生转发和临时直链](../../WORKER.md#nar-下载模式)，分别统计元数据查询、归档请求和直链签发。网关无法确认客户端从 CDN 下载完成，相关数字与[构建实际复用率](0016-measure-reuse-before-changing-retention.md)分开呈现。

数据保存在部署账户的独立数据集，沿用[平台保留期](https://developers.cloudflare.com/analytics/analytics-engine/limits/)。用户在本地通过 `nixcache report worker` 和 `nixcache report overview` 查询，可导出 JSON 和 HTML。线上明细不进入公共工作流或公开网站。
