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

VERSION = 1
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
    "pageup": 0xFF55, "pagedown": 0xFF56, "end": 0xFF57, "insert": 0xFF63, "space": 0x20, "menu": 0xFF67,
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
        self.last_idle = None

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
            for kind in ("object:children-changed", "object:state-changed", "object:text-changed", "object:property-change:accessible-name", "object:bounds-changed", "window:activate", "window:create"):
                self.listener.register(kind)

    def handle(self, method, p):
        fn = getattr(self, "m_" + method, None)
        if fn is None:
            raise Fail(f"Unknown method {method}.")
        return fn(p)

    def m_hello(self, _p):
        self.ensure_listener()
        return {"version": VERSION, "backend": self.backend, "apps": len(desktop_apps())}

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
        app = find_app(p["app"])
        budget = [int(p.get("maxNodes", MAX_NODES))]
        root = node(app, [], budget, 0)
        return {"app": app.get_name(), "pid": app.get_process_id(), "root": root, "truncated": budget[0] <= 0}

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
        self.watching = True
        self.last_idle = None
        GLib.timeout_add(50, self._poll_idle)
        return res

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
        inp.motion(p["x"], p["y"])
        if p.get("button"):
            code = BTN.get(p["button"], BTN["left"])
            for _ in range(2 if p.get("double") else 1):
                inp.button(code, True)
                inp.button(code, False)
        if p.get("scroll"):
            inp.axis(0, int(p["scroll"]))
        return {"ok": True}

    def m_frame(self, p):
        inp = self.need_input()
        args = ["gst-launch-1.0", "-q", "pipewiresrc", f"path={inp.node}", "num-buffers=1", "always-copy=true"]
        fds = ()
        if inp.fd is not None:
            args.insert(3, f"fd={inp.fd}")
            fds = (inp.fd,)
        args += ["!", "videoconvert", "!", "pngenc", "!", "fdsink", "fd=1"]
        r = subprocess.run(args, capture_output=True, timeout=10, pass_fds=fds)
        if r.returncode != 0 or not r.stdout:
            raise Fail(f"No frame: {r.stderr.decode(errors='replace')[-300:] or 'the screen cast gave nothing'}")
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
        self.watching = bool(p.get("on", True))
        self.last_idle = None
        return {"ok": True}

    def m_stop(self, _p):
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

    def _poll_idle(self):
        """Takeover (Phase 8 §10): idle time reset by someone other than Fry means the user moved."""
        if self.input is None or not self.input.started:
            return False
        if not self.watching:
            return True
        try:
            idle = self.bus.call_sync("org.gnome.Mutter.IdleMonitor", "/org/gnome/Mutter/IdleMonitor/Core", "org.gnome.Mutter.IdleMonitor", "GetIdletime", None, GLib.VariantType("(t)"), 0, 1000, None).unpack()[0]
        except GLib.Error:
            return True
        prev = self.last_idle
        self.last_idle = idle
        if prev is not None and idle + 40 < prev:
            since_ours = (time.monotonic() - self.input.last_injected) * 1000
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
