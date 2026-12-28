//! 只删除密封映射内、两端复核通过的旧版本 ID，绝不删除包或正文。
use std::{
    collections::BTreeSet,
    fs::rename,
    path::{Path, PathBuf},
    time::Duration,
};

use clap::Args;
use futures_util::{StreamExt, TryStreamExt, stream};
use nixcache_core::{NarDigest, StoreHash};
use nixcache_ghcr::{
    ContentDigest, GitHubPackageVersion as Row, GitHubPackagesClient, ReqwestTransport,
};
use serde::Serialize;
use serde_json::{from_slice, json, to_vec};
use tempfile::tempdir_in;
use tokio::time::{Instant, sleep_until};

use super::{
    Files, Registry, Result, Source, check_ready, digest,
    evidence::{authenticate, available, fresh},
    import::Mapping,
    legacy::Records,
    positive, require_complete,
};
use crate::{
    artifact::{Purpose, open_repair, seal_diagnostic},
    init::check_private_package,
    options::DEFAULT_BASELINE_TAG as TAG,
    production::Production,
    receipt::trust,
    round::{Plan, VERIFY_CONCURRENCY},
    snapshot::archives::verify_uploaded,
};

type Packages = GitHubPackagesClient<ReqwestTransport>;

// 按 Packages 一页的上限分批，首件单独确认。每个 ID 至少需精读和删除两个 API 请求，
// 每小时 600 次留给逐项处理，余量用于全量分页和身份检查。回环夹具不消耗线上额度。
const BATCH_SIZE: usize = 100;
const PACE: Duration = Duration::from_secs(12);
const DELETE_INTERVAL: Duration = if cfg!(feature = "test-ghcr") {
    Duration::ZERO
} else {
    PACE
};
// 托管作业六小时内还要编译和保存进度。首件加十批或四小时后交给同运行下一作业，
// 预留一小时给最后一批。超过硬期限按中断处理，绝不交接未经确认的进度。
const SEGMENT_LIMIT: usize = 1 + 10 * BATCH_SIZE;
const SEGMENT_WINDOW: Duration = Duration::from_secs(4 * 3600);
const CLEANUP_WINDOW: Duration = Duration::from_secs(5 * 3600);

// 以真实剩余 ID 核算整轮间隔，跨作业也按同一节奏预留。回环只免等待，仍按生产节奏核对。
fn enough_time(plan: &Plan, remaining: usize) -> Result<bool> {
    let gaps = u32::try_from(remaining.saturating_sub(1))?;
    Ok(available(plan)? > PACE * gaps)
}

#[derive(Args)]
pub(super) struct Request {
    #[command(flatten)]
    pub(super) source: Source,
    #[arg(long)]
    pub(super) mapping: PathBuf,
    #[arg(long)]
    pub(super) snapshot: PathBuf,
    #[arg(long)]
    pub(super) evidence: PathBuf,
    #[arg(long, value_parser = positive)]
    pub(super) verification_attempt: u64,
    #[arg(long)]
    progress: PathBuf,
    #[arg(long,value_parser=positive)]
    pub(super) evidence_id: u64,
    #[arg(long)]
    pub(super) proof: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    kind: &'static str,
    run: &'a str,
    attempt: &'a str,
    verification_attempt: u64,
    index_digest: &'a str,
    deleted: BTreeSet<u64>,
    absent: BTreeSet<u64>,
    pending: BTreeSet<u64>,
    remaining: BTreeSet<u64>,
    no_version: BTreeSet<NarDigest>,
    unowned: BTreeSet<u64>,
}

impl Progress<'_> {
    fn save(&self, path: &Path) -> Result<()> {
        // 同一清理作业内原子替换进度。中断后重试仍以远端全量枚举为准。
        let dir = tempdir_in(path.parent().ok_or("缺少进度目录")?)?;
        let temp = dir.path().join("progress.enc");
        seal_diagnostic(&temp, &to_vec(self)?)?;
        rename(temp, path)?;
        Ok(())
    }
}

struct Check<'a> {
    oci: &'a Registry,
    api: Packages,
    key: &'a str,
    records: &'a Records,
    plan: &'a Plan,
    mapping: &'a Mapping,
}

impl Check<'_> {
    async fn check_original(&self) -> Result<()> {
        let imported = ContentDigest::parse(&self.mapping.import_digest)?;
        let original = Production::load(self.oci, self.key, Some(&imported)).await?;
        self.mapping
            .verify_import(self.records, &original.entries, &original.ledger)?;
        let frozen = ContentDigest::parse(&self.plan.prepared.digest)?;
        self.coverage(&Production::load(self.oci, self.key, Some(&frozen)).await?)
    }

    // 原件不可变。导入时缺失正文的路径，只有同轮完整验收选中的清单可补足绑定。
    fn manifest(&self, hash: &StoreHash) -> Result<&NarDigest> {
        let link = &self.mapping.paths[hash];
        if let Some(digest) = &link.manifest {
            return Ok(digest);
        }
        if link.isolated
            && let Some(entry) = self.plan.prepared.selected.get(hash)
            && let Some(manifest) = &entry.manifest
        {
            return Ok(&manifest.digest);
        }
        Err("缺少已验收的修复清单".into())
    }

    // 新发布可以切换入口。必须证明仍保有冻结快照的历史和完整的已核实引用。
    fn coverage(&self, current: &Production) -> Result<()> {
        let frozen = &self.plan.prepared;
        if current.digest() != frozen.digest
            && !current
                .ledger
                .history
                .contains(&NarDigest::parse(&frozen.digest)?)
        {
            return Err("新索引不包含已验收的发布".into());
        }
        for (hash, entry) in &frozen.selected {
            if current.is_isolated(hash)
                || current
                    .entries
                    .get(hash)
                    .is_none_or(|actual| **actual != *entry)
            {
                return Err("当前索引与验收快照的引用发生变化".into());
            }
        }
        for (hash, link) in &self.mapping.paths {
            let entry = current.entries.get(hash).ok_or("缺少原私有路径")?;
            if current.is_isolated(hash)
                || entry.manifest.as_ref().map(|p| &p.digest) != Some(self.manifest(hash)?)
                || entry.fingerprint().as_ref() != Some(&link.fingerprint)
                || entry.nar_digest != self.records.private[hash].nar_digest
                || entry.narinfo_meta.file_size != self.records.private[hash].narinfo_meta.file_size
            {
                return Err("旧记录未获全量覆盖".into());
            }
        }
        Ok(())
    }

    async fn current(&self, current: &Production) -> Result<()> {
        require_complete(self.oci).await?;
        if self
            .oci
            .manifests()
            .get_with_digest(TAG)
            .await?
            .is_none_or(|(_, digest)| digest != current.digest())
        {
            return Err("核实期间暂停调度或入口切换".into());
        }
        Ok(())
    }

    async fn versions(&self) -> Result<Vec<Row>> {
        let mut rows = self.api.verified_versions().await?;
        rows.sort_unstable_by_key(|r| r.id);
        Ok(rows)
    }

    async fn confirm(&self, current: &Production, expected: &[Row]) -> Result<()> {
        check_private_package(self.oci).await?;
        if self.versions().await? != expected {
            return Err("包版本范围、身份或标签发生变化".into());
        }
        self.current(current).await
    }

    // 每个旧 ID 对应一份共享正文。逐一核实所有新路径的原始清单，再实读一次该正文。
    async fn verify_group(&self, current: &Production, archive: &NarDigest) -> Result<()> {
        let group = &self.records.groups[archive];
        for hash in &group.paths {
            let manifest = self.manifest(hash)?;
            if !self
                .oci
                .paths()
                .present(hash, archive, manifest, self.key)
                .await?
            {
                return Err("新版清单无法核实".into());
            }
        }
        let hash = group.paths.first().ok_or("归档无对应路径")?;
        verify_uploaded(self.oci, &current.entries[hash]).await?;
        Ok(())
    }

    async fn preflight(&self, current: &Production, rows: &[Row]) -> Result<Vec<(Row, NarDigest)>> {
        self.coverage(current)?;
        let marker = self.oci.manifests().initial_marker_digest()?;
        if !rows
            .iter()
            .any(|r| r.name == marker && self.mapping.versions.get(&r.id) == Some(r))
        {
            return Err("初始化标记已改变".into());
        }
        // 首次和重试都核对全部映射，包括此前已删除的旧版本和没有版本号的正文。
        let mut eligible = stream::iter(&self.records.groups)
            .map(|(archive, group)| async move {
                let actual = group.inspect(self.oci, archive, rows).await?;
                if actual.is_some() && actual != group.version
                    || group
                        .version
                        .as_ref()
                        .is_some_and(|old| rows.iter().any(|r| r.id == old.id && r != old))
                {
                    return Err("旧版本身份或标签发生变化".into());
                }
                self.verify_group(current, archive).await?;
                Result::Ok(actual.map(|row| (row, archive.clone())))
            })
            .buffer_unordered(VERIFY_CONCURRENCY)
            .try_filter_map(|item| async { Ok(item) })
            .try_collect::<Vec<_>>()
            .await?;
        self.confirm(current, rows).await?;
        eligible.sort_unstable_by_key(|(row, _)| row.id);
        Ok(eligible)
    }

    async fn delete(&self, path: &Path, verification_attempt: u64) -> Result<()> {
        let mut progress = Progress {
            kind: "progress",
            run: &self.mapping.run,
            attempt: &self.mapping.attempt,
            verification_attempt,
            index_digest: &self.plan.prepared.digest,
            deleted: BTreeSet::new(),
            absent: BTreeSet::new(),
            pending: BTreeSet::new(),
            remaining: self
                .records
                .groups
                .values()
                .filter_map(|g| g.version.as_ref().map(|r| r.id))
                .collect(),
            unowned: self.mapping.unowned.clone(),
            no_version: self
                .records
                .groups
                .iter()
                .filter(|(_, g)| g.version.is_none())
                .map(|(d, _)| d.clone())
                .collect(),
        };
        progress.save(path)?;
        let start = Instant::now();
        let deadline = start + CLEANUP_WINDOW;
        let limit = SEGMENT_LIMIT;
        #[cfg(feature = "test-ghcr")]
        let limit = match std::env::var("NIXCACHE_TEST_CLEANUP_LIMIT") {
            Ok(n) => limit.min(usize::try_from(positive(&n)?)?),
            Err(_) => limit,
        };
        check_ready(self.oci).await?;
        let current = Production::load(self.oci, self.key, None).await?;
        let mut rows = self.versions().await?;
        let eligible = self.preflight(&current, &rows).await?;
        fresh(self.plan)?;
        let now: BTreeSet<_> = eligible.iter().map(|(row, _)| row.id).collect();
        progress.absent = progress.remaining.difference(&now).copied().collect();
        progress.remaining = now;
        progress.save(path)?;

        let mut remaining = eligible.as_slice();
        let mut next = Instant::now();
        while !remaining.is_empty() {
            if !enough_time(self.plan, remaining.len())? {
                return Err("冻结窗口不足以处理剩余版本，须重新完整构建和验收".into());
            }
            let batch_size = if progress.deleted.is_empty() {
                1
            } else {
                BATCH_SIZE
            };
            let (batch, rest) = remaining.split_at(remaining.len().min(batch_size));
            // 上一次批后枚举同时确定下一批的完整范围。入口摘要固定，变化必须重新接续。
            for (row, archive) in batch {
                sleep_until(next).await;
                let group = &self.records.groups[archive];
                if group.inspect(self.oci, archive, &rows).await?.as_ref() != Some(row) {
                    return Err("旧版本归属失效".into());
                }
                self.verify_group(&current, archive).await?;
                self.current(&current).await?;
                fresh(self.plan)?;
                if Instant::now() >= deadline {
                    return Err("已达清理时间预算，请重新接续".into());
                }
                progress.pending.insert(row.id);
                progress.save(path)?;
                next = Instant::now() + DELETE_INTERVAL;
                if !self.api.delete_verified_version(row).await? {
                    return Err("删除时版本已消失，须重新枚举".into());
                }
                // 旧标签及摘要均应消失。只需重新核实本次删除可能影响的所有新引用和正文。
                group.inspect(self.oci, archive, &[]).await?;
                self.verify_group(&current, archive).await?;
            }
            rows.retain(|row| !progress.pending.contains(&row.id));
            self.confirm(&current, &rows).await?;
            fresh(self.plan)?;
            progress
                .remaining
                .retain(|id| !progress.pending.contains(id));
            progress.deleted.append(&mut progress.pending);
            progress.save(path)?;
            if progress.deleted.len() >= limit || start.elapsed() >= SEGMENT_WINDOW {
                break;
            }
            remaining = rest;
        }
        println!(
            "{}",
            json!({"deleted":progress.deleted.len(), "absent":progress.absent.len(),
            "remaining":progress.remaining.len(), "noVersion":progress.no_version.len(), "unowned":progress.unowned.len()})
        );
        Ok(())
    }
}

impl Request {
    pub(super) async fn run(self) -> Result<()> {
        let source = &self.source;
        let oci = source.registry()?;
        let key = trust(None).await?;
        let bytes = open_repair(
            &self.mapping,
            Purpose::Diagnostic,
            source.source_run,
            source.source_attempt,
        )?;
        let mapping: Mapping = from_slice(&bytes)?;
        let records = mapping.validate("mapping", source, &key)?;
        check_ready(&oci).await?;
        let plan = authenticate(&self, &oci, &key, &mapping).await?;
        let check = Check {
            oci: &oci,
            api: oci.github()?,
            key: &key,
            plan: &plan,
            mapping: &mapping,
            records: &records,
        };
        check.check_original().await?;
        check
            .delete(&self.progress, self.verification_attempt)
            .await
    }
}

// 原窗口不足时只恢复旧编号归属。没有删除授权，新证据必须由本轮构建、验收和本机实读产生。
pub(super) async fn rebuild(
    source: &Source,
    oci: &Registry,
    key: &str,
    files: Files,
    snapshot: &Path,
) -> Result<()> {
    let open =
        |file: &Path, purpose| open_repair(file, purpose, source.source_run, source.source_attempt);
    let mut mapping: Mapping = from_slice(&open(&files.input, Purpose::Diagnostic)?)?;
    let records = mapping.validate("mapping", source, key)?;
    let plan: Plan = from_slice(&open(snapshot, Purpose::Snapshot)?)?;
    if plan.round.run != source.source_run
        || plan.round.attempt != source.source_attempt
        || plan.round.repo != mapping.repo
        || plan.round.failed
        || plan.prepared.previous != mapping.baseline_digest
        || plan.prepared.digest != digest(plan.prepared.body.as_bytes())
    {
        return Err("无法关联原始验收快照与映射".into());
    }
    check_ready(oci).await?;
    let check = Check {
        oci,
        api: oci.github()?,
        key,
        records: &records,
        plan: &plan,
        mapping: &mapping,
    };
    check.check_original().await?;
    let current = Production::load(oci, key, None).await?;
    let rows = check.versions().await?;
    let remaining = check.preflight(&current, &rows).await?;
    if remaining.is_empty() || enough_time(&plan, remaining.len())? {
        return Err("没有剩余版本或原窗口仍足够".into());
    }
    mapping.baseline_digest = current.digest().to_owned();
    mapping.rebind(&files.output)
}
