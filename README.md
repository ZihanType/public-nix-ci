# public-nix-ci

This repository runs public CI work used by private Nix configurations.

## CI features

- [私有 Nix 二进制缓存](./nix-cache/README.md)：构建私有系统配置，将签名产物发布到私有 GHCR，并提供 CI 直读及统一认证网关。入口包括[首次初始化](./.github/workflows/init-nix-cache.yml)、[系统构建与上传计量](./.github/workflows/build-nix-cache.yml)、[每日 GC](./.github/workflows/gc-nix-cache.yml)、[每日存储统计](./.github/workflows/report-nix-cache.yml)和[读取网关打包与部署](./.github/workflows/deploy-nix-cache-worker.yml)。初始化、构建、GC、统计整体互斥排队。
- [Chromium extension update component](./update-chromium-extensions/README.md) resolves extension sources into immutable CRX artifacts and a generated lock.
- [微信 Linux 安装包镜像](./update-wechat/README.md)每天归档两个架构的 AppImage，并生成包含版本、固定下载地址和 SHA-256 的发布索引。
- [Snipaste macOS 和 Linux 安装包镜像](./update-snipaste/README.md)每天归档 Universal DMG 和 x86_64 AppImage，并生成包含 version、url 和 hash 的发布索引。

The repository's domain boundaries and their documentation are indexed in [`GLOSSARY-MAP.md`](./GLOSSARY-MAP.md).
