#!/usr/bin/env python3
"""Root-cause fix for DING desktop icons vanishing after rotation.

Why icons disappeared on venus (portrait 720x1600 <-> landscape 1600x720):
  DING's GTK desktop window is maximized on Wayland and was marked
  set_resizable(false).  resizeWindow() also called set_size_request() with
  the current monitor dimensions.  On Wayland that becomes an xdg_toplevel
  minimum-size constraint; after rotating to landscape and back to portrait
  the old minimum size can keep the maximized surface at the landscape
  geometry, so icons placed in the lower portrait rows fall outside the
  window allocation and are clipped (rotating to landscape again makes them
  visible).  The previous venus patch worked around this by killing and
  relaunching DING 650 ms after every rotation, which the user explicitly
  rejected.

This script:
  1. Restores the original DING extension.js from the backup created by the
     old rotate-restart patch (removing the delayed SIGTERM/relaunch hack).
  2. Patches app/desktopGrid.js:
       - keeps the Wayland desktop window resizable (only non-desktop test
         windows stay non-resizable);
       - does not set a minimum size request on the Wayland maximized desktop
         window (uses set_default_size and lets the compositor track monitor
         geometry);
       - fixes DING's getDistance() typo (second coordinate used x instead
         of y when computing distance to the grid centre).
Idempotent.  Backs up desktopGrid.js once as desktopGrid.js.pre-venus-grid-fix.
Run as root on the phone.  For offline testing, set DING_DIR to a staged copy.
"""
import os
import re
import shutil
import sys

DING_DIR = os.environ.get(
    "DING_DIR", "/usr/share/gnome-shell/extensions/ding@rastersoft.com")
EXT = os.path.join(DING_DIR, "extension.js")
EXT_BAK = EXT + ".pre-venus-rotate-fix"
GRID = os.path.join(DING_DIR, "app", "desktopGrid.js")
GRID_BAK = GRID + ".pre-venus-grid-fix"
MARK = "VENUS_GRID_FIX_V1"


def restore_extension():
    if not os.path.exists(EXT):
        print("WARN: extension.js missing:", EXT)
        return
    with open(EXT, "r", encoding="utf-8") as f:
        src = f.read()
    if os.path.exists(EXT_BAK):
        with open(EXT_BAK, "r", encoding="utf-8") as f:
            orig = f.read()
        if "_venusScheduleDesktopRestart" in src:
            shutil.copy2(EXT_BAK, EXT)
            print("restored original extension.js from", EXT_BAK)
        else:
            print("extension.js already original")
    elif "_venusScheduleDesktopRestart" in src:
        print("ERROR: patched extension.js found but backup missing:", EXT_BAK,
              file=sys.stderr)
        return
    else:
        print("extension.js has no restart patch")


def patch_grid():
    if not os.path.exists(GRID):
        print("ERROR: desktopGrid.js missing:", GRID, file=sys.stderr)
        return False
    with open(GRID, "r", encoding="utf-8") as f:
        src = f.read()
    if MARK in src:
        print("desktopGrid.js already patched")
        return True

    if not os.path.exists(GRID_BAK):
        shutil.copy2(GRID, GRID_BAK)

    out = src

    # 1) Only non-desktop test windows should be non-resizable.  A Wayland
    #    desktop window must be able to follow monitor rotation.
    old_resizable = "        this._window.set_resizable(false);\n"
    new_resizable = (
        "        /* VENUS_GRID_FIX_V1: keep the Wayland desktop window resizable\n"
        "         * so the compositor can resize the maximized surface when the\n"
        "         * monitor rotates; only opaque test windows stay fixed. */\n"
        "        if (!this._asDesktop)\n"
        "            this._window.set_resizable(false);\n"
    )
    if old_resizable not in out:
        print("ERROR: set_resizable(false) block not found", file=sys.stderr)
        return False
    out = out.replace(old_resizable, new_resizable, 1)

    # 2) Initial show_all sizing: never call set_size_request() on the
    #    maximized Wayland desktop window (it turns into a minimum surface
    #    size and blocks later orientation changes).
    old_show = (
        "        this._window.show_all();\n"
        "        this._window.set_size_request(this._windowWidth, this._windowHeight);\n"
        "        this._window.resize(this._windowWidth, this._windowHeight);\n"
    )
    new_show = (
        "        this._window.show_all();\n"
        "        if (!this._asDesktop || this._desktopManager.using_X11) {\n"
        "            this._window.set_size_request(this._windowWidth, this._windowHeight);\n"
        "            this._window.resize(this._windowWidth, this._windowHeight);\n"
        "        } else {\n"
        "            /* VENUS_GRID_FIX_V1 */\n"
        "            this._window.set_default_size(this._windowWidth, this._windowHeight);\n"
        "        }\n"
    )
    if old_show not in out:
        print("ERROR: constructor show_all sizing block not found", file=sys.stderr)
        return False
    out = out.replace(old_show, new_show, 1)

    # 3) resizeWindow(): X11 keeps explicit move/size; Wayland desktop relies
    #    on maximized geometry + default size, without a size_request min.
    old_resize = (
        "    resizeWindow() {\n"
        "        this.updateWindowGeometry();\n"
        "        this._desktopName = `@!${this._x},${this._y};BDHF`;\n"
        "        if (this._desktopManager.using_X11) {\n"
        "            this._window.move(this._x / this._size_divisor, this._y / this._size_divisor);\n"
        "        }\n"
        "        this._window.set_title(this._desktopName);\n"
        "        this._window.set_size_request(this._windowWidth, this._windowHeight);\n"
        "        this._window.resize(this._windowWidth, this._windowHeight);\n"
        "    }\n"
    )
    new_resize = (
        "    resizeWindow() {\n"
        "        this.updateWindowGeometry();\n"
        "        this._desktopName = `@!${this._x},${this._y};BDHF`;\n"
        "        this._window.set_title(this._desktopName);\n"
        "        if (this._desktopManager.using_X11) {\n"
        "            this._window.move(this._x / this._size_divisor, this._y / this._size_divisor);\n"
        "            this._window.set_size_request(this._windowWidth, this._windowHeight);\n"
        "            this._window.resize(this._windowWidth, this._windowHeight);\n"
        "        } else if (this._asDesktop) {\n"
        "            /* VENUS_GRID_FIX_V1: do not set a minimum size request here.\n"
        "             * On Wayland the maximized window follows the monitor; an\n"
        "             * old orientation's minimum size would prevent shrinking. */\n"
        "            this._window.set_default_size(this._windowWidth, this._windowHeight);\n"
        "            this._window.queue_resize();\n"
        "        } else {\n"
        "            this._window.set_size_request(this._windowWidth, this._windowHeight);\n"
        "            this._window.resize(this._windowWidth, this._windowHeight);\n"
        "        }\n"
        "    }\n"
    )
    if old_resize not in out:
        print("ERROR: resizeWindow() block not found", file=sys.stderr)
        return False
    out = out.replace(old_resize, new_resize, 1)

    # 4) Fix getDistance(): y distance used x instead of y.
    old_dist = (
        "return Math.pow(x - (this._x + this._windowWidth * this._zoom / 2), 2) "
        "+ Math.pow(x - (this._y + this._windowHeight * this._zoom / 2), 2);"
    )
    new_dist = (
        "return Math.pow(x - (this._x + this._windowWidth * this._zoom / 2), 2) "
        "+ Math.pow(y - (this._y + this._windowHeight * this._zoom / 2), 2);"
    )
    if old_dist not in out:
        print("WARN: getDistance() exact pattern not found; leaving unchanged")
    else:
        out = out.replace(old_dist, new_dist, 1)

    if MARK not in out:
        # marker is inserted by the resizable/show_all/resizeWindow edits;
        # keep a top-level marker as well in case only getDistance matched.
        out = "/* " + MARK + " */\n" + out

    with open(GRID, "w", encoding="utf-8") as f:
        f.write(out)
    print("patched", GRID, "backup", GRID_BAK)
    return True


def main():
    restore_extension()
    return 0 if patch_grid() else 1


if __name__ == "__main__":
    sys.exit(main())