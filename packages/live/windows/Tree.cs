// An app's elements as plain data, and the elements behind them, kept for the next action.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows.Automation;

class Node {
  public AutomationElement Element;
  public int[] Path;
  public string Role, Name = "";
  public bool OwnName = true;
  public System.Windows.Rect Frame;
  public Json Data = new Json();
  public List<Node> Children = new List<Node>();

  public Json ToJson() {
    var o = new Json(Data);
    o["path"] = Path;
    o["role"] = Role;
    o["name"] = Name;
    if (Children.Count > 0) o["children"] = Children.Select(c => c.ToJson()).ToList();
    return o;
  }

  public List<string> Texts(int limit) {
    var list = new List<string>();
    Collect(this, list, limit);
    return list;
  }

  static void Collect(Node n, List<string> list, int limit) {
    foreach (var c in n.Children) {
      if (list.Count >= limit) return;
      string t = c.Role == "text" ? c.Data.Str("text", c.Name) : c.Name;
      if ((c.Role == "label" || c.Role == "link" || c.Role == "text") && t.Length > 0) { if (!list.Contains(t)) list.Add(t); }
      else Collect(c, list, limit);
    }
  }
}

static class Uia {
  static readonly CacheRequest request = Request();

  static CacheRequest Request() {
    var r = new CacheRequest { AutomationElementMode = AutomationElementMode.Full, TreeFilter = Automation.ControlViewCondition, TreeScope = TreeScope.Element | TreeScope.Descendants };
    foreach (var p in new[] {
      AutomationElement.ControlTypeProperty, AutomationElement.NameProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty, AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsPasswordProperty,
      AutomationElement.ClassNameProperty, AutomationElement.AutomationIdProperty, AutomationElement.IsOffscreenProperty, AutomationElement.IsKeyboardFocusableProperty, AutomationElement.LabeledByProperty,
      AutomationElement.IsInvokePatternAvailableProperty, AutomationElement.IsTogglePatternAvailableProperty, AutomationElement.IsValuePatternAvailableProperty, AutomationElement.IsSelectionItemPatternAvailableProperty,
      AutomationElement.IsExpandCollapsePatternAvailableProperty, AutomationElement.IsRangeValuePatternAvailableProperty, AutomationElement.IsTextPatternAvailableProperty,
      TogglePattern.ToggleStateProperty, ValuePattern.ValueProperty, ValuePattern.IsReadOnlyProperty, SelectionItemPattern.IsSelectedProperty, ExpandCollapsePattern.ExpandCollapseStateProperty, RangeValuePattern.ValueProperty, WindowPattern.IsModalProperty,
    }) r.Add(p);
    return r;
  }

  /// Everything in a window, read in one message.
  public static AutomationElement Read(AutomationElement e) { return e.GetUpdatedCache(request); }

  public static object Cached(AutomationElement e, AutomationProperty p) {
    try { object v = e.GetCachedPropertyValue(p); return v == AutomationElement.NotSupported ? null : v; } catch (InvalidOperationException) { return null; }
  }
  public static bool Has(AutomationElement e, AutomationProperty p) { return (Cached(e, p) as bool?) == true; }

  public static T Pattern<T>(AutomationElement e, AutomationPattern p) where T : class {
    object o;
    try { return e.TryGetCurrentPattern(p, out o) ? o as T : null; } catch (Exception) { return null; }
  }

  static readonly Dictionary<int, string> roles = new Dictionary<int, string> {
    { ControlType.Button.Id, "button" }, { ControlType.SplitButton.Id, "button" }, { ControlType.CheckBox.Id, "check box" }, { ControlType.ComboBox.Id, "combo box" }, { ControlType.Edit.Id, "text" }, { ControlType.Document.Id, "text" },
    { ControlType.Hyperlink.Id, "link" }, { ControlType.Image.Id, "image" }, { ControlType.List.Id, "list" }, { ControlType.ListItem.Id, "list item" }, { ControlType.DataItem.Id, "list item" }, { ControlType.Menu.Id, "panel" }, { ControlType.MenuBar.Id, "menu bar" },
    { ControlType.MenuItem.Id, "menu item" }, { ControlType.ProgressBar.Id, "progress bar" }, { ControlType.RadioButton.Id, "radio button" }, { ControlType.Slider.Id, "slider" }, { ControlType.Spinner.Id, "spin button" }, { ControlType.StatusBar.Id, "status bar" },
    { ControlType.Tab.Id, "page tab list" }, { ControlType.TabItem.Id, "page tab" }, { ControlType.Text.Id, "label" }, { ControlType.ToolBar.Id, "tool bar" }, { ControlType.Tree.Id, "tree" }, { ControlType.TreeItem.Id, "tree item" }, { ControlType.Table.Id, "table" },
    { ControlType.DataGrid.Id, "table" }, { ControlType.HeaderItem.Id, "button" }, { ControlType.Window.Id, "dialog" },
  };

  /// Never worth reading: parts of scroll bars, and the frame around a window.
  public static bool Skipped(ControlType t) { return t == ControlType.ScrollBar || t == ControlType.Thumb || t == ControlType.Separator || t == ControlType.ToolTip; }

  /// The names Fry uses on every system (they are GNOME's).
  public static string Role(ControlType t, string cls, bool password, bool toggles, bool editable) {
    if (password) return "password text";
    if (t == ControlType.Document && !editable) return "document web";
    if (t == ControlType.Button && toggles) return cls.Contains("ToggleSwitch") ? "switch" : "toggle button";
    string r;
    return roles.TryGetValue(t.Id, out r) ? r : "panel";
  }

  public static string Tidy(string s) { return Regex.Replace(Regex.Replace(s ?? "", @"[\u200b-\u200f\u202a-\u202e\u2060\ufeff]", ""), @"\s+", " ").Trim(); }

  public static string Live(AutomationElement e, bool interactive) {
    var c = e.Current;
    string n = Tidy(c.Name);
    return n.Length > 0 || !interactive ? n : Tidy(c.AutomationId);
  }
}

class Tree {
  const int TEXT = 200;
  int budget;
  public bool Truncated;
  public readonly Json Root;
  readonly Dictionary<string, Node> byPath = new Dictionary<string, Node>();
  public readonly List<Node> All = new List<Node>();

  static string Key(IEnumerable<int> path) { return string.Join(".", path); }
  public Node At(IEnumerable<int> path) { Node n; return byPath.TryGetValue(Key(path), out n) ? n : null; }

  public Tree(RunningApp app, int maxNodes) {
    budget = maxNodes;
    IntPtr front = Native.GetForegroundWindow();
    var nodes = new List<Node>();
    int i = 0;
    foreach (var w in app.Windows) {
      var n = Window(w.Handle, i++, w.Title, front);
      if (n != null) nodes.Add(n);
    }
    foreach (var h in Apps.Popups(app)) {
      var n = Window(h, i++, null, front);
      if (n != null && n.Children.Count > 0) nodes.Add(n);
    }
    Root = new Json { { "path", new int[0] }, { "role", "application" }, { "name", app.Name }, { "children", nodes.Select(n => n.ToJson()).ToList() } };
    var stack = new Stack<Node>(nodes);
    while (stack.Count > 0) {
      var n = stack.Pop();
      byPath[Key(n.Path)] = n;
      All.Add(n);
      foreach (var c in n.Children) stack.Push(c);
    }
  }

  Node Window(IntPtr h, int index, string title, IntPtr front) {
    AutomationElement e;
    try {
      e = ReadWindow(h, title);
      if (e == null) return null;
      // Browsers and Electron apps build their page only once someone asks for it.
      if (Native.Class(h).StartsWith("Chrome_WidgetWin") && !Native.IsIconic(h)) {
        var seen = e;
        Clock.Until(3000, delegate { seen = Uia.Read(AutomationElement.FromHandle(h)); return PageReady(seen, 0); }, 80);
        e = seen;
      }
    } catch (Fail) { throw; }
    catch (Exception) { return null; }
    var frame = Native.Frame(h);
    var origin = new System.Windows.Rect(frame.Left, frame.Top, Math.Max(0, frame.Width), Math.Max(0, frame.Height));
    var n = Describe(e, new[] { index }, origin);
    if (title == null) { n.Role = "panel"; n.Name = ""; }
    else {
      n.Name = title;
      n.OwnName = false;
      n.Role = Native.Class(h) == "#32770" || Uia.Has(e, WindowPattern.IsModalProperty) ? "dialog" : "frame";
      if (h == front) ((List<string>)n.Data["states"]).Add("active");
      // Shown by the window itself, not as text of its own.
      n.Data.Remove("text");
      if (Native.IsIconic(h)) return n;
    }
    Fill(n, e, origin, 1);
    return n;
  }

  /// An app that has just started, or is busy, can leave a question unanswered for good: ask again.
  static AutomationElement ReadWindow(IntPtr h, string title) {
    AutomationElement e;
    foreach (int ms in new[] { 2500, 4000, 5000 }) {
      if (Limited.Run(ms, () => Uia.Read(AutomationElement.FromHandle(h)), out e)) return e;
      if (Native.IsHungAppWindow(h)) break;
    }
    // A menu or list that went away meanwhile is no reason to fail.
    if (title == null || !Native.IsWindow(h)) return null;
    throw new Fail("The window \"" + title + "\" is not answering. It may be busy: wait a little and look again.");
  }

  /// A page with something in it: an empty one is still being built.
  static bool PageReady(AutomationElement e, int depth) {
    if (depth > 25) return false;
    if (e.Cached.ControlType == ControlType.Document) return e.CachedChildren.Count > 0;
    foreach (AutomationElement c in e.CachedChildren) if (PageReady(c, depth + 1)) return true;
    return false;
  }

  void Fill(Node parent, AutomationElement e, System.Windows.Rect origin, int depth) {
    if (depth > 60) return;
    AutomationElementCollection kids;
    try { kids = e.CachedChildren; } catch (InvalidOperationException) { return; }
    int i = -1;
    foreach (AutomationElement k in kids) {
      i++;
      ControlType type;
      try { type = k.Cached.ControlType; } catch (Exception) { continue; }
      if (Uia.Skipped(type)) continue;
      // The icon's menu at a window's corner.
      if (type == ControlType.MenuBar && (k.Cached.Name == "System" || k.Cached.Name == "System Menu Bar")) continue;
      bool list = parent.Role == "list" || parent.Role == "tree" || parent.Role == "table";
      if (list && Uia.Has(k, AutomationElement.IsOffscreenProperty) && i > 100) { parent.Data["truncated"] = true; continue; }
      if (budget-- <= 0) { Truncated = true; parent.Data["truncated"] = true; return; }
      // Older apps keep a menu's items when it is closed, and say only that they are not shown.
      if (type == ControlType.MenuItem && parent.Role == "menu item" && (Uia.Has(k, AutomationElement.IsOffscreenProperty) || k.Cached.BoundingRectangle.IsEmpty || k.Cached.BoundingRectangle.Width <= 0)) continue;
      var n = Describe(k, parent.Path.Concat(new[] { i }).ToArray(), origin);
      parent.Children.Add(n);
      // It says the window's title again, and changes with it.
      if (type == ControlType.TitleBar) n.Name = "";
      // What a closed menu or list holds is not on the screen; which choice is made is.
      if ((n.Role == "menu item" || n.Role == "combo box") && !Expanded(n)) {
        if (n.Role == "combo box" && !n.Data.ContainsKey("text")) { string chosen = Chosen(k, 0); if (chosen != null) n.Data["text"] = chosen; }
        continue;
      }
      if (n.Role == "combo box" && !n.Data.ContainsKey("text")) { string chosen = Chosen(k, 0); if (chosen != null) n.Data["text"] = chosen; }
      // What is inside a line of text, a button with a name, or a field says the same again.
      if (n.Name.Length > 0 && (n.Role == "label" || n.Role == "button" || n.Role == "check box" || n.Role == "radio button")) continue;
      if (n.Role == "text" || n.Role == "password text") continue;
      Fill(n, k, origin, depth + 1);
      if (n.Name.Length == 0 && (n.Role == "list item" || n.Role == "tree item" || n.Role == "button" || n.Role == "link")) {
        var found = n.Texts(3);
        if (found.Count > 0) { n.Name = string.Join(" · ", found); n.OwnName = false; }
      }
    }
    Label(parent);
  }

  static bool Expanded(Node n) { return !Uia.Has(n.Element, AutomationElement.IsExpandCollapsePatternAvailableProperty) || ((List<string>)n.Data["states"]).Contains("expanded"); }

  static string Chosen(AutomationElement e, int depth) {
    AutomationElementCollection kids;
    try { kids = e.CachedChildren; } catch (InvalidOperationException) { return null; }
    foreach (AutomationElement k in kids) {
      if (Uia.Has(k, SelectionItemPattern.IsSelectedProperty) && Uia.Has(k, AutomationElement.IsSelectionItemPatternAvailableProperty)) return Uia.Tidy(k.Cached.Name);
      string inner = depth < 2 ? Chosen(k, depth + 1) : null;
      if (inner != null) return inner;
    }
    return null;
  }

  Node Describe(AutomationElement e, int[] path, System.Windows.Rect origin) {
    var c = e.Cached;
    bool password = c.IsPassword, toggles = Uia.Has(e, AutomationElement.IsTogglePatternAvailableProperty), hasValue = Uia.Has(e, AutomationElement.IsValuePatternAvailableProperty);
    bool readOnly = (Uia.Cached(e, ValuePattern.IsReadOnlyProperty) as bool?) != false;
    bool web = c.ControlType == ControlType.Document && (c.AutomationId == "RootWebArea" || c.ClassName.Contains("Render"));
    bool editable = (c.ControlType == ControlType.Edit || (c.ControlType == ControlType.Document && !web)) && c.IsKeyboardFocusable && (hasValue ? !readOnly : Uia.Has(e, AutomationElement.IsTextPatternAvailableProperty));
    var n = new Node { Element = e, Path = path, Frame = c.BoundingRectangle };
    n.Role = Uia.Role(c.ControlType, c.ClassName ?? "", password, toggles, editable || (c.ControlType == ControlType.Document && !web));
    n.Name = Uia.Tidy(c.Name);
    // "Name:" is how a form writes the name of a field called Name.
    if (n.Role == "text" || n.Role == "password text" || n.Role == "combo box" || n.Role == "slider" || n.Role == "spin button") n.Name = n.Name.TrimEnd(':', ' ');
    var states = new List<string>();
    if (c.IsEnabled) states.Add("sensitive");
    if (c.HasKeyboardFocus) states.Add("focused");
    if (Uia.Has(e, SelectionItemPattern.IsSelectedProperty) && Uia.Has(e, AutomationElement.IsSelectionItemPatternAvailableProperty)) states.Add(n.Role == "radio button" ? "checked" : "selected");
    var on = Uia.Cached(e, TogglePattern.ToggleStateProperty);
    if (toggles && on is ToggleState && (ToggleState)on == ToggleState.On) states.Add(n.Role == "toggle button" ? "pressed" : "checked");
    var open = Uia.Cached(e, ExpandCollapsePattern.ExpandCollapseStateProperty);
    if (Uia.Has(e, AutomationElement.IsExpandCollapsePatternAvailableProperty) && open is ExpandCollapseState && (ExpandCollapseState)open == ExpandCollapseState.Expanded) states.Add("expanded");
    if (password) n.Data["password"] = true;
    else if (n.Role == "text" || n.Role == "combo box") {
      string t = hasValue ? Uia.Cached(e, ValuePattern.ValueProperty) as string : null;
      if (t == null && n.Role == "text") t = Text(e, TEXT + 1);
      if (t != null) {
        n.Data["text"] = t.Length > TEXT ? t.Substring(0, TEXT) : t;
        if (t.Length > TEXT) n.Data["textLength"] = t.Length;
        // Some fields give their text as their name.
        if (n.Name == Uia.Tidy(t)) n.Name = "";
      }
      if (editable) { n.Data["editable"] = true; states.Add("editable"); }
    } else if (n.Role == "slider" || n.Role == "spin button" || n.Role == "progress bar") {
      var v = Uia.Cached(e, RangeValuePattern.ValueProperty);
      if (v is double && Uia.Has(e, AutomationElement.IsRangeValuePatternAvailableProperty)) n.Data["value"] = v;
    }
    bool press = Uia.Has(e, AutomationElement.IsInvokePatternAvailableProperty) || toggles || (Uia.Has(e, AutomationElement.IsExpandCollapsePatternAvailableProperty) && n.Role != "panel");
    if (press && n.Role != "text") n.Data["actions"] = new[] { "click" };
    else if (Uia.Has(e, AutomationElement.IsSelectionItemPatternAvailableProperty)) n.Data["actions"] = new[] { "select" };
    if (n.Name.Length == 0 && n.Data.ContainsKey("actions") && n.Role == "button") n.Name = Uia.Tidy(c.AutomationId);
    n.Data["states"] = states;
    if (!n.Frame.IsEmpty && n.Frame.Width > 0 && n.Frame.Height > 0) n.Data["bounds"] = new[] { (int)(n.Frame.X - origin.X), (int)(n.Frame.Y - origin.Y), (int)n.Frame.Width, (int)n.Frame.Height };
    return n;
  }

  public static string Text(AutomationElement e, int max) {
    var p = Uia.Pattern<TextPattern>(e, TextPattern.Pattern);
    try { return p == null ? null : p.DocumentRange.GetText(max).Replace("\r\n", "\n").Replace('\r', '\n'); } catch (Exception) { return null; }
  }

  /// A field without a name takes the text to its left on the same line, or the one just above.
  static void Label(Node parent) {
    foreach (var f in parent.Children) {
      if (f.Name.Length > 0 || f.Frame.IsEmpty || !(f.Role == "text" || f.Role == "password text" || f.Role == "combo box" || f.Role == "slider" || f.Role == "spin button" || f.Role == "check box")) continue;
      Node best = null;
      double near = 400;
      foreach (var l in parent.Children) {
        if (l.Role != "label" || l.Name.Length == 0 || l.Frame.IsEmpty) continue;
        double overlap = Math.Min(f.Frame.Bottom, l.Frame.Bottom) - Math.Max(f.Frame.Top, l.Frame.Top), d = double.MaxValue;
        if (overlap > Math.Min(f.Frame.Height, l.Frame.Height) * 0.5 && l.Frame.Right <= f.Frame.Left + 4) d = f.Frame.Left - l.Frame.Right;
        else if (l.Frame.Bottom <= f.Frame.Top + 4 && f.Frame.Top - l.Frame.Bottom < 24 && l.Frame.Left < f.Frame.Right && l.Frame.Right > f.Frame.Left) d = 200 + f.Frame.Top - l.Frame.Bottom;
        if (d < near) { near = d; best = l; }
      }
      if (best != null) { f.Name = best.Name.TrimEnd(':'); f.OwnName = false; }
    }
  }
}
