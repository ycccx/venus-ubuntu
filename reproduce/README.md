# reproduce/ — 从零复现一套可用的系统

这一部分是**操作手册 + 装机文件**：拿到一台能解锁的小米 11，按顺序做完就能得到和本项目最后验证版本（boot `v43` / 内核 `7.2.6-sm8350 #25`）等价的系统。

## 为什么不分发镜像

1. **不纯净**：作者的 rootfs 里有 WiFi 配置、RDP 凭据、个人家目录，裁剪成本高于重建。
2. **合规**：rootfs 里必然捆着 GPL 二进制与高通签名固件，前者要附带完整源码，后者根本无权再分发。
3. **无用**：镜像只在同一机型同一底包上成立，换底包就废；脚本+补丁可以一直用。

所以这里只有**脚本 + 文本**，镜像由你自己跑出来。

## 内容与状态

```
reproduce/
├── docs/01-前置条件.md … 07-回滚.md    # ★ 已就绪：从零到开机、到回滚
├── overlay/                            # ★ 已就绪：装机时要落进 rootfs 的全部文件
│   ├── etc/systemd/system/             #   22 个 unit / timer
│   ├── etc/udev/rules.d/               #   3 条规则（闪光灯、传感器、触感）
│   ├── etc/polkit-1/rules.d/           #   1 条：禁止桌面用户改动磁盘
│   ├── etc/sysctl.d/                   #   3 个内核参数
│   └── usr/local/sbin/                 #   17 个 venus-* 脚本
├── boot/                               # ★ 已就绪：vinit 源码 + initramfs 打包脚本
├── rootfs/                             # ★ 已就绪：根文件系统构建脚本
├── tools/                              # ★ 已就绪：venus_flash.py（带确认词的刷写工具）
└── scripts/                            # 部分就绪：baseline-check.sh 可用，其余见 scripts/README.md
```

| 章节 | 内容 | 状态 |
|---|---|---|
| 01 前置条件 | 解锁 BL、底包版本、构建机、依赖包、固件从哪来 | 已写 |
| 02 分区与备份 | GPT 全量备份、建 `linux` 分区；缩 userdata 的两条路线与风险 | 已写（**唯一未上真机的一章**） |
| 03 构建内核 | 上补丁、`venus_defconfig`、发布标识去个人信息、调试件说明 | 已写 |
| 04 构建 rootfs | mmdebstrap + overlay + mutter/PipeWire/传感器补丁 + 成镜像 + 清理清单 | 已写 |
| 05 组装 boot | boot.img 排布与偏移、integrated DTB、vinit、initramfs、回读自检 | 已写 |
| 06 刷入与首启 | fastboot 顺序、首启会发生什么、验收清单、首启纪律 | 已写 |
| 07 回滚 | 三级回滚（切槽 / 恢复 boot_b / 恢复 GPT）、红线分区 | 已写 |

## overlay 是怎么用的

`overlay/` 是**按目标路径组织的**，直接 `cp -a overlay/. $ROOTFS/` 即可落盘：

- `etc/systemd/system/*.service|*.timer` — 触摸重载、音频重排、睡眠准备、zram、disk-guard、firstboot 等。多数是 `After=graphical.target` 的一次性修修补补，**不要全开**，按 06 章的"最小可用集合"启。
- `usr/local/sbin/venus-*` — 上面那些 unit 调用的脚本；`venus-bringup` 是总入口。
- `etc/udev/rules.d/` — 触摸、闪光灯、USB 控件的权限与触发。
- 扩展（8 个 GNOME Shell 扩展）不在这里，在 [`../board/desktop/extensions/`](../board/desktop/extensions/)，由 04 章复制到用户目录。

## 脚本

| 位置 | 是什么 | 状态 |
|---|---|---|
| `scripts/baseline-check.sh` | 只读体检，首启和每次改动后跑 | 可用 |
| `boot/vinit/` | initramfs 的 PID 1，无 libc，`make` 即可 | 可用（源码即最终版） |
| `boot/make_persist_initramfs.py` | 把 vinit + busybox 打成 cpio.gz | 可用 |
| `rootfs/build_rootfs_persist.sh` | Ubuntu 26.04 arm64 rootfs 构建（loop ext4 + qemu-user） | 可用（缺 `assemble_hw_support.py`，见 `rootfs/README.md`） |
| `tools/venus_flash.py` | `check` / `install` / `switch`，写前核对 sha256 并要求手打确认词 | 可用 |

作者的 `build_persist_boot.py`、`make_integrated_dtb.py` 绑定了自己的构建机（Windows 路径、固定 sha256、NAS 中转），
发布出来别人跑不起来，**没有收录**；`05` 章把偏移和步骤写全了，按 `fastboot flash` 需要的格式自己拼即可。
其余包装脚本的接口约定见 [`scripts/README.md`](scripts/README.md)。

## 硬性前提

- **设备必须已解 BL**，且底包与 06 章记录的一致（不同底包的 `xbl`/`abl` 会拒绝我们的 DTB）。
- 构建机 Linux x86_64，≥ 60 GiB 空闲（内核树 3.6 GiB + rootfs 8 GiB + 中间产物）。
- 本项目的内核基于**上游 7.2.6**，不是高通开源内核；所以很多"厂商已经写好"的驱动这里要自己补，详见 [`../board/FINDINGS.md`](../board/FINDINGS.md)。

## 踩坑提示（写教程时会展开）

1. ABL 一个会话只接受**一次** `fastboot boot`，第二次会静默忽略。
2. 主线 DTB 会被 ABL 拒绝，必须 integrated DTB。
3. GNOME 启动后 60 秒内崩溃会**永久禁用所有用户扩展**——改桌面相关的东西时等 Shell 起来 ≥ 75 秒再动手。
4. 首次开机脚本 `venus-firstboot` 只做 `resize2fs` 扩分区，其余都要手动确认。