#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""make_persist_initramfs.py - the small initramfs of the persistent venus image.

It carries only what PID 1 needs before the real root is mounted:

  /init                vinit with the persistent-root hand-off (deploy/persist/vinit.c)
  /bin/busybox-arm64   taken byte for byte from the validated audio-v64 initramfs
  /bin/sh              -> busybox-arm64 (login program of the RAM-mode telnet console)
  /etc/udhcpd.conf     the validated one: hands the PC 10.55.0.1 on the USB network
  /tmp/udhcpd.leases
  /dev/console, /dev/null

Every driver lives in the root filesystem, so a driver change never needs a new boot
image.  The archive is built deterministically (fixed ownership and timestamps).

usage: make_persist_initramfs.py --from <validated initramfs.cpio.gz> --init <vinit> --out <out.cpio.gz>
Prints one JSON line with the sizes and hashes of everything that went in.
"""
import argparse
import gzip
import hashlib
import json
import sys

S_IFDIR, S_IFREG, S_IFLNK, S_IFCHR = 0o040000, 0o100000, 0o120000, 0o020000


def entries(path):
    op = gzip.open if path.endswith(".gz") else open
    with op(path, "rb") as f:
        data = f.read()
    i, n = 0, len(data)
    while i + 110 <= n and data[i:i + 6] in (b"070701", b"070702"):
        h = data[i:i + 110]
        size, nsize = int(h[54:62], 16), int(h[94:102], 16)
        name = data[i + 110:i + 110 + nsize - 1].decode("utf-8", "replace")
        pos = (i + 110 + nsize + 3) & ~3
        yield name.rstrip("/"), int(h[14:22], 16), data[pos:pos + size]
        i = (pos + size + 3) & ~3


def sha(b):
    return hashlib.sha256(b).hexdigest()


def newc(items):
    """items: (name, mode, data[, rdevmajor, rdevminor]) in archive order (parents first)."""
    out, ino = [], 0
    for it in items:
        name, mode = it[0], it[1]
        data = it[2] if len(it) > 2 else b""
        ino += 1
        rmaj, rmin = (it[3], it[4]) if len(it) > 3 else (0, 0)
        nb = name.encode() + b"\0"
        hdr = b"070701" + b"".join(b"%08X" % x for x in (
            ino, mode, 0, 0, 2 if mode & S_IFDIR else 1, 0, len(data), 0, 0, rmaj, rmin, len(nb), 0))
        assert len(hdr) == 110
        rec = hdr + nb
        rec += b"\0" * (-len(rec) % 4)
        rec += data + b"\0" * (-len(data) % 4)
        out.append(rec)
    out.append(b"070701" + b"0" * 104 + b"%08X" % 11 + b"0" * 8 + b"TRAILER!!!\0")
    return b"".join(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="src", required=True)
    ap.add_argument("--init", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    keep = {"usr/bin/busybox-arm64": "bin/busybox-arm64", "etc/udhcpd.conf": "etc/udhcpd.conf"}
    got = {}
    with open(a.src, "rb") as f:
        src_sha = sha(f.read())
    for name, mode, data in entries(a.src):
        if name in keep:
            got[keep[name]] = data
    if len(got) != len(keep):
        raise SystemExit("validated initramfs lacks: %s" % sorted(set(keep.values()) - set(got)))
    with open(a.init, "rb") as f:
        vinit = f.read()
    if vinit[:4] != b"\x7fELF" or len(vinit) < 20000:
        raise SystemExit("%s does not look like the vinit binary" % a.init)
    d, x = S_IFDIR | 0o755, S_IFREG | 0o755
    items = [("dev", d), ("dev/console", S_IFCHR | 0o600, b"", 5, 1), ("dev/null", S_IFCHR | 0o666, b"", 1, 3),
             ("dev/pts", d), ("proc", d), ("sys", d), ("tmp", S_IFDIR | 0o1777), ("run", d), ("mnt", d),
             ("root", S_IFDIR | 0o700), ("bin", d), ("etc", d),
             ("init", x, vinit), ("bin/busybox-arm64", x, got["bin/busybox-arm64"]),
             ("bin/sh", S_IFLNK | 0o777, b"busybox-arm64"),
             ("etc/udhcpd.conf", S_IFREG | 0o644, got["etc/udhcpd.conf"]),
             ("tmp/udhcpd.leases", S_IFREG | 0o644, b"")]
    raw = newc(items)
    z = gzip.compress(raw, compresslevel=9, mtime=0)
    with open(a.out, "wb") as f:
        f.write(z)
    print(json.dumps({"initramfs": a.out, "size": len(z), "sha256": sha(z), "unpacked": len(raw),
                      "vinit": {"size": len(vinit), "sha256": sha(vinit)},
                      "busybox": {"size": len(got["bin/busybox-arm64"]), "sha256": sha(got["bin/busybox-arm64"])},
                      "udhcpd_conf": {"size": len(got["etc/udhcpd.conf"]), "sha256": sha(got["etc/udhcpd.conf"])},
                      "taken_from": a.src, "taken_from_sha256": src_sha, "entries": [i[0] for i in items]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
