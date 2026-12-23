#!/usr/bin/env python3
"""Fry Live's helper (Phase 8 §8): reads the accessibility tree, acts on it, injects input and
grabs frames, for a Fry process that talks to it in JSON lines on stdin and stdout.

It only reads, acts and waits. Everything that decides (what to show, what to hide, what needs
the user's approval) is done by Fry in TypeScript.

Backends for input and frames:
  portal  the XDG RemoteDesktop portal: the desktop asks the user first (the default).
  mutter  Mutter's own D-Bus API, with no dialog: only in a private session Fry started itself,
          named by FRY_LIVE_PRIVATE_SESSION.
"""

import base64
import io
import json
import os
import subprocess
import sys
import threading
import time

import gi

gi.require_version("Atspi", "2.0")
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import Atspi, GdkPixbuf, Gio, GLib  # noqa: E402

try:
    import cairo  # drawing on frames: blackout painting and the grid (§14.5)
except ImportError:  # pragma: no cover - frames are then plain
    cairo = None

VERSION = 2
SHELL_NAME = "dev.fry.Live.Shell"
SHELL_PATH = "/dev/fry/Live/Shell"
# Argument signatures of the overlay extension's methods (§14.2).
SHELL_METHODS = {"Version": ("()", "(s)"), "Windows": ("()", "(s)"), "Activate": ("(u)", "(b)"), "Show": ("(s)", None), "Status": ("(s)", None), "Ask": ("(ss)", None), "Answered": ("(s)", None), "Hide": ("(b)", None), "Clear": ("()", None), "Orb": ("(s)", None), "Record": ("(b)", None), "Marks": ("()", "(s)"), "State": ("()", "(s)")}
# A cached tree is used at most this long after it was read, even with no events (§14.5).
TREE_CACHE_S = 3.0
MAX_NODES = 2000
MAX_DEPTH = 40
TEXT_CHARS = 200
# Actions that only copy or select text: never offered as ways to press something.
NOISE_ACTIONS = {"clipboard.copy", "clipboard.cut", "clipboard.paste", "selection.delete", "selection.select-all", "link.copy", "link.open", "menu.popup"}
PRESS_ACTIONS = ("click", "press", "activate", "toggle", "jump", "default.activate")
STATES = {
    "focused": Atspi.StateType.FOCUSED,
    "checked": Atspi.StateType.CHECKED,
    "pressed": Atspi.StateType.PRESSED,
    "selected": Atspi.StateType.SELECTED,
    "expanded": Atspi.StateType.EXPANDED,
    "editable": Atspi.StateType.EDITABLE,
    "sensitive": Atspi.StateType.SENSITIVE,
    "active": Atspi.StateType.ACTIVE,
    "modal": Atspi.StateType.MODAL,
}
KEYSYMS = {
    "return": 0xFF0D, "enter": 0xFF0D, "tab": 0xFF09, "escape": 0xFF1B, "esc": 0xFF1B, "backspace": 0xFF08,
    "delete": 0xFFFF, "home": 0xFF50, "left": 0xFF51, "up": 0xFF52, "right": 0xFF53, "down": 0xFF54,
    "pageup": 0xFF55, "pagedown": 0xFF56, "end": 0xFF57, "insert": 0xFF63, "printscreen": 0xFF61, "plus": 0x2B, "minus": 0x2D, "space": 0x20, "menu": 0xFF67,
    "ctrl": 0xFFE3, "control": 0xFFE3, "shift": 0xFFE1, "alt": 0xFFE9, "super": 0xFFEB, "meta": 0xFFEB,
}
for _n in range(1, 13):
    KEYSYMS[f"f{_n}"] = 0xFFBE + _n - 1
BTN = {"left": 0x110, "right": 0x111, "middle": 0x112}

_out_lock = threading.Lock()


def send(obj):
    line = json.dumps(obj, separators=(",", ":"))
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def log(text):
    sys.stderr.write(f"fry-live-helper: {text}\n")
    sys.stderr.flush()


class Fail(Exception):
    """A request that cannot be done, said in words Fry can show."""


# ── the accessibility tree ──────────────────────────────────────────


def desktop_apps():
    desk = Atspi.get_desktop(0)
    out = []
    for i in range(desk.get_child_count()):
        try:
            app = desk.get_child_at_index(i)
            if app is not None:
                out.append(app)
        except GLib.Error:
            continue
    return out


def state_names(acc):
    try:
        ss = acc.get_state_set()
    except GLib.Error:
        return []
    return [name for name, st in STATES.items() if ss.contains(st)]


def shown(acc):
    try:
        ss = acc.get_state_set()
        return ss.contains(Atspi.StateType.SHOWING) or ss.contains(Atspi.StateType.VISIBLE)
    except GLib.Error:
        return False


def action_names(acc):
    iface = acc.get_action_iface()
    if iface is None:
        return []
    try:
        return [n for n in (action_name(iface, i) for i in range(Atspi.Action.get_n_actions(iface))) if n and n not in NOISE_ACTIONS]
    except GLib.Error:
        return []


def action_name(iface, i):
    # get_action_name is deprecated in favour of get_name, which older libatspi lacks.
    get = getattr(Atspi.Action, "get_name", None) or Atspi.Action.get_action_name
    return get(iface, i)


def windows_of(app):
    wins = []
    for i in range(app.get_child_count()):
        try:
            w = app.get_child_at_index(i)
        except GLib.Error:
            continue
        if w is None:
            continue
        try:
            wins.append({"title": w.get_name() or "", "role": w.get_role_name(), "active": "active" in state_names(w)})
        except GLib.Error:
            continue
    return wins


def find_app(name):
    want = name.lower()
    apps = desktop_apps()
    for app in apps:
        try:
            if (app.get_name() or "").lower() == want:
                return app
        except GLib.Error:
            continue
    for app in apps:
        try:
            if any((w["title"] or "").lower() == want for w in windows_of(app)):
                return app
        except GLib.Error:
            continue
    raise Fail(f'No running app is called "{name}".')


def node(acc, path, budget, depth):
    """One element and its shown children, as plain data."""
    budget[0] -= 1
    role = acc.get_role_name()
    out = {"path": path, "role": role, "name": acc.get_name() or ""}
    desc = acc.get_description()
    if desc:
        out["description"] = desc[:TEXT_CHARS]
    states = state_names(acc)
    if states:
        out["states"] = states
    actions = action_names(acc)
    if actions:
        out["actions"] = actions
    if role == "password text":
        out["password"] = True
    else:
        if acc.get_editable_text_iface() is not None:
            out["editable"] = True
        if acc.get_text_iface() is not None and role not in ("label", "frame", "window", "dialog"):
            try:
                n = Atspi.Text.get_character_count(acc)
                if n:
                    out["text"] = Atspi.Text.get_text(acc, 0, min(n, TEXT_CHARS))
                    if n > TEXT_CHARS:
                        out["textLength"] = n
            except GLib.Error:
                pass
        if acc.get_value_iface() is not None:
            try:
                out["value"] = Atspi.Value.get_current_value(acc)
            except GLib.Error:
                pass
    comp = acc.get_component_iface()
    if comp is not None:
        try:
            e = Atspi.Component.get_extents(acc, Atspi.CoordType.WINDOW)
            if e.width > 0 and e.height > 0 and e.x > -10000:
                out["bounds"] = [e.x, e.y, e.width, e.height]
        except GLib.Error:
            pass
    if depth < MAX_DEPTH:
        kids = []
        for i in range(acc.get_child_count()):
            if budget[0] <= 0:
                out["truncated"] = True
                break
            try:
                c = acc.get_child_at_index(i)
            except GLib.Error:
                continue
            if c is None or not shown(c):
                continue
            try:
                kids.append(node(c, path + [i], budget, depth + 1))
            except GLib.Error:
                continue
        if kids:
            out["children"] = kids
    return out


def resolve(app_name, path, role=None, name=None):
    """The element at a path, checked against the role and name Fry saw there."""
    acc = find_app(app_name)
    try:
        for i in path:
            acc = acc.get_child_at_index(i)
            if acc is None:
                break
    except GLib.Error:
        acc = None
    if acc is not None and (role is None or acc.get_role_name() == role) and (name is None or (acc.get_name() or "") == name):
        return acc
    raise Fail("That element is no longer there. Look again.")


def do_press(acc):
    iface = acc.get_action_iface()
    names = action_names(acc)
    for want in PRESS_ACTIONS:
        if want in names:
            idx = [action_name(iface, i) for i in range(Atspi.Action.get_n_actions(iface))].index(want)
            return Atspi.Action.do_action(iface, idx), want
    return False, None


# ── input and frames ────────────────────────────────────────────────


class Input:
    """A remote-desktop session with one screen-cast stream: keys, pointer and frames."""

    def __init__(self, bus):
        self.bus = bus
        self.started = False
        self.stream = None
        self.node = None
        self.fd = None
        self.width = None
        self.height = None
        self.last_injected = 0.0
        self.on_closed = None

    def mark(self):
        self.last_injected = time.monotonic()


class MutterInput(Input):
    """Mutter's API: only for a private session Fry started (no dialog)."""

    def start(self, _token=None):
        b = self.bus
        rd = b.call_sync("org.gnome.Mutter.RemoteDesktop", "/org/gnome/Mutter/RemoteDesktop", "org.gnome.Mutter.RemoteDesktop", "CreateSession", None, GLib.VariantType("(o)"), 0, 5000, None).unpack()[0]
        sid = b.call_sync("org.gnome.Mutter.RemoteDesktop", rd, "org.freedesktop.DBus.Properties", "Get", GLib.Variant("(ss)", ("org.gnome.Mutter.RemoteDesktop.Session", "SessionId")), GLib.VariantType("(v)"), 0, 5000, None).unpack()[0]
        sc = b.call_sync("org.gnome.Mutter.ScreenCast", "/org/gnome/Mutter/ScreenCast", "org.gnome.Mutter.ScreenCast", "CreateSession", GLib.Variant("(a{sv})", ({"remote-desktop-session-id": GLib.Variant("s", sid)},)), GLib.VariantType("(o)"), 0, 5000, None).unpack()[0]
        connector = primary_connector(b)
        stream = b.call_sync("org.gnome.Mutter.ScreenCast", sc, "org.gnome.Mutter.ScreenCast.Session", "RecordMonitor", GLib.Variant("(sa{sv})", (connector, {})), GLib.VariantType("(o)"), 0, 5000, None).unpack()[0]
        got = {}

        def added(_c, _s, _p, _i, _sig, params, *_):
            got["node"] = params.unpack()[0]

        sub = b.signal_subscribe("org.gnome.Mutter.ScreenCast", "org.gnome.Mutter.ScreenCast.Stream", "PipeWireStreamAdded", stream, None, 0, added)
        b.signal_subscribe("org.gnome.Mutter.RemoteDesktop", "org.gnome.Mutter.RemoteDesktop.Session", "Closed", rd, None, 0, lambda *a: self.on_closed and self.on_closed())
        b.call_sync("org.gnome.Mutter.RemoteDesktop", rd, "org.gnome.Mutter.RemoteDesktop.Session", "Start", None, None, 0, 5000, None)
        ctx = GLib.MainContext.default()
        end = time.monotonic() + 5
        while "node" not in got and time.monotonic() < end:
            ctx.iteration(False)
            time.sleep(0.005)
        b.signal_unsubscribe(sub)
        if "node" not in got:
            raise Fail("The screen cast did not start.")
        self.session, self.stream, self.node, self.started = rd, stream, got["node"], True
        return {}

    def _call(self, method, args):
        self.bus.call_sync("org.gnome.Mutter.RemoteDesktop", self.session, "org.gnome.Mutter.RemoteDesktop.Session", method, args, None, 0, 5000, None)

    def keysym(self, sym, down):
        self.mark()
        self._call("NotifyKeyboardKeysym", GLib.Variant("(ub)", (sym, down)))

    def motion(self, x, y):
        self.mark()
        self._call("NotifyPointerMotionAbsolute", GLib.Variant("(sdd)", (self.stream, float(x), float(y))))

    def button(self, code, down):
        self.mark()
        self._call("NotifyPointerButton", GLib.Variant("(ib)", (code, down)))

    def axis(self, dx, dy):
        self.mark()
        self._call("NotifyPointerAxisDiscrete", GLib.Variant("(ui)", (0 if dy else 1, int(dy or dx))))

    def stop(self):
        if self.started:
            try:
                self._call("Stop", None)
            except GLib.Error:
                pass
            self.started = False


class PortalInput(Input):
    """The XDG RemoteDesktop portal: GNOME shows its own dialog before anything is injected."""

    PORTAL = "org.freedesktop.portal.Desktop"
    PATH = "/org/freedesktop/portal/desktop"

    def _request(self, iface, method, args, options_index):
        token = f"fry{int(time.monotonic() * 1000) % 10**9}"
        sender = self.bus.get_unique_name()[1:].replace(".", "_")
        handle = f"/org/freedesktop/portal/desktop/request/{sender}/{token}"
        got = {}

        def resp(_c, _s, _p, _i, _sig, params, *_):
            got["r"] = params.unpack()

        sub = self.bus.signal_subscribe(self.PORTAL, "org.freedesktop.portal.Request", "Response", handle, None, 0, resp)
        unpacked = list(args)
        unpacked[options_index] = {**unpacked[options_index], "handle_token": GLib.Variant("s", token)}
        types = {"CreateSession": "(a{sv})", "SelectDevices": "(oa{sv})", "SelectSources": "(oa{sv})", "Start": "(osa{sv})"}[method]
        self.bus.call_sync(self.PORTAL, self.PATH, iface, method, GLib.Variant(types, tuple(unpacked)), GLib.VariantType("(o)"), 0, 30000, None)
        ctx = GLib.MainContext.default()
        # The user may take a while to answer the dialog.
        end = time.monotonic() + 120
        while "r" not in got and time.monotonic() < end:
            ctx.iteration(True)
        self.bus.signal_unsubscribe(sub)
        if "r" not in got:
            raise Fail("No answer to the screen-sharing dialog.")
        code, results = got["r"]
        if code != 0:
            raise Fail("Screen sharing was not allowed." if code == 1 else "The portal could not start screen sharing.")
        return results

    def start(self, restore_token=None):
        rd = "org.freedesktop.portal.RemoteDesktop"
        res = self._request(rd, "CreateSession", [{"session_handle_token": GLib.Variant("s", "frylive")}], 0)
        session = res["session_handle"]
        dev = {"types": GLib.Variant("u", 3), "persist_mode": GLib.Variant("u", 2)}
        if restore_token:
            dev["restore_token"] = GLib.Variant("s", restore_token)
        self._request(rd, "SelectDevices", [session, dev], 1)
        self._request("org.freedesktop.portal.ScreenCast", "SelectSources", [session, {"types": GLib.Variant("u", 1), "multiple": GLib.Variant("b", False), "cursor_mode": GLib.Variant("u", 2)}], 1)
        started = self._request(rd, "Start", [session, "", {}], 2)
        streams = started.get("streams") or []
        if not streams:
            raise Fail("The portal shared no screen.")
        self.node = streams[0][0]
        size = streams[0][1].get("size")
        if size:
            self.width, self.height = size
        fdlist = Gio.UnixFDList.new()
        ret, out_fds = self.bus.call_with_unix_fd_list_sync("org.freedesktop.portal.Desktop", self.PATH, "org.freedesktop.portal.ScreenCast", "OpenPipeWireRemote", GLib.Variant("(oa{sv})", (session, {})), GLib.VariantType("(h)"), 0, 5000, fdlist, None)
        self.fd = out_fds.get(ret.unpack()[0])
        self.bus.signal_subscribe(self.PORTAL, "org.freedesktop.portal.Session", "Closed", session, None, 0, lambda *a: self.on_closed and self.on_closed())
        self.session, self.stream, self.started = session, self.node, True
        token = started.get("restore_token")
        return {"restoreToken": token} if token else {}

    def _call(self, method, sig, args):
        self.bus.call_sync(self.PORTAL, self.PATH, "org.freedesktop.portal.RemoteDesktop", method, GLib.Variant(sig, (self.session, {}) + args), None, 0, 5000, None)

    def keysym(self, sym, down):
        self.mark()
        self._call("NotifyKeyboardKeysym", "(oa{sv}iu)", (sym, 1 if down else 0))

    def motion(self, x, y):
        self.mark()
        self._call("NotifyPointerMotionAbsolute", "(oa{sv}udd)", (self.stream, float(x), float(y)))

    def button(self, code, down):
        self.mark()
        self._call("NotifyPointerButton", "(oa{sv}iu)", (code, 1 if down else 0))

    def axis(self, dx, dy):
        self.mark()
        self._call("NotifyPointerAxisDiscrete", "(oa{sv}ui)", (0 if dy else 1, int(dy or dx)))

    def stop(self):
        if self.started:
            try:
                self.bus.call_sync(self.PORTAL, self.session, "org.freedesktop.portal.Session", "Close", None, None, 0, 2000, None)
            except GLib.Error:
                pass
            self.started = False


def primary_connector(bus):
    try:
        res = bus.call_sync("org.gnome.Mutter.DisplayConfig", "/org/gnome/Mutter/DisplayConfig", "org.gnome.Mutter.DisplayConfig", "GetCurrentState", None, None, 0, 5000, None).unpack()
        monitors = res[1]
        if monitors:
            return monitors[0][0][0]
    except GLib.Error:
        pass
    return "Meta-0"


def parse_combo(combo):
    keys = []
    for part in combo.replace(" ", "").split("+"):
        low = part.lower()
        if low in KEYSYMS:
            keys.append(KEYSYMS[low])
        elif len(part) == 1:
            keys.append(char_keysym(part))
        else:
            raise Fail(f'"{part}" is not a key Fry knows.')
    return keys


def char_keysym(ch):
    cp = ord(ch)
    if ch == "\n":
        return KEYSYMS["return"]
    if ch == "\t":
        return KEYSYMS["tab"]
    return cp if 0x20 <= cp <= 0xFF else 0x01000000 + cp


# ── voice (§14.3) ──────────────────────────────────────────────────

RATE = 16000
# 40 ms of sound, in bytes.
PIECE = RATE * 2 * 40 // 1000


class Voice:
    """Listens: audio to 16 kHz mono, voice detection by webrtcdsp, cut into utterances.
    An utterance starts at the first voiced frame, keeps preRollMs from before it, and ends after
    endSilenceMs without voice. Audio stays in memory and goes to Fry once, as a WAV."""

    def __init__(self, p):
        gi.require_version("Gst", "1.0")
        from gi.repository import Gst

        self.Gst = Gst
        Gst.init(None)
        source = p.get("source") or "default"
        if source == "default":
            src = "autoaudiosrc"
        elif source.startswith("file:"):
            # Played in real time, so a file stands in for a microphone.
            src = f"filesrc name=file ! wavparse ! audioconvert ! audioresample ! audio/x-raw,rate={RATE},channels=1,format=S16LE ! identity sync=true"
        else:
            raise Fail(f"Unknown audio source {source}.")
        likelihood = p.get("likelihood", "low")
        desc = (
            f"{src} ! audioconvert ! audioresample ! audio/x-raw,rate={RATE},channels=1,format=S16LE ! "
            f"webrtcdsp name=dsp echo-cancel=false noise-suppression=false gain-control=false high-pass-filter=true voice-detection=true voice-detection-likelihood={likelihood} ! "
            "appsink name=sink emit-signals=true sync=false max-buffers=50 drop=true"
        )
        self.pipeline = Gst.parse_launch(desc)
        if source.startswith("file:"):
            # A property, not part of the description: no quoting rules for the path.
            self.pipeline.get_by_name("file").set_property("location", source[5:])
        self.preroll_ms = int(p.get("preRollMs", 300))
        self.preroll = int(RATE * 2 * self.preroll_ms / 1000)
        self.end_ms = int(p.get("endSilenceMs", 600))
        self.min_ms = int(p.get("minMs", 250))
        self.max_ms = int(p.get("maxMs", 30000))
        # The start of an utterance, sent while it goes on: Fry's name is heard before the end.
        self.partial_ms = int(p.get("partialMs", 0))
        self.partial_sent = True
        self.lock = threading.Lock()
        self.ring = bytearray()
        self.utterance = None
        self.started_at = 0.0
        self.end_timer = None
        self.voiced = False
        self.muted = False
        # Sound for a listener elsewhere, in pieces of 40 ms.
        self.streaming = False
        self.piece = bytearray()
        self.pipeline.get_by_name("sink").connect("new-sample", self._sample)
        bus = self.pipeline.get_bus()
        bus.add_signal_watch()
        bus.connect("message", self._message)
        if self.pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise Fail("The microphone could not be opened.")

    def _sample(self, sink):
        sample = sink.emit("pull-sample")
        buf = sample.get_buffer()
        ok, info = buf.map(self.Gst.MapFlags.READ)
        if not ok:
            return self.Gst.FlowReturn.OK
        data = bytes(info.data)
        buf.unmap(info)
        with self.lock:
            if self.streaming:
                self.piece += data
                if len(self.piece) >= PIECE:
                    self._piece()
            self.ring += data
            # While Fry speaks more is kept: somebody may speak over it, and is noticed a little later.
            keep = RATE * 2 if self.muted else self.preroll
            if len(self.ring) > keep:
                del self.ring[: len(self.ring) - keep]
            if self.muted:
                return self.Gst.FlowReturn.OK
            if self.utterance is not None:
                self.utterance += data
                if not self.partial_sent and len(self.utterance) >= RATE * 2 * self.partial_ms / 1000:
                    self.partial_sent = True
                    GLib.idle_add(self._partial, bytes(self.utterance))
                if len(self.utterance) > RATE * 2 * self.max_ms / 1000:
                    GLib.idle_add(self._finish)
        return self.Gst.FlowReturn.OK

    def _piece(self):
        send({"event": "sound", "pcm": base64.b64encode(bytes(self.piece)).decode()})
        self.piece.clear()

    def stream(self, on, back_ms):
        with self.lock:
            if on and not self.streaming:
                # What is being said now, from its start; else a little of what was heard before.
                back = int(RATE * back_ms / 1000) * 2
                before = self.utterance if self.utterance is not None else self.ring[len(self.ring) - min(back, len(self.ring)) :]
                self.piece = bytearray(before)
                if self.piece:
                    self._piece()
            self.streaming = on

    def _message(self, _bus, msg):
        Gst = self.Gst
        if msg.type == Gst.MessageType.ELEMENT:
            st = msg.get_structure()
            if st and st.get_name() == "voice-activity":
                self.voiced = bool(st.get_value("stream-has-voice"))
            if st and st.get_name() == "voice-activity" and not self.muted:
                if st.get_value("stream-has-voice"):
                    self._voice()
                elif self.utterance is not None and self.end_timer is None:
                    self.end_timer = GLib.timeout_add(self.end_ms, self._finish)
        elif msg.type == Gst.MessageType.EOS:
            self._finish()
            send({"event": "listen-ended"})
        elif msg.type == Gst.MessageType.ERROR:
            err, _ = msg.parse_error()
            send({"event": "listen-ended", "error": err.message})

    def _voice(self):
        if self.end_timer is not None:
            GLib.source_remove(self.end_timer)
            self.end_timer = None
        with self.lock:
            if self.utterance is None:
                self.utterance = bytearray(self.ring)
                self.started_at = time.monotonic()
                self.partial_sent = self.partial_ms <= 0
                send({"event": "speech-start"})

    def _finish(self):
        if self.end_timer is not None:
            GLib.source_remove(self.end_timer)
            self.end_timer = None
        with self.lock:
            data, self.utterance = self.utterance, None
        if data is None:
            return False
        ms = len(data) * 1000 // (RATE * 2)
        if ms - self.end_ms - self.preroll_ms < self.min_ms:
            send({"event": "speech-dropped", "ms": ms})
            return False
        send({"event": "speech-end", "ms": ms, "wav": self._wav(data)})
        return False

    def _partial(self, data):
        if not self.muted:
            send({"event": "speech-partial", "ms": len(data) * 1000 // (RATE * 2), "wav": self._wav(data)})
        return False

    def _wav(self, data):
        import wave

        out = io.BytesIO()
        with wave.open(out, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(bytes(data))
        return base64.b64encode(out.getvalue()).decode()

    def mute(self, on, keep_ms=0):
        with self.lock:
            self.muted = on
            keep = int(RATE * keep_ms / 1000) * 2
            if on or not keep:
                self.ring.clear()
            if on:
                self.utterance = None
            elif keep:
                # The user is speaking over Fry already.
                self.utterance = bytearray(self.ring[-keep:])
                self.started_at = time.monotonic()
                self.partial_sent = True
                send({"event": "speech-start"})
        if not on and keep_ms:
            # The detector tells only changes: when they have finished by now, it says nothing more.
            GLib.idle_add(self._until_quiet)

    def _until_quiet(self):
        if self.utterance is not None and self.end_timer is None and not self.voiced:
            self.end_timer = GLib.timeout_add(self.end_ms, self._finish)
        return False

    def stop(self):
        self.pipeline.set_state(self.Gst.State.NULL)


class Player:
    """Plays what it is given, one piece after another, until it is told to stop."""

    def __init__(self, rate):
        gi.require_version("Gst", "1.0")
        from gi.repository import Gst

        self.Gst = Gst
        Gst.init(None)
        self.rate = rate
        # Tests play into nothing, in the time it would take.
        sink = os.environ.get("FRY_LIVE_SINK") or "autoaudiosink"
        self.pipeline = Gst.parse_launch(f"appsrc name=in format=time is-live=true do-timestamp=false caps=audio/x-raw,format=S16LE,rate={rate},channels=1,layout=interleaved ! audioconvert ! audioresample ! {sink}")
        self.src = self.pipeline.get_by_name("in")
        self.at = 0
        self.timer = None
        if self.pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise Fail("Sound could not be played.")
        self.started = time.monotonic()

    def _now(self):
        clock, base = self.pipeline.get_clock(), self.pipeline.get_base_time()
        return max(0, clock.get_time() - base) if clock and base else int((time.monotonic() - self.started) * 1e9)

    def play(self, data):
        # After a pause the next piece begins now, not in the past.
        begin = max(self.at, self._now() + 30_000_000)
        length = len(data) // 2 * 1_000_000_000 // self.rate
        buf = self.Gst.Buffer.new_wrapped(data)
        buf.pts, buf.duration = begin, length
        self.at = begin + length
        self.src.emit("push-buffer", buf)
        if self.timer is not None:
            GLib.source_remove(self.timer)
        self.timer = GLib.timeout_add(max(1, (self.at - self._now()) // 1_000_000 + 20), self._played)

    def _played(self):
        self.timer = None
        send({"event": "played"})
        return False

    def stop(self):
        if self.timer is not None:
            GLib.source_remove(self.timer)
            self.timer = None
        self.pipeline.set_state(self.Gst.State.NULL)


# ── the helper ──────────────────────────────────────────────────────


class Helper:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        private = os.environ.get("FRY_LIVE_PRIVATE_SESSION")
        # Mutter's API needs no dialog, so it is used only on a session Fry started itself.
        self.backend = "mutter" if private and private == os.environ.get("DBUS_SESSION_BUS_ADDRESS") else "portal"
        self.input = None
        self.events = {}
        self.listener = None
        self.watching = False
        self.polling = False
        self.last_idle = None
        self.trees = {}
        self.voice = None
        self.player = None
        # Commands and answers from the overlay extension, whenever it is there.
        for signal in ("Command", "Answer", "Pressed"):
            self.bus.signal_subscribe(SHELL_NAME, SHELL_NAME, signal, SHELL_PATH, None, Gio.DBusSignalFlags.NONE, self._on_shell, None)

    def _on_shell(self, _conn, _sender, _path, _iface, signal, params, *_):
        args = params.unpack()
        if signal == "Command":
            send({"event": "shell-command", "command": args[0]})
        elif signal == "Answer":
            send({"event": "shell-answer", "id": args[0], "decision": args[1]})
        elif signal == "Pressed":
            try:
                self._pressed(json.loads(args[0]))
            except (GLib.Error, ValueError) as e:
                send({"event": "user-click", "app": "", "window": "", "button": "left", "x": 0, "y": 0, "chain": [], "problem": str(e)[:200]})

    def _pressed(self, p):
        """Say what the user pressed: the element at that place, and what it is in."""
        for app in desktop_apps():
            try:
                if app.get_process_id() == p["pid"]:
                    break
            except GLib.Error:
                continue
        else:
            return
        px, py = p["x"], p["y"]
        best = None
        for i in range(app.get_child_count()):
            top = app.get_child_at_index(i)
            if top is None or top.get_component_iface() is None:
                continue
            t = Atspi.Component.get_extents(top, Atspi.CoordType.WINDOW)
            if t.width <= 0 or t.height <= 0:
                continue
            for rect in (p["frame"], p["buffer"]):
                off = abs(rect[2] - t.width) + abs(rect[3] - t.height)
                if not p["popup"] and (top.get_name() or "") != p["title"]:
                    off += 1000
                if best is None or off < best[0]:
                    best = (off, i, top, rect, t)
        chain = []
        window = p["title"]
        entry = self._menu_entry(app) if p["popup"] else None
        if entry is not None or best is not None:
            _off, index, top, rect, t = best
            x, y = int(px - rect[0] + t.x), int(py - rect[1] + t.y)
            acc = entry or top
            # Most toolkits answer with the next level only.
            for _ in range(0 if entry is not None else MAX_DEPTH):
                # A closed menu keeps its entries, and where they were.
                if acc.get_role_name() == "menu":
                    break
                inner = self._below(acc, x, y)
                if inner is None or inner == acc:
                    break
                acc = inner
            while acc is not None and acc != app and len(chain) < 24:
                role = acc.get_role_name()
                if role == "application":
                    break
                password = role == "password text"
                chain.append({"role": role, "name": "" if password else (acc.get_name() or ""), "path": self._path(acc, app), **({"password": True} if password else {})})
                acc = acc.get_parent()
        send({"event": "user-click", "app": app.get_name() or "", "window": window, "button": p["button"], "x": px, "y": py, "chain": chain})

    def _below(self, acc, x, y):
        """What an element shows at a place. Closed menus keep their entries and old places."""
        try:
            if acc.get_component_iface() is None:
                return None
            inner = Atspi.Component.get_accessible_at_point(acc, x, y, Atspi.CoordType.WINDOW)
            if inner is None or inner == acc or inner.get_state_set().contains(Atspi.StateType.SHOWING):
                return inner
            for i in range(min(acc.get_child_count(), 300)):
                child = acc.get_child_at_index(i)
                if child is None or child.get_component_iface() is None or not child.get_state_set().contains(Atspi.StateType.SHOWING):
                    continue
                r = Atspi.Component.get_extents(child, Atspi.CoordType.WINDOW)
                if r.x <= x < r.x + r.width and r.y <= y < r.y + r.height:
                    return child
        except GLib.Error:
            pass
        return None

    def _path(self, acc, app):
        path = []
        while acc is not None and acc != app and len(path) < MAX_DEPTH + 2:
            parent = acc.get_parent()
            if parent is None:
                break
            i = acc.get_index_in_parent()
            # Some toolkits count without the title bar, or do not say.
            if i < 0 or parent.get_child_at_index(i) != acc:
                i = next((n for n in range(min(parent.get_child_count(), 500)) if parent.get_child_at_index(n) == acc), -1)
            path.append(i)
            acc = parent
        return list(reversed(path))

    def _menu_entry(self, app):
        """The entry of an open menu below the pointer: menus are windows of their own, which say
        no place on Wayland, but the entry that is pointed at is marked."""
        found, budget = None, [1500]

        def walk(acc, depth):
            nonlocal found
            budget[0] -= 1
            if budget[0] < 0 or depth > MAX_DEPTH:
                return
            role = acc.get_role_name()
            if role in ("text", "terminal", "table", "tree table", "list box", "document web"):
                return
            if (role == "menu" or role.endswith("menu item")) and acc.get_state_set().contains(Atspi.StateType.SELECTED):
                found = acc
            for i in range(acc.get_child_count()):
                child = acc.get_child_at_index(i)
                if child is not None:
                    walk(child, depth + 1)

        try:
            walk(app, 0)
        except GLib.Error:
            pass
        return found

    def shell_present(self):
        try:
            res = self.bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "NameHasOwner", GLib.Variant("(s)", (SHELL_NAME,)), GLib.VariantType("(b)"), 0, 1000, None)
            return res.unpack()[0]
        except GLib.Error:
            return False

    def shell_call(self, method, args=()):
        sig, ret = SHELL_METHODS[method]
        params = GLib.Variant(sig, tuple(args)) if sig != "()" else None
        res = self.bus.call_sync(SHELL_NAME, SHELL_PATH, SHELL_NAME, method, params, GLib.VariantType(ret) if ret else None, 0, 3000, None)
        return res.unpack()[0] if ret else None

    # The quiet time of an app: the last accessibility event from it.
    def _on_event(self, event):
        # event.sender is the app, already known locally; asking the source for its application
        # is a blocking call per event and stalls everything else.
        try:
            sender = getattr(event, "sender", None)
            name = (sender.get_name() or "").lower() if sender is not None else ""
        except Exception:
            name = ""
        if not name:
            return
        self.events[name] = (time.monotonic(), self.events.get(name, (0, 0))[1] + 1)

    def ensure_listener(self):
        if self.listener is None:
            self.listener = Atspi.EventListener.new(self._on_event)
            for kind in ("object:children-changed", "object:state-changed", "object:text-changed", "object:property-change:accessible-name", "object:property-change:accessible-value", "object:property-change:accessible-description", "object:value-changed", "object:selection-changed", "object:bounds-changed", "window:activate", "window:create", "window:destroy"):
                self.listener.register(kind)

    def handle(self, method, p):
        fn = getattr(self, "m_" + method, None)
        if fn is None:
            raise Fail(f"Unknown method {method}.")
        return fn(p)

    def m_hello(self, _p):
        self.ensure_listener()
        shell = None
        if self.shell_present():
            try:
                shell = self.shell_call("Version")
            except GLib.Error:
                shell = None
        return {"version": VERSION, "backend": self.backend, "apps": len(desktop_apps()), **({"shell": shell} if shell else {})}

    def m_shell(self, p):
        """Call the overlay extension: {method, args}. Fails when it is not there."""
        method = p.get("method")
        if method not in SHELL_METHODS:
            raise Fail(f"Unknown overlay method {method}.")
        if not self.shell_present():
            raise Fail("The overlay extension is not running.")
        result = self.shell_call(method, p.get("args") or [])
        if method == "Windows":
            return {"windows": json.loads(result)}
        return {"result": result}

    def m_bounds(self, p):
        """Where an element is, relative to its window (Wayland gives no more), and its window."""
        acc = resolve(p["app"], p["path"], p.get("role"), p.get("name"))
        comp = acc.get_component_iface()
        if comp is None:
            return {"bounds": None}
        r = Atspi.Component.get_extents(acc, Atspi.CoordType.WINDOW)
        # The top-level window's own size says what the coordinates are relative to: GTK 3
        # counts from the surface with its shadow, GTK 4 from the visible frame.
        top = acc
        while True:
            parent = top.get_parent()
            if parent is None or parent.get_role_name() == "application":
                break
            top = parent
        tw = None
        if top.get_component_iface() is not None:
            t = Atspi.Component.get_extents(top, Atspi.CoordType.WINDOW)
            tw = [t.width, t.height]
        return {"bounds": [r.x, r.y, r.width, r.height], **({"window": tw} if tw else {})}

    def m_apps(self, _p):
        out = []
        for app in desktop_apps():
            try:
                name = app.get_name() or ""
                if not name:
                    continue
                out.append({"name": name, "pid": app.get_process_id(), "windows": windows_of(app)})
            except GLib.Error:
                continue
        return out

    def m_tree(self, p):
        self.ensure_listener()
        app = find_app(p["app"])
        key = (app.get_name() or "").lower()
        count = self.events.get(key, (0, 0))[1]
        cached = self.trees.get(key)
        # No accessibility event from the app since the last read, and that read is recent: the
        # tree is the same, so it is not walked again.
        if p.get("cache", True) and cached and cached[0] == count and time.monotonic() - cached[1] < TREE_CACHE_S and cached[2].get("maxNodes") == p.get("maxNodes"):
            return {**cached[2]["tree"], "cached": True}
        budget = [int(p.get("maxNodes", MAX_NODES))]
        root = node(app, [], budget, 0)
        tree = {"app": app.get_name(), "pid": app.get_process_id(), "root": root, "truncated": budget[0] <= 0}
        self.trees[key] = (count, time.monotonic(), {"tree": tree, "maxNodes": p.get("maxNodes")})
        return tree

    def m_act(self, p):
        acc = resolve(p["app"], p["path"], p.get("role"), p.get("name"))
        action = p["action"]
        if acc.get_role_name() == "password text" and action in ("set", "type", "read"):
            raise Fail("That is a password field: Fry does not read or type passwords. Ask the user to type it.")
        if action == "click":
            ok, used = do_press(acc)
            if not ok:
                raise Fail("That element cannot be pressed through accessibility.")
            return {"ok": True, "via": used}
        if action == "set":
            ed = acc.get_editable_text_iface()
            if ed is None:
                raise Fail("That element does not take text.")
            ok = Atspi.EditableText.set_text_contents(acc, p.get("text", ""))
            return {"ok": bool(ok)}
        if action == "focus":
            comp = acc.get_component_iface()
            return {"ok": bool(comp and Atspi.Component.grab_focus(acc))}
        if action == "toggle":
            want = p.get("on")
            ss = state_names(acc)
            now = "checked" in ss or "pressed" in ss
            if want is not None and bool(want) == now:
                return {"ok": True, "changed": False}
            ok, used = do_press(acc)
            if not ok:
                raise Fail("That element cannot be toggled through accessibility.")
            return {"ok": True, "changed": True, "via": used}
        if action == "select":
            parent = acc.get_parent()
            sel = parent.get_selection_iface() if parent is not None else None
            if sel is not None and Atspi.Selection.select_child(parent, acc.get_index_in_parent()):
                return {"ok": True, "via": "selection"}
            ok, used = do_press(acc)
            if not ok:
                raise Fail("That element cannot be selected through accessibility.")
            return {"ok": True, "via": used}
        if action == "scroll":
            comp = acc.get_component_iface()
            ok = bool(comp and Atspi.Component.scroll_to(acc, Atspi.ScrollType.ANYWHERE))
            return {"ok": ok}
        if action == "read":
            text = ""
            if acc.get_text_iface() is not None:
                text = Atspi.Text.get_text(acc, 0, min(Atspi.Text.get_character_count(acc), 20000))
            out = {"ok": True, "name": acc.get_name() or "", "text": text}
            if acc.get_value_iface() is not None:
                out["value"] = Atspi.Value.get_current_value(acc)
            return out
        raise Fail(f"Unknown action {action}.")

    def need_input(self):
        if self.input is None or not self.input.started:
            raise Fail("Input is not started.")
        return self.input

    def m_start_input(self, p):
        if self.input and self.input.started:
            return {}
        self.input = MutterInput(self.bus) if self.backend == "mutter" else PortalInput(self.bus)
        self.input.on_closed = lambda: send({"event": "input-ended"})
        res = self.input.start(p.get("restoreToken"))
        self.start_watching()
        return res

    def start_watching(self):
        self.watching = True
        self.last_idle = None
        if not self.polling:
            self.polling = True
            GLib.timeout_add(50, self._poll_idle)

    def m_keys(self, p):
        inp = self.need_input()
        if "combo" in p:
            syms = parse_combo(p["combo"])
            # repeat: hold the modifiers and tap the last key that many times (alt+Tab twice).
            mods, last = syms[:-1], syms[-1]
            for s in mods:
                inp.keysym(s, True)
            for i in range(max(1, int(p.get("repeat", 1)))):
                inp.keysym(last, True)
                inp.keysym(last, False)
                if i:
                    time.sleep(0.03)
            for s in reversed(mods):
                inp.keysym(s, False)
        else:
            for ch in p.get("text", ""):
                s = char_keysym(ch)
                inp.keysym(s, True)
                inp.keysym(s, False)
        return {"ok": True}

    def m_pointer(self, p):
        inp = self.need_input()
        # Pointer barriers (GNOME's hot corner) clamp a move that crosses them to one axis; the
        # second move starts past them and lands.
        inp.motion(p["x"], p["y"])
        if not getattr(inp, "pointed", False):
            # Where no mouse was before, apps learn of one only now. Without a moment for that,
            # the first press is lost.
            inp.pointed = True
            time.sleep(0.25)
        inp.motion(p["x"], p["y"])
        if p.get("button"):
            code = BTN.get(p["button"], BTN["left"])
            # Short gaps, as a hand makes: the compositor picks the surface under the pointer
            # first, and toolkits see a press and a release, not one instant.
            time.sleep(0.03)
            for i in range(2 if p.get("double") else 1):
                if i:
                    time.sleep(0.06)
                inp.button(code, True)
                time.sleep(0.03)
                inp.button(code, False)
        if p.get("drag"):
            self.drag(inp, (p["x"], p["y"]), (p["toX"], p["toY"]))
        if p.get("scroll"):
            inp.axis(0, int(p["scroll"]))
        return {"ok": True}

    def drag(self, inp, start, end):
        """Hold the button and move, in steps: toolkits begin a drag only after some way, and look
        at what is below at each step."""
        time.sleep(0.05)
        inp.button(BTN["left"], True)
        try:
            time.sleep(0.12)
            steps = max(12, min(40, int(max(abs(end[0] - start[0]), abs(end[1] - start[1])) / 15)))
            for i in range(1, steps + 1):
                inp.motion(start[0] + (end[0] - start[0]) * i / steps, start[1] + (end[1] - start[1]) * i / steps)
                time.sleep(0.012)
            # Once more on the spot: some lists only then say where it would go.
            time.sleep(0.08)
            inp.motion(end[0] + 1, end[1])
            time.sleep(0.12)
            inp.motion(end[0], end[1])
            time.sleep(0.05)
        finally:
            inp.button(BTN["left"], False)

    def m_frame(self, p):
        inp = self.need_input()
        args = ["gst-launch-1.0", "-q", "pipewiresrc", f"path={inp.node}", "num-buffers=1", "always-copy=true"]
        fds = ()
        if inp.fd is not None:
            args.insert(3, f"fd={inp.fd}")
            fds = (inp.fd,)
        args += ["!", "videoconvert", "!", "pngenc", "!", "fdsink", "fd=1"]
        # Fry's own marks are not part of what the model should see.
        shell = self.shell_present() and not p.get("keepOverlay")
        if shell:
            try:
                self.shell_call("Hide", (True,))
                time.sleep(0.05)
            except GLib.Error:
                shell = False
        try:
            r = subprocess.run(args, capture_output=True, timeout=10, pass_fds=fds)
        finally:
            if shell:
                try:
                    self.shell_call("Hide", (False,))
                except GLib.Error:
                    pass
        if r.returncode != 0 or not r.stdout:
            raise Fail(f"No frame: {r.stderr.decode(errors='replace')[-300:] or 'the screen cast gave nothing'}")
        paint = p.get("paint") or []
        if paint or p.get("grid"):
            if cairo is None:
                raise Fail("Painting frames needs pycairo (python3-cairo).")
            return self._drawn_frame(r.stdout, paint, bool(p.get("grid")), int(p.get("maxWidth", 1280)))
        loader = GdkPixbuf.PixbufLoader.new_with_type("png")
        loader.write(r.stdout)
        loader.close()
        pix = loader.get_pixbuf()
        w, h = pix.get_width(), pix.get_height()
        max_w = int(p.get("maxWidth", 1280))
        if w > max_w:
            nh = max(1, round(h * max_w / w))
            pix = pix.scale_simple(max_w, nh, GdkPixbuf.InterpType.BILINEAR)
        ok, buf = pix.save_to_bufferv("png", [], [])
        return {"png": base64.b64encode(buf).decode(), "width": pix.get_width(), "height": pix.get_height(), "screenWidth": w, "screenHeight": h}

    def _drawn_frame(self, png, paint, grid, max_w):
        """Paint rectangles out (blacked-out windows, in screen pixels), scale, and draw a grid."""
        src = cairo.ImageSurface.create_from_png(io.BytesIO(png))
        w, h = src.get_width(), src.get_height()
        ctx = cairo.Context(src)
        for x, y, rw, rh in paint:
            ctx.set_source_rgb(0.08, 0.08, 0.08)
            ctx.rectangle(x, y, rw, rh)
            ctx.fill()
            ctx.set_source_rgb(0.9, 0.9, 0.9)
            ctx.select_font_face("sans-serif", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
            ctx.set_font_size(16)
            ctx.move_to(x + 12, y + 28)
            ctx.show_text("hidden by Fry (blackout)")
        scale = min(1.0, max_w / w)
        nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
        dst = cairo.ImageSurface(cairo.FORMAT_RGB24, nw, nh)
        c = cairo.Context(dst)
        c.scale(scale, scale)
        c.set_source_surface(src, 0, 0)
        c.get_source().set_filter(cairo.FILTER_GOOD)
        c.paint()
        if grid:
            c = cairo.Context(dst)
            c.set_line_width(1)
            c.select_font_face("monospace", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
            c.set_font_size(11)
            for gx in range(0, nw, 100):
                c.set_source_rgba(1, 0.37, 0.12, 0.55)
                c.move_to(gx + 0.5, 0)
                c.line_to(gx + 0.5, nh)
                c.stroke()
            for gy in range(0, nh, 100):
                c.set_source_rgba(1, 0.37, 0.12, 0.55)
                c.move_to(0, gy + 0.5)
                c.line_to(nw, gy + 0.5)
                c.stroke()
            for gx in range(0, nw, 100):
                for gy in range(0, nh, 100):
                    label = f"{gx},{gy}"
                    c.set_source_rgba(0, 0, 0, 0.7)
                    c.rectangle(gx + 2, gy + 2, 7 * len(label) + 4, 14)
                    c.fill()
                    c.set_source_rgb(1, 0.8, 0.6)
                    c.move_to(gx + 4, gy + 13)
                    c.show_text(label)
        out = io.BytesIO()
        dst.write_to_png(out)
        return {"png": base64.b64encode(out.getvalue()).decode(), "width": nw, "height": nh, "screenWidth": w, "screenHeight": h, **({"grid": 100} if grid else {})}

    def m_open_app(self, p):
        want = p["name"].lower()
        best = None
        for info in Gio.AppInfo.get_all():
            names = {(info.get_name() or "").lower(), (info.get_display_name() or "").lower(), (info.get_id() or "").lower().removesuffix(".desktop")}
            if want in names:
                best = info
                break
            if best is None and any(want in n for n in names if n):
                best = info
        if best is None:
            raise Fail(f'No installed app is called "{p["name"]}".')
        ctx = Gio.AppLaunchContext()
        best.launch([], ctx)
        return {"ok": True, "desktopId": best.get_id(), "name": best.get_display_name()}

    def m_locked(self, _p):
        try:
            res = self.bus.call_sync("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver", "org.gnome.ScreenSaver", "GetActive", None, GLib.VariantType("(b)"), 0, 2000, None)
            return {"locked": res.unpack()[0]}
        except GLib.Error:
            return {"locked": False, "unknown": True}

    def m_watch(self, p):
        # From the start of live control, not only once Fry injects input: pressing through
        # accessibility leaves the idle time alone, so any reset then is the user (Phase 9 §5).
        if p.get("on", True):
            self.start_watching()
        else:
            self.watching = False
        return {"ok": True}

    def m_record(self, p):
        """Say what the user presses, while they show Fry how something is done. Only presses:
        Wayland tells nobody else's keys, and Fry would not ask."""
        on = bool(p.get("on", True))
        if on and not self.shell_present():
            raise Fail("Watching what you do needs Fry's overlay on this desktop: fry live --install-overlay, then log out and in once.")
        try:
            self.shell_call("Record", [on])
        except GLib.Error:
            if on:
                raise Fail("Fry's overlay on this desktop is an older one, which cannot watch: fry live --install-overlay, then log out and in once.")
        return {"ok": True, "keys": False}

    def m_listen(self, p):
        if self.voice is not None:
            self.voice.stop()
        self.voice = Voice(p)
        return {"ok": True}

    def m_unlisten(self, _p):
        if self.voice is not None:
            self.voice.stop()
            self.voice = None
        return {"ok": True}

    def m_mute(self, p):
        if self.voice:
            self.voice.mute(bool(p.get("on", True)), int(p.get("keepMs", 0)))
        return {"ok": True}

    def m_stream(self, p):
        if self.voice is None:
            raise Fail("Fry is not listening.")
        self.voice.stream(bool(p.get("on", True)), int(p.get("backMs", 0)))
        return {"ok": True}

    def m_play(self, p):
        rate = int(p["rate"])
        if self.player is not None and self.player.rate != rate:
            self.player.stop()
            self.player = None
        if self.player is None:
            self.player = Player(rate)
        self.player.play(base64.b64decode(p["pcm"]))
        return {"ok": True}

    def m_hush(self, _p):
        if self.player is not None:
            self.player.stop()
            self.player = None
        return {"ok": True}

    def m_stop(self, _p):
        if self.voice is not None:
            self.voice.stop()
        if self.player is not None:
            self.player.stop()
        if self.input:
            self.input.stop()
        GLib.idle_add(lambda: loop.quit())
        return {"ok": True}

    def settle(self, rid, p):
        """Reply once the app has gone quiet: no accessibility events for quietMs after its first
        one. Some toolkits (GTK 4) act a moment after the call returns, so an app that has said
        nothing yet gets firstMs to start. maxMs bounds it all."""
        self.ensure_listener()
        name = p["app"].lower()
        quiet = p.get("quietMs", 120) / 1000
        first = p.get("firstMs", 400) / 1000
        start = time.monotonic()
        deadline = start + p.get("maxMs", 1500) / 1000
        before = self.events.get(name, (0, 0))[1]

        def check():
            now = time.monotonic()
            last, count = self.events.get(name, (0, 0))
            heard = count > before
            if (heard and now - last >= quiet) or (not heard and now - start >= first) or now >= deadline:
                send({"id": rid, "result": {"settled": now < deadline, "events": self.events.get(name, (0, 0))[1] - before, "ms": round((now - start) * 1000)}})
                return False
            return True

        GLib.timeout_add(20, check)

    def _idle_ms(self):
        """Milliseconds since the last input: GNOME's idle monitor, else the freedesktop screen
        saver's session idle time (KDE and others, §14.5). None when neither answers."""
        try:
            return self.bus.call_sync("org.gnome.Mutter.IdleMonitor", "/org/gnome/Mutter/IdleMonitor/Core", "org.gnome.Mutter.IdleMonitor", "GetIdletime", None, GLib.VariantType("(t)"), 0, 1000, None).unpack()[0]
        except GLib.Error:
            pass
        try:
            return self.bus.call_sync("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver", "org.freedesktop.ScreenSaver", "GetSessionIdleTime", None, GLib.VariantType("(u)"), 0, 1000, None).unpack()[0]
        except GLib.Error:
            return None

    def m_takeover(self, _p):
        """Whether takeover can be noticed on this desktop."""
        return {"available": self._idle_ms() is not None}

    def _poll_idle(self):
        """Takeover (Phase 8 §10): idle time reset by someone other than Fry means the user moved."""
        if not self.watching:
            self.polling = False
            return False
        idle = self._idle_ms()
        if idle is None:
            return True
        prev = self.last_idle
        self.last_idle = idle
        if prev is not None and idle + 40 < prev:
            ours = self.input.last_injected if self.input is not None else 0.0
            since_ours = (time.monotonic() - ours) * 1000
            if since_ours > idle + 150:
                send({"event": "user-input", "idleMs": idle})
        return True


def main():
    global loop
    helper = Helper()
    loop = GLib.MainLoop()

    def dispatch(line):
        try:
            req = json.loads(line)
        except ValueError:
            send({"event": "error", "message": "A request was not JSON."})
            return False
        rid = req.get("id")
        try:
            if req.get("method") == "settle":
                helper.settle(rid, req.get("params") or {})
            else:
                send({"id": rid, "result": helper.handle(req.get("method"), req.get("params") or {})})
        except Fail as e:
            send({"id": rid, "error": str(e)})
        except GLib.Error as e:
            send({"id": rid, "error": e.message})
        except Exception as e:  # noqa: BLE001 - every failure goes back to Fry as words
            send({"id": rid, "error": f"{type(e).__name__}: {e}"})
        return False

    def reader():
        for line in sys.stdin:
            if line.strip():
                GLib.idle_add(dispatch, line)
        # Fry went away: end input and stop.
        GLib.idle_add(lambda: (helper.input and helper.input.stop(), loop.quit()))

    threading.Thread(target=reader, daemon=True).start()
    send({"event": "ready", "version": VERSION, "backend": helper.backend})
    loop.run()


if __name__ == "__main__":
    main()
