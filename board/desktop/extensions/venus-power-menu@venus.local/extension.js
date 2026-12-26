import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

/* venus-power-menu@venus.local
 *
 * Ubuntu/Yaru-styled full-screen power overlay for the Xiaomi 11 (venus),
 * GNOME Shell 50 on a 720x1600 logical phone screen.
 *
 * Four options, each confirmed by swiping the row to the RIGHT:
 *   睡眠      (systemctl suspend -> s2idle)
 *   关机      (danger/orange accent, distinct from the other two)
 *   重启
 *   Fastboot  (systemctl reboot --reboot-argument=bootloader)
 *
 * Tap empty space / press Esc to cancel.
 *
 * v9 (current):
 *  - Rotating while the menu is open switches 4x1 <-> 2x2 layout and
 *    drops the stale blurred screenshot, falling back to the dark scrim.
 *    (v10's delayed re-capture after rotation caused a visible flash and
 *    was reverted.)
 *
 * v8:
 *  - Landscape layout changed from one tall column to a centered 2x2 grid
 *    of 430x190 tiles so the four options are easier to reach and all fit
 *    inside 1600x720 with plenty of margin.
 *
 * v7:
 *  - Open the modal dialog synchronously with a plain scrim, then capture a
 *    single stage screenshot asynchronously (with a short timeout) and swap in
 *    the blurred screenshot when it arrives.  A slow or stuck screenshot can
 *    never prevent the menu from opening.
 *  - Shell.BlurEffect ACTOR mode only touches our frozen texture, so live
 *    window changes cannot produce the blocky background artifacts.
 *  - All layout spacing comes from CSS (or Clutter.BoxLayout), never from
 *    invalid GObject construct properties on St.BoxLayout.
 *  - Landscape uses one compact column of four rows, which fits comfortably in
 *    1600x720 without clipping Fastboot.
 *
 * venus-powerkey calls org.venus.PowerMenu.Open over the session bus.  If
 * the extension is not loaded, the daemon falls back to the older GTK dialog.
 */

const BUS_NAME = 'org.venus.PowerMenu';
const OBJECT_PATH = '/org/venus/PowerMenu';

// Shell's own screenshot UI promisifies this too; _promisify is a no-op if
// it was already wrapped, so calling it here guarantees the Promise API.
Gio._promisify(Shell.Screenshot.prototype, 'screenshot_stage_to_content');
const IFACE_XML = `
<node>
  <interface name="org.venus.PowerMenu">
    <method name="Open"/>
    <method name="Close"/>
  </interface>
</node>`;

const SWIPE_THRESHOLD = 130; // logical px of rightward travel to confirm
const MAX_FOLLOW_SHIFT = 210; // row follows finger 1:1 up to this distance
const TAP_SLOP = 22;         // logical px below which a gesture is a tap
const SCREENSHOT_TIMEOUT_MS = 350;

function setBoxSpacing(box, spacing) {
    try {
        const lm = box.layout_manager ?? box.get_layout_manager?.();
        if (lm && 'spacing' in lm)
            lm.spacing = spacing;
    } catch (e) {
        // CSS spacing remains the fallback.
    }
}

const ACTIONS = [
    {
        id: 'suspend',
        title: '睡眠',
        description: '进入低功耗待机，按电源键唤醒',
        icon: 'system-suspend-symbolic',
        danger: false,
    },
    {
        id: 'shutdown',
        title: '关机',
        description: '完全关闭设备电源',
        icon: 'system-shutdown-symbolic',
        danger: true,
    },
    {
        id: 'restart',
        title: '重启',
        description: '重新启动 Ubuntu 系统',
        icon: 'system-reboot-symbolic',
        danger: false,
    },
    {
        id: 'fastboot',
        title: 'Fastboot',
        description: '重启进入引导加载模式',
        icon: 'system-run-symbolic',
        danger: false,
    },
];

const PowerMenuDialog = GObject.registerClass(
class PowerMenuDialog extends ModalDialog.ModalDialog {
    _init() {
        super._init({
            shellReactive: true,
            styleClass: 'venus-power-dialog',
            destroyOnClose: false,
            shouldFadeIn: false,
            shouldFadeOut: true,
        });

        this._acting = false;
        this._drag = null;
        this._subprocess = null;
        this._landscape = null;
        this._portraitRows = [];
        this._landscapeRows = [];
        this._captureSerial = 0;

        // v9: keep the layout in sync if the device is rotated while the
        // power menu is already open (portrait 4x1 <-> landscape 2x2).
        // The old-orientation frozen screenshot is dropped so the menu falls
        // back to the plain dark scrim until reopened.
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed',
            () => this._onMonitorsChanged());
        this.connect('destroy', () => {
            if (this._monitorsChangedId) {
                Main.layoutManager.disconnect(this._monitorsChangedId);
                this._monitorsChangedId = 0;
            }
        });

        // Keep ModalDialog's focus/modal plumbing, but hide its empty box.
        if (this.dialogLayout._dialog)
            this.dialogLayout._dialog.hide();

        // --- static blurred screenshot backdrop ---------------------------
        this.backgroundStack.add_style_class_name('venus-power-overlay');
        this._shot = new St.Widget({
            style_class: 'venus-power-shot',
            reactive: false,
            visible: false,
        });
        this._shot.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.ALL,
        }));
        this._shot.set_pivot_point(0.5, 0.5);
        // Slight overscan hides blur shader edge sampling artifacts.
        this._shot.set_scale(1.06, 1.06);
        this._blur = new Shell.BlurEffect({
            radius: 64,
            brightness: 0.58,
            mode: Shell.BlurMode.ACTOR,
        });
        this._shot.add_effect(this._blur);
        this.backgroundStack.insert_child_at_index(this._shot, 0);

        // Dark aubergine tint; lighter when a blurred screenshot is beneath.
        this._backdrop = new St.Widget({
            reactive: false,
            x_expand: true,
            y_expand: true,
            style_class: 'venus-power-backdrop',
        });
        this.backgroundStack.insert_child_at_index(this._backdrop, 1);

        // --- header -------------------------------------------------------
        this._header = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-header',
        });
        this._accent = new St.Widget({
            style_class: 'venus-power-accent',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._title = new St.Label({
            text: '电源选项',
            style_class: 'venus-power-title',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._subtitle = new St.Label({
            text: '向右滑动选项以确认',
            style_class: 'venus-power-subtitle',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._header.add_child(this._accent);
        this._header.add_child(this._title);
        this._header.add_child(this._subtitle);

        // --- rows: prebuild portrait (4x1) and landscape (2x2) hosts -------
        this._rowsHost = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-rows',
        });

        // Do NOT pass spacing: GNOME Shell 50 St.BoxLayout has no GObject
        // spacing construct property (it threw "No property spacing" and
        // prevented the dialog from opening at all).  Spacing is set in CSS.
        this._portraitBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-portrait-box',
        });
        for (const action of ACTIONS) {
            const row = this._makeRow(action, false);
            this._portraitRows.push(row);
            this._portraitBox.add_child(row);
        }
        setBoxSpacing(this._portraitBox, 18);

        // Landscape: a centered 2x2 grid of square-ish tiles (1600x720).
        // Tiles are self-contained cards: icon, title, description and a
        // compact swipe hint; all four stay well inside the screen.
        this._landscapeBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-landscape-box',
        });
        setBoxSpacing(this._landscapeBox, 16);
        for (let rowIndex = 0; rowIndex < 2; rowIndex++) {
            const tileRow = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'venus-power-landscape-tile-row',
            });
            setBoxSpacing(tileRow, 16);
            for (let col = 0; col < 2; col++) {
                const action = ACTIONS[rowIndex * 2 + col];
                const tile = this._makeTile(action);
                this._landscapeRows.push(tile);
                tileRow.add_child(tile);
            }
            this._landscapeBox.add_child(tileRow);
        }
        this._landscapeBox.visible = false;
        this._portraitBox.visible = true;

        this._rowsHost.add_child(this._portraitBox);
        this._rowsHost.add_child(this._landscapeBox);

        this._mainBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-main',
        });
        this._mainBox.add_child(this._rowsHost);
        this._footer = new St.Label({
            text: '轻触空白处或按 Esc 取消',
            style_class: 'venus-power-footer',
            x_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });
        this._mainBox.add_child(this._footer);

        this._content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-content',
            reactive: true,
        });
        this._content.add_child(this._header);
        this._content.add_child(this._mainBox);
        this.backgroundStack.add_child(this._content);

        this._applyOrientationLayout(false);
        // ModalDialog's vfunc_captured_event calls keyboard.maybeHandleEvent(),
        // which crashes if the event actor is null (as it is when only
        // non-reactive containers are hit). Keep a reactive hit target and
        // override vfunc_captured_event below so our gesture handler owns it.
        this.backgroundStack.reactive = true;
    }

    vfunc_captured_event(event) {
        return this._onCapturedEvent(event);
    }

    _makeRow(action, landscape) {
        const classes = landscape
            ? 'venus-power-row venus-power-row-landscape'
            : 'venus-power-row';
        const row = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            reactive: true,
            x_expand: true,
            style_class: action.danger
                ? `${classes} venus-power-row-danger`
                : classes,
        });
        row._venusAction = action;
        setBoxSpacing(row, landscape ? 14 : 22);

        const iconWrap = new St.Bin({
            style_class: action.danger
                ? 'venus-power-icon-wrap venus-power-icon-danger'
                : 'venus-power-icon-wrap',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: action.icon,
                icon_size: 38,
                style_class: 'venus-power-row-icon',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        row.add_child(iconWrap);

        const textBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-row-text',
        });
        textBox.add_child(new St.Label({
            text: action.title,
            style_class: 'venus-power-row-title',
            x_align: Clutter.ActorAlign.START,
        }));
        textBox.add_child(new St.Label({
            text: action.description,
            style_class: 'venus-power-row-desc',
            x_align: Clutter.ActorAlign.START,
        }));
        row.add_child(textBox);

        const trailing = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-trailing',
        });
        trailing.add_child(new St.Label({
            text: '右滑',
            style_class: 'venus-power-swipe-hint',
        }));
        trailing.add_child(new St.Icon({
            icon_name: 'go-next-symbolic',
            icon_size: 20,
            style_class: 'venus-power-chevron',
        }));
        row.add_child(trailing);

        return row;
    }

    _makeTile(action) {
        const classes = action.danger
            ? 'venus-power-tile venus-power-row-danger'
            : 'venus-power-tile';
        const tile = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: classes,
        });
        tile._venusAction = action;
        setBoxSpacing(tile, 8);

        const iconWrap = new St.Bin({
            style_class: action.danger
                ? 'venus-power-tile-icon-wrap venus-power-icon-danger'
                : 'venus-power-tile-icon-wrap',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: action.icon,
                icon_size: 36,
                style_class: 'venus-power-row-icon',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        tile.add_child(iconWrap);

        tile.add_child(new St.Label({
            text: action.title,
            style_class: 'venus-power-tile-title',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        tile.add_child(new St.Label({
            text: action.description,
            style_class: 'venus-power-tile-desc',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        const hint = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'venus-power-tile-hint',
        });
        setBoxSpacing(hint, 3);
        hint.add_child(new St.Label({
            text: '右滑',
            style_class: 'venus-power-swipe-hint',
        }));
        hint.add_child(new St.Icon({
            icon_name: 'go-next-symbolic',
            icon_size: 16,
            style_class: 'venus-power-chevron',
        }));
        tile.add_child(hint);

        return tile;
    }

    _setScreenshot(content) {
        if (!this._shot)
            return;
        if (content) {
            try {
                this._shot.set_content(content);
                this._shot.visible = true;
                this._backdrop.add_style_class_name('venus-power-backdrop-photo');
                return;
            } catch (e) {
                logError(e, 'venus-power-menu: failed to set blurred screenshot');
            }
        }
        try {
            this._shot.set_content(null);
        } catch (e) {
            // ignore
        }
        this._shot.visible = false;
        this._backdrop.remove_style_class_name('venus-power-backdrop-photo');
    }

    openPending() {
        this._acting = false;
        this._drag = null;
        this._captureSerial++;
        if (this._recaptureId) {
            GLib.Source.remove(this._recaptureId);
            this._recaptureId = 0;
        }
        this._resetAllRows();
        this._syncOrientation();
        this._setScreenshot(null);
        // Keep the modal dialog fully transparent while the stage screenshot
        // is grabbed, so the capture contains only the desktop beneath it.
        try {
            this._content.hide();
            this._backdrop.hide();
            this._shot.hide();
            this.set_opacity(0);
        } catch (e) {
            // non-fatal
        }
        const opened = super.open();
        if (!opened) {
            try {
                this.set_opacity(255);
                this._content.show();
                this._backdrop.show();
            } catch (e) {
                // non-fatal
            }
        }
        return opened;
    }

    finishOpen(content = null) {
        this._setScreenshot(content);
        try {
            this._content.show();
            this._backdrop.show();
            this.set_opacity(255);
        } catch (e) {
            logError(e, 'venus-power-menu: failed to reveal dialog');
        }
    }

    _onMonitorsChanged() {
        if (!this.visible)
            return;
        this._drag = null;
        this._resetAllRows();
        const monitor = Main.layoutManager.primaryMonitor;
        const landscape = !!monitor && monitor.width > monitor.height;
        if (this._landscape !== landscape) {
            this._applyOrientationLayout(landscape);
            // The old frozen screenshot belongs to the old orientation.
            // v9 behaviour: drop it and stay on the plain dark scrim (no
            // delayed re-capture, which looked like a visible flash).
            this._setScreenshot(null);
        }
    }

    _syncOrientation() {
        let landscape = false;
        try {
            const monitor = Main.layoutManager.primaryMonitor;
            landscape = !!monitor && monitor.width > monitor.height;
        } catch (e) {
            landscape = false;
        }
        this._applyOrientationLayout(landscape);
    }

    _applyOrientationLayout(landscape) {
        if (this._landscape === landscape)
            return;
        this._landscape = landscape;

        this._portraitBox.visible = !landscape;
        this._landscapeBox.visible = landscape;

        for (const [actor, cls] of [
            [this._content, 'venus-power-landscape'],
            [this._header, 'venus-power-header-landscape'],
            [this._accent, 'venus-power-accent-landscape'],
            [this._title, 'venus-power-title-landscape'],
            [this._subtitle, 'venus-power-subtitle-landscape'],
            [this._mainBox, 'venus-power-main-landscape'],
            [this._footer, 'venus-power-footer-landscape'],
        ]) {
            if (landscape)
                actor.add_style_class_name(cls);
            else
                actor.remove_style_class_name(cls);
        }
    }

    _activeRows() {
        return this._landscape ? this._landscapeRows : this._portraitRows;
    }

    _resetRow(row, animate = false) {
        if (!row)
            return;
        row.remove_all_transitions();
        if (animate && row.translation_x !== 0) {
            row.ease({
                translation_x: 0,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        } else {
            row.set_translation(0, 0, 0);
        }
        row.remove_style_class_name('venus-power-row-dragging');
        row.remove_style_class_name('venus-power-row-ready');
    }

    _resetAllRows() {
        for (const row of [...this._portraitRows, ...this._landscapeRows])
            this._resetRow(row);
    }

    _rowForSource(source) {
        if (!source)
            return null;
        for (const row of this._activeRows()) {
            if (row === source || row.contains(source))
                return row;
        }
        return null;
    }

    _rowAt(x, y) {
        for (const row of this._activeRows()) {
            if (!row.visible || !row.mapped)
                continue;
            const [rx, ry] = row.get_transformed_position();
            const [rw, rh] = row.get_transformed_size();
            if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh)
                return row;
        }
        return null;
    }

    _onCapturedEvent(event) {
        if (!event)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();

        if (type === Clutter.EventType.KEY_PRESS) {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        const [x, y] = event.get_coords();

        if (type === Clutter.EventType.TOUCH_BEGIN ||
            type === Clutter.EventType.BUTTON_PRESS) {
            this._beginDrag(event, x, y);
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.TOUCH_UPDATE ||
            type === Clutter.EventType.MOTION) {
            this._updateDrag(x, y);
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.TOUCH_CANCEL) {
            const drag = this._drag;
            this._drag = null;
            if (drag?.row)
                this._resetRow(drag.row, true);
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.BUTTON_RELEASE) {
            this._endDrag(x, y);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _beginDrag(event, x, y) {
        const source = event?.get_source?.() ?? null;
        const row = this._rowForSource(source) || this._rowAt(x, y);
        this._drag = {row, x0: x, y0: y, ready: false};
        if (row)
            row.add_style_class_name('venus-power-row-dragging');
    }

    _updateDrag(x, y) {
        const drag = this._drag;
        if (!drag)
            return;

        const dx = x - drag.x0;
        const dy = y - drag.y0;

        if (!drag.row)
            return;

        const horizontalRight = dx > 0 && dx > Math.abs(dy) * 1.1;
        if (horizontalRight) {
            const shift = Math.max(0, Math.min(dx, MAX_FOLLOW_SHIFT));
            drag.row.set_translation(shift, 0, 0);
            const ready = dx >= SWIPE_THRESHOLD;
            if (ready !== drag.ready) {
                drag.ready = ready;
                if (ready)
                    drag.row.add_style_class_name('venus-power-row-ready');
                else
                    drag.row.remove_style_class_name('venus-power-row-ready');
            }
        } else {
            drag.row.set_translation(0, 0, 0);
            if (drag.ready) {
                drag.ready = false;
                drag.row.remove_style_class_name('venus-power-row-ready');
            }
        }
    }

    _endDrag(x, y) {
        const drag = this._drag;
        this._drag = null;
        if (!drag)
            return;

        const dx = x - drag.x0;
        const dy = y - drag.y0;

        if (drag.row) {
            const fired = dx >= SWIPE_THRESHOLD &&
                dx > Math.abs(dy) * 1.1;
            const actionId = drag.row._venusAction.id;
            this._resetRow(drag.row, !fired);
            if (fired)
                this._trigger(actionId);
            return;
        }

        // Short tap on empty space dismisses the overlay.
        if (Math.abs(dx) < TAP_SLOP && Math.abs(dy) < TAP_SLOP)
            this.close();
    }

    _trigger(actionId) {
        if (this._acting)
            return;
        this._acting = true;

        let argv;
        if (actionId === 'suspend') {
            argv = ['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'suspend'];
        } else if (actionId === 'fastboot') {
            argv = ['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'reboot',
                '--reboot-argument=bootloader'];
        } else if (actionId === 'restart') {
            argv = ['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'reboot'];
        } else {
            argv = ['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'poweroff'];
        }

        try {
            this._subprocess = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            logError(e, 'venus-power-menu: failed to start system action');
            this._acting = false;
            return;
        }
        this.close();
    }
});

export default class VenusPowerMenuExtension extends Extension {
    enable() {
        this._dialog = null;
        this._openSerial = 0;
        this._captureTimer = 0;

        this._dbus = Gio.DBusExportedObject.wrapJSObject(IFACE_XML, this);
        this._dbus.export(Gio.DBus.session, OBJECT_PATH);
        this._nameId = Gio.bus_own_name_on_connection(
            Gio.DBus.session, BUS_NAME,
            Gio.BusNameOwnerFlags.NONE, null, null);
    }

    disable() {
        this.Close();
        if (this._dialog) {
            this._dialog.destroy();
            this._dialog = null;
        }
        if (this._nameId) {
            Gio.bus_unown_name(this._nameId);
            this._nameId = 0;
        }
        if (this._dbus) {
            this._dbus.unexport();
            this._dbus = null;
        }
    }

    _clearCaptureTimer() {
        if (this._captureTimer) {
            GLib.Source.remove(this._captureTimer);
            this._captureTimer = 0;
        }
    }

    async _captureStage() {
        try {
            if (!Shell.Screenshot)
                return null;
            const shooter = new Shell.Screenshot();
            const result = await shooter.screenshot_stage_to_content();
            return result?.[0] ?? null;
        } catch (e) {
            logError(e, 'venus-power-menu: screenshot capture failed, using scrim');
            return null;
        }
    }

    Open() {
        if (this._dialog?.visible)
            return;

        const serial = ++this._openSerial;
        try {
            if (!this._dialog)
                this._dialog = new PowerMenuDialog();
            if (!this._dialog.openPending()) {
                log('venus-power-menu: could not acquire modal grab');
                return;
            }
        } catch (e) {
            logError(e, 'venus-power-menu: open failed');
            return;
        }

        let settled = false;
        const finish = content => {
            if (settled || serial !== this._openSerial)
                return;
            settled = true;
            this._clearCaptureTimer();
            try {
                this._dialog?.finishOpen(content);
            } catch (e) {
                logError(e, 'venus-power-menu: finish open failed');
            }
        };

        // Never let a slow screenshot block the menu.  The dialog is already
        // modal and transparent; after this deadline it simply shows the
        // plain dark scrim and its content.
        this._captureTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            SCREENSHOT_TIMEOUT_MS, () => {
                this._captureTimer = 0;
                finish(null);
                return GLib.SOURCE_REMOVE;
            });

        this._captureStage().then(finish).catch(() => finish(null));
    }

    Close() {
        this._openSerial++;
        this._clearCaptureTimer();
        this._dialog?.close();
    }
}