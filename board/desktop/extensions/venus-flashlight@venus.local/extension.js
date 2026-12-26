import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

/* venus-flashlight@venus.local
 *
 * GNOME 50.1 Quick Settings control for the PM8350C flash LED controller
 * (leds-qcom-flash, DTB node led-controller@ee00 added in boot image v18).
 * The kernel exposes two LED class devices (led-0: channels 1+4, led-1:
 * channels 2+3); both are driven together in torch mode through the LED
 * brightness attributes (0 = off, max_brightness = 255).
 *
 * UI: a Wi-Fi style QuickMenuToggle. Tapping the tile toggles the torch;
 * the arrow button on the right opens a submenu with 4 brightness levels
 * (25 / 50 / 75 / 100 %). The default level is 100 % (max), stored in
 * ~/.config/venus-flashlight-level so it survives reboots.
 *
 * The venus user must be able to write the sysfs brightness attributes
 * (udev rule deploy/persist/flashlight/70-venus-flash.rules). Sysfs cannot
 * be written with GLib.file_set_contents (it creates a temp file and
 * renames, which fails on sysfs), so writes go through /bin/sh redirect.
 */

const LED_DIR = '/sys/class/leds';
const LEVELS = [25, 50, 75, 100];
const DEFAULT_LEVEL = 100;

function readIntFile(path) {
    try {
        const [ok, raw] = GLib.file_get_contents(path);
        if (!ok)
            return -1;
        let n = 0;
        let digits = false;
        for (const b of raw) {
            if (b >= 48 && b <= 57) {
                n = n * 10 + (b - 48);
                digits = true;
            } else if (digits) {
                break;
            }
        }
        return digits ? n : -1;
    } catch (e) {
        return -1;
    }
}

function findFlashLeds() {
    const leds = [];
    try {
        const dir = Gio.File.new_for_path(LED_DIR);
        const e = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = e.next_file(null)) !== null) {
            const name = info.get_name();
            if (!name.includes(':flash'))
                continue;
            const path = `${LED_DIR}/${name}/brightness`;
            const max = readIntFile(`${LED_DIR}/${name}/max_brightness`);
            if (max > 0)
                leds.push({name, path, max});
        }
        e.close(null);
    } catch (e) {
        logError(e, 'venus-flashlight: cannot list ' + LED_DIR);
    }
    leds.sort((a, b) => a.name.localeCompare(b.name));
    return leds;
}

const FlashlightIndicator = GObject.registerClass({
    GTypeName: 'VenusFlashlightIndicator',
}, class FlashlightIndicator extends SystemIndicator {
    _init(items) {
        super._init();
        for (const item of items)
            this.quickSettingsItems.push(item);
    }
});

export default class VenusFlashlightExtension extends Extension {
    enable() {
        this._leds = findFlashLeds();
        this._configPath = GLib.build_filenamev([GLib.get_user_config_dir(), 'venus-flashlight-level']);
        this._syncing = false;
        this._level = this._loadLevel();

        this._icon = new Gio.FileIcon({
            file: Gio.File.new_for_path(
                GLib.build_filenamev([this.path, 'icons', 'flashlight-symbolic.svg'])),
        });

        const wasOn = this._leds.length > 0 && this._isOn();

        this._toggle = new QuickMenuToggle({
            title: 'Flashlight',
            gicon: this._icon,
            menuEnabled: true,
            menuButtonAccessibleName: 'Flashlight brightness',
            toggleMode: true,
            checked: wasOn,
        });

        // Tap on the tile body toggles the torch; the arrow opens this menu.
        this._toggle.connect('notify::checked', () => this._onCheckedChanged());

        // Submenu: four discrete brightness levels, highest first.
        this.menu = this._toggle.menu;
        this.menu.setHeader(this._icon, 'Flashlight');
        this._levelItems = new Map();
        for (const level of [...LEVELS].reverse()) {
            const item = new PopupMenu.PopupMenuItem(`${level}%`);
            item.connect('activate', () => this._selectLevel(level));
            this.menu.addMenuItem(item);
            this._levelItems.set(level, item);
        }
        this._updateOrnaments();
        this._syncSubtitle();

        this._indicator = new FlashlightIndicator([this._toggle]);
        // colSpan 2: the tile uses the full Quick Settings width (touch friendly)
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator, 2);
    }

    disable() {
        this._writeLeds(false);
        this._indicator?.quickSettingsItems.forEach(item => item.destroy());
        this._indicator?.destroy();
        this._indicator = null;
        this._toggle = null;
        this.menu = null;
        this._levelItems = null;
        this._icon = null;
        this._leds = null;
    }

    _loadLevel() {
        const v = readIntFile(this._configPath);
        return LEVELS.includes(v) ? v : DEFAULT_LEVEL;
    }

    _saveLevel() {
        try {
            GLib.file_set_contents(this._configPath, `${this._level}\n`);
        } catch (e) {
            logError(e, 'venus-flashlight: cannot save level');
        }
    }

    _isOn() {
        return this._leds.some(led => readIntFile(led.path) > 0);
    }

    _writeSysfs(path, value) {
        // sysfs does not support the temp-file + rename scheme used by
        // GLib.file_set_contents; a plain shell redirect works.
        try {
            const proc = Gio.Subprocess.new(
                ['/bin/sh', '-c', `printf '%s' '${value}' > '${path}'`],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.wait_check(null);
            return true;
        } catch (e) {
            logError(e, `venus-flashlight: write ${path}`);
            return false;
        }
    }

    _writeLeds(on) {
        if (!this._leds || this._leds.length === 0)
            return false;
        let ok = true;
        for (const led of this._leds) {
            const value = on ? Math.round(led.max * this._level / 100) : 0;
            if (!this._writeSysfs(led.path, value))
                ok = false;
        }
        return ok;
    }

    _onCheckedChanged() {
        if (this._syncing || !this._toggle)
            return;
        const on = this._toggle.checked;
        let ok = true;
        if (on) {
            ok = this._writeLeds(true);
        } else {
            this._writeLeds(false);
        }
        if (on && !ok) {
            // Keep the UI honest if the sysfs write failed.
            this._syncing = true;
            this._toggle.checked = false;
            this._syncing = false;
        }
        this._syncSubtitle();
    }

    _selectLevel(level) {
        if (!LEVELS.includes(level))
            return;
        this._level = level;
        this._saveLevel();
        this._updateOrnaments();
        if (this._toggle?.checked)
            this._writeLeds(true);
        this._syncSubtitle();
    }

    _updateOrnaments() {
        if (!this._levelItems)
            return;
        for (const [level, item] of this._levelItems) {
            item.setOrnament(level === this._level
                ? PopupMenu.Ornament.CHECK
                : PopupMenu.Ornament.NONE);
        }
    }

    _syncSubtitle() {
        if (!this._toggle)
            return;
        this._toggle.subtitle = this._toggle.checked ? `${this._level}%` : null;
    }
}