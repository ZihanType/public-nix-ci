"""只在 test-ghcr 回环服务及临时 Store 上核对隔离包。"""
import base64
import json
import os
from pathlib import Path
from subprocess import run
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from http.server import ThreadingHTTPServer
from unittest import TestCase, main
from unittest.mock import patch


class DrillFixture(TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name).resolve()
        self.bin = Path(os.environ["DRILL_BIN"]).resolve()
        self.env = dict(
            PATH=os.environ["PATH"], HOME=str(self.root), TMPDIR=str(self.root),
            NIX_USER_CONF_FILES="/dev/null",
            NIX_CONFIG="experimental-features = nix-command flakes\nsubstituters =\nmin-free = 0",
            NIX_REMOTE=f"local?root={self.root}/keys",
            NIXCACHE_REPO="zihantype/nixcache-drill-migration-321-1-" + "abcd" * 8,
            GITHUB_RUN_ID="321", GITHUB_RUN_ATTEMPT="1", GITHUB_ACTOR="ZihanType",
            GITHUB_REPOSITORY="ZihanType/public-nix-ci", GH_TOKEN="fixture", GITHUB_SHA="a" * 40,
        )
        (self.root / "writer").mkdir()
        self.backup = self.root / "backup.json"

        # 复用工具仓同一提交的 Registry 和 Packages 回环处理器，屏蔽原脚本的自动入口。
        tests = Path(os.environ["TOOL_SRC"]).resolve() / "test"
        source, sep, _ = (tests / "cache-e2e.py").read_text().partition("\nwith ThreadingHTTPServer(")
        self.assertTrue(sep)
        self.repo = {}
        with patch.object(sys, "path", [str(tests), *sys.path]), patch.object(sys, "argv", ["", "", "--drill"]):
            exec(source, self.repo)
        server = ThreadingHTTPServer(("127.0.0.1", 0), self.repo["Packages"])
        self.addCleanup(server.server_close)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.env["NIXCACHE_TEST_GHCR_PORT"] = str(server.server_port)
        self.target(self.env["NIXCACHE_REPO"])
        secret, public = self.root / "secret", self.root / "public"
        self.command("nix-store", "--generate-binary-cache-key", "drill-1", secret, public)
        self.env.update(NIX_REMOTE=f"local?root={self.root}/writer")
        self.env.update(NIX_SIGNING_KEY=secret.read_text().strip(), NIXCACHE_PUBLIC_KEY=public.read_text().strip())

    def target(self, repo):
        self.env["NIXCACHE_REPO"] = repo
        name = repo.split("/", 1)[1] + "/nix-cache"
        self.repo.update(name=name, repo=repo + "/nix-cache", registry=f"/v2/{repo}/nix-cache/",
                         api="/users/zihantype/packages/container/" + name)
        self.repo["package"].update(name=name)
        self.repo["package"]["owner"]["login"] = "ZihanType"

    def command(self, *args, ok=True):
        result = run(args, cwd=self.root, env=self.env, capture_output=True, text=True, timeout=90)
        self.assertEqual(result.returncode == 0, ok, (result.stdout, result.stderr))
        return result.stdout

    def seed(self, ok=True):
        binary = self.bin / "seed-v13"
        if self.command(binary, "--version").strip() != "test-ghcr":
            self.fail("禁止运行可访问真实包的构建")
        self.command(binary, self.backup, ok=ok)

    def make_private(self, runner, change=None):
        # 首次稳定识别空标记后，模拟所有者在 GitHub 把同一包改为私有。
        service = self.repo["Packages"]
        self.repo["visibility"] = "public"
        when_public = []
        def get(handler):
            if (self.repo["visibility"] == "public" and (self.root / "ownership.json").is_file()
                    and "/packages/container/" in handler.path):
                when_public.append((list(self.repo["tags"]), list(self.repo["blobs"].values())))
                if change:
                    change()
                self.repo["visibility"] = "private"
            service.dispatch(handler)
        with patch.object(service, "do_GET", get):
            runner(ok=change is None)
        self.assertEqual(when_public, [(["nixcache-initialized"], [b"{}"])])
        self.assertEqual(sum(path.endswith("/manifests/nixcache-initialized")
                             for _, path in self.repo["writes"]), 1)
        if change:
            self.assertFalse(any(path.endswith("/manifests/cache-index") or "/manifests/nixcache-nar-" in path
                                 for _, path in self.repo["writes"]))


class Drill(DrillFixture):
    def test_private_diagnostics(self):
        log = ("演练阶段 init\n演练阶段 upload\n"
               + self.env["NIX_SIGNING_KEY"] + "\n"
               + "Error: BlobUploadFailed(403) /nix/store/secret-input\n")
        (self.root / "private.log").write_text(log)
        script = Path(__file__).resolve().with_name("diagnose.py")
        msg = self.command(sys.executable, script)
        self.assertIn("样本上传", msg)
        self.assertIn("403", msg)
        self.assertNotIn("/nix/store/", msg)
        self.assertNotIn(self.env["NIX_SIGNING_KEY"], msg)

    def test_wait_notice(self):
        script = Path(__file__).resolve().with_name("diagnose.py")
        raw = self.env["NIXCACHE_REPO"] + "\n演练阶段 wait\n演练阶段 private\n"
        notice = run([sys.executable, script, "--progress"], cwd=self.root, env=self.env,
                     text=True, input=raw, capture_output=True, check=True)
        self.assertIn("5 分钟", notice.stdout)
        self.assertNotIn(self.env["NIXCACHE_REPO"], notice.stdout)
        self.assertEqual((self.root / "private.log").read_text(), raw)

    def test_flake(self):
        base = Path(__file__).resolve().parent
        self.env.update(GITHUB_OUTPUT=str(self.root / "github"), RUNNER_TEMP=str(self.root))
        plan = base.parents[1] / "build-systems.mjs"
        run(["node", plan, "plan"], cwd=base / "flake", env=self.env, check=True, timeout=30)
        targets = json.loads((self.root / "github").read_text().removeprefix("targets="))
        self.assertEqual([t["system"] for t in targets], ["aarch64-darwin", "x86_64-linux"])
        for t in targets:
            target = f"path:{base}/flake#ci.builds.{t['system']}.sample.rehearsal"
            rows = json.loads(self.command("nix", "build", "--dry-run", "--offline", "--no-update-lock-file",
                                           "--no-link", "--json", target))
            self.assertEqual(len(rows), 1)
            self.assertIn("out", rows[0]["outputs"])

    def test_migration(self):
        self.seed()
        data = json.loads(self.backup.read_text())
        self.assertEqual(data["repo"], self.env["NIXCACHE_REPO"])
        self.assertEqual(data["public_key"], self.env["NIXCACHE_PUBLIC_KEY"])
        rows = {k: v["private"]["published"] for k, v in data["paths"].items()}
        self.assertEqual(len(rows), 5)
        manifests = {r["manifest_digest"] for r in rows.values()}
        self.assertEqual(len(manifests), 4)
        tags = self.repo["tags"]
        self.assertEqual(set(tags.values()), manifests | {tags["nixcache-initialized"]})
        self.assertEqual(len(data["isolated"]), 2)
        digest, = data["faults"]
        self.assertIn(digest, self.repo["blobs"])
        child, = [k for k, row in rows.items() if row["entry"]["nar_digest"] == digest]
        self.assertIn(child, data["isolated"])
        parent, = set(data["isolated"]) - {child}
        self.assertIn(child, str(rows[parent]["entry"]["narinfo_meta"]["references"]))
        self.assertFalse(any(v[0] == "DELETE" for v in self.repo["writes"]))
        owner = json.loads((self.root / "ownership.json").read_text())
        self.assertEqual(owner["operation"], "migration")
        self.assertEqual(owner["repo"], data["repo"])
        self.assertEqual(owner["packageId"], 197)
        self.assertEqual(owner["ownerId"], 9919)
        self.assertEqual(owner["markerId"], self.repo["ids"][tags["nixcache-initialized"]])

    def test_reject_foreign(self):
        repo = self.env["NIXCACHE_REPO"]
        for foreign in ("zihantype/public-nix-ci-private", repo.upper(), repo + "/nix-cache",
                        repo.replace("-321-1-", "-321-2-"), repo.replace("migration", "rebuild"),
                        repo[:-1]):
            self.env["NIXCACHE_REPO"] = foreign
            self.seed(ok=False)
            self.assertFalse(self.backup.exists())
        self.env.update(NIXCACHE_REPO=repo, GITHUB_REPOSITORY="elsewhere/public-nix-ci")
        self.seed(ok=False)
        self.assertFalse(self.repo["writes"])

    def test_public_to_private(self):
        self.make_private(self.seed)
        self.assertEqual(len(json.loads(self.backup.read_text())["paths"]), 5)

    def test_package_changed(self):
        self.make_private(self.seed, lambda: self.repo["package"].update(id=1299))

    def test_reject_extra_label(self):
        def add_label():
            tags = self.repo["tags"]
            tags["foreign"] = tags["nixcache-initialized"]
        self.make_private(self.seed, add_label)

    def reject_marker_time(self, value):
        # 两个版本使用同一份规范空标记。首次认领前就应拒绝缺失或非法的创建时间。
        self.repo["created"]["sha256:ebdedb2af8b28556b14ca6c8f995a5dac57a6d8bc90b4dd09e9fb02b5d50c593"] = value
        self.seed(ok=False)
        self.assertFalse((self.root / "ownership.json").exists())
        self.assertEqual(list(self.repo["tags"]), ["nixcache-initialized"])

    def test_missing_marker_time(self):
        self.reject_marker_time(None)

    def test_invalid_marker_time(self):
        self.reject_marker_time("2026-02-30T12:00:00Z")

    def test_marker_tampered(self):
        def alter():
            digest = self.repo["tags"]["nixcache-initialized"]
            self.repo["manifests"][digest] += b" "
        self.make_private(self.seed, alter)

    def test_public_package(self):
        self.repo["Packages"].failure = "public"
        self.seed(ok=False)
        self.assertEqual(list(self.repo["tags"]), ["nixcache-initialized"])
        self.assertEqual(list(self.repo["blobs"].values()), [b"{}"])
        proof = json.loads((self.root / "ownership.json").read_text())
        self.assertEqual(proof["markerDigest"], self.repo["tags"]["nixcache-initialized"])
        self.assertEqual(proof["markerId"], self.repo["ids"][proof["markerDigest"]])
        self.assertEqual(self.backup.read_bytes(), b"")

    def test_delayed_visibility_of_marker(self):
        # Packages API 可晚于 Registry 才列出新标记。只重查，不重复写入。
        package = self.repo["Packages"]
        hidden = []
        def lagging(handler):
            if not hidden and "/versions?" in handler.path:
                hidden.append(True)
                return handler.reply(200, [])
            package.dispatch(handler)
        with patch.object(package, "do_GET", lagging):
            self.seed()
        self.assertTrue(hidden)
        self.assertEqual(sum(path.endswith("/manifests/nixcache-initialized")
                             for _, path in self.repo["writes"]), 1)

    def test_reject_production_key(self):
        # 当前公共仓库正式信任根。隔离演练只用新生成的临时密钥。
        self.env["NIXCACHE_PUBLIC_KEY"] = "zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY="
        self.seed(ok=False)
        self.assertFalse(self.repo["writes"])

    def test_seed_wrapper(self):
        # 回环环境也要验证正式脚本能拒绝任意输入目录和错误工具来源。
        script = Path(__file__).resolve().with_name("seed-v13.sh")
        self.env.update(RUNNER_TEMP=str(self.root), GITHUB_REF="refs/heads/platform/11-verify")
        self.command("bash", script, self.backup, ok=False)
        self.assertFalse(self.backup.exists())
        self.assertTrue(script.exists())


class Rebuild(DrillFixture):
    def test_changed_owner(self):
        self.make_private(self.rehearse, lambda: self.repo["package"]["owner"].update(id=42))

    def test_changed_marker_id(self):
        def alter():
            digest = self.repo["tags"]["nixcache-initialized"]
            self.repo["ids"][digest] += 1
        self.make_private(self.rehearse, alter)

    def test_anon_still_allowed(self):
        self.make_private(self.rehearse, lambda: self.repo.update(anonymous="allowed"))

    def test_public_to_private(self):
        self.make_private(self.rehearse)
        self.assertIn("cache-index", self.repo["tags"])

    def test_lost_delete(self):
        self.repo["Packages"].failure = "lost-delete"
        self.rehearse(ok=False)
        self.assertEqual(sum(op == "DELETE" for op, _ in self.repo["writes"]), 1)
        self.assertEqual(sum(path.endswith("/manifests/cache-index")
                             for _, path in self.repo["writes"]), 2)
        self.assertIn("cache-index", self.repo["tags"])

    def test_workflow(self):
        here = Path(__file__).resolve().parent
        workflow = here.parents[2] / ".github/workflows/rehearse-rebuild.yml"
        # 本机 actionlint 尚未识别仓库所有写入工作流都使用的 queue 参数。
        self.command("actionlint", "-ignore", 'unexpected key "queue" for "concurrency" section', workflow)
        spec = workflow.read_text()
        self.assertEqual(spec.count("runs-on:"), 1)
        self.assertIn("runs-on: ubuntu-", spec)
        self.assertIn("group: nixcache-operations", spec)
        self.assertIn("queue: max", spec)
        self.assertIn("cancel-in-progress: false", spec)
        self.assertIn("refs/heads/platform/11-verify", spec)
        self.assertNotIn("inputs:", spec)
        self.assertNotIn("actions/download-artifact", spec)
        self.assertEqual(spec.count("secrets."), 1)
        self.assertIn("secrets.NIXCACHE_ARTIFACT_KEY", spec)
        self.assertNotIn("actions/cache", spec)

    def test_unauthorized_ref(self):
        self.env.update(GITHUB_REF="refs/heads/main", RUNNER_TEMP=str(self.root),
                        GITHUB_TRIGGERING_ACTOR="ZihanType")
        script = Path(__file__).resolve().with_name("run.sh")
        self.assertTrue(script.exists())
        self.command("bash", script, ok=False)
        self.assertFalse((self.root / "drill" / "target").exists())

    def rehearse(self, ok=True):
        self.target(self.env["NIXCACHE_REPO"].replace("-migration-", "-rebuild-"))
        binary = self.bin / "rehearse"
        if self.command(binary, "--version").strip() != "test-ghcr":
            self.fail("只用回环版演练")
        if self.command(self.bin / "nixcache", "--version").strip() != "nixcache test-ghcr":
            self.fail("只用回环版 CLI")
        self.command(binary, ok=ok)

    def test_rebuild(self):
        self.rehearse()
        evidence = json.loads((self.root / "rebuild.json").read_text())
        self.assertEqual(evidence["operation"], "rebuild")
        self.assertEqual(evidence["report"]["paths"], 3)
        self.assertEqual(evidence["report"]["archives"], 2)
        self.assertIs(evidence["report"]["probeVerified"], True)
        tags = self.repo["tags"]
        self.assertEqual(len(self.repo["manifests"]), 7)
        self.assertIn("cache-index", tags)
        self.assertIn("nixcache-scheduling", tags)
        self.assertIn("nixcache-initialized", tags)
        paths = [name for name in tags if name.startswith("nixcache-path-")]
        self.assertEqual(len(paths), 3)
        self.assertEqual(len({name[-64:] for name in paths}), 2)
        deleted = [path for op, path in self.repo["writes"] if op == "DELETE"]
        self.assertEqual(len(deleted), 4)
        self.assertEqual(set(deleted), {self.repo["api"] + "/versions/" + str(row["id"])
                                        for row in evidence["removed"]})
        for row in evidence["removed"][:2]:
            self.assertNotIn(row["name"], self.repo["manifests"])
        self.record()
        encrypted = self.root / "rebuild.enc"
        self.assertNotIn(self.env["NIXCACHE_REPO"].encode(), encrypted.read_bytes())
        self.command(self.bin / "nixcache", "artifact", "open", "diagnostic", encrypted, "opened.json")
        audit = json.loads((self.root / "opened.json").read_text())
        self.assertEqual(audit["evidence"], evidence)
        self.assertEqual(audit["toolSha"], self.env["NIXCACHE_TOOL_SHA"])

    def record(self, ok=True):
        self.env.update(NIXCACHE_ARTIFACT_KEY=base64.b64encode(os.urandom(32)).decode(),
                        NIXCACHE_TOOL_SHA="863b2a54be718463b17ce33ffba81374d0950936")
        (self.root / "bin").symlink_to(self.bin)
        (self.root / "target").write_text(self.env["NIXCACHE_REPO"])
        self.command(sys.executable, Path(__file__).with_name("record.py").resolve(), ok=ok)

    def test_cross_attempt(self):
        self.rehearse()
        self.env["GITHUB_RUN_ATTEMPT"] = "2"
        self.record(ok=False)
        self.assertFalse((self.root / "rebuild.enc").exists())

    def test_retag(self):
        self.repo["Packages"].failure = "retag"
        self.rehearse(ok=False)
        self.assertIn("cache-index", self.repo["tags"])
        self.assertFalse(any(op == "DELETE" for op, _ in self.repo["writes"]))

    def test_same_digest_new_id(self):
        # 替换首次空索引的版本 ID，保留摘要和层不变。不能认领另一个版本。
        package = self.repo["Packages"]
        def replace_id(handler):
            if "cache-index" in self.repo["tags"] and handler.path.endswith("/manifests/cache-index"):
                ids = self.repo["ids"]
                ids[self.repo["tags"]["cache-index"]] = max(ids.values()) + 100
            package.dispatch(handler)
        with patch.object(package, "do_PUT", replace_id):
            self.rehearse(ok=False)
        self.assertTrue(any(i >= 100 for i in self.repo["ids"].values()))
        self.assertFalse(any(op == "DELETE" for op, _ in self.repo["writes"]))

    def test_refuses_disk_cache(self):
        self.env["NIXCACHE_METADATA_CACHE_DIR"] = str(self.root / "forbidden-cache")
        self.rehearse(ok=False)
        self.assertFalse(self.repo["writes"])


if __name__ == "__main__":
    main()
