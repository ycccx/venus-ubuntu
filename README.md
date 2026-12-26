# Venus-Ubuntu — 小米 11（venus / SM8350）Ubuntu 移植档案

把一台小米 11 跑成**持久的 Ubuntu 26.04 + GNOME 50（Wayland）**：Linux 直接接管原 `userdata` 分区（`sda34`），引导写在一个**非活跃**的 boot 槽里，另一个槽保留原厂 Android 作为退路。内核为上游 `7.2.6`。

> 「缩小 `userdata` 另建 `linux` 分区、与 Android 真正共存」是当时计划中的下一步，**没有落地**（设备在动手前损坏）。方案、分区参数与 F2FS 缩容的可行性都记在 [`UNFINISHED.md`](UNFINISHED.md) 第 1 节，照做之前请当成"提案"而不是"说明书"。

> ## ⚠️ 状态：已停止真机维护
>
> 测试机 2026-12-25 故障（黑屏、无 fastboot、无 9008），此后无法再做任何实机回归。
> **最后验证版本：boot `v43` / 内核 `7.2.6-sm8350 #25`（2026-12-24）**，下表功能均在该版本上真机验收过。
>
> 所以这里发布的不是 ROM，而是 **源码 + 可复现的构建与刷入流程**：有能力的人自己构建、自己刷、自己接着修。
> **本仓库不含任何预构建镜像**（原因见 [`reproduce/README.md`](reproduce/README.md)）。
> 2026-12-26 已用一个**纯净的 7.2.6 源码树 + 13 个补丁 + `venus_defconfig`** 完整编译验证通过（4 vCPU，44 min 30 s）。

## 仓库分两部分

| 目录 | 面向谁 | 里面是什么 |
|---|---|---|
| [`board/`](board/README.md) | 想移植同 SoC / 同机型，或只想抄某一个硬件修复的人 | 13 个内核补丁 + defconfig、8 个 GNOME 扩展、mutter / PipeWire / 传感器补丁、**逐条根因记录（含失败的尝试）** |
| [`reproduce/`](reproduce/README.md) | 想在自己机器上从零做出一套可用系统的人 | 01–07 分步教程、rootfs overlay（systemd 单元 / udev / 脚本）、构建与打包脚本 |

配套文档：

- [`STATUS.md`](STATUS.md) — 已知问题、必须遵守的硬规则（违反会变砖）、设备故障如实记录
- [`UNFINISHED.md`](UNFINISHED.md) — 没来得及做的事：双系统共存（含 F2FS 缩容可行性调研）、快充、相机、硬件编码
- [`CREDITS.md`](CREDITS.md) — 复用了谁的东西、按什么许可

## 实测到什么程度

| 功能 | 状态 | 说明 |
|---|---|---|
| 启动 / 持久系统 | ✅ | Ubuntu 26.04 arm64，装进原 `userdata` 分区（`sda34`，ext4），`sda1..sda33` 每次开机设只读 |
| 显示 | ✅ | 2K AMOLED，K2 面板驱动，DSI 1.36 GHz，1440×3200@120 |
| GPU | ✅ | freedreno / msm，**原生 Wayland 合成正常** |
| 触摸 | ✅ | 含熄屏唤醒后的轮询修复（实测手感已验收） |
| 音频 | ✅ | CS35L41 + SM8350 声卡，扬声器 / 耳机 / 蓝牙 |
| Wi-Fi / 蓝牙 | ✅ | ath11k（含省电策略，延迟 43 ms → 3 ms）、hci_qca |
| 睡眠 / 关机 | ✅ | s2idle ≈ 7–8 %/h；关机需先停 ADSP remoteproc 才能真断电 |
| USB | ✅ | 无数据线开机后插线不枚举的问题已修（dwc3 PHY 引用计数） |
| 远程桌面 | ➖ | **不含 RDP 组件**（自用件，含个人凭据，已剔除）。g-r-d 只有单线程 RFX 软编码，自行配置上限约 1440p 18–21 fps |
| 摄像头 | ❌ | 上游无 SM8350 CAMSS 支持 |
| 硬件视频编码 | ❌ | Iris2 encoder 首帧 `HFI_ERR_SYS_NOC_ERROR` → 整机复位，已放弃 |
| 快充 | ❌ | 仅 5 V/1 A；PD 头 + C-C 线 5 V/3 A。Android 侧可握手 8.7 V，Linux 电源栈未实现 |
| XWayland | ❌ | GPU 合成花屏；原生 Wayland 正常（Electron 需 `ELECTRON_OZONE_PLATFORM_HINT=wayland`） |

## 目录

```
venus-ubuntu/
├── board/                    # ① 板级适配（给移植者参考）
│   ├── kernel/
│   │   ├── patches/          # 0001–0013，可干净应用到上游 linux-7.2.6
│   │   └── config/           # venus_defconfig（由实机 .config 导出）
│   ├── desktop/
│   │   ├── extensions/       # 8 个 GNOME Shell 扩展 + 安装脚本
│   │   └── patches/          # mutter / pipewire / iio-sensor-proxy / libssc / hexagonrpcd
│   ├── modules/              # 树外驱动源码：触摸 fts-spi-venus、触感 aw8697
│   ├── FINDINGS.md           # 每个补丁解决什么问题、根因是什么
│   └── COMPONENTS.md         # 系统内所有 venus-* 组件清单与作用
├── reproduce/                # ② 复现构建与刷入
│   ├── docs/01…07            # 从零到开机、到回滚
│   ├── overlay/              # 装机时要落进 rootfs 的文件
│   ├── boot/                 # vinit 源码 + initramfs 打包脚本
│   ├── rootfs/               # 根文件系统构建脚本
│   ├── tools/                # venus_flash.py（带确认词的刷写工具）
│   └── scripts/              # 内核构建脚本 + 只读体检
├── STATUS.md
├── UNFINISHED.md
└── CREDITS.md
```

## 快速开始

按顺序读 [`reproduce/docs/`](reproduce/docs/)：

1. `01-前置条件.md` — 解锁、底包、构建机、依赖
2. `02-分区与备份.md` — GPT 备份、切 `linux` 分区
3. `03-构建内核.md` — 打补丁、defconfig、Image 与模块
4. `04-构建-rootfs.md` — Ubuntu arm64 base + overlay
5. `05-组装-boot.md` — vinit / initramfs / integrated DTB / boot.img
6. `06-刷入与首启.md` — fastboot 顺序与首启验收
7. `07-回滚.md` — 退回纯 Android

> 教程按 2026-12-24 最后一次成功的流程整理；设备已无法回归，与文档不符处以你自己的实测为准。

## 构建环境（最后一次成功构建）

| 项目 | 值 |
|---|---|
| 构建机 | Debian 13.7（trixie），4 vCPU / 6 GiB |
| 交叉编译器 | `aarch64-linux-gnu-gcc` (Debian 14.2.0-19) 14.2.0 |
| binutils | GNU ld 2.44 |
| 源 | 上游 `linux-7.2.6.tar.xz` + `board/kernel/patches/*` |
| 版本串 | `Linux version 7.2.6-sm8350 #25 SMP PREEMPT` |

## 许可

| 部分 | 许可证 |
|---|---|
| `board/kernel/`、`board/desktop/patches/` 中的内核衍生代码与补丁 | **GPL-2.0-only**（[`LICENSE`](LICENSE)） |
| `board/desktop/extensions/`、`reproduce/boot/`、`reproduce/rootfs/`、`reproduce/tools/`、`reproduce/scripts/` 等独立工具与扩展 | **MIT**（[`LICENSES/MIT`](LICENSES/MIT)） |
| `reproduce/docs/` 与所有 `.md` 文档 | **CC BY 4.0** |

第三方代码保留其原许可，见 [`CREDITS.md`](CREDITS.md)。

## 免责声明

- 这是**实验性移植**，不是官方固件。刷机有变砖风险，后果自负。
- 电源与充电管理**未做长期验证**，不要作为主力机的唯一系统。
- 本仓库**不含**高通签名固件（`/lib/firmware` 下的 blob），需要你自己从持有的官方 ROM 提取（做法见 `reproduce/docs/04` 与 `reproduce/scripts/README.md`）。
- 与小米、高通均无关联。