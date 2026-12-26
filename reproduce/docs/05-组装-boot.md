# 05 · 组装 boot

这一步产出的 `boot.img` 会被写进 `boot_b`，是整条链上**最容易变砖**的一环：ABL 只认特定格式，主线的 DTB 会被直接拒收。

## 5.1 为什么不能用 `mkbootimg`

标准 Android boot 镜像是 `kernel` + `ramdisk` 两段。venus 这里塞了四样东西，而且是**自定义排布**的：

```
payload（整体 gzip 后放进 boot.img 的 kernel 字段）
0x00000000  loader            ← 一个极小的 arm64 入口，负责把 Image 搬到正确位置
0x00010000  integrated DTB    ← loader 从这里取 DT
0x00200000  Image             ← 内核
0x01F00000  vendor.dtb        ← 原厂 DTB，只用来给内核提供缺失节点
0x01F73000  initramfs.cpio.gz
0x01F73000+ inferrdsize  = payload 总长
```

> 偏移不是随便定的：v43 的 `Image` 长到 29,829,632 B（`image_size` 0x1D00000），把 vendor DTB 挤到了 `0x1F00000`、initramfs 挤到 `0x1F73000`。**你换了内核大小就要重算这两个偏移**，否则 initramfs 会被覆盖。

boot.img 外壳仍是标准 Android 头：magic `ANDROID!`，`kernel_size` 在第 8 字节、`page_size` 在第 36 字节，kernel 字段后面补 `dummy` 到页边界。

## 5.2 三个输入

### ① loader

`loader/` 是一个手写的小程序（`loader.c` + `entry.S` + `loader.ld`），交叉编译成裸机 arm64 ELF。它的活是：

1. 自己在 `0x10000` 处找到 integrated DTB；
2. 把 `Image` 从 `0x200000` 搬到 `text_offset` 要求的位置；
3. 填好 arm64 Image 头的 `text_offset`/`image_size` 字段、把 `0x30` 清 0、写入 `ARM\x64` magic；
4. 跳过去。

**不能省**：直接让 ABL 加载 `Image` 会被拒（ABL 校验的是它认识的 boot 格式，不接受裸 Image）。

### ② integrated DTB

```bash
python3 make_integrated_dtb.py \
  --vendor vendor.dtb \
  --mainline  $KERNEL/arch/arm64/boot/dts/qcom/sm8350-xiaomi-venus.dtb \
  --out       $OUT/integrated.dtb
```

它做两件事，缺一不可：

1. **合并**：以主线 DTB 为骨架，把 vendor DTB 里主线还没有的节点补进去（面板、音频、充电、闪光灯的厂商节点）。
2. **断言**：逐行检查每一处改动是否真的落进去了——某一条没落到就直接失败。这个检查配上 `test_integrated_dtb_negative.sh`（故意喂坏输入，必须报错）才算可信。

> `sm8350-xiaomi-venus.dtb` 由 03 章的 `make dtbs` 产出（补丁 `0013` 里带了
> `dtb-$(CONFIG_ARCH_QCOM) += sm8350-xiaomi-venus.dtb` 这一行）。如果 `$KERNEL/arch/arm64/boot/dts/qcom/`
> 下找不到它，说明 `arch/arm64/boot/dts/qcom/Makefile` 里缺这行注册——补上再 `make dtbs`，参考大小 90,148 B。

项目历史上出过"补丁看着打了、DTB 里其实没有"的事故，所以这里宁可失败也不要静默通过。

### ③ initramfs

只放 PID 1 需要的东西，**一个驱动都不放**（驱动全在 rootfs，换驱动不用重刷 boot）：

```
/init              vinit（静态编译）
/bin/busybox-arm64 busybox
/bin/sh            -> busybox-arm64
/etc/udhcpd.conf   USB 网络用，给电脑分 10.55.0.1
/dev/console /dev/null /tmp/udhcpd.leases
```

打包是确定性的（固定属主与时间戳），同样的输入永远得到同样的 sha256。

## 5.3 bootargs

```
console=ttyGS0 console=tty0 loglevel=8 ignore_loglevel panic=0 maxcpus=8 nokaslr
log_buf_len=4M venus.root=disk printk.devkmsg=on
```

几个不是随便写的：

| 参数 | 为什么 |
|---|---|
| `console=ttyGS0` | 内核日志同时走 USB 串口，出问题时电脑上能看到 |
| `maxcpus=8` | 早期只能起 4 核（A55），金丛（A78/X1）起不来；`0001` 补丁修掉 `ARM64_HAS_32BIT_EL1` 冲突后才敢写 8 |
| `nokaslr` | KASLR 下崩溃地址不可复现，调试期关掉 |
| `printk.devkmsg=on` | 不加上，vinit 写到 `/dev/kmsg` 的第 10 行之后会被内核丢弃（实测） |
| `venus.root=disk` | vinit 用它区分"RAM 调试模式"和"切持久根" |

## 5.4 vinit 做什么

`vinit.c`（46 KB）是自写的 PID 1，流程：

1. 挂 `/proc` `/sys` `/dev`；
2. 按 GPT **分区名**找根：先找 `PARTNAME=linux`，找不到回退 `userdata`；
3. 校验根分区上的 `/etc/venus-root` 文件必须以 `venus-linux` 开头（防止误挂到 Android 的 userdata 上把人家写坏）；
4. 挂载根、`switch_root` 到 `/sbin/init`；
5. RAM 模式下（`venus.root=ram`）不切根，起 telnet + udhcpd，给调试用。

第 3 步是双系统安全的关键：`PARTNAME` 被改错时它会拒绝启动，而不是乱写分区。

## 5.5 打包并自检

作者的工具 `build_persist_boot.py` 会做完上面所有事，然后把产物**下回本地再拆一遍**逐段比对：

- 解 gzip，检查 `kernel` / vendor DTB / initramfs 三段逐字节相同；
- 检查 loader 除三个被故意修改的头字段外完全相同；
- 检查 integrated DTB 就在 `0x10000`；
- 检查 payload 长度 == `INITRD_OFFSET + initramfs_size`；
- 检查镜像不超过 boot 分区大小。

这套自检值得抄。手动打包时至少做：

```bash
# 1) 外壳
xxd -l 8 boot.img                     # 应为 ANDROID!
# 2) 解出来比对
python3 - <<'EOF'
import gzip,struct
d=open("boot.img","rb").read(); page=struct.unpack_from("<I",d,36)[0]; ks=struct.unpack_from("<I",d,8)[0]
raw=gzip.decompress(d[page:page+ks])
print(len(raw), hex(len(raw)))
open("payload.bin","wb").write(raw)
EOF
sha256sum payload.bin
# 3) 分段
dd if=payload.bin bs=1 skip=$((0x200000)) count=29829632 | sha256sum    # 应等于 Image 的 sha
```

## 5.6 先 RAM 启动，再刷

**不要一上来就刷 `boot_b`。** 正确姿势：

```bash
fastboot boot boot.img
```

设备会用这份镜像启动一次，但**不写入任何分区**。看得到 vinit 日志、能进系统，再走第 06 章刷入。
注意 ABL 一个会话只接受一次 `fastboot boot`，失败要重插线再来。

下一步：[06-刷入与首启](06-刷入与首启.md)。