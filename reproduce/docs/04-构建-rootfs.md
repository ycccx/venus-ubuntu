# 04 · 构建 rootfs

产物：一个 12 GiB 的 ext4 镜像，能被 `fastboot flash linux` 直接写入。作者当时用的是 12 GiB（`e2fsck` clean，UUID `f1e7a4c2-…`），首启由 `venus-firstboot` 扩到分区实际大小。

## 4.1 建最小系统

```bash
export ROOTFS=$OUT/rootfs
export SUITE=<26.04 的代号>          # 以 archive.ubuntu.com 上实际存在的为准
sudo mmdebstrap --architectures=arm64 \
  --variant=minbase \
  --include=ca-certificates,curl,gnupg \
  $SUITE $ROOTFS http://ports.ubuntu.com/ubuntu-ports
```

## 4.2 进 chroot 装桌面

```bash
sudo cp /usr/bin/qemu-aarch64-static $ROOTFS/usr/bin/
sudo mount --bind /dev $ROOTFS/dev
sudo mount --bind /proc $ROOTFS/proc
sudo mount --bind /sys $ROOTFS/sys
sudo chroot $ROOTFS
```

chroot 内：

```bash
export DEBIAN_FRONTEND=noninteractive
apt update
apt install -y --no-install-recommends \
  systemd systemd-sysv dbus \
  gnome-shell gdm3 gnome-control-center gnome-settings-daemon \
  gnome-terminal nautilus \
  pipewire pipewire-pulse wireplumber \
  network-manager bluez \
  iio-sensor-proxy \
  fonts-noto-cjk fonts-noto-color-emoji \
  sudo vim-tiny less iproute2 iputils-ping \
  alsa-ucm-conf alsa-utils \
  zram-tools
```

**不要装的东西**：`x11vnc`、任何 VNC 服务、`rdp` 相关包。本项目已把远程访问整套剔除，参见 [`../../board/COMPONENTS.md`](../../board/COMPONENTS.md) 第 8 节。

用户名示例用 `venus`（overlay 里的脚本都没有写死家目录，换名字不用改脚本；但 `board/desktop/extensions/` 的 README 里示例路径要跟着改）。创建用户：

```bash
useradd -m -s /bin/bash -G sudo,audio,video,render,input,netdev venus
passwd venus
```

## 4.3 落 overlay

```bash
# chroot 外或 chroot 内都行，overlay 是按目标路径组织的
cp -a $SRC/reproduce/overlay/. $ROOTFS/
```

overlay 里有 22 个 systemd 单元、3 条 udev 规则、1 条 polkit 规则、3 个 sysctl 文件和 17 个 `venus-*` 脚本。
**不要全开**，先只启用这些（其余按需）：

```bash
systemctl enable venus-firstboot.service      # 首启扩分区，必须
systemctl enable venus-bringup.service        # 触摸/显示的总入口
systemctl enable venus-usb-guard.service      # 插线枚举
systemctl enable venus-poweroff.service       # 关机时先停 ADSP，否则变重启
systemctl enable venus-disk-guard.service     # 其余分区只读
systemctl enable venus-zram.service           # 4 GiB 机器的 swap
```

`venus-rdp-*`、`venus-idle-*`、`venus-rdp-layout` 之类已不在 overlay 里（被剔除），不需要处理。

顺手加上根分区标记（vinit 会检查它，内容必须以 `venus-linux` 开头）：

```bash
echo "venus-linux $(date -u +%Y-%m-%d)" > $ROOTFS/etc/venus-root
```

## 4.4 补丁的桌面组件

### mutter（两个补丁，都要）

该版本是 `50.1-0ubuntu2.6`，补丁就是对着这个版本写的：

```bash
apt source mutter=50.1-0ubuntu2.6
cd mutter-*/
patch -p1 < $SRC/board/desktop/patches/mutter/mutter-touchmode-native-v1.patch
patch -p1 < $SRC/board/desktop/patches/mutter/mutter-rdp-virtual-monitor-v1.patch
# 在 arm64 上原生编译（qemu binfmt 已装）或交叉编
dpkg-buildpackage -b -uc -us -a arm64
dpkg -i ../libmutter-18-0_*.deb
```

第一个补丁让 mutter 原生识别 touch-mode（自动旋转不靠 hack）；第二个修横屏 RDP 连入时 `meta_virtual_monitor_get_crtc_mode()` 的空指针，**不打会直接崩整个桌面会话**。

### PipeWire 音量曲线

`board/desktop/patches/pipewire/patch_pipewire_pulse_volume_*.py` 是对 `.so` 做二进制替换的脚本（没有对应源码补丁）。选一个跑：

```bash
python3 $SRC/board/desktop/patches/pipewire/patch_pipewire_pulse_volume_linear.py \
  /usr/lib/aarch64-linux-gnu/pipewire-0.3/libpipewire-module-protocol-pulse.so
```

改之前先备份 `.so`，脚本自己会留 `.orig`。

### 传感器

`board/desktop/patches/sensors/` 下有 iio-sensor-proxy / libssc / hexagonrpcd 三个包的补丁，做法同上（`apt source` → `patch -p1` → 重编）。**不装传感器也能开机**，自动旋转会失效而已。

## 4.5 内核模块

```bash
# 从第 03 章的树里装，注意 --no-depmod 先装再统一 depmod
make -C $KERNEL ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- \
     INSTALL_MOD_PATH=$ROOTFS modules_install
```

作者实际只保留了**挑选过的子集**（手机上的 `/lib/modules/7.2.6-sm8350/` 没有 `fs/` 目录），因为全量装会多出几百 MB。必须留的：

`msm.ko`、`fts-spi-venus.ko`（触摸）、`ath11k*.ko`、`cs35l41*.ko`、`snd-soc-sm8350.ko`、`qcom-iris.ko`、`qcom-q6v5-*.ko`、`pmic5`/`smb5` 充电、`hci_qca` 蓝牙。

```bash
depmod -b $ROOTFS 7.2.6-sm8350
```

## 4.6 成镜像

```bash
truncate -s 12G $OUT/venus-rootfs.img
mkfs.ext4 -L venus -F $OUT/venus-rootfs.img
mkdir -p /mnt/rf && sudo mount -o loop $OUT/venus-rootfs.img /mnt/rf
sudo rsync -aHAX --numeric-ids $ROOTFS/ /mnt/rf/
sudo umount /mnt/rf
e2fsck -f $OUT/venus-rootfs.img
```

压缩（可选，1.5 GB → 约 1.5 GB xz -3，实测 1.5 GB）：

```bash
xz -T0 -3 -k $OUT/venus-rootfs.img
```

## 4.7 镜像里不要留下的东西

发布/分发前自查一遍：

```bash
grep -rIl -e 'psk=' -e 'password' -e 'BEGIN OPENSSH' /mnt/rf/etc 2>/dev/null
ls /mnt/rf/etc/NetworkManager/system-connections/     # 应该为空
ls /mnt/rf/home/venus/.ssh/ 2>/dev/null               # 应该不存在
cat /mnt/rf/etc/machine-id                            # 建议清空，首启重新生成
```

`/etc/machine-id` 清空、`/var/log` 清空、`/root/.bash_history` 删掉，这三样最容易忘。

下一步：[05-组装-boot](05-组装-boot.md)。