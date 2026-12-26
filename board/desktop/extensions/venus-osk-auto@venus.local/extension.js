import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

/* venus-osk-auto — generic on-screen-keyboard behaviour for the Venus phone.
 *
 * v8 (scroll-safe):
 *   1. A press only counts as a "tap" when the finger does not travel more
 *      than DRAG_THRESHOLD px.  Only a real tap clears the manual-hide
 *      suppression, so scrolling a list with the cursor still in a text field
 *      no longer re-opens the keyboard.
 *   2. While a scroll/drag gesture is in progress (and for DRAG_SETTLE_MS
 *      after it ends) any auto-open request is suppressed — ours as well as
 *      the ones requested by the kit/Shell (KeyboardManager.open /
 *      Keyboard.open).
 *   3. GNOME Shell's "swipe up from the bottom edge to show the keyboard"
 *      edge gesture is disabled: when the keyboard is hidden, an ordinary
 *      scroll started near the bottom of the screen was being interpreted as
 *      that gesture and popped the OSK up.  It is restored on disable().
 * v11 (hardware keyboard detection fix):
 *   /proc/bus/input/devices prints the KEY bitmap with the highest word
 *   first; KEY_A (bit 30) lives in the LOWEST word, i.e. the LAST token of
 *   the "B: KEY=" line.  v10 tested the first token, so a real keyboard was
 *   never recognised and the OSK kept opening.  v11 checks the last token
 *   and logs hardware-keyboard presence changes; it also closes a visible
 *   OSK unconditionally while a hardware keyboard is present.
 * v12 (remote desktop):
 *   Keyboard input from an RDP session never shows up in /proc/bus/input/devices:
 *   GNOME Remote Desktop injects it inside the compositor (libei), so v11 saw a
 *   "keyboard-less phone" and opened the OSK on every text focus on the remote
 *   side.  A session is recognised in-process by its virtual monitor (connector
 *   Meta-N, via Meta.MonitorManager - no D-Bus, no cached objects); while one is
 *   connected the OSK is treated as "hardware keyboard present".
 * v9 (no surprise capitals):
 * v10 (hardware keyboard + native touch-mode):
 *   6. With native tablet touch-mode kept on (see the patched mutter), GNOME
 *      will try to auto-open its OSK on every text focus even when a
 *      Bluetooth/USB keyboard is connected.  Suppress KeyboardManager.open /
 *      Keyboard.open while a real hardware keyboard is attached (generic for
 *      every app and device).  When only a mouse is attached the OSK still
 *      opens normally.
 *   5. Apps that set AUTO_CAPITALIZATION / TITLECASE but do not implement
 *      surrounding text (common in Electron/Wayland web apps) make GNOME's
 *      KeyboardController switch the OSK to its shift layer after every key,
 *      so the next tap commits an uppercase letter / Chinese candidate+letter.
 *      v9 masks those auto-cap hints for the OSK (generic for every app and
 *      every IBus engine); the user can still tap Shift manually.
 *   4. Older v7 behaviour is kept: hidden-bounds tap fix, stuck
 *      _keyboardRequested recovery, backspace patch, hardware-keyboard
 *      suppression.
 */
const POLL_MS = 250;
const CLOSE_DELAY_MS = 350;
const HW_KEYBOARD_CACHE_US = 800 * 1000;
const LOG_PATH = '/tmp/venus-osk-auto.log';

// A touch that moves more than this many pixels is a scroll, not a tap.
const DRAG_THRESHOLD = 14;
// Ignore open requests for this long after a scroll gesture ends.
const DRAG_SETTLE_MS = 450;
// A press longer than this is not treated as a tap either (long press).
const TAP_MAX_MS = 700;

export default class VenusOskAutoExtension extends Extension {
    enable() {
        this._pollId = 0;
        this._closeId = 0;
        this._visibilityId = 0;
        this._capturedId = 0;
        this._prevFocus = null;
        this._openedFocus = null;
        this._suppressedFocus = null;
        this._hwCache = false;
        this._hwCacheTime = 0;
        this._hwLoggedName = undefined;
        this._hwClosing = false;
        this._deleteCtx = null;
        this._origToggleDelete = null;
        this._hintsCtx = null;
        this._origUpdateLevel = null;
        this._hiddenOpenedSince = 0;
        this._requestedHiddenSince = 0;
        this._lastSkipLog = 0;
        this._logs = [];

        // gesture tracking
        this._pressTime = 0;
        this._pressX = 0;
        this._pressY = 0;
        this._pressed = false;
        this._dragActive = false;
        this._lastDragEnd = 0;
        this._lastDragLog = 0;

        try {
            this._a11y = new Gio.Settings({schema_id: 'org.gnome.desktop.a11y.applications'});
            if (!this._a11y.get_boolean('screen-keyboard-enabled'))
                this._a11y.set_boolean('screen-keyboard-enabled', true);
        } catch (e) {
            this._a11y = null;
            console.error('[venus-osk-auto] a11y settings:', e.message);
        }

        const kb = Main.keyboard;
        if (kb) {
            this._visibilityId = kb.connect('visibility-changed',
                () => this._onVisibilityChanged());
        }
        this._patchDelete();
        this._patchAutoCapitalization();
        this._installOpenGuards();
        this._disableEdgeGesture();
        this._capturedId = global.stage.connect('captured-event',
            (_actor, event) => this._onCapturedEvent(event));
        console.log('[venus-osk-auto] enabled v12 (hardware-kbd KEY bitmap fix, no OSK during remote desktop sessions)');
        this._log('enabled v12');

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            try {
                this._poll();
            } catch (e) {
                console.error('[venus-osk-auto] poll:', e.message);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = 0;
        }
        if (this._closeId) {
            GLib.Source.remove(this._closeId);
            this._closeId = 0;
        }
        if (this._visibilityId && Main.keyboard) {
            Main.keyboard.disconnect(this._visibilityId);
            this._visibilityId = 0;
        }
        if (this._capturedId) {
            global.stage.disconnect(this._capturedId);
            this._capturedId = 0;
        }
        this._restoreOpenGuards();
        this._restoreEdgeGesture();
        this._openedFocus = null;
        this._prevFocus = null;
        this._suppressedFocus = null;
        this._hiddenOpenedSince = 0;
        this._requestedHiddenSince = 0;
        this._pressed = false;
        this._dragActive = false;
        this._logs = [];
        if (this._deleteCtx && this._origToggleDelete) {
            try {
                this._deleteCtx.toggleDelete = this._origToggleDelete;
                console.log('[venus-osk-auto] restored original OSK toggleDelete');
            } catch (e) {
                console.error('[venus-osk-auto] restore toggleDelete:', e.message);
            }
        }
        this._deleteCtx = null;
        this._origToggleDelete = null;
        if (this._hintsCtx && this._origUpdateLevel) {
            try {
                this._hintsCtx._updateLevelFromHints = this._origUpdateLevel;
                delete this._hintsCtx._venusNoAutoCaps;
                console.log('[venus-osk-auto] restored original OSK _updateLevelFromHints');
            } catch (e) {
                console.error('[venus-osk-auto] restore _updateLevelFromHints:', e.message);
            }
        }
        this._hintsCtx = null;
        this._origUpdateLevel = null;
        this._hwCache = false;
        this._hwCacheTime = 0;
        this._hwLoggedName = undefined;
        this._hwClosing = false;
        this._a11y = null;
    }

    _log(msg) {
        try {
            const now = new Date();
            const t = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}.${String(now.getMilliseconds()).padStart(3, '0')}`;
            if (!this._logs)
                this._logs = [];
            this._logs.push(`${t} ${msg}`);
            if (this._logs.length > 200)
                this._logs.splice(0, this._logs.length - 200);
            GLib.file_set_contents(LOG_PATH, this._logs.join('\n') + '\n');
        } catch (e) {
            // ignore logging failures
        }
        console.log(`[venus-osk-auto] ${msg}`);
    }

    _keyboardActor(kb) {
        try {
            return kb?.keyboardActor ?? kb?._keyboard ?? null;
        } catch (e) {
            return null;
        }
    }

    // ---------------------------------------------------------------- gestures

    _gestureBlocksOpen() {
        return this._dragActive || (Date.now() - this._lastDragEnd) < DRAG_SETTLE_MS;
    }

    _onCapturedEvent(event) {
        const type = event.type();

        if (type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN) {
            this._pressed = true;
            this._dragActive = false;
            this._pressTime = Date.now();
            try {
                const [x, y] = event.get_coords();
                this._pressX = x;
                this._pressY = y;
            } catch (e) {
                this._pressX = 0;
                this._pressY = 0;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.MOTION ||
            type === Clutter.EventType.TOUCH_UPDATE) {
            if (!this._pressed)
                return Clutter.EVENT_PROPAGATE;
            try {
                const [x, y] = event.get_coords();
                const dx = x - this._pressX;
                const dy = y - this._pressY;
                if (!this._dragActive && (dx * dx + dy * dy) > DRAG_THRESHOLD * DRAG_THRESHOLD) {
                    this._dragActive = true;
                    const now = Date.now();
                    if (now - this._lastDragLog > 800) {
                        this._lastDragLog = now;
                        this._log('drag started; auto-open suppressed while scrolling');
                    }
                }
            } catch (e) {
                // ignore
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE ||
            type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.TOUCH_CANCEL) {
            const wasPressed = this._pressed;
            const wasDrag = this._dragActive;
            const held = Date.now() - this._pressTime;
            this._pressed = false;
            this._dragActive = false;
            if (!wasPressed)
                return Clutter.EVENT_PROPAGATE;

            if (wasDrag) {
                this._lastDragEnd = Date.now();
                return Clutter.EVENT_PROPAGATE;
            }
            if (held > TAP_MAX_MS)
                return Clutter.EVENT_PROPAGATE;

            // A genuine tap: the user is deliberately interacting with what is
            // under the finger, so clear the "user hid the keyboard" gates.
            this._onTap();
            return Clutter.EVENT_PROPAGATE;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _onTap() {
        const kb = Main.keyboard;
        const visible = !!kb?.visible;
        try {
            if (visible) {
                const kbd = this._keyboardActor(kb);
                if (kbd) {
                    const x = this._pressX;
                    const y = this._pressY;
                    const [kx, ky] = kbd.get_transformed_position();
                    const [kw, kh] = kbd.get_transformed_size();
                    if (x >= kx && x <= kx + kw && y >= ky && y <= ky + kh)
                        return;
                }
            }
            const had = this._suppressedFocus !== null || this._openedFocus !== null;
            this._suppressedFocus = null;
            if (!visible) {
                this._openedFocus = null;
                this._hiddenOpenedSince = 0;
                this._requestedHiddenSince = 0;
            }
            if (had)
                this._log(`tap outside keyboard visible=${visible}; cleared focus gates`);
        } catch (e) {
            this._suppressedFocus = null;
            if (!visible)
                this._openedFocus = null;
        }
    }

    // ------------------------------------------------ open() guards (generic)

    _installOpenGuards() {
        const km = Main.keyboard;
        const kbd = this._keyboardActor(km);
        if (km && !km._venusOskGuard) {
            km._venusOskGuard = true;
            km._venusOrigOpen = km.open.bind(km);
            km.open = (monitor) => {
                if (this._gestureBlocksOpen()) {
                    this._log('suppressed KeyboardManager.open during scroll');
                    return;
                }
                if (this._hasHardwareKeyboard()) {
                    const now = Date.now();
                    if (now - this._lastSkipLog > 1500) {
                        this._lastSkipLog = now;
                        this._log('suppressed auto-open: hardware keyboard attached');
                    }
                    return;
                }
                return km._venusOrigOpen(monitor);
            };
        }
        if (kbd && !kbd._venusOskGuard) {
            kbd._venusOskGuard = true;
            kbd._venusOrigOpen = kbd.open.bind(kbd);
            kbd.open = (immediate = false) => {
                if (this._gestureBlocksOpen()) {
                    this._log('suppressed Keyboard.open during scroll');
                    return;
                }
                if (this._hasHardwareKeyboard()) {
                    const now = Date.now();
                    if (now - this._lastSkipLog > 1500) {
                        this._lastSkipLog = now;
                        this._log('suppressed auto-open: hardware keyboard attached');
                    }
                    return;
                }
                return kbd._venusOrigOpen(immediate);
            };
        }
    }

    _restoreOpenGuards() {
        const km = Main.keyboard;
        const kbd = this._keyboardActor(km);
        for (const obj of [km, kbd]) {
            if (obj && obj._venusOskGuard) {
                if (obj._venusOrigOpen)
                    obj.open = obj._venusOrigOpen;
                delete obj._venusOskGuard;
                delete obj._venusOrigOpen;
            }
        }
    }

    // GNOME Shell shows the OSK when the user drags up from the bottom screen
    // edge; on a phone that competes with ordinary scrolling near the bottom.
    _disableEdgeGesture() {
        try {
            const km = Main.keyboard;
            const gesture = km?._bottomDragGesture;
            if (!gesture)
                return;
            this._edgeGesture = gesture;
            this._edgeGestureWasEnabled = gesture.enabled;
            gesture.enabled = false;
            try {
                global.stage.remove_action(gesture);
                this._edgeGestureRemoved = true;
            } catch (e) {
                this._edgeGestureRemoved = false;
            }
            this._log(`disabled bottom-edge OSK gesture (removed=${this._edgeGestureRemoved})`);
        } catch (e) {
            console.error('[venus-osk-auto] edge gesture:', e.message);
        }
    }

    _restoreEdgeGesture() {
        try {
            if (!this._edgeGesture)
                return;
            if (this._edgeGestureRemoved) {
                global.stage.add_action(this._edgeGesture);
                this._edgeGestureRemoved = false;
            }
            if (this._edgeGestureWasEnabled !== undefined)
                this._edgeGesture.enabled = this._edgeGestureWasEnabled;
        } catch (e) {
            console.error('[venus-osk-auto] restore edge gesture:', e.message);
        }
        this._edgeGesture = null;
        this._edgeGestureWasEnabled = undefined;
    }

    // ------------------------------------------------------------- backspace

    _patchDelete() {
        if (this._deleteCtx)
            return;
        const kbd = this._keyboardActor(Main.keyboard);
        const kc = kbd?._keyboardController;
        if (!kc || typeof kc.toggleDelete !== 'function')
            return;
        this._deleteCtx = kc;
        this._origToggleDelete = kc.toggleDelete;
        kc.toggleDelete = function (enabled) {
            if (this._deleteEnabled === enabled)
                return;
            this._deleteEnabled = enabled;
            this._timesDeleted = 0;
            try {
                if (enabled) {
                    this._backspacePressed = true;
                    this.keyvalPress(Clutter.KEY_BackSpace);
                } else if (this._backspacePressed) {
                    delete this._backspacePressed;
                    this.keyvalRelease(Clutter.KEY_BackSpace);
                }
            } catch (e) {
                console.error('[venus-osk-auto] raw backspace:', e.message);
            }
        };
        console.log('[venus-osk-auto] patched OSK delete to raw BackSpace key event');
    }

    // ------------------------------------------------- auto-capitalization

    // GNOME's KeyboardController._updateLevelFromHints() switches the OSK to
    // its shift layer when the focused text field advertises UPPERCASE,
    // TITLECASE or AUTO_CAPITALIZATION.  For AUTO_CAPITALIZATION/TITLECASE it
    // asks the app for surrounding text; many Web/Electron/Wayland apps never
    // implement surrounding text, so the reply is empty and the OSK jumps to
    // uppercase after every keystroke.  Mask those flags so the OSK stays in
    // its lowercase layer (manual Shift still works).  Generic: independent of
    // app, toolkit and input-method engine.
    _patchAutoCapitalization() {
        if (this._hintsCtx)
            return;
        const kbd = this._keyboardActor(Main.keyboard);
        const kc = kbd?._keyboardController;
        if (!kc || typeof kc._updateLevelFromHints !== 'function')
            return;
        const flags = Clutter.InputContentHintFlags;
        const mask = (flags.UPPERCASE ?? 0) | (flags.TITLECASE ?? 0) |
            (flags.AUTO_CAPITALIZATION ?? 0);
        if (!mask)
            return;
        this._hintsCtx = kc;
        this._origUpdateLevel = kc._updateLevelFromHints;
        const orig = this._origUpdateLevel;
        kc._updateLevelFromHints = function (userInputHappened) {
            try {
                this._contentHint = (this._contentHint ?? 0) & ~mask;
            } catch (e) {
                // ignore
            }
            return orig.call(this, userInputHappened);
        };
        kc._venusNoAutoCaps = true;
        console.log('[venus-osk-auto] masked OSK auto-capitalization content hints');
    }

    // --------------------------------------------------------- hardware kbd

    _hasHardwareKeyboard() {
        const now = GLib.get_monotonic_time();
        if (this._hwCacheTime && now - this._hwCacheTime < HW_KEYBOARD_CACHE_US)
            return this._hwCache;
        this._hwCacheTime = now;

        let found = null;
        if (this._remoteSessionActive()) {
            found = 'remote desktop session';
        } else {
        try {
            const [ok, contents] = GLib.file_get_contents('/proc/bus/input/devices');
            if (ok) {
                const text = new TextDecoder().decode(contents);
                for (const block of text.split(/\n\s*\n/)) {
                    const name = (block.match(/^N: Name="([^"]*)"/m) || [])[1] || '';
                    const handlers = (block.match(/^H: Handlers=(.*)$/m) || [])[1] || '';
                    const keyLine = (block.match(/^B: KEY=(.*)$/m) || [])[1] || '';

                    if (!/(?:^|\s)kbd(?:\s|$)/.test(handlers))
                        continue;
                    const words = keyLine.trim().split(/\s+/).filter(Boolean);
                    if (!words.length)
                        continue;

                    // /proc/bus/input/devices prints the key bitmap with the
                    // highest word first (64-bit words on arm64); KEY_A is
                    // bit 30 of the lowest word, i.e. the LAST token.
                    // JS numbers cannot hold a 64-bit word exactly
                    // (parseInt("fffffffffffffffe", 16) rounds up to 2^64),
                    // so take the low 32 bits straight from the last 8 hex
                    // digits before the bit test.
                    const low32 = parseInt(words[words.length - 1].slice(-8), 16);
                    if (!Number.isFinite(low32) || !(low32 & 0x40000000))
                        continue;

                    if (/pmic_pwrkey|pmic_resin|gpio-keys|venus-fts|aw8697|ydotoold|virtual|uinput|powerkey/i.test(name))
                        continue;

                    found = name;
                    break;
                }
            }
        } catch (e) {
            found = null;
        }
        }
        this._hwCache = !!found;
        if (found !== this._hwLoggedName) {
            this._hwLoggedName = found;
            this._log(found ? `hardware keyboard present: ${found}` : 'hardware keyboard absent');
        }
        return this._hwCache;
    }

    // A GNOME Remote Desktop session in "extend" mode owns a virtual monitor whose
    // connector is Meta-N.  Asked fresh every time: nothing is cached across monitor
    // reconfigurations (a cached Meta.Monitor would outlive its disposal).
    _remoteSessionActive() {
        try {
            const manager = global.backend.get_monitor_manager();
            if (!manager || typeof manager.get_monitors !== 'function')
                return false;
            return manager.get_monitors().some(m => /^Meta-\d+$/.test(String(m.get_connector())));
        } catch (e) {
            return false;
        }
    }

    // -------------------------------------------------------------- helpers

    _currentFocus() {
        try {
            return Main.inputMethod?.currentFocus ?? null;
        } catch (e) {
            return null;
        }
    }

    _isFocused(focus) {
        if (!focus)
            return false;
        try {
            if (typeof focus.is_focused === 'function')
                return !!focus.is_focused();
            return true;
        } catch (e) {
            return false;
        }
    }

    _hasAppWindow() {
        try {
            return !!global.display.focus_window;
        } catch (e) {
            return false;
        }
    }

    _onVisibilityChanged() {
        const kb = Main.keyboard;
        if (!kb || kb.visible)
            return;
        const focus = this._currentFocus();
        if (focus && this._openedFocus === focus) {
            this._suppressedFocus = focus;
            this._openedFocus = null;
        }
    }

    _poll() {
        const kb = Main.keyboard;
        const kbd = this._keyboardActor(kb);
        if (!kb || !kbd)
            return;
        if (!this._deleteCtx)
            this._patchDelete();
        if (!this._hintsCtx)
            this._patchAutoCapitalization();
        if (!kb._venusOskGuard || !kbd._venusOskGuard)
            this._installOpenGuards();

        const focus = this._currentFocus();
        const hasFocus = this._isFocused(focus);

        if (this._hasHardwareKeyboard()) {
            if (kb.visible) {
                if (!this._hwClosing) {
                    this._hwClosing = true;
                    this._openedFocus = null;
                    this._suppressedFocus = null;
                    this._log('hardware keyboard attached; closing auto-opened OSK');
                }
                try {
                    if (typeof kbd.close === 'function')
                        kbd.close(true);
                    else
                        kb.close();
                } catch (e) {
                    console.error('[venus-osk-auto] close for hardware keyboard:', e.message);
                }
            } else {
                this._hwClosing = false;
            }
            return;
        }

        if (focus !== this._prevFocus) {
            this._prevFocus = focus;
            this._suppressedFocus = null;
            this._hiddenOpenedSince = 0;
            this._requestedHiddenSince = 0;
            this._log(`focus changed hasFocus=${hasFocus} visible=${kb.visible}`);
            if (this._closeId) {
                GLib.Source.remove(this._closeId);
                this._closeId = 0;
            }
        }

        if (hasFocus && focus && this._hasAppWindow()) {
            if (kb.visible) {
                this._openedFocus = focus;
                this._hiddenOpenedSince = 0;
                this._requestedHiddenSince = 0;
                return;
            }
            // Never auto-open while the user is scrolling: a drag means
            // "read the content", not "type".
            if (this._gestureBlocksOpen()) {
                const now = Date.now();
                if (now - this._lastSkipLog > 1500) {
                    this._lastSkipLog = now;
                    this._log('skip: scroll gesture in progress');
                }
                return;
            }
            if (kbd._keyboardRequested) {
                if (!this._requestedHiddenSince)
                    this._requestedHiddenSince = Date.now();
                if (Date.now() - this._requestedHiddenSince > 800) {
                    this._log('recover: _keyboardRequested=true but hidden >800ms; resetting');
                    try {
                        if (typeof kbd.close === 'function')
                            kbd.close(true);
                    } catch (e) {
                        // ignore
                    }
                    this._requestedHiddenSince = 0;
                    this._openedFocus = null;
                    this._suppressedFocus = null;
                } else {
                    return;
                }
            } else {
                this._requestedHiddenSince = 0;
            }
            if (this._openedFocus === focus) {
                if (!this._hiddenOpenedSince)
                    this._hiddenOpenedSince = Date.now();
                if (Date.now() - this._hiddenOpenedSince < 700)
                    return;
                this._log('recover: keyboard hidden while same focus owned; retrying');
                this._openedFocus = null;
                this._hiddenOpenedSince = 0;
            } else {
                this._hiddenOpenedSince = 0;
            }
            if (this._suppressedFocus === focus) {
                const now = Date.now();
                if (now - this._lastSkipLog > 1500) {
                    this._lastSkipLog = now;
                    this._log('skip: suppressed by previous hide (waiting for a tap)');
                }
                return;
            }

            try {
                const monitor = Main.layoutManager.focusIndex >= 0
                    ? Main.layoutManager.focusIndex
                    : global.display.get_current_monitor();
                Main.layoutManager.keyboardIndex = monitor;
                this._log(`opening immediately for focused text input (monitor ${monitor})`);
                if (typeof kbd.open === 'function')
                    kbd.open(true);
                else
                    kb.open(monitor);
                this._openedFocus = focus;
            } catch (e) {
                console.error('[venus-osk-auto] open:', e.message);
            }
            return;
        }

        if (!hasFocus && this._openedFocus && !this._closeId) {
            this._closeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLOSE_DELAY_MS, () => {
                this._closeId = 0;
                const f = this._currentFocus();
                const actor = this._keyboardActor(Main.keyboard);
                if (!this._isFocused(f) && actor) {
                    try {
                        if (typeof actor.close === 'function')
                            actor.close(true);
                        else
                            Main.keyboard?.close();
                    } catch (e) {
                        console.error('[venus-osk-auto] close:', e.message);
                    }
                }
                this._openedFocus = null;
                return GLib.SOURCE_REMOVE;
            });
        }
    }
}