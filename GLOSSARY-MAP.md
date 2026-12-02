# Context Map

## Contexts

- [Chromium Extension Update](./update-chromium-extensions/GLOSSARY.md): resolves upstream extension sources into immutable artifacts and a generated extension lock.
- [微信安装包镜像](./update-wechat/GLOSSARY.md)：保存微信 Linux 官方安装包的历史内容，并提供各架构的最新镜像索引。
- [Snipaste 安装包镜像](./update-snipaste/GLOSSARY.md)：镜像 Snipaste 官方的 macOS 和 Linux 安装包，并提供发布索引。
- [Nix 二进制缓存](./nix-cache/GLOSSARY.md)：协调私有配置的双平台构建、可信缓存发布、完整闭包验收及受控读取。

## Relationships

- The contexts are operationally independent. They share this public CI repository but do not exchange domain data or invoke one another.
