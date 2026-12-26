#!/bin/bash
# Build the venus touch driver as a module of the kernel the boot image carries.
#
#   ./build.sh <内核树>            # 例：./build.sh ~/src/linux-7.2.6
#
# 要求：内核树已完整编译过（有 Module.symvers、include/config/kernel.release），
#       交叉编译器 aarch64-linux-gnu-gcc 在 PATH 里。构建只往本目录写，不碰内核树。
#
# 产物：fts-spi-venus.ko + spi-geni-qcom.ko（触摸挂在 SPI11 上，两个必须同源编译）
set -eu
K=${1:?用法: build.sh <内核树>}
D=$(cd "$(dirname "$0")" && pwd)
REL=$(cat "$K/include/config/kernel.release" 2>/dev/null || true)
[ -n "$REL" ] || { echo "内核树没有 include/config/kernel.release：先完整编一次"; exit 1; }
echo "kernel release: $REL"
command -v aarch64-linux-gnu-gcc >/dev/null || { echo "缺少 aarch64-linux-gnu-gcc"; exit 1; }

rm -f "$D"/*.ko "$D"/*.o "$D"/*.mod* "$D"/modules.order "$D"/Module.symvers "$D"/.fts-spi-venus.* "$D"/build.log

make -C "$K" ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- M="$D" modules > "$D/build.log" 2>&1 \
    || { tail -n 30 "$D/build.log"; exit 1; }
grep -n -i -E 'warning|error' "$D/build.log" | head -n 20 || true
[ -s "$D/fts-spi-venus.ko" ] || { echo "没有产出 fts-spi-venus.ko"; tail -n 30 "$D/build.log"; exit 1; }

aarch64-linux-gnu-strip --strip-debug "$D/fts-spi-venus.ko"
cp "$K/drivers/spi/spi-geni-qcom.ko" "$D/"
sha256sum "$D/fts-spi-venus.ko" "$D/spi-geni-qcom.ko"
echo
echo "装到设备上："
echo "  scp fts-spi-venus.ko spi-geni-qcom.ko root@<设备>:/lib/modules/$REL/extra/"
echo "  ssh root@<设备> 'depmod -a && modprobe fts_spi_venus'"
echo "注意：spi-geni-qcom 必须与内核同源，先 insmod 它再 insmod 触摸模块。"