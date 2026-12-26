#!/bin/bash
# venus-baseline-check.sh - read-only regression check of a RUNNING venus Ubuntu.
#
# Run after every reboot or risky change:
#   ssh root@10.55.0.2 "bash /root/venus-baseline-check.sh"
# Every line is PASS or FAIL; exit code 0 only when everything passes.  Nothing is written.
#
# 与作者原版的区别：原版写死了扩展/脚本的 sha256 和一批 RDP 组件路径（那些组件已从本项目剔除），
# 这里只保留与"这台机器是否还健康"有关的通用检查。要更严就把期望值改成你自己的。
set -u
fails=0
ok()  { echo "PASS  $1"; }
bad() { echo "FAIL  $1"; fails=$((fails + 1)); }
chk() { [ "$2" = "$3" ] && ok "$1 = $2" || bad "$1: expected '$3', got '$2'"; }

echo "== $(date '+%F %T')  uptime $(cut -d' ' -f1 /proc/uptime)s"

echo "-- 内核与 CPU"
chk "kernel release" "$(uname -r)" "7.2.6-sm8350"
chk "online CPUs" "$(nproc)" "8"
chk "cpufreq policies" "$(ls -d /sys/devices/system/cpu/cpufreq/policy* 2>/dev/null | wc -l)" "3"

echo "-- systemd"
n=$(systemctl --failed --no-legend 2>/dev/null | wc -l)
chk "failed units" "$n" "0"

echo "-- 显示"
mode=$(head -1 /sys/class/drm/card0-DSI-1/modes 2>/dev/null)
[ -n "${mode:-}" ] && ok "DSI mode $mode" || bad "no DSI mode reported"

echo "-- 触摸"
if ls /dev/input/by-path/*fts* >/dev/null 2>&1 || grep -qi fts /proc/bus/input/devices; then
    ok "touch controller present"
else
    bad "touch controller missing"
fi

echo "-- 音频"
aplay -l 2>/dev/null | grep -qi 'sm8350' && ok "SM8350 sound card" || bad "SM8350 sound card missing"

echo "-- 网络"
ip -4 addr show wlan0 2>/dev/null | grep -q 'inet ' && ok "wlan0 has IPv4" || bad "wlan0 has no IPv4"
ip -4 addr show usb0 2>/dev/null | grep -q '10\.55\.0\.2' && ok "usb0 = 10.55.0.2" || echo "SKIP  usb0 not up (数据线没插？)"

echo "-- 根文件系统"
chk "root fstype" "$(findmnt -n -o FSTYPE /)" "ext4"

echo "-- 其余分区只读（防误写 Android）"
ROOT=$(findmnt -n -o SOURCE /)
RD=$(lsblk -no PKNAME "$ROOT" 2>/dev/null | head -1)
if [ -n "${RD:-}" ]; then
    rw=0
    for p in /sys/class/block/"$RD"/"$RD"*; do
        n=$(basename "$p")
        [ -b "/dev/$n" ] || continue
        [ "/dev/$n" = "$ROOT" ] && continue
        [ "$(blockdev --getro "/dev/$n" 2>/dev/null)" = 1 ] || rw=$((rw + 1))
    done
    chk "writable non-root partitions" "$rw" "0"
else
    echo "SKIP  root $ROOT is not on a partitioned disk"
fi

echo "-- zram"
[ -e /dev/zram0 ] && ok "zram0 present" || bad "zram0 missing"

echo "-- 固件"
n=$(dmesg 2>/dev/null | grep -ci 'failed to load firmware')
chk "firmware load failures" "$n" "0"

echo
if [ "$fails" -eq 0 ]; then echo "ALL PASS"; exit 0; else echo "$fails FAILED"; exit 1; fi