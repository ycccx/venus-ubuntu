#!/bin/bash
# build_rootfs_persist.sh - Ubuntu 26.04 desktop root filesystem for the persistent venus Linux.
# Runs on venus-build (x86_64) as root.  The arm64 system is bootstrapped and configured inside
# an ext4 image that is loop-mounted (one copy only - the build disk cannot hold two), through
# qemu-user-static / binfmt, like the proven Debian builder in the repository.
#
# usage: build_rootfs_persist.sh <inputs dir> [--resume]
#   <inputs>/hw/              from assemble_hw_support.py (usr/lib/modules, usr/lib/firmware, blacklist)
#   <inputs>/overlay/         configuration files and scripts copied into the rootfs
#   <inputs>/ssh/*.pub        ssh public keys for user venus
#   <inputs>/bt_mgmt_setaddr  bluetooth line's tool (MGMT public address)
#   <inputs>/wifi.conf        optional: wlan credentials in wpa_supplicant format
# Each stage leaves <work>/.done-<stage>; --resume continues after the last completed stage.
#
# env: WORK_DIR=<build dir>   default /mnt/venusbuild-data/venus-persist-build/rootfs
#      UBUNTU_KEYRING=<ubuntu-archive-keyring.gpg>   required, from an Ubuntu arm64 rootfs
#      MIRROR=<ubuntu mirror>   default tuna
set -Eeuo pipefail
export PATH=/usr/sbin:/sbin:/usr/local/sbin:/usr/bin:/bin HOME=/root DEBIAN_FRONTEND=noninteractive
IN=$(realpath "${1:?inputs dir}")
W=${WORK_DIR:-/mnt/venusbuild-data/venus-persist-build/rootfs}
IMG=$W/venus-persist-rootfs.img
MNT=$W/mnt
SUITE=resolute
KVER=7.2.6-sm8350
MIRROR=${MIRROR:-https://mirrors.tuna.tsinghua.edu.cn/ubuntu}
FS_SIZE=10G
MARGIN_BLOCKS=$((512 * 1024 / 4))              # free space kept in the shrunk image (512 MiB, 4 KiB blocks)
UUID=f1e7a4c2-59b3-4d8e-9a61-3c2b7d81e040       # fixed for v1: /etc/fstab names the root by it
MOZILLA_FPR=35BAA0B33E9EB396F59CA838C0BA5CE6DC6315A3   # packages.mozilla.org signing key, as published in
                                                         # support.mozilla.org "Install Firefox on Linux"

# Trust root of the whole image: debootstrap checks its first fetch against this keyring, and
# the keys it contains are pinned below.  Without it the base system - including the keyring apt
# trusts from then on - would be fetched unverified.  It is the ubuntu-keyring of the 22.04 rootfs
# built earlier on this VM; the VM's own Debian keyrings do not contain the Ubuntu keys.
# Ubuntu archive signing keys, fingerprints as printed by Ubuntu's own documentation
# (documentation.ubuntu.com, image verification) - never from memory, two were mistyped that way:
#   790BC7277767219C42C86F933B4FE6ACC0B21F32  Ubuntu Archive Automatic Signing Key (2012)
#   843938DF228D22F7B3742BC0D94AA3F0EFE21092  Ubuntu CD Image Automatic Signing Key (2012)
#   F6ECB3762474EDA9D21B7022871920D1991BC93C  Ubuntu Archive Automatic Signing Key (2018)
UBUNTU_KEYRING=${UBUNTU_KEYRING:-}
[ -n "$UBUNTU_KEYRING" ] || {
    echo "set UBUNTU_KEYRING to ubuntu-archive-keyring.gpg from an Ubuntu arm64 rootfs" >&2
    echo "(Debian keyrings do not carry the Ubuntu archive keys)" >&2
    exit 2
}
UBUNTU_KEY_FPS="790BC7277767219C42C86F933B4FE6ACC0B21F32 843938DF228D22F7B3742BC0D94AA3F0EFE21092 F6ECB3762474EDA9D21B7022871920D1991BC93C"

# The package sets.  A name that has no candidate in the archive FAILS the build, unless it is in
# OPTIONAL: nothing may be skipped silently (a wrong match once skipped every package).
STAGE_A="sudo locales tzdata ca-certificates dbus kmod e2fsprogs bash-completion less nano vim \
    curl wget file rsync openssh-server systemd-resolved network-manager network-manager-gnome \
    wpasupplicant iw rfkill bluez blueman alsa-utils busybox-static pciutils usbutils \
    evtest lm-sensors xdg-user-dirs fonts-dejavu-core fonts-noto-cjk language-pack-zh-hans fcitx5 \
    fcitx5-chinese-addons fcitx5-config-qt im-config git build-essential device-tree-compiler \
    gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
    gstreamer1.0-plugins-ugly gstreamer1.0-libav ffmpeg mpv evince xarchiver 7zip unzip \
    gnome-disk-utility gparted synaptic policykit-1-gnome"
STAGE_B="xorg xfce4 xfce4-goodies lightdm lightdm-gtk-greeter mesa-utils libgl1-mesa-dri"   # with recommends
STAGE_C="libreoffice-writer libreoffice-calc libreoffice-impress libreoffice-gtk3 \
    libreoffice-l10n-zh-cn libreoffice-help-zh-cn"
OPTIONAL=" "                                             # space separated, surrounded by spaces
log() { echo "[$(date +%H:%M:%S)] $*"; }
has() { [ -e "$W/.done-$1" ]; }
done_() { touch "$W/.done-$1"; }
in_root() { chroot "$MNT" "$@"; }
trap 'echo "BUILD FAILED (rc=$?) at $(date +%H:%M:%S), stage $STAGE"' ERR

STAGE=checks
mkdir -p "$W" "$MNT"
[ -d "$IN/hw/usr/lib/modules/$KVER" ] && [ -d "$IN/overlay" ] && ls "$IN"/ssh/*.pub >/dev/null && [ -x "$IN/bt_mgmt_setaddr" ] \
    || { echo "inputs missing under $IN"; exit 1; }
cat /proc/sys/fs/binfmt_misc/qemu-aarch64 | head -n 2
log "free space: $(df -h "$W" | tail -n 1)"
command -v sq >/dev/null || { echo "sq (sequoia-sq) is needed to read signing keys"; exit 1; }
[ -s "$UBUNTU_KEYRING" ] || { echo "Ubuntu archive keyring not found: $UBUNTU_KEYRING  (set UBUNTU_KEYRING=)"; exit 1; }
mkdir -p "$W/sq-home"                        # sq reads and writes its own home even to inspect a key
fps=$( (sq --home "$W/sq-home" inspect "$UBUNTU_KEYRING" 2>/dev/null || true) | sed -n 's/^ *Fingerprint: *//p')
[ -n "$fps" ] || { echo "no keys could be read from $UBUNTU_KEYRING"; exit 1; }
for f in $fps; do
    case " $UBUNTU_KEY_FPS " in *" $f "*) ;; *) echo "key $f in $UBUNTU_KEYRING is not one of the published Ubuntu keys"; exit 1 ;; esac
done
log "Ubuntu archive keyring: $(echo $fps | wc -w) keys, all published ones"
for n in $STAGE_A $STAGE_B $STAGE_C; do
    [[ "$n" =~ ^[a-z0-9][a-z0-9.+-]*$ ]] || { echo "not a package name: '$n'"; exit 1; }
done

STAGE=image
if mountpoint -q "$MNT"; then
    # a previous run left its image mounted: it is kept only when resuming
    [ "$(findmnt -n -o LABEL "$MNT")" = venusroot ] || { echo "$MNT is mounted but is not the venusroot image"; exit 1; }
    [ "${2:-}" = --resume ] || umount -R "$MNT"
fi
[ "${2:-}" = --resume ] || rm -f "$W"/.done-* "$W/report.txt"      # a fresh build starts from nothing
if ! has image; then
    rm -f "$IMG" "$W/dir-attrs"
    truncate -s "$FS_SIZE" "$IMG"
    mkfs.ext4 -q -F -b 4096 -L venusroot -U "$UUID" -m 1 "$IMG"
    done_ image
fi
if ! mountpoint -q "$MNT"; then
    mount -o loop,discard "$IMG" "$MNT"
fi
case "${2:-}" in --resume) log "resuming: $(cd "$W" && ls -a | grep -c '^\.done-') stage(s) done" ;; esac

STAGE=bootstrap
if ! has bootstrap; then
    log "debootstrap $SUITE arm64 (first stage)"
    # the VM's debootstrap is Debian's and does not know Ubuntu 26.04 by name yet: the suite is
    # aliased to the newest Ubuntu script it ships
    dboot=""
    for d in questing noble jammy; do [ -e "/usr/share/debootstrap/scripts/$d" ] && { dboot=$d; break; }; done
    [ -n "$dboot" ] || { echo "the VM's debootstrap ships no Ubuntu script to alias $SUITE to"; exit 1; }
    if [ "$(readlink "/usr/share/debootstrap/scripts/$SUITE" 2>/dev/null || true)" != "$dboot" ]; then
        ln -sfn "$dboot" "/usr/share/debootstrap/scripts/$SUITE"
        log "debootstrap: $SUITE aliased to the $dboot script"
    fi
    debootstrap --arch=arm64 --foreign --keyring="$UBUNTU_KEYRING" \
        --components=main,restricted,universe,multiverse "$SUITE" "$MNT" "$MIRROR"
    cp /usr/bin/qemu-aarch64-static "$MNT/usr/bin/"
    log "debootstrap second stage (qemu-user)"
    in_root /debootstrap/debootstrap --second-stage
    printf '#!/bin/sh\nexit 101\n' > "$MNT/usr/sbin/policy-rc.d"       # no service starts inside the chroot
    chmod 0755 "$MNT/usr/sbin/policy-rc.d"
    : > "$MNT/etc/apt/sources.list"                 # debootstrap's one-line entry would duplicate the suite
    cat > "$MNT/etc/apt/sources.list.d/ubuntu.sources" <<EOF
Types: deb
URIs: $MIRROR
Suites: $SUITE $SUITE-updates $SUITE-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: $MIRROR
Suites: $SUITE-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
    log "second stage done: $(in_root /bin/uname -m), $(ls "$MNT" | tr '\n' ' ')"
    done_ bootstrap
fi
# from here on the system is complete enough for maintainer scripts that look at /proc, /sys, /dev
mountpoint -q "$MNT/proc" || { mount --bind /proc "$MNT/proc"; mount --bind /sys "$MNT/sys"; mount --bind /dev "$MNT/dev"; }

# The package stages run inside the emulated system.  `apt-cache policy` answers with an
# indented "Candidate:" line (or "(none)"), which is what decides whether a name exists.
cat > "$MNT/root/venus-stage.sh" <<'EOS'
#!/bin/bash
# venus-stage.sh T|A|B|C|D - one stage of the venus rootfs (T only looks the names up); runs inside
# the emulated system.  The package sets and the optional names come in through the environment:
# STAGE_A STAGE_B STAGE_C OPTIONAL.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive HOME=/root
DPKG_OPTS=(-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold)

candidate() { apt-cache policy "$1" 2>/dev/null | sed -n 's/^[[:space:]]*Candidate:[[:space:]]*//p' | head -n 1; }
# A name is in the archive when apt names a candidate version for it.
pick() { local n c; for n in "$@"; do
    c=$(candidate "$n")
    if [ -n "$c" ] && [ "$c" != "(none)" ]; then echo "$n"; else echo "NOT IN ARCHIVE: $n" >&2; bad=1; fi; done; }
# After a stage, every name it asked for must really be installed.  (This is checked against dpkg,
# not against what pick remembered: pick runs in a command substitution, a subshell.)
# A name in OPTIONAL may be absent.
finish() { local n left=""; for n in "$@"; do
        [ "$(dpkg-query -W -f='${db:Status-Status}' "$n" 2>/dev/null || true)" = installed ] && continue
        case " $OPTIONAL " in *" $n "*) echo "optional, not installed: $n" ;; *) left="$left $n" ;; esac; done
    [ -z "$left" ] || { echo "PACKAGES NOT INSTALLED:$left"; exit 1; }; }
inst() { [ $# -gt 0 ] || return 0; echo "== install $*"
    apt-get install -y --no-install-recommends "${DPKG_OPTS[@]}" "$@"; apt-get clean; }
inst_rec() { [ $# -gt 0 ] || return 0; echo "== install (with recommends) $*"
    apt-get install -y "${DPKG_OPTS[@]}" "$@"; apt-get clean; }

apt-get update
case "$1" in
T)  # every name of every set is looked up, nothing is installed: the check before the long install
    bad=0; pick $STAGE_A $STAGE_B $STAGE_C
    [ "$bad" = 0 ] || { echo "PACKAGES NOT IN THE ARCHIVE (see above)"; exit 1; }
    echo "all $(echo $STAGE_A $STAGE_B $STAGE_C | wc -w) package names are in the archive" ;;
A)  inst $(pick $STAGE_A); finish $STAGE_A ;;
B)  inst_rec $(pick $STAGE_B); finish $STAGE_B ;;
C)  inst $(pick $STAGE_C); finish $STAGE_C
    echo "== bring everything up to the updates / security pockets"
    apt-get upgrade -y "${DPKG_OPTS[@]}"; apt-get clean ;;
D)  [ -s /etc/apt/sources.list.d/mozilla.sources ] || { echo "no Mozilla repo configured"; exit 0; }
    apt-get update; inst firefox; finish firefox ;;
esac
EOS
chmod 0755 "$MNT/root/venus-stage.sh"
stage() { in_root env STAGE_A="$STAGE_A" STAGE_B="$STAGE_B" STAGE_C="$STAGE_C" OPTIONAL="$OPTIONAL" \
              /bin/bash /root/venus-stage.sh "$1"; }
if ! has packages-A; then
    log "checking that every package name is in the archive"
    stage T
fi
for s in A B C; do
    STAGE=packages-$s
    if ! has "packages-$s"; then
        log "packages, stage $s"
        stage "$s"
        done_ "packages-$s"
    fi
done

# >>> mozilla keyring (test_mozilla_key.sh runs exactly this function)
mozilla_keyring() {   # <key file as published> <keyring directory>: installs it there, echoes its path; fails unless it is the published key alone
    # apt judges a keyring by its name: ".asc" has to be ASCII-armoured, anything else binary
    # OpenPGP.  packages.mozilla.org publishes an armoured key under a .gpg name; installed like
    # that apt ignores it ("unsupported filetype") and the repository counts as unsigned - the first
    # build failed on it.  The file is installed unconverted under the name that fits its format,
    # so apt reads exactly the bytes whose fingerprint was checked.
    local f=$1 dir=$2 fpr name
    fpr=$( (sq --home "$W/sq-home" inspect "$f" 2>/dev/null || true) | sed -n 's/^ *Fingerprint: *//p')
    [ "$(echo $fpr | wc -w)" = 1 ] && [ "$fpr" = "$MOZILLA_FPR" ] \
        || { echo "Mozilla signing key: fingerprint '$fpr' is not the published one $MOZILLA_FPR" >&2; return 1; }
    case "$(head -c 36 "$f" | tr -d '\000')" in '-----BEGIN PGP PUBLIC KEY BLOCK-----') name=mozilla-packages.asc ;; *) name=mozilla-packages.gpg ;; esac
    install -m 0644 "$f" "$dir/$name"
    echo "$dir/$name"
}
# <<< mozilla keyring

STAGE=firefox
if ! has firefox; then
    # A signing key other than the published one stops the build: the new fingerprint has to be
    # looked up in Mozilla's documentation first, never copied from what was downloaded.
    curl -fsSL --max-time 90 https://packages.mozilla.org/apt/repo-signing-key.gpg -o "$W/mozilla.gpg"
    install -d -m 0755 "$MNT/etc/apt/keyrings"
    rm -f "$MNT/etc/apt/keyrings/mozilla-packages.gpg" "$MNT/etc/apt/keyrings/mozilla-packages.asc"   # a resumed run leaves only the one it checked
    keyring=$(mozilla_keyring "$W/mozilla.gpg" "$MNT/etc/apt/keyrings")
    cat > "$MNT/etc/apt/sources.list.d/mozilla.sources" <<EOF
Types: deb
URIs: https://packages.mozilla.org/apt
Suites: mozilla
Components: main
Architectures: arm64
Signed-By: /etc/apt/keyrings/$(basename "$keyring")
EOF
    printf 'Package: firefox*\nPin: origin packages.mozilla.org\nPin-Priority: 1000\n' > "$MNT/etc/apt/preferences.d/mozilla"
    log "Firefox from the Mozilla archive (signing key $(basename "$keyring"))"
    stage D
    done_ firefox
fi

# >>> network pinning and PC address (test_net_setup.sh runs exactly this function)
net_files() {   # <root>: how the PC reaches this system over the cable, and how the interfaces keep what they are
    # usb0 is the USB gadget the boot initramfs made, 10.55.0.2/24 already set.  In disk mode the
    # initramfs hands over two seconds in - before it would start its own DHCP server - so the
    # server that gives the PC its address has to live here: without it the PC has no address on
    # the cable and nothing on the phone can be reached.  The config is the validated one of the
    # RAM images (v23): one address, subnet mask and lease time, no gateway, no DNS.
    install -d -m 0755 "$1/etc/venus" "$1/etc/systemd/network" "$1/etc/udev/rules.d" "$1/var/lib/venus"
    cat > "$1/etc/venus/udhcpd.conf" <<'EOF'
start 10.55.0.1
end 10.55.0.1
interface usb0
lease_file /var/lib/venus/udhcpd.leases
opt subnet 255.255.255.0
opt lease 86400
EOF
    : > "$1/var/lib/venus/udhcpd.leases"
    # Both services start with the system itself, not at the end of its start-up (hence
    # DefaultDependencies=no and sysinit.target): the PC looks for a DHCP server as soon as the
    # cable is up and soon gives up waiting for one; and the console is to be there before the
    # first thing of this system's own that can hang - loading the display modules.
    cat > "$1/etc/systemd/system/venus-usb-net.service" <<'EOF'
[Unit]
Description=The PC's address on the USB cable (DHCP on usb0: hands out 10.55.0.1)
Documentation=file:/etc/venus/udhcpd.conf
DefaultDependencies=no
Before=sysinit.target shutdown.target
Conflicts=shutdown.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/bin/busybox udhcpd -f -S /etc/venus/udhcpd.conf
Restart=always
RestartSec=5

[Install]
WantedBy=sysinit.target
EOF
    cat > "$1/etc/systemd/system/venus-usb-console.service" <<'EOF'
[Unit]
Description=Root console over the USB cable (telnet 10.55.0.2:2323, no password, USB side only)
DefaultDependencies=no
After=venus-usb-net.service
Before=venus-hardware.service systemd-modules-load.service sysinit.target shutdown.target
Conflicts=shutdown.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart=/bin/busybox telnetd -F -p 2323 -b 10.55.0.2 -l /bin/sh
Restart=always
RestartSec=5

[Install]
WantedBy=sysinit.target
EOF
    # udev's defaults (99-default.link: NamePolicy=keep kernel database onboard slot path,
    # MACAddressPolicy=persistent) rename interfaces after where they sit on the bus and give an
    # address of its own to devices without a hardware one.  So the WLAN interface would not be
    # wlan0 any more, and usb0 - a gadget - might be given another address than the one the kernel
    # chose for it, the one Windows knows it by, which is the one way into the phone that does not
    # depend on anything else.  (That second one could not be reproduced on the build VM; it is a
    # guard.)  A .link file with an empty NamePolicy leaves the name to the kernel
    # (systemd.link(5)); MACAddressPolicy=none leaves the address to it.
    cat > "$1/etc/systemd/network/10-venus-usb0.link" <<'EOF'
# usb0 is the USB gadget the boot initramfs made; its address 10.55.0.2/24 is set before this
# system starts.  Its name and MAC address are left exactly as they are.
[Match]
OriginalName=usb0

[Link]
NamePolicy=
MACAddressPolicy=none
EOF
    # The WLAN interface is matched by the name the kernel gives it.  (Only by that: the [Match]
    # sections of a .link file all have to match, and nothing but the name can be tried out on a
    # virtual interface of the build VM.)
    cat > "$1/etc/systemd/network/10-venus-wlan.link" <<'EOF'
# The wireless interface keeps the name the kernel gives it (wlan0) and the firmware's address;
# NetworkManager sets the address the connection asks for.
[Match]
OriginalName=wlan*

[Link]
NamePolicy=
MACAddressPolicy=none
EOF
    # and the name once more in the rules, should the .link file not apply: rules from /etc run
    # before 80-net-setup-link.rules, which only names an interface that has no name yet.
    cat > "$1/etc/udev/rules.d/70-venus-net.rules" <<'EOF'
SUBSYSTEM=="net", ACTION=="add", KERNEL=="wlan*", NAME="wlan0"
EOF
    # Not verified on the phone yet, so off until they are: discarding blocks on its UFS storage
    # (fstrim, weekly) and sleeping - which the desktop's power manager may ask for when the
    # phone lies idle.  `systemctl unmask <unit>` brings one back.
    for u in fstrim.timer suspend.target hibernate.target hybrid-sleep.target suspend-then-hibernate.target; do
        ln -sfn /dev/null "$1/etc/systemd/system/$u"
    done
    # the PC-side helper scripts (deploy/phone.py) start programs on the phone through this name
    ln -sfn busybox "$1/bin/busybox-arm64"
}
# <<< network pinning and PC address

STAGE=configure
if ! has configure; then
    log "configuring"
    echo venus > "$MNT/etc/hostname"
    printf '127.0.0.1\tlocalhost\n127.0.1.1\tvenus\n' > "$MNT/etc/hosts"
    printf 'UUID=%s  /  ext4  defaults,noatime  0  1\n' "$UUID" > "$MNT/etc/fstab"
    printf 'en_US.UTF-8 UTF-8\nzh_CN.UTF-8 UTF-8\n' > "$MNT/etc/locale.gen"
    in_root locale-gen > "$W/locale-gen.log" 2>&1
    in_root update-locale LANG=en_US.UTF-8
    in_root ln -sf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime
    echo Asia/Shanghai > "$MNT/etc/timezone"
    in_root getent passwd venus >/dev/null || \
        in_root useradd -m -s /bin/bash -G sudo,audio,video,plugdev,netdev,input,bluetooth,dialout venus
    echo 'venus:venus' | in_root chpasswd
    ln -sf ../run/systemd/resolve/stub-resolv.conf "$MNT/etc/resolv.conf"

    # drivers and firmware: the union of the validated driver lines.
    # `cp -a src/. dst/` also puts src's own owner and mode onto dst, and everything from the build
    # VM carries the build user's uid there.  So: the copies lose group/other write, whatever is
    # owned by the build user becomes root's, and the system directories get their own owner and
    # mode back from the record made when the image was new.
    # (Copying into /lib or /sbin instead of /usr/lib would replace the usr-merge symlinks.)
    # >>> driver-set copy (test_attrs.sh runs exactly these lines)
    [ -s "$W/dir-attrs" ] || stat -c '%u %g %a %n' "$MNT" "$MNT/usr" "$MNT/usr/local" "$MNT/usr/local/sbin" \
        "$MNT/usr/lib" "$MNT/etc" "$MNT/etc/modprobe.d" "$MNT/home" "$MNT/home/venus" > "$W/dir-attrs"
    buid=$(stat -c %u "$IN")
    cp -a "$IN/hw/usr/lib/." "$MNT/usr/lib/"
    cp -a "$IN/hw/etc/." "$MNT/etc/"
    cp -a "$IN/overlay/." "$MNT/"
    install -m 0755 "$IN/bt_mgmt_setaddr" "$MNT/usr/local/sbin/"
    chmod -R go-w "$MNT/usr/lib/modules" "$MNT/usr/lib/firmware"
    chmod 0755 "$MNT"/usr/local/sbin/venus-* "$MNT/etc/modprobe.d"
    chmod 0644 "$MNT/etc/venus-root" "$MNT/etc/modprobe.d/venus-manual-load.conf"
    find "$MNT" -xdev -uid "$buid" -exec chown -h 0:0 {} +
    while read -r uid gid mode d; do chown "$uid:$gid" "$d"; chmod "$mode" "$d"; done < "$W/dir-attrs"
    # Nothing in the system may act on the phone's other partitions on its own.  The generator
    # that mounts partitions by type ignores the phone's (Qualcomm type GUIDs, measured from the
    # GPT dump); it is switched off anyway.
    install -d -m 0755 "$MNT/etc/systemd/system-generators"
    ln -sfn /dev/null "$MNT/etc/systemd/system-generators/systemd-gpt-auto-generator"
    [ -L "$MNT/lib" ] && [ -L "$MNT/sbin" ] && [ -L "$MNT/bin" ] && [ "$(readlink "$MNT/lib")" = usr/lib ] \
        || { echo "usr-merge symlinks are broken: lib=$(ls -ld "$MNT/lib")"; exit 1; }
    [ "$(stat -c '%u:%g:%a' "$MNT")" = 0:0:755 ] && [ "$(stat -c '%u:%g:%a' "$MNT/etc")" = 0:0:755 ] \
        || { echo "root directory attributes are wrong: $(stat -c '%U:%G %a' "$MNT")"; exit 1; }
    # <<< driver-set copy
    depmod -a -b "$MNT" "$KVER"
    bad=0
    while read -r f; do
        v=$(modinfo -F vermagic "$f" 2>/dev/null || true)
        [ "$v" = "$KVER SMP preempt mod_unload aarch64" ] || { echo "  vermagic mismatch: $f ($v)"; bad=1; }
    done < <(find "$MNT/lib/modules/$KVER" -name '*.ko')
    [ "$bad" = 0 ] || { echo "modules are not all built for $KVER"; exit 1; }
    log "modules: $(find "$MNT/lib/modules/$KVER" -name '*.ko' | wc -l), firmware files: $(find "$MNT/lib/firmware" -type f | wc -l)"

    mkdir -p "$MNT/etc/modules-load.d" "$MNT/etc/modprobe.d" "$MNT/etc/systemd/system" \
             "$MNT/etc/NetworkManager/conf.d" "$MNT/etc/NetworkManager/system-connections" \
             "$MNT/etc/lightdm/lightdm.conf.d" "$MNT/etc/ssh/sshd_config.d" "$MNT/var/lib/venus"
    net_files "$MNT"
    cat > "$MNT/etc/modules-load.d/venus-display.conf" <<'EOF'
# Display: loaded early so the panel is up before the display manager starts.
qcom_refgen_regulator
drm_display_helper
drm_kms_helper
panel_xiaomi_venus_k2
msm
EOF
    cat > "$MNT/etc/modprobe.d/venus-audio.conf" <<'EOF'
# Audio baseline of the audio line: q6afe-v23 + the fix9 card driver (vol_ceiling 817).
# TDM sync timing is only correct with these values.
options q6afe tdm_invert_sync=1 tdm_data_delay=1 tdm_group_nslots=4 tdm_group_mask=0xf tdm_group_channels=4 tdm_group_slot_width=32 tdm_slot_map_max_ch=1
options snd_soc_sm8350 tdm_slots=4 tdm_slot_width=32 tdm_slot_mask=0xf stereo=0
EOF
    cat > "$MNT/etc/systemd/system/venus-hardware.service" <<'EOF'
[Unit]
Description=Bring up the phone hardware (ADSP, power, audio, WLAN, Bluetooth)
Documentation=file:/usr/local/sbin/venus-bringup
After=systemd-modules-load.service
Before=bluetooth.service NetworkManager.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/venus-bringup
TimeoutStartSec=180

[Install]
WantedBy=multi-user.target
EOF
    cat > "$MNT/etc/systemd/system/venus-firstboot.service" <<'EOF'
[Unit]
Description=First-boot setup (grow the root filesystem, password for remote input)
After=local-fs.target
Before=display-manager.service
ConditionPathExists=!/var/lib/venus/firstboot-done

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/venus-firstboot

[Install]
WantedBy=multi-user.target
EOF
    cat > "$MNT/etc/systemd/system/venus-bootok.service" <<'EOF'
[Unit]
Description=Mark this boot as completed (removes the stamp the initramfs wrote before switching)
After=venus-hardware.service NetworkManager.service ssh.service display-manager.service

[Service]
Type=oneshot
ExecStart=/bin/rm -f /.venus-boot-pending

[Install]
WantedBy=graphical.target multi-user.target
EOF
    cat > "$MNT/etc/NetworkManager/conf.d/venus.conf" <<'EOF'
# usb0 is the USB gadget network: its address (10.55.0.2/24) is set by the boot initramfs.
[keyfile]
unmanaged-devices=interface-name:usb0

[device-usb0]
match-interface-name=usb0
managed=0

[connection]
wifi.powersave=2
EOF
    cat > "$MNT/etc/lightdm/lightdm.conf.d/60-venus.conf" <<'EOF'
[Seat:*]
autologin-user=venus
autologin-user-timeout=0
autologin-session=xfce
user-session=xfce
EOF
    printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' > "$MNT/etc/ssh/sshd_config.d/60-venus.conf"

    u=venus
    install -d -m 700 -o 1000 -g 1000 "$MNT/home/$u/.ssh" "$MNT/home/$u/.config/fcitx5"
    : > "$MNT/home/$u/.ssh/authorized_keys"
    cat "$IN"/ssh/*.pub >> "$MNT/home/$u/.ssh/authorized_keys"
    chown 1000:1000 "$MNT/home/$u/.ssh/authorized_keys"
    chmod 600 "$MNT/home/$u/.ssh/authorized_keys"
    echo 'run_im fcitx5' > "$MNT/home/$u/.xinputrc"

    # WLAN: reuse the credentials the validated wifi-power-v10 image was built with.
    if [ -s "$IN/wifi.conf" ]; then
        ssid=$(sed -n 's/^[[:space:]]*ssid="\(.*\)"/\1/p' "$IN/wifi.conf" | head -n 1)
        psk=$(sed -n 's/^[[:space:]]*psk="\(.*\)"/\1/p' "$IN/wifi.conf" | head -n 1)
        if [ -n "$ssid" ] && [ -n "$psk" ]; then
            ( umask 077; cat > "$MNT/etc/NetworkManager/system-connections/venus-wifi.nmconnection" <<EOF
[connection]
id=venus-wifi
type=wifi
autoconnect=true
# no interface-name: the connection applies to the phone's one wireless device whatever udev calls it

[wifi]
mode=infrastructure
ssid="$ssid"
hidden=true
cloned-mac-address=02:03:7f:12:81:44

[wifi-security]
key-mgmt=wpa-psk
psk="$psk"

[ipv4]
method=auto

[ipv6]
method=auto
EOF
            )
            log "WLAN connection 'venus-wifi' configured (credentials not logged)"
        fi
    fi

    cat > "$MNT/home/$u/README-venus.txt" <<'EOF'
VenusLinux - Ubuntu 26.04 on a Xiaomi Mi 11 (venus)
===================================================
User: venus   password: venus   (change with `passwd`; sudo asks for it)
Desktop: XFCE on Xorg, logged in automatically.  No touchscreen / USB input yet:
use a Bluetooth mouse, or enable Remote Desktop in the GNOME/desktop settings.

Network
  usb0   10.55.0.2   the USB cable; the PC side gets 10.55.0.1 automatically.
         ssh venus@10.55.0.2      telnet 10.55.0.2   (root console, USB side only)
  wlan0  the WLAN connection "venus-wifi" (NetworkManager).  Set it up with `nmtui`.

Hardware
  systemctl status venus-hardware      one service brings up ADSP, audio, WLAN, Bluetooth
  journalctl -u venus-hardware         what it did
  aplay -l ; speaker-test -c 2 -t sine headphone-level sound: ask before playing loud
  bluetoothctl                         scan / pair
  The drivers live in /lib/modules/7.2.6-sm8350 and /lib/firmware.  To test a new driver
  build: copy the .ko over it, run `sudo depmod -a 7.2.6-sm8350` and reboot.

Switched off until it has been tried on this phone (systemctl unmask <unit> to try one)
  sleep      suspend / hibernate targets are masked: the desktop's power manager would ask
             for them when the phone lies idle, and they have not been tested here.
  fstrim     the weekly trim (discarding blocks on the phone's storage) is masked.

Names that are kept on purpose
  usb0       the USB cable: the PC's address on it comes from the venus-usb-net service.
  wlan0      udev is told not to rename it (/etc/systemd/network/10-venus-wlan.link).

If the system does not finish booting, the next boot stays in the initramfs console
(telnet 10.55.0.2:2323, or the USB serial port: type `rootgo` to continue anyway).
EOF
    chown -R 1000:1000 "$MNT/home/$u"

    systemctl --root="$MNT" set-default graphical.target
    for unit in ssh.service NetworkManager.service systemd-resolved.service bluetooth.service \
                venus-usb-net.service venus-hardware.service venus-firstboot.service venus-bootok.service \
                venus-usb-console.service; do
        systemctl --root="$MNT" enable "$unit" 2>&1 | grep -v '^$' || echo "  (enable $unit: not available)"
    done
    rm -f "$MNT/usr/bin/qemu-aarch64-static" "$MNT/usr/sbin/policy-rc.d" "$MNT/root/venus-stage.sh"
    rm -f "$MNT/var/lib/dbus/machine-id"; : > "$MNT/etc/machine-id"
    rm -rf "$MNT/var/lib/apt/lists/"* "$MNT/tmp/"* "$MNT/root/.bash_history" "$MNT/var/cache/apt/archives/"*.deb
    log "configured: $(find "$MNT/lib/modules/$KVER" -name '*.ko' | wc -l) modules, $(grep -c '^Package:' "$MNT/var/lib/dpkg/status") packages"
    done_ configure
fi

STAGE=finish
if ! has finish; then
    used=$(df -k --output=used "$MNT" | tail -n 1)
    pkgs=$(grep -c '^Package:' "$MNT/var/lib/dpkg/status")
    firefox=$(grep -c '^Package: firefox$' "$MNT/var/lib/dpkg/status" || true)
    umount -R "$MNT"
    e2fsck -fn "$IMG" > "$W/e2fsck.log" 2>&1 || true
    mount -o loop,discard "$IMG" "$MNT"
    fstrim -v "$MNT" || true                        # returns the unused space to holes in the image file
    umount "$MNT"
    # The image only has to hold the system: it is cut down to its content plus a margin and
    # grows to the whole partition on the first boot (venus-firstboot -> resize2fs).  If the
    # shrink is refused the image simply stays at $FS_SIZE; the final e2fsck decides either way.
    min=$( (resize2fs -P "$IMG" 2>/dev/null || true) | awk -F': *' '/^Estimated minimum size/{print $2}' | tr -dc 0-9)
    fs_blocks=$( (tune2fs -l "$IMG" || true) | awk -F': *' '/^Block count/{print $2}' | tr -dc 0-9)
    target=$((min + MARGIN_BLOCKS))
    if [ -n "$min" ] && [ "$target" -lt "$fs_blocks" ] && \
       { e2fsck -fy "$IMG" > "$W/shrink.log" 2>&1 || true; } && \
       resize2fs "$IMG" "$target" >> "$W/shrink.log" 2>&1; then
        truncate -s $((target * 4096)) "$IMG"
        log "image shrunk to $((target * 4096 / 1048576)) MiB (the system needs $((min * 4096 / 1048576)) MiB)"
    else
        echo "WARNING: image not shrunk, it stays at $FS_SIZE (see shrink.log)"
    fi
    e2fsck -fn "$IMG" > "$W/e2fsck.log" 2>&1 || { cat "$W/e2fsck.log"; false; }
    log "sha256 of the image"
    sha=$(sha256sum "$IMG" | cut -d' ' -f1)
    {
        echo "image=$IMG"
        echo "bytes=$(stat -c %s "$IMG")"
        echo "allocated=$(du -k "$IMG" | cut -f1) KiB"
        echo "used=$used KiB"
        echo "packages=$pkgs"
        echo "firefox=$firefox"
        echo "uuid=$UUID"
        echo "sha256=$sha"
        grep -v '^[0-9.]*:' "$W/e2fsck.log" | tr -s '\n' ' ' | sed 's/^/e2fsck=/'
        echo
    } > "$W/report.txt"
    done_ finish
fi
STAGE=done
cat "$W/report.txt"
log "BUILD OK"
