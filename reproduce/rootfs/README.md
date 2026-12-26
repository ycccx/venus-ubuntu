# rootfs —— 根文件系统构建

`build_rootfs_persist.sh` 是本项目实际用的构建脚本：在 x86_64 的 Debian 构建机上，用
`mmdebstrap`/debootstrap + `qemu-user-static`（binfmt）把 arm64 的 Ubuntu 26.04 装进一个
loop 挂载的 ext4 镜像，然后在里面装包、写配置、装 overlay、最后 `resize2fs` 缩到最小。
每个阶段留 `.done-<stage>` 标记，`--resume` 可以从上一个完成点继续。

## 输入目录

脚本只吃一个 `<inputs>` 目录：

```
<inputs>/hw/              usr/lib/modules/<kver>、usr/lib/firmware、modprobe blacklist
<inputs>/overlay/         要拷进 rootfs 的配置和脚本（即 ../overlay/）
<inputs>/ssh/*.pub        登录用户 venus 的 ssh 公钥（你自己的）
<inputs>/bt_mgmt_setaddr  Bluetooth 的 MGMT 地址设置工具（作者从 BlueZ 源码编译的，见下）
<inputs>/wifi.conf        可选，wpa_supplicant 格式的 WLAN 凭据
```

## 环境变量

| 变量 | 说明 |
|---|---|
| `WORK_DIR` | 构建工作目录，默认 `/mnt/venusbuild-data/venus-persist-build/rootfs` |
| `UBUNTU_KEYRING` | **必填**，Ubuntu arm64 rootfs 里的 `ubuntu-archive-keyring.gpg`（Debian 的 keyring 没有 Ubuntu 的密钥） |
| `MIRROR` | Ubuntu 镜像源，默认清华源 |

## 用法

```bash
sudo apt install mmdebstrap qemu-user-static binfmt-support e2fsprogs
sudo ./build_rootfs_persist.sh /path/to/inputs
```

产物：`$WORK_DIR/venus-persist-rootfs.img`（ext4，缩到最小）+ `report.txt`（大小、sha256）。

## 说明（照实写）

- `hw/` 目录来自作者的 `assemble_hw_support.py`：它把手机原厂系统里的
  `vendor/lib/modules`、`vendor/firmware` 按白名单挑出来。这个脚本绑定作者的 NAS/VM 路径，
  **没有随仓库发布**；做法在 `../../board/FINDINGS.md` 的固件/模块章节有描述，你自己从原厂包里
  提一份等价目录即可。内核模块（`msm.ko` 等）来自内核树 `make modules_install`。
- `bt_mgmt_setaddr` 是 BlueZ 自带的 `btmgmt`（或等价的小工具），用来给 WCN6855 设公共地址；
  任何能设 `MGMT public address` 的工具都可以替代。
- 镜像里的登录用户是 `venus`、初始密码 `venus`（脚本里写死，方便首次进去），**装完请立刻改**。
- 这个脚本产出的镜像**不随仓库分发**，原因见 `../README.md`。