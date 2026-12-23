// The driver's loop: requests from Fry on stdin, answers and events on stdout.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;

static class Ui {
  public static Control Sink;
  public static Overlay Overlay;
  /// Run on the thread with the message loop, and wait for it.
  public static void Do(Action f) {
    if (!Sink.InvokeRequired) { f(); return; }
    Exception problem = null;
    Sink.Invoke((Action)delegate { try { f(); } catch (Exception e) { problem = e; } });
    if (problem != null) throw problem is Fail ? problem : new Fail(problem.Message);
  }
}

static class Driver {
  public const int VERSION = 1;
  static readonly Hands hands = new Hands();
  static Worker work, listen, side;
  static Voice voice;
  static Player player;

  [STAThread]
  static int Main(string[] args) {
    if (args.Length > 1 && args[0] == "--run") return Quietly();
    // Places on the screen are real pixels, on every monitor.
    try { if (!Native.SetProcessDpiAwarenessContext((IntPtr)(-4))) Native.SetProcessDPIAware(); } catch (EntryPointNotFoundException) { Native.SetProcessDPIAware(); }
    Application.EnableVisualStyles();
    Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
    Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e) { Log(e.Exception); };
    Ui.Sink = new Control();
    Ui.Sink.CreateControl();
    IntPtr made = Ui.Sink.Handle;
    Ui.Overlay = new Overlay();
    Ui.Overlay.Start();
    Activity.Start();
    Microsoft.Win32.SystemEvents.SessionSwitch += delegate(object s, Microsoft.Win32.SessionSwitchEventArgs e) { if (e.Reason == Microsoft.Win32.SessionSwitchReason.SessionLock) Wire.Event("screen-locked"); };
    work = new Worker("work");
    side = new Worker("side");
    listen = new Worker("listen");
    var reader = new Thread(delegate() {
      using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false))) {
        string line;
        while ((line = input.ReadLine()) != null) if (line.Length > 0) Dispatch(line);
      }
      // Fry went away.
      Leave();
    });
    reader.IsBackground = true;
    reader.Start();
    Wire.Event("ready", "version", VERSION, "backend", "windows");
    Application.Run();
    return 0;
  }

  public static void Log(Exception e) { try { var err = Console.OpenStandardError(); var b = Encoding.UTF8.GetBytes(e + "\n"); err.Write(b, 0, b.Length); } catch (Exception) { } }

  static void Leave() {
    if (voice != null) voice.Stop();
    if (player != null) player.Stop();
    Mouth.Hush();
    try { Ui.Do(delegate { Ui.Overlay.Call("Clear", new List<object>()); }); } catch (Exception) { }
    Environment.Exit(0);
  }

  /// `--run <program> <arguments>`: start it with no console window. The shortcuts use this.
  static int Quietly() {
    string line = Environment.CommandLine;
    string rest = line.Substring(line.IndexOf(" --run ", StringComparison.Ordinal) + 7).Trim();
    int end = rest.StartsWith("\"") ? rest.IndexOf('"', 1) + 1 : rest.IndexOf(' ');
    if (end <= 0) end = rest.Length;
    try { Process.Start(new ProcessStartInfo(rest.Substring(0, end).Trim('"'), rest.Substring(end).Trim()) { UseShellExecute = false, CreateNoWindow = true }); return 0; }
    catch (Exception e) { MessageBox.Show("Fry could not start: " + e.Message, "Fry"); return 1; }
  }

  static void Dispatch(string line) {
    Json req;
    try { req = Json.Of(Wire.Parse(line)); } catch (Exception) { Wire.Event("error", "message", "A request was not JSON."); return; }
    object id;
    string method = req.Str("method");
    if (!req.TryGetValue("id", out id) || method == null) { Wire.Event("error", "message", "A request had no id or method."); return; }
    object given;
    var p = req.TryGetValue("params", out given) ? Json.Of(given) : new Json();
    switch (method) {
      case "stop": Wire.Send(new Json { { "id", id }, { "result", new Json { { "ok", true } } } }); Leave(); return;
      case "shell": side.Add(delegate { Answer(id, method, p); }); return;
      case "listen": case "unlisten": case "mute": case "stream": case "play": case "say": case "hush": listen.Add(delegate { Answer(id, method, p); }); return;
      case "hello": case "takeover": case "watch": case "locked": case "apps": case "open_app": case "synth": ThreadPool.QueueUserWorkItem(delegate { Answer(id, method, p); }); return;
      default: work.Add(delegate { Answer(id, method, p); }); return;
    }
  }

  static void Answer(object id, string method, Json p) {
    try {
      if (method == "say") {
        string text = p.Str("text", "");
        if (text.Trim().Length == 0) { Wire.Send(new Json { { "id", id }, { "result", new Json { { "ok", true } } } }); return; }
        Mouth.Say(text, p.Str("voice"), p.Int("rate", 1), delegate { Wire.Send(new Json { { "id", id }, { "result", new Json { { "ok", true } } } }); });
        return;
      }
      Wire.Send(new Json { { "id", id }, { "result", Handle(method, p) } });
    } catch (Fail e) { Wire.Send(new Json { { "id", id }, { "error", e.Message } }); }
    catch (Exception e) { Log(e); Wire.Send(new Json { { "id", id }, { "error", (e is TargetInvocationException && e.InnerException != null ? e.InnerException : e).Message } }); }
  }

  static readonly Json ok = new Json { { "ok", true } };

  static object Handle(string method, Json p) {
    switch (method) {
      case "hello": return new Json { { "version", VERSION }, { "backend", "windows" }, { "platform", "windows" }, { "shell", "windows" }, { "apps", Apps.Running().Count } };
      case "takeover": { bool on = false; Ui.Do(delegate { on = Input.StartWatching(); }); return new Json { { "available", on } }; }
      case "watch": { bool on = false; Ui.Do(delegate { on = Input.StartWatching(); }); Input.Watch(p.Bool("on") != false); return new Json { { "ok", on } }; }
      case "record": { bool on = false; Ui.Do(delegate { on = Input.StartWatching(); }); if (!on) throw new Fail("Windows does not let Fry see what you press."); Input.Record(p.Bool("on") != false); return new Json { { "ok", true }, { "keys", true } }; }
      case "locked": return new Json { { "locked", Native.Locked() } };
      case "start_input": Ui.Do(delegate { Input.StartWatching(); }); return new Json();
      case "listen": if (voice != null) voice.Stop(); voice = null; voice = new Voice(p); return ok;
      case "unlisten": if (voice != null) voice.Stop(); voice = null; return ok;
      case "mute": if (voice != null) voice.Mute(p.Bool("on") != false, p.Int("keepMs", 0)); return ok;
      case "stream": if (voice == null) throw new Fail("Fry is not listening."); voice.Stream(p.Bool("on") != false, p.Int("backMs", 0)); return ok;
      case "play": {
        int rate = p.Int("rate", 24000);
        if (player != null && player.Rate != rate) { player.Stop(); player = null; }
        if (player == null) player = new Player(rate);
        player.Play(Convert.FromBase64String(p.Str("pcm", "")));
        return ok;
      }
      case "synth": return new Json { { "pcm", Convert.ToBase64String(Mouth.Make(p.Str("text", ""), p.Str("voice"), p.Int("rate", 1), 24000)) }, { "rate", 24000 } };
      case "hush": Mouth.Hush(); if (player != null) player.Stop(); player = null; return ok;
      case "open_app": return Apps.Open(p.Str("name", ""));
      case "apps": return Apps.List();
      case "shell": { object r = null; Ui.Do(delegate { r = Ui.Overlay.Call(p.Str("method", ""), p.List("args")); }); return new Json { { "result", r } }; }
      case "tree": { var app = Apps.Find(p.Str("app", "")); var t = hands.Read(app, p.Int("maxNodes", 2000)); return new Json { { "app", app.Name }, { "pid", app.Pid }, { "root", t.Root }, { "truncated", t.Truncated } }; }
      case "act": return hands.Act(p);
      case "bounds": return hands.Bounds(p);
      case "activate": return new Json { { "ok", Apps.Forward(Apps.Find(p.Str("app", "")), IntPtr.Zero) } };
      case "keys": {
        InFront(p);
        if (p.Str("combo") != null) Input.Combo(p.Str("combo"), p.Int("repeat", 1)); else Input.Text(p.Str("text", ""));
        return ok;
      }
      case "pointer": {
        // Elements say where they are on the screen; places in a picture count from its corner.
        bool onScreen = p.Bool("onScreen") == true;
        int ox = onScreen ? 0 : Shot.Origin.X, oy = onScreen ? 0 : Shot.Origin.Y;
        int x = p.Int("x", 0) + ox, y = p.Int("y", 0) + oy;
        var app = InFront(p);
        bool own = false;
        Ui.Do(delegate { own = Ui.Overlay.Interactive(new System.Drawing.Point(x, y)); });
        if (own && app != null) throw new Fail("Fry's own question is at that point, so Fry did not click.");
        if (app != null) {
          IntPtr h = Native.GetAncestor(Native.WindowFromPoint(new POINT { X = x, Y = y }), 2);
          int pid = Native.Pid(h);
          if (!app.Windows.Any(w => w.Handle == h || w.Pid == pid)) throw new Fail("Another app is at that point, not " + app.Name + ", so Fry did not click.");
        }
        if (p.Str("button") != null) Input.Click(x, y, p.Str("button"), p.Bool("double") == true);
        if (p.Bool("drag") == true) {
          int tx = p.Int("toX", 0) + ox, ty = p.Int("toY", 0) + oy;
          if (app != null) {
            IntPtr t = Native.GetAncestor(Native.WindowFromPoint(new POINT { X = tx, Y = ty }), 2);
            int tp = Native.Pid(t);
            if (!app.Windows.Any(w => w.Handle == t || w.Pid == tp)) throw new Fail(app.Name + " is not what is at the place to drop it, so Fry did not drag.");
          }
          Input.Drag(x, y, tx, ty);
        } else if (p.Bool("hover") == true) Input.Hover(x, y);
        if (p.Int("scroll", 0) != 0) Input.Wheel(x, y, p.Int("scroll", 0));
        return ok;
      }
      case "settle": return Activity.Settle(Apps.Find(p.Str("app", "")), p.Num("quietMs", 120), p.Num("maxMs", 1500), p.Num("firstMs", 80));
      case "frame": return Shot.Take(p);
    }
    throw new Fail("Unknown method " + method + ".");
  }

  /// Keys go to whatever is in front, so the app must be, and not in a password field.
  static RunningApp InFront(Json p) {
    if (p.Str("app") == null) return null;
    var app = Apps.Find(p.Str("app"));
    if (!app.Front && !Apps.Forward(app, IntPtr.Zero)) throw new Fail(app.Name + " could not be brought to the front, so Fry did not type or click.");
    if (p.Str("text") != null) {
      bool secret = false;
      try { secret = System.Windows.Automation.AutomationElement.FocusedElement.Current.IsPassword; } catch (Exception) { }
      if (secret) throw new Fail("The cursor is in a password field: Fry does not type passwords. Ask the user to type it.");
    }
    return app;
  }
}
