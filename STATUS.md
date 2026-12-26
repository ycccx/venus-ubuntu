# 项目状态与已知问题

最后更新：2026-12-26（依据 2026-12-24 最后一次真机状态整理）

## 1. 基线

| 项目 | 值 |
|---|---|
| 设备 | Xiaomi Mi 11（`venus`，SM8350 / Snapdragon 888） |
| 系统 | Ubuntu 26.04 arm64，GNOME 50 Wayland |
| 内核 | 上游 7.2.6 + `board/kernel/patches/` 共 13 个补丁 |
| 内核版本 | `7.2.6-sm8350 #25`，构建于 2026-12-23 |
| boot 镜像 | `v43`（`boot_b`） |
| 根分区 | `sda34`（原 Android `userdata`），ext4，UUID `f1e7a4c2-…`；`PARTNAME=linux` 的 `sda35` 是双系统计划、**未创建** |
| 最后验证 | 2026-12-24（GPU 合成、RDP 绑核、备份） |
| 发布态构建验证 | 2026-12-26：纯净 `linux-7.2.6` + 13 个补丁 + `venus_defconfig`，4 vCPU 冷编 **44 min 30 s 通过**；`Image` 29,829,632 B、669 个 `.ko`、`sm8350-xiaomi-venus.dtb` 90,148 B（**未上真机**，设备已坏） |
| 设备现状 | 2026-12-25 故障：黑屏、无 fastboot、无 9008。**无真机维护** |

## 2. 已知问题（按影响排序）

### 2.1 充电与电源（实验性）

- **充电慢**：OPPO USB-A 头仅 5 V/1 A（约 5 W）；PD 头 + C-C 线约 5 V/3 A（15 W）。Android 侧同一充电器可握手 8.7 V / 1.95 A，说明硬件支持 9 V，缺的是 Linux 侧电源栈的升压逻辑。
- **待机功耗**：s2idle ≈ 7–8 %/h，与「仅熄屏」同量级。长时间闲置建议关机。
- **关机**：ADSP 运行时固件会把 `SYSTEM_OFF` 变成热复位，必须先停 remoteproc 才能真断电，已由 `venus-poweroff.service` 处理。
- 电源与充电管理未做长期验证，**不要作为唯一主力系统**。

### 2.2 远程桌面

- gnome-remote-desktop 只有单线程 RFX 软编码：1440p ≈ 18–21 fps，1080p ≈ 33 fps。
- 已配 `CPUAffinity=4-7`（A78 + X1）的 drop-in，提升有限。
- 无硬件视频编码：Iris2 encoder 首帧触发 `HFI_ERR_SYS_NOC_ERROR (0x11)` → 整机硬复位，已放弃。
- Wi-Fi MAC 每次开机变化，导致 DHCP 地址漂移；RDP 保存凭据不生效。

### 2.3 图形

- **原生 Wayland 合成正常**；**XWayland 路径 GPU 合成花屏**。
- Electron 28+ 需 `ELECTRON_OZONE_PLATFORM_HINT=wayland`；其他 Chromium 系需 `--ozone-platform=wayland`。

### 2.4 未支持的外设

- 摄像头：上游无 SM8350 CAMSS 支持。
- 硬件视频编解码：见 2.2。

### 2.5 必须遵守的硬规则（否则变砖 / 死机）

1. **禁止 `rmmod` 运行中的 `qcom-iris`**：D 状态死锁，只能长按强制重启。
2. **禁止加载改动过签名的固件**。
3. ABL 只接受**一次** `fastboot boot` / 会话；主线 DTB 会被 ABL 拒绝，需要 integrated DTB 绕过。
4. GNOME 启动后 60 秒内崩溃会**永久关闭所有用户扩展**（2026-12-19 已踩过），任何可能崩桌面的改动要等 Shell 起来 ≥ 75 秒再试。
5. 每次重启 / 崩溃后先跑 `reproduce/scripts/baseline-check.sh` 再判断状态。

## 3. 设备故障说明（如实记录）

2026-12-24 傍晚刷回澎湃 OS4 后设备正常启动；17:42 插 OPPO 充电器做充电握手对照时，adb 会话中断，随后黑屏无响应。此后：

- 长按电源无法唤醒、插电不开机、宿主机无任何 USB 枚举（无 fastboot、无 9008）。
- 故障前对设备执行的全部是只读操作（`getvar`、`dd` 读算哈希、`cat` sysfs）与一次正常 `fastboot reboot`。
- 静置约 10 小时后接电源曾亮屏进入 Android 约 30 秒（电量 40 %），熄屏瞬间再次彻底无反应。

**没有证据表明故障与 Linux 电源管理相关**（Linux 侧脚本未写 PMIC / 充电寄存器，且故障发生在刷回 Android 之后），但作为移植项目必须如实声明：**电源与充电为实验性，硬件风险自负**。

## 4. 不在本仓库的内容

- 任何高通签名固件（`/lib/firmware` 下的 blob）：请用 `reproduce/scripts/` 的脚本从你自有的官方 ROM 包提取。
- 预构建的 rootfs 镜像：请用 `reproduce/` 的脚本自行构建（也避免把个人配置带进发布物）。
- 个人备份（文档、桌面数据）：从未进入本仓库。
- RDP / VNC 组件与凭据：已整体剔除，详见 `CREDITS.md` 第 6 节。
## 5. 相关文档

- 仓库总览与功能验收表：[README.md](README.md)
- 每个补丁解决什么问题：[oard/FINDINGS.md](board/FINDINGS.md)
- 系统里有哪些 venus-* 组件：[oard/COMPONENTS.md](board/COMPONENTS.md)
- 没做完的事（双系统 / 快充 / 相机 / 硬编）：[UNFINISHED.md](UNFINISHED.md)
- 从零构建与刷入：[eproduce/README.md](reproduce/README.md)