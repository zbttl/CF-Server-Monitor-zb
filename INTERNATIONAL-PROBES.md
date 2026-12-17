# 国际互联：地区预设

后台 → 设置 → Ping 节点 → 扩展槽位。各槽位都可手填 `host[:port]`，也可选择地区后点「填入此槽」。填入仅更新该槽位的名称和目标草稿，不会改其他槽位，也不会自动勾选、保存或开始探测。请检查原有配置，必要时手动勾选「国际互联探测」，再保存配置。修改已归类目标时，仍由原有逻辑记录新目标开始时间，旧历史不会被标成新地区。

这是各 VPS 到同一个城市级目标的 TCP 443 连通性对比，不是下载测速、HTTP 可用性检查、ICMP 丢包或运营商全网质量。公开服务可能变化；域名比硬编码当前 IP 更易维护。每台服务器仍可覆盖探测目标，如需严格横比，应让参测节点保留同一个全局目标，且没有单机覆盖。

| 预设 | 固定地区域名与端口 | 两地实测时的 IPv4 | Sydney / Frankfurt TCP 建连 |
|---|---|---|---|
| 日本东京 | `nrt1.vultrobjects.com:443` | `202.182.111.119` | 100 / 246 ms |
| 新加坡 | `sgp1.vultrobjects.com:443` | `45.32.96.10` | 93 / 313 ms |
| 美国洛杉矶 | `lax1.vultrobjects.com:443` | `149.28.85.11` | 154 / 149 ms |
| 德国法尔肯施泰因 | `fsn1-speed.hetzner.com:443` | `78.46.170.2` | 265 / 6 ms |
| 澳洲悉尼 | `syd1.vultrobjects.com:443` | `149.28.162.56` | 2 / 375 ms |

2026-12-17 通过 [Globalping HTTP measurements](https://blog.globalping.io/run-ping-with-http-using-globalping-api/) 从澳洲悉尼和德国法兰克福执行 HTTPS HEAD，核对两地落到同一个 IPv4 且均完成 TCP 和 TLS。Vultr 的公开根路径返回 403；Hetzner 关闭了该 HEAD 连接。这不影响 TCP 443 测量。上表不是 SLA，也不代表中国大陆节点的实测结果。

供应商来源：[Vultr 地区与存储端点对应关系](https://docs.vultr.com/support/products/storage/object-storage/what-are-the-available-vultr-object-storage-locations)；[Hetzner 公共测速主机](https://docs.hetzner.com/storage/object-storage/troubleshooting/bandwidth-latency-issues/)及 [FSN1 数据中心位置](https://docs.hetzner.com/general/infrastructure-and-availability/data-centers-and-connection/)。

测量 ID（[访问方法](https://blog.globalping.io/run-ping-with-http-using-globalping-api/)）：东京 `2FGdKMRuFTO7uqwmd00021hVJ`、新加坡 `2PCvk6Pl0y5757k7L00021hVJ`、洛杉矶 `2Zi29CcizTbPtxWBW00021hVJ`、德国 `2E4iar4tk4a9tMhDT00021hVJ`、悉尼 `2Hur2j99NF4ME6yRw00021hVJ`。Globalping 结果可能随服务保留期到期。
