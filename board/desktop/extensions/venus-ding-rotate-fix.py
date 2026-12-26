#!/usr/bin/env python3
"""Patch DING's GNOME Shell extension so it relaunches the desktop process
after monitor geometry changes (portrait <-> landscape rotation).

Why: on venus, DING's in-process updateGridWindows()/resizeWindow() path
leaves the Gtk desktop window / icons laid out for the previous orientation
when rotating back from 1600x720 landscape to 720x1600 portrait, so icons
that were in the right-hand landscape columns vanish until the next rotation.
DING's own comments describe relaunching the desktop program with fresh
geometry as the intended mechanism; its helper killCurrentProcess() does not
reschedule, so we SIGTERM the child and call doRelaunch() ourselves.

Idempotent. Run as root on the phone. Backs up extension.js once.
"""
import os
import shutil
import sys

DING = "/usr/share/gnome-shell/extensions/ding@rastersoft.com/extension.js"
MARK = "_venusScheduleDesktopRestart"

OLD_UPDATE = """    updateDesktopGeometry() {
        if (this.data.actionGroup && (Main.layoutManager.monitors.length != 0)) {
            this.data.actionGroup.change_action_state('desktopGeometry', this.getDesktopGeometry());
            this.data.x11Manager.refreshWindowsPosition();
        }
    }
"""

NEW_UPDATE = """    updateDesktopGeometry() {
        if (this.data.actionGroup && (Main.layoutManager.monitors.length != 0)) {
            this.data.actionGroup.change_action_state('desktopGeometry', this.getDesktopGeometry());
            this.data.x11Manager.refreshWindowsPosition();
            /* venus: debounce rapid monitors/workarea events, then relaunch DING
             * with the new geometry so its Wayland desktop window and grid are
             * rebuilt for the current orientation (icons stay on screen). */
            this._venusScheduleDesktopRestart();
        }
    }

    _venusScheduleDesktopRestart() {
        if (this._venusDesktopRestartId) {
            GLib.source_remove(this._venusDesktopRestartId);
            this._venusDesktopRestartId = 0;
        }
        this._venusDesktopRestartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 650, () => {
            this._venusDesktopRestartId = 0;
            if (!this.data.isEnabled)
                return false;
            let proc = this.data.currentProcess;
            if (!proc || !proc.subprocess)
                return false;
            try {
                proc.cancel_timer();
                proc.cancellable.cancel();
                proc.subprocess.send_signal(15);
            } catch (e) {
                console.log('venus: failed to stop DING for monitor change: ' + e.message);
            }
            this.doRelaunch(700);
            return false;
        });
    }
"""

OLD_DISABLE = """    disable() {
        this.DesktopIconsUsableArea = null;
        this.data.isEnabled = false;
        this.killCurrentProcess();
"""

NEW_DISABLE = """    disable() {
        this.DesktopIconsUsableArea = null;
        this.data.isEnabled = false;
        if (this._venusDesktopRestartId) {
            GLib.source_remove(this._venusDesktopRestartId);
            this._venusDesktopRestartId = 0;
        }
        this.killCurrentProcess();
"""


def main():
    with open(DING, "r", encoding="utf-8") as f:
        src = f.read()
    if MARK in src:
        print("already patched")
        return 0
    if OLD_UPDATE not in src:
        print("ERROR: updateDesktopGeometry block not found", file=sys.stderr)
        return 1
    if OLD_DISABLE not in src:
        print("ERROR: disable() block not found", file=sys.stderr)
        return 1
    backup = DING + ".pre-venus-rotate-fix"
    if not os.path.exists(backup):
        shutil.copy2(DING, backup)
    out = src.replace(OLD_UPDATE, NEW_UPDATE, 1)
    out = out.replace(OLD_DISABLE, NEW_DISABLE, 1)
    with open(DING, "w", encoding="utf-8") as f:
        f.write(out)
    print("patched", DING, "backup", backup)
    return 0


if __name__ == "__main__":
    sys.exit(main())