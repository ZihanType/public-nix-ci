//! 按 v13.0.4 Saved 和 Published 核实备份。保留原始记录，绝不按当前日期过滤。
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::{self, Formatter},
    marker::PhantomData,
    result,
    sync::Arc,
};

use nixcache_core::{
    IndexEntry, NarDigest, StoreHash, UploadLedger,
    gc::RETENTION_DAYS,
    metadata::{OfficialEvidence, verified_content},
    retention::Isolation,
    signature::nix32,
    timestamp,
};
use nixcache_ghcr::{
    EMPTY_CONFIG_DIGEST, EMPTY_CONFIG_SIZE, GitHubPackageVersion as Row,
    OCI_IMAGE_CONFIG_MEDIA_TYPE, OCI_IMAGE_MANIFEST_MEDIA_TYPE,
};
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{Error, MapAccess, Visitor},
};
use serde_json::{from_str, json};
use time::Duration;

use super::{Registry, Result, digest, positive};
use crate::{
    production::{Proofs, isolated as affected, publication_time},
    retention::tags,
};

// 普通 Map 的 serde 实现会覆盖重复键，丢失旧路径、故障或签名冲突。
fn distinct<'de, K, V, D>(input: D) -> result::Result<BTreeMap<K, V>, D::Error>
where
    K: Deserialize<'de> + Ord,
    V: Deserialize<'de>,
    D: Deserializer<'de>,
{
    struct Rows<K, V>(PhantomData<(K, V)>);
    impl<'de, K: Deserialize<'de> + Ord, V: Deserialize<'de>> Visitor<'de> for Rows<K, V> {
        type Value = BTreeMap<K, V>;

        fn expecting(&self, f: &mut Formatter<'_>) -> fmt::Result {
            f.write_str("不重复的旧记录")
        }

        fn visit_map<A: MapAccess<'de>>(
            self,
            mut rows: A,
        ) -> result::Result<Self::Value, A::Error> {
            let mut items = BTreeMap::new();
            while let Some((key, value)) = rows.next_entry()? {
                if items.insert(key, value).is_some() {
                    return Err(A::Error::custom("旧记录重复"));
                }
            }
            Ok(items)
        }
    }
    input.deserialize_map(Rows(PhantomData))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    repo: String,
    public_key: String,
    #[serde(deserialize_with = "distinct")]
    paths: BTreeMap<StoreHash, Saved>,
    #[serde(default)]
    isolated: Vec<StoreHash>,
    #[serde(default, deserialize_with = "distinct")]
    faults: BTreeMap<NarDigest, Fault>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fault {
    blob_missing: bool,
    manifest_missing: bool,
    confirmed_at: i64,
    snapshot: Option<Snapshot>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    run: String,
    attempt: String,
    round: String,
    digest: String,
    frozen_at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
enum Saved {
    Private {
        published: Box<Published>,
        run_id: String,
        run_attempt: String,
    },
    Official {
        narinfo_meta: OfficialEvidence,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Published {
    entry: IndexEntry,
    manifest_digest: NarDigest,
    retained_at: i64,
    retain_until: i64,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Group {
    pub(super) manifest_digest: NarDigest,
    pub(super) size: u64,
    pub(super) paths: BTreeSet<StoreHash>,
    pub(super) version: Option<Row>,
}

impl Group {
    // 旧版只保留 managed 注解。两个描述符的空平台和空注解同样属于原始字节。
    fn manifest(&self, archive: &NarDigest) -> String {
        let mut value = json!({
            "schemaVersion": 2,
            "mediaType": OCI_IMAGE_MANIFEST_MEDIA_TYPE,
            "config": {"mediaType": OCI_IMAGE_CONFIG_MEDIA_TYPE, "digest": EMPTY_CONFIG_DIGEST,
                       "size": EMPTY_CONFIG_SIZE, "platform": null, "annotations": null},
            "layers": [{"mediaType": "application/vnd.nixcache.nar.v1", "digest": archive,
                        "size": self.size, "platform": null, "annotations": null}],
            "annotations": {"org.nixos.nixcache.managed": "nar-v1"}
        });
        value.sort_all_objects();
        value.to_string()
    }

    fn tag(archive: &NarDigest) -> String {
        format!("nixcache-nar-{}", archive.trim_start_matches("sha256:"))
    }

    // 两种寻址和 Packages 版本必须一致。缺失清单可以补建新引用，不能猜测旧 ID。
    pub(super) async fn inspect(
        &self,
        oci: &Registry,
        archive: &NarDigest,
        rows: &[Row],
    ) -> Result<Option<Row>> {
        let expected = self.manifest(archive);
        let name = self.manifest_digest.as_str();
        let tag = Self::tag(archive);
        let row = rows
            .iter()
            .find(|r| r.name == name || tags(r).contains(&tag));
        let manifests = oci.manifests();
        let by_tag = manifests.get(&tag).await?;
        let by_digest = manifests.get(name).await?;
        if digest(expected.as_bytes()) != name
            || by_tag != by_digest
            || by_tag.as_ref() != row.map(|_| &expected)
            || row.is_some_and(|r| {
                r.name != name
                    || tags(r) != [tag]
                    || r.created_at.as_deref().and_then(timestamp::parse).is_none()
            })
        {
            return Err("旧清单与旧版本归属不符".into());
        }
        Ok(row.cloned())
    }
}

pub(super) struct Records {
    pub(super) private: BTreeMap<StoreHash, IndexEntry>,
    pub(super) official: Proofs,
    pub(super) groups: BTreeMap<NarDigest, Group>,
}

impl Records {
    pub(super) fn read(raw: &str, repo: &str, key: &str) -> Result<Self> {
        let backup: Backup = from_str(raw)?;
        if backup.repo != repo || backup.public_key != key {
            return Err("备份目标或公钥错误".into());
        }
        let mut private = BTreeMap::new();
        let mut official = Proofs::new();
        let mut groups = BTreeMap::new();
        let mut identities = BTreeMap::new();
        let mut isolated = BTreeSet::new();
        for hash in backup.isolated {
            if !backup.paths.contains_key(&hash) || !isolated.insert(hash) {
                return Err("旧隔离范围不符".into());
            }
        }
        for (hash, saved) in backup.paths {
            match saved {
                Saved::Official { narinfo_meta } => {
                    if narinfo_meta
                        .verify()
                        .is_none_or(|(actual, _)| actual != hash)
                    {
                        return Err("官方签名错误".into());
                    }
                    official.insert(hash, narinfo_meta);
                }
                Saved::Private {
                    published,
                    run_id,
                    run_attempt,
                } => {
                    let Published {
                        entry,
                        manifest_digest,
                        retained_at,
                        retain_until,
                    } = *published;
                    let origin = entry.origin.as_ref().ok_or("缺少旧来源")?;
                    let added = timestamp::parse(&entry.added)
                        .ok_or("旧添加时间无效")?
                        .unix_timestamp();
                    let lifetime = Duration::days(RETENTION_DAYS as i64).whole_seconds();
                    let attempt = positive(&run_attempt)?;
                    if entry.manifest.is_some()
                        || origin.run_id != Some(positive(&run_id)?)
                        || origin.run_attempt.is_some_and(|n| n != attempt)
                        || added <= 0
                        || added > retained_at
                        || retained_at.checked_add(lifetime) != Some(retain_until)
                        || verified_content(&entry, key).is_none_or(|(actual, _)| actual != hash)
                    {
                        return Err("旧签名、来源或时间不符".into());
                    }
                    let size = entry.narinfo_meta.file_size.ok_or("缺少大小")?;
                    let identity = (entry.nar_size, nix32(&entry.narinfo_meta.nar_hash));
                    let archive = entry.nar_digest.clone();
                    let group = groups.entry(archive.clone()).or_insert_with(|| Group {
                        manifest_digest: manifest_digest.clone(),
                        size,
                        paths: BTreeSet::new(),
                        version: None,
                    });
                    if identities
                        .insert(archive, identity.clone())
                        .is_some_and(|prior| prior != identity)
                        || size != group.size
                        || manifest_digest != group.manifest_digest
                    {
                        return Err("共享正文的旧记录不一致".into());
                    }
                    group.paths.insert(hash.clone());
                    private.insert(hash, entry);
                }
            }
        }
        // 复现旧库 fault_dependents 的反向传递闭包，含共享、官方引用及多重故障。
        let mut ledger = UploadLedger::new(repo.into(), "ghcr.io".into(), publication_time());
        for (archive, fault) in backup.faults {
            let group = groups.get(&archive).ok_or("缺少原故障对应的路径")?;
            if !(fault.blob_missing || fault.manifest_missing)
                || fault.confirmed_at <= 0
                || !group.paths.is_subset(&isolated)
            {
                return Err("原故障依据不符".into());
            }
            ledger.isolated.extend(
                group
                    .paths
                    .iter()
                    .cloned()
                    .map(|hash| (hash, Isolation::Archive)),
            );
            if let Some(s) = fault.snapshot
                && (positive(&s.run)? == 0
                    || positive(&s.round)? > positive(&s.attempt)?
                    // v13.0.4 verification::check 仅接受无前缀的 64 位十六进制快照摘要。
                    || s.digest.len() != 64
                    || !s.digest.bytes().all(|b| b.is_ascii_hexdigit())
                    || s.frozen_at <= 0
                    || s.frozen_at > fault.confirmed_at)
            {
                return Err("原故障快照不符".into());
            }
        }
        ledger.official = official;
        let entries = private
            .iter()
            .map(|(hash, e)| (hash.clone(), Arc::new(e.clone())))
            .collect();
        if affected(&entries, &ledger)?
            .into_iter()
            .collect::<BTreeSet<_>>()
            != isolated
        {
            return Err("原隔离缺少匹配的故障或依赖依据".into());
        }
        Ok(Self {
            private,
            official: ledger.official,
            groups,
        })
    }
}
