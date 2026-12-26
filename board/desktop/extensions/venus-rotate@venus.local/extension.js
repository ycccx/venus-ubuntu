import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';

/* venus-rotate@venus.local
 *
 * Quick Settings rotation control for the Venus phone (GNOME 50 Wayland).
 *
 * The built-in display is the only monitor.  Rotation is applied through
 * Mutter's org.gnome.Mutter.DisplayConfig.ApplyMonitorsConfig, the same path
 * the Display settings panel uses.  While a manual rotation is active the
 * touchscreen orientation-lock is set so the accelerometer cannot override it;
 * the "自动旋转" switch releases the lock again.  No polling: the tile state is
 * refreshed only when the menu/toggle is used.
 *
 * v3 (2026-12-19): nothing in this file may wait for a D-Bus reply.
 *   org.gnome.Mutter.DisplayConfig is owned by gnome-shell itself, i.e. by this
 *   process.  Anything synchronous towards it makes the Shell's main loop wait
 *   for a reply that only that same loop could deliver, and it always ends in
 *   the 25 s D-Bus timeout:
 *     - v1 used call_sync('GetCurrentState') in enable() (twice per start): the
 *       whole Shell froze ~55 s after every boot.
 *     - v2 replaced the calls but still built the proxy with new_sync(), which
 *       fetches all properties (Properties.GetAll) before returning: 25 s
 *       freeze on every enable(), i.e. at boot and again on every screen
 *       unlock, because the Shell disables and re-enables the user extensions
 *       there.  Desktop icons, portals and wake-up all waited for it.
 *   Measured 2026-12-19 with a session bus capture: the Shell's own
 *   Properties.GetAll on /org/gnome/Mutter/DisplayConfig stayed unanswered
 *   exactly as long as the Shell was frozen.
 */

const TOUCHSCREEN_SCHEMA = 'org.gnome.settings-daemon.peripherals.touchscreen';
const ORIENTATION_LOCK_KEY = 'orientation-lock';
const DISPLAYCONFIG_IFACE = 'org.gnome.Mutter.DisplayConfig';

const RotateIndicator = GObject.registerClass({
    GTypeName: 'VenusRotateIndicator',
}, class RotateIndicator extends SystemIndicator {
    _init(items) {
        super._init();
        for (const item of items)
            this.quickSettingsItems.push(item);
    }
});

export default class VenusRotateExtension extends Extension {
    enable() {
        this._enabled = true;
        this._settings = new Gio.Settings({schema_id: TOUCHSCREEN_SCHEMA});

        // Asynchronous construction; resolves to the proxy once its properties
        // have been fetched (the reply is delivered by this very main loop, so
        // returning to it first is not optional).
        this._proxy = null;
        this._ready = new Promise((resolve, reject) => {
            Gio.DBusProxy.new_for_bus(
                Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null,
                'org.gnome.Mutter.DisplayConfig',
                '/org/gnome/Mutter/DisplayConfig',
                DISPLAYCONFIG_IFACE, null,
                (source, res) => {
                    try {
                        resolve(Gio.DBusProxy.new_for_bus_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });

        this._toggle = new QuickMenuToggle({
            title: '旋转',
            gicon: new Gio.ThemedIcon({name: 'rotation-allowed-symbolic'}),
            menuEnabled: true,
            menuButtonAccessibleName: '旋转选项',
            toggleMode: true,
            checked: false,
        });
        this._toggle.connect('notify::checked', () => this._onToggled());

        this.menu = this._toggle.menu;
        this.menu.setHeader(new Gio.ThemedIcon({name: 'rotation-allowed-symbolic'}), '旋转');

        this._items = new Map();
        const options = [
            [0, '竖屏 0°'],
            [1, '横屏 90°'],
            [3, '横屏 270°'],
        ];
        for (const [transform, label] of options) {
            const item = new PopupMenu.PopupMenuItem(label);
            item.connect('activate', () => this._rotate(transform));
            this.menu.addMenuItem(item);
            this._items.set(transform, item);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._autoItem = new PopupMenu.PopupSwitchMenuItem('自动旋转', true);
        this._autoItem.connect('toggled', (_item, state) => this._setAuto(state));
        this.menu.addMenuItem(this._autoItem);

        this._syncing = false;
        const toggle = this._toggle;
        this._ready.then(() => {
            if (this._live(toggle))
                return this._refresh();
        }).catch(e => logError(e, 'venus-rotate: DisplayConfig proxy'));

        this._indicator = new RotateIndicator([this._toggle]);
        // colSpan 2: full Quick Settings width, touch friendly (same as the
        // flashlight tile).
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator, 2);
    }

    disable() {
        this._enabled = false;
        this._indicator?.quickSettingsItems.forEach(item => item.destroy());
        this._indicator?.destroy();
        this._indicator = null;
        this._toggle = null;
        this.menu = null;
        this._items = null;
        this._autoItem = null;
        this._proxy = null;
        this._ready = null;
        this._settings = null;
    }

    // Wraps the async Gio.DBusProxy.call() in a Promise (this GLib has no
    // call_async() convenience method on the proxy).  Waits for the proxy when a
    // toggle is used before its properties have arrived.
    async _call(method, params) {
        const ready = this._ready;
        let proxy = this._proxy;
        if (!proxy && ready) {
            proxy = await ready;
            // enable() may have run again while the reply was in flight.
            if (this._ready === ready)
                this._proxy = proxy;
        }
        if (!proxy)
            throw new Error('DisplayConfig proxy is not ready');
        // GJS: call(method, parameters, flags, timeout_msec, cancellable, callback).
        return new Promise((resolve, reject) => {
            proxy.call(method, params, Gio.DBusCallFlags.NONE, -1, null,
                (source, res) => {
                    try {
                        resolve(source.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    // Resolves to the unpacked GetCurrentState reply: [serial, monitors, logical].
    async _state() {
        return (await this._call('GetCurrentState', null)).deepUnpack();
    }

    // True if an asynchronous continuation may still touch the UI.  The Shell
    // reuses the extension object, so a reply that arrives after disable()/
    // enable() must not act on the widgets of an earlier enable().
    _live(toggle) {
        return this._enabled && this._toggle === toggle;
    }

    _applyState([serial, monitors, logical]) {
        const transform = logical.length > 0 ? logical[0][3] : 0;
        const locked = this._settings.get_boolean(ORIENTATION_LOCK_KEY);

        this._syncing = true;
        this._toggle.checked = transform !== 0;
        this._toggle.subtitle =
            transform === 0 ? '竖屏' : (transform === 1 ? '横屏 90°' : '横屏 270°');
        this._syncing = false;

        for (const [t, item] of this._items) {
            item.setOrnament(t === transform
                ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        }

        this._syncing = true;
        this._autoItem.setToggleState(!locked);
        this._syncing = false;
    }

    async _refresh() {
        const toggle = this._toggle;
        try {
            const state = await this._state();
            if (this._live(toggle))
                this._applyState(state);
        } catch (e) {
            logError(e, 'venus-rotate: GetCurrentState');
        }
    }

    _onToggled() {
        if (this._syncing)
            return;
        this._rotate(this._toggle.checked ? 1 : 0);
    }

    async _rotate(transform) {
        const toggle = this._toggle;
        let state;
        try {
            state = await this._state();
        } catch (e) {
            logError(e, 'venus-rotate: GetCurrentState');
            return;
        }
        if (!this._live(toggle) || state[2].length === 0)
            return;
        const [serial, monitors, logical] = state;

        // The logical-monitor entries carry the mode id "unknown"; use the
        // monitor's current mode from the monitors list instead.
        const currentModes = {};
        for (const [ids, modeList] of monitors) {
            for (const mode of modeList) {
                const props = mode[6];
                if (props && props['is-current'])
                    currentModes[ids[0]] = mode[0];
            }
        }
        const logicalArg = logical.map(([x, y, scale, _tr, primary, mons]) => [
            x, y, scale, transform, primary,
            mons.map(m => [m[0], String(currentModes[m[0]] ?? 'unknown'), {}]),
        ]);
        // (serial, method 1 = temporary: applies now and is not written to
        // monitors.xml, logical monitors, properties).
        try {
            await this._call('ApplyMonitorsConfig',
                new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [serial, 1, logicalArg, {}]));
        } catch (e) {
            logError(e, 'venus-rotate: ApplyMonitorsConfig');
        }
        if (!this._live(toggle))
            return;

        // Hold the manual orientation so the accelerometer does not undo it.
        this._settings.set_boolean(ORIENTATION_LOCK_KEY, true);
        await this._refresh();
    }

    _setAuto(enable) {
        if (this._syncing)
            return;
        this._settings.set_boolean(ORIENTATION_LOCK_KEY, !enable);
        this._refresh().catch(e => logError(e, 'venus-rotate: refresh'));
    }
}
