import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/* Venus brightness fix v4.
 *
 * v4 (monitor reconfigurations - 2026-12-19):
 *  5. The Shell rebuilds its brightness scales whenever the monitor layout changes
 *     (an RDP session adding/removing its virtual monitor, a rotation, ...).  The old
 *     scale objects keep a disposed Meta.LogicalMonitor, and v3 left its 20 Hz
 *     auto-brightness timer running on them: "Object Meta.LogicalMonitor ... has been
 *     already disposed" in the Shell log, right when a remote session started.
 *     Every entry point now refuses to work on a scale the Shell no longer lists,
 *     the timer stops itself in that case, and replaced scales are retired as soon
 *     as the layout changes.
 * Problems addressed:
 *  1. v2 called Shell's original setBacklight() without checking whether a
 *     backlight exists.  While the display is off / inactive, _getBacklights()
 *     returns an empty array and Shell's original code dereferences
 *     backlights[0], crashing the Shell callback.  Every access now checks
 *     first, and the animation timer stops itself when backlights disappear.
 *  2. Emitted backlight properties are asynchronous.  We remember recently
 *     written raw values so stale udev/logind echoes cannot make the Shell
 *     slider jump backwards.
 *  3. The physical backlight (0..2047 raw) is linear in light output, not in
 *     human perception.  Dragging a linear slider therefore changes the
 *     bottom end dramatically and compresses the upper half.  v3 maps slider
 *     position through a gamma 2.2 curve (with a small non-zero floor) so
 *     equal slider steps look roughly equally bright and the whole range is
 *     useful.
 *  4. Auto brightness updates arrive at 10 Hz and can jitter around one
 *     ambient reading.  v3 uses a ~0.8 s low-pass with a physical slew limit
 *     and a small deadband, so ambient noise becomes a slow, smooth fade
 *     instead of visible flicker.  Auto brightness keeps the previous v2
 *     brightness level around mid-slider (and stays slightly brighter).
 */

const RECENT_US = 2 * 1000 * 1000;

const MIN_PHYS = 0.025;       // ~2.5% raw = about 51/2047, never black
const GAMMA = 2.2;            // perceptual slider curve
const AUTO_GAMMA = 0.82;      // keep v2's slightly brighter auto curve
const AUTO_BOOST = 0.04;

const AUTO_TICK_MS = 50;          // 20 Hz interpolation
const AUTO_TAU_MS = 800;          // ~0.8 s exponential smoothing
const AUTO_MAX_SLEW_PER_SEC = 0.45;
const AUTO_DEADBAND = 0.006;      // ~12 raw counts

const patchedScales = new Set();

// A scale belongs to one logical monitor.  After a monitor reconfiguration the Shell
// builds new scales and the old monitor object is disposed, so a scale that is not in
// the Shell's list any more must not be touched at all.
function scaleIsCurrent(scale) {
    try {
        const manager = Main.brightnessManager;
        return !!manager && manager.scales.includes(scale);
    } catch (e) {
        return false;
    }
}

function abandonScale(scale) {
    stopAnimation(scale);
    scale._venusOut = null;
    scale._venusTarget = null;
}

function clamp01(v) {
    if (!Number.isFinite(v))
        return 0;
    return Math.max(0, Math.min(1, v));
}

function mapLogicalToPhysical(v) {
    return MIN_PHYS + (1 - MIN_PHYS) * Math.pow(clamp01(v), GAMMA);
}

function mapPhysicalToLogical(p) {
    p = clamp01(p);
    if (p <= MIN_PHYS)
        return 0;
    return Math.pow((p - MIN_PHYS) / (1 - MIN_PHYS), 1 / GAMMA);
}

const SLIDER_MID_PHYS = mapLogicalToPhysical(0.5);

function pushRecentWriteValue(scale, value) {
    if (!Number.isFinite(value))
        return;
    const now = GLib.get_monotonic_time();
    scale._venusRecentWrites.push({value, time: now});
    scale._venusRecentWrites =
        scale._venusRecentWrites.filter(w => now - w.time < RECENT_US);
}

function stopAnimation(scale) {
    if (scale._venusAnimId) {
        GLib.Source.remove(scale._venusAnimId);
        scale._venusAnimId = 0;
    }
    scale._venusLastTick = 0;
}

function relativeBacklight(scale) {
    const [backlight] = scale._getBacklights();
    if (!backlight)
        return null;
    const range = backlight.brightnessMax - backlight.brightnessMin;
    if (range <= 0)
        return null;
    return clamp01((backlight.brightness - backlight.brightnessMin) / range);
}

function computeAutoPhysical(scale, autoTarget) {
    const v = clamp01(scale.value);
    const vPhys = mapLogicalToPhysical(v);
    const baseAuto = clamp01(Math.pow(clamp01(autoTarget), AUTO_GAMMA) + AUTO_BOOST);
    const factor = 4 * v * (1 - v); // 1 at mid-slider, 0 at both ends
    return clamp01(vPhys + (baseAuto - SLIDER_MID_PHYS) * factor);
}

function patchScale(scale) {
    if (scale._venusPatched)
        return;
    scale._venusPatched = true;
    patchedScales.add(scale);
    scale._venusRecentWrites = [];
    scale._venusAnimId = 0;
    scale._venusLastTick = 0;
    scale._venusOut = null;
    scale._venusTarget = null;
    scale._venusLastScaleValue = scale.value;

    const origSetBacklight = scale.setBacklight.bind(scale);
    const origSyncWithBacklight = scale.syncWithBacklight.bind(scale);
    scale._venusOrigSetBacklight = origSetBacklight;
    scale._venusOrigSyncWithBacklight = origSyncWithBacklight;

    // Align the initially linear slider value with the perceptual domain
    // without changing the currently visible physical brightness.
    const rel0 = relativeBacklight(scale);
    if (rel0 !== null) {
        scale._venusOut = rel0;
        const logical0 = mapPhysicalToLogical(rel0);
        if (Math.abs(logical0 - scale.value) > 1e-4) {
            scale.value = logical0;
            scale._venusLastScaleValue = logical0;
        }
        const [backlight] = scale._getBacklights();
        if (backlight)
            scale._currentBacklightBrightness = backlight.brightness;
    }

    const writeNow = value => {
        value = clamp01(value);
        const backlights = scale._getBacklights();
        if (!backlights.length) {
            stopAnimation(scale);
            scale._venusOut = null;
            return false;
        }
        const backlight = backlights[0];
        origSetBacklight(value);
        scale._venusOut = value;
        const [after] = scale._getBacklights();
        if (after) {
            scale._currentBacklightBrightness = after.brightness;
            pushRecentWriteValue(scale, after.brightness);
        }
        // Also record the predicted raw counts in case the property has not
        // been updated synchronously before the udev echo arrives.
        const targetRaw = Math.trunc(backlight.brightnessMin +
            (backlight.brightnessMax - backlight.brightnessMin) * value);
        pushRecentWriteValue(scale, targetRaw);
        pushRecentWriteValue(scale, targetRaw + 1);
        return true;
    };

    scale.setBacklight = function (brightness) {
        if (!scaleIsCurrent(this)) {
            abandonScale(this);
            return;
        }
        const backlights = this._getBacklights();
        if (!backlights.length) {
            stopAnimation(this);
            this._venusOut = null;
            return;
        }

        const manager = Main.brightnessManager;
        const scaleChanged =
            Math.abs(this.value - this._venusLastScaleValue) > 1e-6;
        this._venusLastScaleValue = this.value;

        let desired;
        let autoActive = false;

        if (manager && manager.autoBrightnessTarget >= 0 && !manager.dimming) {
            autoActive = true;
            desired = computeAutoPhysical(this, manager.autoBrightnessTarget);
        } else if (manager && manager.dimming) {
            // dimming target is a physical relative value; map it through
            // the same perceptual floor so the screen still dims clearly.
            desired = mapLogicalToPhysical(clamp01(brightness));
        } else {
            desired = mapLogicalToPhysical(clamp01(brightness));
        }

        // User slider changes, dimming, manual mode, and the very first write
        // are applied immediately.  Only automatic target updates are eased.
        if (!autoActive || scaleChanged || this._venusOut === null) {
            stopAnimation(this);
            if (this._venusOut === null) {
                const rel = relativeBacklight(this);
                if (rel !== null)
                    this._venusOut = rel;
            }
            this._venusTarget = desired;
            writeNow(desired);
            return;
        }

        this._venusTarget = desired;
        if (this._venusOut === null)
            this._venusOut = desired;

        if (!this._venusAnimId) {
            this._venusLastTick = GLib.get_monotonic_time();
            this._venusAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                AUTO_TICK_MS, () => {
                    if (!scaleIsCurrent(this)) {
                        this._venusAnimId = 0;
                        this._venusLastTick = 0;
                        this._venusOut = null;
                        this._venusTarget = null;
                        return GLib.SOURCE_REMOVE;
                    }
                    if (!this._getBacklights().length) {
                        this._venusAnimId = 0;
                        this._venusLastTick = 0;
                        this._venusOut = null;
                        return GLib.SOURCE_REMOVE;
                    }
                    const current = this._venusOut;
                    const target = this._venusTarget;
                    if (current === null || target === null) {
                        this._venusAnimId = 0;
                        this._venusLastTick = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    const now = GLib.get_monotonic_time();
                    const dtMs = this._venusLastTick ?
                        Math.max(1, Math.min(200, (now - this._venusLastTick) / 1000)) :
                        AUTO_TICK_MS;
                    this._venusLastTick = now;

                    const diff = target - current;
                    if (Math.abs(diff) <= AUTO_DEADBAND) {
                        this._venusAnimId = 0;
                        this._venusLastTick = 0;
                        return GLib.SOURCE_REMOVE;
                    }

                    const alpha = 1 - Math.exp(-dtMs / AUTO_TAU_MS);
                    let step = diff * alpha;
                    const maxStep = AUTO_MAX_SLEW_PER_SEC * dtMs / 1000;
                    if (Math.abs(step) > maxStep)
                        step = Math.sign(diff) * maxStep;
                    if (Math.abs(step) < 1e-4)
                        return GLib.SOURCE_CONTINUE;

                    if (!writeNow(clamp01(current + step))) {
                        this._venusAnimId = 0;
                        this._venusLastTick = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    return GLib.SOURCE_CONTINUE;
                });
        }
    };

    scale.syncWithBacklight = function () {
        if (!scaleIsCurrent(this)) {
            abandonScale(this);
            return false;
        }
        const [backlight] = this._getBacklights();
        if (!backlight)
            return false;
        if (backlight.brightness === this._currentBacklightBrightness)
            return false;

        const now = GLib.get_monotonic_time();
        const isEcho = this._venusRecentWrites.some(
            w => w.value === backlight.brightness && now - w.time < RECENT_US);
        if (isEcho)
            return false;

        const range = backlight.brightnessMax - backlight.brightnessMin;
        if (range <= 0)
            return false;

        stopAnimation(this);
        this._currentBacklightBrightness = backlight.brightness;
        const rel = clamp01((backlight.brightness - backlight.brightnessMin) / range);
        this._venusOut = rel;
        const logical = mapPhysicalToLogical(rel);
        this._venusLastScaleValue = logical;
        this.value = logical;
        this._venusTarget = rel;
        return true;
    };
}

function unpatchScale(scale) {
    if (!scale._venusPatched)
        return;
    patchedScales.delete(scale);
    stopAnimation(scale);
    if (scale._venusOrigSetBacklight)
        scale.setBacklight = scale._venusOrigSetBacklight;
    if (scale._venusOrigSyncWithBacklight)
        scale.syncWithBacklight = scale._venusOrigSyncWithBacklight;
    delete scale._venusPatched;
    delete scale._venusOrigSetBacklight;
    delete scale._venusOrigSyncWithBacklight;
    delete scale._venusRecentWrites;
    delete scale._venusAnimId;
    delete scale._venusLastTick;
    delete scale._venusOut;
    delete scale._venusTarget;
    delete scale._venusLastScaleValue;
}

function patchAll() {
    const manager = Main.brightnessManager;
    if (!manager)
        return false;
    for (const scale of manager.scales)
        patchScale(scale);
    retireReplacedScales();
    if (manager._venusHookId === undefined) {
        manager._venusHookId = manager.connect('changed', () => {
            for (const scale of manager.scales)
                patchScale(scale);
            retireReplacedScales();
        });
    }
    return true;
}

// Stop the timers of scales that the Shell has dropped since the last layout change.
function retireReplacedScales() {
    for (const scale of [...patchedScales]) {
        if (!scaleIsCurrent(scale))
            unpatchScale(scale);
    }
}

export default class VenusBrightnessFixExtension {
    enable() {
        patchAll();
        // Main.brightnessManager is created during Shell startup; retry once
        // in case the extension is enabled before it exists.
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            this._timeoutId = 0;
            patchAll();
            return GLib.SOURCE_REMOVE;
        });
        // After a layout change the Shell rebuilds its scales first (its handler was
        // connected at startup, so it runs first); retire ours on the next idle.
        const monitorManager = global.backend.get_monitor_manager();
        monitorManager.connectObject('monitors-changed',
            () => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                retireReplacedScales();
                return GLib.SOURCE_REMOVE;
            }), this);
        console.log('[venus-brightness-fix] enabled v4 (gamma slider + stable auto + safe empty backlight + layout-change safe)');
    }

    disable() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        global.backend.get_monitor_manager().disconnectObject(this);
        const manager = Main.brightnessManager;
        if (manager) {
            if (manager._venusHookId !== undefined) {
                manager.disconnect(manager._venusHookId);
                manager._venusHookId = undefined;
            }
        }
        for (const scale of [...patchedScales])
            unpatchScale(scale);
    }
}