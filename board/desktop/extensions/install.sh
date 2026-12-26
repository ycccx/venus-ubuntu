#!/bin/bash
# Install the Venus shell extensions from a staged copy on the phone.
#
#   (on the PC) scp -r ./stage root@<phone-ip>:/root/venus-ext-stage
#   (on the PC) ssh root@<phone-ip> "bash -s" < install.sh [uuid ...]
#
# <phone-ip> 用你实际能连上的地址：USB NCM 见教程 06 章，Wi-Fi 用 `ip -4 addr` 查。
# 目标用户默认 venus，可在命令前加 `TARGET_USER=<你的用户名>` 覆盖。
#
# The Shell caches extension code in memory, so it has to be restarted afterwards
# (systemctl restart gdm, or a reboot).  The previous version is kept under
# /root/venus-ext-backup-<date>/.
set -eu
S=${STAGE_DIR:-/root/venus-ext-stage}
U=${TARGET_USER:-venus}
D="$(getent passwd "$U" | cut -d: -f6)/.local/share/gnome-shell/extensions"
B=/root/venus-ext-backup-$(date +%Y%m%d-%H%M%S)
[ -d "$S" ] || { echo "nothing staged in $S"; exit 1; }
[ -n "$D" ] && [ "$D" != "/.local/share/gnome-shell/extensions" ] || { echo "no such user: $U"; exit 1; }
mkdir -p "$D"
if [ "$#" -gt 0 ]; then list="$*"; else list=$(ls "$S"); fi
for e in $list; do
    [ -f "$S/$e/metadata.json" ] && [ -f "$S/$e/extension.js" ] || { echo "skip $e (not an extension)"; continue; }
    if [ -d "$D/$e" ]; then mkdir -p "$B"; cp -a "$D/$e" "$B/"; fi
    rm -rf "$D/$e.new"
    cp -r "$S/$e" "$D/$e.new"
    find "$D/$e.new" -type f -exec sed -i 's/\r$//' {} +
    rm -rf "$D/$e"
    mv "$D/$e.new" "$D/$e"
    chown -R "$U:$U" "$D/$e"
    echo "$e: version $(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['version'])" "$D/$e/metadata.json"), $(sha256sum "$D/$e/extension.js" | cut -c1-16)"
done
[ -d "$B" ] && echo "previous versions kept in $B"