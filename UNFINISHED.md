# 没做完的事

按"对后来者价值"排序。每条都写清**做到哪一步、卡在哪、下一步该怎么做**，而不是只列个标题。

---

## 1. 双系统共存（Android + Ubuntu）— 方案定稿，未落到真机

**这一条最可惜**：2026-12-18 就把可行性和分区方案查清、代码也预留好了，2026-12-24 刷回澎湃 OS4 之后正准备做，设备当晚就坏了。

### 1.1 定下的方案（A）

| 步骤 | 做法 |
|---|---|
| 分区 | 缩 `sda34`（`userdata`，原始 224.59 GiB，LBA 2,785,280–61,659,130）尾部，新建 `sda35`，GPT 分区名 `linux`，类型用通用 Linux filesystem `0FC63DAF-8483-4772-8E79-3D69D8477DE4` |
| 容量 | Android 保留 80–100 GiB（含 VAB OTA 快照余量），Linux 拿 124–144 GiB |
| 引导 | 用**当时不活跃**的槽放 Linux（我们当时 `a` 活跃，所以计划给 `b`；若你的 `b` 活跃，就换成 `a`）。Android OTA 会覆写两个槽的 boot，需要重刷，但不动 `sda35` |
| 风险 | R3。只碰 LUN0 尾部；GPT 可还原、EDL 可救 |

**`vinit` 已经为这条路预留好了**（当年就是按双系统设计的）：

- `prepare_root()` 先 `find_part("linux", …)`，找不到才回退 `find_part("userdata", …)`；
- 强制校验根分区上的 `/etc/venus-root` 文件以 `venus-linux` 开头。

也就是说：只要新分区叫 `linux`，**当时的 boot 镜像不用改**就能从 `sda35` 切根。

### 1.2 双系统相关的代码适配（已改，未在双系统布局上实测）

- `reproduce/overlay/usr/local/sbin/venus-disk-guard`：原版硬编码「保护 `sda1..sda33`、放行 `sda34`」——在双系统下 root 变成 `sda35`，就会把 Android 的 `userdata`（`sda34`）留成可写。
  现已改成**运行时用 `findmnt -n -o SOURCE /` + `lsblk -no PKNAME` 反查根分区**，保护同一块盘上除根以外的所有分区：
  单系统（root=`sda34`）行为与原来逐字等价，双系统（root=`sda35`）自动保护到 `sda34`。**双系统布局未实测。**
- `venus-firstboot`：无需改，用 `findmnt` 动态找根设备，`sda35` 一样能 `resize2fs`。
- `vinit`：本就按 `linux` 分区优先设计，见 1.1。

### 1.3 F2FS 缩容到底可不可行（查证结论）

**结论：可行，但"保留 Android 数据"这条路的每一环都没在 venus 上验证过；推荐走"清数据重装"。**

**离线工具：`resize.f2fs` 真的能缩，只是文档没写。**

- `f2fs-tools ≥ 1.14.0` 的 `fsck/resize.c` 里有完整的 `f2fs_resize_shrink()`；目标扇区数小于当前容量时**必须同时传 `-s`（safe resize）**，否则代码直接断言退出：`Nothing to resize, now only supports resizing with safe resize flag`。
- man page 至今（1.16.0-2）仍写 "Current version only supports expanding"，属**文档滞后**，别被它劝退。
- 关键提交：`1ccd8313ba54`（2018-11-21，Daniel Rosenberg，引入 safe_resize 缩容路径）、`5263ae25fbab`（2021-04-12，Chao Yu，修缩容前未检查剩余空间导致 `invalid crc_offset: 0`）。
- 操作前提：**离线（已卸载）**、先 `fsck.f2fs` 干净、空闲空间足够、目标大小按 section 对齐（常见 2 或 4 MiB 整数倍）。
- 版本建议 ≥ 1.16.0 或 2025–2026 的 git 静态编译版，别用老 TWRP 里那个。

**拦路虎：`dm-default-key`。**

小米 11 的 `/data` 是 `f2fs … inlinecrypt` 挂在 `dm-default-key` 之上（实测 `mounts.txt` 第 78 行）。`resize.f2fs` 面对的是解密后的块设备语义，**不能直接怼加密的裸分区**。两条出路：

1. **在线缩容**：Linux 从 5.4 起就有 `F2FS_IOC_RESIZE_FS` 的在线裁剪（`04f0b2eaa3b3`，2019-07-02，Qiuyang Sun），可在 Android 运行时穿透加密层缩容。社区实现见 `f2fs-online`（`mu300-linux` PR #468）。
   **但**：pinned 文件（不可 GC 搬移）会卡死尾部缩容，直到 2026-08 的 `c966d29e01bb`（Daeho Jeong）加了 `resizable_tail_secno=%u` 与 `pinned_area_max_secno` 才好；**Android 5.4 / 5.15 / 6.1 的 GKI 都不含这个 2026 新特性**，SM8350 的 5.4 内核上能否跑通属**未知**。
2. **离线改 GPT + 清数据重装**：直接改分区表，让 Android 首次开机按新边界重新加密格式化 `userdata`。多个 SM8650 双系统项目（如 `TB710FU` 澎湃 OS4）最终都选了这条。

**所以实践上最优路径是：**

```
备份 Ubuntu 侧资产 → 改 GPT（缩 sda34 尾部 / 建 sda35）→ 刷回干净 Android（首启自动格式化新 userdata）
→ 部署 Ubuntu 到 sda35 → 改 venus-disk-guard → 验证两边互不干扰
```

本项目当时的处境正好利好这条：手机已是 Ubuntu 单系统，原 Android `userdata` 早被覆盖，**首次切双系统不存在"保留旧数据"的包袱**。

**仍未验证的一个点**：`resize.f2fs -s` 缩出来的 F2FS，能否被 venus 那套 5.4 Android 内核（5.4.274 / 5.4.302）无报错挂载——没机会实测。

---

## 2. 快充 — 硬件能谈 9 V，Linux 侧没写

- 实测：OPPO USB-A 头只有 **5 V/1 A**；PD 头 + C-C 线 **5 V/3 A**。
- 同一套充电器在 Android 侧能握手 **8.7 V / 1.95 A**，说明 PMIC 与线材都支持高压，**缺的是 Linux 电源栈的电压协商**。
- 方向：`pmic5`/`smb5` charger 驱动的 HVDCP 检测（QC 2/3 class A）或启用 USB PD 协议栈，让 Type-C 口走 `try_snk` 高档位。
- 当时的计划：先回 Android 用 `dmesg` 抓一次成功握手的寄存器序列做对照，再回来改驱动。设备损坏，此线终止。

## 3. 摄像头 — 上游没有 SM8350 CAMSS

主线内核没有 SM8350 的 CAMSS / ISP 支持，不是"配置没开"，是**驱动不存在**。要做得从零写 CAMSS + 用厂商用户态 daemon 的替代方案，工作量远超本项目。只做了闪光灯（`venus-flashlight` 扩展）。

## 4. 硬件视频编码 — 失败，已收口

- 目标：Iris2（`/dev/video1`）跑 H.264 编码，给 RDP 降 CPU 占用。
- 现象：encoder 初始化成功，**首帧**即触发 `HFI_ERR_SYS_NOC_ERROR (0x11)`，整机硬复位。
- 排查到：不是固件签名问题，怀疑 SM8350 Gen1 的电源域 / 固件通道 / 驱动绑定三者之一；公开生态里没有 SM8350 硬编成功案例。
- 处理：测试补丁已从设备与构建树移除，改用 CPU 软编 + 调频。**解码（qcom-iris）不受影响**，日常视频播放正常。

## 5. 零散未完成

| 项 | 现状 | 下一步 |
|---|---|---|
| Wi-Fi MAC 每次开机变 | 导致 DHCP 地址漂移，RDP 保存的地址失效 | 查 ath11k 读校准区的顺序，或从 `persist` 分区补 MAC |
| XWayland GPU 合成花屏 | 原生 Wayland 正常，XWayland 下花屏 | 疑似 freedreno + XWayland 的 modifier 协商，未定位 |
| 传感器 | 只做了"够用集合"（自动旋转、亮度），未全量 | iio-sensor-proxy / libssc 补丁已在 `board/desktop/patches/sensors/` |
| 内核外模块与内核树两份源码 | ✅ **已核对完**：触摸、触感在树里没有对应物；`venus_pm_trace` 本地是 v25（142 行）、树里是 v41（204 行），已按"树为准"处理；`qcom-iris` 树里是上游、本地是实验副本。详见 [`board/modules/README.md`](board/modules/README.md) | — |
| 补丁拆分为功能 / 调试两套 | 0001/0002/0003/0007 里混有 trace 与调试开关 | 拆完需重新编译验证（构建机磁盘不足，未做） |
| 13 个补丁的编译验证 | 只做了 `patch --dry-run` | 首次完整构建时确认 |

## 6. 设备故障本身

2026-12-24 17:42 插 OPPO 充电器做握手对照时 adb 断连，随后黑屏、无 fastboot、无 9008；静置 10 小时后曾亮屏进 Android 约 30 秒（电量 40 %），熄屏瞬间再次彻底无响应。判断为硬件问题（疑似虚焊）。

故障前对设备执行的全是只读操作（`getvar`、`dd` 读算哈希、`cat` sysfs）与一次正常 `fastboot reboot`。**没有证据表明与 Linux 电源管理相关**（Linux 侧脚本从未写 PMIC / 充电寄存器，且故障发生在刷回 Android 之后），但作为移植项目如实记录在这里。