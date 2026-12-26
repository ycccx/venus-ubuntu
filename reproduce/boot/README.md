# boot —— 引导镜像里我们自己写的部分

刷入流程、分区偏移、boot.img 的组装方式在 `../docs/05-组装-boot.md`。这里放的是那份文档里
被引用、但必须能编译/能运行的源码。

## 目录

| 文件 | 作用 |
|---|---|
| `vinit/vinit.c` `vinit/font8x8.h` `vinit/Makefile` | initramfs 的 PID 1（无 libc），面板文字控制台 + USB 网络控制台 + 交棒给持久 root |
| `make_persist_initramfs.py` | 把编译好的 `vinit`、busybox、`udhcpd.conf` 打成确定性的 cpio.gz |

## 顺序

```bash
cd vinit && make && cd ..
python3 make_persist_initramfs.py \
    --from /path/to/ubuntu-initrd.img \
    --init vinit/vinit \
    --out initramfs-venus.cpio.gz
```

`--from` 只要是一个 arm64 的 Ubuntu initrd 即可：脚本按路径从里面取
`usr/bin/busybox-arm64` 和 `etc/udhcpd.conf` 两个文件，其余全部丢掉。
脚本最后打印一行 JSON（大小、sha256、每项来源），可以直接抄进你的构建记录。

## 没放在这里的东西

- **内核 Image 和 DTB**：来自 `../../board/kernel/patches` 打过的源码树，`make Image dtbs` 即可。
- **vendor.dtb**：从手机原厂 boot.img 里解出来的那份（作者用的是澎湃 OS 的 boot 镜像）。
  整合方式见 `../docs/05-组装-boot.md`，那一步需要你自己手上的原厂镜像。
- **打包脚本**：作者的 `build_persist_boot.py` 绑定了自己的构建机（Windows 路径、vm.py 上传、
  固定 sha256），发布出来别人也跑不起来，所以没有收录；`05` 章把偏移和步骤写全了，
  自己按 `fastboot flash` 需要的格式拼即可。