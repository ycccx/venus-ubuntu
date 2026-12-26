# 补丁与功能对照

本文逐条说明 `board/kernel/patches/` 里每个补丁解决的是什么问题、对应设备的哪个功能，以及它是**功能补丁**还是**调试补丁**。

> 结论先说：13 个补丁里 **10 个是纯功能补丁**，`0003` 是纯调试设施，`0001` `0002` `0007` 里混有调试代码。发布前建议拆成 `patches/`（功能）与 `patches-debug/`（调试）两套，理由见文末。

## 总表

| 补丁 | 作用 | 对应功能 | 性质 |
|---|---|---|---|
| 0001 arm64-cpufeature-process | 放宽 `ARM64_HAS_32BIT_EL1` 的「全核一致」要求 | **8 核全开**（否则 CPU4–7 起不来） | 功能 + 少量 trace |
| 0002 suspend-reboot-irq | s2idle 主路径与 `pm_async=0` 下的 resume 顺序调整 | **睡眠不重启** | 功能 + 大量 trace |
| 0003 pm-trace | ramoops 尾部环形缓冲的持久化日志 | 调试设施（睡眠问题取证） | **纯调试** |
| 0004 usb-dwc3-qcom | 跟随真实 VBUS、插拔时强制 PHY 重新上电 | **USB 插线即枚举**（无数据线开机后插线） | 功能 |
| 0005 drm-dsi-venus-panel | DSI 位时钟覆盖 + K2 面板驱动（DSC/PPS/亮度） | **屏幕点亮、亮度、120 Hz** | 功能 |
| 0006 wifi-ath11k | 端点随根端口一起挂起、不再钉在 D0 | **Wi-Fi 睡眠/唤醒不炸** | 功能 |
| 0007 pcie-qcom | 根端口保持 D0 时跳过 suspend/resume | **睡眠不卡死**（v30 卡在 0000:00:00.0） | 功能 + trace |
| 0008 bluetooth-qca | WCN6855 六路稳压器电压固定 | **蓝牙可用** | 功能 |
| 0009 audio-cs35l41-sndcard | CS35L41 DSP/PCM 源恢复 + SM8350 声卡 | **扬声器/听筒正常出声** | 功能 |
| 0010 serial-geni | 协议不是 UART 时重载固件而不是报 `-ENXIO` | **串口控制台可用** | 功能 |
| 0011 remoteproc-pmic-glink | q6v5 handover 只处理一次；battmgr 温度单位 1e-5 ℃ | **电量上报、开机不刷错误** | 功能 |
| 0012 clk-gcc-sm8350 | PCIe GDSC 标记 ALWAYS_ON | **睡眠变重启的根因修复** | 功能 |
| 0013 arm64-dts-venus | 设备树（基于社区 venus DTS 扩展） | 整机硬件描述 | 功能 |

## 逐条说明

### 0001 — 让 8 个核都能起来

`arch/arm64/kernel/cpufeature.c`：`ARM64_HAS_32BIT_EL1` 是 system-wide capability，要求所有 CPU 都支持 32-bit EL1。A55 小核支持，Cortex-X1/A78 大核在 EL1 不支持，于是 CPU4–7 在启动时被判「Detected conflict for capability 4」直接离线。

修法是允许「late CPU 缺少该能力」而不判冲突。语义影响仅限 KVM 的 32-bit guest 假设，本项目不用 KVM。

`arch/arm64/kernel/process.c` 里的改动只是加了 `venus_pm_trace()` 埋点（关机路径），没有功能变化。

### 0002 — 睡眠路径

三部分：

1. **功能**：`drivers/base/power/main.c` 的 `VENUS_V29_SUBORDINATE_SKIP` —— `pm_async=0` 时没有设备是异步的，`dpm_resume_noirq` 不必再遍历 children/consumers、也不必拿 `dpm_list_mtx`（这个锁在 venus 上曾导致 resume 永久挂起）。
2. **诊断开关**：`kernel/irq/pm.c` 加了 `venus_irq_skip_resume` / `venus_irq_resume_limit` 两个 `core_param`，用来在不重编译的情况下定位「哪个 IRQ 的 resume 把机器搞复位」。
3. **埋点**：`suspend.c`、`reboot.c`、`wakeup.c`、`cpuidle.c`、`psci.c` 里大量 `venus_pm_trace()`，用于确认关机走的是 `SYSTEM_OFF` 还是被固件改成了热复位。

### 0003 — 调试设施（不要随发布版编译）

`kernel/power/venus_pm_trace.c`：把紧凑记录写进 ramoops 保留内存的尾部（`0xe9c80000..0xe9cb7fff`），每次写完做 cache 清理，机器被固件热复位后仍能从 `/proc/venus_pm_trace` 读回最后一次启动的轨迹。

源码注释自己写着 *"Temporary diagnostic for Venus s2idle debugging; remove before release."*。它的价值在于「睡眠变重启」这类问题的取证方法，可以作为 `patches-debug/` 保留，但**不应进入默认构建**。

### 0004 — USB 插线不枚举

设备树没有 extcon，glue 在 probe 时打开的 VBUS override 会永久伪装「有 VBUS」，拔线永远感知不到，下一次插线停在 `not attached`，只能靠 `venus-usb-guard` 15 秒后重置控制器。

补丁改为跟随 `qcom-battmgr-usb` 的真实 VBUS 状态：掉线时撤掉 override，回来时强制走一次真正的 `phy_exit/phy_init`（把引用计数清零再拉起），并在系统 suspend 前后正确停/恢复 500 ms 轮询。v42 修「PHY 查找失败后永远禁用」，v43 修「拔线时不要真的把 PHY 关掉，否则 suspend 里 soft_connect 失败」。

### 0005 — 屏幕

- `dsi_host.c`：允许从面板 DT 覆盖 DSI 位时钟（`vendor panel-clockrate`），并修正 VCO→byte/pixel 时钟换算。
- `panel-xiaomi-venus-k2.c`：三星 DDIC 命令模式 DSC 面板，1440×3200@120 Hz，2 slice / slice 720×50 / 10bpc / 8bpp。PPS 直接使用原厂 128 字节序列，并让 `drm_dsc_config` 与硬件寄存器同源，否则解出来是花屏。
- 三个容易踩的点都写在注释里：vddd 1.2 V 由 GPIO83 控制（缺它全黑无背光）、reset 序列不能多一次 `set(1)`（会把面板一直按在复位里，DCS 回读全 -110）、亮度 11 bit 必须大端发（小端会把 0x04CC 发成 CC 04，表现为跳挡和 20% 黑屏）。

### 0006 — Wi-Fi 与睡眠

`VENUS_V38`：不再给 ath11k 端点设 `PCI_DEV_FLAGS_NO_D3`。端点与根端口一起挂起、链路随控制器断电再回来；若强行把端点留在 D0 而控制器电源域被关，控制器的 MSI 状态会变脏，每次 resume 都以 SoC 复位结束。

### 0007 — PCIe 根端口

`VENUS_V31`：如果下游存在被钉在 D0 的端点，控制器、链路、OPP、interconnect 一律不动；空的插槽不训练链路，直接在 resume_noirq 里返回，省掉 1 秒超时。`pci-driver.c` 里对「保持 D0 的根端口」在 noirq 阶段快速返回 —— v30 的 trace 就是停在 `0000:00:00.0` 再也不动。

### 0008 — 蓝牙供电

WCN6855 的六路稳压器（1.008 / 1.008 / 1.344 / 1.344 / 2.8 / 1.888 V）在 `qca_init_regulators()` 里按 SoC 类型固定设置，否则默认电压不够，蓝牙起不来。

### 0009 — 音频

两部分：

- `cs35l41.c`：主线驱动只在 `cs35l41_dsp_audio_ev()` 里发 RESUME/REINIT 邮箱命令，而首次播放时固件还没 running，命令永远发不出去，固件停在暂停态、功放被按住。补丁按厂商时序在 `GLOBAL_EN` 之后补发；另外解决 `GLOBAL_EN` 上电把 `DAC_PCM1_SRC` 复位回 ASP(0x08) 的问题（DSP1 保护会静默失效），用延迟 work 在芯片稳定后切回 DSP(0x32)。还加了 `cspl` debugfs 接口用于读写保护算法系数。
- `sm8350-sndcard.c`：TDM 机器驱动，按 Android 的行为配 32-bit slot / 24-bit ASP word / S24_LE，并用 component op 直接写 CS35L41 的 `REFCLK_FREQ`/`PLL_CLK_EN`（只走 `set_sysclk()` 到不了 DAI op，PLL_UNLOCK 会一直挂着）。

### 0010 — 串口控制台

`qcom_geni_serial` 原来在 `proto != GENI_SE_INVALID_PROTO` 且不是 UART 时直接 `-ENXIO`（表现为 `Invalid line -19`，UART18 根本不 probe）。改为只要不是 UART 就重新加载 UART 固件。

### 0011 — remoteproc / 电量

- `qcom_q6v5.c`：handover 只处理一次，避免固件反复置位刷日志。
- `qcom_battmgr.c`：固件上报的温度单位是 1e-5 ℃，按 1e-1 解析会得到荒谬数值。

### 0012 — 睡眠变重启的根因

`VENUS_V39`：SM8350 的 PCIe 控制器挂在 `gcc` 的 PCIe GDSC 下。s2idle 时 genpd 一看到域内设备都 suspend 就把域断电，控制器寄存器（包括 WCN6855 写 MSI 的 doorbell RAM）全丢；而 0007 又让控制器保持 D0 不重新初始化，第一次 MSI 就来自半死的控制器 → PCIe fatal error → SoC 复位。把两个 GDSC 标成 `ALWAYS_ON` 后，睡眠与关机都正常了。

### 0013 — 设备树

`sm8350-xiaomi-venus.dts/.dtsi`，**基于社区已有的 venus 设备树**（文件头保留 `Copyright (c) 2023, Raffaele Tranquillini`，BSD-3-Clause），在其上补齐了本项目实测需要的外设：K2 面板、CS35L41、ath11k、battmgr、USB、PCIe、触摸、传感器等。发布时必须保留原始版权头与 BSD-3-Clause 声明。

同一个补丁还改了一行 `arch/arm64/boot/dts/qcom/Makefile`（`dtb-$(CONFIG_ARCH_QCOM) += sm8350-xiaomi-venus.dtb`）。**没有这一行，`make dtbs` 根本不会编出 venus 的 DTB**——2026-12-26 的复现构建就是靠这条发现补上的（补上后 DTB 90,148 B，编译通过）。

## 为什么建议拆成两套补丁

1. `0003` 把 8 MB 的 ramoops 尾部当作自己的环形缓冲，属于**侵入式调试设施**，长期开着会占用崩溃转储空间。
2. `0002` 的两个 `core_param` 是给「不重编译改行为」用的，属于调试开关，不应作为产品默认。
3. `venus_pm_trace()` 在 0001/0002/0007 的热路径上（resume_noirq、IRQ resume）每次打一条记录，对睡眠/唤醒时序本身有可测影响 —— 调试工具不应改变被观测对象。

拆法：`patches/` 只保留功能 hunk；`patches-debug/` 保留 0003 与 0001/0002/0007 的埋点版本，并在 `docs/` 说明「仅在排查睡眠问题时叠加」。

> 2026-12-26：现有 13 个补丁（未拆分版本）已在纯净 7.2.6 上完整编译通过。拆分后仍需再编一次。