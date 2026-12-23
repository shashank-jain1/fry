// What Fry shows on the screen (Phase 8 §14.2, Phase 10 §7): marks on what it is about to act on,
// its icon by the clock, approvals, hotkeys and the assistant's orb. All on the thread with the
// message loop. Nothing here takes the focus, and only the approval's buttons take clicks.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;

/// A window with see-through pixels that lets every click pass.
class Glass : Form {
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int W, H; }
  [StructLayout(LayoutKind.Sequential, Pack = 1)] struct BLEND { public byte Op, Flags, Alpha, Format; }
  [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr h, IntPtr dst, ref POINT at, ref SIZE size, IntPtr src, ref POINT from, int key, ref BLEND blend, int flags);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);

  public Glass() {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    StartPosition = FormStartPosition.Manual;
    TopMost = true;
  }

  // Layered, clicks go through, no button on the taskbar, never active, always on top.
  protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000 | 0x8; return p; } }
  protected override bool ShowWithoutActivation { get { return true; } }

  public void Draw(Bitmap b, Point at, double alpha) {
    IntPtr screen = GetDC(IntPtr.Zero), dc = CreateCompatibleDC(screen), bmp = b.GetHbitmap(Color.FromArgb(0)), old = SelectObject(dc, bmp);
    var size = new SIZE { W = b.Width, H = b.Height };
    var to = new POINT { X = at.X, Y = at.Y };
    var from = new POINT();
    var blend = new BLEND { Op = 0, Alpha = (byte)Math.Max(0, Math.Min(255, alpha * 255)), Format = 1 };
    UpdateLayeredWindow(Handle, screen, ref to, ref size, dc, ref from, 0, ref blend, 2);
    SelectObject(dc, old);
    DeleteObject(bmp);
    DeleteDC(dc);
    ReleaseDC(IntPtr.Zero, screen);
  }
}

class Orb {
  static readonly Dictionary<string, Color> colours = new Dictionary<string, Color> {
    { "listening", Color.FromArgb(74, 158, 255) }, { "thinking", Color.FromArgb(158, 115, 255) }, { "working", Color.FromArgb(255, 107, 43) }, { "speaking", Color.FromArgb(61, 209, 158) }, { "asking", Color.FromArgb(245, 194, 18) },
  };
  static readonly Dictionary<string, string> words = new Dictionary<string, string> { { "listening", "Listening…" }, { "thinking", "" }, { "working", "" }, { "speaking", "" }, { "asking", "Yes or no?" } };
  readonly Glass glass = new Glass();
  readonly Timer timer = new Timer { Interval = 33 };
  public string State = "asleep", Text = "";
  public int Frames;
  double since, alpha, last;

  public Orb() { timer.Tick += delegate { Paint(); }; }
  public IntPtr Handle { get { return glass.Handle; } }
  public bool Visible { get { return glass.Visible && State != "asleep"; } }
  public Rectangle Bounds;

  /// Someone who turned animations off in Windows gets the colours, standing still.
  static bool Still() { bool on; return Native.SystemParametersInfo(0x1042, 0, out on, 0) && !on; }

  public void Show(string state, string text) {
    if (!colours.ContainsKey(state)) { State = "asleep"; Text = ""; return; }
    if (State == "asleep" && alpha <= 0) since = Clock.Ms;
    State = state;
    Text = Uia.Tidy(text ?? words[state]);
    if (Text.Length > 160) Text = Text.Substring(0, 160);
    if (!glass.Visible) { glass.Show(); Overlay.Raise(glass.Handle); }
    last = Clock.Ms;
    timer.Start();
    Paint();
  }

  string drawn = "listening";

  void Paint() {
    double now = Clock.Ms;
    // In and out over a fifth of a second.
    alpha = State == "asleep" ? alpha - (now - last) / 180 : Math.Min(1, alpha + (now - last) / 180 + 0.05);
    last = now;
    if (State == "asleep" && alpha <= 0) { alpha = 0; timer.Stop(); glass.Hide(); return; }
    if (State != "asleep") drawn = State;
    var screen = Screen.PrimaryScreen.WorkingArea;
    float k = Overlay.Scale;
    int w = (int)(560 * k), h = (int)(236 * k), size = (int)(132 * k);
    double t = Still() ? 0.4 : (now - since) / 1000;
    using (var b = new Bitmap(w, h, PixelFormat.Format32bppPArgb))
    using (var g = Graphics.FromImage(b))
    using (var font = new Font("Segoe UI", 10.5f)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      float bottom = h - 8 * k;
      if (Text.Length > 0) {
        using (var f = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisWord }) {
          var fit = g.MeasureString(Text, font, new SizeF(480 * k, 70 * k), f);
          var box = new RectangleF((w - fit.Width) / 2 - 14 * k, bottom - fit.Height - 12 * k, fit.Width + 28 * k, fit.Height + 12 * k);
          using (var path = Rounded(box, 14 * k))
          using (var back = new SolidBrush(Color.FromArgb(224, 20, 20, 24))) g.FillPath(back, path);
          g.DrawString(Text, font, Brushes.White, box, f);
          bottom = box.Top - 4 * k;
        }
      }
      g.TranslateTransform(w / 2f, bottom - size / 2f);
      Art(g, drawn, size, t);
      Bounds = new Rectangle(screen.Left + (screen.Width - w) / 2, screen.Bottom - h - (int)(24 * k), w, h);
      glass.Draw(b, Bounds.Location, alpha);
    }
    Frames++;
  }

  static void Ring(Graphics g, Color c, double opacity, float radius, float width) {
    using (var p = new Pen(Color.FromArgb((int)(255 * Math.Max(0, Math.Min(1, opacity))), c), width)) g.DrawEllipse(p, -radius, -radius, radius * 2, radius * 2);
  }

  static void Art(Graphics g, string state, float size, double t) {
    var c = colours[state];
    float r = size * 0.24f, beat = (float)(1 + 0.06 * Math.Sin(t * (state == "asking" ? 6 : 2.4)));
    for (int i = 8; i > 0; i--) using (var b = new SolidBrush(Color.FromArgb((int)(255 * (0.05 + 0.055 * (8 - i))), c))) { float q = r * beat * (0.45f + i * 0.11f); g.FillEllipse(b, -q, -q, q * 2, q * 2); }
    if (state == "listening" || state == "asking") {
      double breath = 0.5 + 0.5 * Math.Sin(t * 3);
      Ring(g, c, 0.9 - 0.4 * breath, (float)(r * (1.5 + 0.22 * breath)), size * 0.023f);
    } else if (state == "speaking") {
      for (int i = 0; i < 3; i++) { double p = (t * 0.8 + i / 3.0) % 1; Ring(g, c, 0.8 * (1 - p), (float)(r * (1.1 + 0.85 * p)), (float)(size * (0.023 * (1 - p) + 0.004))); }
    } else {
      for (int head = 0; head < (state == "working" ? 2 : 1); head++) for (int i = 0; i < 14; i++)
        using (var p = new Pen(Color.FromArgb((int)(242 * (1 - i / 14.0)), c), size * (0.038f - i * 0.0021f)) { StartCap = LineCap.Round, EndCap = LineCap.Round }) {
          float q = r * 1.6f;
          g.DrawArc(p, -q, -q, q * 2, q * 2, (float)((t * 4.2 + head * Math.PI - (i + 1) * 0.12) * 180 / Math.PI), 6.9f);
        }
    }
  }

  public static GraphicsPath Rounded(RectangleF r, float q) {
    q = Math.Min(q, Math.Min(r.Width, r.Height) / 2);
    var p = new GraphicsPath();
    p.AddArc(r.X, r.Y, q * 2, q * 2, 180, 90);
    p.AddArc(r.Right - q * 2, r.Y, q * 2, q * 2, 270, 90);
    p.AddArc(r.Right - q * 2, r.Bottom - q * 2, q * 2, q * 2, 0, 90);
    p.AddArc(r.X, r.Bottom - q * 2, q * 2, q * 2, 90, 90);
    p.CloseFigure();
    return p;
  }
}

class AskBox : Form {
  public readonly string Id;
  public AskBox(string id, string text, Action<string> answer) {
    Id = id;
    float k = Overlay.Scale;
    FormBorderStyle = FormBorderStyle.FixedToolWindow;
    AutoScaleMode = AutoScaleMode.None;
    ControlBox = false;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    Text = "Fry asks";
    BackColor = Color.FromArgb(30, 30, 30);
    Font = new Font("Segoe UI", 9.5f);
    var what = new Label { Text = text.Length > 600 ? text.Substring(0, 600) : text, ForeColor = Color.White, AutoSize = true, MaximumSize = new Size((int)(370 * k), 0), Location = new Point((int)(14 * k), (int)(12 * k)) };
    Controls.Add(what);
    int top = (int)(12 * k) + what.GetPreferredSize(new Size((int)(370 * k), 0)).Height + (int)(12 * k);
    int x = (int)(14 * k);
    foreach (var b in new[] { new[] { "Deny", "deny" }, new[] { "Allow", "allow" } }) {
      string decision = b[1];
      var button = new Button { Name = decision, Text = b[0], ForeColor = Color.White, BackColor = decision == "allow" ? Color.FromArgb(200, 80, 30) : Color.FromArgb(68, 68, 68), FlatStyle = FlatStyle.Flat, Size = new Size((int)(100 * k), (int)(32 * k)), Location = new Point(x, top) };
      button.Click += delegate { answer(decision); };
      Controls.Add(button);
      x += (int)(110 * k);
    }
    ClientSize = new Size((int)(398 * k), top + (int)(44 * k));
  }
  protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000 | 0x8; return p; } }
  protected override bool ShowWithoutActivation { get { return true; } }
  // A click on a button must not make this the active window.
  protected override void WndProc(ref Message m) { if (m.Msg == 0x21) { m.Result = (IntPtr)3; return; } base.WndProc(ref m); }
}

/// Hears the hotkeys.
class Keys_ : NativeWindow {
  static readonly string[] commands = { "toggle", "stop", "talk", "dismiss" };
  bool escape;
  public Keys_() {
    CreateHandle(new CreateParams());
    // Ctrl+Alt+P, Ctrl+Alt+Escape, Ctrl+Alt+Space; held down counts once.
    uint[] keys = { 0x50, 0x1B, 0x20 };
    for (int i = 0; i < 3; i++) Native.RegisterHotKey(Handle, i + 1, 0x1 | 0x2 | 0x4000, keys[i]);
  }
  /// While the assistant is there, Escape sends it away; the apps do not get the key then.
  public void Escape(bool on) {
    if (on == escape) return;
    if (on) escape = Native.RegisterHotKey(Handle, 4, 0x4000, 0x1B); else { UnregisterHotKey(Handle, 4); escape = false; }
  }
  [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0312) { Ui.Overlay.Command(commands[(int)m.WParam - 1]); return; }
    base.WndProc(ref m);
  }
}

class Overlay {
  class Mark { public string Kind, Text; public Rectangle At; }
  Glass glass;
  readonly Orb orb = new Orb();
  /// Made when it is first asked for: only the assistant shows it.
  Light light;
  List<Mark> marks = new List<Mark>();
  readonly List<AskBox> asks = new List<AskBox>();
  bool hidden;
  NotifyIcon icon;
  Json status = new Json();
  Keys_ keys;

  public static float Scale { get { using (var g = Graphics.FromHwnd(IntPtr.Zero)) return Math.Max(1, g.DpiX / 96f); } }
  public static void Raise(IntPtr h) { Native.SetWindowPos(h, (IntPtr)(-1), 0, 0, 0, 0, 0x1 | 0x2 | 0x10); Native.SetWindowDisplayAffinity(h, 0x11); }

  public void Start() { keys = new Keys_(); }

  public void Command(string c) {
    bool paused = status.Str("state") == "paused";
    Wire.Event("shell-command", "command", c == "toggle" ? (paused ? "resume" : "pause") : c);
  }

  /// Fry's own marks stay out of its pictures, except in tests that look at them.
  public void InPictures(bool on) {
    uint how = on ? 0u : 0x11u;
    if (glass != null) Native.SetWindowDisplayAffinity(glass.Handle, how);
    Native.SetWindowDisplayAffinity(orb.Handle, how);
    if (light != null && light.Handles != null) foreach (var h in light.Handles) Native.SetWindowDisplayAffinity(h, how);
    foreach (var a in asks) Native.SetWindowDisplayAffinity(a.Handle, how);
    if (on) System.Threading.Thread.Sleep(60);
  }

  public bool Interactive(Point p) { return asks.Any(a => a.Visible && a.Bounds.Contains(p)); }

  static Json ObjectOf(List<object> args) { return args.Count > 0 && args[0] is string ? Json.Of(Wire.Parse((string)args[0])) : new Json(); }

  public object Call(string method, List<object> args) {
    switch (method) {
      case "Version": return "windows";
      case "Show":
        marks = new List<Mark>();
        foreach (var o in (System.Collections.IEnumerable)Wire.Parse((string)args[0])) {
          var m = Json.Of(o);
          var r = new Rectangle(m.Int("x", 0), m.Int("y", 0), m.Int("w", 0), m.Int("h", 0));
          if (m.Bool("inFrame") == true) r.Offset(Shot.Origin);
          marks.Add(new Mark { Kind = m.Str("kind", "box"), Text = m.Str("text", ""), At = r });
        }
        Refresh();
        return null;
      case "Hide": hidden = args.Count > 0 && (args[0] as bool?) == true; if (light != null) light.Hide(hidden); Refresh(); return null;
      case "Status": status = ObjectOf(args); ShowStatus(); return null;
      case "Orb": {
        var s = ObjectOf(args);
        keys.Escape(s.Str("state", "asleep") != "asleep" && s.Bool("esc") != false);
        bool glow = s.Str("look") == "glow";
        if (glow && light == null) light = new Light();
        if (light != null) light.Show(glow ? s.Str("state", "asleep") : "asleep", s.Str("text"));
        orb.Show(glow ? "asleep" : s.Str("state", "asleep"), s.Str("text"));
        return null;
      }
      case "Ask": {
        if (args.Count < 2) throw new Fail("Ask needs an id and a text.");
        string id = (string)args[0];
        Dismiss(id);
        var box = new AskBox(id, (string)args[1], delegate(string d) { Dismiss(id); Wire.Event("shell-answer", "id", id, "decision", d); });
        asks.Add(box);
        Place();
        box.Show();
        Raise(box.Handle);
        return null;
      }
      case "Answered": Dismiss((string)args[0]); return null;
      case "Clear":
        marks = new List<Mark>();
        foreach (var a in asks.ToList()) Dismiss(a.Id);
        if (icon != null) { icon.Visible = false; icon.Dispose(); icon = null; }
        Refresh();
        return null;
      case "Marks": {
        Func<AskBox, string, int[]> where = (a, name) => { var r = a.RectangleToScreen(a.Controls[name].Bounds); return new[] { r.X, r.Y, r.Width, r.Height }; };
        return Wire.Serializer().Serialize(new Json {
          { "marks", marks.Select(m => new Json { { "kind", m.Kind }, { "x", m.At.X }, { "y", m.At.Y }, { "w", m.At.Width }, { "h", m.At.Height }, { "text", m.Text } }).ToList() },
          { "bar", icon == null ? null : icon.Text }, { "asks", asks.Select(a => new Json { { "id", a.Id }, { "allow", where(a, "allow") }, { "deny", where(a, "deny") } }).ToList() }, { "hidden", hidden }, { "visible", glass != null && glass.Visible },
          { "orb", light != null && light.State != "asleep" ? new Json { { "state", light.State }, { "text", light.Text }, { "look", "glow" }, { "at", new[] { light.Bounds.X, light.Bounds.Y, light.Bounds.Width, light.Bounds.Height } }, { "frames", light.Frames }, { "visible", light.Visible } } : orb.State == "asleep" ? null : new Json { { "state", orb.State }, { "text", orb.Text }, { "at", new[] { orb.Bounds.X, orb.Bounds.Y, orb.Bounds.Width, orb.Bounds.Height } }, { "frames", orb.Frames }, { "visible", orb.Visible } } },
        });
      }
      case "State": return "{\"locked\":" + (Native.Locked() ? "true" : "false") + "}";
    }
    throw new Fail("Unknown overlay method " + method + ".");
  }

  void Dismiss(string id) {
    foreach (var a in asks.Where(x => x.Id == id).ToList()) { asks.Remove(a); a.Hide(); a.BeginInvoke((Action)a.Dispose); }
    Place();
  }

  void Place() {
    var area = Screen.PrimaryScreen.WorkingArea;
    int y = area.Top + 12;
    foreach (var a in asks) { a.Location = new Point(area.Right - a.Width - 12, y); y += a.Height + 8; }
  }

  void Refresh() {
    if (marks.Count == 0 || hidden) { if (glass != null) glass.Hide(); return; }
    if (glass == null) glass = new Glass();
    var all = SystemInformation.VirtualScreen;
    // Only as large as the marks need: a whole desktop of pixels is slow to hand over.
    var area = marks.Select(m => Rectangle.Inflate(m.At, 40, 48)).Aggregate(Rectangle.Union);
    foreach (var m in marks) if (m.Text.Length > 0) area = Rectangle.Union(area, new Rectangle(m.At.X - 8, m.At.Y - 40, 480, 80));
    area.Intersect(all);
    if (area.Width <= 0 || area.Height <= 0) { glass.Hide(); return; }
    using (var b = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppPArgb))
    using (var g = Graphics.FromImage(b))
    using (var font = new Font("Segoe UI", 9.5f, FontStyle.Bold)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      g.TranslateTransform(-area.X, -area.Y);
      var accent = Color.FromArgb(255, 107, 43);
      foreach (var m in marks) {
        var r = m.Kind == "ring" ? new Rectangle(m.At.X + m.At.Width / 2 - 20, m.At.Y + m.At.Height / 2 - 20, 40, 40) : Rectangle.Inflate(m.At, 3, 3);
        using (var pen = new Pen(m.Kind == "outline" ? Color.FromArgb(150, accent) : accent, 3))
        using (var fill = new SolidBrush(Color.FromArgb(30, accent)))
        using (var path = Orb.Rounded(r, m.Kind == "ring" ? 20 : 7)) {
          if (m.Kind != "outline") g.FillPath(fill, path);
          g.DrawPath(pen, path);
        }
        if (m.Text.Length == 0) continue;
        string t = m.Text.Length > 60 ? m.Text.Substring(0, 60) + "…" : m.Text;
        var size = g.MeasureString(t, font);
        var box = new RectangleF(r.X, Math.Max(all.Top, r.Y - size.Height - 8), size.Width + 10, size.Height + 4);
        using (var back = new SolidBrush(accent))
        using (var path = Orb.Rounded(box, 5)) g.FillPath(back, path);
        g.DrawString(t, font, Brushes.White, box.X + 5, box.Y + 2);
      }
      if (!glass.Visible) { glass.Show(); Raise(glass.Handle); }
      glass.Draw(b, area.Location, 1);
    }
  }

  void ShowStatus() {
    if (status.Str("state") == "stopped") { if (icon != null) { icon.Visible = false; icon.Dispose(); icon = null; } return; }
    bool paused = status.Str("state") == "paused";
    if (icon == null) {
      icon = new NotifyIcon { ContextMenuStrip = new ContextMenuStrip() };
      foreach (var c in new[] { new[] { "Pause", "toggle" }, new[] { "Stop", "stop" }, new[] { "Talk", "talk" } }) { string command = c[1]; icon.ContextMenuStrip.Items.Add(c[0], null, delegate { Command(command); }); }
    }
    bool showing = status.Str("state") == "watching";
    icon.ContextMenuStrip.Items[0].Text = paused ? "Resume" : "Pause";
    icon.ContextMenuStrip.Items[0].Visible = icon.ContextMenuStrip.Items[2].Visible = !showing;
    icon.ContextMenuStrip.Items[1].Text = showing ? "Done" : "Stop";
    string text = "Fry · " + status.Str("state", "live") + (status.Str("app") == null ? "" : " · " + status.Str("app")) + " · " + status.Int("actions", 0);
    icon.Text = text.Length > 63 ? text.Substring(0, 63) : text;
    var old = icon.Icon;
    using (var b = new Bitmap(32, 32))
    using (var g = Graphics.FromImage(b)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      using (var brush = new SolidBrush(showing ? Color.FromArgb(224, 27, 36) : paused ? Color.FromArgb(245, 194, 18) : Color.FromArgb(255, 107, 43))) g.FillEllipse(brush, 3, 3, 26, 26);
      IntPtr h = b.GetHicon();
      icon.Icon = (Icon)Icon.FromHandle(h).Clone();
      DestroyIcon(h);
    }
    icon.Visible = true;
    if (old != null) old.Dispose();
  }

  [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr h);
}
