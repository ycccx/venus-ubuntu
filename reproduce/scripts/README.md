# scripts/ — 构建、打包、刷入

## 现状

| 文件 | 状态 | 说明 |
|---|---|---|
| `baseline-check.sh` | ✅ 可用 | 只读体检：内核版本、8 核、failed units、DSI 模式、触摸、声卡、Wi-Fi、根分区 ext4、其余分区只读、zram、固件加载。首启和每次改动后跑一次 |
| `build-kernel.sh` | ✅ 可用 | 打 13 个补丁 + `venus_defconfig` + `make Image dtbs modules`，带 dry-run 与产物 sha256 |
| `../rootfs/build_rootfs_persist.sh` | ✅ 可用 | rootfs 构建（缺 `assemble_hw_support.py`，见 `../rootfs/README.md`） |
| `../tools/venus_flash.py` | ✅ 可用 | 刷写，含 dry-run、手打确认词、sha256 核对 |
| `pack-boot.py` | ⬜ 未提供 | boot.img 的排布与偏移在 [`../docs/05`](../docs/05-组装-boot.md) 里写全了 |
| `fetch-firmware.sh` | ⬜ 未提供 | 固件从你自己的 ROM 包里解；本仓库不附带任何 blob |

教程 [`../docs/03`](../docs/03-构建内核.md) 至 [`07`](../docs/07-回滚.md) 里的命令**不依赖未提供的脚本**，手敲也能走完。

## build-kernel.sh

```bash
./build-kernel.sh --kernel /path/to/linux-7.2.6 --out /path/to/out [-j N] [--src <仓库根>]
```

`--kernel` 必须是**纯净的上游 7.2.6 树**（补丁逐条 `--dry-run`，一条不过就停）。
`KBUILD_BUILD_USER/HOST` 默认 `venus` / `venus-ubuntu`，可覆盖，避免版本串带上你的名字。

## 未提供的两个

### `pack-boot.py`

作者的原版把三件事写在一起：合 integrated DTB、按偏移排 payload、套 Android boot 头并回读自检。
输入里有一堆固定 sha256 和自己的构建机路径，换台机器就得改，所以没有收录。
[`../docs/05`](../docs/05-组装-boot.md) 给了完整偏移表和回读校验方法；关键点是**偏移跟着
`Image` 大小走**，不能照抄数字。

### `fetch-firmware.sh`

从你自己的 ROM 包里解出设备树实际 `request_firmware` 的文件（`adsp`、`cdsp`、`wlan`、`modem`
的一部分，以及面板初始化序列）。这一步只能自己做。

## 说明

作者的原始脚本是围绕一台具体机器、一个内网构建 VM、几个固定盘符长出来的：`venus_flash.py` 里
写死了设备序列号和镜像目录，`build_persist_boot.py` 里写死了 VM 上的路径与固定 sha256。
凡是"改几个变量就能通用"的都改好收进来了（`tools/venus_flash.py`、`rootfs/build_rootfs_persist.sh`、
`build-kernel.sh`）；绑得太死的两个宁可留文档不留半成品。