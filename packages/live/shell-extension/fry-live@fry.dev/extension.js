// Fry Live's overlay (Phase 8 §14.2). Fry talks to it over D-Bus: it draws marks on what Fry is
// about to act on, shows a status bar with pause and stop, takes approvals, and has hotkeys. It
// never acts on the screen itself, and it does nothing until Fry Live calls it.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const VERSION = '2';
const NAME = 'dev.fry.Live.Shell';
const PATH = '/dev/fry/Live/Shell';
const XML = `<node><interface name="${NAME}">
  <method name="Version"><arg type="s" direction="out"/></method>
  <method name="Windows"><arg type="s" direction="out"/></method>
  <method name="Activate"><arg type="u" direction="in"/><arg type="b" direction="out"/></method>
  <method name="Show"><arg type="s" direction="in"/></method>
  <method name="Status"><arg type="s" direction="in"/></method>
  <method name="Ask"><arg type="s" direction="in"/><arg type="s" direction="in"/></method>
  <method name="Answered"><arg type="s" direction="in"/></method>
  <method name="Hide"><arg type="b" direction="in"/></method>
  <method name="Clear"/>
  <method name="Orb"><arg type="s" direction="in"/></method>
  <method name="Marks"><arg type="s" direction="out"/></method>
  <method name="State"><arg type="s" direction="out"/></method>
  <signal name="Command"><arg type="s"/></signal>
  <signal name="Answer"><arg type="s"/><arg type="s"/></signal>
</interface></node>`;

const COLOURS = {live: '#ff5f1f', paused: '#f5c211', listening: '#3584e4', stopped: '#9a9996'};
// The assistant's orb (Phase 10 §7): one colour a state, as [r, g, b] from 0 to 1.
const ORB = {listening: [0.29, 0.62, 1], thinking: [0.62, 0.45, 1], working: [1, 0.42, 0.17], speaking: [0.24, 0.82, 0.62], asking: [0.96, 0.76, 0.07]};
const ORB_WORDS = {listening: 'Listening…', thinking: 'Thinking…', working: 'Working…', speaking: '', asking: 'Yes or no?'};
const ORB_SIZE = 132;
const ORB_FRAME_MS = 33;
const KEYS = [['pause-key', 'toggle'], ['stop-key', 'stop'], ['talk-key', 'talk']];

export default class FryLiveExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._state = 'stopped';
        this._asks = new Map();
        // Marks never take clicks: they go to the app underneath.
        this._marks = new St.Widget({reactive: false, x: 0, y: 0});
        Main.layoutManager.uiGroup.add_child(this._marks);
        this._dbus = Gio.DBusExportedObject.wrapJSObject(XML, this);
        this._dbus.export(Gio.DBus.session, PATH);
        this._owner = Gio.bus_own_name_on_connection(Gio.DBus.session, NAME, Gio.BusNameOwnerFlags.NONE, null, null);
        // In a private session Fry started, the screen starts on the desktop, not the overview.
        const modes = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP;
        for (const [key, command] of KEYS)
            Main.wm.addKeybinding(key, this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT, modes, () => this._command(command));
    }

    disable() {
        for (const [key] of KEYS)
            Main.wm.removeKeybinding(key);
        this._dbus.unexport();
        this._dbus = null;
        Gio.bus_unown_name(this._owner);
        this.Clear();
        this._orbGone();
        this._marks.destroy();
        this._marks = null;
        this._settings = null;
    }

    // ── D-Bus methods ─────────────────────────────────────────────

    Version() {
        return VERSION;
    }

    Windows() {
        const tracker = Shell.WindowTracker.get_default();
        const out = [];
        for (const actor of global.get_window_actors()) {
            const w = actor.meta_window;
            if (w.skip_taskbar || w.get_window_type() === Meta.WindowType.DESKTOP)
                continue;
            const f = w.get_frame_rect();
            const b = w.get_buffer_rect();
            out.push({
                id: w.get_id(),
                title: w.get_title() ?? '',
                pid: w.get_pid(),
                app: tracker.get_window_app(w)?.get_id() ?? '',
                wmClass: w.get_wm_class() ?? '',
                frame: [f.x, f.y, f.width, f.height],
                buffer: [b.x, b.y, b.width, b.height],
                focused: w.has_focus(),
                minimized: w.minimized,
            });
        }
        return JSON.stringify(out);
    }

    Activate(id) {
        const w = this._window(id);
        if (!w)
            return false;
        Main.activateWindow(w);
        return true;
    }

    /** Marks, replacing the last: [{kind: ring|box|outline|label, window?, x, y, w?, h?, text?}]. */
    Show(json) {
        this._marks.destroy_all_children();
        let marks;
        try {
            marks = JSON.parse(json);
        } catch {
            return;
        }
        for (const m of marks)
            this._mark(m);
    }

    Status(json) {
        let s;
        try {
            s = JSON.parse(json);
        } catch {
            return;
        }
        this._state = s.state ?? 'live';
        if (this._state === 'stopped') {
            this.Clear();
            return;
        }
        this._ensureBar();
        const colour = COLOURS[this._state] ?? COLOURS.live;
        this._dot.set_style(`background-color: ${colour}; border-radius: 5px; width: 10px; height: 10px; margin-right: 6px;`);
        const parts = ['Fry', this._state === 'live' ? 'live' : this._state];
        if (s.app)
            parts.push(s.app);
        if (typeof s.actions === 'number')
            parts.push(String(s.actions));
        if (s.voice)
            parts.push(s.voice === 'talk' ? 'voice (talk)' : 'voice');
        this._label.set_text(parts.join(' · '));
        this._next.label.set_text(s.next?.length ? `Next: ${s.next.slice(0, 5).join(' → ')}` : (s.step ?? 'Waiting'));
        this._toggle.label.set_text(this._state === 'paused' ? 'Resume' : 'Pause');
        this._cost.label.set_text(s.cost ? `Cost so far: ${s.cost}` : '');
        this._cost.visible = Boolean(s.cost);
    }

    Ask(id, text) {
        this.Answered(id);
        const box = new St.BoxLayout({reactive: true, style: 'background-color: rgba(30,30,30,0.95); border: 2px solid #ff5f1f; border-radius: 12px; padding: 14px; spacing: 10px;'});
        // GNOME 48 replaced `vertical` with `orientation`.
        if ('orientation' in box)
            box.orientation = Clutter.Orientation.VERTICAL;
        else
            box.vertical = true;
        box.add_child(new St.Label({text: 'Fry wants to:', style: 'color: #ffb38a; font-weight: bold;'}));
        box.add_child(new St.Label({text, style: 'color: white;'}));
        const buttons = new St.BoxLayout({style: 'spacing: 10px;'});
        box._buttons = {};
        for (const [label, decision] of [['Allow once', 'allow'], ['Deny', 'deny']]) {
            const button = new St.Button({label, reactive: true, can_focus: true, style: 'background-color: #444; color: white; border-radius: 8px; padding: 6px 14px;'});
            box._buttons[decision] = button;
            button.connect('clicked', () => {
                this.Answered(id);
                this._dbus?.emit_signal('Answer', new GLib.Variant('(ss)', [id, decision]));
            });
            buttons.add_child(button);
        }
        box.add_child(buttons);
        Main.layoutManager.addTopChrome(box);
        const monitor = Main.layoutManager.primaryMonitor;
        box.set_position(monitor.x + Math.round(monitor.width / 2 - 200), monitor.y + Main.panel.height + 12 + 90 * this._asks.size);
        box.set_width(400);
        this._asks.set(id, box);
    }

    Answered(id) {
        const box = this._asks.get(id);
        if (!box)
            return;
        this._asks.delete(id);
        Main.layoutManager.removeChrome(box);
        box.destroy();
    }

    Hide(hidden) {
        if (this._marks)
            this._marks.visible = !hidden;
        for (const box of this._asks.values())
            box.visible = !hidden;
        if (this._orb)
            this._orb.visible = !hidden;
    }

    /** The assistant's state: {state: asleep|listening|thinking|working|speaking|asking, text?}. */
    Orb(json) {
        let s;
        try {
            s = JSON.parse(json);
        } catch {
            return;
        }
        if (!ORB[s.state]) {
            this._orbLeave();
            return;
        }
        this._ensureOrb();
        this._orbState = s.state;
        const text = String(s.text ?? ORB_WORDS[s.state]).replace(/\s+/g, ' ').trim().slice(0, 160);
        this._orbText.set_text(text);
        this._orbText.visible = text !== '';
        // Long replies wrap; short ones keep a small label. (St knows no max-width.)
        this._orbText.width = -1;
        const [, wide] = this._orbText.get_preferred_width(-1);
        if (wide > 520)
            this._orbText.width = 520;
        this._orbArt.queue_repaint();
        this._orbPlace();
    }

    Clear() {
        this._marks?.destroy_all_children();
        for (const id of [...this._asks.keys()])
            this.Answered(id);
        this._bar?.destroy();
        this._bar = null;
    }

    /** Whether the shell has started, the overview is open, the screen is locked. */
    State() {
        return JSON.stringify({startingUp: Boolean(Main.layoutManager._startingUp), overview: Main.overview.visible, locked: Boolean(Main.sessionMode.isLocked)});
    }

    /** What is drawn now, in screen positions: for Fry's tests. */
    Marks() {
        const marks = this._marks.get_children().map(c => ({kind: c instanceof St.Label ? 'label' : 'mark', x: c.x, y: c.y, w: c.width, h: c.height, ...(c instanceof St.Label ? {text: c.text} : {})}));
        const where = a => {
            const [x, y] = a.get_transformed_position();
            const [w, h] = a.get_transformed_size();
            return [Math.round(x), Math.round(y), Math.round(w), Math.round(h)];
        };
        const asks = [...this._asks].map(([id, box]) => ({id, allow: where(box._buttons.allow), deny: where(box._buttons.deny)}));
        const [px, py] = global.get_pointer();
        return JSON.stringify({marks, bar: this._bar ? this._label.get_text() : null, asks, orb: this._orb ? {state: this._orbState, text: this._orbText.get_text(), at: where(this._orbArt), frames: this._orbFrames, clicks: this._orb.reactive} : null, hidden: !this._marks.visible, pointer: [px, py]});
    }

    // ── the orb ────────────────────────────────────────────────────

    _ensureOrb() {
        if (this._orb && !this._orbLeaving)
            return;
        this._orbGone();
        // Clicks go to what is underneath: the orb only shows.
        this._orb = new St.Widget({reactive: false, layout_manager: new Clutter.BoxLayout({orientation: Clutter.Orientation.VERTICAL, spacing: 4})});
        this._orbArt = new St.DrawingArea({reactive: false, width: ORB_SIZE, height: ORB_SIZE, x_align: Clutter.ActorAlign.CENTER});
        this._orbArt.connect('repaint', area => this._orbPaint(area));
        this._orbText = new St.Label({reactive: false, x_align: Clutter.ActorAlign.CENTER, style: 'background-color: rgba(20,20,24,0.88); color: white; border-radius: 14px; padding: 6px 14px; text-align: center;'});
        this._orbText.clutter_text.set({line_wrap: true, ellipsize: Pango.EllipsizeMode.NONE});
        this._orb.add_child(this._orbArt);
        this._orb.add_child(this._orbText);
        Main.layoutManager.uiGroup.add_child(this._orb);
        this._orbFrames = 0;
        this._orbStart = GLib.get_monotonic_time();
        this._orb.opacity = 0;
        this._orb.set_pivot_point(0.5, 0.5);
        this._orb.set_scale(0.6, 0.6);
        this._orb.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_BACK});
        // With animations turned off in the settings it stands still and only changes colour. The
        // setting itself, not St's: that is off too wherever the screen is drawn in software.
        const desktop = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._orbTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ORB_FRAME_MS, () => {
            // Asked each time: a change in the settings counts at once.
            if (desktop.get_boolean('enable-animations'))
                this._orbArt.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _orbPlace() {
        const m = Main.layoutManager.primaryMonitor;
        const [, width] = this._orb.get_preferred_width(-1);
        const [, height] = this._orb.get_preferred_height(width);
        this._orb.set_position(m.x + Math.round((m.width - width) / 2), m.y + m.height - Math.round(height) - 72);
    }

    _orbLeave() {
        if (!this._orb || this._orbLeaving)
            return;
        this._orbLeaving = true;
        const orb = this._orb;
        orb.ease({opacity: 0, scale_x: 0.6, scale_y: 0.6, duration: 180, mode: Clutter.AnimationMode.EASE_IN_QUAD, onComplete: () => this._orb === orb && this._orbGone()});
    }

    _orbGone() {
        if (this._orbTimer)
            GLib.source_remove(this._orbTimer);
        this._orbTimer = 0;
        this._orbLeaving = false;
        const orb = this._orb;
        this._orb = null;
        orb?.destroy();
    }

    _orbPaint(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const t = (GLib.get_monotonic_time() - this._orbStart) / 1e6;
        const [r, g, b] = ORB[this._orbState] ?? ORB.listening;
        const base = w * 0.24;
        this._orbFrames++;
        cr.translate(w / 2, h / 2);
        // The core: soft discs over each other, brighter towards the middle.
        const beat = 1 + 0.06 * Math.sin(t * (this._orbState === 'asking' ? 6 : 2.4));
        for (let i = 8; i > 0; i--) {
            cr.setSourceRGBA(r, g, b, 0.05 + 0.055 * (8 - i));
            cr.arc(0, 0, base * beat * (0.45 + i * 0.11), 0, 2 * Math.PI);
            cr.fill();
        }
        cr.setLineCap(1);
        if (this._orbState === 'listening' || this._orbState === 'asking') {
            // A ring that breathes.
            const breath = 0.5 + 0.5 * Math.sin(t * 3);
            cr.setLineWidth(3);
            cr.setSourceRGBA(r, g, b, 0.9 - 0.4 * breath);
            cr.arc(0, 0, base * (1.5 + 0.22 * breath), 0, 2 * Math.PI);
            cr.stroke();
        } else if (this._orbState === 'speaking') {
            // Waves going out.
            for (let i = 0; i < 3; i++) {
                const p = (t * 0.8 + i / 3) % 1;
                cr.setLineWidth(3 * (1 - p) + 0.5);
                cr.setSourceRGBA(r, g, b, 0.8 * (1 - p));
                cr.arc(0, 0, base * (1.1 + 0.85 * p), 0, 2 * Math.PI);
                cr.stroke();
            }
        } else {
            // A comet going round: two when it works.
            const heads = this._orbState === 'working' ? 2 : 1;
            for (let c = 0; c < heads; c++) {
                const head = t * 4.2 + c * Math.PI;
                for (let i = 0; i < 14; i++) {
                    cr.setLineWidth(5 - i * 0.28);
                    cr.setSourceRGBA(r, g, b, 0.95 * (1 - i / 14));
                    cr.arc(0, 0, base * 1.6, head - (i + 1) * 0.12, head - i * 0.12);
                    cr.stroke();
                }
            }
        }
        cr.$dispose();
    }

    // ── helpers ────────────────────────────────────────────────────

    _command(command) {
        if (command === 'toggle')
            command = this._state === 'paused' ? 'resume' : 'pause';
        this._dbus?.emit_signal('Command', new GLib.Variant('(s)', [command]));
    }

    _window(id) {
        return global.get_window_actors().map(a => a.meta_window).find(w => w.get_id() === id) ?? null;
    }

    /** A point or rectangle on screen: window-relative ones are moved by the window's buffer. */
    _place(m) {
        let x = m.x ?? 0, y = m.y ?? 0;
        if (m.window !== undefined && m.window !== null) {
            const w = this._window(m.window);
            if (!w)
                return null;
            const b = w.get_buffer_rect();
            x += b.x;
            y += b.y;
        }
        return {x, y, w: m.w ?? 0, h: m.h ?? 0};
    }

    _mark(m) {
        if (m.kind === 'outline') {
            const w = this._window(m.window);
            if (!w)
                return;
            const f = w.get_frame_rect();
            this._marks.add_child(new St.Widget({reactive: false, x: f.x - 3, y: f.y - 3, width: f.width + 6, height: f.height + 6, style: 'border: 3px solid rgba(255,95,31,0.8); border-radius: 10px;'}));
            return;
        }
        const p = this._place(m);
        if (!p)
            return;
        if (m.kind === 'box') {
            this._marks.add_child(new St.Widget({reactive: false, x: p.x - 3, y: p.y - 3, width: p.w + 6, height: p.h + 6, style: 'border: 3px solid #ff5f1f; border-radius: 6px; background-color: rgba(255,95,31,0.12);'}));
        } else if (m.kind === 'ring') {
            const cx = p.w ? p.x + p.w / 2 : p.x, cy = p.h ? p.y + p.h / 2 : p.y;
            this._marks.add_child(new St.Widget({reactive: false, x: Math.round(cx - 22), y: Math.round(cy - 22), width: 44, height: 44, style: 'border: 4px solid #ff5f1f; border-radius: 22px; background-color: rgba(255,95,31,0.25);'}));
        }
        if (m.text) {
            const label = new St.Label({text: m.text, reactive: false, style: 'background-color: #ff5f1f; color: white; font-weight: bold; border-radius: 6px; padding: 2px 8px;'});
            label.set_position(Math.round(p.x), Math.max(0, Math.round(p.y - 28)));
            this._marks.add_child(label);
        }
    }

    _ensureBar() {
        if (this._bar)
            return;
        this._bar = new PanelMenu.Button(0.0, 'Fry Live', false);
        const box = new St.BoxLayout({style: 'spacing: 2px;'});
        this._dot = new St.Widget({y_align: Clutter.ActorAlign.CENTER});
        this._label = new St.Label({text: 'Fry', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._dot);
        box.add_child(this._label);
        this._bar.add_child(box);
        this._next = new PopupMenu.PopupMenuItem('Waiting', {reactive: false});
        this._bar.menu.addMenuItem(this._next);
        this._bar.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._toggle = this._bar.menu.addAction('Pause', () => this._command('toggle'));
        this._bar.menu.addAction('Stop', () => this._command('stop'));
        this._bar.menu.addAction('Talk', () => this._command('talk'));
        this._cost = new PopupMenu.PopupMenuItem('', {reactive: false});
        this._bar.menu.addMenuItem(this._cost);
        Main.panel.addToStatusArea('fry-live', this._bar, 0, 'right');
    }
}
