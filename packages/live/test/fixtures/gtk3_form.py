"""A GTK 3 form for Fry Live's tests: name, a check box, a size choice and Send."""
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk

w = Gtk.Window(title="Fry GTK3 form")
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
name = Gtk.Entry()
name.get_accessible().set_name("Name")
agree = Gtk.CheckButton(label="I agree")
size = Gtk.ComboBoxText()
for s in ("Small", "Large"):
    size.append_text(s)
size.get_accessible().set_name("Size")
send = Gtk.Button(label="Send")
out = Gtk.Label(label="Not sent")
password = Gtk.Entry()
password.set_visibility(False)
password.get_accessible().set_name("Password")


def on_send(_):
    out.set_text(f"Sent: {name.get_text()} agree={agree.get_active()}")
    print(out.get_text(), flush=True)


send.connect("clicked", on_send)
for x in (name, password, agree, size, send, out):
    box.add(x)
w.add(box)
w.set_default_size(360, 260)
w.connect("destroy", Gtk.main_quit)
w.show_all()
Gtk.main()
