//! 补建路径清单后先交接密封计划，生产入口只能由另一条命令有条件地创建。
use std::{
    collections::{BTreeMap, BTreeSet},
    env::var,
    fs::read_to_string,
    io::Write,
    path::Path,
    sync::Arc,
};

use futures_util::{StreamExt, TryStreamExt, stream};
use nixcache_core::{
    CacheIndexRoot, NarDigest, StoreHash, UploadLedger, retention::SignedFingerprint,
    signature::verify_signature,
};
use nixcache_ghcr::{GitHubPackageVersion as Row, client::SCHEDULING, manifest::INITIAL_MARKER};
use serde::{Deserialize, Serialize};
use serde_json::{Value, from_slice, from_str, json, to_vec};
use tempfile::NamedTempFile;
use zeroize::Zeroizing;

use super::{
    super::{dependencies, inventory, is_probe, renew, verify_probe},
    Files, Manifests, Registry, Result, Source, TOOL_SHA, digest,
    legacy::{Group, Records},
    paused, require_complete,
};
use crate::{
    artifact::{Purpose, open_repair, open_round, seal_diagnostic},
    init::check_private_package,
    nix::signing::PathSigner,
    options::DEFAULT_BASELINE_TAG as TAG,
    production::{Entries, Production, isolated, publication_time, read_contents, write_shards},
    retention::tags,
    round::VERIFY_CONCURRENCY,
    snapshot::archives::verify_uploaded,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Link {
    pub(super) fingerprint: String,
    pub(super) manifest: Option<NarDigest>,
    pub(super) isolated: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Mapping {
    kind: String,
    pub(super) repo: String,
    pub(super) run: String,
    pub(super) attempt: String,
    workflow_sha: String,
    tool_sha: String,
    pub(super) backup_digest: String,
    pub(super) import_digest: String,
    pub(super) baseline_digest: String,
    pub(super) private_count: usize,
    renewed_at: String,
    backup: String,
    pub(super) paths: BTreeMap<StoreHash, Link>,
    archives: BTreeMap<NarDigest, Group>,
    pub(super) versions: BTreeMap<u64, Row>,
    pub(super) unowned: BTreeSet<u64>,
    journal: String,
    body: String,
}

impl Mapping {
    // 密文中保存原来源记录，提交和清理均须再次验签及重算分组，不能只比较数量。
    pub(super) fn validate(&self, kind: &str, source: &Source, key: &str) -> Result<Records> {
        if self.kind != kind
            || self.repo != source.verify()?
            || self.tool_sha != TOOL_SHA
            || self.workflow_sha != source.workflow_sha()?
            || self.run != source.source_run.to_string()
            || self.attempt != source.source_attempt.to_string()
            || self.backup_digest != digest(self.backup.as_bytes())
            || self.import_digest != digest(self.body.as_bytes())
            || kind == "plan" && self.baseline_digest != self.import_digest
            || self.private_count == 0
            || self.private_count != self.paths.len()
        {
            return Err("导入材料身份或范围不符".into());
        }
        let mut records = Records::read(&self.backup, &self.repo, key)?;
        if records.private.keys().ne(self.paths.keys())
            || records.groups.keys().ne(self.archives.keys())
        {
            return Err("导入未覆盖全部路径或归档".into());
        }
        for (archive, group) in &mut records.groups {
            let saved = &self.archives[archive];
            if let Some(row) = &saved.version {
                if self.versions.get(&row.id) != Some(row)
                    || row.name != group.manifest_digest.as_str()
                {
                    return Err("映射版本不属于原枚举".into());
                }
                group.version = Some(row.clone());
            }
            if saved != group {
                return Err("共享归档的迁移映射不完整".into());
            }
        }
        check_uploads(&records.groups, &self.journal, true)?;
        Ok(records)
    }

    pub(super) fn verify_import(
        &self,
        records: &Records,
        entries: &Entries,
        ledger: &UploadLedger,
    ) -> Result<()> {
        let hidden = isolated(entries, ledger)?;
        if ledger.rebuilt_at.as_ref() != Some(&self.renewed_at)
            || ledger.updated != self.renewed_at
            || entries.len() + ledger.unverified.len() != self.private_count
            || ledger.missing_content.len() != ledger.unverified.len()
            || ledger.uploads.values().any(|t| *t != self.renewed_at)
        {
            return Err("导入范围或统一续期不符".into());
        }
        for (hash, link) in &self.paths {
            let old = &records.private[hash];
            if link.isolated != hidden.contains(hash)
                || old.fingerprint().as_ref() != Some(&link.fingerprint)
                || link.manifest.is_none() != ledger.unverified.contains(hash)
                || link.manifest.is_none()
                    && ledger.missing_content.get(hash).is_none_or(|proof| {
                        proof.fingerprint != link.fingerprint
                            || !old.narinfo_meta.signatures.contains(&proof.signature)
                    })
            {
                return Err("旧路径与隔离记录不一致".into());
            }
            if let Some(expected) = &link.manifest {
                let actual = entries.get(hash).ok_or("已导入的路径缺失")?;
                if actual
                    .manifest
                    .as_ref()
                    .is_none_or(|m| m.digest != *expected)
                    || actual.nar_digest != old.nar_digest
                    || actual.narinfo_meta.file_size != old.narinfo_meta.file_size
                    || actual.added != old.added
                    || actual.origin != old.origin
                    || actual.system != old.system
                    || actual.fingerprint().as_ref() != Some(&link.fingerprint)
                {
                    return Err("已导入的清单、内容或来源不一致".into());
                }
            }
        }
        Ok(())
    }

    async fn recheck(&self, oci: &Registry, key: &str, records: &Records) -> Result<()> {
        let rows = oci.github()?.verified_versions().await?;
        let marker = oci.manifests().initial_marker_digest()?;
        if !rows
            .iter()
            .any(|row| row.name == marker && self.versions.get(&row.id) == Some(row))
        {
            return Err("初始化标记已改变".into());
        }
        let rows = rows.as_slice();
        stream::iter(&records.groups)
            .map(|(archive, group)| async move {
                if group.inspect(oci, archive, rows).await? != group.version {
                    return Err("提交前旧版本发生变化".into());
                }
                for hash in &group.paths {
                    if let Some(manifest) = &self.paths[hash].manifest
                        && !oci.paths().present(hash, archive, manifest, key).await?
                    {
                        return Err("提交前新清单失效".into());
                    }
                }
                let hash = group.paths.first().ok_or("缺少旧路径")?;
                if self.paths[hash].manifest.is_some() {
                    verify_uploaded(oci, &records.private[hash]).await?;
                }
                Result::Ok(())
            })
            .buffer_unordered(VERIFY_CONCURRENCY)
            .try_collect()
            .await
    }

    async fn readback(&self, oci: &Registry, key: &str, records: &Records) -> Result<()> {
        let published = Production::load(oci, key, None).await?;
        if published.digest() != self.import_digest {
            return Err("未找到原提交".into());
        }
        self.verify_import(records, &published.entries, &published.ledger)?;
        verify_probe(oci, &published).await?;
        check_private_package(oci).await?;
        self.check_index(oci).await
    }

    async fn check_index(&self, oci: &Registry) -> Result<()> {
        if oci
            .manifests()
            .get_with_digest(TAG)
            .await?
            .is_none_or(|(_, d)| d != self.import_digest)
        {
            return Err("生产入口不是原始导入提交".into());
        }
        Ok(())
    }

    // 中断时仅允许多出原计划的唯一提交。曾经解除过暂停，或后续任务新增版本都不能再写标记。
    async fn finish_pause(&self, oci: &Registry) -> Result<()> {
        let rows = oci.github()?.verified_versions().await?;
        if rows.len() != self.versions.len() + 1
            || rows.iter().any(|r| {
                if r.name == self.import_digest {
                    tags(r) != [TAG]
                } else {
                    self.versions.get(&r.id) != Some(r)
                }
            })
            || !paused(oci).await?
        {
            return Err("调度或发布历史发生变化".into());
        }
        self.check_index(oci).await?;
        oci.manifests().set_paused(false).await?;
        require_complete(oci).await
    }

    pub(super) fn rebind(mut self, output: &Path) -> Result<()> {
        let current = Source::current()?;
        self.run = current.source_run.to_string();
        self.attempt = current.source_attempt.to_string();
        self.workflow_sha = current.workflow_sha()?;
        self.kind = "mapping".into();
        self.seal(output)
    }

    fn seal(&self, output: &Path) -> Result<()> {
        seal_diagnostic(output, &to_vec(self)?)?;
        let isolated = self.paths.values().filter(|p| p.isolated).count();
        println!(
            "{}",
            json!({"paths":self.private_count, "archives":self.archives.len(),
                              "isolated":isolated,"archiveUploads":0,"unowned":self.unowned.len()})
        );
        Ok(())
    }
}

// 上传计量按请求体身份检查。日志缺少开始、结束或摘要均不能证明零重传。
fn check_uploads(
    groups: &BTreeMap<NarDigest, Group>,
    raw: &str,
    require_upload: bool,
) -> Result<()> {
    let mut seen = BTreeSet::new();
    let mut pending = BTreeSet::new();
    let mut initialized = false;
    for line in raw.lines() {
        let event: Value = from_str(line)?;
        let id = event["id"].as_str().unwrap_or_default();
        match event["event"].as_str() {
            Some("journal") if event["version"] == 1 => initialized = true,
            Some("begin") if initialized && !id.is_empty() && seen.insert(id.to_owned()) => {
                let object = NarDigest::parse(event["object"].as_str().ok_or("缺少上传摘要")?)?;
                if groups.contains_key(&object) {
                    return Err("已有正文被重新上传".into());
                }
                pending.insert(id.to_owned());
            }
            Some("end") if pending.remove(id) && event["body_bytes"].is_u64() => {}
            _ => return Err("上传日志不完整".into()),
        }
    }
    if !initialized || (require_upload && seen.is_empty()) || !pending.is_empty() {
        return Err("无法核实完整上传量".into());
    }
    Ok(())
}

async fn signer(key: &str) -> Result<PathSigner> {
    let raw = Zeroizing::new(var("NIX_SIGNING_KEY")?);
    let mut file = NamedTempFile::new()?;
    file.write_all(raw.as_bytes())?;
    let signer = PathSigner::load(file.path().to_str().ok_or("签名文件路径无效")?).await?;
    if signer.public_key != key {
        return Err("签名密钥与固定信任根不符".into());
    }
    Ok(signer)
}

// 旧库本来没有调度标签。中断后只允许继续本程序留下的暂停状态。
// 已完成调度或已失去生产标签的历史快照必须走独立重建，不能从旧备份重置。
async fn initial_state(oci: &Registry, rows: &[Row]) -> Result<bool> {
    let manifests = oci.manifests();
    if manifests.get(TAG).await?.is_some()
        || rows.iter().any(|r| tags(r).iter().any(|tag| tag == TAG))
    {
        return Err("拒绝覆盖已有入口".into());
    }
    let paused = Manifests::marker("rebuild-paused")?;
    let schedule = manifests.get(SCHEDULING).await?;
    if schedule.as_ref().is_some_and(|s| s != &paused)
        || schedule.is_some() != rows.iter().any(|r| tags(r).iter().any(|t| t == SCHEDULING))
    {
        return Err("原调度状态不符".into());
    }
    for row in rows.iter().filter(|r| tags(r).is_empty()) {
        let raw = manifests
            .get(&row.name)
            .await?
            .ok_or("无标签版本无法核实")?;
        let value: Value = from_str(&raw)?;
        if matches!(
            value["annotations"]["org.nixos.nixcache.managed"].as_str(),
            Some("global-index-v10" | "rebuild-complete")
        ) {
            return Err("存在已失去标签的历史入口".into());
        }
    }
    Ok(schedule.is_some())
}

pub(super) async fn prepare(
    source: &Source,
    oci: &Registry,
    key: &str,
    files: Files,
) -> Result<()> {
    if var("NIXCACHE_PRIVATE_METRICS")? != "true" || var("NIXCACHE_UPLOAD_JOURNAL")?.is_empty() {
        return Err("缺少导入计量".into());
    }
    let backup = read_to_string(&files.input)?;
    let mut records = Records::read(&backup, oci.repo(), key)?;
    let signer = signer(key).await?;
    check_private_package(oci).await?;
    let rows = oci.github()?.verified_versions().await?;
    let paused = initial_state(oci, &rows).await?;
    // 先验证全部原始 NAR。按压缩摘要去重，不能只验证旧签名或大小就补签绑定。
    let private = &records.private;
    let versions = rows.as_slice();
    let missing = stream::iter(&mut records.groups)
        .map(|(archive, group)| async move {
            group.version = group.inspect(oci, archive, versions).await?;
            let hash = group.paths.first().ok_or("缺少旧路径")?;
            match oci.blobs().head_size(archive).await? {
                Some(size) if size == group.size => {
                    verify_uploaded(oci, &private[hash]).await?;
                    Result::Ok(None)
                }
                Some(_) => Err("原始正文大小与清单冲突".into()),
                None => Ok(Some(&group.paths)),
            }
        })
        .buffer_unordered(VERIFY_CONCURRENCY)
        .try_collect::<Vec<_>>()
        .await?
        .into_iter()
        .flatten()
        .flatten()
        .cloned()
        .collect::<BTreeSet<_>>();
    if !private
        .iter()
        .any(|(hash, entry)| !missing.contains(hash) && is_probe(entry))
    {
        return Err("没有可供导入回读的独立探针".into());
    }
    if !paused {
        oci.manifests().set_paused(true).await?;
    }
    let mut verified = Vec::new();
    let mut paths = BTreeMap::new();
    let mut ledger = UploadLedger::new(
        oci.repo().into(),
        oci.authority().into(),
        publication_time(),
    );
    for (hash, entry) in records.private {
        if missing.contains(&hash) {
            // 旧 Nix 签名不覆盖压缩字段。正文确证缺失只能保留原证据，禁止补签。
            let fingerprint = entry.fingerprint().ok_or("缺少旧签名指纹")?;
            let signature = verify_signature(key, &fingerprint, &entry.narinfo_meta.signatures)
                .ok_or("原始签名失效")?;
            ledger.missing_content.insert(
                hash.clone(),
                SignedFingerprint {
                    fingerprint: fingerprint.clone(),
                    signature: signature.to_owned(),
                },
            );
            paths.insert(
                hash,
                Link {
                    fingerprint,
                    manifest: None,
                    isolated: true,
                },
            );
            continue;
        }
        verified.push((hash, entry));
    }
    // 每个路径只占用一个在途请求槽。先完成全量核实，所有受控清单回读成功后才准备索引。
    let signer = &signer;
    let entries = stream::iter(verified)
        .map(|(hash, mut entry)| async move {
            oci.paths()
                .publish(&mut entry, key, |msg| signer.sign(msg))
                .await?;
            Result::Ok((hash, Arc::new(entry)))
        })
        .buffer_unordered(VERIFY_CONCURRENCY)
        .try_collect::<Entries>()
        .await?;
    let before = inventory(oci).await?;
    ledger.unverified = missing;
    dependencies(&entries, &mut ledger).await?;
    for (hash, proof) in &ledger.official {
        if records
            .official
            .get(hash)
            .is_some_and(|old| old.verify() != proof.verify())
        {
            return Err("旧官方证明冲突".into());
        }
    }
    let hidden = isolated(&entries, &ledger)?;
    let now = publication_time();
    renew(&entries, &mut ledger, &hidden, now)?;
    for (hash, entry) in &entries {
        let proof = entry.manifest.as_ref().ok_or("缺少新清单")?;
        paths.insert(
            hash.clone(),
            Link {
                fingerprint: entry.fingerprint().ok_or("缺少原始签名指纹")?,
                manifest: Some(proof.digest.clone()),
                isolated: hidden.contains(hash),
            },
        );
    }
    let mut root = CacheIndexRoot::new(oci.repo(), oci.authority());
    let dirty = entries.keys().map(StoreHash::shard_id).collect();
    write_shards(oci, &mut root, entries, dirty, key.to_owned(), now).await?;
    let layer = oci.retention().write_ledger(&ledger).await?;
    let body = oci.indexes().prepare(TAG, &root, &layer).await?;
    check_private_package(oci).await?;
    let versions: BTreeMap<_, _> = oci
        .github()?
        .verified_versions()
        .await?
        .into_iter()
        .map(|row| (row.id, row))
        .collect();
    if rows.iter().any(|r| versions.get(&r.id) != Some(r))
        || before != inventory(oci).await?
        || oci.manifests().get(TAG).await?.is_some()
        || paths.values().any(|link| {
            link.manifest
                .as_ref()
                .is_some_and(|digest| !before.contains_key(digest))
        })
    {
        return Err("导入期间版本发生变化或枚举不完整".into());
    }
    let journal = read_to_string(var("NIXCACHE_UPLOAD_JOURNAL")?)?;
    check_uploads(&records.groups, &journal, true)?;
    // 无归属依据的原版本只记账，不因名称相似认领；已缺失的版本不推断 ID。
    let known: BTreeSet<_> = records
        .groups
        .values()
        .filter_map(|g| g.version.as_ref().map(|r| r.id))
        .collect();
    let unowned = rows
        .iter()
        .filter(|row| {
            !known.contains(&row.id)
                && !tags(row)
                    .iter()
                    .any(|t| t == INITIAL_MARKER || t == SCHEDULING)
                && !paths.values().any(|link| {
                    link.manifest
                        .as_ref()
                        .is_some_and(|d| d.as_str() == row.name)
                })
        })
        .map(|row| row.id)
        .collect();
    Mapping {
        kind: "plan".into(),
        repo: oci.repo().into(),
        run: source.source_run.to_string(),
        attempt: source.source_attempt.to_string(),
        workflow_sha: var("GITHUB_SHA")?,
        tool_sha: TOOL_SHA.into(),
        backup_digest: digest(backup.as_bytes()),
        import_digest: digest(body.as_bytes()),
        baseline_digest: digest(body.as_bytes()),
        private_count: paths.len(),
        renewed_at: ledger.updated,
        backup,
        paths,
        archives: records.groups,
        versions,
        unowned,
        journal,
        body,
    }
    .seal(&files.output)
}

pub(super) async fn commit(source: &Source, oci: &Registry, key: &str, files: Files) -> Result<()> {
    let bytes = open_round(&files.input, Purpose::Diagnostic, source.source_attempt)?;
    let mut plan: Mapping = from_slice(&bytes)?;
    let records = plan.validate("plan", source, key)?;
    check_private_package(oci).await?;
    let manifests = oci.manifests();
    let current = manifests.get_with_digest(TAG).await?;
    if current
        .as_ref()
        .is_some_and(|(_, digest)| *digest != plan.import_digest)
    {
        return Err("生产入口已改变，不能按旧备份重发".into());
    }
    if var("NIXCACHE_PRIVATE_METRICS")? != "true" {
        return Err("缺少提交计量".into());
    }
    let journal = var("NIXCACHE_UPLOAD_JOURNAL")?;
    check_uploads(&records.groups, &read_to_string(&journal)?, false)?;
    plan.recheck(oci, key, &records).await?;
    if current.is_none() {
        // 计划密封后可变状态或不可变层损坏都必须在切换前发现。
        let manifest = from_str(&plan.body)?;
        let (_, entries, ledger) = read_contents(oci, &manifest, TAG, Some(key)).await?;
        plan.verify_import(&records, &entries, &ledger)?;
        let rows = oci.github()?.verified_versions().await?;
        if rows.len() != plan.versions.len()
            || rows.iter().any(|r| plan.versions.get(&r.id) != Some(r))
            || !paused(oci).await?
            || manifests.get(TAG).await?.is_some()
        {
            return Err("提交前包状态已变动".into());
        }
        // 只发一次条件创建。响应丢失或标签冲突均须按预期摘要回读。
        let _ = oci.indexes().create(TAG, &plan.body).await;
    }
    plan.readback(oci, key, &records).await?;
    if paused(oci).await? {
        plan.finish_pause(oci).await?;
    }
    check_uploads(
        &records.groups,
        &read_to_string(&journal)?,
        current.is_none(),
    )?;
    plan.kind = "mapping".into();
    plan.seal(&files.output)
}

// 通常只读。仅当原条件提交步骤中断且确实仍处于原暂停状态时，才允许补齐最后的调度标记。
pub(super) async fn resume(
    source: &Source,
    oci: &Registry,
    key: &str,
    files: Files,
    recover_pause: bool,
) -> Result<()> {
    let bytes = open_repair(
        &files.input,
        Purpose::Diagnostic,
        source.source_run,
        source.source_attempt,
    )?;
    let plan: Mapping = from_slice(&bytes)?;
    let records = plan.validate("plan", source, key)?;
    check_private_package(oci).await?;
    let pending = paused(oci).await?;
    if pending && !recover_pause {
        return Err("只读接续不能解除暂停".into());
    }
    plan.check_index(oci).await?;
    plan.recheck(oci, key, &records).await?;
    plan.readback(oci, key, &records).await?;
    if pending {
        plan.finish_pause(oci).await?;
    } else {
        require_complete(oci).await?;
    }
    plan.rebind(&files.output)
}
