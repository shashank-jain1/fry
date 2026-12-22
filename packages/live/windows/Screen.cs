// A picture of the screen the app is on.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Windows.Forms;

static class Shot {
  /// Where the last picture's corner is on the whole desktop: places in it are relative to that.
  public static Point Origin;

  public static Json Take(Json p) {
    var app = p.Str("app") == null ? null : Apps.Find(p.Str("app"));
    if (app != null) Apps.Forward(app, IntPtr.Zero);
    var screen = app == null ? Screen.PrimaryScreen : Screen.FromHandle(app.Windows[0].Handle);
    var area = screen.Bounds;
    bool keep = p.Bool("keepOverlay") == true;
    var paint = p.List("paint").Select(o => ((System.Collections.IEnumerable)o).Cast<object>().Select(Convert.ToInt32).ToArray()).Select(r => new Rectangle(r[0], r[1], r[2], r[3])).ToList();
    var hide = new HashSet<int>(p.List("hidePids").Select(o => Convert.ToInt32(o)));
    // The hidden apps' windows, before and after the picture: one that moved meanwhile is covered in both places.
    Func<IEnumerable<Rectangle>> hidden = () => {
      var apps = Apps.Running().Where(a => a.Windows.Any(w => hide.Contains(w.Pid))).ToList();
      return apps.SelectMany(a => a.Windows.Select(w => w.Handle).Concat(Apps.Popups(a))).Where(h => !Native.IsIconic(h)).Select(h => { var f = Native.Frame(h); return new Rectangle(f.Left, f.Top, f.Width, f.Height); });
    };
    int width = Math.Max(200, Math.Min(4000, p.Int("maxWidth", 1280)));
    double scale = Math.Min(1, (double)width / area.Width);
    int w1 = (int)Math.Round(area.Width * scale), h1 = (int)Math.Round(area.Height * scale);
    using (var full = new Bitmap(area.Width, area.Height, PixelFormat.Format24bppRgb))
    using (var small = new Bitmap(w1, h1, PixelFormat.Format24bppRgb)) {
      if (hide.Count > 0) paint.AddRange(hidden());
      Ui.Do(delegate { Ui.Overlay.InPictures(keep); });
      try {
        using (var g = Graphics.FromImage(full)) g.CopyFromScreen(area.Left, area.Top, 0, 0, area.Size, CopyPixelOperation.SourceCopy);
      } catch (System.ComponentModel.Win32Exception) { throw new Fail("Windows did not let Fry see the screen just now: it is locked, or asking for an administrator."); }
      finally { if (keep) Ui.Do(delegate { Ui.Overlay.InPictures(false); }); }
      if (hide.Count > 0) paint.AddRange(hidden());
      using (var g = Graphics.FromImage(full)) foreach (var r in paint) g.FillRectangle(Brushes.Black, r.X - area.Left - 2, r.Y - area.Top - 2, r.Width + 4, r.Height + 4);
      using (var g = Graphics.FromImage(small)) {
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.DrawImage(full, new Rectangle(0, 0, w1, h1));
        if (p.Bool("grid") == true) Grid(g, w1, h1);
      }
      Origin = area.Location;
      using (var s = new MemoryStream()) {
        small.Save(s, ImageFormat.Png);
        var o = new Json { { "png", Convert.ToBase64String(s.ToArray()) }, { "width", w1 }, { "height", h1 }, { "screenWidth", area.Width }, { "screenHeight", area.Height } };
        if (p.Bool("grid") == true) o["grid"] = 100;
        return o;
      }
    }
  }

  static void Grid(Graphics g, int w, int h) {
    using (var pen = new Pen(Color.FromArgb(120, 255, 95, 31)))
    using (var font = new Font("Segoe UI", 8))
    using (var back = new SolidBrush(Color.FromArgb(190, 0, 0, 0))) {
      for (int x = 100; x < w; x += 100) g.DrawLine(pen, x, 0, x, h);
      for (int y = 100; y < h; y += 100) g.DrawLine(pen, 0, y, w, y);
      for (int x = 100; x < w; x += 100) for (int y = 100; y < h; y += 100) {
        string t = x + "," + y;
        var size = g.MeasureString(t, font);
        g.FillRectangle(back, x + 1, y + 1, size.Width, size.Height);
        g.DrawString(t, font, Brushes.White, x + 1, y + 1);
      }
    }
  }
}
