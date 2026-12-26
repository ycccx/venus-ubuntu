# modules/ — 内核之外的两个驱动，以及"两套源码"问题的处理结果

内核补丁（`board/kernel/patches/`）只覆盖树内文件。真正有**两份源码**风险的只有树外模块，这里逐个核对过：

| 驱动 | 形态 | 在内核树里吗 | 最终版本 | 处置 |
|---|---|---|---|---|
| 触摸 `fts-spi-venus` | 树外模块 | ❌ 树里没有 | `dt2w-pm2`（2026-12-23，`9643c9eb…`） | ✅ 发布，见 [`touch/`](touch/) |
| 触感 `aw8697` | 树外模块 | ❌ 树里没有 | `aw8697.c`（= v22，`5ae20f6b…`） | ✅ 发布，见 [`haptics/`](haptics/) |
| CS35L41 + `sm8350-sndcard` | 树内 | ✅ `0009` | 补丁即最终版 | 只发补丁 |
| ath11k | 树内 | ✅ `0006` | 补丁即最终版 | 只发补丁 |
| `venus_pm_trace` | 树内新增 | ✅ `0003` | **树里是 v41，204 行** | ⚠️ 本地 `power/s2idle/` 那份是 v25（142 行），**不发布** |
| `qcom-iris` | 树内（上游） | ✅ 无本地补丁 | 上游 7.2.6 | 本地实验副本不发布 |
| `venus_usb_vbus` | 树外模块 | ❌ | 已被 `0004` 内核补丁取代 | 不发布 |
| `qcom-hv-haptics` | 树外（备选线） | ❌ | 不是本机马达 | 不发布 |

## 核对是怎么做的

1. **先把"树里到底有什么"确定下来**：把 13 个补丁里所有 `+++ b/` 的路径列出来（就是 [`../FINDINGS.md`](../FINDINGS.md) 里那张表的来源）。触摸、触感、usb vbus 都不在列表里 → 它们**只有本地这一份**，不存在两套实现。
2. **再核对那些确实两边都有的**：
   - `venus_pm_trace.c`：用 `0003` 补丁把文件还原出来（204 行），和本地 `power/s2idle/venus_pm_trace.c`（142 行）对比 → 本地是 **v25 早期版**，树里是加了 write-combining + `vmap()` 的 **v41**。差 62 行，不是格式化差异。**旧版一律不发**，发补丁。
   - `qcom-iris`：补丁集里没有任何 iris 文件 → 树里就是上游 7.2.6，本地的 `iris/vmsrc*` 是编码线实验副本（含 `workroute`、`altpoll` 等改动），**不发布**。
3. 结论：仓库里不会出现"同一个驱动两个版本"。触摸与触感是唯一两份树外源码，且都已指明它在树里没有对应物。

> 说明：本想把树里几个文件与本地逐字节对比（NAS 上有 2026-12-26 的全树快照），但这次 NAS 侧的长任务授权没通过，改成用补丁还原 + 补丁文件清单来判定。对上面这两个文件来说，这个方法给出的结论更硬——补丁本身就是树状态的权威描述。

## 触摸（`touch/`）

- 血统：**zhyiheihei/venus-mainline** 的 `kernel/venus/fts-spi-venus.c`（GPL-2.0，SHA256 记在 [`touch/SOURCE.txt`](touch/SOURCE.txt)）。作者把芯片从 I2C 挪到 SPI11 并跑通，本项目是在它基础上做可用性改造。
- 我们的改动：中断 → 轮询（熄屏后中断会丢）、双击唤醒（dt2w）、电源管理（pm/pm2）。
- 演进（`.ko` 大小 / sha 前缀，可用来认版本）：

| 版本 | 产物 | 说明 |
|---|---|---|
| 轮询初版 | 15,456 / `8bd67be8…` | 只解决"能用" |
| 中断版 | 16,744 / `17210979…` | 回中断，真机验收无中断风暴 |
| dt2w | 18,352 / `a13283f0…` | 加双击唤醒 |
| dt2w-adaptive | 19,056 / `e17ef7c1…` | 自适应采样，未采用 |
| dt2w-pm | 20,064 / `ff416585…` | 加电源管理 |
| **dt2w-pm2（最终）** | 20,096 / `9643c9eb…` | 熄屏轮询 160 ms，**用户验收手感**，随 v43 发布 |

- 它依赖同一次内核构建出的 `spi-geni-qcom.ko`，`build.sh` 会一起编出来。

## 触感（`haptics/`）

- 硬件：**AW8697**，i2c6（`/soc@0/geniqup@9c0000/i2c@998000`）地址 `0x5a`，reset gpio155、irq gpio119。
- 状态：**功能通，调校没做完**。`aw8697.c` 修了 `RAM_LOOP` 的 boost 缺陷（`SYSCTRL_BST_MODE` + `aw8697_set_bst_vol`），真机上用 `ssccli` 读到 X 轴 0.225–0.290 的振荡、`fbcli` 返回 0，链路（feedbackd → evdev → aw8697）成立。
- 但用户体感反馈"幅度很大、频率偏高"，之后暂停了大振幅测试，`aw8697_set_gain()` 也没真正做幅度缩放。**所以这份源码是"能用但没调好"**，别指望上手就是 iPhone 那种手感。
- udev 规则（在 `reproduce/overlay/etc/udev/rules.d/99-venus-aw8697-haptics.rules`）里 `OWNER="venus", MODE="0600"` 是必须的：只写 `TAG+="uaccess"` 在本机的 Wayland/GDM 会话下不生成 ACL，feedbackd 打不开 `/dev/input/event4` 会超时。

## 编译（两个模块通用）

```bash
make -C <内核树> ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- M=$PWD modules
```

前提：内核树必须**已经完整编过一次**（有 `Module.symvers` 与 `include/config/kernel.release`），且 `CONFIG_MODVERSIONS=n`——否则 vermagic 对不上，装上去 `insmod` 会报 `invalid module format`。