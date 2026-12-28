//! 本机证明必须来自两条已验签、带独立随机数的本轮探针。不能用可预测的公开标识代替实读。
use std::{env::var, fs::read, result, str::from_utf8};

use nixcache_core::{IndexEntry, signature::nix32, timestamp, validate_store_path};
use nixcache_ghcr::ZstdCodec;
use ring::hmac::{HMAC_SHA256, Key, verify};
use serde_json::{Value, from_slice, json};
use time::{Duration, UtcDateTime};
use zeroize::Zeroizing;

use super::{
    super::is_probe, Registry, Result, TOOL_SHA, WORKFLOW, cleanup::Request, digest, hex,
    import::Mapping, positive,
};
use crate::{
    artifact::{Purpose, open_repair},
    round::Plan,
    snapshot::Reason,
};

// 与本机脚本使用完全相同的顺序，两个支持的平台均须有本轮完整回执。
const SYSTEMS: [&str; 2] = ["x86_64-linux", "aarch64-darwin"];

pub(super) fn available(plan: &Plan) -> Result<Duration> {
    let frozen = UtcDateTime::from_unix_timestamp(plan.prepared.frozen_at)?;
    let now = UtcDateTime::now();
    // 与正式只读复验的 24 小时窗口一致，续做不能刷新首次冻结时刻。
    #[cfg(feature = "test-ghcr")]
    let now = match var("NIXCACHE_TEST_VERIFY_AT") {
        Ok(t) => now.max(UtcDateTime::from_unix_timestamp(t.parse()?)?),
        Err(_) => now,
    };
    if now < frozen {
        return Err("冻结时间无效".into());
    }
    Ok(Duration::DAY - (now - frozen))
}

pub(super) fn fresh(plan: &Plan) -> Result<()> {
    if !available(plan)?.is_positive() {
        return Err("迁移材料已过期".into());
    }
    Ok(())
}

// NAR 中每项含小端 u64 字节数及 8 字节对齐填充。这里只接受非可执行的单个普通文件。
fn field<'a>(raw: &mut &'a [u8]) -> Result<&'a [u8]> {
    let len = u64::from_le_bytes(raw.split_off(..8).ok_or("探针截断")?.try_into()?);
    let value = raw
        .split_off(..usize::try_from(len)?)
        .ok_or("探针长度无效")?;
    let padding = (8 - value.len() % 8) % 8;
    if raw
        .split_off(..padding)
        .is_none_or(|p| p.iter().any(|&c| c != 0))
    {
        return Err("探针填充无效".into());
    }
    Ok(value)
}

async fn body(oci: &Registry, entry: &IndexEntry, header: &str) -> Result<Zeroizing<String>> {
    if !is_probe(entry) {
        return Err("探针不是独立小归档".into());
    }
    let compressed = oci.blobs().get(&entry.nar_digest).await?;
    let raw = Zeroizing::new(ZstdCodec::decompress_limited(&compressed, entry.nar_size)?);
    if entry.narinfo_meta.file_size != Some(compressed.len() as u64)
        || raw.len() as u64 != entry.nar_size
        || nix32(&digest(&raw)) != nix32(&entry.narinfo_meta.nar_hash)
    {
        return Err("探针与已签署归档不符".into());
    }
    let mut nar = raw.as_slice();
    for marker in ["nix-archive-1", "(", "type", "regular", "contents"] {
        if field(&mut nar)? != marker.as_bytes() {
            return Err("探针 NAR 类型错误".into());
        }
    }
    let body = from_utf8(field(&mut nar)?)?;
    let nonce = body
        .strip_prefix(header)
        .and_then(|s| s.strip_suffix('\n'))
        .ok_or("探针来源错误")?;
    if !hex(nonce, 64) || field(&mut nar)? != b")" || !nar.is_empty() {
        return Err("探针正文错误".into());
    }
    Ok(Zeroizing::new(body.to_owned()))
}

pub(super) async fn authenticate(
    request: &Request,
    oci: &Registry,
    key: &str,
    mapping: &Mapping,
) -> Result<Plan> {
    let source = &request.source;
    let run = source.source_run;
    let attempt = source.source_attempt;
    let record = open_repair(
        &request.evidence,
        Purpose::Diagnostic,
        run,
        request.verification_attempt,
    )?;
    let evidence: Value = from_slice(&record)?;
    let snapshot = open_repair(&request.snapshot, Purpose::Snapshot, run, attempt)?;
    let plan: Plan = from_slice(&snapshot)?;
    let envelope: Value = from_slice(&snapshot)?;
    let round = &plan.round;
    let prepared = &plan.prepared;
    let sha = source.workflow_sha()?;
    let at = evidence["frozenAt"]
        .as_str()
        .and_then(timestamp::parse)
        .ok_or("无效冻结时间")?;
    fresh(&plan)?;
    if evidence["kind"] != "evidence"
        || evidence["operation"] != "migrate"
        || evidence["level"] != "full"
        || evidence["repository"] != var("GITHUB_REPOSITORY")?
        || evidence["sha"] != sha
        || evidence["workflow"] != WORKFLOW
        || evidence["branch"] != var("GITHUB_REF")?.trim_start_matches("refs/heads/")
        || evidence["drill"] != cfg!(feature = "test-ghcr")
        || evidence["nonce"] != var("CUTOVER_NONCE")?
        || evidence["version"] != env!("CARGO_PKG_VERSION")
        || evidence["toolSha"] != TOOL_SHA
        || evidence["publicKey"] != key
        || evidence["repo"] != mapping.repo
        || evidence["run"] != mapping.run
        || evidence["attempt"] != mapping.attempt
        || positive(evidence["verificationAttempt"].as_str().ok_or("缺少验收尝试")?)? != request.verification_attempt
        || evidence["backupDigest"] != mapping.backup_digest
        || evidence["importDigest"] != mapping.import_digest
        || evidence["baselineDigest"] != mapping.baseline_digest
        || evidence["privateCount"] != mapping.private_count
        || evidence["mappingDigest"] != digest(&read(&request.mapping)?)
        || evidence["snapshotDigest"] != digest(&read(&request.snapshot)?)
        || evidence["indexDigest"] != prepared.digest
        || at.unix_timestamp() != prepared.frozen_at
        || evidence["input"] != round.input
        || !hex(&sha, 40)
        // 主线工作流和配置仓分别固定。下方 submission 会核实每份认证回执中的同一输入。
        || !round.input.split_once('-').is_some_and(|(commit, lock)| hex(commit, 40) && hex(lock, 64))
        || round.repo != mapping.repo
        || round.run != run
        || round.attempt != attempt
        || round.failed
        || envelope["publisher"] != attempt
        || !matches!(plan.reason, Reason::Manual)
        || prepared.previous != mapping.baseline_digest
        || prepared.digest != digest(prepared.body.as_bytes())
        || prepared.digest == prepared.previous
        || round.receipts.len() != SYSTEMS.len()
        || plan.expected.len() != SYSTEMS.len()
        || plan.selection.len() != SYSTEMS.len()
        || evidence["probes"]
            .as_object()
            .is_none_or(|p| p.len() != SYSTEMS.len())
        || !hex(&request.proof, 64)
    {
        return Err("清理证据与同轮完整发布不一致".into());
    }
    let mut secret = Zeroizing::new(Vec::new());
    let mut previous = None;
    for system in SYSTEMS {
        let receipt = round.receipts.get(system).ok_or("缺少平台回执")?;
        let capture = round
            .submission(system, attempt, &receipt.body, key)?
            .capture;
        let path = capture.probe.as_ref().ok_or("缺少探针")?;
        let hash = validate_store_path(path)?;
        let selected = prepared.selected.get(&hash).ok_or("未发布探针")?;
        let manifest = &selected.manifest.as_ref().ok_or("无探针清单")?.digest;
        if !plan.expected.contains(system)
            || plan.selection.get(system) != Some(&attempt)
            || receipt.attempt != attempt
            || receipt.digest != digest(receipt.body.as_bytes())
            || capture.partial.is_some()
            || capture.roots.is_empty()
            || capture
                .roots
                .iter()
                .any(|p| p == path || !capture.runtime.contains(p))
            || capture
                .private
                .get(&hash)
                .is_none_or(|c| c.entry.fingerprint() != selected.fingerprint())
            || oci.paths().verify(selected, key)? != hash
            || selected.narinfo_meta.store_path != *path
            || evidence["probes"][system]
                != json!({"path":path, "archive":selected.nar_digest,
                "manifest":manifest, "size":selected.narinfo_meta.file_size})
            || !oci
                .paths()
                .present(&hash, &selected.nar_digest, manifest, key)
                .await?
        {
            return Err("探针或回执核验失败".into());
        }
        let text = body(oci, selected, &format!("{system} {run}.{attempt}\n")).await?;
        let nonce = text.lines().nth(1).ok_or("缺少随机值")?;
        if previous.as_deref() == Some(nonce) {
            return Err("两份探针随机值重复".into());
        }
        previous = Some(nonce.to_owned());
        secret.extend_from_slice(text.as_bytes());
    }
    let message = format!(
        "nixcache-cleanup-v1\n{}\n{}\n",
        request.evidence_id,
        digest(&read(&request.evidence)?)
    );
    let proof = (0..request.proof.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&request.proof[i..i + 2], 16))
        .collect::<result::Result<Vec<_>, _>>()?;
    verify(&Key::new(HMAC_SHA256, &secret), message.as_bytes(), &proof)
        .map_err(|_| "本机实读证明不符")?;
    Ok(plan)
}
