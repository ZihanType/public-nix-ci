"""用正式读取流程、真实 Nix、回环 GHCR 和模拟凭据库验证用户侧清理派发。"""
import base64
import hashlib
import hmac
import json
import os
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import sys
from unittest import main

sys.dont_write_bytecode = True
base = Path(__file__).resolve().parent
spec = spec_from_file_location("drill", Path(os.environ.get("DRILL_SOURCE", base.parent / "drill")) / "test.py")
drill = module_from_spec(spec)
spec.loader.exec_module(drill)


def drill_workspace(root):
    # 只在隔离目录替换静态配置。正式脚本不接受任何环境变量或参数切换目标。
    dest = root / "flow"
    dest.mkdir()
    for src in base.glob("*.mjs"):
        code = src.read_text()
        if src.name == "evidence.mjs":
            marker = "export const profile = production;"
            if code.count(marker) != 1:
                raise ValueError("无法建立独立演练配置")
            code = code.replace(marker, "export const profile = drill;")
        (dest / src.name).write_text(code)
    return dest


def mock_reader(root, env, binary):
    # 正式脚本在取凭据前要求发行版版本号。仅此模拟制品转接到已确认的测试构建。
    vault = root / "vault"
    vault.write_text("""#!/bin/sh
set -eu
case "$1" in
  interaction) echo no ;;
  lookup)
    echo "$HOME $3" >> "$TEST/log"
    case "$3" in
      org.nixos.nixcache.artifacts) cat "$TEST/key" ;;
      org.nixos.nixcache.ghcr) test ! -f "$TEST/refuse" && echo fake-read-only ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
""")
    vault.chmod(0o700)
    (root / "key").write_text(env["NIXCACHE_ARTIFACT_KEY"])
    port = env["NIXCACHE_TEST_GHCR_PORT"]
    wrapper = root / "wrap"
    wrapper.write_text(f"""#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo 'nixcache 14.0.0'; exit; fi
case " $* " in *" --non-interactive "*) ;; *) exit 1 ;; esac
export TEST="{root}" NIXCACHE_TEST_VAULT="{vault}" NIXCACHE_TEST_GHCR_PORT={port}
exec "{binary}" "$@"
""")


class Local(drill.DrillFixture):
    def setUp(self):
        super().setUp()
        self.flow = drill_workspace(self.root)

    def test_ephemeral_key(self):
        binary = Path(os.environ["NIXCACHE_TEST_BIN"]).resolve()
        if "test-ghcr" not in self.command(binary, "--version"):
            self.fail("必须使用回环专用构建")
        (self.root / "nixcache").symlink_to(binary)
        output = self.root / "output"
        self.env.update(PATH=str(self.root)+":"+self.env["PATH"], GITHUB_OUTPUT=str(output),
                        GITHUB_ACTIONS="true", GITHUB_SHA="c"*40, RUNNER_TEMP=str(self.root),
                        CUTOVER_NONCE=self.env["NIXCACHE_REPO"][-32:],
                        NIXCACHE_TOOL_SHA="863b2a54be718463b17ce33ffba81374d0950936",
                        NIXCACHE_ARTIFACT_KEY=base64.b64encode(os.urandom(32)).decode())
        self.command("node", base / "cloud.mjs", "keys", ok=False)
        self.assertEqual(self.command("node", self.flow / "cloud.mjs", "keys"), "")
        trusted = output.read_text().strip().removeprefix("public-key=")
        self.assertTrue(trusted.startswith("drill-1:"))
        self.assertNotEqual(trusted, self.env["NIXCACHE_PUBLIC_KEY"])
        self.env.update(NIXCACHE_PUBLIC_KEY=trusted,NIXCACHE_SYSTEM="x86_64-linux")
        self.assertEqual(self.command("node", self.flow / "cloud.mjs", "signing"), "")
        files = self.root / "cutover"
        secret = (files / "signing.key").read_bytes()
        self.assertTrue(secret.startswith(b"drill-1:"))
        self.assertNotIn(secret, output.read_bytes())
        self.assertNotIn(secret, (files / "signing.enc").read_bytes())
        self.assertEqual((files / "signing.key").stat().st_mode & 0o777, 0o600)
        self.assertFalse((files / "secret").exists())
        self.assertFalse((files / "signing.json").exists())

    def test_resume(self):
        binary = Path(os.environ["NIXCACHE_TEST_BIN"]).resolve()
        if "test-ghcr" not in self.command(binary, "--version"):
            self.fail("必须使用回环专用构建")
        self.env.update(GITHUB_TOKEN="fixture", GITHUB_ACTIONS="true",
                        NIXCACHE_ARTIFACT_KEY=base64.b64encode(os.urandom(32)).decode())
        self.command(binary, "init")
        systems = ["x86_64-linux", "aarch64-darwin"]
        paths, bodies = [], []
        for system in systems:
            body = f"{system} 321.1\n{os.urandom(32).hex()}\n".encode()
            bodies.append(body)
            probe = self.root / "nixcache-probe"
            probe.write_bytes(body)
            paths.append(self.command("nix-store", "--add", probe).strip())
        self.command(binary, "snapshot-fixture", "--path", paths[0], "--path", paths[1],
                     "--signing-key-file", self.root / "secret")
        index = self.repo["tags"]["cache-index"]
        probes = {}
        for system, path in zip(systems, paths):
            entry, = [(k, json.loads(b)) for k, b in self.repo["manifests"].items() if path.encode() in b]
            manifest, data = entry
            layer, = data["layers"]
            probes[system] = dict(path=path, manifest=manifest, archive=layer["digest"], size=layer["size"])

        mock_reader(self.root, self.env, binary)
        args = ("node", self.flow / "loopback.mjs", index, json.dumps(probes))
        self.command(*args, "seal", binary)
        original = (self.root / "evidence.enc").read_bytes()
        self.repo["downloads"].clear()
        self.repo["writes"].clear()
        wrapper = self.root / "wrap"
        original_tool = wrapper.read_text()
        wrapper.write_text(original_tool.replace("14.0.0", "13.0.4"))
        self.command(*args, "resume", ok=False)
        self.assertFalse((self.root / "log").exists())
        self.assertFalse((self.root / "dispatch").exists())
        wrapper.write_text(original_tool)
        (self.root / "refuse").touch()
        self.command(*args, "resume", ok=False)
        self.assertFalse((self.root / "dispatch").exists())
        self.assertFalse(self.repo["downloads"])
        (self.root / "refuse").unlink()
        # 两轮间最新入口已切换，读取仍应钉住原快照。第二个平台的正文损坏时不能派发。
        self.repo["tags"]["cache-index"] = self.repo["tags"]["nixcache-initialized"]
        self.repo["registry_reads"].clear()
        second = probes[systems[1]]["archive"]
        original_archive = self.repo["blobs"][second]
        self.repo["blobs"][second] = bytes([original_archive[0] ^ 1]) + original_archive[1:]
        self.command(*args, "resume", ok=False)
        self.assertFalse((self.root / "dispatch").exists())
        self.assertIn(second, self.repo["downloads"])
        self.repo["blobs"][second] = original_archive
        self.repo["downloads"].clear()
        # macOS 常见临时目录经符号链接进入，接续必须按物理路径初始化两个新 Store。
        alias = self.root / "tmp-alias"
        alias.symlink_to(self.root, target_is_directory=True)
        self.env["TMPDIR"] = str(alias)
        self.command(*args, "resume")
        self.assertNotIn(("GET", "manifests/cache-index"), self.repo["registry_reads"])
        sent = json.loads((self.root / "dispatch").read_bytes())
        message = "nixcache-cleanup-v1\n40\nsha256:" + hashlib.sha256(original).hexdigest() + "\n"
        proof = hmac.digest(b"".join(bodies), message.encode(), "sha256").hex()
        self.assertEqual(sent, dict(operation="cleanup", source_run="321", source_attempt="1", evidence_id="40", proof=proof))
        self.assertFalse(self.repo["writes"])
        for probe in probes.values():
            self.assertEqual(self.repo["downloads"].count(probe["archive"]), 1)
        homes = [s.split()[0] for s in (self.root / "log").read_text().splitlines() if s.endswith(".ghcr")]
        self.assertEqual(len(set(homes)), 5)
        self.assertTrue(all(not Path(p).exists() for p in homes))


if __name__ == "__main__":
    main()
