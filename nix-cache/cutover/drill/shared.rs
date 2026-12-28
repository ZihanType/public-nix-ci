//! 演练的唯一写入范围。测试构建仅连接回环，正式构建仅连接 GHCR。
use std::{
    env::{args, var},
    error::Error,
    fs::{File, canonicalize, read_dir},
    io::Write,
    path::Path,
    process::Command,
    result,
    time::Duration,
};

use nixcache::{
    init::{check_private_package, initialize_cache},
    nix::{NixCli, ParallelExportConfig, ParallelExporter, exporter::ExportedStorePath},
    options::{OciTargetArgs, tool_version},
};
use nixcache_core::{OriginMetadata, timestamp};
use nixcache_ghcr::{
    OciClient, OciError, RegistryCredentials, ReqwestTransport, create_tokio_reqwest_client,
    manifest::INITIAL_MARKER,
};
use serde_json::{Value, from_slice, json, to_value, to_writer};
use tempfile::NamedTempFile;
use tokio::time::{sleep, timeout};

pub type Result<T> = result::Result<T, Box<dyn Error>>;
pub type Registry = OciClient<ReqwestTransport>;

// 与工具 init 的 GHCR 可见性等待一致。只重读新建或刚删除的资源。
pub const VISIBILITY: [u64; 4] = [0, 1, 2, 4];

// 两个固定提交的规范初始化清单逐字节一致。不能只靠标签识别旧版或新版的空标记。
const MARKER_DIGEST: &str =
    "sha256:ebdedb2af8b28556b14ca6c8f995a5dac57a6d8bc90b4dd09e9fb02b5d50c593";

pub fn version() -> bool {
    if args().nth(1).as_deref() != Some("--version") {
        return false;
    }
    println!("{}", tool_version(env!("CARGO_PKG_VERSION")));
    true
}

pub struct Drill {
    operation: &'static str,
    pub repo: String,
    pub key: String,
    pub run: u64,
    pub attempt: u64,
    registry: String,
    credentials: RegistryCredentials,
    pub oci: Registry,
}

fn positive(name: &str) -> Result<u64> {
    let raw = var(name)?;
    let value = raw.parse::<u64>()?;
    if value == 0 || raw != value.to_string() {
        return Err("运行身份不符".into());
    }
    Ok(value)
}

impl Drill {
    pub fn open(purpose: &'static str) -> Result<Self> {
        eprintln!("演练阶段 scope");
        let run = positive("GITHUB_RUN_ID")?;
        let attempt = positive("GITHUB_RUN_ATTEMPT")?;
        let target = var("NIXCACHE_REPO")?;
        let (repo, registry) = OciTargetArgs {
            repo: Some(target.clone()),
        }
        .resolve()?;
        let prefix = format!("zihantype/nixcache-drill-{purpose}-{run}-{attempt}-");
        let nonce = repo.strip_prefix(&prefix).ok_or("目标不属于本次隔离演练")?;
        // 工作流生成 128 位随机值，不接受编码、大小写或额外路径的变体。
        if repo != target
            || nonce.len() != 32
            || !nonce.bytes().all(|c| c.is_ascii_hexdigit())
            || var("GITHUB_REPOSITORY")? != "ZihanType/public-nix-ci"
        {
            return Err("目标或运行仓库不符".into());
        }
        let credentials =
            RegistryCredentials::with_username(var("GITHUB_ACTOR")?, var("GH_TOKEN")?);
        let key = var("NIXCACHE_PUBLIC_KEY")?;
        // 正式发布工作流的公钥，改名也不能用于临时包。
        if key
            .trim()
            .ends_with(":q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=")
        {
            return Err("拒绝正式信任根".into());
        }
        if !credentials.has_secret() {
            return Err("缺少演练令牌".into());
        }
        let oci = create_tokio_reqwest_client(
            &registry,
            &repo,
            credentials.clone(),
            true,
            Default::default(),
        )?;
        Ok(Self {
            operation: purpose,
            repo,
            key,
            run,
            attempt,
            registry,
            credentials,
            oci,
        })
    }

    pub async fn init(&self, ownership: &Path) -> Result<Value> {
        eprintln!("演练阶段 init");
        if self.oci.github()?.visibility().await?.is_some()
            || self.oci.manifests().has_initial_marker().await?
        {
            return Err("演练拒绝沿用已有包".into());
        }
        // 创建的唯一一次尝试。响应不明、旧任务重跑均不得重写或认领新发现的包。
        self.oci.manifests().write_initial_marker().await?;
        eprintln!("演练阶段 owner");
        let (owner, visibility) = self.marker(1).await?;
        // 即使等待超时，失败作业仍可密封首次已核实的空标记身份。
        to_writer(File::create_new(ownership)?, &owner)?;
        if visibility == "public" {
            eprintln!("演练阶段 wait");
            // 演练给包所有者五分钟手动改为私有。回环构建缩短同一等待窗口。
            let (limit, poll) = if cfg!(feature = "test-ghcr") {
                (Duration::from_secs(1), Duration::from_millis(40))
            } else {
                (Duration::from_secs(300), Duration::from_secs(5))
            };
            timeout(limit, async {
                loop {
                    sleep(poll).await;
                    let (seen, state) = self.marker(1).await?;
                    if seen != owner {
                        return Err("等待期间空标记归属改变".into());
                    }
                    if state == "private" {
                        return Ok::<_, Box<dyn Error>>(());
                    }
                }
            })
            .await
            .map_err(|_| "等待私有可见性超时")??;
        }
        eprintln!("演练阶段 private");
        check_private_package(&self.oci).await?;
        let (seen, state) = self.marker(1).await?;
        if state != "private" || seen != owner {
            return Err("私有化后包范围或归属改变".into());
        }
        // v13 已有空标记时只做私有及匿名复核，不再调用可能重写标记的初始化入口。
        // v14 在同一核验通过后还要创建初始索引和账本。
        if self.operation == "rebuild" {
            initialize_cache(&self.registry, &self.repo, self.credentials.clone()).await?;
            let (seen, state) = self.marker(2).await?;
            if state != "private" || seen != owner {
                return Err("创建空索引后包范围或归属改变".into());
            }
        }
        Ok(owner)
    }

    async fn marker(&self, expected: usize) -> Result<(Value, String)> {
        let mut view = None;
        for delay in VISIBILITY {
            sleep(Duration::from_secs(delay)).await;
            match self.oci.deletion().preview_package().await {
                Ok(preview) if preview.versions < expected => continue,
                Ok(preview) => {
                    view = Some(preview);
                    break;
                }
                Err(OciError::DeletionVerificationFailed { .. }) => continue,
                Err(error) => return Err(error.into()),
            }
        }
        let preview = view.ok_or("无法核实新建演练包")?;
        if !matches!(preview.visibility.as_str(), "public" | "private")
            || preview.versions != expected
            || preview.tags != expected
            || preview.untagged_versions != 0
        {
            return Err("包初始范围不符".into());
        }
        let info = to_value(&preview)?;
        let rows = info["versionsById"].as_object().ok_or("缺少版本")?;
        let marker = rows
            .iter()
            .find(|(_, tags)| **tags == json!([INITIAL_MARKER]))
            .ok_or("缺少唯一标记")?
            .0
            .parse::<u64>()?;
        let api = self.oci.github()?;
        let versions = api.version_page(1).await?.ok_or("无法核实标记版本")?;
        let row = versions
            .iter()
            .find(|v| v.id == marker)
            .ok_or("标记版本已变")?;
        let tags = row
            .metadata
            .as_ref()
            .and_then(|m| m.container.as_ref())
            .and_then(|c| c.tags.as_deref())
            .ok_or("缺少标记标签")?;
        if info["owner"]["type"] != "User"
            || versions.len() != expected
            || row.name != MARKER_DIGEST
            || row
                .created_at
                .as_deref()
                .and_then(timestamp::parse)
                .is_none()
            || tags != [INITIAL_MARKER]
            || !self.oci.manifests().has_initial_marker().await?
        {
            return Err("标记原文、摘要或归属不符".into());
        }
        let sha = var("GITHUB_SHA").or_else(|e| {
            if cfg!(feature = "test-ghcr") {
                Ok(String::new())
            } else {
                Err(e)
            }
        })?;
        Ok((
            json!({
                "kind": "nixcache-drill-ownership-v1", "operation": self.operation,
                "repository": var("GITHUB_REPOSITORY")?, "commit": sha,
                "run": self.run, "attempt": self.attempt, "repo": self.repo, "publicKey": self.key,
                "version": env!("CARGO_PKG_VERSION"), "markerId": marker,
                "markerDigest": row.name, "markerCreatedAt": row.created_at,
                "ownerId": info["owner"]["id"], "packageId": info["packageId"],
            }),
            preview.visibility,
        ))
    }

    pub async fn export(&self, paths: &[String]) -> Result<Vec<ExportedStorePath>> {
        eprintln!("演练阶段 upload");
        check_private_package(&self.oci).await?;
        let mut secret = NamedTempFile::new()?;
        secret.write_all(var("NIX_SIGNING_KEY")?.trim().as_bytes())?;
        let key = secret.path().to_str().ok_or("临时密钥路径无效")?;
        if NixCli.get_own_public_key(Some(key)).await.as_ref() != Some(&self.key) {
            return Err("测试公钥和私钥不匹配".into());
        }
        let config = ParallelExportConfig {
            // 特意串行上传共享正文，避免同一摘要并发首次上传。
            concurrency: 1,
            strict: true,
            signing_key_file: Some(key.into()),
            origin: Some(OriginMetadata {
                run_id: Some(self.run),
                run_attempt: Some(self.attempt),
                ..Default::default()
            }),
            ..Default::default()
        };
        let report = ParallelExporter::export_and_upload_paths(paths, &self.oci, &config).await?;
        if report.successful.len() != paths.len() || !report.failed.is_empty() {
            return Err("演练样本上传不完整".into());
        }
        Ok(report.successful)
    }
}

/// v13 会就地签名。只允许本次新建的空目录作为 Store，所有样本都由固定表达式产生。
pub fn samples(expression: &str) -> Result<Vec<String>> {
    eprintln!("演练阶段 samples");
    let remote = var("NIX_REMOTE")?;
    let root = remote
        .strip_prefix("local?root=")
        .ok_or("仅允许临时 Store")?;
    let path = Path::new(root);
    if !path.is_absolute()
        || canonicalize(path)? != path
        || root.contains(['&', '?', '%', '#'])
        || read_dir(path)?.next().is_some()
    {
        return Err("需要独立空 Store".into());
    }
    let output = Command::new("nix")
        .args(["eval", "--offline", "--json", "--expr", expression])
        .output()?;
    if !output.status.success() {
        return Err("无法生成演练样本".into());
    }
    Ok(from_slice(&output.stdout)?)
}
