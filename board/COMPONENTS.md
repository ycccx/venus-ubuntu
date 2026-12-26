# 系统组件清单（内核之外的全部自研内容）

内核补丁只覆盖 `linux-7.2.6` 源码树里的 33 个改动 + 7 个新文件。真正让这台机器「好用」的东西大部分在内核外面，全部列在这里，避免发布时漏掉。

> 数据来源：原工作区部署目录的源文件。与手机 rootfs 备份里的安装版本做交叉核对——**未完成，设备已损坏，无法再做**。

## 1. GNOME Shell 扩展（8 个）

| 扩展 | 作用 |
|---|---|
| `venus-power-menu@venus.local` | **长按电源键弹出的电源菜单**（关机 / 重启 / 锁屏），替代 GNOME 默认行为 |
| `venus-rotate@venus.local` | 屏幕旋转（v3：扩展内禁止同步 D-Bus 调用，否则卡 Shell） |
| `venus-auto-rotate@venus.local` | 依据传感器自动旋转 |
| `venus-brightness-fix@venus.local` | 亮度调节（v4） |
| `venus-touch-bar@venus.local` | 触摸栏 / 手势条 |
| `venus-osk-auto@venus.local` | 屏幕键盘自动弹出（v12：识别硬件键盘，RDP 会话不弹） |
| `venus-ime-bar@venus.local` | 输入法候选条定位 |
| `venus-flashlight@venus.local` | 手电筒 |

## 2. systemd 单元（22 个）

**电源与睡眠**：`venus-poweroff`（关机前停 ADSP，否则变热复位）、`venus-powerkey`、`venus-suspend-prep`、`venus-suspend-mode`、`venus-idle-suspend(.timer)`

**外设**：`venus-usb-guard`（USB 插拔自愈）、`venus-audio`、`venus-cspl-rearm`、`venus-rcv-vol-sync`、`venus-dt2w`、`venus-bluetooth-ready`、`venus-iris-bootcheck`

**网络与显示**：`venus-wifi-powersave`、`venus-wifi-powersave-policy`（动态策略，RTT 43→3 ms）、`venus-gpu-tuning`

**系统**：`venus-disk-guard`（保护 Android 分区不被误写）、`venus-firstboot`（首启扩分区）、`venus-zram(.service/.timer)`、`venus-ab-slot-fix`、`hexagonrpcd`

## 3. `/usr/local/sbin` 脚本

`venus-bringup`、`venus-firstboot`、`venus-disk-guard`、`venus-usb-guard`、`venus-audio-manual`、`venus-dt2w`、`venus-idle-suspend`、`venus-zram-setup` 等，共 17 个（`venus-x11vnc` 已删）

## 4. 桌面与库补丁

| 组件 | 补丁 | 作用 |
|---|---|---|
| mutter 50.1 | `mutter-touchmode-native-v1.patch` | 原生 touch-mode 自动旋转 |
| mutter 50.1 | `mutter-rdp-virtual-monitor` | RDP 虚拟显示器 |
| PipeWire | `pipewire-volume-linear` / `-square` | 音量曲线（人耳线性） |
| iio-sensor-proxy | 4 个补丁 | SSC 传感器、方向心跳、未声明通道 |
| libssc | 2 个补丁 | venus 传感器枚举 |
| hexagonrpcd | `hexagonrpcd-registry-files.patch` | 传感器 registry |

## 5. 内核外模块（不进内核树）

只有两个是真的树外，已连同源码发布在 [`modules/`](modules/)：

| 模块 | 说明 | 状态 |
|---|---|---|
| `fts-spi-venus`（触摸） | STM FTS on SPI11，源自社区 venus-mainline，本项目加轮询/dt2w/pm | 最终版 `dt2w-pm2`，用户验收手感 |
| `aw8697`（触感） | AW8697 on i2c6 0x5a，修了 `RAM_LOOP` boost 缺陷 | 功能通、**调校未完成**（幅度偏大） |

其余同名目录都是**已被取代或不属于本机**的历史版本，不发布：`venus_usb_vbus`（被内核补丁 `0004` 取代）、`qcom-hv-haptics`（备选线，非本机马达）、`iris/vmsrc*`（编码线实验副本，树里是上游）、`power/s2idle/venus_pm_trace.c`（v25 旧版，树里是 v41）。

核对方法与证据见 [`modules/README.md`](modules/README.md)。

## 6. 启动链（内核之外、必须发布的部分）

| 文件 | 作用 |
|---|---|
| `vinit.c`（46 KB） | 自研 init：按 `PARTNAME=linux`（其次 `userdata`）+ `/etc/venus-root` 标记挂载根分区并 `switch_root` |
| `make_persist_initramfs.py` | 组装 initramfs |
| `make_integrated_dtb.py`（55 KB） | 合并 vendor DTB 与主线 DTB，绕过 ABL 拒收主线 DTB |
| `build_persist_boot.py` | 打包 boot.img |
| `venus_flash.py` | 刷写编排 |

## 7. rootfs 构建

`build_persist_rootfs.py`、`build_rootfs_persist.sh`（debootstrap + overlay + 首启脚本）

## 8. 隐私处理结果（发布时逐项核对过）

| 项 | 处理 |
|---|---|
| `venus-x11vnc` 与 `x11vnc.desktop` 自启动 | **已删**；`venus-firstboot` 里生成 VNC 密码的那段代码也一并删除，现在它只做 `resize2fs` |
| RDP 网关（3389 gate）、CPU 调速、布局助手、RDP 凭据 / TLS 私钥 | **整体剔除**，连同 100 个 `rdp_*` 调试脚本与 `.rdp` 文件 |
| Wi-Fi 明文密码、`/etc/NetworkManager/system-connections/*` | 从未进入仓库（这里只有脚本，不含任何连接配置） |
| 主机名 / 用户名 / 家目录 | `install.sh` 改成 `TARGET_USER` 占位；内核版本串在构建时用 `KBUILD_BUILD_USER` / `KBUILD_BUILD_HOST` 覆盖 |
| 备份包（个人文档、WorkBuddy 数据） | 从未进入仓库，也不会进入 |

组件归位方式：8 个扩展 → `board/desktop/extensions/`；systemd 单元 / udev / polkit / sysctl / sbin 脚本 → `reproduce/overlay/`；桌面与传感器补丁 → `board/desktop/patches/`。

## 9. 归属标注（发布时逐项写清）

- 设备树：基于 Raffaele Tranquillini 的 `sm8350-xiaomi-venus`（BSD-3-Clause），本项目在其上补外设。
- 面板驱动：初始化序列与 PPS 解析自小米官方 ROM 的运行时 DTB。
- CS35L41 时序：参考小米开源内核 `techpack/audio` 的厂商实现。
- 其余 GNOME 扩展、systemd 单元、vinit、构建脚本为本项目自研。