import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

/* venus-touch-bar@venus.local
 *
 * Phone touch adaptation for the GNOME Shell top bar / Quick Settings.
 * The visual sizing lives in stylesheet.css (loaded automatically by GNOME
 * Shell while this extension is enabled).
 *
 * The runtime part adds a phone-style gesture: swipe DOWN from the status
 * bar area (the top 48 logical px) to open Quick Settings.  GNOME's stock
 * panel only handles taps (Clutter.ClickGesture), so a top-edge swipe is
 * otherwise ignored.  Taps are left untouched: we only start consuming the
 * touch sequence once it clearly turns into a downward drag, and we consume
 * the final TOUCH_END so the panel button under the finger does not toggle
 * its menu on release.  Date/calendar menu (opened on press) is closed
 * before Quick Settings is opened.
 */

const SWIPE_START_PX = 24;   // logical px of downward movement to lock a swipe
const SWIPE_FIRE_PX = 60;    // logical px of total travel to open Quick Settings

/* On-screen keyboard key press haptic via feedbackd (AW8697 FF device).
 * 0.65 maps to the driver clamp of level 64/128; 22 ms feels firm while
 * staying short enough for the small x-axis motor. */
const KEY_HAPTIC_AMPLITUDE = 0.65;
const KEY_HAPTIC_DURATION_MS = 22;
const KEY_HAPTIC_MIN_INTERVAL_US = 8000;

/* Venus phone layout: the stock GNOME 50 top bar centres the date/time
 * button.  On a 720-logical-px-wide phone that leaves the clock colliding
 * with the right-hand cluster (accessibility icon, status icons and
 * AppIndicator tray icons of Electron apps).  Move the date/time button
 * into panelLeft, right after Activities.  GNOME Shell's own Panel code
 * already supports dateMenu living in the left box (it adjusts the message
 * tray banner alignment accordingly). */
function moveDateMenuToLeft(panel) {
    const dateMenu = panel?.statusArea?.dateMenu;
    const leftBox = panel?._leftBox;
    if (!dateMenu?.container || !leftBox)
        return;

    const container = dateMenu.container;
    if (container.get_parent() === leftBox)
        return;

    const parent = container.get_parent();
    if (parent)
        parent.remove_child(container);

    // Keep Activities first; put the date/time directly after it.
    const activities = panel.statusArea?.activities?.container;
    let index = 0;
    if (activities?.get_parent() === leftBox)
        index = leftBox.get_children().indexOf(activities) + 1;
    leftBox.insert_child_at_index(container, index);
    container.show();
}

function restoreDateMenuToCenter(panel) {
    const dateMenu = panel?.statusArea?.dateMenu;
    const centerBox = panel?._centerBox;
    if (!dateMenu?.container || !centerBox)
        return;

    const container = dateMenu.container;
    if (container.get_parent() === centerBox)
        return;

    const parent = container.get_parent();
    if (parent)
        parent.remove_child(container);

    centerBox.insert_child_at_index(container, 0);
    container.show();
}

export default class VenusTouchBarExtension extends Extension {
    enable() {
        this._touchStart = null;
        this._swiping = false;
        this._swipeFired = false;
        this._hapticBus = Gio.DBus.session;
        this._lastKeyVibrateUs = 0;

        // Relocate the clock now and whenever the session mode resets the
        // panel boxes (lock / unlock rebuilds the same panel items).
        this._placeClock();
        this._sessionModeUpdatedId = Main.sessionMode?.connect(
            'updated', () => this._placeClock()) ?? 0;

        this._stageCaptureId = global.stage.connect('captured-event',
            (_actor, event) => this._onCaptureEvent(event));
    }

    _placeClock() {
        if (Main.sessionMode?.isLocked || !Main.panel)
            return;
        moveDateMenuToLeft(Main.panel);
    }

    disable() {
        if (this._sessionModeUpdatedId) {
            Main.sessionMode.disconnect(this._sessionModeUpdatedId);
            this._sessionModeUpdatedId = 0;
        }
        restoreDateMenuToCenter(Main.panel);
        if (this._stageCaptureId) {
            global.stage.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }
        this._touchStart = null;
        this._swiping = false;
        this._swipeFired = false;
        this._hapticBus = null;
        this._lastKeyVibrateUs = 0;
    }

    _onCaptureEvent(event) {
        if (!event)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();

        if (type === Clutter.EventType.TOUCH_BEGIN) {
            this._touchStart = null;
            this._swiping = false;
            this._swipeFired = false;

            if (this._isOskTouch(event))
                this._vibrateKey();

            const [x, y] = event.get_coords();
            const panelHeight = Main.panel?.height ?? 48;
            // Start only in the top status-bar strip (and not tiny overscroll).
            if (y >= 0 && y <= panelHeight + 6)
                this._touchStart = {x, y};
            return Clutter.EVENT_PROPAGATE;
        }

        if (this._swiping) {
            if (type === Clutter.EventType.TOUCH_UPDATE && !this._swipeFired) {
                const [, y] = event.get_coords();
                if (this._touchStart && y - this._touchStart.y >= SWIPE_FIRE_PX) {
                    this._swipeFired = true;
                    this._openQuickSettings();
                }
            }
            if (type === Clutter.EventType.TOUCH_END ||
                type === Clutter.EventType.TOUCH_CANCEL) {
                this._swiping = false;
                this._swipeFired = false;
                this._touchStart = null;
            }
            // Swallow the rest of this touch sequence (motion + end).
            return Clutter.EVENT_STOP;
        }

        if (!this._touchStart)
            return Clutter.EVENT_PROPAGATE;

        if (type === Clutter.EventType.TOUCH_UPDATE) {
            const [x, y] = event.get_coords();
            const dy = y - this._touchStart.y;
            const dx = Math.abs(x - this._touchStart.x);

            // Upward / sideways movement: give up on this gesture.
            if (dy < -20 || (dx > 100 && Math.abs(dy) < 30)) {
                this._touchStart = null;
                return Clutter.EVENT_PROPAGATE;
            }
            // Clearly a downward drag: lock into swipe mode.
            if (dy >= SWIPE_START_PX && dy > dx * 0.6) {
                this._swiping = true;
                this._swipeFired = false;
                if (dy >= SWIPE_FIRE_PX) {
                    this._swipeFired = true;
                    this._openQuickSettings();
                }
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (type === Clutter.EventType.TOUCH_END ||
            type === Clutter.EventType.TOUCH_CANCEL) {
            // A plain tap: let the panel's own ClickGesture handle it.
            this._touchStart = null;
            return Clutter.EVENT_PROPAGATE;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _isOskTouch(event) {
        const keyboard = Main.keyboard;
        if (!keyboard?.visible)
            return false;

        const keyboardActor = keyboard.keyboardActor;
        if (!keyboardActor)
            return false;

        const actor = global.stage.get_event_actor(event);
        return !!(actor &&
            (actor === keyboardActor || keyboardActor.contains(actor)));
    }

    _vibrateKey() {
        const now = GLib.get_monotonic_time();
        if (now - this._lastKeyVibrateUs < KEY_HAPTIC_MIN_INTERVAL_US)
            return;
        this._lastKeyVibrateUs = now;
        if (!this._hapticBus)
            return;

        this._hapticBus.call(
            'org.sigxcpu.Feedback',
            '/org/sigxcpu/Feedback',
            'org.sigxcpu.Feedback.Haptic',
            'Vibrate',
            new GLib.Variant('(sa(du))', [
                'venus-osk',
                [[KEY_HAPTIC_AMPLITUDE, KEY_HAPTIC_DURATION_MS]],
            ]),
            null,
            Gio.DBusCallFlags.NONE,
            300,
            null,
            (bus, res) => {
                try {
                    bus.call_finish(res);
                } catch (e) {
                    // feedbackd may not be available; typing must still work.
                }
            });
    }

    _openQuickSettings() {
        if (Main.sessionMode?.isLocked)
            return;
        const panel = Main.panel;
        const qs = panel?.statusArea?.quickSettings;
        if (!qs?.menu)
            return;

        const dateMenu = panel.statusArea.dateMenu;
        if (dateMenu?.menu?.isOpen)
            dateMenu.menu.close();

        if (!qs.menu.isOpen && panel.toggleQuickSettings)
            panel.toggleQuickSettings();
    }
}