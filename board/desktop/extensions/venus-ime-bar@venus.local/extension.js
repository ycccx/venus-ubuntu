import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as IBusManager from 'resource:///org/gnome/shell/misc/ibusManager.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

/* venus-ime-bar@venus.local
 *
 * GNOME Shell 50 hides its floating IbusCandidatePopup while the on-screen
 * keyboard is visible and instead fills the OSK's built-in suggestion row with
 * the current page of candidates.  That row:
 *   - only shows one page of candidates with no previous/next page buttons;
 *   - shares the OSK's fixed total height, so when it fills up the actual
 *     keys are compressed and touch targets shift.
 *
 * This extension:
 *   1. Suppresses Main.keyboard's built-in suggestion row (keyboard height
 *      and key geometry then stay constant).
 *   2. Draws its own touch candidate bar just above the visible OSK with the
 *      engine's page of candidates, selected marker, and previous/next page
 *      buttons wired to IBus PanelService.page_up()/page_down().
 *   3. Leaves GNOME's own candidate popup untouched when the OSK is hidden
 *      (hardware keyboard / desktop usage).
 *
 * v2 makes startup robust: Main.keyboard / Main.ibusManager / PanelService
 * may not be ready yet when extensions are enabled during shell startup, so
 * every dependency is retried until available.  A small diagnostic log is
 * written to /tmp/venus-ime-bar.log (no user data is logged).
 */

const BAR_HEIGHT = 58;
const BAR_MARGIN = 6;
const RETRY_MS = 250;
const MAX_RETRIES = 120;
const LOG_PATH = '/tmp/venus-ime-bar.log';

function setBoxSpacing(box, spacing) {
    try {
        const lm = box.layout_manager ?? box.get_layout_manager?.();
        if (lm && 'spacing' in lm)
            lm.spacing = spacing;
    } catch (e) {
        // CSS spacing remains the fallback.
    }
}

export default class VenusImeBarExtension extends Extension {
    enable() {
        this._logs = [];
        this._lastVisLog = '';
        this._lastPosLog = '';
        this._retryId = 0;
        this._retryCount = 0;
        this._kb = null;
        this._kbd = null;
        this._panelService = null;
        this._psSignals = [];
        this._managerSignal = 0;
        this._visibilitySignal = 0;
        this._monitorsSignal = 0;
        this._posTimer = 0;

        this._lookupVisible = false;
        this._candidates = [];
        this._page = 0;
        this._nPages = 1;
        this._wraps = false;

        this._log('enable: start');
        this._ensureKeyboard();
        this._buildBar();
        this._tryConnect();
        this._scheduleRetry();
    }

    disable() {
        this._log('disable');
        if (this._retryId) {
            GLib.Source.remove(this._retryId);
            this._retryId = 0;
        }
        this._unpatchKeyboard();
        this._detachPanel();

        if (this._managerSignal) {
            const manager = this._getIbusManager();
            if (manager)
                try { manager.disconnect(this._managerSignal); } catch (e) { /* ignore */ }
        }
        this._managerSignal = 0;

        if (this._visibilitySignal && this._kb) {
            try {
                this._kb.disconnect(this._visibilitySignal);
            } catch (e) {
                // ignore
            }
        }
        this._visibilitySignal = 0;

        if (this._monitorsSignal && Main.layoutManager) {
            try {
                Main.layoutManager.disconnect(this._monitorsSignal);
            } catch (e) {
                // ignore
            }
        }
        this._monitorsSignal = 0;

        if (this._posTimer) {
            GLib.Source.remove(this._posTimer);
            this._posTimer = 0;
        }

        if (this._bar) {
            this._bar.destroy();
            this._bar = null;
        }
        this._prevBtn = null;
        this._nextBtn = null;
        this._candidatesBox = null;
        this._candidateButtons = [];
        this._kbd = null;
        this._kb = null;
        this._logs = [];
    }

    _log(msg) {
        try {
            const now = new Date();
            const hh = String(now.getHours()).padStart(2, '0');
            const mm = String(now.getMinutes()).padStart(2, '0');
            const ss = String(now.getSeconds()).padStart(2, '0');
            const ms = String(now.getMilliseconds()).padStart(3, '0');
            if (!this._logs)
                this._logs = [];
            this._logs.push(`${hh}:${mm}:${ss}.${ms} ${msg}`);
            if (this._logs.length > 160)
                this._logs.splice(0, this._logs.length - 160);
            GLib.file_set_contents(LOG_PATH, this._logs.join('\n') + '\n');
        } catch (e) {
            // logging must never break the bar
        }
    }

    _scheduleRetry() {
        if (this._retryId || this._retryCount >= MAX_RETRIES)
            return;
        this._retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETRY_MS, () => {
            this._retryId = 0;
            this._retryCount++;
            if (!this._kb)
                this._ensureKeyboard();
            if (!this._panelService)
                this._tryConnect();
            // Keep polling until the PanelService is actually attached.
            // Main.ibusManager can appear late during shell startup and the
            // panel service itself is only created once IBus reports ready.
            if (!this._panelService && this._retryCount < MAX_RETRIES)
                this._scheduleRetry();
            return GLib.SOURCE_REMOVE;
        });
    }

    _ensureKeyboard() {
        if (this._kb)
            return true;
        try {
            this._kb = Main.keyboard ?? null;
            this._kbd = this._kb?.keyboardActor ?? this._kb?._keyboard ?? null;
        } catch (e) {
            this._kb = null;
            this._kbd = null;
        }
        this._log(`ensureKeyboard: Main.keyboard=${!!this._kb} actor=${!!this._kbd}`);
        if (!this._kb)
            return false;
        this._patchKeyboard();
        this._connectKeyboard();
        this._updateBarVisibility();
        return true;
    }

    // ---- hide GNOME's built-in OSK suggestion row ------------------------
    _patchKeyboard() {
        const kb = this._kb;
        if (!kb || this._origMethods)
            return;
        this._origMethods = {
            addSuggestion: kb.addSuggestion,
            resetSuggestions: kb.resetSuggestions,
            setSuggestionsVisible: kb.setSuggestionsVisible,
            ownAdd: Object.prototype.hasOwnProperty.call(kb, 'addSuggestion'),
            ownReset: Object.prototype.hasOwnProperty.call(kb, 'resetSuggestions'),
            ownSetVisible: Object.prototype.hasOwnProperty.call(kb, 'setSuggestionsVisible'),
        };

        kb.addSuggestion = () => {};
        kb.resetSuggestions = () => {
            try {
                kb._suggestions?.remove_all_children();
            } catch (e) {
                // ignore
            }
        };
        kb.setSuggestionsVisible = () => {
            try {
                kb._suggestions?.hide();
            } catch (e) {
                // ignore
            }
        };
        this._hideBuiltinSuggestions();
        this._log('patched KeyboardManager suggestion row');
    }

    _unpatchKeyboard() {
        const kb = this._kb;
        const orig = this._origMethods;
        if (!kb || !orig)
            return;
        for (const [name, ownKey, origKey] of [
            ['addSuggestion', 'ownAdd', 'addSuggestion'],
            ['resetSuggestions', 'ownReset', 'resetSuggestions'],
            ['setSuggestionsVisible', 'ownSetVisible', 'setSuggestionsVisible'],
        ]) {
            try {
                if (orig[ownKey])
                    kb[name] = orig[origKey];
                else
                    delete kb[name];
            } catch (e) {
                // ignore
            }
        }
        this._origMethods = null;
    }

    _hideBuiltinSuggestions() {
        try {
            if (this._kb?._suggestions)
                this._kb._suggestions.hide();
        } catch (e) {
            // ignore
        }
    }

    _connectKeyboard() {
        if (!this._kb || this._visibilitySignal)
            return;
        try {
            this._visibilitySignal = this._kb.connect('visibility-changed', () => {
                this._hideBuiltinSuggestions();
                this._updateBarVisibility();
                this._positionBar();
            });
            this._log('connected visibility-changed');
        } catch (e) {
            console.error(`[venus-ime-bar] visibility signal: ${e.message}`);
            this._log(`visibility signal error: ${e.message}`);
        }
        try {
            this._monitorsSignal = Main.layoutManager.connect('monitors-changed', () => {
                this._positionBar();
            });
        } catch (e) {
            console.error(`[venus-ime-bar] monitors signal: ${e.message}`);
        }
    }

    // ---- IBus PanelService -------------------------------------------------
    _getIbusManager() {
        // GNOME Shell 50 keeps the singleton in misc/ibusManager.js and does
        // not export it from ui/main.js anymore (Main.ibusManager === undefined).
        try {
            if (typeof IBusManager.getIBusManager === 'function')
                return IBusManager.getIBusManager();
        } catch (e) {
            console.error(`[venus-ime-bar] getIBusManager: ${e.message}`);
        }
        return Main.ibusManager ?? null;
    }

    _tryConnect() {
        let manager = null;
        try {
            manager = this._getIbusManager();
        } catch (e) {
            manager = null;
        }
        this._log(`tryConnect: manager=${!!manager} ready=${!!manager?._ready} ps=${!!manager?._panelService}`);
        if (!manager)
            return;
        if (!this._managerSignal) {
            try {
                this._managerSignal = manager.connect('ready', (_mgr, ready) => {
                    this._log(`ibusManager ready=${ready}`);
                    if (ready) {
                        this._attachPanel();
                    } else {
                        this._detachPanel();
                        this._clearCandidates();
                    }
                });
                this._log('connected ibusManager ready');
            } catch (e) {
                console.error(`[venus-ime-bar] ibusManager ready signal: ${e.message}`);
                this._log(`manager signal error: ${e.message}`);
            }
        }
        try {
            if (manager._panelService)
                this._attachPanel();
        } catch (e) {
            this._log(`attach check error: ${e.message}`);
        }
    }

    _attachPanel() {
        let manager = null;
        try {
            manager = this._getIbusManager();
        } catch (e) {
            manager = null;
        }
        const ps = manager?._panelService;
        if (!ps || ps === this._panelService)
            return;
        this._detachPanel();
        this._panelService = ps;

        const connect = (name, cb) => {
            try {
                const id = ps.connect(name, cb);
                this._psSignals.push([ps, id]);
            } catch (e) {
                // Some IBus versions lack optional signals; ignore them.
                this._log(`signal ${name} unavailable: ${e.message}`);
            }
        };

        connect('update-lookup-table', (_ps, lookupTable, visible) => {
            this._onUpdateLookupTable(lookupTable, visible);
        });
        connect('show-lookup-table', () => {
            this._log('signal show-lookup-table');
            this._setLookupVisible(true);
        });
        connect('hide-lookup-table', () => {
            this._log('signal hide-lookup-table');
            this._setLookupVisible(false);
        });
        connect('focus-out', () => {
            this._log('signal focus-out');
            this._clearCandidates();
        });
        this._log(`attached PanelService (${this._psSignals.length} signals)`);
    }

    _detachPanel() {
        for (const [ps, id] of this._psSignals) {
            try {
                ps.disconnect(id);
            } catch (e) {
                // panel service may already have been destroyed
            }
        }
        this._psSignals = [];
        this._panelService = null;
    }

    // ---- candidate bar -----------------------------------------------------
    _buildBar() {
        this._bar = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'venus-ime-bar',
            reactive: true,
            can_focus: false,
            visible: false,
        });
        setBoxSpacing(this._bar, 5);

        this._prevBtn = new St.Button({
            style_class: 'venus-ime-page-btn',
            reactive: true,
            can_focus: false,
            child: new St.Icon({
                icon_name: 'go-previous-symbolic',
                icon_size: 22,
                style_class: 'venus-ime-page-icon',
            }),
        });
        this._prevBtn.connect('clicked', () => this._onPage(-1));
        this._bar.add_child(this._prevBtn);

        this._candidatesBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            style_class: 'venus-ime-candidates',
        });
        setBoxSpacing(this._candidatesBox, 4);
        this._bar.add_child(this._candidatesBox);

        this._nextBtn = new St.Button({
            style_class: 'venus-ime-page-btn',
            reactive: true,
            can_focus: false,
            child: new St.Icon({
                icon_name: 'go-next-symbolic',
                icon_size: 22,
                style_class: 'venus-ime-page-icon',
            }),
        });
        this._nextBtn.connect('clicked', () => this._onPage(1));
        this._bar.add_child(this._nextBtn);

        const uiGroup = Main.layoutManager.uiGroup ?? Main.uiGroup;
        if (uiGroup) {
            this._bar.get_parent()?.remove_child(this._bar);
            uiGroup.add_child(this._bar);
            this._log('bar built and added to uiGroup');
        } else {
            this._log('bar built but uiGroup missing');
        }
    }

    _onUpdateLookupTable(lookupTable, visible) {
        if (!lookupTable) {
            this._log('update-lookup-table: null');
            this._clearCandidates();
            return;
        }
        try {
            const nCandidates = lookupTable.get_number_of_candidates();
            const cursorPos = lookupTable.get_cursor_pos();
            const pageSize = Math.max(1, lookupTable.get_page_size());
            const nPages = Math.max(1, Math.ceil(nCandidates / pageSize));
            const page = cursorPos === 0 ? 0 : Math.floor(cursorPos / pageSize);
            const startIndex = page * pageSize;
            const endIndex = Math.min((page + 1) * pageSize, nCandidates);

            const labels = [];
            try {
                let label;
                for (let i = 0; (label = lookupTable.get_label(i)); ++i)
                    labels.push(label.get_text());
            } catch (e) {
                // labels are optional; fall back to 1..N below
            }

            const candidates = [];
            for (let i = startIndex; i < endIndex; ++i) {
                let text = '';
                try {
                    text = lookupTable.get_candidate(i)?.get_text?.() ?? '';
                } catch (e) {
                    text = '';
                }
                candidates.push({
                    text,
                    absoluteIndex: i,
                    label: labels[i - startIndex] || String(i - startIndex + 1),
                });
            }

            this._candidates = candidates;
            this._page = page;
            this._nPages = nPages;
            this._wraps = !!lookupTable.is_round?.();
            this._selectedLocal = cursorPos % pageSize;
            this._lookupVisible = !!visible && candidates.length > 0;
            this._log(`lookup visible=${visible} n=${nCandidates} pageSize=${pageSize} page=${page}/${nPages} kb=${this._kb?.visible} actor=${this._kbd?.visible}/${this._kbd?.mapped}`);
            this._renderCandidates();
            this._updateBarVisibility();
            this._positionBar();
        } catch (e) {
            console.error(`[venus-ime-bar] update-lookup-table: ${e.message}`);
            this._log(`update lookup error: ${e.message}`);
        }
    }

    _renderCandidates() {
        if (!this._candidatesBox)
            return;
        try {
            this._candidatesBox.remove_all_children();
        } catch (e) {
            // ignore
        }
        this._candidateButtons = [];

        for (let i = 0; i < this._candidates.length; ++i) {
            const cand = this._candidates[i];
            const selected = i === this._selectedLocal;
            const button = new St.Button({
                style_class: selected
                    ? 'venus-ime-candidate venus-ime-candidate-selected'
                    : 'venus-ime-candidate',
                reactive: true,
                can_focus: false,
                x_expand: true,
            });
            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.HORIZONTAL,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'venus-ime-candidate-inner',
            });
            setBoxSpacing(box, 4);
            const idxLabel = new St.Label({
                text: cand.label,
                style_class: 'venus-ime-candidate-index',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const txtLabel = new St.Label({
                text: cand.text,
                style_class: 'venus-ime-candidate-text',
                y_align: Clutter.ActorAlign.CENTER,
            });
            box.add_child(idxLabel);
            box.add_child(txtLabel);
            button.set_child(box);
            button.connect('clicked', () => {
                this._clickCandidate(cand.absoluteIndex);
            });
            this._candidatesBox.add_child(button);
            this._candidateButtons.push(button);
        }

        this._updatePageButtons();
    }

    _updatePageButtons() {
        if (!this._prevBtn || !this._nextBtn)
            return;
        const hasPages = this._nPages > 1;
        const prevEnabled = hasPages && (this._wraps || this._page > 0);
        const nextEnabled = hasPages && (this._wraps || this._page < this._nPages - 1);

        for (const [btn, enabled] of [
            [this._prevBtn, prevEnabled],
            [this._nextBtn, nextEnabled],
        ]) {
            btn.reactive = enabled;
            if (enabled)
                btn.remove_style_class_name('venus-ime-page-btn-disabled');
            else
                btn.add_style_class_name('venus-ime-page-btn-disabled');
            btn.visible = hasPages;
        }
    }

    _clickCandidate(index) {
        try {
            this._panelService?.candidate_clicked(index, 1, 0);
            this._log('candidate_clicked index=' + index);
        } catch (e) {
            console.error(`[venus-ime-bar] candidate_clicked: ${e.message}`);
            this._log(`candidate_clicked error: ${e.message}`);
        }
    }

    _onPage(delta) {
        if (!this._panelService)
            return;
        try {
            if (delta < 0)
                this._panelService.page_up();
            else
                this._panelService.page_down();
            this._log(`page ${delta < 0 ? 'up' : 'down'}`);
        } catch (e) {
            console.error(`[venus-ime-bar] page: ${e.message}`);
            this._log(`page error: ${e.message}`);
        }
    }

    _setLookupVisible(visible) {
        this._lookupVisible = !!visible && this._candidates.length > 0;
        this._updateBarVisibility();
        this._positionBar();
    }

    _clearCandidates() {
        this._candidates = [];
        this._lookupVisible = false;
        try {
            this._candidatesBox?.remove_all_children();
        } catch (e) {
            // ignore
        }
        this._candidateButtons = [];
        this._updateBarVisibility();
    }

    _osKeyboardVisible() {
        try {
            return !!(this._kb?.visible && this._kbdVisible());
        } catch (e) {
            return false;
        }
    }

    _kbdVisible() {
        try {
            const actor = this._kb?.keyboardActor ?? this._kb?._keyboard;
            return actor ? actor.visible && actor.mapped : true;
        } catch (e) {
            return true;
        }
    }

    _updateBarVisibility() {
        if (!this._bar)
            return;
        const show = this._lookupVisible &&
            this._candidates.length > 0 &&
            this._osKeyboardVisible();
        this._bar.visible = show;
        const state = `bar show=${show} lookup=${this._lookupVisible} n=${this._candidates.length} kb=${this._kb?.visible} actor=${this._kbd?.visible}/${this._kbd?.mapped}`;
        if (state !== this._lastVisLog) {
            this._lastVisLog = state;
            this._log(state);
        }

        if (show) {
            try {
                this._bar.raise_top();
            } catch (e) {
                // ignore
            }
        }
        if (show && !this._posTimer) {
            this._positionBar();
            this._posTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                if (!this._bar?.visible) {
                    this._posTimer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._positionBar();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!show && this._posTimer) {
            GLib.Source.remove(this._posTimer);
            this._posTimer = 0;
        }
    }

    _positionBar() {
        if (!this._bar)
            return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        // Default just above the monitor bottom; refine with the real OSK
        // actor top so animation/rotation keeps the bar glued above it.
        let top = monitor.y + monitor.height;
        try {
            const actor = this._kb?.keyboardActor ?? this._kb?._keyboard;
            if (actor) {
                const [, ky] = actor.get_transformed_position();
                const [, kh] = actor.get_transformed_size();
                if (kh > 0 && Number.isFinite(ky))
                    top = ky;
            }
        } catch (e) {
            // fall back to monitor bottom
        }

        const width = Math.max(300, monitor.width - BAR_MARGIN * 2);
        const x = monitor.x + Math.floor((monitor.width - width) / 2);
        let y = Math.round(top - BAR_HEIGHT - BAR_MARGIN);
        if (y < monitor.y)
            y = monitor.y;
        this._bar.set_position(x, y);
        this._bar.set_size(width, BAR_HEIGHT);
        const posState = 'pos x=' + x + ' y=' + y + ' w=' + width + ' h=' + BAR_HEIGHT + ' oskTop=' + top;
        if (posState !== this._lastPosLog) {
            this._lastPosLog = posState;
            this._log(posState);
        }
    }
}