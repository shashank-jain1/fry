// The light around the screen while the assistant listens, works and speaks: the same as on the Mac
// and in the GNOME extension, drawn into four strips along the edges. It has a thread of its own:
// the one with the message loop also passes on the mouse, which must never wait for a picture.
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

class Light {
  const int STEPS = 1024;
  /// How loud the user is now, over the room, from 0 to 1, and when that was. Written by the microphone's thread.
  public static volatile float Loud;
  static double loudAt = -10000;
  public static void Hear(double v) { Loud = (float)Math.Max(0, Math.Min(1, v)); Interlocked.Exchange(ref loudAt, Clock.Ms); }

  /// One edge of the screen: where each block of 2x2 pixels is, worked out once.
  class Strip {
    public Glass Glass = new Glass();
    public Rectangle At;
    public int W, H;
    public short[] Around;
    public float[] Edge, GapX, GapY, Fade;
    public int[] Pixels;
  }

  readonly object gate = new object();
  readonly ManualResetEvent ready = new ManualResetEvent(false);
  Strip[] strips;
  Glass caption;
  System.Windows.Forms.Timer timer;
  Rectangle screen;
  string state = "asleep", text = "", drawnText = "", drawn = "listening";
  double began, last, time, lively, warm, alpha;
  public int Frames;
  public Rectangle Bounds;
  bool hidden;

  public Light() {
    var t = new Thread(Run) { IsBackground = true, Name = "light" };
    t.SetApartmentState(ApartmentState.STA);
    t.Start();
    ready.WaitOne(5000);
  }

  public string State { get { lock (gate) return state; } }
  public string Text { get { lock (gate) return text; } }
  public bool Visible { get { lock (gate) return state != "asleep" && !hidden; } }
  public void Hide(bool on) { lock (gate) hidden = on; }

  public IntPtr[] Handles { get; private set; }

  public void Show(string to, string words) {
    lock (gate) {
      bool known = to == "listening" || to == "thinking" || to == "working" || to == "speaking" || to == "asking";
      if (known && state == "asleep") { began = Clock.Ms; time = 0; lively = 0; warm = 0; last = began; }
      state = known ? to : "asleep";
      text = known ? Uia.Tidy(words ?? (to == "asking" ? "Yes or no?" : "")) : "";
      if (text.Length > 240) text = text.Substring(0, 240);
      if (known) drawn = to;
    }
  }

  void Run() {
    try {
      strips = new[] { new Strip(), new Strip(), new Strip(), new Strip() };
      caption = new Glass();
      Handles = new[] { strips[0].Glass.Handle, strips[1].Glass.Handle, strips[2].Glass.Handle, strips[3].Glass.Handle, caption.Handle };
      timer = new System.Windows.Forms.Timer { Interval = 25 };
      timer.Tick += delegate { try { Step(); } catch (Exception e) { Driver.Log(e); timer.Stop(); } };
      timer.Start();
    } finally { ready.Set(); }
    Application.Run();
  }

  static double Smooth(double a, double b, double x) { x = Math.Max(0, Math.Min(1, (x - a) / (b - a))); return x * x * (3 - 2 * x); }

  void Fit(Rectangle s) {
    screen = s;
    Bounds = s;
    float unit = Math.Min(s.Width, s.Height) / 1080f;
    int deep = (int)(170 * unit) & ~1, w = s.Width & ~1, h = s.Height & ~1;
    var at = new[] { new Rectangle(0, 0, w, deep), new Rectangle(0, h - deep, w, deep), new Rectangle(0, deep, deep, h - 2 * deep), new Rectangle(w - deep, deep, deep, h - 2 * deep) };
    float round = 26 * unit;
    for (int k = 0; k < 4; k++) {
      var r = at[k];
      var o = strips[k];
      o.At = new Rectangle(s.X + r.X, s.Y + r.Y, r.Width, r.Height);
      o.W = r.Width / 2;
      o.H = r.Height / 2;
      int n = o.W * o.H;
      o.Around = new short[n]; o.Edge = new float[n]; o.GapX = new float[n]; o.GapY = new float[n]; o.Fade = new float[n];
      o.Pixels = new int[r.Width * r.Height];
      for (int y = 0, i = 0; y < o.H; y++) for (int x = 0; x < o.W; x++, i++) {
        double px = r.X + x * 2 + 1 - w / 2.0, py = r.Y + y * 2 + 1 - h / 2.0;
        double qx = Math.Abs(px) - w / 2.0 + round, qy = Math.Abs(py) - h / 2.0 + round;
        double mx = Math.Max(qx, 0), my = Math.Max(qy, 0);
        double d = Math.Max(0, round - Math.Sqrt(mx * mx + my * my) - Math.Min(Math.Max(qx, qy), 0));
        double around = Math.Atan2(px / w, py / h) / (2 * Math.PI);
        o.Around[i] = (short)((int)((around + 1) * STEPS) % STEPS);
        o.Edge[i] = (float)(d / unit);
        o.GapX[i] = (float)(Math.Max(0, w / 2.0 - Math.Abs(px)) / unit);
        o.GapY[i] = (float)(Math.Max(0, h / 2.0 - Math.Abs(py)) / unit);
        // Gone before the strip ends.
        o.Fade[i] = (float)(1 - Smooth(70, 166, d / unit));
      }
    }
  }

  static readonly double[][] cool = { new[] { 0.56, 0.30, 1.00 }, new[] { 1.00, 0.24, 0.60 }, new[] { 1.00, 0.55, 0.22 }, new[] { 0.16, 0.80, 1.00 }, new[] { 0.24, 0.40, 1.00 } };
  static readonly double[][] amber = { new[] { 1.00, 0.72, 0.12 }, new[] { 1.00, 0.55, 0.15 }, new[] { 1.00, 0.55, 0.22 }, new[] { 1.00, 0.86, 0.40 }, new[] { 1.00, 0.62, 0.10 } };
  static double Fract(double x) { return x - Math.Floor(x); }
  static double Runner(double x) { x = Fract(x); return Math.Max(Math.Pow(1 - x, 12), Math.Pow(x, 90)); }

  // For each place along the border, worked out for every picture.
  readonly float[] width = new float[STEPS], run = new float[STEPS], there = new float[STEPS], crest = new float[STEPS], red = new float[STEPS], green = new float[STEPS], blue = new float[STEPS];
  static readonly float[] fall = Fall();
  static float[] Fall() { var f = new float[2049]; for (int i = 0; i < f.Length; i++) f[i] = (float)Math.Exp(-i / 256.0); return f; }
  /// e to the minus x, from the table.
  static float Exp(float x) { int i = (int)(x * 256); return i >= 2048 ? 0 : fall[i]; }

  /// Someone who turned animations off in Windows gets the light, standing still.
  static readonly bool forced = Environment.GetEnvironmentVariable("FRY_ORB_MOTION") == "1";
  static bool Still() { bool on; return !forced && Native.SystemParametersInfo(0x1042, 0, out on, 0) && !on; }

  void Step() {
    string words, mode;
    bool awake;
    double born;
    bool still = Still();
    lock (gate) {
      double now = Clock.Ms, dt = Math.Min(0.1, (now - last) / 1000);
      awake = state != "asleep" && !hidden;
      if (!awake && alpha <= 0) { last = now; return; }
      last = now;
      mode = drawn;
      words = text;
      alpha = awake ? Math.Min(1, alpha + dt / 0.12) : Math.Max(0, alpha - dt / 0.28);
      time += dt * (mode == "working" || mode == "thinking" ? 2.1 : mode == "speaking" ? 1.3 : 1);
      born = still ? 1 : Math.Min(1, (now - began) / 550);
      bool heard = now - Interlocked.CompareExchange(ref loudAt, 0, 0) < 300;
      double beat = still ? 0.6 : mode == "speaking" ? 0.55 + 0.25 * Math.Sin(time * 7.3) + 0.2 * Math.Sin(time * 11.9) : mode == "listening" ? (heard ? 0.25 + 1.5 * Loud : 0.6 + 0.4 * Math.Sin(time * 2.2)) : mode == "asking" ? 0.5 + 0.5 * Math.Sin(time * 4) : 0.7;
      lively += (beat - lively) * (1 - Math.Exp(-dt / 0.08));
      warm += ((mode == "asking" ? 1 : 0) - warm) * (1 - Math.Exp(-dt / 0.18));
    }
    if (alpha <= 0) { foreach (var s in strips) s.Glass.Hide(); caption.Hide(); drawnText = ""; return; }
    var area = Screen.PrimaryScreen.Bounds;
    if (area != screen) Fit(area);
    double t = still ? 1 : time, front = born * 1.25;
    for (int i = 0; i < STEPS; i++) {
      double a = (double)i / STEPS;
      if (a > 0.5) a -= 1;
      double wave = 0.5 + 0.22 * Math.Sin(2 * Math.PI * a * 2 + t * 1.7) + 0.16 * Math.Sin(2 * Math.PI * a * 5 - t * 2.6) + 0.12 * Math.Sin(2 * Math.PI * a * 9 + t * 3.9);
      double way = Math.Abs(a) * 2, hump = (way - front + 0.1) * 9;
      crest[i] = (float)(Math.Exp(-hump * hump) * (1 - Smooth(0.85, 1, born)));
      there[i] = (float)(1 - Smooth(front - 0.22, front, way));
      width[i] = (float)(20 + 52 * wave * (0.55 + 0.45 * lively) + 40 * crest[i]);
      run[i] = (float)Math.Max(Runner(a - t * 0.17), Runner(a + 0.5 - t * 0.17));
      double x = Fract(a + t * 0.11 + 0.04 * Math.Sin(t * 0.9 + a * 2 * Math.PI * 3)) * 5;
      int c = Math.Min(4, (int)x), e = (c + 1) % 5;
      double f = Smooth(0, 1, x - c);
      Func<int, float> mix = delegate(int k) {
        double one = cool[c][k] + (amber[c][k] - cool[c][k]) * warm, two = cool[e][k] + (amber[e][k] - cool[e][k]) * warm;
        return (float)(one + (two - one) * f);
      };
      red[i] = mix(0); green[i] = mix(1); blue[i] = mix(2);
    }
    float strong = (float)(0.74 + 0.24 * lively);
    foreach (var s in strips) Paint(s, strong);
    if (words != drawnText) { drawnText = words; Write(words); }
    if (words.Length == 0) caption.Hide();
    Frames++;
  }

  void Paint(Strip s, float strong) {
    int full = s.W * 2;
    for (int y = 0, i = 0; y < s.H; y++) {
      int row = y * 2 * full;
      for (int x = 0; x < s.W; x++, i++) {
        int k = s.Around[i];
        float w = width[k], line = Exp(s.Edge[i] / 4);
        float haze = (1 - (1 - Exp(s.GapX[i] / w)) * (1 - Exp(s.GapY[i] / w))) * strong;
        float strength = Math.Min(1, (haze + line * 0.9f + run[k] * Exp(s.Edge[i] / 34) * 0.6f) * there[k] * s.Fade[i]);
        float white = Math.Min(1, line * (0.45f + run[k] * 0.6f + crest[k])), full255 = strength * 255;
        // Windows wants the colours already multiplied by how solid they are.
        int c = (int)full255 << 24 | (int)((red[k] + (1 - red[k]) * white) * full255) << 16 | (int)((green[k] + (1 - green[k]) * white) * full255) << 8 | (int)((blue[k] + (1 - blue[k]) * white) * full255);
        int at = row + x * 2;
        s.Pixels[at] = c; s.Pixels[at + 1] = c; s.Pixels[at + full] = c; s.Pixels[at + full + 1] = c;
      }
    }
    using (var b = new Bitmap(full, s.H * 2, PixelFormat.Format32bppPArgb)) {
      var data = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.WriteOnly, PixelFormat.Format32bppPArgb);
      Marshal.Copy(s.Pixels, 0, data.Scan0, s.Pixels.Length);
      b.UnlockBits(data);
      if (!s.Glass.Visible) { s.Glass.Show(); Overlay.Raise(s.Glass.Handle); }
      s.Glass.Draw(b, s.At.Location, alpha);
    }
  }

  /// The words, at the bottom above the taskbar.
  void Write(string words) {
    if (words.Length == 0) return;
    float k = Overlay.Scale;
    var area = Screen.PrimaryScreen.WorkingArea;
    using (var font = new Font("Segoe UI Semibold", 13f))
    using (var f = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center, Trimming = StringTrimming.EllipsisWord }) {
      SizeF fit;
      using (var one = new Bitmap(1, 1)) using (var m = Graphics.FromImage(one)) { one.SetResolution(96 * k, 96 * k); fit = m.MeasureString(words, font, new SizeF(720 * k, 110 * k), f); }
      using (var b = new Bitmap((int)(fit.Width + 50 * k), (int)(fit.Height + 24 * k), PixelFormat.Format32bppPArgb))
      using (var g = Graphics.FromImage(b)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        var box = new RectangleF(0, 0, b.Width - 1, b.Height - 1);
        using (var path = Orb.Rounded(box, 22 * k)) using (var back = new SolidBrush(Color.FromArgb(214, 14, 14, 20))) g.FillPath(back, path);
        g.DrawString(words, font, Brushes.White, box, f);
        if (!caption.Visible) { caption.Show(); Overlay.Raise(caption.Handle); }
        caption.Draw(b, new Point(area.Left + (area.Width - b.Width) / 2, area.Bottom - b.Height - (int)(56 * k)), 1);
      }
    }
  }
}
