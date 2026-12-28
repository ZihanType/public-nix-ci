//! 单台 Runner 的恢复演练。准备和事后核对持有样本信息，正式重建只收到目标、公钥与包权限。
#[path = "drill/shared.rs"]
mod shared;

use std::{
    collections::{BTreeMap, BTreeSet},
    env::{current_exe, var, var_os},
    fs::{File, copy, read_to_string},
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use nixcache::{init::check_private_package, nix::exporter::ExportedStorePath};
use nixcache_ghcr::{
    ContentDigest, GitHubPackageVersion as Version, GitHubPackagesClient, ReqwestTransport,
    client::{PATH_PREFIX, SCHEDULING},
    manifest::INITIAL_MARKER,
};
use ring::digest::{SHA256, digest};
use serde_json::{Result as JsonResult, Value, from_str, json, to_value, to_writer};
use shared::{Drill, Registry, Result, VISIBILITY, samples, version};
use tempfile::tempdir;
use tokio::time::sleep;

const INDEX: &str = "cache-index";
type Api = GitHubPackagesClient<ReqwestTransport>;
type Inventory = BTreeMap<String, Version>;

struct Index {
    digest: String,
    layers: Vec<String>,
    versions: Inventory,
}

async fn index(oci: &Registry, count: usize) -> Result<Index> {
    let indexes = oci.indexes();
    let (image, digest) = indexes
        .get_image_manifest(INDEX)
        .await?
        .ok_or("缺少演练索引")?;
    let root = indexes.decode_root_manifest(&image, INDEX).await?;
    let ledger = oci
        .retention()
        .read_ledger(&image)
        .await?
        .ok_or("缺少账本")?;
    if root.shards.iter().map(|s| s.entry_count).sum::<usize>() != count
        || ledger.uploads.len() != count
        || ledger.manifests.len() != count
        || !ledger.history.is_empty()
        || !ledger.unverified.is_empty()
        || !ledger.isolated.is_empty()
        || (count != 0
            && (ledger.rebuilt_at.as_ref() != Some(&ledger.updated)
                || ledger.uploads.values().any(|at| at != &ledger.updated)))
    {
        return Err("索引、账本或统一续期范围不符".into());
    }
    let versions = inventory(&oci.github()?).await?;
    let current = versions.get(&digest).ok_or("索引缺少版本 ID")?;
    // 初始化只有固定标记与索引。预备发布含新旧索引、两个调度标记、两条路径。
    // 恢复后只剩新索引、固定标记、两个调度标记以及三条路径。
    let total = if count == 0 { 2 } else { 7 };
    if versions.len() != total || tags(current)? != [INDEX] {
        return Err("恢复前后版本范围不符".into());
    }
    Ok(Index {
        digest,
        layers: image.layers.into_iter().map(|d| d.digest).collect(),
        versions,
    })
}

async fn inventory(api: &Api) -> Result<Inventory> {
    Ok(api
        .verified_versions()
        .await?
        .into_iter()
        .map(|v| (v.name.clone(), v))
        .collect())
}

fn tags(row: &Version) -> Result<&[String]> {
    row.metadata
        .as_ref()
        .and_then(|m| m.container.as_ref())
        .and_then(|c| c.tags.as_deref())
        .ok_or_else(|| "缺少标签列表".into())
}

async fn check_owner(drill: &Drill, owner: &Value) -> Result<()> {
    check_private_package(&drill.oci).await?;
    let info = to_value(drill.oci.deletion().preview_package().await?)?;
    let marker = owner["markerId"].to_string();
    if info["owner"]["id"] != owner["ownerId"]
        || info["packageId"] != owner["packageId"]
        || info["versionsById"][&marker] != json!([INITIAL_MARKER])
    {
        return Err("演练包归属发生变化".into());
    }
    Ok(())
}

/// 允许移除的恰好是两次发布产生的两份根清单及两种固定调度空标记。
/// 只允许按本次版本 ID 删除，每一步都核对包和全量版本，不直接删除任何层。
async fn remove_metadata(
    drill: &Drill,
    owner: &Value,
    initial: &Index,
    published: &Index,
    paths: &[ExportedStorePath],
) -> Result<Vec<Version>> {
    let oci = &drill.oci;
    let api = oci.github()?;
    let manifests = oci.manifests();
    let (marker, fixed) = manifests
        .get_with_digest(INITIAL_MARKER)
        .await?
        .ok_or("缺少标记")?;
    // 固定空清单只在唯一 managed 注解上有区别，按规范原文复算两个摘要。
    let scheduling = |kind: &str| {
        let body = marker.replace("\"initialized\"", &format!("\"{kind}\""));
        ContentDigest::from_bytes(body.as_bytes()).to_string()
    };
    let paused = scheduling("rebuild-paused");
    let complete = scheduling("rebuild-complete");
    let mut allowed = BTreeMap::from([
        (fixed.clone(), vec![INITIAL_MARKER.to_string()]),
        (initial.digest.clone(), vec![]),
        (published.digest.clone(), vec![INDEX.to_string()]),
        (paused.clone(), vec![]),
        (complete.clone(), vec![SCHEDULING.to_string()]),
    ]);
    for row in paths {
        let archive = &row.index_entry.nar_digest;
        let label = format!(
            "{PATH_PREFIX}{}-{}",
            row.store_hash,
            archive.trim_start_matches("sha256:")
        );
        if !oci
            .paths()
            .present(&row.store_hash, archive, &row.manifest_digest, &drill.key)
            .await?
        {
            return Err("样本清单绑定不符".into());
        }
        allowed.insert(row.manifest_digest.to_string(), vec![label]);
    }
    let mut expected = inventory(&api).await?;
    // 发布前的空索引因标签移交而成为无标签版本，但 ID 和创建时间必须保持原值。
    if initial.versions.iter().any(|(digest, prior)| {
        expected
            .get(digest)
            .is_none_or(|row| row.id != prior.id || row.created_at != prior.created_at)
    }) || published
        .versions
        .iter()
        .any(|(digest, row)| expected.get(digest) != Some(row))
        || expected.len() != allowed.len()
        || expected.len() != published.versions.len() + 1
    {
        return Err("出现额外版本或缺少样本".into());
    }
    for (digest, row) in &expected {
        if Some(tags(row)?) != allowed.get(digest).map(Vec::as_slice)
            || manifests.get(digest).await?.is_none()
        {
            return Err("摘要、版本或标签范围不符".into());
        }
    }
    let mut removed = Vec::new();
    eprintln!("演练阶段 delete");
    for digest in [&initial.digest, &published.digest, &paused, &complete] {
        check_owner(drill, owner).await?;
        if inventory(&api).await? != expected {
            return Err("演练版本已发生变化".into());
        }
        let row = expected.remove(digest).ok_or("受控版本缺失")?;
        if !api.delete_verified_version(&row).await? {
            return Err("未能确认原版本删除".into());
        }
        removed.push(row);
        // 只等待已提交删除在 Packages API 生效，绝不重放删除。
        let mut visible = false;
        for seconds in VISIBILITY {
            sleep(Duration::from_secs(seconds)).await;
            if inventory(&api).await? == expected && manifests.get(digest).await?.is_none() {
                visible = true;
                break;
            }
        }
        if !visible {
            return Err("删除后的版本清单不符".into());
        }
    }
    check_owner(drill, owner).await?;
    eprintln!("演练阶段 empty");
    for name in [INDEX, SCHEDULING] {
        if manifests.get(name).await?.is_some() {
            return Err("仍有可变入口".into());
        }
    }
    if inventory(&api).await? != expected {
        return Err("待恢复包不再只含路径与初始化标记".into());
    }
    Ok(removed)
}

/// 两次均使用从未改动的 CLI，空目录中没有 Nix、Store、旧账本、配置、缓存或签名密钥。
fn cli(drill: &Drill, args: &[&str]) -> Result<(String, u128, Vec<Value>)> {
    let root = tempdir()?;
    let log = root.path().join("operations");
    let mut command = Command::new(current_exe()?.with_file_name("nixcache"));
    command
        .env_clear()
        .current_dir(root.path())
        .env("HOME", root.path())
        .env("PATH", root.path())
        .env("NIXCACHE_PUBLIC_KEY", &drill.key)
        .env("NIXCACHE_REPO", &drill.repo)
        .env("GH_TOKEN", var("GH_TOKEN")?)
        .env("NIXCACHE_OPERATIONS", &log);
    #[cfg(feature = "test-ghcr")]
    command.env("NIXCACHE_TEST_GHCR_PORT", var("NIXCACHE_TEST_GHCR_PORT")?);
    let start = Instant::now();
    let output = command.args(args).output()?;
    let elapsed = start.elapsed().as_millis();
    if !output.status.success() || !output.stderr.is_empty() {
        if log.is_file() {
            copy(&log, "failed-cli")?;
        }
        return Err(format!("正式工具执行失败或计量不完整，阶段 {}", args[0]).into());
    }
    let events = read_to_string(log)?
        .lines()
        .map(from_str)
        .collect::<JsonResult<_>>()?;
    Ok((String::from_utf8(output.stdout)?, elapsed, events))
}

fn report(raw: &str, paths: usize) -> Result<Value> {
    let actual: Value = from_str(raw)?;
    // 第一次为初始化标记、空索引、两条路径和暂停标记；第二次为三条路径及两个标记。
    if actual
        != json!({
            "versions": 5, "archives": 2, "invalidArchives": 0, "invalidManifests": 0,
            "conflicts": 0, "paths": paths, "official": 0, "unresolved": 0, "isolated": 0,
            "probeVerified": true
        })
    {
        return Err("重建范围或探针结论异常".into());
    }
    Ok(actual)
}

/// 以工具的资源名散列核对 HTTP 实读，禁止恢复时引用旧元数据或下载普通正文。
fn audit(
    events: &[Value],
    old: &[String],
    current: &Index,
    probe: &str,
    shared: &str,
) -> Result<()> {
    let key = |name: &str| URL_SAFE_NO_PAD.encode(digest(&SHA256, name.as_bytes()));
    let downloaded: BTreeSet<_> = events
        .iter()
        .filter(|v| v["kind"] == "download")
        .filter_map(|v| v["key"].as_str())
        .collect();
    let expected = current
        .layers
        .iter()
        .map(|s| key(s))
        .chain([key(probe)])
        .collect::<BTreeSet<_>>();
    if downloaded != expected.iter().map(String::as_str).collect()
        || old.iter().any(|s| downloaded.contains(key(s).as_str()))
        || ![probe, shared].iter().all(|s| {
            events
                .iter()
                .any(|v| v["kind"] == "head" && v["key"] == key(s) && v["status"] == 200)
        })
        || !events
            .iter()
            .any(|v| v["kind"] == "download" && v["key"] == key(probe) && v["status"] == 200)
    {
        return Err("旧层、正文或探针的下载记录不符".into());
    }
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    if version() {
        return Ok(());
    }
    if var_os("NIXCACHE_METADATA_CACHE_DIR").is_some() {
        return Err("演练不允许复用本机元数据缓存".into());
    }
    let drill = Drill::open("rebuild")?;
    let samples = samples(
        r#"[
        (builtins.toFile "nixcache-probe" "independent recovery probe")
        (builtins.toFile "obsolete" "same archive")
        (builtins.toFile "cancelled" "same archive")
    ]"#,
    )?;
    let owner = drill.init(Path::new("ownership.json")).await?;
    eprintln!("演练阶段 initial");
    let initial = index(&drill.oci, 0).await?;
    let mut paths = drill.export(&samples[..2]).await?;
    eprintln!("演练阶段 publish");
    report(&cli(&drill, &["rebuild-index"])?.0, 2)?;
    eprintln!("演练阶段 snapshot");
    let published = index(&drill.oci, 2).await?;
    // 模拟取消的上传。它与旧目标引用同一正文，却不曾进入任何索引。
    paths.extend(drill.export(&samples[2..]).await?);
    let archive = |name: &str| {
        paths
            .iter()
            .find(|row| row.index_entry.name == name)
            .map(|row| row.index_entry.nar_digest.as_str())
            .ok_or("样本缺失")
    };
    let probe = archive("nixcache-probe")?;
    let shared = archive("obsolete")?;
    if archive("cancelled")? != shared || probe == shared {
        return Err("正文共享关系不符".into());
    }
    eprintln!("演练阶段 scope-delete");
    let removed = remove_metadata(&drill, &owner, &initial, &published, &paths).await?;
    // 重建产生的 added 为整秒，必须与前一版分开，避免同字节分片影响旧层访问判定。
    sleep(Duration::from_secs(1)).await;
    eprintln!("演练阶段 rebuild");
    let (raw, elapsed, events) = cli(&drill, &["rebuild-index"])?;
    let result = report(&raw, 3)?;
    eprintln!("演练阶段 schedule");
    cli(&drill, &["check-scheduling"])?;
    eprintln!("演练阶段 audit");
    let current = index(&drill.oci, 3).await?;
    let old = [initial.layers, published.layers].concat();
    audit(&events, &old, &current, probe, shared)?;
    eprintln!("演练阶段 list");
    let (listed, _, _) = cli(
        &drill,
        &["list", "--non-interactive", "--all", "--format", "paths"],
    )?;
    if listed.lines().collect::<BTreeSet<_>>() != samples.iter().map(String::as_str).collect() {
        return Err("重建后的可读路径与原始样本不符".into());
    }
    check_owner(&drill, &owner).await?;
    to_writer(
        File::create_new("rebuild.json")?,
        &json!({
            "kind":"nixcache-drill-rebuild-v1", "operation":"rebuild", "ownership":owner,
            "report":result, "elapsedMs":elapsed, "removed":removed, "previousLayers":old,
            "index":current.digest, "layers":current.layers, "operations":events, "versions": current.versions,
            "probe":probe, "shared":shared, "paths":samples,
        }),
    )?;
    Ok(())
}
