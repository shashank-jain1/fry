// Running apps and their windows, bringing one forward, and opening one by name.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;

class AppWindow {
  public IntPtr Handle;
  public string Title;
  public int Pid;
  public string App;
  public string Exe;
}

class RunningApp {
  public string Name;
  public string Exe;
  public List<AppWindow> Windows = new List<AppWindow>();
  public int Pid { get { return Windows[0].Pid; } }
  public bool Front { get { IntPtr f = Native.GetForegroundWindow(); int pid = Native.Pid(f); return Windows.Any(w => w.Handle == f || w.Pid == pid); } }
}

static class Apps {
  static readonly int self = Process.GetCurrentProcess().Id;
  static readonly Dictionary<int, KeyValuePair<string, string>> names = new Dictionary<int, KeyValuePair<string, string>>();
  /// Windows that menus and lists drop down in: part of their app, but not windows a person counts.
  static readonly HashSet<string> popups = new HashSet<string> { "#32768", "ComboLBox", "Xaml_WindowedPopupClass", "Microsoft.UI.Content.PopupWindowSiteBridge", "DropDown", "Windows.UI.Core.CoreWindow" };

  /// The app's name as Windows shows it (from its file), and its file's name.
  static KeyValuePair<string, string> NameOf(int pid) {
    KeyValuePair<string, string> known;
    lock (names) if (names.TryGetValue(pid, out known)) return known;
    string name = "", exe = "";
    try {
      using (var p = Process.GetProcessById(pid)) {
        exe = p.ProcessName + ".exe";
        name = p.ProcessName;
        try {
          string about = p.MainModule.FileVersionInfo.FileDescription;
          if (!string.IsNullOrWhiteSpace(about)) name = about.Trim();
        } catch (Exception) { /* an administrator's program does not say */ }
      }
    } catch (Exception) { return new KeyValuePair<string, string>("", ""); }
    if (name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) name = name.Substring(0, name.Length - 4);
    var both = new KeyValuePair<string, string>(name, exe.ToLowerInvariant());
    lock (names) {
      if (names.Count > 400) names.Clear();
      names[pid] = both;
    }
    return both;
  }

  static AppWindow Describe(IntPtr h, string title) {
    int pid = Native.Pid(h);
    var n = NameOf(pid);
    string name = n.Key, exe = n.Value;
    if (exe == "applicationframehost.exe") {
      // A Store app's window belongs to a host; its own process is one level down.
      Native.EnumChildWindows(h, delegate(IntPtr c, IntPtr l) {
        int inner = Native.Pid(c);
        if (inner == pid) return true;
        pid = inner;
        exe = NameOf(inner).Value;
        return false;
      }, IntPtr.Zero);
      name = title;
    }
    return new AppWindow { Handle = h, Title = title, Pid = pid, App = name, Exe = exe };
  }

  public static List<AppWindow> Windows() {
    var list = new List<AppWindow>();
    Native.EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!Native.IsWindowVisible(h) || Native.Pid(h) == self) return true;
      string title = Uia.Tidy(Native.Title(h));
      if (title.Length == 0 || Native.Cloaked(h)) return true;
      int style = Native.GetWindowLong(h, -20);
      // Tool windows without a button on the taskbar, and the desktop itself.
      if ((style & 0x80) != 0 && (style & 0x40000) == 0 && Native.GetAncestor(h, 3) == h) return true;
      string cls = Native.Class(h);
      if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Windows.UI.Core.CoreWindow") return true;
      var w = Describe(h, title);
      if (w.App.Length > 0) list.Add(w);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static List<RunningApp> Running() {
    var apps = new List<RunningApp>();
    foreach (var w in Windows()) {
      var app = apps.FirstOrDefault(a => a.Name == w.App);
      if (app == null) apps.Add(app = new RunningApp { Name = w.App, Exe = w.Exe });
      app.Windows.Add(w);
    }
    return apps;
  }

  public static List<IntPtr> Popups(RunningApp app) {
    var pids = new HashSet<int>(app.Windows.Select(w => w.Pid));
    var list = new List<IntPtr>();
    Native.EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (Native.IsWindowVisible(h) && pids.Contains(Native.Pid(h)) && !Native.Cloaked(h) && !app.Windows.Any(w => w.Handle == h) && popups.Contains(Native.Class(h))) {
        RECT r;
        if (Native.GetWindowRect(h, out r) && r.Width > 4 && r.Height > 4) list.Add(h);
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static RunningApp Find(string name) {
    var apps = Running();
    var found = apps.FirstOrDefault(a => a.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
    if (found == null) throw new Fail("No running app is called \"" + name + "\".");
    return found;
  }

  public static List<Json> List() {
    IntPtr front = Native.GetForegroundWindow();
    return Running().Select(a => new Json {
      { "name", a.Name }, { "pid", a.Pid }, { "id", a.Exe },
      { "windows", a.Windows.Select(w => {
          var f = Native.Frame(w.Handle);
          return new Json { { "title", w.Title }, { "role", "frame" }, { "active", w.Handle == front }, { "minimized", Native.IsIconic(w.Handle) }, { "frame", new[] { f.Left, f.Top, f.Width, f.Height } } };
        }).ToList() },
    }).ToList();
  }

  /// Put an app in front. Windows lets only the program last used do that, so a tap of Alt, which
  /// counts as use, goes first when the plain way is refused.
  public static bool Forward(RunningApp app, IntPtr window) {
    IntPtr h = window != IntPtr.Zero ? window : app.Windows[0].Handle;
    if (Native.GetForegroundWindow() == h) return true;
    if (Native.IsIconic(h)) Native.ShowWindowAsync(h, 9);
    Func<bool> there = () => { IntPtr f = Native.GetForegroundWindow(); return f == h || (window == IntPtr.Zero && app.Windows.Any(w => w.Handle == f)); };
    Native.SetForegroundWindow(h);
    if (Clock.Until(150, there)) return true;
    Input.TapAlt();
    Native.SetForegroundWindow(h);
    if (Clock.Until(200, there)) return true;
    uint pid;
    uint theirs = Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out pid), mine = Native.GetCurrentThreadId();
    Native.AttachThreadInput(mine, theirs, true);
    Native.BringWindowToTop(h);
    Native.SetForegroundWindow(h);
    Native.AttachThreadInput(mine, theirs, false);
    return Clock.Until(300, there);
  }

  static string Plain(string s) { return new string(s.ToLowerInvariant().Where(char.IsLetterOrDigit).ToArray()); }

  /// Open an app by the name it has in the Start menu, or bring it forward when it runs.
  public static Json Open(string wanted) {
    string want = Plain(wanted);
    if (want.Length == 0) throw new Fail("Name the app to open.");
    var running = Running().FirstOrDefault(a => Plain(a.Name) == want || Plain(Path.GetFileNameWithoutExtension(a.Exe)) == want);
    if (running != null) {
      Forward(running, IntPtr.Zero);
      return new Json { { "ok", true }, { "desktopId", running.Exe }, { "name", running.Name } };
    }
    Json result = null;
    Exception problem = null;
    // The Shell's objects want a thread of their own kind.
    var t = new Thread(delegate() {
      try {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
        string name = null, id = null;
        int best = int.MaxValue;
        foreach (dynamic item in shell.NameSpace("shell:AppsFolder").Items()) {
          string n = item.Name, p = Plain(n);
          // The nearest name wins; "Uninstall …" and help pages never do unless asked for.
          int score = p == want ? 0 : p.StartsWith(want) ? 100 + p.Length : p.Contains(want) ? 1000 + p.Length : int.MaxValue;
          if (score != 0 && score != int.MaxValue && (p.Contains("uninstall") || p.Contains("readme") || p.Contains("website") || p.Contains("documentation"))) score = int.MaxValue;
          if (score < best) { best = score; name = n; id = item.Path; }
        }
        if (name == null) throw new Fail("No installed app is called \"" + wanted + "\".");
        Process.Start(new ProcessStartInfo("explorer.exe", "\"shell:AppsFolder\\" + id + "\"") { UseShellExecute = false });
        result = new Json { { "ok", true }, { "desktopId", id }, { "name", name } };
      } catch (Exception e) { problem = e; }
    });
    t.SetApartmentState(ApartmentState.STA);
    t.IsBackground = true;
    t.Start();
    if (!t.Join(8000)) throw new Fail("Windows did not answer when asked for its apps.");
    if (problem != null) throw problem is Fail ? problem : new Fail("Could not open " + wanted + ": " + problem.Message);
    return result;
  }
}
