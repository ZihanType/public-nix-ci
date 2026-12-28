{
  # 用 Nix 内建的固定输出构建器复制本地样本，保留真实依赖和构建通知。
  # 无外部输入，两个 Runner 都无需拉取或编译系统配置。
  outputs = { self }:
    let
      platform = system:
      let
        text = "rehearsal for ${system}\n";
        source = builtins.toFile "sample" text;
      in {
        sample.rehearsal = builtins.derivation {
          inherit system;
          name = "rehearsal-${system}";
          builder = "builtin:fetchurl";
          url = "file://${source}";
          outputHashMode = "flat";
          outputHashAlgo = "sha256";
          outputHash = builtins.hashString "sha256" text;
        };
      };
    in {
      ci.builds = {
        x86_64-linux = platform "x86_64-linux";
        aarch64-darwin = platform "aarch64-darwin";
      };
    };
}
