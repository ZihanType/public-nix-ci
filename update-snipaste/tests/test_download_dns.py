"""用模拟的 HTTPS 响应重放 Actions 上的域名解析失败和安装包截断。"""

import hashlib
import io
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import support
from snipaste_mirror.download import download
from snipaste_mirror.upstream import VERSIONS_URL

# 模拟官网 CNAME 链末端的公网 A 记录，测试不建立真实连接。
ANSWER = b'{"Status":0,"Answer":[{"type":5,"data":"cdn.example."},{"type":1,"data":"1.2.3.4"}]}'


def reply(body, *, length=None, location=None):
    status = "302 Found" if location else "200 OK"
    headers = f"HTTP/1.1 {status}\r\nContent-Length: {length or len(body)}\r\n"
    if location:
        headers += f"Location: {location}\r\n"
    sock = MagicMock()
    sock.makefile.return_value = io.BytesIO(headers.encode() + b"\r\n" + body)
    return sock


class DownloadDNSTests(unittest.TestCase):
    def replay(self, url, responses, **options):
        # 让 urllib 走真实的连接、重定向和读取逻辑，只替换网络和等待。
        with tempfile.TemporaryDirectory() as temp, patch(
            "urllib.request.getproxies", return_value={}
        ), patch("socket.create_connection", side_effect=responses) as connect, patch(
            "ssl.SSLContext.wrap_socket", side_effect=lambda sock, **kwargs: sock
        ) as tls, patch("time.sleep") as sleep:
            path = Path(temp) / "package"
            download(url, path, **options)
            self.assertEqual(path.read_bytes(), b"complete")
        self.hosts = [call.args[0][0] for call in connect.call_args_list]
        self.names = [call.kwargs["server_hostname"] for call in tls.call_args_list]
        self.delays = [call.args[0] for call in sleep.call_args_list]

    def test_versions_dns_failure_retries_with_official_hostname_for_tls_and_http(self):
        dns, versions = reply(ANSWER), reply(b"complete")
        self.replay(VERSIONS_URL, [
            socket.gaierror(socket.EAI_NONAME, "Name or service not known"), dns, versions,
        ])
        self.assertEqual(self.hosts, ["www.snipaste.com", "dns.google", "1.2.3.4"])
        self.assertEqual(self.names, ["dns.google", "www.snipaste.com"])
        self.assertIn(b"name=www.snipaste.com", dns.sendall.call_args.args[0])
        self.assertIn(b"Host: www.snipaste.com", versions.sendall.call_args.args[0])
        self.assertEqual(self.delays, [1])

    def test_truncated_package_retries_both_download_hosts_and_checks_whole_file(self):
        linux = next(target for target in support.TARGETS if target.system == "x86_64-linux")
        name = linux.filename("2.11.3")
        location = f"https://download.snipaste.com/archives/{name}"
        self.replay(linux.source_url, [
            reply(b"", location=location), reply(b"partial", length=50),
            reply(ANSWER), reply(b"", location=location), reply(ANSWER), reply(b"complete"),
        ], expected_name=name, expected_sha1=hashlib.sha1(b"complete").hexdigest())
        self.assertEqual(self.names, [
            "dl.snipaste.com", "download.snipaste.com",
            "dns.google", "dl.snipaste.com", "dns.google", "download.snipaste.com",
        ])
        self.assertEqual(self.delays, [1])

    def test_bad_dns_reply_returns_to_system_dns_with_backoff(self):
        for body in (b"invalid", b'{"Status":3}', ANSWER.replace(b"1.2.3.4", b"127.0.0.1")):
            with self.subTest(body=body):
                self.replay(VERSIONS_URL, [TimeoutError(), reply(body), reply(b"complete")])
                self.assertEqual(self.hosts, ["www.snipaste.com", "dns.google", "www.snipaste.com"])
                self.assertEqual(self.delays, [1, 2])

    def test_next_address_is_used_if_first_connection_fails(self):
        dns = reply(
            b'{"Status":0,"Answer":[{"type":1,"data":"1.2.3.4"},{"type":1,"data":"1.2.3.5"}]}'
        )
        self.replay(VERSIONS_URL, [
            socket.gaierror(), dns, ConnectionRefusedError(), reply(b"complete"),
        ])
        self.assertEqual(self.hosts, ["www.snipaste.com", "dns.google", "1.2.3.4", "1.2.3.5"])
        self.assertEqual(self.delays, [1])

    def test_redirect_outside_official_hosts_keeps_system_dns(self):
        self.replay("https://dl.snipaste.com/mac", [
            socket.gaierror(), reply(ANSWER),
            reply(b"", location="https://cdn.example.com/package"), reply(b"complete"),
        ])
        self.assertEqual(self.hosts, ["dl.snipaste.com", "dns.google", "1.2.3.4", "cdn.example.com"])

    def test_github_asset_retries_do_not_use_public_dns(self):
        self.replay("https://api.github.com/assets/1", [socket.gaierror(), reply(b"complete")])
        self.assertEqual(self.hosts, ["api.github.com", "api.github.com"])
