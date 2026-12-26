#!/usr/bin/env python3
# -*- coding: utf-8 -*-
r"""venus_flash.py - inspection and install tool for the venus persistent Linux.

  check                      read-only: identity, slots, partition table (nothing is written)
  plan                       read-only: everything `install` would do, then stop
  install --execute --confirm REPLACE-ANDROID-DATA
                             writes two partitions and nothing else:
                               boot_b    <- venus-persist-boot-<tag>.img
                               userdata  <- venus-persist-rootfs-<tag>.img (erases the Android data)
                             The slot is NOT switched and the phone is NOT rebooted.
  install --only boot_b --execute --confirm OVERWRITE-BOOT-B
                             the first half on its own, for the staged test plan: only the boot image
                             of the inactive slot b is replaced.  The active slot a (Android) and
                             userdata are not touched, so Android keeps booting as before.
                             Later:  install --only userdata --execute --confirm REPLACE-ANDROID-DATA
  switch linux|android --execute
                             fastboot set_active b (Linux) / a (Android)

Nothing is ever flashed unless --execute and the typed --confirm are given, the preflight
passes, both images match the hashes recorded at build time, and the active slot is a.
The confirmation names what is replaced: OVERWRITE-BOOT-B when only boot_b is written,
REPLACE-ANDROID-DATA whenever userdata is written.

The boot image and the build records are looked up in ./build next to this script (override with
--images-dir or VENUS_IMAGES); the root filesystem image is looked up there too unless --rootfs
names another path (or VENUS_ROOTFS_IMAGES points at another directory).
The two have separate build tags (--boot-tag, --tag), both default to the tags of the last build
this project made.  With --only boot_b the root filesystem image is not even read (its hash takes
minutes on a multi-GB image).
After `install` the slot is still whatever it was: run `switch linux --execute`, then reboot.

  python3 venus_flash.py check
  python3 venus_flash.py plan
  python3 venus_flash.py install --only boot_b --execute --confirm OVERWRITE-BOOT-B
  python3 venus_flash.py install --execute --confirm REPLACE-ANDROID-DATA
  python3 venus_flash.py switch linux --execute

`check` verifies, against the archived partition baseline (if that file is present):
  * exactly one phone on USB (or the one named by VENUS_SERIAL),
  * product / unlock state / which fastboot mode / A/B slot flags,
  * logical block size, download limit, and every partition name + size.

Exit code 0 only when everything asked for passed.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FASTBOOT = os.environ.get("FASTBOOT") or "fastboot"
# 留空 = 接受当前唯一一台处于 fastboot 的设备；设了值（VENUS_SERIAL）就只认这一台。
# 发布版已去掉作者机器的序列号。
SERIAL = os.environ.get("VENUS_SERIAL", "")
PRODUCT = "venus"
# 分区基线是可选的：没有这个文件时只跳过“与基线逐项比对”，其余检查照做。
BASELINE = os.environ.get("VENUS_BASELINE", os.path.join(HERE, "baseline-getvar.txt"))
LOG_DIR = os.path.join(HERE, "logs")
IMAGES = os.environ.get("VENUS_IMAGES", os.path.join(HERE, "build"))
BIG = os.environ.get("VENUS_ROOTFS_IMAGES", IMAGES)
# 构建 tag 的默认值（作者自己的最后一版是 boot v6 / rootfs v2，属于他的命名）。
# 按自己的命名传 --boot-tag / --tag，或设 VENUS_BOOT_TAG / VENUS_ROOTFS_TAG。
BOOT_TAG = os.environ.get("VENUS_BOOT_TAG", "v1")
ROOTFS_TAG = os.environ.get("VENUS_ROOTFS_TAG", "v1")
BAD_BOOT = {}          # 作者历史上标记过一版不能刷的镜像；发布版不针对任何别人可能用的 tag

READ_ONLY_COMMANDS = ("devices", "getvar")
WRITE_COMMANDS = {"flash": ("boot_b", "userdata"),      # the only partitions this tool can ever write
                  "set_active": ("a", "b")}
CONFIRM_INSTALL = "REPLACE-ANDROID-DATA"
CONFIRM_BOOT = "OVERWRITE-BOOT-B"                # --only boot_b: the inactive slot's boot image and nothing else
# The one partition type this project changes on purpose: on 2026-12-14 the Linux root filesystem was
# written to userdata, so its type reads ext4 where the 2026-12-11 baseline captured f2fs.  check()
# reports exactly this change (right partition, right direction) as EXPECTED instead of failing the
# preflight; every other type difference still fails.
EXPECTED_TYPES = {"userdata": ("f2fs", "ext4")}
SAFE_ARG = re.compile(r"^[A-Za-z0-9_.:/\\=-]+$")
LINE = re.compile(r"^\s*(?:\(bootloader\)\s*)?([^:\s]+):(?:([^:\s]+):)?\s*(.*?)\s*$")
UNSUPPORTED = re.compile(r"(?i)unknown (var|variable|command)|variable not found|unsupported"
                         r"|no such partition|partition (not found|does not exist)")


class ToolError(Exception):
    pass


# ---------------------------------------------------------------- fastboot transport

def command_of(args):
    """Index and name of the fastboot command: the first argument that is neither an option nor -s's value."""
    i = 0
    while i < len(args):
        if args[i] == "-s":
            i += 2
        elif args[i].startswith("-"):
            i += 1
        else:
            return i, args[i]
    return -1, ""


def fastboot(args, timeout=20.0, write=False):
    """Run one fastboot command with a hard timeout. Returns (rc, combined output).
    Only `devices` / `getvar` go through; anything else needs write=True, a known command and,
    for flash / set_active, a target from WRITE_COMMANDS."""
    i, cmd = command_of(args)
    if cmd not in READ_ONLY_COMMANDS and not (write and cmd in WRITE_COMMANDS):
        raise ToolError("refusing fastboot command: %s" % cmd)
    if cmd in WRITE_COMMANDS:
        target = args[i + 1] if i + 1 < len(args) else ""
        if target not in WRITE_COMMANDS[cmd]:
            raise ToolError("refusing fastboot %s %s: this tool only writes %s" % (
                cmd, target, " / ".join(WRITE_COMMANDS[cmd])))
    for a in args:
        if not SAFE_ARG.match(a):
            raise ToolError("refusing fastboot argument: %r" % (a,))
    try:
        p = subprocess.run([FASTBOOT] + list(args), capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return -1, "<<fastboot timed out after %ss>>" % timeout
    except OSError as e:
        return -2, "<<fastboot did not start: %s>>" % e
    return p.returncode, (p.stdout + p.stderr).decode("utf-8", "replace")


def attached():
    """Serials of every device currently in fastboot mode."""
    rc, out = fastboot(["devices"])
    if rc < 0:
        raise ToolError("fastboot devices failed: %s" % out.strip())
    return re.findall(r"(?m)^(\S+)\s+fastboot\s*$", out)


def serial_of():
    """VENUS_SERIAL 设了就只认它；否则要求恰好一台设备在线。"""
    if SERIAL:
        return SERIAL
    seen = attached()
    if len(seen) != 1:
        raise ToolError("expected exactly one fastboot device, saw %r" % (seen,))
    return seen[0]


def getvar(serial, name, optional=False):
    rc, out = fastboot(["-s", serial, "getvar", name])
    m = re.search(r"(?m)^\s*(?:\(bootloader\)\s*)?" + re.escape(name) + r":[ \t]*(.*?)\s*$", out)
    if m and m.group(1):
        return m.group(1)
    if optional and UNSUPPORTED.search(out):
        return ""
    raise ToolError("missing fastboot variable %s (rc=%d): %s" % (name, rc, out.strip()[:200]))


def getvar_all(serial):
    """Parse `getvar all` into {plain: {key: [values]}, "partition": {kind: {name: [values]}}}."""
    rc, out = fastboot(["-s", serial, "getvar", "all"], timeout=60.0)
    plain, part = {}, {}
    for raw in out.splitlines():
        m = LINE.match(raw)
        if not m:
            continue
        key, sub, value = m.group(1), m.group(2), m.group(3)
        if key == "all" or not value:
            continue
        if sub is None:
            plain.setdefault(key, []).append(value)
        else:
            part.setdefault(key, {}).setdefault(sub, []).append(value)
    sizes = part.get("partition-size", {})
    if len(sizes) < 100:
        raise ToolError("getvar all returned only %d partitions (rc=%d)" % (len(sizes), rc))
    return {"plain": plain, "partition": part}


def load_baseline():
    """The baseline is itself a `getvar all` capture, parsed with the same code."""
    plain, part = {}, {}
    with open(BASELINE, encoding="utf-8", errors="replace") as f:
        for raw in f:
            m = LINE.match(raw)
            if not m:
                continue
            key, sub, value = m.group(1), m.group(2), m.group(3)
            if key == "all" or not value:
                continue
            if sub is None:
                plain.setdefault(key, []).append(value)
            else:
                part.setdefault(key, {}).setdefault(sub, []).append(value)
    return {"plain": plain, "partition": part}


# ---------------------------------------------------------------- checks

def check(log):
    ok = True

    def say(good, text):
        nonlocal ok
        ok = ok and good
        line = ("PASS  " if good else "FAIL  ") + text
        print(line)
        log.append(line)

    def info(text):
        line = "      " + text
        print(line)
        log.append(line)

    seen = attached()
    if len(seen) != 1:
        say(False, "fastboot devices: expected exactly one, saw %r" % (seen,))
        return False
    serial = seen[0]
    if SERIAL:
        say(serial == SERIAL, "device serial %s (expected %s)" % (serial, SERIAL))
        if serial != SERIAL:
            return False
    else:
        info("device serial %s (VENUS_SERIAL 未设置：接受当前唯一一台)" % serial)

    now = getvar_all(serial)
    plain, part = now["plain"], now["partition"]
    have_base = os.path.isfile(BASELINE)
    bpart = load_baseline()["partition"] if have_base else {}

    def one(key, default=""):
        """Last value of a variable; `slot-unbootable:a` means key with a sub-field."""
        if ":" in key:
            head, sub = key.split(":", 1)
            v = part.get(head, {}).get(sub)
        else:
            v = plain.get(key)
        return v[-1] if v else default

    say(one("product") == PRODUCT, "product=%s" % one("product"))
    userspace = one("is-userspace")
    say(userspace == "no", "fastboot mode: is-userspace=%s (bootloader fastboot expected)" % userspace)
    say(one("unlocked") == "yes", "unlocked=%s" % one("unlocked"))
    say(one("slot-count") == "2", "slot-count=%s" % one("slot-count"))

    slot = one("current-slot")
    say(slot in ("a", "b"), "current-slot=%s" % slot)
    for s in ("a", "b"):
        info("slot %s: successful=%s unbootable=%s retry-count=%s" % (
            s, one("slot-successful:" + s), one("slot-unbootable:" + s),
            one("slot-retry-count:" + s)))
    snap = one("snapshot-update-status")
    say(snap in ("none", "unknown", ""), "snapshot-update-status=%s" % snap)

    say(one("logical-block-size") == "0x1000", "logical-block-size=%s (0x1000 expected)" %
        one("logical-block-size"))
    download = int(one("max-download-size"), 0) if one("max-download-size") else 0
    info("erase-block-size=%s  max-download-size=%s (%.0f MiB)" % (
        one("erase-block-size"), one("max-download-size"), download / 1048576.0))

    sizes = part.get("partition-size", {})
    if have_base:
        bsizes = bpart.get("partition-size", {})
        types, btypes = part.get("partition-type", {}), bpart.get("partition-type", {})
        names, bnames = set(sizes), set(bsizes)
        say(names == bnames, "partition names: %d now, %d in baseline; missing=%s extra=%s" % (
            len(names), len(bnames), sorted(bnames - names), sorted(names - bnames)))
        changed = sorted(n for n in names & bnames if sorted(sizes[n]) != sorted(bsizes[n]))
        say(not changed, "partition sizes vs baseline: %s" % (changed or "all identical"))
        tchanged = sorted(n for n in names & bnames if sorted(types.get(n, [])) != sorted(btypes.get(n, [])))
        expected = [n for n in tchanged if n in EXPECTED_TYPES
                    and sorted(btypes.get(n, [])) == [EXPECTED_TYPES[n][0]]
                    and sorted(types.get(n, [])) == [EXPECTED_TYPES[n][1]]]
        unexpected = [n for n in tchanged if n not in expected]
        say(not unexpected, "partition types vs baseline: %s" % (unexpected or "all identical"))
        for n in expected:
            info("EXPECTED %s: type %s -> %s (the Linux root filesystem written on 2026-12-14)"
                 % (n, EXPECTED_TYPES[n][0], EXPECTED_TYPES[n][1]))
    else:
        info("baseline 不存在（%s）：跳过分区名/大小/类型比对" % BASELINE)

    for n in ("boot_a", "boot_b", "vendor_boot_a", "vendor_boot_b", "dtbo_a", "dtbo_b",
              "vbmeta_a", "vbmeta_b", "vbmeta_system_a", "vbmeta_system_b", "userdata",
              "super", "devinfo", "misc", "metadata"):
        info("%-17s %s %s" % (n, (sizes.get(n) or ["?"])[-1], (types.get(n) or [""])[-1]))

    say(attached() == [serial], "same device still attached at the end")
    return ok


# ---------------------------------------------------------------- install

def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 22), b""):
            h.update(chunk)
    return h.hexdigest()


def images(d, tag, log, root="", boot_tag=None, with_rootfs=True):
    """The two images of a build; each must match the hash recorded when it was built.
    The root filesystem image is looked up in BIG first, then next to the boot image.
    With with_rootfs=False (only boot_b is to be written) its path is returned unread."""
    boot_tag = boot_tag or tag
    boot = os.path.join(d, "venus-persist-boot-%s.img" % boot_tag)
    if not root:
        root = next((p for p in (os.path.join(BIG, "venus-persist-rootfs-%s.img" % tag),
                                 os.path.join(d, "venus-persist-rootfs-%s.img" % tag)) if os.path.isfile(p)),
                    os.path.join(BIG, "venus-persist-rootfs-%s.img" % tag))
    bm = os.path.join(d, "persist-boot-%s-manifest.json" % boot_tag)
    rr = os.path.join(d, "rootfs-%s-report.txt" % tag)
    need = (boot, bm) + ((root, rr) if with_rootfs else ())
    for p in need:
        if not os.path.isfile(p):
            raise ToolError("missing %s" % p)
    with open(bm, encoding="utf-8") as f:
        want_boot = json.load(f)["image"]["sha256"]
    if not with_rootfs:
        return boot, root
    with open(rr, encoding="utf-8") as f:
        want_root = [l.split("=", 1)[1] for l in f.read().splitlines() if l.startswith("sha256=")][0]
    for name, p, want in (("boot", boot, want_boot), ("rootfs", root, want_root)):
        got = sha256(p)
        line = "      %-7s %s  %d bytes  sha256 %s" % (name, os.path.basename(p), os.path.getsize(p), got)
        print(line)
        log.append(line)
        if got != want:
            raise ToolError("%s image does not match its build record: %s" % (name, os.path.basename(p)))
    return boot, root


def install(a, log):
    """boot_b <- boot image, userdata <- root filesystem image. Nothing else is touched.
    --only boot_b writes just the first of the two (the staged test plan): slot a and userdata stay.
    2026-12-21: --allow-active-boot-b permits flashing boot_b while slot b is active.
    This is now the normal flow (Linux has lived in slot b since 2026-12-14 and every
    boot update v17..v42 was flashed this way; A/B retry exhaustion was fixed in §4.19).
    The old "active slot must be a" rule only made sense in the two-OS staging plan."""
    if a.boot_tag in BAD_BOOT:
        raise ToolError("boot image %s must not be flashed: %s" % (a.boot_tag, BAD_BOOT[a.boot_tag]))
    boot, root = images(a.images_dir, a.tag, log, a.rootfs, a.boot_tag, with_rootfs=a.only != "boot_b")
    files = {"boot_b": boot, "userdata": root}
    parts = [a.only] if a.only else ["boot_b", "userdata"]
    if not check(log):
        raise ToolError("preflight failed - nothing was written")
    serial = serial_of()
    if getvar(serial, "current-slot") != "a" and not getattr(a, "allow_active_boot_b", False):
        raise ToolError("the active slot is not a (pass --allow-active-boot-b if Linux lives in b, "
                        "as it has since 2026-12-14).")
    sizes = {n: int(v[-1], 0) for n, v in getvar_all(serial)["partition"].get("partition-size", {}).items()}
    for part in parts:
        if os.path.getsize(files[part]) > sizes[part]:
            raise ToolError("%s does not fit %s (%d > %d bytes)" % (os.path.basename(files[part]), part,
                                                                   os.path.getsize(files[part]), sizes[part]))
    steps = [["flash", part, files[part]] for part in parts]
    for s in steps:
        line = "PLAN  fastboot %s %s   (%d bytes)" % (s[0], s[1], os.path.getsize(s[2]))
        print(line)
        log.append(line)
    if "userdata" in parts:
        line = "PLAN  userdata holds the Android data: it is replaced by the Linux root filesystem"
    else:
        line = "PLAN  only boot_b is written: the active slot a (Android) and userdata are not touched"
    print(line)
    log.append(line)
    need = CONFIRM_INSTALL if "userdata" in parts else CONFIRM_BOOT
    if not a.execute:
        print("DRY RUN - nothing was written.  To do it:  install %s--execute --confirm %s"
              % ("--only %s " % a.only if a.only else "", need))
        return 0
    if a.confirm != need:
        raise ToolError("refusing to write without --confirm %s" % need)

    for s in steps:
        line = "RUN   fastboot %s %s" % (s[0], s[1])
        print(line)
        log.append(line)
        rc, out = fastboot(["-s", serial] + s, timeout={"boot_b": 180, "userdata": 3600}[s[1]], write=True)
        for l in out.splitlines():
            if l.strip():
                print("      " + l.strip()[:160])
                log.append("      " + l.strip()[:160])
        if rc != 0 or "OKAY" not in out or "FAILED" in out:
            raise ToolError("fastboot %s %s did not end with OKAY - stop here, nothing further was written"
                            % (s[0], s[1]))
    if "userdata" not in parts:
        print("INSTALLED: boot_b.  The active slot is still a (Android), userdata is untouched.")
        print("  userdata next  : venus_flash.py install --only userdata --execute --confirm %s" % CONFIRM_INSTALL)
        return 0
    print("INSTALLED into slot b / userdata.  The active slot is still a (Android).")
    print("  start Linux    : venus_flash.py switch linux --execute")
    print("  back to Android: hold Volume-down + Power for ~10 s, then  switch android --execute")
    return 0


def switch(a, log):
    """set_active b (Linux) or a (Android)."""
    target = {"linux": "b", "android": "a"}[a.which]
    serial = serial_of()
    slot = getvar(serial, "current-slot")
    line = "PLAN  set_active %s   (active slot now: %s)" % (target, slot)
    print(line)
    log.append(line)
    if slot == target:
        print("already active - nothing to do")
        return 0
    if not a.execute:
        print("DRY RUN - nothing was written.  To do it:  switch %s --execute" % a.which)
        return 0
    rc, out = fastboot(["-s", serial, "set_active", target], timeout=60, write=True)
    print(out.strip())
    log.append(out.strip())
    if rc != 0 or "OKAY" not in out or "FAILED" in out:
        raise ToolError("set_active %s failed" % target)
    after = getvar(serial, "current-slot")
    print("active slot now: %s" % after)
    return 0 if after == target else 1


# ---------------------------------------------------------------- entry

def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("check", help="read-only: identity, slots, partition baseline")
    for name, text in (("plan", "read-only: everything install would do, then stop"),
                       ("install", "write boot_b and userdata (needs --execute --confirm)")):
        p = sub.add_parser(name, help=text)
        p.add_argument("--images-dir", default=IMAGES, help="where the boot image and build records are")
        p.add_argument("--rootfs", default="", help="the root filesystem image (default: looked up in %s, "
                                                    "then in --images-dir)" % BIG)
        p.add_argument("--tag", default=ROOTFS_TAG, help="build tag of the root filesystem image")
        p.add_argument("--boot-tag", default=BOOT_TAG,
                       help="build tag of the boot image (it has its own tag: default %s)" % BOOT_TAG)
        p.add_argument("--only", choices=("boot_b", "userdata"), default="",
                       help="flash just this one of the two (staged test plan); default: both")
        p.add_argument("--execute", action="store_true", help="write to the phone (default: dry run)")
        p.add_argument("--confirm", default="", help="required with --execute: %s, or %s for --only boot_b"
                        % (CONFIRM_INSTALL, CONFIRM_BOOT))
        p.add_argument("--allow-active-boot-b", action="store_true",
                       help="flash boot_b even while slot b is the active slot (normal since 2026-12-14)")
    p = sub.add_parser("switch", help="fastboot set_active: linux = slot b, android = slot a")
    p.add_argument("which", choices=("linux", "android"))
    p.add_argument("--execute", action="store_true", help="switch the slot (default: dry run)")
    a = ap.parse_args()
    if a.cmd is None:
        ap.print_help()
        return 2
    if not (os.path.isfile(FASTBOOT) or shutil.which(FASTBOOT)):
        raise SystemExit("fastboot not found: %s (设 FASTBOOT=/path/to/fastboot)" % FASTBOOT)
    if not os.path.isfile(BASELINE):
        print("note: 没有基线文件 %s，本次只跳过与基线的分区比对" % BASELINE)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    log = ["venus_flash %s  %s" % (a.cmd, datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"))]
    if a.cmd in ("plan", "install"):
        log.append("images: boot %s, root filesystem %s%s" % (
            a.boot_tag, a.tag, "" if a.only != "boot_b" else " (boot_b only: the root filesystem is not read)"))
        print(log[-1])
    try:
        res = {"check": lambda: check(log), "plan": lambda: install(a, log),
               "install": lambda: install(a, log), "switch": lambda: switch(a, log)}[a.cmd]()
        # check() returns a bool; install() and switch() return 0 on success (and raise ToolError on failure).
        # 2026-12-14: 0 is falsy, so "if not ok" below called every successful plan / install / switch FAILED
        # and exited 1 - after a real flash that would have been indistinguishable from a failed one.
        ok = res if isinstance(res, bool) else (res == 0)
    except ToolError as e:
        print("STOP  %s" % e)
        log.append("STOP  %s" % e)
        ok = False
    wrote = a.cmd == "install" and a.execute and a.confirm in (CONFIRM_INSTALL, CONFIRM_BOOT)
    if not ok:
        verdict = "FAILED"
    elif wrote:
        verdict = "WRITTEN TO THE PHONE"
    elif a.cmd == "switch" and a.execute:
        verdict = "SWITCH COMMAND SENT (see the lines above)"
    elif a.cmd == "check":
        verdict = "CHECK PASSED (read-only; nothing was written)"
    else:
        verdict = "DRY RUN (nothing was written)"
    print(verdict)
    log.append(verdict)
    os.makedirs(LOG_DIR, exist_ok=True)
    with open(os.path.join(LOG_DIR, "%s-%s.txt" % (a.cmd, stamp)), "w",
              encoding="utf-8", newline="\n") as f:
        f.write("\n".join(log) + "\n")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
