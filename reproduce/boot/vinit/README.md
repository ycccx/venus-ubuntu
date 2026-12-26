# vinit —— initramfs 里的 PID 1

`vinit.c` 是本项目自己写的 init，**不用 libc**（`-nostdlib -ffreestanding`，直接发 syscall），
编译出来是一个几万字节的静态 ELF。它做三件事：

1. **面板上的文字控制台**：直接画 DSI 面板的 framebuffer（字形来自 `font8x8.h`），
   每一步往 `/dev/kmsg` 记一行 `VINIT-x`，所以在没有任何用户态工具的情况下也能看到启动卡在哪。
2. **USB 网络 + telnet 控制台**：configfs 搭 g_ether（`10.55.0.2`，主机侧 `10.55.0.1`），
   `udhcpd` 发地址，busybox `sh -i` 挂在 2323 端口。机器没屏幕键盘时靠这个进去。
3. **交棒给持久 root**：命令行带 `venus.root=disk` 时，按 `find_part("linux")` → 回退 `userdata`
   找分区，校验分区里 `/etc/venus-root` 的前缀是 `venus-linux`，然后 `mount` + `switch_root`；
   校验不过就留在 RAM 控制台，不会误挂 Android 的 userdata。

## 编译

```bash
make            # 需要 aarch64-linux-gnu-gcc
```

产物是同目录的 `vinit`，交给 `../make_persist_initramfs.py --init vinit` 打进 initramfs。

## 说明

- 这个文件是**最终版**（含 `venus.root=disk` 分支）。早期那版只有 RAM 控制台，已经不在这里。
- 内核命令行里的 `console=ttyGS0 console=tty0` 与它配套：一路给 USB 串口，一路给面板。
- 代码里保留了大量按版本记录的中文/英文注释，是当时的调试轨迹，读起来吵，但对排错有用，未做删减。