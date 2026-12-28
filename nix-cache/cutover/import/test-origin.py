"""仅检查生产构建在空环境打开模拟密文的边界。没有凭据，不执行注册表命令。"""
import base64
import os
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from unittest import TestCase, main

# 仅启动离线进程和处理小密文，按本机回环状态检查的十秒上限阻止意外交互挂起。
OFFLINE_CLI_SECONDS = 10


class ProductionOrigin(TestCase):
    def test_open_only_authenticated_main_cleanup(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        tool = Path(os.environ["NIXCACHE_TEST_BIN"]).resolve()
        cutover = Path(os.environ["CUTOVER_NATIVE"]).resolve()
        source = root / "source"
        source.write_bytes(os.urandom(32))
        output = root / "output"
        sha = os.environ["NIXCACHE_TOOL_SHA"]
        env = dict(
            HOME=str(root), TMPDIR=str(root), PATH=os.environ["PATH"],
            NIXCACHE_TOOL_SHA=sha, NIXCACHE_REPO="zihantype/public-nix-ci-private",
            NIXCACHE_PUBLIC_KEY="zihan-oci-1:q0idJq5uSZbPOW38vkVHum29J0qruG+iDeUfn+NlARY=",
            NIXCACHE_ARTIFACT_KEY=base64.b64encode(os.urandom(32)).decode(),
            GITHUB_ACTIONS="true", GITHUB_REPOSITORY="ZihanType/public-nix-ci",
            GITHUB_ACTOR="ZihanType", GITHUB_TRIGGERING_ACTOR="ZihanType",
            GITHUB_REF="refs/heads/main", GITHUB_EVENT_NAME="workflow_dispatch",
            GITHUB_WORKFLOW_REF="ZihanType/public-nix-ci/.github/workflows/backup-nix-cache.yml@refs/heads/main",
            GITHUB_SHA="a" * 40, GITHUB_WORKFLOW_SHA="a" * 40, GITHUB_RUN_ID="321", GITHUB_RUN_ATTEMPT="1",
            CUTOVER_NONCE="production", CUTOVER_OPERATION="cleanup", CUTOVER_SOURCE_SHA="a" * 40,
        )

        def invoke(*args, ok=True, **overrides):
            result = run(args, env={**env, **overrides}, cwd=root, capture_output=True, text=True,
                         timeout=OFFLINE_CLI_SECONDS)
            self.assertEqual(result.returncode == 0, ok)
            return result.stdout

        self.assertIn("test-ghcr", invoke(tool, "--version"))
        self.assertIn(sha, invoke(cutover, "--version"))
        drill = "zihantype/nixcache-drill-migration-321-1-" + "a" * 32
        invoke(tool, "artifact", "seal", "diagnostic", source, "mock.enc")
        invoke(tool, "artifact", "seal", "diagnostic", source, "drill.enc", NIXCACHE_REPO=drill)
        env["GITHUB_RUN_ID"] = "322"
        args = (cutover, "open-repair", "--source-run", "321", "--source-attempt", "1",
                "--purpose", "diagnostic", "--input")
        invoke(*args, "drill.enc", "--output", output, NIXCACHE_REPO=drill, ok=False)
        self.assertFalse(output.exists())
        for field, value in (
            ("GITHUB_WORKFLOW_SHA", "b" * 40),
            ("GITHUB_REF", "refs/heads/platform/11-verify"),
            ("GITHUB_WORKFLOW_REF", "ZihanType/public-nix-ci/.github/workflows/build-nix-cache.yml@refs/heads/main"),
            ("CUTOVER_OPERATION", "migrate"),
            ("CUTOVER_NONCE", "a" * 32),
            ("NIXCACHE_PUBLIC_KEY", env["NIXCACHE_PUBLIC_KEY"].replace("zihan-oci-1", "drill-1")),
            ("NIXCACHE_PUBLIC_KEY", "zihan-oci-1:" + base64.b64encode(os.urandom(32)).decode()),
            ("NIXCACHE_UNSIGNED", "true"),
        ):
            with self.subTest(field=field):
                refused = root / (field + ".out")
                invoke(*args, "mock.enc", "--output", refused, ok=False, **{field: value})
                self.assertFalse(refused.exists())
        invoke(*args, "mock.enc", "--output", output)
        self.assertEqual(output.read_bytes(), source.read_bytes())


if __name__ == "__main__":
    main()
