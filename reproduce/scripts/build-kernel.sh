#!/usr/bin/env bash
# build-kernel.sh -- 用仓库里的补丁和 defconfig 编译内核（Image + dtbs + modules）
#
#   ./build-kernel.sh --kernel /path/to/linux-7.2.6 --out /path/to/out [-j 8] [--src <仓库根>]
#
# 做的事与 docs/03-构建内核.md 完全一致：
#   1) 按编号把 board/kernel/patches/*.patch 打进一棵**纯净**的内核树（先 --dry-run，有一条不过就停）
#   2) 装 board/kernel/config/venus_defconfig
#   3) 设 KBUILD_BUILD_USER/HOST，避免版本串里出现你的用户名和主机名
#   4) make Image dtbs modules，打印产物 sha256
set -Eeuo pipefail

SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
KERNEL=""
OUT=""
JOBS=$(nproc)
ARCH=arm64

while [ $# -gt 0 ]; do
    case "$1" in
        --src)    SRC=$(cd "$2" && pwd); shift 2 ;;
        --kernel) KERNEL=$(cd "$2" && pwd); shift 2 ;;
        --out)    mkdir -p "$2"; OUT=$(cd "$2" && pwd); shift 2 ;;
        -j)       JOBS=$2; shift 2 ;;
        -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done
[ -n "$KERNEL" ] && [ -n "$OUT" ] || { echo "need --kernel and --out" >&2; exit 2; }
[ -f "$KERNEL/Makefile" ] || { echo "$KERNEL does not look like a kernel tree" >&2; exit 2; }

export ARCH CROSS_COMPILE=${CROSS_COMPILE:-aarch64-linux-gnu-}
export KBUILD_BUILD_USER=${KBUILD_BUILD_USER:-venus}
export KBUILD_BUILD_HOST=${KBUILD_BUILD_HOST:-venus-ubuntu}

PATCHES="$SRC/board/kernel/patches"
CONFIG="$SRC/board/kernel/config/venus_defconfig"
[ -d "$PATCHES" ] || { echo "missing $PATCHES" >&2; exit 2; }

echo "== 1/4 dry-run =="
fail=0
for p in "$PATCHES"/*.patch; do
    if patch -d "$KERNEL" -p1 --dry-run -s -f <"$p" >/dev/null 2>&1; then
        echo "  ok   $(basename "$p")"
    else
        echo "  FAIL $(basename "$p")"; fail=1
    fi
done
[ "$fail" -eq 0 ] || { echo "补丁无法干净应用：内核树不是纯净的 7.2.6，或已经被打过补丁" >&2; exit 1; }

echo "== 2/4 应用补丁 =="
for p in "$PATCHES"/*.patch; do
    patch -d "$KERNEL" -p1 -s --no-backup-if-mismatch <"$p"
done

echo "== 3/4 配置 =="
install -m 644 "$CONFIG" "$KERNEL/arch/arm64/configs/venus_defconfig"
make -C "$KERNEL" O="$OUT" venus_defconfig >/dev/null
grep -E '^CONFIG_LOCALVERSION' "$OUT/.config" || true

echo "== 4/4 编译（-j$JOBS）=="
make -C "$KERNEL" O="$OUT" -j"$JOBS" Image dtbs modules

echo
echo "== 产物 =="
sha256sum "$OUT/arch/arm64/boot/Image"
for d in "$OUT"/arch/arm64/boot/dts/qcom/*venus*.dtb; do
    [ -f "$d" ] && sha256sum "$d"
done
echo "modules: $(find "$OUT" -name '*.ko' | wc -l) 个"