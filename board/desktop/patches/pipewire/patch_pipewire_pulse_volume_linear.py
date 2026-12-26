#!/usr/bin/env python3
"""Rewrite the PulseAudio volume curve in libpipewire-module-protocol-pulse.so
from PipeWire's default cube (v^3) to LINEAR amplitude (gain == slider value).

Target: Ubuntu 26.04 / PipeWire 1.6.2, aarch64.
Original sha256: 2af5439adb9d50291ac71bf5469d5a898bdd06fdfb593ba50de46afeaf196b6f
Linear   sha256: 74fcfb125dc9911a36d361cc29aa2867a3770e67643135b67f5bec4629bc1ce5

Why: v^2 (previous patch) still gave only -20.9 dB at 30% / -15.9 dB at 40%,
which the user found barely audible in a quiet room.  Linear gives -10.5 dB
at 30% and -8 dB at 40%, matching normal phone volume-slider feel while
leaving 100% unchanged.

The change is server-side so GNOME Shell's slider, gsd-media-keys and every
Pulse client agree.  A pipewire package upgrade overwrites the patched
module; re-run this script and reload pipewire-pulse.service afterwards.
"""
import hashlib
import shutil
import struct
import sys

SRC = "/usr/lib/aarch64-linux-gnu/pipewire-0.3/libpipewire-module-protocol-pulse.so"
ORIG_SHA = "2af5439adb9d50291ac71bf5469d5a898bdd06fdfb593ba50de46afeaf196b6f"
NEW_SHA = "74fcfb125dc9911a36d361cc29aa2867a3770e67643135b67f5bec4629bc1ce5"

# file offset == .text virtual address on this build (verified with objdump)
PATCHES = [
    (0x1e434, 0x97ffb64b, 0xd503201f),  # bl cbrt@plt -> nop (volume_to_linear #1: raw = gain*norm)
    (0x1ea0c, 0x97ffb4d5, 0xd503201f),  # bl cbrt@plt -> nop (volume_to_linear #2)
    (0x19c74, 0x1e3f0bdf, 0xd503201f),  # fmul s31,s30,s31 -> nop (volume_from_linear #1: keep v)
    (0x1db30, 0x1e3f0bdf, 0xd503201f),  # fmul s31,s30,s31 -> nop (volume_from_linear #2)
    (0x1f3bc, 0x1e3f0800, 0xd503201f),  # fb_log only: keep v^2 instead of v^3 (harmless)
]


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else SRC
    data = bytearray(open(path, "rb").read())
    sha = hashlib.sha256(data).hexdigest()
    if sha == NEW_SHA:
        print("already patched (linear)")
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