import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {rotateBuiltinTo} from './rotator.js';

/* venus-auto-rotate@venus.local
 *
 * GNOME/mutter only enables its built-in panel autorotation while
 * ClutterSeat:touch-mode is true, which is false as soon as a Bluetooth or
 * USB keyboard/mouse is attached.  On the Xiaomi 11 (which has no built-in
 * keyboard) that makes rotation stop working whenever an external keyboard
 * is connected.
 *
 * v4: v2 re-applied the target only every 2 s and did not watch the seat's
 * touch-mode, so when a Bluetooth device attached mutter reset the temporary
 * transform and the screen sat in the wrong orientation for up to 2 s (or
 * stayed there if an orientation update was missed).  v4 connects to
 * ClutterSeat::notify::touch-mode, re-applies the target immediately (plus a
 * short follow-up after 450 ms) and verifies the transform on every 500 ms
 * poll, logging the live touch-mode alongside applied transforms.
 */

const ORIENTATION_LOCK_SCHEMA = 'org.gnome.settings-daemon.peripherals.touchscreen';
const SENSOR_BUS = 'net.hadess.SensorProxy';
const SENSOR_PATH = '/net/hadess/SensorProxy';
const SENSOR_IFACE = 'net.hadess.SensorProxy';
const ORIENTATIONS = {
    'normal': 0,
    'left-up': 1,
    'bottom-up': 2,
    'right-up': 3,
};
const LOG_PATH = '/tmp/venus-auto-rotate.log';
const POLL_MS = 500;

export default class VenusAutoRotateExtension extends Extension {
    enable() {
        this._logs = [];
        this._proxy = null;
        this._propsId = 0;
        this._watchId = 0;
        this._lockId = 0;
        this._timerId = 0;
        this._pollId = 0;
        this._pollCount = 0;
        this._seat = null;
        this._seatId = 0;
        this._retouchId = 0;
        this._lastTouchMode = null;
        this._lastSeen = null;
        this._busy = false;
        this._target = null;
        this._applied = null;
        this._retryCount = 0;

        this._settings = new Gio.Settings({schema_id: ORIENTATION_LOCK_SCHEMA});
        this._lockId = this._settings.connect('changed::orientation-lock',
            () => this._onLockChanged());

        this._watchId = Gio.bus_watch_name(
            Gio.BusType.SYSTEM,
            SENSOR_BUS,
            Gio.BusNameWatcherFlags.NONE,
            () => this._onSensorAppeared(),
            () => this._onSensorVanished());

        try {
            this._seat = global.stage.context.get_backend().get_default_seat();
            this._lastTouchMode = String(this._seat.get_touch_mode());
            this._seatId = this._seat.connect('notify::touch-mode',
                () => this._onTouchModeChanged());
        } catch (e) {
            this._seat = null;
            this._seatId = 0;
            this._log(`touch-mode watch unavailable: ${e.message}`);
        }

        this._log(`enabled v4; orientation-lock=${this._locked()} touch-mode=${this._touchMode()}`);

        // Poll orientation every 500 ms and verify the transform each time too:
        // if mutter resets it behind our back (device attach / touch-mode
        // change), it is restored on the next tick instead of up to 2 s later.
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            this._pollCount++;
            this._pollOrientation();
            if (this._target !== null && !this._busy)
                this._applyLatest(true);
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = 0;
        }
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        if (this._retouchId) {
            GLib.Source.remove(this._retouchId);
            this._retouchId = 0;
        }
        if (this._seatId && this._seat) {
            try {
                this._seat.disconnect(this._seatId);
            } catch (e) {
                // ignore
            }
            this._seatId = 0;
        }
        this._seat = null;
        if (this._lockId) {
            this._settings.disconnect(this._lockId);
            this._lockId = 0;
        }
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        this._destroyProxy();
        this._settings = null;
        this._logs = [];
    }

    _log(msg) {
        try {
            const now = new Date();
            const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`;
            if (!this._logs)
                this._logs = [];
            this._logs.push(`${t} ${msg}`);
            if (this._logs.length > 160)
                this._logs.splice(0, this._logs.length - 160);
            GLib.file_set_contents(LOG_PATH, this._logs.join('\n') + '\n');
        } catch (e) {
            // ignore logging failures
        }
    }

    _touchMode() {
        try {
            return String(global.stage.context.get_backend().get_default_seat().get_touch_mode());
        } catch (e) {
            return 'unknown';
        }
    }

    _onTouchModeChanged() {
        const tm = this._touchMode();
        if (tm === this._lastTouchMode)
            return;
        this._lastTouchMode = tm;
        this._log(`touch-mode changed=${tm}`);
        if (this._locked() || this._target === null)
            return;
        // Attaching/detaching a Bluetooth keyboard or mouse flips touch-mode;
        // mutter reacts by resetting the temporary panel transform.  Re-assert
        // our orientation immediately and once more after mutter settles.
        this._applyLatest(true);
        if (this._retouchId) {
            GLib.Source.remove(this._retouchId);
            this._retouchId = 0;
        }
        this._retouchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
            this._retouchId = 0;
            if (this._target !== null && !this._busy)
                this._applyLatest(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _locked() {
        try {
            return this._settings?.get_boolean('orientation-lock') ?? false;
        } catch (e) {
            return false;
        }
    }

    _onSensorAppeared() {
        if (this._proxy)
            return;
        try {
            this._proxy = Gio.DBusProxy.new_for_bus_sync(
                Gio.BusType.SYSTEM,
                Gio.DBusProxyFlags.NONE,
                null,
                SENSOR_BUS, SENSOR_PATH, SENSOR_IFACE,
                null);
            this._propsId = this._proxy.connect('g-properties-changed',
                (_proxy, changed, _invalidated) => {
                    const props = changed.recursiveUnpack();
                    if ('AccelerometerOrientation' in props)
                        this._onOrientation(props.AccelerometerOrientation);
                });
            this._claim();
            this._log('sensor proxy ready');
            const current = this._proxy.get_cached_property('AccelerometerOrientation');
            if (current)
                this._onOrientation(current.recursiveUnpack());
        } catch (e) {
            this._log(`sensor proxy error: ${e.message}`);
            this._proxy = null;
        }
    }

    _onSensorVanished() {
        this._destroyProxy();
        this._log('sensor proxy vanished');
    }

    _destroyProxy() {
        if (this._proxy && this._propsId) {
            try {
                this._proxy.disconnect(this._propsId);
            } catch (e) {
                // ignore
            }
        }
        this._propsId = 0;
        this._proxy = null;
    }

    _claim() {
        if (!this._proxy)
            return;
        try {
            if (this._locked()) {
                this._proxy.call('ReleaseAccelerometer', null, Gio.DBusCallFlags.NONE, 300, null, null);
            } else {
                this._proxy.call('ClaimAccelerometer', null, Gio.DBusCallFlags.NONE, 500, null,
                    (proxy, res) => {
                        try {
                            proxy.call_finish(res);
                            this._log('claimed accelerometer');
                        } catch (e) {
                            this._log(`claim failed: ${e.message}`);
                        }
                    });
            }
        } catch (e) {
            this._log(`claim error: ${e.message}`);
        }
    }

    _pollOrientation() {
        if (!this._proxy || !this._proxy.get_name_owner())
            return;
        Gio.DBus.system.call(SENSOR_BUS, SENSOR_PATH,
            'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [SENSOR_IFACE, 'AccelerometerOrientation']),
            null, Gio.DBusCallFlags.NONE, 400, null, (conn, res) => {
                try {
                    const reply = conn.call_finish(res);
                    const value = reply.recursiveUnpack()[0];
                    if (typeof value !== 'string')
                        return;
                    if (value !== this._lastSeen) {
                        this._log(`poll orientation=${value}`);
                        this._lastSeen = value;
                        this._onOrientation(value);
                    }
                } catch (e) {
                    // transient bus error; next poll retries
                }
            });
    }

    _onLockChanged() {
        const locked = this._locked();
        this._log(`orientation-lock=${locked}`);
        if (locked) {
            if (this._timerId) {
                GLib.Source.remove(this._timerId);
                this._timerId = 0;
            }
            if (this._proxy)
                this._proxy.call('ReleaseAccelerometer', null, Gio.DBusCallFlags.NONE, 300, null, null);
        } else {
            this._claim();
            this._pollOrientation();
            const current = this._proxy?.get_cached_property('AccelerometerOrientation');
            if (current)
                this._onOrientation(current.recursiveUnpack());
        }
    }

    _onOrientation(name) {
        const transform = ORIENTATIONS[name];
        if (this._lastSeen === null)
            this._lastSeen = name;
        if (transform === undefined) {
            this._log(`orientation=${name} (ignored)`);
            return;
        }
        if (this._locked())
            return;
        if (transform === this._target && transform === this._applied)
            return;
        this._target = transform;
        this._retryCount = 0;
        this._schedule(180);
        this._log(`orientation=${name} touch-mode=${this._touchMode()} -> transform ${transform} scheduled`);
    }

    _schedule(delay) {
        if (this._timerId)
            GLib.Source.remove(this._timerId);
        this._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timerId = 0;
            this._applyLatest();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _applyLatest(force = false) {
        if (this._busy || this._target === null)
            return;
        const target = this._target;
        if (!force && target === this._applied)
            return;
        this._busy = true;
        const previous = this._applied;
        try {
            const changed = await rotateBuiltinTo(target);
            this._applied = target;
            this._retryCount = 0;
            if (changed || previous !== target)
                this._log(`applied transform ${target}${changed ? '' : ' (already set)'} touch-mode=${this._touchMode()}`);
        } catch (e) {
            this._log(`apply transform ${target} failed: ${e.message}`);
            if (this._retryCount < 3) {
                this._retryCount++;
                this._schedule(220);
            }
        } finally {
            this._busy = false;
        }
        if (this._target !== null && this._target !== this._applied && !this._timerId)
            this._schedule(60);
    }
}