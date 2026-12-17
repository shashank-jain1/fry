"""A GTK 4 form for Fry Live's tests: city, a newsletter switch and Submit."""
import sys
import gi
gi.require_version("Gtk", "4.0")
from gi.repository import Gtk


def on_activate(app):
    w = Gtk.ApplicationWindow(application=app, title="Fry GTK4 form")
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    city = Gtk.Entry()
    city.update_property([Gtk.AccessibleProperty.LABEL], ["City"])
    news = Gtk.Switch()
    news.update_property([Gtk.AccessibleProperty.LABEL], ["Newsletter"])
    submit = Gtk.Button(label="Submit")
    out = Gtk.Label(label="Waiting")

    def go(_):
        out.set_text(f"Submitted: {city.get_text()} news={news.get_active()}")
        print(out.get_text(), flush=True)

    submit.connect("clicked", go)
    for x in (city, news, submit, out):
        box.append(x)
    w.set_child(box)
    w.present()


app = Gtk.Application(application_id="dev.fry.LiveForm4")
app.connect("activate", on_activate)
app.run(sys.argv[:1])
