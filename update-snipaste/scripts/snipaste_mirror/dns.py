"""在官网下载重试时通过 HTTPS 查询备用地址，保留原域名的 TLS 校验。"""

import http.client
import ipaddress
import json
import socket
import urllib.request
from contextlib import closing

# 官网版本、校验清单和安装包入口，以及当前的安装包重定向目标。
SNIPASTE_HOSTS = {"www.snipaste.com", "dl.snipaste.com", "download.snipaste.com"}
# DNS 响应远小于安装包，限制 JSON 最多读取 64 KiB。
MAX_DNS_SIZE = 64 * 1024


def _addresses(host: str, timeout: float) -> list[str]:
    # Google Public DNS JSON 接口。只查询 A 记录，客户端子网设为零以免转发出口网段。
    path = f"/resolve?name={host}&type=A&edns_client_subnet=0.0.0.0/0"
    with closing(http.client.HTTPSConnection("dns.google", timeout=timeout)) as resolver:
        resolver.request("GET", path)
        with resolver.getresponse() as response:
            if response.status != 200:
                raise OSError(f"备用 DNS 返回 HTTP {response.status}")
            body = response.read(MAX_DNS_SIZE + 1)
    if len(body) > MAX_DNS_SIZE:
        raise OSError("备用 DNS 响应过大")
    try:
        result = json.loads(body)
        if result["Status"] != 0 or result.get("TC"):
            raise OSError(f"备用 DNS 未能完整解析 {host}")
        # DNS 类型 1 是 IPv4 地址，忽略 CNAME 等其他记录。
        addresses = [
            ipaddress.IPv4Address(record["data"])
            for record in result["Answer"] if record["type"] == 1
        ]
    except (ValueError, TypeError, KeyError) as error:
        raise OSError("备用 DNS 响应无效") from error
    return [str(ip) for ip in addresses if ip.is_global and not ip.is_multicast]


def _connect(address, timeout, source_address):
    host, port = address
    print(f"使用 Google Public DNS 重新解析 {host}", flush=True)
    last_error = OSError(f"备用 DNS 未返回 {host} 的公网 IPv4 地址")
    for ip in _addresses(host, timeout):
        try:
            return socket.create_connection((ip, port), timeout, source_address)
        except OSError as error:
            last_error = error
    raise last_error


def _connection(host, **options):
    connection = http.client.HTTPSConnection(host, **options)
    # 只替换此连接的 TCP 建连函数，Host、SNI 和证书校验仍由标准库使用原域名。
    connection._create_connection = _connect
    return connection


class SnipasteDNSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        # urllib 会为每次重定向重新选择连接，代理和其他域名仍交给系统解析。
        if req.host not in SNIPASTE_HOSTS:
            return super().https_open(req)
        return self.do_open(_connection, req, context=self._context)
