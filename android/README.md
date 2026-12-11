# 联合指挥系统 · 安卓抓包端

全新独立的安卓抓包客户端。参考 APK 安装包里的抓包方式（**VpnService 按应用拦截 + 透明代理**），
把游戏 `com.netease.stzb` 的流量抓出来、解码、上报到你现有的后端。

> **不动你原来的东西**：Windows 抓包端（`capture-client/`）、服务端（`server/`）、网页端（`web/`）全部保持原样。
> 本目录是纯新增的 `android-client/`。

---

## 抓包方式如何对标 APK

| APK 安装包 | 本安卓端（等价实现，纯 Kotlin 无 native 依赖） |
| --- | --- |
| `VpnService` + `addAllowedApplication` 按包名定向 | 同样的 `VpnService`，只放行 `com.netease.stzb` |
| `tun2socks` / `hev-socks5-tunnel` 把 TUN 流量转 SOCKS5 | 自写的**用户态透明 TCP 代理**：用真实 Socket 去连游戏服务器并双向中继 |
| 本地解码 → 本地 SQLite → OkHttp WebSocket 回传 | 内嵌 Python 解码器（Chaquopy）→ WebSocket 回传 |
| 抓包+解码跑在设备上 | 抓包+解码跑在设备上（**解码逻辑直接复用桌面端已验证代码**） |

**关键设计**：解码头不重写一遍 Kotlin，而是用 **Chaquopy 把桌面端 `capture-client` 里那套纯 Python
解码器（`game_proto` / `game_mapper` / `game_march` / `game_baowu` / `game_battle` / `game_data` /
`game_affix` / `game_heroes`）原样嵌进 App**，`bridge.py` 只做“喂下行字节流 → 出后端消息”的桥。
这样安卓端与桌面端共用同一套字段映射，行为一致，也不会引入重写的解码 bug。

透明代理保证游戏照常联网（否则 VPN 一拦游戏就掉线）。下行字节流（服务器→游戏，8001 端口）被取出来喂给解码器。

---

## 数据流

```
游戏 com.netease.stzb
   │ TCP 流量
   ▼
VpnService(TUN)  ──只放行游戏一个包──▶  TcpProxy（读 TUN、解析 IPv4/TCP）
                                          │ 按四元组建真实 Socket 双向中继（游戏照常玩）
                                          │ 取下行字节流
                                          ▼
                                   StzbBridge ──Chaquopy──▶ bridge.feed()
                                          │  TcpAssembler 重组 + decode_frame + GameMapper
                                          ▼
                                   后端消息 JSON（player/teamUser/battleReportOther/marchTeam…）
                                          ▼
                                   WsUploader（OkHttp WebSocket, ?token=）
                                          ▼
                                   现有后端 server.js（协议与桌面端完全一致，零改动）
```

---

## 目录结构

```
android-client/
  settings.gradle / build.gradle            # 工程
  app/
    build.gradle                           # Chaquopy + OkHttp + Material
    proguard-rules.pro
    src/main/
      AndroidManifest.xml                  # VpnService + 权限
      python/                              # ← 原样复制的纯 Python 解码器 + bridge.py
        bridge.py  game_proto.py  game_mapper.py  game_march.py
        game_baowu.py  game_battle.py  game_data.py  game_affix.py  game_heroes.py  auth_token.py
      java/com/stzb/capture/
        CaptureApplication.kt   # 起 CPython 运行时
        CaptureVpnService.kt   # VpnService：只放行 com.netease.stzb
        TcpProxy.kt            # 透明 TCP 代理 + 下行喂解码（对标 APK 的 tun2socks）
        Net.kt                 # IPv4/TCP 解析与构造（含 IP/TCP 校验和）
        StzbBridge.kt          # Chaquopy 调 Python 解码
        WsUploader.kt          # OkHttp WebSocket 上报（hello/heartbeat/ack，?token=）
        CaptureConfig.kt       # 配置
        MainActivity.kt        # UI
      res/                     # 布局/字符串/图标
```

---

## 构建（Android Studio）

1. 打开 `android-client/` 目录（Gradle 工程）。
2. SDK：compileSdk 34 / minSdk 24；在 **SDK Manager → SDK Tools** 里装 **NDK**（Chaquopy 需要它编 Python 运行时）。
3. Gradle 同步时会从 Chaquopy 仓库下载 CPython 运行时（**需联网**）。
4. 用真机（arm64-v8a）直接 run；要在模拟器跑需自行把 `app/build.gradle` 的 `abiFilters` 加上 `x86_64`。

---

## 真机使用

前置：
- 手机装好游戏本体并登录。
- 后端 `server.js`（端口 3000）手机能访问到（同一 Wi-Fi，或内网穿透/公网 IPv6）。
- 需要一个**登录令牌 token**：网页端或 PC 端登录后写入的 token
  （Windows 上在 `%LOCALAPPDATA%\StzbAssistant\session.json` 的 `token` 字段；或网页 F12 看请求头
  `Authorization: Bearer <token>`）。服务端 WS 握手校验 token，留空连不上。

步骤：
1. 打开本 App，填：
   - **后端 WebSocket 地址**：如 `ws://192.168.1.24:3000`（手机能访问到的地址，可只写 `host:port`）。
   - **登录令牌 token**：上面拿到的。
   - **行军广播指令号**：默认 `5028`；**副本名**：留空。
2. 点「开始抓包」，首次授权 VPN 权限（仅拦截游戏流量）。
3. 回到游戏打开同盟 / 战报 / 战场，前端应实时出现数据。

---

## 已验证 / 待真机验证

- ✅ **解码链路**：在 Windows 上把桌面端 `capture-client/samples/5028_sample_*.json` 的样本帧
  按线格式（len4|cmd4|X4|type1|payload）包好喂进 `bridge.feed(5028)`，正确产出
  `marchTeam` 消息（player、alliance、坐标等解析正常），裸键 JS 字面量样本也能解。
- ✅ **解码器依赖干净**：`game_*` 全部纯 Python（无 scapy/psutil/opencv），可安全嵌入安卓。
- ⚠️ **真机待验**：`TcpProxy` 的透明代理（TCP 序列号 / 校验和 / 分段 / 建连竞态）需在真机配游戏跑一遍。
- ⚠️ **未代理 UDP**：游戏若有用 UDP 的旁路（如语音），暂只代理 TCP；TCP 逻辑流量已覆盖。
- 如游戏包名不是 `com.netease.stzb` 或游戏端口不是 `8001`，改 `TcpProxy` 里的
  `GAME_PORT` 与 `CaptureVpnService.buildVpn()` 里的 `addAllowedApplication(...)` 即可。

---

## 常见问题

- **Gradle 同步卡在下载 Python 运行时 / 超时**：检查网络；或把 `app/build.gradle` 里
  `python { version '3.11' }` 降到 `3.10`，或本机装 Python 并把 `buildPython` 设成它的可执行路径。
- **连不上后端 / 一直重连**：先确认手机能访问该地址（浏览器开 `http://host:3000` 看是否起来），
  再确认 token 正确（服务端 WS 握手校验，错/空都会 401 拒接）。
- **游戏掉线 / 连不上**：基本是透明代理的握手还没在真机调通，先看 App 内日志（连接失败原因会打印）。
