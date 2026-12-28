"""一次性程序的公开 CLI、密文和回环 GHCR 请求。只用隔离 Store 和临时密钥。"""
import base64
import hashlib
import hmac
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
from shutil import copyfile
import sys
from subprocess import run
from threading import Event, Lock
from unittest import main
from unittest.mock import patch
from urllib.parse import unquote

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(os.environ["TOOL_SRC"]) / "test"))
base = Path(__file__).resolve().parents[1]
flow = Path(os.environ.get("FLOW_SOURCE", base / "flow"))
# 回环没有外网传输，只给本地线程调度留三秒，远小于演练 CLI 的 90 秒总时限。
OVERLAP_SECONDS = 3


def fixture(name, folder):
    spec = spec_from_file_location(name, folder / "test.py")
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


drill = fixture("drill", Path(os.environ.get("DRILL_SOURCE", base / "drill")))


class Cutover(drill.DrillFixture):
    def setUp(self):
        super().setUp()
        self.env.update(GITHUB_ACTIONS="true", GITHUB_TOKEN="fixture", GITHUB_SHA="a" * 40,
                        GITHUB_WORKFLOW_SHA="a" * 40,
                        GITHUB_TRIGGERING_ACTOR="ZihanType", GITHUB_EVENT_NAME="workflow_dispatch",
                        GITHUB_REF="refs/heads/platform/11-verify", CUTOVER_OPERATION="migrate",
                        CUTOVER_NONCE=self.env["NIXCACHE_REPO"][-32:],
                        NIXCACHE_ARTIFACT_KEY=base64.b64encode(os.urandom(32)).decode(),
                        NIXCACHE_TOOL_SHA=os.environ["NIXCACHE_TOOL_SHA"])
        self.env["GITHUB_WORKFLOW_REF"] = ("ZihanType/public-nix-ci/.github/workflows/backup-nix-cache.yml@"
                                           + self.env["GITHUB_REF"])
        self.tool = Path(os.environ["NIXCACHE_TEST_BIN"]).resolve()
        self.cutover = Path(os.environ["RUNNER_TEMP"]).resolve() / "cutover/nixcache-cutover"
        for binary in (self.tool, self.cutover):
            self.assertIn("test-ghcr", self.command(binary, "--version"))
        self.plan = self.root / "plan.enc"
        self.mapping = self.root / "mapping.enc"
        self.flow = fixture("flow", flow).drill_workspace(self.root)

    def run_cli(self, *args, ok=True):
        out = self.command(self.cutover, *args, ok=ok)
        for marker in ("/nix/store/", "sha256:", "nixcache-drill-migration-", self.env["NIXCACHE_ARTIFACT_KEY"]):
            self.assertNotIn(marker, out)
        if ok and out:
            return json.loads(out)

    def test_open(self):
        self.env.update(CUTOVER_OPERATION="cleanup", CUTOVER_SOURCE_SHA="a" * 40)
        source, sealed, out = self.root / "source", self.root / "source.enc", self.root / "opened"
        source.write_bytes(os.urandom(32))
        self.command(self.tool, "artifact", "seal", "diagnostic", source, sealed)
        args = ("open-repair", "--source-run", "321", "--source-attempt", "1",
                "--purpose", "diagnostic", "--input", sealed, "--output", out)
        self.run_cli(*args, ok=False)
        self.env.update(GITHUB_RUN_ID="322")
        for name, other in (("NIXCACHE_REPO", "zihantype/public-nix-ci-private"),
                            ("GITHUB_REF", "refs/heads/main"),
                            ("GITHUB_EVENT_NAME", "push"),
                            ("GITHUB_RUN_ATTEMPT", "2"),
                            ("GITHUB_WORKFLOW_REF", "other/ci@refs/heads/main"),
                            ("GITHUB_ACTOR", "other"),
                            ("GITHUB_TRIGGERING_ACTOR", "other"),
                            ("CUTOVER_OPERATION", "migrate"),
                            ("CUTOVER_SOURCE_SHA", ""),
                            ("CUTOVER_NONCE", "production"),
                            ("NIXCACHE_PUBLIC_KEY", "drill-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY="),
                            ("NIXCACHE_PUBLIC_KEY", "drill-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=\n"),
                            ("NIXCACHE_UNSIGNED", "true"),
                            ("GITHUB_REPOSITORY", "other/ci")):
            original = dict(self.env)
            self.env[name] = other
            self.run_cli(*args, ok=False)
            self.assertFalse(out.exists())
            self.env = original
        self.run_cli(*args)
        self.assertEqual(out.read_bytes(), source.read_bytes())

    def setup_seed(self):
        self.seed()
        self.old = json.loads(self.backup.read_text())
        self.rows = {h: row["private"]["published"] for h, row in self.old["paths"].items()}
        self.archives = {row["entry"]["nar_digest"] for row in self.rows.values()}
        self.repo["Packages"].archive_puts.clear()
        self.repo["writes"].clear()
        self.repo["downloads"].clear()
        self.env.update(NIXCACHE_PRIVATE_METRICS="true", NIXCACHE_UPLOAD_JOURNAL=str(self.root / "upload.jsonl"))

    def prepare(self, ok=True):
        return self.run_cli("prepare", "--input", self.backup, "--output", self.plan, ok=ok)

    def read(self, path):
        dest = self.root / (path.name + ".json")
        self.command(self.tool, "artifact", "open", "diagnostic", path, dest)
        return json.loads(dest.read_text())

    def test_prepare(self):
        self.setup_seed()
        report = self.prepare()
        self.assertEqual(report["paths"], 5)
        self.assertEqual(report["isolated"], 0)
        self.assertEqual(report["archives"], 4)
        self.assertNotIn("cache-index", self.repo["tags"])
        self.assertEqual(sum(tag.startswith("nixcache-path-") for tag in self.repo["tags"]), 5)
        for digest in self.archives:
            self.assertEqual(self.repo["downloads"].count(digest), 1)
        self.assertTrue(self.archives.isdisjoint(self.repo["Packages"].archive_puts))
        self.assertNotIn(b"/nix/store/", self.plan.read_bytes())
        plan = self.read(self.plan)
        self.assertEqual(plan["kind"], "plan")
        self.assertEqual(plan["backupDigest"], "sha256:" + hashlib.sha256(self.backup.read_bytes()).hexdigest())
        self.assertEqual(plan["privateCount"], 5)
        self.assertEqual(set(plan["paths"]), set(self.rows))
        self.assertFalse(any(op == "DELETE" for op, _ in self.repo["writes"]))

    def assert_overlap(self, method, matches, action):
        # 只让首件等待到不同目标的请求抵达，重试同一件不能证明并发。
        package = self.repo["Packages"]
        lock, arrived = Lock(), Event()
        first = None
        completed = []

        def delay(handler):
            nonlocal first
            path = unquote(handler.path)
            if matches(path):
                with lock:
                    wait = first is None
                    if wait:
                        first = path
                    elif first != path:
                        arrived.set()
                if wait:
                    completed.append(arrived.wait(timeout=OVERLAP_SECONDS))
            package.dispatch(handler)

        with patch.object(package, "do_" + method, delay):
            action()
        self.assertEqual(completed, [True])

    def test_import_slow_archives_do_not_block_other_downloads(self):
        self.setup_seed()
        for action in (self.prepare, self.commit):
            self.assert_overlap("GET", lambda path: path.split("/")[-1] in self.archives, action)
        self.assertTrue(self.archives.isdisjoint(self.repo["Packages"].archive_puts))

    def test_import_slow_manifest_does_not_block_other_paths(self):
        self.setup_seed()
        self.assert_overlap("PUT", lambda path: "/manifests/nixcache-path-" in path, self.prepare)
        self.assertEqual(self.commit()["paths"], 5)
        self.assertTrue(self.archives.isdisjoint(self.repo["Packages"].archive_puts))

    def commit(self, ok=True):
        return self.run_cli("commit", "--input", self.plan, "--output", self.mapping, ok=ok)

    def lost_schedule_after_download(self):
        # 实读期间标记短暂消失。后续请求即使再次读到完整标记，也不能掩盖已观测到的缺失。
        package = self.repo["Packages"]
        self.repo["downloads"].clear()
        missing = True

        def get(handler):
            nonlocal missing
            if missing and self.repo["downloads"] and handler.path.endswith("/manifests/nixcache-scheduling"):
                missing = False
                return handler.reply(404)
            package.dispatch(handler)

        return patch.object(package, "do_GET", get)

    def test_resume_import_without_republishing(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        first = self.read(self.mapping)
        self.repo["writes"].clear()
        self.env.update(GITHUB_RUN_ID="322")
        for name in ("NIX_SIGNING_KEY", "NIXCACHE_PRIVATE_METRICS", "NIXCACHE_UPLOAD_JOURNAL"):
            del self.env[name]
        resumed = self.root / "resumed.enc"
        args = ("resume", "--source-run", "321", "--source-attempt", "1",
                "--input", self.plan, "--output", resumed)
        # 相同目标也不能跨工作流版本、使用映射替代计划、接受缺损正文或回退的入口。
        self.env["CUTOVER_SOURCE_SHA"] = "b" * 40
        self.run_cli(*args, ok=False)
        self.env.update(CUTOVER_SOURCE_SHA="a" * 40, GITHUB_SHA="c" * 40, GITHUB_WORKFLOW_SHA="c" * 40)
        self.run_cli(*args[:-3], self.mapping, *args[-2:], ok=False)
        digest = next(iter(self.archives))
        blob = self.repo["blobs"].pop(digest)
        self.run_cli(*args, ok=False)
        self.repo["blobs"][digest] = blob
        tags = self.repo["tags"]
        for tag in ("cache-index", "nixcache-scheduling"):
            previous = tags.pop(tag)
            self.run_cli(*args, ok=False)
            tags[tag] = previous
        with self.lost_schedule_after_download():
            self.run_cli(*args, ok=False)
        self.assertFalse(resumed.exists())
        self.run_cli(*args)
        self.assertEqual(self.read(resumed), {**first, "run": "322", "workflowSha": "c" * 40})
        self.assertFalse(self.repo["writes"])

    def test_resume_interrupted_import_does_not_republish(self):
        self.setup_seed()
        self.prepare()
        package = self.repo["Packages"]

        def interrupted(handler):
            if "cache-index" in self.repo["tags"] and handler.path.endswith("/manifests/cache-index"):
                return handler.reply(404)
            package.dispatch(handler)

        with patch.object(package, "do_GET", interrupted):
            self.commit(ok=False)
        self.assertFalse(self.mapping.exists())
        index = self.repo["tags"]["cache-index"]
        self.repo["writes"].clear()
        self.env.update(GITHUB_RUN_ID="322", CUTOVER_SOURCE_SHA="a" * 40)
        for name in ("NIX_SIGNING_KEY", "NIXCACHE_PRIVATE_METRICS", "NIXCACHE_UPLOAD_JOURNAL"):
            del self.env[name]
        args = ("resume", "--source-run", "321", "--source-attempt", "1",
                "--input", self.plan, "--output", self.mapping)
        self.run_cli(*args, ok=False)
        # 即使原步骤中断，发现其他标签也不得解除暂停。
        self.repo["tags"]["other"] = index
        self.run_cli(*args, "--recover-pause", ok=False)
        del self.repo["tags"]["other"]
        self.assertFalse(self.repo["writes"])
        self.run_cli(*args, "--recover-pause")
        self.assertEqual(self.read(self.mapping)["importDigest"], index)
        self.assertEqual(self.repo["writes"], [("PUT", self.repo["registry"] + "manifests/nixcache-scheduling")])

    def test_commit(self):
        self.setup_seed()
        # 旧账本已过期也要完整迁移，保留原添加时间，统一从导入时刻续期。
        for published in self.rows.values():
            published["entry"]["added"] = "2020-01-01T00:00:00Z"
            published.update(retained_at=1577836800, retain_until=1578096000)
        self.backup.write_text(json.dumps(self.old))
        self.prepare()
        self.repo["Packages"].failure = "lost-publication"
        self.commit()
        index = self.repo["tags"]["cache-index"]
        mapping = self.read(self.mapping)
        self.assertEqual(mapping["kind"], "mapping")
        self.assertEqual(mapping["importDigest"], index)
        self.assertEqual(mapping["privateCount"], len(self.rows))
        self.assertTrue(self.archives.isdisjoint(self.repo["Packages"].archive_puts))
        self.command(self.tool, "check-scheduling")
        self.mapping = self.root / "retry.enc"
        self.commit()
        self.assertEqual(mapping, self.read(self.mapping))
        self.assertEqual(sum(p.endswith("/manifests/cache-index") for _, p in self.repo["writes"]), 1)
        self.assertFalse(any(op == "DELETE" for op, _ in self.repo["writes"]))
        self.mapping = self.root / "refused.enc"
        self.repo["tags"]["cache-index"] = self.repo["tags"]["nixcache-initialized"]
        self.repo["writes"].clear()
        self.commit(ok=False)
        self.prepare(ok=False)
        self.assertFalse(self.mapping.exists())
        self.assertFalse(self.repo["writes"])

    def test_missing(self):
        self.setup_seed()
        damaged, = self.old["faults"]
        self.repo["blobs"].pop(damaged)
        # 旧故障依然存在。不补签缺失的正文，间接依赖也不能被提供。
        self.assertEqual(self.prepare()["isolated"], 2)
        self.assertEqual(self.commit()["isolated"], 2)
        mapping = self.read(self.mapping)
        self.assertEqual(set(self.old["isolated"]), {h for h, p in mapping["paths"].items() if p["isolated"]})
        child, = [h for h, r in self.rows.items() if r["entry"]["nar_digest"] == damaged]
        self.assertIsNone(mapping["paths"][child]["manifest"])
        self.assertFalse(any(t.startswith("nixcache-path-" + child) for t in self.repo["tags"]))
        self.assertTrue(self.archives.isdisjoint(self.repo["Packages"].archive_puts))
        (self.root / "mapping.enc.json").unlink()
        self.publish()
        self.cleanup(ok=False)
        self.assertFalse(self.repo["writes"])

    def test_original_fault_snapshot_must_match_v13_identity(self):
        self.setup_seed()
        fault, = self.old["faults"].values()
        snapshot = dict(run="123", attempt="2", round="1", frozen_at=fault["confirmed_at"], digest="invalid")
        fault["snapshot"] = snapshot
        self.backup.write_text(json.dumps(self.old))
        self.prepare(ok=False)
        self.assertFalse(self.repo["writes"])
        snapshot["digest"] = "a" * 64
        self.backup.write_text(json.dumps(self.old))
        self.prepare()
        self.commit()
        self.assertEqual(json.loads(self.read(self.mapping)["backup"])["faults"], self.old["faults"])

    def repair_missing(self, change):
        self.setup_seed()
        damaged, = self.old["faults"]
        self.repo["blobs"].pop(damaged)
        self.prepare()
        self.commit()
        current = self.repo["tags"]["cache-index"]
        del self.env["GITHUB_ACTIONS"]
        paths = {r["entry"]["name"]: r["entry"]["narinfo_meta"]["store_path"] for r in self.rows.values()}
        child = paths["repaired"]
        parent = paths["parent"]
        def visible():
            return set(self.command(self.tool, "list", "--all", "--format", "paths").splitlines())

        self.assertFalse({child, parent} & visible())
        self.assertEqual(self.env["NIX_REMOTE"], f"local?root={self.root}/writer")
        if change:
            # 保持路径相同，分别构造不同的真实 NAR 和引用，交给测试工具用临时密钥正常签署。
            if change == "content":
                other = paths["obsolete"]
                dest = self.root / "writer" / child[1:]
                dest.chmod(0o644)
                dest.write_bytes((self.root / "writer" / other[1:]).read_bytes())
                record = self.command("nix-store", "--dump-db", other).replace(other, child)
            else:
                record = self.command("nix-store", "--dump-db", child)
                self.assertTrue(record.endswith("\n0\n"))
                record = record[:-2] + "1\n" + paths["obsolete"] + "\n"
            run(["nix-store", "--load-db"], env=self.env, text=True, input=record, check=True)
        self.env.update(NIXCACHE_TEST_FAST_ZSTD="true")
        self.command(self.tool, "snapshot-fixture", "--path", child, "--signing-key-file", self.root / "secret",
                     ok=not change)
        if change:
            self.assertEqual(self.repo["tags"]["cache-index"], current)
            self.assertFalse({child, parent} & visible())
        else:
            self.assertTrue({child, parent} <= visible())
            self.assertNotIn(damaged, self.repo["blobs"])

    def test_missing_content_conflict(self):
        self.repair_missing("content")

    def test_missing_reference_conflict(self):
        self.repair_missing("references")

    def test_missing_recompressed(self):
        self.repair_missing(None)

    def test_cleanup_after_same_round_repair(self):
        self.setup_seed()
        damaged, = self.old["faults"]
        self.repo["blobs"].pop(damaged)
        self.assertEqual(self.prepare()["isolated"], 2)
        self.commit()
        # 沿用样本派生，在同轮实际捕获缺失的子路径。父路径不在本次构建中，仅间接恢复。
        self.flake = self.root / "repair"
        self.flake.mkdir()
        sample = (base / "drill/flake/flake.nix").read_text()
        (self.flake / "flake.nix").write_text(sample.replace('"rehearsal for ${system}\\n"', '"restored"')
                                            .replace('toFile "sample"', 'toFile "repaired"'))
        self.publish()
        self.assertIn(damaged, self.repo["blobs"])
        child, = [h for h, row in self.rows.items() if row["entry"]["nar_digest"] == damaged]
        tag = "nixcache-path-" + child + "-" + damaged[7:]
        manifest = self.repo["manifests"].pop(self.repo["tags"][tag])
        self.cleanup(ok=False)
        self.assertFalse(self.repo["writes"])
        self.repo["manifests"][self.repo["tags"][tag]] = manifest
        self.assertEqual(self.cleanup()["deleted"], 4)
        self.assertIn(damaged, self.repo["blobs"])

    def test_invalid_backup_or_registry_never_creates_an_entry(self):
        self.setup_seed()
        saved = self.backup.read_bytes()
        h = next(iter(self.rows))
        for update in (
                lambda d: d.update(repo="zihantype/public-nix-ci-private"),
                lambda d: d["paths"][h]["private"]["published"].update(retained_at=1),
                lambda d: d["paths"][h]["private"]["published"]["entry"]["narinfo_meta"].update(signatures=[]),
                lambda d: d.update(isolated=[h], faults={})):
            changed = json.loads(saved)
            update(changed)
            self.backup.write_text(json.dumps(changed))
            self.prepare(ok=False)
        self.backup.write_bytes(saved.replace(b'"paths":{', b'"paths":{"' + h.encode() + b'":' +
                                             json.dumps(self.old["paths"][h]).encode() + b',', 1))
        self.prepare(ok=False)
        self.backup.write_bytes(saved)
        for failure in ("missing-page", "public", "anonymous"):
            self.repo["Packages"].failure = failure
            self.prepare(ok=False)
        self.repo["Packages"].failure = None
        digest = next(iter(self.archives))
        old = self.repo["blobs"][digest]
        self.repo["blobs"][digest] = old[:-1] + bytes([old[-1] ^ 1])
        self.prepare(ok=False)
        self.assertFalse(self.plan.exists())
        self.assertFalse(self.repo["writes"])

    def test_v13_backup_includes_official_rows_and_omits_empty_faults(self):
        from finish_round import official_fixture
        self.setup_seed()
        # 复用工具仓的真实官方签名和文件夹具，只在隔离 Store 内导入。
        package = self.repo["Packages"]
        path, _, narinfo = official_fixture(lambda *args: self.command("nix", *args), package, self.env, self.root)
        fields = dict(line.split(": ", 1) for line in package.official[narinfo].decode().splitlines())
        meta = dict(store_path=path, nar_hash=fields["NarHash"], nar_size=int(fields["NarSize"]),
                    references=[], signature=fields["Sig"])
        official = {Path(path).name[:32]: {"official": {"narinfo_meta": meta}}}
        del self.old["faults"], self.old["isolated"]
        # 没有私有记录或无可用的独立探针时，不能先改调度状态才发现无法导入。
        for paths in (official, {h: row for h, row in self.old["paths"].items()
                                 if self.rows[h]["entry"]["name"] != "nixcache-probe"}):
            self.backup.write_text(json.dumps({**self.old, "paths": paths}))
            self.prepare(ok=False)
            self.assertFalse(self.repo["writes"])
        self.old["paths"].update(official)
        meta["nar_size"] += 1
        self.backup.write_text(json.dumps(self.old))
        self.prepare(ok=False)
        self.assertFalse(self.repo["writes"])
        meta["nar_size"] -= 1
        self.backup.write_text(json.dumps(self.old))
        self.assertEqual(self.prepare()["paths"], 5)
        self.commit()
        self.assertEqual(json.loads(self.read(self.mapping)["backup"]), self.old)
        self.assertTrue(self.archives.isdisjoint(package.archive_puts))

    def capture(self, system, input_id):
        # 用工作流实际的样本，原样登记 Nix 预演选定的派生及输出路径。
        from streaming import proxy
        env = self.env
        work = self.root / system
        work.mkdir()
        flake = getattr(self, "flake", base / "drill/flake")
        target = f"path:{flake}#ci.builds.{system}.sample.rehearsal"
        cmd = ("nix", "build", "--offline", "--no-update-lock-file", "--json", "--no-link", target)
        rows = json.loads(self.command(*cmd, "--dry-run"))
        selected, = rows
        path = selected["outputs"]["out"]
        self.assertTrue(path.endswith("-rehearsal-" + system))
        self.assertFalse((self.root / "writer" / Path(path).relative_to("/")).exists())
        targets, session, report, receipt = [work / n for n in ("targets", "session", "report", "receipt")]
        targets.write_text(json.dumps(dict(repo=env["NIXCACHE_REPO"], system=system, runId=env["GITHUB_RUN_ID"],
                                          runAttempt=env["GITHUB_RUN_ATTEMPT"], inputId=input_id, targets=rows)))
        env.update(NIXCACHE_INPUT_ID=input_id, NIXCACHE_SYSTEM=system)
        worker = dict(env, NIXCACHE_SIGNING_KEY_FILE=str(self.root / "secret"), RUNNER_NAME=system)
        with proxy(self.tool, worker, "--build-targets", targets, "--build-session", session):
            # macOS 的隔离 Store 不能执行构建器。等代理就绪后，按样本派生的唯一输入预置固定输出。
            source, = self.command("nix-store", "--query", "--references", selected["drvPath"]).splitlines()
            sample = work / ("rehearsal-" + system)
            sample.write_bytes((self.root / "writer" / Path(source).relative_to("/")).read_bytes())
            self.assertEqual(self.command("nix-store", "--add-fixed", "sha256", sample).strip(), path)
            report.write_text(self.command(*cmd))
            self.command(self.tool, "capture", "--build-session", session, "--build-json", report,
                         "--output-receipt", receipt)
        self.command(self.tool, "artifact", "seal", "receipt", receipt, self.root / f"receipt-{system}.enc")
        del env["NIXCACHE_INPUT_ID"], env["NIXCACHE_SYSTEM"]
        capture = json.loads(receipt.read_text())["capture"]
        self.assertEqual(capture["roots"], [path])
        self.assertCountEqual([item["path"] for item in capture["paths"]], [source, path, capture["probe"]])
        return (self.root / "writer" / Path(capture["probe"]).relative_to("/")).read_bytes()

    def publish(self):
        for name in ("NIXCACHE_PRIVATE_METRICS", "NIXCACHE_UPLOAD_JOURNAL", "NIX_SIGNING_KEY"):
            del self.env[name]
        systems = ("x86_64-linux", "aarch64-darwin")
        # 配置仓的提交和锁文件是独立输入，与固定工作流的公共提交不同。
        input_id = "b" * 40 + "-" + "0" * 64
        (self.root / "input").write_text(input_id)
        self.env.update(NIXCACHE_INPUT_ID_FILE=str(self.root / "input"))
        self.bodies = b"".join(self.capture(system, input_id) for system in systems)
        self.env.update(NIXCACHE_RECEIPT_ATTEMPTS=json.dumps(dict.fromkeys(systems, 1)),
                        NIXCACHE_EXPECT_SYSTEMS=",".join(systems))
        self.snapshot = self.root / "snapshot.enc"
        plan = self.root / "publication.enc"
        self.command(self.tool, "publication", "prepare", "--receipts-dir", self.root, "--output", plan,
                     "--reason", "manual", "--round", "1")
        self.command(self.tool, "publication", "commit", "--input", plan, "--output", self.snapshot, "--round", "1")
        self.command(self.tool, "snapshot", "verify", "--input", self.snapshot, "--round", "1")
        self.command(self.tool, "artifact", "open", "snapshot", self.snapshot, self.root / "snapshot.json")
        self.read(self.mapping)
        script = """
            import { readFileSync, writeFileSync } from 'node:fs'
            const {evidence} = await import(process.argv[1])
            const identity = {run:'321', attempt:'1', sha:process.env.GITHUB_SHA,
                              nonce:process.env.NIXCACHE_REPO.slice(-32)}
            const record = evidence({identity, publicKey:process.env.NIXCACHE_PUBLIC_KEY,
              plan:JSON.parse(readFileSync('snapshot.json')), mapping:JSON.parse(readFileSync('mapping.enc.json')),
              attachments:{mapping:readFileSync('mapping.enc'), snapshot:readFileSync('snapshot.enc')}})
            writeFileSync('evidence.json', JSON.stringify(record))
        """
        self.command("node", "--input-type=module", "-e", script, self.flow / "evidence.mjs")
        self.evidence = self.root / "evidence.enc"
        self.command(self.tool, "artifact", "seal", "diagnostic", self.root / "evidence.json", self.evidence)
        self.env.update(GITHUB_RUN_ID="322", CUTOVER_OPERATION="cleanup", CUTOVER_SOURCE_SHA="a" * 40)
        self.repo["writes"].clear()
        self.repo["downloads"].clear()
        self.progress = self.root / "progress.enc"

    def resume(self):
        # 正向路径必须通过用户侧脚本从两个空缓存重新下载。负向测试独立计算证明，便于隔离故障。
        fixture("flow", flow).mock_reader(self.root, self.env, self.tool)
        record = json.loads((self.root / "evidence.json").read_text())
        self.command("node", self.flow / "loopback.mjs", record["indexDigest"], "{}", "resume")
        request = json.loads((self.root / "dispatch").read_text())
        proof = request.pop("proof")
        self.assertEqual(request, dict(operation="cleanup", source_run="321", source_attempt="1", evidence_id="40"))
        for probe in record["probes"].values():
            self.assertEqual(self.repo["downloads"].count(probe["archive"]), 1)
        return proof

    def cleanup(self, ok=True, proof=None, run="321", attempt="1", evidence_id="40", verification="1"):
        digest = hashlib.sha256(self.evidence.read_bytes()).hexdigest()
        message = f"nixcache-cleanup-v1\n40\nsha256:{digest}\n".encode()
        proof = proof or hmac.digest(self.bodies, message, "sha256").hex()
        return self.run_cli("cleanup", "--source-run", run, "--source-attempt", attempt, "--mapping", self.mapping,
                            "--snapshot", self.snapshot, "--evidence", self.evidence, "--progress", self.progress.name,
                            "--evidence-id", evidence_id, "--proof", proof, "--verification-attempt", verification, ok=ok)

    def test_reverify_only_original_build(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        self.publish()
        original = json.loads((self.root / "evidence.json").read_text())
        self.env.update(GITHUB_RUN_ID="321", GITHUB_RUN_ATTEMPT="2", CUTOVER_OPERATION="migrate",
                        RUNNER_TEMP=str(self.root), GITHUB_OUTPUT=str(self.root / "github"),
                        PATH=str(self.root) + ":" + self.env["PATH"])
        (self.root / "nixcache").symlink_to(self.tool)
        self.command(self.tool, "snapshot", "verify", "--input", self.snapshot, "--round", "1")
        folder = self.root / "cutover"
        folder.mkdir()
        for file in (self.mapping, self.snapshot):
            copyfile(file, folder / file.name)
        self.command("node", self.flow / "cloud.mjs", "evidence")
        self.evidence = folder / "evidence.enc"
        self.assertEqual(self.read(self.evidence), {**original, "verificationAttempt": "2"})
        self.assertFalse(self.repo["writes"])
        self.env.update(GITHUB_RUN_ID="322", GITHUB_RUN_ATTEMPT="1", CUTOVER_OPERATION="cleanup")
        self.cleanup(ok=False)
        self.cleanup(ok=False, attempt="2", verification="2")
        self.assertFalse(self.repo["writes"])
        self.assertEqual(self.cleanup(verification="2")["remaining"], 0)

    def test_cleanup(self):
        self.setup_seed()
        owned = {self.repo["ids"][r["manifest_digest"]] for r in self.rows.values()}
        self.prepare()
        self.commit()
        self.publish()
        self.assertFalse(self.repo["writes"])
        proof = self.resume()
        self.assertFalse(self.repo["writes"])
        # 统计回环服务收到的分页和逐 ID 核对。首批单件试删，余下三件可以同批复核。
        pages, versions = [], []
        package = self.repo["Packages"]
        def count(handler):
            if "/versions?" in handler.path:
                pages.append(handler.path)
            if "/versions/" in handler.path:
                versions.append(unquote(handler.path))
            package.dispatch(handler)
        with patch.object(package, "do_GET", count):
            report = self.cleanup(proof=proof)
        self.assertEqual(report["deleted"], len(owned))
        self.assertEqual(report["remaining"], 0)
        writes = self.repo["writes"]
        self.assertEqual(len(writes), len(owned))
        self.assertEqual(set(writes), {("DELETE", f"{self.repo['api']}/versions/{i}") for i in owned})
        self.assertTrue(self.archives.issubset(self.repo["blobs"]))
        for archive in self.archives:
            # 首次全查及对应批次前后各一次，与其他批次的旧 ID 数量无关。
            self.assertEqual(self.repo["downloads"].count(archive), 3)
        self.assertCountEqual(versions, [path for op, path in writes])
        self.assertLessEqual(len(pages), 6)
        self.assertEqual(self.read(self.progress)["remaining"], [])

    def test_pause_inside_cleanup_batch(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        self.publish()
        package = self.repo["Packages"]
        def pause(handler):
            if len(self.repo["writes"]) == 2 and handler.path.endswith("/manifests/nixcache-scheduling"):
                # 批内首件后读到暂停，接着标签消失。两种状态都不允许发出第三次删除。
                paused, = [key for key, body in self.repo["manifests"].items() if b"rebuild-paused" in body]
                if self.repo["tags"].pop("nixcache-scheduling", None):
                    return handler.reply(200, self.repo["manifests"][paused])
            package.dispatch(handler)
        with patch.object(package, "do_GET", pause):
            self.cleanup(ok=False)
        self.assertEqual(len(self.repo["writes"]), 2)
        progress = self.read(self.progress)
        self.assertEqual(len(progress["deleted"]), 1)
        self.assertEqual(len(progress["pending"]), 1)
        self.assertEqual(len(progress["remaining"]), 3)

    def test_segments_continue_only_at_a_verified_batch_boundary(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        self.publish()
        # 工作流已另行核实仅生成数据变化，仍需和原始密文中的工作流版本一致。
        self.env.update(GITHUB_SHA="c" * 40, GITHUB_WORKFLOW_SHA="c" * 40, CUTOVER_SOURCE_SHA="c" * 40)
        self.cleanup(ok=False)
        self.assertFalse(self.repo["writes"])
        self.env["CUTOVER_SOURCE_SHA"] = "a" * 40
        self.env["NIXCACHE_TEST_CLEANUP_LIMIT"] = "1"
        report = self.cleanup()
        self.assertEqual((report["deleted"], report["remaining"]), (1, 3))
        first = self.read(self.progress)
        self.assertEqual(first["pending"], [])
        self.assertEqual(len(first["deleted"]), 1)
        self.progress = self.root / "continued.enc"
        del self.env["NIXCACHE_TEST_CLEANUP_LIMIT"]
        self.repo["downloads"].clear()
        report = self.cleanup()
        self.assertEqual((report["absent"], report["deleted"], report["remaining"]), (1, 3, 0))
        self.assertEqual(self.read(self.progress)["absent"], first["deleted"])
        self.assertTrue(self.archives.issubset(self.repo["downloads"]))
        self.assertEqual(len(self.repo["writes"]), 4)

    def test_cleanup_refuses_uncertain_coverage(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        self.publish()
        self.cleanup(ok=False, proof="0" * 64)
        self.cleanup(ok=False, run="320")
        self.cleanup(ok=False, attempt="2")
        self.cleanup(ok=False, evidence_id="41")
        frozen = json.loads((self.root / "snapshot.json").read_text())["prepared"]["frozen_at"]
        self.env["NIXCACHE_TEST_VERIFY_AT"] = str(frozen + 86400)
        self.cleanup(ok=False)
        del self.env["NIXCACHE_TEST_VERIFY_AT"]
        # 重新密封缺少一个平台的证据。即便可以取得两份探针原文，也不允许绕过云端覆盖。
        record = json.loads((self.root / "evidence.json").read_text())
        record["probes"].pop("aarch64-darwin")
        self.env["GITHUB_RUN_ID"] = "321"
        (self.root / "partial").write_text(json.dumps(record))
        good = self.evidence
        self.evidence = self.root / "partial.enc"
        self.command(self.tool, "artifact", "seal", "diagnostic", self.root / "partial", self.evidence)
        self.env["GITHUB_RUN_ID"] = "322"
        self.cleanup(ok=False)
        self.evidence = good
        # 回退到导入摘要。该版本仍然完整但不包含已验收快照，不能作为现行依据。
        tags = self.repo["tags"]
        # 一次性导入一定曾写入恢复调度的标记。标记失踪时不能沿用日常初始化默认值。
        schedule = tags.pop("nixcache-scheduling")
        self.cleanup(ok=False)
        tags["nixcache-scheduling"] = schedule
        with self.lost_schedule_after_download():
            self.cleanup(ok=False)
        self.assertFalse(self.repo["writes"])
        published = tags["cache-index"]
        tags["cache-index"] = record["importDigest"]
        self.cleanup(ok=False)
        tags["cache-index"] = published
        # 与新索引无关的历史路径换版也不能遗漏。
        digest = next(k for k in self.archives if sum(r["entry"]["nar_digest"] == k for r in self.rows.values()) > 1)
        archive = self.repo["blobs"][digest]
        self.repo["blobs"][digest] = archive[:-1] + bytes([archive[-1] ^ 1])
        self.cleanup(ok=False)
        self.repo["blobs"][digest] = archive
        path_tag = next(t for t in tags if t.startswith("nixcache-path-") and t.endswith(digest[7:]))
        manifest = self.repo["manifests"].pop(tags[path_tag])
        self.cleanup(ok=False)
        self.repo["manifests"][tags[path_tag]] = manifest
        old = tags["nixcache-nar-" + digest[7:]]
        tags["foreign"] = old
        self.cleanup(ok=False)
        tags.pop("foreign")
        self.repo["ids"][old] += 1000
        self.cleanup(ok=False)
        self.repo["ids"][old] -= 1000
        for failure in ("retag", "missing-page", "swap-versions"):
            self.repo["Packages"].failure = failure
            self.cleanup(ok=False)
        self.assertFalse(self.repo["writes"])

    def test_interrupted_cleanup(self):
        self.setup_seed()
        owned = {self.repo["ids"][r["manifest_digest"]] for r in self.rows.values()}
        self.prepare()
        self.commit()
        self.publish()
        self.repo["Packages"].failure = "lost-delete"
        self.cleanup(ok=False)
        first = self.read(self.progress)
        self.assertEqual(len(first["pending"]), 1)
        self.assertEqual(len(self.repo["writes"]), 1)
        self.repo["Packages"].failure = None
        self.env["GITHUB_RUN_ID"] = "323"
        self.progress = self.root / "resumed.enc"
        report = self.cleanup()
        self.assertEqual(report["absent"], 1)
        self.assertEqual(report["deleted"], len(owned)-1)
        self.assertEqual(self.read(self.progress)["absent"], first["pending"])
        self.assertEqual(len(self.repo["writes"]), len(owned))
        self.assertEqual(set(self.repo["writes"]), {("DELETE", f"{self.repo['api']}/versions/{i}") for i in owned})
        self.assertTrue(self.archives.issubset(self.repo["blobs"]))

    def test_insufficient_time_preserves_all_remaining_ids(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        self.publish()
        frozen = json.loads((self.root / "snapshot.json").read_text())["prepared"]["frozen_at"]
        # 距首次冻结的 24 小时上限只剩 10 秒，连两次删除间的 12 秒都不够。
        self.env["NIXCACHE_TEST_VERIFY_AT"] = str(frozen + 86400 - 10)
        self.cleanup(ok=False)
        self.assertFalse(self.repo["writes"])
        remaining = self.read(self.progress)
        self.assertEqual(len(remaining["remaining"]), 4)
        self.assertEqual(remaining["pending"], [])

    def test_expired_partial_cleanup_needs_new_publication(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        self.publish()
        self.env["NIXCACHE_TEST_CLEANUP_LIMIT"] = "1"
        self.assertEqual(self.cleanup()["remaining"], 3)
        self.repo["writes"].clear()
        old = json.loads((self.root / "mapping.enc.json").read_text())
        snapshot = json.loads((self.root / "snapshot.json").read_text())["prepared"]
        new = self.root / "new.enc"
        self.env.update(GITHUB_RUN_ID="323", CUTOVER_OPERATION="migrate")
        args = ("resume", "--source-run", "321", "--source-attempt", "1",
                "--input", self.mapping, "--output", new, "--snapshot", self.snapshot)
        # 原窗口足够时走本机立即接续，不允许改用另一次构建绕过实读。
        self.run_cli(*args, ok=False)
        self.env["NIXCACHE_TEST_VERIFY_AT"] = str(snapshot["frozen_at"] + 86400)
        self.run_cli(*args, "--recover-pause", ok=False)
        self.run_cli(*args[:-1], self.plan, ok=False)
        self.repo["tags"]["cache-index"] = old["importDigest"]
        self.run_cli(*args, ok=False)
        self.repo["tags"]["cache-index"] = snapshot["digest"]
        self.assertFalse(new.exists())
        self.run_cli(*args)
        self.assertEqual(self.read(new), {**old, "run":"323", "baselineDigest":snapshot["digest"]})
        self.assertFalse(self.repo["writes"])
        self.env["CUTOVER_OPERATION"] = "cleanup"
        self.cleanup(ok=False)
        self.assertFalse(self.repo["writes"])

    def test_unknown_legacy_versions_are_retained_after_an_index_change(self):
        self.setup_seed()
        # 一个旧版本有正文但标签/版本已不存在，另一个真实旧格式孤儿没有路径依据。
        missing = next(iter(self.archives))
        self.repo["Packages"].remove_manifest("nixcache-nar-" + missing[7:])
        exemplar = next(v for t, v in self.repo["tags"].items() if t.startswith("nixcache-nar-"))
        orphan = json.loads(self.repo["manifests"][exemplar])
        contents = b"unrelated object"
        digest = "sha256:" + hashlib.sha256(contents).hexdigest()
        orphan["layers"][0].update(digest=digest, size=len(contents))
        raw = json.dumps(orphan, separators=(",", ":"), sort_keys=True).encode()
        name = "sha256:" + hashlib.sha256(raw).hexdigest()
        self.repo["blobs"][digest] = contents
        self.repo["tags"]["nixcache-nar-" + digest[7:]] = name
        self.repo["manifests"][name] = raw
        orphan_id = self.repo["ids"][name] = max(self.repo["ids"].values()) + 1
        self.prepare()
        self.commit()
        self.publish()
        # 同一包新增无关路径，冻结旧映射仍在现行索引中，允许在全量复核后清理。
        index = self.repo["tags"]["cache-index"]
        added = self.root / "later"
        added.write_text("after")
        path = self.command("nix-store", "--add", added).strip()
        self.command(self.tool, "snapshot-fixture", "--path", path, "--signing-key-file", self.root / "secret")
        self.assertNotEqual(index, self.repo["tags"]["cache-index"])
        self.repo["writes"].clear()
        report = self.cleanup()
        self.assertEqual(report["deleted"], len(self.archives) - 1)
        self.assertEqual(report["noVersion"], 1)
        self.assertEqual(self.repo["ids"][name], orphan_id)
        progress = self.read(self.progress)
        self.assertIn(orphan_id, progress["unowned"])
        self.assertEqual(progress["noVersion"], [missing])
        self.assertEqual(self.repo["blobs"][digest], contents)

    def test_unsafe_replay_and_broken_accounting(self):
        self.setup_seed()
        self.prepare()
        journal = Path(self.env["NIXCACHE_UPLOAD_JOURNAL"])
        saved = journal.read_bytes()
        journal.write_bytes(saved + b'{"event":"begin","id":"unclosed"}\n')
        self.commit(ok=False)
        self.assertNotIn("cache-index", self.repo["tags"])
        journal.write_bytes(saved)
        self.commit()
        # 后续入口丢失时只能独立重建。旧导入不能借故重置调度或覆盖后续提交。
        self.repo["tags"].pop("cache-index")
        self.repo["writes"].clear()
        self.plan = self.root / "stale.enc"
        self.prepare(ok=False)
        self.assertFalse(self.repo["writes"])

    def test_refuse_before_any_import_writes(self):
        self.setup_seed()
        for name, value in (
                ("NIXCACHE_UNSIGNED", "true"),
                ("NIXCACHE_REPO", "zihantype/public-nix-ci-private"),
                ("NIXCACHE_REPO", self.env["NIXCACHE_REPO"].upper()),
                ("GITHUB_RUN_ATTEMPT", "2"),
                ("NIXCACHE_PRIVATE_METRICS", "false"),
                ("NIXCACHE_TOOL_SHA", "f" * 40)):
            saved = dict(self.env)
            self.env[name] = value
            self.prepare(ok=False)
            self.env = saved
        self.assertFalse(self.repo["writes"])
        self.assertFalse(self.plan.exists())

    def test_commit_retry_after_local_state_loss(self):
        self.setup_seed()
        self.prepare()
        self.commit()
        first = self.read(self.mapping)
        self.mapping = self.root / "recovered.enc"
        self.env["NIXCACHE_UPLOAD_JOURNAL"] = str(self.root / "new-upload.jsonl")
        del self.env["NIX_SIGNING_KEY"]
        self.repo["writes"].clear()
        self.commit()
        self.assertFalse(self.repo["writes"])
        self.assertEqual(self.read(self.mapping), first)


if __name__ == "__main__":
    main()
