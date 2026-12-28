//! 将虚构产物通过旧版导出器写成真实 nar-v1，再构造 v13.0.4 的备份记录。
#[path = "drill/shared.rs"]
mod shared;

use std::{collections::BTreeMap, env::args, fs::File, path::PathBuf};

use nixcache_core::{
    backup::{Fault, Saved},
    gc::RETENTION_DAYS,
    metadata::Published,
};
use serde_json::{json, to_writer};
use shared::{Drill, Result, samples, version};
use time::{Duration, UtcDateTime};

#[tokio::main]
async fn main() -> Result<()> {
    if version() {
        return Ok(());
    }
    let drill = Drill::open("migration")?;
    let name = PathBuf::from(args().nth(1).ok_or("缺备份输出文件")?);
    let backup = File::create_new(&name)?;
    let paths = samples(
        r#"
        let
          repaired = builtins.toFile "repaired" "restored";
          parent = builtins.toFile "parent" (builtins.toString repaired);
        in [
          (builtins.toFile "nixcache-probe" "pre-cutover probe")
          (builtins.toFile "obsolete" "shared content")
          (builtins.toFile "alternate" "shared content")
          repaired parent
        ]
    "#,
    )?;
    drill.init(&name.with_file_name("ownership.json")).await?;
    let exported = drill.export(&paths).await?;
    eprintln!("演练阶段 backup");
    let mut records = BTreeMap::new();
    let mut isolated = Vec::new();
    let mut faults = BTreeMap::new();
    let retained_at = UtcDateTime::now().unix_timestamp();
    let retain_until = retained_at + Duration::days(RETENTION_DAYS as i64).whole_seconds();
    for row in exported {
        let hash = row.store_hash;
        let entry = row.index_entry;
        let path = &entry.narinfo_meta.store_path;
        if path == &paths[3] || path == &paths[4] {
            isolated.push(hash.clone());
        }
        // 模拟隔离之后已经补回正文，旧记录尚未复核依赖方。
        if path == &paths[3] {
            faults.insert(
                entry.nar_digest.clone(),
                Fault {
                    blob_missing: true,
                    manifest_missing: false,
                    confirmed_at: retained_at,
                    snapshot: None,
                },
            );
        }
        let record = Saved::Private {
            run_id: drill.run.to_string(),
            run_attempt: drill.attempt.to_string(),
            published: Box::new(Published {
                entry,
                manifest_digest: row.manifest_digest,
                retained_at,
                retain_until,
            }),
        };
        if record.fingerprint(&hash, &drill.key).is_none() || records.insert(hash, record).is_some()
        {
            return Err("旧记录重复、签名或时间不符".into());
        }
    }
    if isolated.len() != 2 || faults.len() != 1 {
        return Err("演练隔离范围不符".into());
    }
    to_writer(
        backup,
        &json!({
            "repo": drill.repo, "public_key": drill.key, "paths": records,
            "isolated": isolated, "faults": faults,
        }),
    )?;
    Ok(())
}
