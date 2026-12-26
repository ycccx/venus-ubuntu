#!/usr/bin/env python3
"""Rewrite the PulseAudio volume curve in libpipewire-module-protocol-pulse.so
from PipeWire's default cube (volume_to_linear = v^3) to a square (v^2).

Target: Ubuntu 26.04 / PipeWire 1.6.2, aarch64.
Original sha256: 2af5439adb9d50291ac71bf5469d5a898bdd06fdfb593ba50de46afeaf196b6f
Patched  sha256: f328a7cacf04a3b2134c073185d7e1a005278d1edae24d3e6533dde13e1f3c3e

Verified on the phone: `pactl set-sink-volume @DEFAULT_SINK@ 30%` makes the
PipeWire sink channelVolumes 0.09 (0.30^2) instead of 0.027 (0.30^3), while
`pactl get-sink-volume` still reports 30%.  The change is server-side so the
GNOME Shell slider, gsd-media-keys hotkeys and every Pulse client agree.
A pipewire package upgrade overwrites the patched module; re-run this script
and reload pipewire-pulse.service afterwards.
"""
import hashlib
import shutil
import struct
import sys

SRC = "/usr/lib/aarch64-linux-gnu/pipewire-0.3/libpipewire-module-protocol-pulse.so"
ORIG_SHA = "2af5439adb9d50291ac71bf5469d5a898bdd06fdfb593ba50de46afeaf196b6f"
NEW_SHA = "f328a7cacf04a3b2134c073185d7e1a005278d1edae24d3e6533dde13e1f3c3e"

# file offset == .text virtual address on this build (verified with objdump)
PATCHES = [
    (0x1e434, 0x97ffb64b, 0x1e61c000),  # bl cbrt@plt -> fsqrt d0,d0 (volume_to_linear #1)
    (0x1ea0c, 0x97ffb4d5, 0x1e61c000),  # bl cbrt@plt -> fsqrt d0,d0 (volume_to_linear #2)
    (0x19c74, 0x1e3f0bdf, 0x1e2043df),  # fmul s31,s30,s31 -> fmov s31,s30 (volume_from_linear #1)
    (0x1db30, 0x1e3f0bdf, 0x1e2043df),  # fmul s31,s30,s31 -> fmov s31,s30 (volume_from_linear #2)
    (0x1f3bc, 0x1e3f0800, 0xd503201f),  # fmul s0,s0,s31 -> nop (keep v^2)
]


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else SRC
    data = bytearray(open(path, "rb").read())
    sha = hashlib.sha256(data).hexdigest()
    if sha == NEW_SHA:
        print("already patched")
        return 0
    if sha != ORIG_SHA:
        print("unexpected sha256", sha)
        return 1
    for off, old, new in PATCHES:
        cur = struct.unpack_from("<I", data, off)[0]
        if cur != old:
            print("mismatch at %#x: %#x != %#x" % (off, cur, old))
            return 1
        struct.pack_into("<I", data, off, new)
    out = bytes(data)
    if hashlib.sha256(out).hexdigest() != NEW_SHA:
        print("patched hash mismatch")
        return 1
    if len(sys.argv) == 1:
        shutil.copy2(path, "/root/libpipewire-module-protocol-pulse.so.orig-20261218")
    open(path, "wb").write(out)
    print("patched ->", NEW_SHA)
    return 0


if __name__ == "__main__":
    sys.exit(main())