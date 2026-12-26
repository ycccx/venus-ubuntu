# 来源与致谢

本项目大量站在别人肩膀上。以下按"贡献大小"排列，凡代码/文本来自他人之处，**原始版权头与许可声明一律保留未改**。

## 1. 设备树与机型支持

| 来源 | 用在哪 | 许可 |
|---|---|---|
| **Raffaele Tranquillini** — `sm8350-xiaomi-venus` 设备树（Linux 主线社区） | `board/kernel/patches/0013` 的基础；本项目在其上补外设节点 | BSD-3-Clause（文件头 `Copyright (c) 2023, Raffaele Tranquillini`） |

小米 11 能在主线上有基本可用的 DTS，主要功劳在这份工作。如果后续有人继续推进 venus，建议优先把改动回流上游而不是留在本仓库。

## 2. 内核

| 来源 | 用在哪 |
|---|---|
| **Linux 主线 7.2.6** | 全部补丁的基线；`board/kernel/patches/*` 为 GPL-2.0-only 衍生作品 |
| 主线 **ath11k / ath12k**、**freedreno/msm**、**qcom 系列驱动** 的维护者与贡献者 | 本项目只是在上游基础上做机型适配，未重写子系统 |
| 高通 / 厂商开源内核中的 **CS35L41 + SM8350 声卡**、**pmic5 charger** 实现 | `0009` 音频时序、快充遗留项的分析参考（只参考实现思路，未拷贝代码） |

## 3. 桌面与用户态

| 来源 | 用在哪 | 许可 |
|---|---|---|
| **GNOME Shell 50 / mutter 50.1** | `board/desktop/extensions/` 8 个扩展；`board/desktop/patches/mutter/` 两个补丁（原生 touch-mode 旋转、虚拟屏空指针修复） | 扩展为 MIT；mutter 补丁随上游 GPL-2.0+ |
| **PipeWire** | `board/desktop/patches/pipewire/` 的音量曲线补丁脚本（对 `.so` 做二进制替换，非源码补丁） | MIT |
| **iio-sensor-proxy** | `board/desktop/patches/sensors/` 自动旋转相关补丁 | 遵循其上游许可 |
| **libssc**（高通 SSC 传感器） | 同上 | 遵循其上游许可 |
| **hexagonrpcd**（`hexagonrpc`） | `board/desktop/patches/sensors/hexagonrpcd-registry-files.patch`，让传感器服务能读到 ADSP 的 registry 文件 | 遵循其上游许可 |

> 上面三项的具体许可条款请以对应上游仓库为准；本仓库只保留补丁，不重分发其源码或二进制。

## 4. 面板与固件信息

- **K2 面板初始化序列**（`0005`）由官方 ROM 的运行时 DTB 解析得到，不含厂商源码，也不含任何签名固件。
- **WCN6855 稳压器电压**（`0008`）、**PCIe / GDSP 电源域**（`0007`、`0012`）来自对公开 DTS 与上游驱动默认值的交叉比对 + 真机试错。

## 5. 工具链

`mmdebstrap`、`debootstrap`、`fastboot`（Android platform-tools）、`f2fs-tools`、`zstd`、`patchutils`、`qemu-user-static`。教程里用到时会给出版本。

## 6. 特别说明

- **RDP 相关**：本项目删除了自用的 RDP 网关、CPU 调速与布局助手，只保留了 mutter 的虚拟屏空指针修复——那是上游 bug，谁用 RDP 都会踩。
- **不含**：任何高通签名固件、任何第三方 ROM 的整包、任何个人备份。固件请自备官方 ROM 用 `reproduce/scripts/` 提取。