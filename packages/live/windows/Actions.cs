// Acting on one element: found again and checked first, and the result read back after.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Windows.Automation;

class Hands {
  const string GONE = "That element is no longer there. Look again.";
  readonly Dictionary<string, Tree> trees = new Dictionary<string, Tree>();

  public Tree Read(RunningApp app, int max) {
    Activity.Follow(app);
    var t = new Tree(app, max);
    trees[app.Name] = t;
    return t;
  }

  static bool StillThere(Node n) {
    try {
      var c = n.Element.Current;
      if (c.IsPassword != (n.Role == "password text")) return false;
      if (!n.OwnName) return true;
      // A field's text can be its name; the field is still the same one.
      string name = Uia.Live(n.Element, n.Role == "button");
      return name == n.Name || name.TrimEnd(':', ' ') == n.Name || (n.Name.Length == 0 && n.Role == "text");
    } catch (Exception) { return false; }
  }

  Node Resolve(Json p, out RunningApp app) {
    app = Apps.Find(p.Str("app", ""));
    var path = p.List("path").Select(o => Convert.ToInt32(o)).ToArray();
    string role = p.Str("role"), name = p.Str("name");
    Func<Node, bool> matches = n => (role == null || n.Role == role) && (name == null || n.Name == name);
    Tree t;
    Node found;
    // A name put together from other elements is only true of the moment it was read.
    if (trees.TryGetValue(app.Name, out t) && (found = t.At(path)) != null && found.OwnName && matches(found) && StillThere(found)) return found;
    var fresh = Read(app, 2000);
    if ((found = fresh.At(path)) != null && matches(found)) return found;
    var like = fresh.All.Where(matches).ToList();
    if (role == null || string.IsNullOrEmpty(name) || like.Count != 1) throw new Fail(GONE);
    return like[0];
  }

  public Json Act(Json p) {
    RunningApp app;
    var n = Resolve(p, out app);
    string action = p.Str("action", "");
    if (n.Role == "password text" && (action == "set" || action == "read")) throw new Fail("That is a password field: Fry does not read or type passwords. Ask the user to type it.");
    try {
      if ((action == "click" || action == "set" || action == "toggle" || action == "select") && !n.Element.Current.IsEnabled) throw new Fail("That element is disabled.");
      Activity.Begin(app);
      switch (action) {
        case "click": return new Json { { "ok", true }, { "via", Press(app, n) } };
        case "set": return SetValue(app, n, p.Str("text", ""));
        case "focus": return Focus(app, n);
        case "toggle": return Toggle(app, n, p.Bool("on"));
        case "select": return Select(app, n);
        case "scroll": return Scroll(app, n);
        case "read": return ReadText(n);
      }
    } catch (ElementNotAvailableException) { throw new Fail(GONE); }
    catch (ElementNotEnabledException) { throw new Fail("That element is disabled."); }
    throw new Fail("Unknown action " + action + ".");
  }

  // ── pressing ──────────────────────────────────────────────────────

  /// One that opens a dialog answers only when the dialog closes: it is not waited for.
  static bool Deliver(Action press) {
    Exception problem = null;
    var done = new ManualResetEvent(false);
    var t = new Thread(delegate() { try { press(); } catch (Exception e) { problem = e; } done.Set(); });
    t.IsBackground = true;
    t.SetApartmentState(ApartmentState.MTA);
    t.Start();
    if (!done.WaitOne(400) || problem == null) return true;
    if (problem is ElementNotAvailableException || problem is ElementNotEnabledException) throw problem;
    // Not offered after all. Anything else may have worked, so it is not tried a second way.
    if (problem is InvalidOperationException || problem is NotImplementedException) return false;
    throw new Fail("The app reported a problem with that press. It may still have worked: look before trying again.");
  }

  static string Press(RunningApp app, Node n) {
    var e = n.Element;
    var expand = Uia.Pattern<ExpandCollapsePattern>(e, ExpandCollapsePattern.Pattern);
    if (n.Role == "combo box" && expand != null) { Open(expand); return "click"; }
    var invoke = Uia.Pattern<InvokePattern>(e, InvokePattern.Pattern);
    if (n.Role == "list item" || n.Role == "tree item" || n.Role == "page tab" || n.Role == "radio button") {
      if (Untold(e) == "tab") { ClickInPlace(app, n); return "mouse"; }
      var item = Uia.Pattern<SelectionItemPattern>(e, SelectionItemPattern.Pattern);
      if (item != null && Deliver(item.Select)) { Tell(e); return "select"; }
    }
    if (invoke != null && Deliver(invoke.Invoke)) return "click";
    var toggle = Uia.Pattern<TogglePattern>(e, TogglePattern.Pattern);
    if (toggle != null && Deliver(toggle.Toggle)) return "click";
    if (expand != null && expand.Current.ExpandCollapseState != ExpandCollapseState.LeafNode) { Open(expand); return "click"; }
    ClickInPlace(app, n);
    return "mouse";
  }

  [System.Runtime.InteropServices.DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
  [System.Runtime.InteropServices.DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);

  static IntPtr HolderOf(AutomationElement e) {
    var p = TreeWalker.ControlViewWalker.GetParent(e);
    return p == null ? IntPtr.Zero : (IntPtr)p.Current.NativeWindowHandle;
  }

  /// The oldest kinds of list and tabs change when told to, and do not tell their app.
  static string Untold(AutomationElement e) {
    IntPtr h = HolderOf(e);
    if (h == IntPtr.Zero) return null;
    string cls = Native.Class(h).ToLowerInvariant();
    return cls.Contains("systabcontrol32") ? "tab" : cls.Contains("listbox") && !cls.Contains("combo") ? "list" : null;
  }

  /// So Fry sends the app the message a click would have.
  static void Tell(AutomationElement e) {
    if (Untold(e) != "list") return;
    IntPtr list = HolderOf(e), done;
    // WM_COMMAND with LBN_SELCHANGE
    SendMessageTimeout(GetParent(list), 0x0111, (IntPtr)((1 << 16) | (GetDlgCtrlID(list) & 0xFFFF)), list, 2, 400, out done);
  }

  static void Open(ExpandCollapsePattern p) {
    if (p.Current.ExpandCollapseState == ExpandCollapseState.Expanded) Deliver(p.Collapse); else Deliver(p.Expand);
  }

  static IntPtr WindowOf(AutomationElement e) {
    var walker = TreeWalker.ControlViewWalker;
    for (int i = 0; e != null && i < 60; i++) {
      int h = e.Current.NativeWindowHandle;
      if (h != 0) return Native.GetAncestor((IntPtr)h, 2);
      e = walker.GetParent(e);
    }
    return IntPtr.Zero;
  }

  static bool Within(AutomationElement inner, AutomationElement outer, int levels) {
    var walker = TreeWalker.RawViewWalker;
    for (int i = 0; inner != null && i <= levels; i++) {
      if (Automation.Compare(inner, outer)) return true;
      inner = walker.GetParent(inner);
    }
    return false;
  }

  /// The last resort: a mouse click, only when Windows says the element is what is at that point.
  static void ClickInPlace(RunningApp app, Node n) {
    if (!Apps.Forward(app, WindowOf(n.Element))) throw new Fail(app.Name + " could not be brought to the front, so Fry did not click.");
    var into = Uia.Pattern<ScrollItemPattern>(n.Element, ScrollItemPattern.Pattern);
    if (into != null) try { into.ScrollIntoView(); } catch (Exception) { }
    var f = n.Element.Current.BoundingRectangle;
    if (f.IsEmpty || f.Width <= 0 || f.Height <= 0) throw new Fail("That element is not on the screen.");
    var at = new System.Windows.Point(f.X + f.Width / 2, f.Y + f.Height / 2);
    string covered = "Something else";
    bool clear = Clock.Until(400, delegate {
      AutomationElement hit;
      try { hit = AutomationElement.FromPoint(at); } catch (Exception) { return false; }
      if (hit == null) return false;
      if (!app.Windows.Any(w => w.Pid == hit.Current.ProcessId)) { covered = "Another app"; return false; }
      covered = "Another part of " + app.Name;
      return Within(hit, n.Element, 12) || Within(n.Element, hit, 4);
    }, 30);
    if (!clear) throw new Fail(covered + " is where that element should be, so Fry did not click. Look again.");
    Input.Click((int)at.X, (int)at.Y, "left", false);
  }

  // ── text and numbers ──────────────────────────────────────────────

  static string Value(AutomationElement e) {
    var v = Uia.Pattern<ValuePattern>(e, ValuePattern.Pattern);
    try { return v != null ? v.Current.Value : Tree.Text(e, 20000); } catch (Exception) { return null; }
  }

  static string Lines(string s) { return (s ?? "").Replace("\r\n", "\n").Replace('\r', '\n'); }
  static string Letters(string s) { return new string((s ?? "").Where(char.IsLetterOrDigit).ToArray()).ToLowerInvariant(); }

  static bool Focused(AutomationElement e) {
    try { var f = AutomationElement.FocusedElement; return f != null && (Automation.Compare(f, e) || Within(f, e, 4)); } catch (Exception) { return false; }
  }

  static Json SetValue(RunningApp app, Node n, string wanted) {
    var e = n.Element;
    var range = Uia.Pattern<RangeValuePattern>(e, RangeValuePattern.Pattern);
    if (range != null && n.Role != "text") {
      double number;
      if (!double.TryParse(wanted.Trim(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out number)) throw new Fail("That element takes a number.");
      if (range.Current.IsReadOnly) throw new Fail("That element does not take a value.");
      try { range.SetValue(number); } catch (ArgumentOutOfRangeException) { throw new Fail("That is outside " + range.Current.Minimum + " to " + range.Current.Maximum + "."); }
      Clock.Until(300, () => Math.Abs(range.Current.Value - number) < 0.001);
      return new Json { { "ok", true }, { "value", range.Current.Value } };
    }
    var value = Uia.Pattern<ValuePattern>(e, ValuePattern.Pattern);
    if (value == null && n.Role != "text") throw new Fail(n.Role == "combo box" ? "That is a list to choose from: click it, then click the choice." : "That element does not take text.");
    if (value != null && value.Current.IsReadOnly) throw new Fail(n.Role == "combo box" ? "That is a list to choose from: click it, then click the choice." : "That text cannot be changed.");
    string before = Lines(Value(e)), want = Lines(wanted);
    // Editors end their text with a line break of their own.
    Func<bool> took = () => { string v = Lines(Value(e)); return v == want || v == want + "\n"; };
    Func<Json> result = delegate {
      if (took()) return new Json { { "ok", true } };
      string v = Lines(Value(e));
      return v != before && Letters(want).Length > 0 && Letters(v) == Letters(want) ? new Json { { "ok", true }, { "text", v } } : null;
    };
    if (value != null) {
      try { value.SetValue(wanted); } catch (InvalidOperationException) { }
      Clock.Until(250, took);
      var r = result();
      if (r != null) return r;
    }
    // As typing does. A line break sends in a chat box, so only an editor of several lines gets one.
    if (want.Contains("\n") && n.Element.Current.ControlType != ControlType.Document) throw new Fail(app.Name + " did not take the text.");
    if (!Apps.Forward(app, WindowOf(e))) throw new Fail(app.Name + " could not be brought to the front, so nothing was written.");
    TakeFocus(app, n);
    Input.Combo("ctrl+a", 1);
    if (want.Length == 0) Input.Combo("delete", 1); else Input.Text(want);
    Clock.Until(800, took);
    var typed = result();
    if (typed != null) return typed;
    string now = Lines(Value(e));
    if (now != before) return new Json { { "ok", true }, { "text", now } };
    throw new Fail(app.Name + " did not take the text.");
  }

  static string TakeFocus(RunningApp app, Node n) {
    if (Focused(n.Element)) return null;
    try { n.Element.SetFocus(); } catch (Exception) { }
    if (Clock.Until(300, () => Focused(n.Element))) return null;
    if (n.Role != "text" && n.Role != "password text") throw new Fail("That element does not take the keyboard focus.");
    ClickInPlace(app, n);
    if (!Clock.Until(400, () => Focused(n.Element))) throw new Fail("That field did not take the keyboard focus.");
    return "mouse";
  }

  static Json Focus(RunningApp app, Node n) {
    if (!Apps.Forward(app, WindowOf(n.Element))) throw new Fail(app.Name + " could not be brought to the front.");
    if (n.Role == "frame" || n.Role == "dialog") return new Json { { "ok", true } };
    string via = TakeFocus(app, n);
    return via == null ? new Json { { "ok", true } } : new Json { { "ok", true }, { "via", via } };
  }

  static Json ReadText(Node n) {
    var o = new Json { { "ok", true }, { "name", n.Name } };
    var range = n.Role == "text" ? null : Uia.Pattern<RangeValuePattern>(n.Element, RangeValuePattern.Pattern);
    if (range != null) { o["value"] = range.Current.Value; return o; }
    string t = n.Role == "text" || n.Role == "combo box" || n.Role == "document web" ? Value(n.Element) : null;
    if (n.Role == "document web" || string.IsNullOrEmpty(t)) t = Tree.Text(n.Element, 20000) ?? t;
    if (t == null) t = string.Join("\n", n.Texts(400));
    o["text"] = Lines(t.Length > 20000 ? t.Substring(0, 20000) : t);
    return o;
  }

  // ── switches, choices, scrolling ──────────────────────────────────

  static bool? IsOn(AutomationElement e) {
    var t = Uia.Pattern<TogglePattern>(e, TogglePattern.Pattern);
    if (t != null) return t.Current.ToggleState == ToggleState.On;
    var s = Uia.Pattern<SelectionItemPattern>(e, SelectionItemPattern.Pattern);
    if (s != null) return s.Current.IsSelected;
    var x = Uia.Pattern<ExpandCollapsePattern>(e, ExpandCollapsePattern.Pattern);
    return x == null ? (bool?)null : x.Current.ExpandCollapseState == ExpandCollapseState.Expanded;
  }

  static Json Toggle(RunningApp app, Node n, bool? want) {
    bool? before = IsOn(n.Element);
    if (want != null && want == before) return new Json { { "ok", true }, { "changed", false } };
    if (n.Role == "radio button" && want == false) throw new Fail("A radio button is turned off by choosing another one.");
    string via = Press(app, n);
    if (before != null && !Clock.Until(1000, delegate { try { return IsOn(n.Element) != before; } catch (Exception) { return true; } })) throw new Fail("It was pressed, but it did not change.");
    return new Json { { "ok", true }, { "changed", true }, { "via", via } };
  }

  static Json Select(RunningApp app, Node n) {
    var walker = TreeWalker.ControlViewWalker;
    var e = n.Element;
    // The text in a row stands for its row.
    for (int i = 0; e != null && i < 5; i++) {
      var item = Uia.Pattern<SelectionItemPattern>(e, SelectionItemPattern.Pattern);
      if (item != null) {
        if (Untold(e) == "tab") break;
        if (Deliver(item.Select) && Clock.Until(300, () => item.Current.IsSelected)) { Tell(e); return new Json { { "ok", true }, { "via", "selection" } }; }
        break;
      }
      e = walker.GetParent(e);
    }
    return new Json { { "ok", true }, { "via", Press(app, n) } };
  }

  static Json Scroll(RunningApp app, Node n) {
    var into = Uia.Pattern<ScrollItemPattern>(n.Element, ScrollItemPattern.Pattern);
    if (into != null) { into.ScrollIntoView(); return new Json { { "ok", true } }; }
    var walker = TreeWalker.ControlViewWalker;
    var e = n.Element;
    for (int i = 0; e != null && i < 15; i++) {
      var s = Uia.Pattern<ScrollPattern>(e, ScrollPattern.Pattern);
      if (s != null && s.Current.VerticallyScrollable) {
        double at = s.Current.VerticalScrollPercent;
        if (at >= 99.9) return new Json { { "ok", true }, { "changed", false } };
        s.ScrollVertical(ScrollAmount.LargeIncrement);
        Clock.Until(600, () => s.Current.VerticalScrollPercent != at);
        return new Json { { "ok", true }, { "changed", s.Current.VerticalScrollPercent != at } };
      }
      e = walker.GetParent(e);
    }
    return new Json { { "ok", true }, { "changed", false } };
  }

  static int[] Rect(System.Windows.Rect r) { return new[] { (int)r.X, (int)r.Y, (int)r.Width, (int)r.Height }; }

  public Json Bounds(Json p) {
    RunningApp app;
    var n = Resolve(p, out app);
    System.Windows.Rect f;
    try { f = n.Element.Current.BoundingRectangle; } catch (Exception) { throw new Fail(GONE); }
    if (f.IsEmpty) return new Json { { "bounds", null } };
    var o = new Json { { "screen", Rect(f) } };
    int x = 0, y = 0;
    IntPtr h = WindowOf(n.Element);
    if (h != IntPtr.Zero) {
      var w = Native.Frame(h);
      x = w.Left; y = w.Top;
      o["window"] = new[] { w.Width, w.Height };
      o["windowScreen"] = new[] { w.Left, w.Top, w.Width, w.Height };
    }
    o["bounds"] = new[] { (int)f.X - x, (int)f.Y - y, (int)f.Width, (int)f.Height };
    return o;
  }
}

/// What apps say changed in them, to know when one has finished.
static class Activity {
  static Native.WinEventProc proc;
  static readonly Dictionary<int, double> last = new Dictionary<int, double>();
  static readonly Dictionary<int, int> count = new Dictionary<int, int>();
  static int begunCount;
  static double begunAt = -1e9;
  static int[] watched = new int[0];

  /// Called on the thread with the message loop.
  public static void Start() {
    proc = delegate(IntPtr hook, uint ev, IntPtr h, int obj, int child, uint thread, uint time) {
      // The blinking cursor and the mouse are not changes.
      if (obj == -8 || obj == -9) return;
      int pid = Native.Pid(h);
      lock (last) {
        int n;
        last[pid] = Clock.Ms;
        count.TryGetValue(pid, out n);
        count[pid] = n + 1;
      }
    };
    // Menus and dialogs, then everything about objects: created, shown, moved, renamed, changed.
    Native.SetWinEventHook(0x0003, 0x0017, IntPtr.Zero, proc, 0, 0, 2);
    Native.SetWinEventHook(0x8000, 0x8013, IntPtr.Zero, proc, 0, 0, 2);
  }

  public static void Follow(RunningApp app) { watched = app.Windows.Select(w => w.Pid).Distinct().ToArray(); }

  static int Count() { lock (last) { int sum = 0, n; foreach (int p in watched) if (count.TryGetValue(p, out n)) sum += n; return sum; } }
  static double Last() { lock (last) { double at = -1e9, t; foreach (int p in watched) if (last.TryGetValue(p, out t)) at = Math.Max(at, t); return at; } }

  public static void Begin(RunningApp app) { Follow(app); begunCount = Count(); begunAt = Clock.Ms; }

  public static Json Settle(RunningApp app, double quiet, double limit, double first) {
    Follow(app);
    double start = Clock.Ms;
    int before = start - begunAt < 5000 ? begunCount : Count();
    for (;;) {
      double t = Clock.Ms;
      int n = Count() - before;
      bool done = n > 0 ? t - Last() >= quiet && t - start >= 30 : t - start >= first;
      if (done || t - start >= limit) return new Json { { "settled", done }, { "events", n }, { "ms", (int)(t - start) } };
      Thread.Sleep(10);
    }
  }
}
