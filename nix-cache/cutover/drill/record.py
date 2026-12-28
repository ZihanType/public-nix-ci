"""恢复退出后再独立核实本次身份并用正式附件工具密封，公开输出只含范围和结论。"""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def check(condition):
    if not condition:
        raise ValueError("恢复演练身份或范围不符")


def seal():
    env = os.environ
    repo = Path("target").read_text().strip()
    run, attempt = env["GITHUB_RUN_ID"], env["GITHUB_RUN_ATTEMPT"]
    check(re.fullmatch(r"[1-9][0-9]*", run) and re.fullmatch(r"[1-9][0-9]*", attempt))
    check(re.fullmatch(f"zihantype/nixcache-drill-rebuild-{run}-{attempt}-[0-9a-f]{{32}}", repo))
    check(env["GITHUB_REPOSITORY"] == "ZihanType/public-nix-ci")
    check(env["NIXCACHE_TOOL_SHA"] == "863b2a54be718463b17ce33ffba81374d0950936")
    check(re.fullmatch("[0-9a-f]{40}", env["GITHUB_SHA"]))
    check(not env.get("NIXCACHE_SYSTEM") and not env.get("NIXCACHE_INPUT_ID"))
    public = Path("public").read_text().strip()
    check(re.fullmatch(r"drill-1:[A-Za-z0-9+/]{43}=", public))

    binary = Path("bin/nixcache")
    audit = dict(kind="nixcache-drill-audit-v1", operation="rebuild", repo=repo,
                 repository=env["GITHUB_REPOSITORY"], commit=env["GITHUB_SHA"],
                 toolSha=env["NIXCACHE_TOOL_SHA"], run=int(run), attempt=int(attempt),
                 executableSha256=hashlib.sha256(binary.read_bytes()).hexdigest(), publicKey=public)
    if Path("ownership.json").is_file():
        owner = json.loads(Path("ownership.json").read_text())
        check(owner["kind"] == "nixcache-drill-ownership-v1" and owner["version"] == "14.0.0")
        check(all(owner[k] == audit[k] for k in ("repo", "operation", "repository", "commit",
                                                "run", "attempt", "publicKey")))
        check(all(type(owner[k]) is int and owner[k] > 0 for k in ("markerId", "ownerId", "packageId")))
        audit["ownership"] = owner

    # 中途失败也可留下本次随机目标供只读复核。缺包 ID 的意图记录不证明归属。
    failed = sys.argv[1:] == ["--failed"]
    check(failed or not sys.argv[1:])
    audit["passed"] = not failed
    if failed and Path("diagnostic.json").is_file():
        audit["diagnostic"] = json.loads(Path("diagnostic.json").read_text())
    if not failed:
        record = json.loads(Path("rebuild.json").read_text())
        check(record["kind"] == "nixcache-drill-rebuild-v1" and record["operation"] == "rebuild")
        check(record["ownership"] == audit["ownership"])
        check(len(record["removed"]) == 4 and len(record["paths"]) == 3)
        check(record["report"]["probeVerified"] is True and record["report"]["isolated"] == 0)
        check(record["report"]["archives"] == 2 and record["report"]["paths"] == 3)
        check(type(record["elapsedMs"]) is int and record["elapsedMs"] >= 0)
        audit["evidence"] = record

    with Path("audit.json").open("x") as file:
        json.dump(audit, file)
    subprocess.run([binary, "artifact", "seal", "diagnostic", "audit.json", "rebuild.enc"],
                   env=dict(env, NIXCACHE_REPO=repo), check=True, capture_output=True)
    if not failed:
        print(f"工具 v14.0.0 固定源码 {audit['toolSha']}。运行 {run}，尝试 {attempt}。")
        print("单台 Linux Runner 在无旧入口、历史版本及调度状态下恢复。"
              "仅提供公钥与包权限，未使用旧层、系统构建或导入材料。")
        print(f"3 条可读路径，2 份正文，1 个已下载验签探针，0 条隔离。重建耗时 {record['elapsedMs']} 毫秒。")


if __name__ == "__main__":
    try:
        seal()
    except Exception:
        sys.exit("不能核实或密封独立演练材料。")
