import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

/* Minimal Mutter DisplayConfig rotation helper.
 * Adapted from the D-Bus packing used by screen-rotate
 * (GPL-3.0, kosmospredanie/shyzus); kept small and dependency-free.
 */

class Monitor {
    constructor(variant) {
        const unpacked = variant.unpack();
        this.connector = unpacked[0].unpack()[0].unpack();

        const modes = unpacked[1].unpack();
        let currentModeId = 0;
        for (const modeVariant of modes) {
            const mode = modeVariant.unpack();
            const id = mode[0].unpack();
            const props = mode[6].unpack();
            if ('is-current' in props && props['is-current'].unpack().get_boolean()) {
                currentModeId = id;
                break;
            }
        }
        this.current_mode_id = currentModeId;

        const props = unpacked[2].unpack();
        this.is_underscanning = 'is-underscanning' in props
            ? props['is-underscanning'].unpack().get_boolean() : false;
        this.is_builtin = 'is-builtin' in props
            ? props['is-builtin'].unpack().get_boolean() : false;
    }
}

class LogicalMonitor {
    constructor(variant) {
        const unpacked = variant.unpack();
        this.x = unpacked[0].unpack();
        this.y = unpacked[1].unpack();
        this.scale = unpacked[2].unpack();
        this.transform = unpacked[3].unpack();
        this.primary = unpacked[4].unpack();
        this.monitors = unpacked[5].recursiveUnpack();
        this.properties = unpacked[6].unpack();
        for (const key in this.properties)
            this.properties[key] = this.properties[key].unpack().unpack();
    }
}

class DisplayConfigState {
    constructor(result) {
        const unpacked = result.unpack();
        this.serial = unpacked[0].unpack();
        this.monitors = unpacked[1].unpack().map(v => new Monitor(v));
        this.logical_monitors = unpacked[2].unpack().map(v => new LogicalMonitor(v));
        this.properties = unpacked[3].unpack();
        for (const key in this.properties)
            this.properties[key] = this.properties[key].unpack().unpack();
    }

    get builtin_monitor() {
        return this.monitors.find(m => m.is_builtin) ?? this.monitors[0] ?? null;
    }

    get_monitor(connector) {
        return this.monitors.find(m => m.connector === connector) ?? null;
    }

    get_logical_monitor_for(connector) {
        for (const lm of this.logical_monitors) {
            for (const entry of lm.monitors) {
                if (entry[0] === connector)
                    return lm;
            }
        }
        return null;
    }

    pack_to_apply(method) {
        const logicalMonitors = [];
        for (const lm of this.logical_monitors) {
            const monitors = [];
            for (const entry of lm.monitors) {
                const monitor = this.get_monitor(entry[0]);
                if (!monitor)
                    continue;
                monitors.push([
                    entry[0],
                    monitor.current_mode_id,
                    {'enable_underscanning': new GLib.Variant('b', monitor.is_underscanning)},
                ]);
            }
            logicalMonitors.push([lm.x, lm.y, lm.scale, lm.transform, lm.primary, monitors]);
        }
        const properties = {};
        if ('layout-mode' in this.properties)
            properties['layout-mode'] = new GLib.Variant('u', this.properties['layout-mode']);
        return new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
            [this.serial, method, logicalMonitors, properties]);
    }
}

const DISPLAY_CONFIG_BUS = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_CONFIG_IFACE = 'org.gnome.Mutter.DisplayConfig';

function getCurrentState() {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS, DISPLAY_CONFIG_PATH, DISPLAY_CONFIG_IFACE,
            'GetCurrentState', null, null, Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    resolve(new DisplayConfigState(conn.call_finish(res)));
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export async function rotateBuiltinTo(transform) {
    const state = await getCurrentState();
    const monitor = state.builtin_monitor;
    if (!monitor)
        throw new Error('no built-in monitor');
    const logical = state.get_logical_monitor_for(monitor.connector);
    if (!logical)
        throw new Error(`no logical monitor for ${monitor.connector}`);
    if (logical.transform === transform)
        return false;
    logical.transform = transform;
    const variant = state.pack_to_apply(1); // 1 = temporary
    await new Promise((resolve, reject) => {
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS, DISPLAY_CONFIG_PATH, DISPLAY_CONFIG_IFACE,
            'ApplyMonitorsConfig', variant, null, Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
    return true;
}