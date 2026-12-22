// Fry's Windows driver (Phase 10 §9): what the Swift driver does on a Mac, with UI Automation and
// SendInput. It is compiled on the user's own computer by the C# compiler that comes with
// Windows, so everything here is C# 5 and needs nothing but the .NET Framework Windows has.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

/// A failure in words, for the user or the model.
class Fail : Exception { public Fail(string message) : base(message) { } }

/// A JSON object with typed reads that never throw.
class Json : Dictionary<string, object> {
  public Json() { }
  public Json(IDictionary<string, object> from) : base(from) { }
  public string Str(string key) { object v; return TryGetValue(key, out v) ? v as string : null; }
  public string Str(string key, string or) { return Str(key) ?? or; }
  public double Num(string key, double or) { object v; return TryGetValue(key, out v) && v != null && !(v is string) && !(v is bool) ? Convert.ToDouble(v) : or; }
  public int Int(string key, int or) { return (int)Num(key, or); }
  public bool? Bool(string key) { object v; return TryGetValue(key, out v) ? v as bool? : null; }
  public List<object> List(string key) {
    object v;
    var list = new List<object>();
    if (TryGetValue(key, out v) && v is System.Collections.IEnumerable && !(v is string)) foreach (var o in (System.Collections.IEnumerable)v) list.Add(o);
    return list;
  }
  public static Json Of(object o) { var d = o as IDictionary<string, object>; return d == null ? new Json() : new Json(d); }
}

static class Wire {
  static readonly object gate = new object();
  static readonly Stream output = Console.OpenStandardOutput();

  public static JavaScriptSerializer Serializer() { return new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 400 }; }

  public static object Parse(string text) { return Serializer().DeserializeObject(text); }

  public static void Send(object message) {
    var bytes = Encoding.UTF8.GetBytes(Serializer().Serialize(message) + "\n");
    lock (gate) {
      try { output.Write(bytes, 0, bytes.Length); output.Flush(); } catch (IOException) { }
    }
  }

  public static void Event(string name, params object[] pairs) {
    var e = new Json { { "event", name } };
    for (int i = 0; i + 1 < pairs.Length; i += 2) e[(string)pairs[i]] = pairs[i + 1];
    Send(e);
  }
}

static class Clock {
  static readonly Stopwatch watch = Stopwatch.StartNew();
  public static double Ms { get { return watch.Elapsed.TotalMilliseconds; } }

  /// Wait until something is true, at most this long.
  public static bool Until(double ms, Func<bool> check, int every = 15) {
    double end = Ms + ms;
    for (;;) {
      if (check()) return true;
      if (Ms >= end) return false;
      Thread.Sleep(every);
    }
  }
}

/// Work that asks another program, which may never answer.
static class Limited {
  /// Do it on a thread of its own; false when it takes longer than this. The thread is left to end by itself.
  public static bool Run<T>(int ms, Func<T> f, out T result) {
    T got = default(T);
    Exception problem = null;
    var done = new ManualResetEvent(false);
    var t = new Thread(delegate() { try { got = f(); } catch (Exception e) { problem = e; } done.Set(); });
    t.IsBackground = true;
    t.SetApartmentState(ApartmentState.MTA);
    t.Start();
    bool intime = done.WaitOne(ms);
    result = intime ? got : default(T);
    if (intime && problem != null) throw problem;
    return intime;
  }
}

/// One thread that does its jobs in order.
class Worker {
  readonly Queue<Action> jobs = new Queue<Action>();
  public Worker(string name) {
    var t = new Thread(delegate() {
      for (;;) {
        Action job;
        lock (jobs) {
          while (jobs.Count == 0) Monitor.Wait(jobs);
          job = jobs.Dequeue();
        }
        job();
      }
    });
    t.IsBackground = true;
    t.Name = name;
    t.SetApartmentState(ApartmentState.MTA);
    t.Start();
  }
  public void Add(Action job) { lock (jobs) { jobs.Enqueue(job); Monitor.Pulse(jobs); } }
}

[StructLayout(LayoutKind.Sequential)]
struct RECT {
  public int Left, Top, Right, Bottom;
  public int Width { get { return Right - Left; } }
  public int Height { get { return Bottom - Top; } }
}

[StructLayout(LayoutKind.Sequential)]
struct POINT { public int X, Y; }

static class Native {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr l);
  public delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
  public delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT v, int size);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr h, int i, StringBuilder s, int n, out int needed);
  [DllImport("user32.dll")] public static extern IntPtr SetWindowsHookEx(int id, HookProc f, IntPtr mod, uint thread);
  [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] public static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, WinEventProc f, uint pid, uint thread, uint flags);
  [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint vk);
  [DllImport("user32.dll")] public static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);
  [DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint p, out bool v, uint ini);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);

  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, s.Capacity); return s.ToString(); }
  public static string Class(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, s.Capacity); return s.ToString(); }
  public static int Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return (int)p; }

  /// What the user sees of a window, without its invisible resize border.
  public static RECT Frame(IntPtr h) {
    RECT r;
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r);
    return r;
  }

  /// Hidden by Windows itself: on another desktop, or an app that is suspended.
  public static bool Cloaked(IntPtr h) { int v; return DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; }

  /// The lock screen, and the dialog that asks for an administrator, are on a desktop of their own.
  public static bool Locked() {
    IntPtr d = OpenInputDesktop(0, false, 0x0001);
    if (d == IntPtr.Zero) return true;
    try {
      var s = new StringBuilder(256);
      int n;
      return GetUserObjectInformation(d, 2, s, s.Capacity * 2, out n) && !s.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase);
    } finally { CloseDesktop(d); }
  }
}
