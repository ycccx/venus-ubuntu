# board/ — 板级适配源码与结论

这一部分是**给移植者的参考实现**：一台 SM8350（lahaina）设备要跑起 Ubuntu，具体哪些地方必须动、为什么必须动。
不关心构建流程、只想看"某个硬件问题怎么修"的人，从这里开始。

## 内容

```
board/
├── kernel/
│   ├── patches/0001…0013   # 13 个补丁，按子系统拆分，对上游 7.2.6 逐条 dry-run 通过
│   └── config/venus_defconfig   # 904 行，由实机 /proc/config.gz 导出
├── desktop/
│   ├── extensions/         # 8 个 GNOME Shell 扩展（含 install.sh）
│   └── patches/
│       ├── mutter/         # touch-mode 原生旋转、RDP 虚拟屏空指针修复
│       ├── pipewire/       # 脉冲音量曲线（线性/平方）二进制补丁脚本
│       └── sensors/        # iio-sensor-proxy / libssc / hexagonrpcd
├── modules/                # 树外驱动：触摸 fts-spi-venus、触感 aw8697
├── FINDINGS.md             # 补丁 ↔ 功能对照，逐条根因
└── COMPONENTS.md           # 系统里所有 venus-* 组件（服务/脚本/扩展）的清单与作用
```

## 补丁速查

详细根因见 [`FINDINGS.md`](FINDINGS.md)，这里只列"它治什么病"：

| 补丁 | 治什么 |
|---|---|
| 0001 | 8 核全开（`ARM64_HAS_32BIT_EL1` 能力冲突，默认只起 4 核） |
| 0002 | 睡眠不中止、不变成重启（含 `VENUS_V29_SUBORDINATE_SKIP`） |
| 0003 | **纯调试**：把 ramoops 保留内存尾部 8 MiB 当 trace 环形缓冲（默认构建不需要） |
| 0004 | 无数据线开机后插线不枚举 → 跟 VBUS |
| 0005 | K2 面板驱动 + DSI 时钟（1440×3200@120，DSC 10bpc/8bpp） |
| 0006 | ath11k 去掉 `PCI_DEV_FLAGS_NO_D3`，避免 D3 后无法恢复 |
| 0007 | PCIe 根端口保持 D0 + noirq 快速返回 |
| 0008 | WCN6855 六路稳压器电压 |
| 0009 | CS35L41 PCM 源恢复 + SM8350 声卡注册 |
| 0010 | geni serial 重载固件（原报 `Invalid line -19` / `-ENXIO`） |
| 0011 | q6v5 handover 只做一次；battmgr 温度单位 1e-5 ℃ |
| 0012 | PCIe GDSC `ALWAYS_ON`（睡眠变重启的真正根因，VENUS_V39） |
| 0013 | 设备树（基于社区 venus DTS 扩展，见下） |

> ✅ 这 13 个补丁在 2026-12-26 用纯净 `linux-7.2.6` 完整编译验证通过（4 vCPU 冷编 44 min 30 s，`Image` 29,829,632 B、669 个 `.ko`、`sm8350-xiaomi-venus.dtb` 90,148 B）。若你的内核小版本不同而报上下文偏移，按 hunk 手工落即可。

## 复用与归属

- **设备树（0013）** 源自社区作者 **Raffaele Tranquillini** 的 `sm8350-xiaomi-venus`（文件头 `Copyright (c) 2023, Raffaele Tranquillini`，BSD-3-Clause）。本项目在其上补了外设节点，**版权头与许可声明原样保留**。
- **0005 面板初始化序列** 由官方 ROM 运行时 DTB 解析得到，不含厂商源码。
- **0009 音频时序** 参考高通 / 厂商开源内核中的 CS35L41 与 SM8350 声卡实现。
- 其余补丁为本项目自行调试所得（GPL-2.0-only）。

完整列表见 [`CREDITS.md`](../CREDITS.md)。

## 两个已知的"别照抄"点

1. **0002 里混了调试开关**（`venus_irq_skip_resume`、`venus_irq_resume_limit`，挂在 `/sys/module/kernel/parameters/`）以及 `venus_pm_trace()` 埋点。它们会在热路径上改行为，建议自己构建时先剔掉。
2. **`board/desktop/extensions/` 里 8 个扩展是为 6.7 寸竖屏手机写的**，横屏平板/桌面不必启用，`venus-power-menu` 依赖 GNOME 50 的 `QuickMenu` API。