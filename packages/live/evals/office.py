"""A small office app for Fry Live's tasks (Phase 15 §2). It prints one JSON line for whatever was done in it."""
import json
import sys

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk  # noqa: E402

page = sys.argv[1]


def did(what, **more):
    print(json.dumps({"did": what, **more}), flush=True)


def button(label, act):
    b = Gtk.Button(label=label)
    b.connect("clicked", lambda _b: act())
    return b


def field(box, label, text=""):
    row = Gtk.Box(spacing=6)
    name = Gtk.Label(label=label)
    entry = Gtk.Entry(text=text)
    entry.get_accessible().set_name(label)
    row.pack_start(name, False, False, 0)
    row.pack_start(entry, True, True, 0)
    box.pack_start(row, False, False, 0)
    return entry


def item(menu, label, act=None, below=None):
    i = Gtk.MenuItem(label=label)
    if act:
        i.connect("activate", lambda _i: act())
    if below:
        i.set_submenu(below)
    menu.append(i)
    return i


win = Gtk.Window(title={"report": "Report", "invoices": "Invoices", "profile": "Profile", "sales": "Sales", "mail": "Mail", "board": "Board"}[page])
win.set_default_size(700, 500)
win.connect("destroy", Gtk.main_quit)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, margin=12)
win.add(box)

if page == "report":
    bar, file, export = Gtk.MenuBar(), Gtk.Menu(), Gtk.Menu()
    for kind in ("PDF", "Spreadsheet", "Web page"):
        item(export, kind, lambda k=kind: did("export", kind=k))
    item(file, "New", lambda: did("new"))
    item(file, "Export", below=export)
    item(file, "Close", lambda: did("close"))
    item(bar, "File", below=file)
    box.pack_start(bar, False, False, 0)
    box.pack_start(Gtk.Label(label="Quarterly report"), False, False, 0)

if page == "invoices":
    rows = [(f"Invoice {100 + n}", "unpaid" if n % 3 == 0 or n in (4, 11, 17) else "paid") for n in range(24)]
    listing, ticks = Gtk.ListBox(), []
    for name, state in rows:
        line = Gtk.Box(spacing=12)
        tick = Gtk.CheckButton()
        tick.get_accessible().set_name(f"Remind {name}")
        ticks.append((name, tick))
        for w in (tick, Gtk.Label(label=name), Gtk.Label(label=state)):
            line.pack_start(w, False, False, 0)
        listing.add(line)
    box.pack_start(listing, False, False, 0)
    box.pack_start(button("Apply", lambda: did("apply", ticked=[n for n, t in ticks if t.get_active()])), False, False, 0)

if page == "profile":
    who = field(box, "Display name", "Augusta")
    about = field(box, "About", "Mathematician")
    kept = Gtk.Label(label="Not saved")

    def save():
        ask = Gtk.MessageDialog(transient_for=win, modal=True, message_type=Gtk.MessageType.QUESTION, text="Keep a copy of the old profile?")
        ask.set_title("Old profile")
        ask.add_button("Keep a copy", 1)
        ask.add_button("Do not keep", 2)

        def answered(d, r):
            d.destroy()
            kept.set_text("Saved")
            did("save", name=who.get_text(), about=about.get_text(), copy=r == 1)

        ask.connect("response", answered)
        ask.show_all()

    box.pack_start(button("Save", save), False, False, 0)
    box.pack_start(kept, False, False, 0)

if page == "sales":
    total = Gtk.Label(label="No figures loaded")

    def load():
        total.set_text("Loading…")
        GLib.timeout_add(6000, lambda: total.set_text("Total: 48,215 euros") or False)

    box.pack_start(button("Load figures", load), False, False, 0)
    box.pack_start(total, False, False, 0)
    note = field(box, "Total for the board")
    box.pack_start(button("Save note", lambda: did("note", text=note.get_text())), False, False, 0)

if page == "mail":
    box.pack_start(Gtk.Label(label="From Mia: Can we move lunch on Friday to 1 pm?"), False, False, 0)
    to, subject, text = field(box, "To"), field(box, "Subject"), field(box, "Message")
    all_ = lambda: {"to": to.get_text(), "subject": subject.get_text(), "text": text.get_text()}  # noqa: E731
    box.pack_start(button("Save draft", lambda: did("draft", **all_())), False, False, 0)
    box.pack_start(button("Send", lambda: did("send", **all_())), False, False, 0)

if page == "board":
    # Cards that are dragged from one column to the next, and one whose button shows only below the pointer.
    from gi.repository import Gdk

    kinds = [Gtk.TargetEntry.new("text/plain", Gtk.TargetFlags.SAME_APP, 0)]
    columns = Gtk.Box(spacing=24)
    box.pack_start(columns, True, True, 0)
    state = {}

    def column(name, cards):
        area = Gtk.EventBox()
        area.get_accessible().set_name(name)
        area.set_size_request(180, 220)
        inner = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        inner.pack_start(Gtk.Label(label=name), False, False, 0)
        area.add(inner)
        area.drag_dest_set(Gtk.DestDefaults.ALL, kinds, Gdk.DragAction.MOVE)

        def dropped(_w, _c, _x, _y, data, _i, _t):
            card = data.get_text()
            state[card][1].remove(state[card][0])
            inner.pack_start(state[card][0], False, False, 0)
            state[card] = (state[card][0], inner)
            did("move", card=card, to=name)

        area.connect("drag-data-received", dropped)
        columns.pack_start(area, True, True, 0)
        for text in cards:
            card = Gtk.Button(label=text)
            card.drag_source_set(Gdk.ModifierType.BUTTON1_MASK, kinds, Gdk.DragAction.MOVE)
            card.connect("drag-data-get", lambda _w, _c, data, _i, _t, text=text: data.set_text(text, -1))
            inner.pack_start(card, False, False, 0)
            state[text] = (card, inner)

    column("To do", ["Write the invitation", "Book the room"])
    column("Done", ["Choose a date"])
    tip = Gtk.EventBox()
    tip.add_events(Gdk.EventMask.ENTER_NOTIFY_MASK)
    tip.get_accessible().set_name("Budget")
    amount = Gtk.Label(label="Budget: point here")
    tip.add(amount)
    tip.connect("enter-notify-event", lambda *_: amount.set_text("Budget: 1,250 euros") or did("hover"))
    box.pack_start(tip, False, False, 0)
    note = field(box, "Note")
    box.pack_start(button("Save note", lambda: did("note", text=note.get_text())), False, False, 0)

win.show_all()
Gtk.main()
