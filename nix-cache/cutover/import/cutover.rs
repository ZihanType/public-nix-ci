//! 生产入口和回环演练在编译时隔离。包名、公钥和工作流都不能由派发参数选择。
mod cleanup;
mod evidence;
mod import;
mod legacy;

use std::{env::var, error::Error, path::PathBuf, result};

use clap::{Args, Parser, Subcommand};
use nixcache_ghcr::{
    ContentDigest, RegistryCredentials, ReqwestTransport,
    client::{ManifestClient, SCHEDULING},
    create_tokio_reqwest_client,
};

use super::Registry;
use crate::{
    artifact::{self, Artifact, Purpose, open_repair, write_new},
    init::check_private_package,
    options::OciTargetArgs,
    receipt::trust,
};

type Result<T> = result::Result<T, Box<dyn Error>>;
type Manifests<'a> = ManifestClient<'a, ReqwestTransport>;
const TOOL_SHA: &str = env!("NIXCACHE_TOOL_SHA");
// 与工作流的生产固定值一致。回环包即使更换密钥名也禁止使用同一公钥。
const REPOSITORY: &str = "ZihanType/public-nix-ci";
const WORKFLOW: &str = ".github/workflows/backup-nix-cache.yml";
const PRODUCTION: &str = "zihantype/public-nix-ci-private";
const PUBLIC_KEY: &str = "zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=";
const VERSION: &str = if cfg!(feature = "test-ghcr") {
    "test-ghcr"
} else {
    TOOL_SHA
};

#[derive(Parser)]
#[command(version=VERSION)]
struct Cli {
    #[command(subcommand)]
    op: Command,
}

#[derive(Subcommand)]
enum Command {
    Prepare(Files),
    Commit(Files),
    Resume {
        #[command(flatten)]
        source: Source,
        #[command(flatten)]
        files: Files,
        #[arg(long)]
        recover_pause: bool,
        #[arg(long, conflicts_with = "recover_pause")]
        snapshot: Option<PathBuf>,
    },
    Cleanup(cleanup::Request),
    OpenRepair {
        #[command(flatten)]
        source: Source,
        #[arg(long, value_parser = positive)]
        verification_attempt: Option<u64>,
        #[arg(long)]
        purpose: Purpose,
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        output: PathBuf,
    },
}

#[derive(Args)]
struct Files {
    #[arg(long)]
    input: PathBuf,
    #[arg(long)]
    output: PathBuf,
}

#[derive(Args)]
struct Source {
    #[arg(long, value_parser = positive)]
    source_run: u64,
    #[arg(long, value_parser = positive)]
    source_attempt: u64,
}

fn positive(raw: &str) -> result::Result<u64, String> {
    let v = raw.parse::<u64>().map_err(|_| "运行编号无效")?;
    if v == 0 || raw != v.to_string() {
        return Err("运行编号无效".into());
    }
    Ok(v)
}

fn hex(raw: &str, n: usize) -> bool {
    raw.len() == n
        && raw
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn digest(raw: &[u8]) -> String {
    ContentDigest::from_bytes(raw).to_string()
}

// 导入暂停后每次都以同一份响应核对完整标记。缺失和未知内容都不能当作暂停或完成。
async fn paused(oci: &Registry) -> Result<bool> {
    let raw = oci
        .manifests()
        .get(SCHEDULING)
        .await?
        .ok_or("缺少调度标记")?;
    if raw == Manifests::marker("rebuild-complete")? {
        Ok(false)
    } else if raw == Manifests::marker("rebuild-paused")? {
        Ok(true)
    } else {
        Err("调度标记不符".into())
    }
}

async fn require_complete(oci: &Registry) -> Result<()> {
    if paused(oci).await? {
        return Err("导入后尚未恢复调度".into());
    }
    Ok(())
}

async fn check_ready(oci: &Registry) -> Result<()> {
    check_private_package(oci).await?;
    require_complete(oci).await
}

impl Source {
    fn current() -> Result<Self> {
        Ok(Self {
            source_run: positive(&var("GITHUB_RUN_ID")?)?,
            source_attempt: positive(&var("GITHUB_RUN_ATTEMPT")?)?,
        })
    }

    // 跨运行只认工作流从原运行及附件独立核实的 SHA，不能用清理时的主线顶端替代。
    fn workflow_sha(&self) -> Result<String> {
        let name = if self.source_run == Self::current()?.source_run {
            "GITHUB_SHA"
        } else {
            "CUTOVER_SOURCE_SHA"
        };
        Ok(var(name)?)
    }

    fn verify(&self) -> Result<String> {
        let repo = var("NIXCACHE_REPO")?;
        let nonce = var("CUTOVER_NONCE")?;
        let key = var("NIXCACHE_PUBLIC_KEY")?;
        let branch = if cfg!(feature = "test-ghcr") {
            let target = format!(
                "zihantype/nixcache-drill-migration-{}-{}-{nonce}",
                self.source_run, self.source_attempt
            );
            if repo != target
                || !hex(&nonce, 32)
                || key.trim() != key
                || key.split_once(':').map(|(_, pk)| pk)
                    == PUBLIC_KEY.split_once(':').map(|(_, pk)| pk)
            {
                return Err("隔离包或临时信任根错误".into());
            }
            "refs/heads/platform/11-verify"
        } else {
            if repo != PRODUCTION || key != PUBLIC_KEY || nonce != "production" {
                return Err("生产目标或固定信任根错误".into());
            }
            "refs/heads/main"
        };
        if var("GITHUB_ACTIONS")? != "true"
            || var("GITHUB_REPOSITORY")? != REPOSITORY
            || var("GITHUB_ACTOR")? != "ZihanType"
            || var("GITHUB_TRIGGERING_ACTOR")? != "ZihanType"
            || var("GITHUB_EVENT_NAME")? != "workflow_dispatch"
            || var("GITHUB_REF")? != branch
            || var("GITHUB_WORKFLOW_REF")? != format!("{REPOSITORY}/{WORKFLOW}@{branch}")
            || var("GITHUB_WORKFLOW_SHA")? != var("GITHUB_SHA")?
            || !hex(&var("GITHUB_SHA")?, 40)
            || !hex(&self.workflow_sha()?, 40)
            || Self::current()?.source_attempt != 1
            || self.source_attempt != 1
            || var("NIXCACHE_TOOL_SHA")? != TOOL_SHA
            || [
                "NIXCACHE_SYSTEM",
                "NIXCACHE_INPUT_ID",
                "NIXCACHE_METADATA_CACHE_DIR",
            ]
            .iter()
            .any(|name| var(name).is_ok_and(|s| !s.is_empty()))
        {
            return Err("迁移工作流来源或工具版本不符".into());
        }
        Ok(repo)
    }

    fn registry(&self) -> Result<Registry> {
        let (repo, registry) = OciTargetArgs {
            repo: Some(self.verify()?),
        }
        .resolve()?;
        // 不回退到本机凭据或交互登录。
        let token = var("GH_TOKEN").or_else(|_| var("GITHUB_TOKEN"))?;
        let credentials = RegistryCredentials::with_username(var("GITHUB_ACTOR")?, token);
        if !credentials.has_secret() {
            return Err("缺少本次权限".into());
        }
        Ok(create_tokio_reqwest_client(
            &registry,
            &repo,
            credentials,
            true,
            Default::default(),
        )?)
    }
}

pub async fn run() -> Result<()> {
    let op = Cli::parse().op;
    let operation = match op {
        Command::Prepare(_) | Command::Commit(_) | Command::Resume { .. } => "migrate",
        Command::OpenRepair { .. } | Command::Cleanup(_) => "cleanup",
    };
    if var("CUTOVER_OPERATION")? != operation {
        return Err("派发操作错误".into());
    }
    artifact::run(Artifact::CheckKey)?;
    match op {
        Command::OpenRepair {
            source,
            verification_attempt,
            purpose,
            input,
            output,
        } => {
            source.verify()?;
            trust(None).await?;
            if verification_attempt.is_some() && purpose != Purpose::Diagnostic {
                return Err("只有验收证据可以指定复验尝试".into());
            }
            let attempt = verification_attempt.unwrap_or(source.source_attempt);
            let body = open_repair(&input, purpose, source.source_run, attempt)?;
            write_new(&output, &body)
        }
        Command::Cleanup(request) => request.run().await,
        Command::Resume {
            source,
            files,
            recover_pause,
            snapshot,
        } => {
            let oci = source.registry()?;
            let key = trust(None).await?;
            if let Some(snapshot) = snapshot {
                cleanup::rebuild(&source, &oci, &key, files, &snapshot).await
            } else {
                import::resume(&source, &oci, &key, files, recover_pause).await
            }
        }
        Command::Commit(files) => {
            let source = Source::current()?;
            let oci = source.registry()?;
            import::commit(&source, &oci, &trust(None).await?, files).await
        }
        Command::Prepare(files) => {
            let source = Source::current()?;
            let oci = source.registry()?;
            import::prepare(&source, &oci, &trust(None).await?, files).await
        }
    }
}
